import { VIBE64_AGENT_RUN_STATE } from "@local/vibe64-runtime/server";
import { VIBE64_ASSISTANT_ENGINE_IDS, VIBE64_ASSISTANT_TRANSPORT_IDS } from "@local/vibe64-runtime/shared";
import { checkpointSessionTurn } from "./sessionTurnCheckpoint.js";
import { isoNow } from "./isoNow.js";
import { claudeConversationError } from "./terminalShared.js";
import { logOperationalEvent } from "@local/vibe64-core/server/logging";
import { projectSessionKey } from "@local/vibe64-core/server/projectRequestContext";
import { toText } from "@jskit-ai/kernel/shared/support/normalize";
import { doNothing } from "@local/vibe64-core/shared/doNothing";
import { backgroundItemsFrom, backgroundItemsKey, withShownBackgroundItems } from "./backgroundItems.js";
import { NO_QUIET_WAIT_WATCHDOG } from "./quietWaitWatchdog.js";

/** @typedef {import("@local/vibe64-project/server/types").ProjectService} ProjectService */
/** @typedef {ReturnType<typeof import("./claudeConversationStorage.js").createClaudeConversationStorage>} ClaudeConversationStorage */
/** @typedef {ReturnType<typeof import("./mainConversationMessages.js").createClaudeConversationMessagePolicy>} ClaudeConversationMessagePolicy */
/** @typedef {import("./types.js").ClaudeConversationOwner} ClaudeConversationOwner */
/** @typedef {import("@jskit-ai/kernel/server/types").RuntimeLogger} RuntimeLogger */
/** @typedef {import("@local/vibe64-core/server/types").PublishSessionChanged} PublishSessionChanged */
/** @typedef {import("./types.js").TrackShutdownWork} TrackShutdownWork */

const ENGINE = VIBE64_ASSISTANT_ENGINE_IDS.CLAUDE;
const TRANSPORT = VIBE64_ASSISTANT_TRANSPORT_IDS.CLAUDE_STREAM_JSON;
// The turn's events the chat shows, each of which ends a quiet wait's stretch (quietWaitWatchdog.js), unless it is the
// watchdog's own note's: its admission, or the AI's reply to it. The admission of a message into the turn is someone's.
const QUIET_WAIT_ACTIVITY = new Set(["state", "message", "message-complete", "text", "thinking", "admitted", "admit-message", "goal-updated"]);
const ADMISSIONS = new Set(["admitted", "admit-message"]);
// Claude's frames about one background task's own progress, which JSKIT forwards as they come (provider-event):
// `task_progress` (a helper's usage so far, its last tool, sometimes a summary) and `task_updated` (a change of its state).
const TASK_PROGRESS = new Set(["task_progress", "task_updated"]);
// A turn that ended this way keeps no background items in its run; one cut off keeps what it was running.
const ENDED_CLEANLY = new Set([VIBE64_AGENT_RUN_STATE.COMPLETED, VIBE64_AGENT_RUN_STATE.CANCELLED]);
// The turn's events after which the watchdog reads the native turn again (followedTurn): those
// that change its phase, whether it is active, or its background tasks without carrying them.
const REREADS = new Set(["state", "phase", "continued", "settled"]);

/**
 * The background task a native frame reports progress of, with the summary it carries, if any; or null.
 * @param {Record<string, any> | null | undefined} frame
 */
function taskProgress(frame) {
  const id = toText(frame?.task_id);
  if (frame?.type !== "system" || !TASK_PROGRESS.has(frame.subtype) || !id) return null;
  return { id, output: toText(frame.summary) };
}

/**
 * The native owner emits once; Vibe64 persists and publishes its existing effects.
 * @param {object} dependencies
 * @param {ProjectService} dependencies.project
 * @param {ClaudeConversationStorage} dependencies.storage
 * @param {ClaudeConversationMessagePolicy} dependencies.messagePolicy
 * @param {ClaudeConversationOwner} dependencies.owner
 * @param {object} dependencies.accountQueries the account catalogue and usage queries
 * @param {PublishSessionChanged} dependencies.publishSessionChanged
 * @param {TrackShutdownWork} dependencies.trackShutdownWork
 * @param {RuntimeLogger} dependencies.logger
 * @param {import("./types.js").QuietWaitWatchdog} [dependencies.quietWaits] the
 *   watchdog that wakes a Main turn waiting on background tasks that have all gone quiet
 */
function createClaudeConversationEvents({
  project,
  storage,
  messagePolicy,
  owner,
  accountQueries,
  publishSessionChanged,
  trackShutdownWork,
  logger,
  quietWaits = NO_QUIET_WAIT_WATCHDOG
}) {
  const { save } = storage;
  const { snapshot } = owner;
  /**
   * Each session's active Main turn as its working line last showed it: its id and its background tasks. The session's
   * read carries them too (withBackgroundItems), as a page that reads the session again (after a stop of one task, say)
   * shows that read in place of the last published turn. Kept by project and session (projectSessionKey): a session's id
   * is unique only within its project, so another project's session of the same id never replaces or drops it.
   * @type {Map<string, { turnId: string, backgroundTasks: number, backgroundItems: ReturnType<typeof backgroundItemsFrom>,
   *   quietWait: { since: string, items: number } | null }>}
   */
  const shownBackground = new Map();
  /**
   * Each Main entry's native turn as the watchdog follows it: its phase, background task count and tasks. JSKIT's
   * `nativeTurn.read()` copies every message of the turn (structuredClone), so a read per event cost the whole turn's
   * text on each streamed token and helper progress frame: a long pass turn with 20 helpers grew that cost with every
   * message and every helper (F21, 26 Dec 2026). It is read again only where those fields change (REREADS): a `state`
   * event (JSKIT publishes one after every continuation and end), a `phase` event; and a `background_tasks` diagnostic
   * carries the new count and tasks itself.
   * @type {WeakMap<object, { turnId: string, phase: string, backgroundTasks: number, tasks: unknown }>}
   */
  const followed = new WeakMap();

  /** The entry's followed native turn (followed), read again for an event in REREADS or a turn not followed yet. */
  function followedTurn(entry, event) {
    const turnId = entry.turn?.id || "";
    let view = followed.get(entry);
    if (!view || view.turnId !== turnId || REREADS.has(event.type)) {
      const native = entry.nativeTurn?.read();
      view = { turnId, phase: native?.phase || "", backgroundTasks: native?.backgroundTasks || 0, tasks: native?.tasks };
      followed.set(entry, view);
    } else if (event.type === "diagnostic" && event.stage === "background_tasks") {
      Object.assign(view, { backgroundTasks: event.backgroundTasks || 0, tasks: event.tasks });
    }
    return view;
  }

  /**
   * Keeps the watchdog on the Main turn while its reply is written and it waits only on its background tasks
   * (quietWaitWatchdog.js); once they have all been quiet, and again once that quiet stretch ends, the turn's working
   * line is published again with its quiet stretch or without it. A turn that works again beside its tasks has left the
   * wait (away), which after the watchdog's note is the AI answering it.
   */
  function followQuietWait(entry, event) {
    const sessionId = entry.context.sessionId;
    const native = followedTurn(entry, event);
    if (!entry.turn?.active || !(native.backgroundTasks > 0)) {
      quietWaits.stop(sessionId);
      return;
    }
    if (native.phase !== "background") {
      quietWaits.away(sessionId);
      return;
    }
    quietWaits.watch(sessionId, {
      turnId: entry.turn.id,
      items: backgroundItemsFrom(native.tasks),
      onShown: () => entry.turn?.active && publishRun(entry, { state: entry.turn.state, active: true, message: "" })
    });
  }

  async function publishRun(entry, { state, active, message }) {
    if (!entry.main || entry.renewal) {
      if (!active && entry.persistent && !entry.profile && !entry.context.assistantScope && !entry.renewal) {
        await publishSessionChanged(entry.context.sessionId, {
          reason: "temporary-agent-turn-idle",
          payload: {
            conversationId: entry.id,
            temporaryRun: { active: false, state, providerTurnId: entry.turn.id }
          }
        });
      }
      return;
    }
    const { runtime, sessionId, selection } = entry.context;
    // Kept before the write: a read that lands with this write's revision, before its publish, then shows this list, as
    // the page ignores the publish of a revision it already holds.
    const native = entry.nativeTurn?.read();
    const backgroundTasks = native?.backgroundTasks || 0;
    const backgroundItems = backgroundItemsFrom(native?.tasks);
    // Only while the watchdog finds the wait quiet; null otherwise, so the page drops a stretch that ended.
    const quietWait = active ? quietWaits.read(sessionId, entry.turn.id) : null;
    if (active) {
      shownBackground.set(projectSessionKey(sessionId), { turnId: entry.turn.id, backgroundTasks, backgroundItems, quietWait });
    } else {
      shownBackground.delete(projectSessionKey(sessionId));
      quietWaits.stop(sessionId);
    }
    // The client applies a turn overlay only with the session revision this
    // write produced; without it the working state waits for a later refresh.
    const { run, revision } = await runtime.store.mutateSession(sessionId, async () => ({
      sessionId,
      run: await runtime.store.writeAgentRunEvent(sessionId, TRANSPORT, {
        event: { kind: `claude-${state}`, state, message },
        patch: {
          engineId: ENGINE,
          state,
          error: message,
          phase: entry.turn.phase,
          observationError: entry.observationError || "",
          model: selection.modelId,
          modelProviderId: selection.modelProviderId,
          threadId: entry.id,
          turnId: entry.turn.id,
          startedAt: entry.turn.startedAt,
          finishedAt: active ? "" : isoNow(),
          // Kept with the run, so a turn a restart cut off names the helpers it had running (turnInterruptions.js): an
          // end that cut the turn off writes none over them.
          ...(active ? { backgroundItems } : ENDED_CLEANLY.has(state) ? { backgroundItems: [] } : {}),
          updatedAt: isoNow()
        }
      })
    }));
    // The page merges the run's fields; its events are the store's journal, which no page reads.
    const { events, ...shownRun } = run;
    void events;
    await publishSessionChanged(sessionId, {
      session: { sessionId, revision },
      reason: active ? "claude-stream-turn-active" : "claude-stream-turn-idle",
      payload: {
        ...(!active ? { conversationStream: runtime.store.clearConversationStream(sessionId) } : {}),
        agentRun: {
          ...shownRun,
          active,
          provider: ENGINE,
          providerInterface: TRANSPORT,
          providerThreadId: entry.id,
          providerTurnId: entry.turn.id
        },
        agentSession: {
          providerId: ENGINE,
          transportId: TRANSPORT,
          thread: { id: entry.id },
          // A turn whose reply is written stays open while commands it started in the background run; the chat
          // says how many, and its working line shows each of them, with its own Stop.
          turn: { ...snapshot(entry), backgroundTasks, backgroundItems, quietWait, runState: state, state: active ? "active" : "idle" }
        }
      }
    });
  }

  async function publishMessage(entry, message) {
    if (!entry.main || entry.renewal) return;
    const { runtime, sessionId } = entry.context;
    const outputId = toText(message.outputId) || message.id;
    if (!message.complete) {
      if (message.role !== "assistant") return;
      const conversationStream = runtime.store.updateConversationStream(sessionId, {
        turnId: entry.turn?.id,
        messageId: message.id,
        outputId,
        text: message.text
      });
      await publishSessionChanged(sessionId, { reason: "assistant-stream", payload: { conversationStream } });
      return;
    }
    if (!toText(message.text)) return;
    const writer = message.role === "thinking" ? "writeConversationThinkingMessage"
      : message.role === "commentary" ? "writeConversationCommentaryMessage" : "writeConversationAssistantMessage";
    const turn = await runtime.store[writer](sessionId, {
      messageId: message.id,
      outputId,
      text: message.text,
      ...(message.data === undefined ? {} : { data: message.data })
    });
    runtime.store.completeConversationStreamMessage(sessionId, outputId);
    await publishSessionChanged(sessionId, {
      reason: "claude-stream-message",
      payload: {
        conversationLogPatch: { type: "upsert-turn", turn },
        conversationStream: runtime.store.readConversationStream(sessionId)
      }
    });
    return turn;
  }

  async function receiveTurnEvent(entry, event) {
    if (["state", "continued", "execution", "stop-unconfirmed", "diagnostic"].includes(event.type)) {
      // Only normalized lifecycle facts belong in operator logs. Native frames
      // contain prompts, replies, tool arguments and account data.
      try {
        logOperationalEvent(logger, event.type === "stop-unconfirmed" || event.stage === "steering_failed" ? "warn" : "info", {
          component: "vibe64.claude",
          event: "vibe64.claude.lifecycle",
          stage: event.stage || event.type,
          sessionId: entry.context.sessionId,
          conversationId: entry.id,
          turnId: entry.turn?.id,
          executionId: event.executionId || entry.executionId,
          state: event.state,
          active: event.active,
          source: event.source,
          nativeEvent: event.nativeEvent,
          status: event.status,
          terminalReason: event.terminalReason,
          pendingCommands: event.pendingCommands,
          backgroundTasks: event.backgroundTasks
        }, "Claude conversation lifecycle.");
      } catch { /* Diagnostic sinks cannot interrupt native work. */ }
    }
    if (event.type === "save") return save(entry);
    if (entry.main && !entry.renewal) {
      // Whether the turn waits first, so the AI's reply to the watchdog's note is known as such. Then what the chat
      // shows, or a task's own change or progress, starts a new quiet stretch; usage and other diagnostics don't.
      followQuietWait(entry, event);
      const sessionId = entry.context.sessionId;
      const progress = event.type === "provider-event" ? taskProgress(event.event) : null;
      if (progress) quietWaits.taskActivity(sessionId, progress.id, progress.output);
      if (QUIET_WAIT_ACTIVITY.has(event.type) || event.type === "diagnostic" && event.stage === "background_tasks") {
        quietWaits.activity(sessionId, { admitted: ADMISSIONS.has(event.type) });
      }
    }
    if (event.type === "state") return publishRun(entry, event);
    // The working line follows the turn's background items, whether its reply is written or it still works: a new or
    // ended item, or one whose stop was asked for.
    if (event.type === "diagnostic" && event.stage === "background_tasks" && entry.turn?.active &&
      backgroundChanged(entry.context.sessionId, event)) {
      return publishRun(entry, { state: entry.turn.state, active: true, message: "" });
    }
    if (event.type === "goal-updated") return publishSessionChanged(entry.context.sessionId, { reason: "claude-goal" });
    if (event.type === "stop-unconfirmed") {
      if (entry.turn) await publishRun(entry, { state: entry.turn.state, active: entry.turn.active, message: entry.observationError });
      throw claudeConversationError(entry.observationError, { code: "vibe64_claude_stop_unconfirmed" });
    }
    if (event.type === "execution") {
      const ctx = event.context;
      // A caller without an event subscriber passes none (null or absent).
      const forwardExecution = ctx.onEvent ?? doNothing;
      if (ctx.assistantScope) await forwardExecution({ type: "helper-execution", conversationId: entry.id, executionId: event.executionId });
      return;
    }
    // The turn's event subscriber: null when its caller passed none.
    const forward = entry.onEvent ?? doNothing;
    if (event.type === "message-metadata") return messagePolicy.messageMetadata(entry, event);
    if (event.type === "admit-message") return messagePolicy.admitMessage(entry, event);
    if (event.type === "provider-event") {
      await forward({ ...event, providerId: ENGINE, threadId: entry.id, turnId: entry.turn?.id || "" });
    } else if (event.type === "provider-update") {
      if (entry.main) {
        if (event.change === "usage") accountQueries.invalidateUsage();
        await publishSessionChanged(entry.context.sessionId, {
          reason: event.change === "goal" ? "claude-goal" : "claude-plan-usage"
        });
      }
    } else if (event.type === "admitted") {
      if (entry.main && event.userEcho) await publishSessionChanged(entry.context.sessionId, { reason: "claude-goal" });
    } else if (event.type === "message") {
      if (entry.persistent && !entry.main && !entry.profile && !entry.renewal && entry.context.routingConversationId) {
        await forward({ ...event, threadId: entry.id, turnId: entry.turn?.id || "" });
      }
      return publishMessage(entry, event.message);
    } else if (event.type === "message-complete") {
      if (entry.main && !entry.renewal) {
        entry.context.runtime.store.completeConversationStreamMessage(entry.context.sessionId, event.messageId);
      }
    } else if (event.type === "text" || event.type === "thinking") {
      await forward({ ...event, threadId: entry.id });
    }
  }

  /** Whether Claude's word about its tasks differs from what the session's working line shows. */
  function backgroundChanged(sessionId, event) {
    const shown = shownBackground.get(projectSessionKey(sessionId));
    return event.backgroundTasks !== (shown?.backgroundTasks ?? 0) ||
      backgroundItemsKey(backgroundItemsFrom(event.tasks)) !== backgroundItemsKey(shown?.backgroundItems || []);
  }

  /**
   * A session read's Main turn with the background tasks its working line last showed, while that turn is active.
   * @param {string} sessionId
   * @param {Record<string, any> | null | undefined} turn the turn as the session's read has it
   */
  function withBackgroundItems(sessionId, turn) {
    return withShownBackgroundItems(turn, shownBackground.get(projectSessionKey(sessionId)));
  }

  function onEvent(entry, event) {
    if (event.type === "admit-message" && messagePolicy.skipAdmission(entry, event)) return;
    if (event.type !== "before-state") return receiveTurnEvent(entry, event);
    if (!event.active && entry.turn.active && !entry.context.assistantScope && !entry.profile && !entry.renewal) {
      const runtime = entry.context.runtime;
      return checkpointSessionTurn({
        project,
        runtime,
        session: entry.context.session,
        sessionId: entry.context.sessionId,
        outerTurnId: `claude:${entry.id}:${entry.turn.id}`,
        outcome: [VIBE64_AGENT_RUN_STATE.COMPLETED, VIBE64_AGENT_RUN_STATE.INTERRUPTED, VIBE64_AGENT_RUN_STATE.CANCELLED].includes(event.state) ? event.state : "failed",
        publishSessionChanged,
        trackShutdownWork
      });
    }
  }

  return Object.freeze({
    onEvent,
    withBackgroundItems
  });
}

export { createClaudeConversationEvents };
