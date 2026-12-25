import { randomUUID } from "node:crypto";
import { mkdir } from "node:fs/promises";
import path from "node:path";
import {
  VIBE64_AGENT_EXECUTION_PROFILE_IDS, VIBE64_AGENT_EXECUTION_WORKLOAD_IDS,
  vibe64AgentExecutionProfileAuditSnapshot
} from "@local/vibe64-runtime/shared";
import { vibe64SessionDebugError, vibe64SessionDebugLog } from "@local/vibe64-runtime/server/sessionDebugLog";
import { conversationMessageId, upstreamMessageId } from "./openCodeConversationStorage.js";
import { renewalCleanupContext } from "./sessionRenewalHandover.js";
import { toText } from "@jskit-ai/kernel/shared/support/normalize";
import { logOperationalEvent } from "@local/vibe64-core/server/logging";
import { removeTree } from "@local/vibe64-execution/server/removeTree";
import {
  forgetHelperExecution,
  helperCleanupRequest,
  keepHelperExecution,
  keepHelperOwner,
  projectHelperExecutions
} from "./helperExecutions.js";
import { projectSessionKey } from "@local/vibe64-core/server/projectRequestContext";

/** @typedef {import("./types.js").OpenCodeSharedRuntime} OpenCodeSharedRuntime */
/** @typedef {import("@local/vibe64-core/server/types").PublishSessionChanged} PublishSessionChanged */
/** @typedef {import("./types.js").SessionAgentManager} SessionAgentManager */
/** @typedef {import("@jskit-ai/kernel/server/types").RuntimeLogger} RuntimeLogger */

const OPENCODE_AGENT_RUN_ID = "opencode_server";
const OPENCODE_PROGRESS_PUBLISH_INTERVAL_MS = 1_000;
const OPENCODE_REASONING_HEADLINE_MAX_CHARS = 120;
const OPENCODE_REASONING_SUMMARY_TIMEOUT_MS = 12_000;
const OPENCODE_REASONING_SUMMARY_MAX_INPUT_CHARS = 1_200;
const OPENCODE_REASONING_SUMMARY_MIN_INPUT_CHARS = 40;

function openCodeReasoningHeadline(value = "") {
  const normalized = String(value ?? "").replace(/\r\n?/gu, " ").replace(/\s+/gu, " ").trim();
  if (!normalized) {
    return "";
  }
  const sentence = normalized.split(/(?<=[.!?])\s+/u)[0] || normalized;
  if (sentence.length <= OPENCODE_REASONING_HEADLINE_MAX_CHARS) {
    return sentence;
  }
  const words = sentence.slice(0, OPENCODE_REASONING_HEADLINE_MAX_CHARS).split(/\s+/u);
  words.pop();
  return words.length ? `${words.join(" ")}…` : sentence;
}

/**
 * Product progress summaries and publication use the original native inventory.
 * @param {object} dependencies
 * @param {RuntimeLogger} dependencies.logger
 * @param {() => SessionAgentManager} dependencies.getAssistantManager
 * @param {PublishSessionChanged} dependencies.publishSessionChanged
 * @param {OpenCodeSharedRuntime["turns"]} dependencies.turns
 * @param {OpenCodeSharedRuntime["temporaryConversations"]} dependencies.temporaryConversations
 */
function createOpenCodeConversationPresentation({
  getAssistantManager,
  publishSessionChanged,
  turns,
  temporaryConversations,
  logger
}) {
  // Each session's progress publish waiting and its last, by project and session (projectSessionKey): one editor serves
  // every project, and a session's id is unique only within its project, so another project's session of the same id
  // never publishes its progress as this one's.
  const progressPublishes = new Map();
  const progressPublishedAt = new Map();
  const progressKey = (sessionId) => projectSessionKey(sessionId);

  function reasoningSummaryInstruction(value = "") {
    const trimmed = String(value ?? "").trim().slice(0, OPENCODE_REASONING_SUMMARY_MAX_INPUT_CHARS);
    return [
      "Summarize the assistant's private reasoning below as ONE short present-tense sentence",
      "(at most 12 words) describing what it is doing or concluded.",
      "Reply with only that sentence and no quotation marks.",
      "",
      "Reasoning:",
      trimmed
    ].join("\n");
  }

  async function requestReasoningSummary(state, value = "") {
    const agent = getAssistantManager();
    if (!agent || !state.actorKnown) return "";
    const context = state.context;
    for (const previous of temporaryConversations.values()) {
      if (previous.reasoningSummary && previous !== state && previous.context.key === context.key) {
        await disposeReasoningSummary(previous);
      }
    }
    await cleanupReasoningSummary(context);
    const signal = AbortSignal.any([
      state.target.abortController.signal,
      state.abortController.signal,
      AbortSignal.timeout(OPENCODE_REASONING_SUMMARY_TIMEOUT_MS)
    ]);
    signal.throwIfAborted();
    const decision = await agent.resolveAssistantPurpose({ purpose: "conversation_summary" }, context);
    if (!decision.available) return "";
    signal.throwIfAborted();
    const id = `reasoning_${randomUUID()}`;
    const root = path.join(context.runtime.stateRoot, "assistant-helpers", id);
    const helper = {
      selection: decision.effectiveSelection,
      connectionIdentity: decision.connectionIdentity,
      conversationId: "",
      runId: "",
      executionId: "",
      scope: {
        id,
        environment: {},
        workdir: path.join(root, "workdir"),
        runtimeRoot: path.join(root, "runtime"),
        stableContext: "Return only a short progress summary of the supplied text. You have no tools or project access."
      }
    };
    // Its owner is kept before its record is written, and again with each fact its turn reports.
    const retain = async () => {
      await keepHelperOwner(projectHelperExecutions(context.runtime.stateRoot), id, {
        conversationId: helper.conversationId,
        selection: helper.selection,
        executionProfile: helper.executionProfile ?? null
      });
      await context.runtime.store.writeAgentRunEvent(context.sessionId, OPENCODE_AGENT_RUN_ID, {
        event: { kind: "reasoning-helper" },
        patch: { reasoningSummaryHelper: helper }
      });
    };
    await retain();
    const options = {
      assistantSelection: helper.selection,
      vibe64User: context.vibe64User,
      expectedConnectionIdentity: helper.connectionIdentity,
      signal,
      async onEvent(event) {
        if (event.type === "thread") helper.conversationId = toText(event.threadId);
        else if (event.type === "turn") helper.runId = toText(event.turnId);
        else if (event.type === "helper-execution") helper.executionId = toText(event.executionId);
        else return;
        if (event.type === "helper-execution" && helper.executionId) {
          await keepHelperExecution(projectHelperExecutions(context.runtime.stateRoot), id, helper.executionId);
        }
        await retain();
      }
    };
    let result;
    let failure;
    try {
      await mkdir(helper.scope.workdir, { recursive: true });
      await mkdir(helper.scope.runtimeRoot, { recursive: true });
      const executionProfile = await agent.resolveEphemeralExecutionProfile(helper.scope, {
        profileId: VIBE64_AGENT_EXECUTION_PROFILE_IDS.HELPER,
        workloadId: VIBE64_AGENT_EXECUTION_WORKLOAD_IDS.CONVERSATION_SUMMARY
      }, options);
      helper.executionProfile = vibe64AgentExecutionProfileAuditSnapshot(executionProfile);
      await retain();
      result = await agent.runEphemeralChatTurn(helper.scope, {
        executionProfile,
        prompt: reasoningSummaryInstruction(value),
        promptLabel: "Summarize progress"
      }, options);
      if (result?.ok !== true) throw new Error(result?.error || "The progress summary did not complete.");
    } catch (error) {
      failure = error;
    }
    try {
      await cleanupReasoningSummary(context);
    } catch (error) {
      if (failure && error !== failure) error.cause = failure;
      failure = error;
    }
    if (failure) throw failure;
    return toText(result.text);
  }

  async function cleanupReasoningSummary(context) {
    const agent = getAssistantManager();
    if (!agent) return;
    const renewal = renewalCleanupContext(context.sessionId, context);
    const cleanup = async () => {
      let helper;
      if (renewal) {
        const session = await context.runtime.getSessionForRenewalWithoutSource(context.sessionId);
        renewalCleanupContext(context.sessionId, { ...context, session });
        helper = session.agentRuns?.find(run => run.id === OPENCODE_AGENT_RUN_ID)?.reasoningSummaryHelper;
      } else {
        helper = (await context.runtime.store.readAgentRun(context.sessionId, OPENCODE_AGENT_RUN_ID))?.reasoningSummaryHelper;
      }
      if (!helper) return;
      const root = path.join(context.runtime.stateRoot, "assistant-helpers", helper.scope.id);
      if (!/^reasoning_[a-f0-9-]+$/u.test(helper.scope.id) || helper.scope.workdir !== path.join(root, "workdir") ||
          helper.scope.runtimeRoot !== path.join(root, "runtime")) throw new Error("The progress summary has invalid cleanup paths.");
      // The helper's record is in the session's agent run history, which the session can write: it deletes only the
      // conversation, with the AI and profile, its turn reported, and stops only the execution it reported, each kept
      // where no session writes (helperExecutions.js). One whose owner was never kept there makes no native call.
      const kept = projectHelperExecutions(context.runtime.stateRoot);
      const cleanup = await helperCleanupRequest(kept, helper.scope.id, helper.executionId);
      const result = cleanup ? await agent.deleteEphemeralConversation(helper.scope, cleanup.input, {
        assistantSelection: cleanup.assistantSelection,
        vibe64User: context.vibe64User
      }) : { ok: true };
      if (result?.ok !== true) throw new Error(result?.error || "The progress summary could not be closed.");
      await context.runtime.store.writeAgentRunEvent(context.sessionId, OPENCODE_AGENT_RUN_ID, {
        event: { kind: "reasoning-helper-closed" },
        patch: { reasoningSummaryHelper: null }
      });
      await removeTree(root);
      await forgetHelperExecution(kept, helper.scope.id);
    };
    // The existing renewal lease authorizes the same event writer only for this session.
    return renewal
      ? context.runtime.store.mutateSessionForRenewal(context.sessionId, cleanup)
      : cleanup();
  }

  function disposeReasoningSummary(state) {
    if (state.disposal) return state.disposal;
    state.closed = true;
    state.abortController.abort();
    state.disposal = Promise.resolve().then(async () => {
      await state.completion;
      await cleanupReasoningSummary(state.context);
      state.entries.clear();
      temporaryConversations.delete(state.key);
    }).finally(() => {
      state.disposal = null;
    });
    return state.disposal;
  }

  function publishOpenCodeProgress(sessionId, summary) {
    const key = progressKey(sessionId);
    const now = Date.now();
    const last = progressPublishedAt.get(key) || 0;
    if (!progressPublishes.has(key) && now - last >= OPENCODE_PROGRESS_PUBLISH_INTERVAL_MS) {
      progressPublishedAt.set(key, now);
      void publishSessionChanged(sessionId, {
        payload: { assistantProgress: summary },
        reason: "opencode-server-progress"
      }).catch((error) => logOperationalEvent(logger, "warn", {
        component: "vibe64.opencode",
        event: "vibe64.opencode.progress_publish_failed",
        sessionId: sessionId,
        code: error?.code,
        error: error?.message
      }, "OpenCode progress could not be published; the next update publishes it."));
      return;
    }
    if (progressPublishes.has(key)) {
      progressPublishes.get(key).summary = summary;
      return;
    }
    const timer = setTimeout(() => {
      const pending = progressPublishes.get(key);
      progressPublishes.delete(key);
      if (pending) {
        progressPublishedAt.set(key, Date.now());
        void publishSessionChanged(sessionId, {
          payload: { assistantProgress: pending.summary },
          reason: "opencode-server-progress"
        }).catch((error) => logOperationalEvent(logger, "warn", {
          component: "vibe64.opencode",
          event: "vibe64.opencode.progress_publish_failed",
          sessionId: sessionId,
          code: error?.code,
          error: error?.message
        }, "OpenCode progress could not be published; the next update publishes it."));
      }
    }, OPENCODE_PROGRESS_PUBLISH_INTERVAL_MS - (now - last));
    progressPublishes.set(key, { summary, timer });
  }

  function dropOpenCodeProgress(sessionId) {
    const key = progressKey(sessionId);
    const pending = progressPublishes.get(key);
    if (pending) {
      clearTimeout(pending.timer);
      progressPublishes.delete(key);
    }
    progressPublishedAt.delete(key);
  }

  async function publishConversationTurn(context = {}, turn = null, reason = "") {
    if (!turn) {
      return;
    }
    await publishSessionChanged(context.sessionId, {
      payload: {
        conversationStream: context.runtime.store.readConversationStream(context.sessionId),
        conversationLogPatch: {
          turn,
          type: "upsert-turn"
        }
      },
      reason
    });
  }

  async function writeReasoningMessage(context, entry, headline) {
    if (entry.writing) return entry.writing;
    if (entry.written || !headline) return;
    entry.writing = Promise.resolve().then(async () => {
      const turn = await context.runtime.store.writeConversationThinkingMessage(context.sessionId, {
        at: entry.at,
        messageId: entry.id,
        text: headline
      });
      entry.written = true;
      if (turn) await publishConversationTurn(context, turn, "opencode-server-reasoning");
    }).finally(() => {
      entry.writing = null;
    });
    return entry.writing;
  }

  async function projectReasoning(context, reasoning, options = {}) {
    const { complete = false, flush = false } = options;
    const state = turns.get(context.key)?.reasoning;
    if (!state || state.closed) return;
    for (const part of reasoning) {
      const id = conversationMessageId(part.messageId, part.partId, "reasoning");
      let entry = state.entries.get(id);
      if (!entry) {
        entry = { id, at: part.createdAt ? new Date(part.createdAt).toISOString() : "", written: false, queued: false };
        state.entries.set(id, entry);
      }
      entry.value = part.text;
      if (entry.written) continue;
      if (flush) {
        await writeReasoningMessage(context, entry, openCodeReasoningHeadline(entry.value));
        continue;
      }
      const partialHeadline = openCodeReasoningHeadline(entry.value);
      if (entry.queued || !(complete || part.complete || /[.!?…]$/u.test(partialHeadline))) continue;
      entry.queued = true;
      state.completion = state.completion.then(async () => {
        if (state.closed || entry.written) return;
        let headline = "";
        if (toText(entry.value).length >= OPENCODE_REASONING_SUMMARY_MIN_INPUT_CHARS) {
          try {
            headline = openCodeReasoningHeadline(await requestReasoningSummary(state, entry.value));
          } catch (error) {
            if (!state.abortController.signal.aborted) {
              vibe64SessionDebugLog("server.opencode.reasoning-summary.error", {
                error: vibe64SessionDebugError(error),
                sessionId: context.sessionId
              });
            }
          }
        }
        if (!state.closed) {
          await writeReasoningMessage(context, entry, headline || openCodeReasoningHeadline(entry.value));
        }
      }).catch((error) => {
        vibe64SessionDebugLog("server.opencode.reasoning-summary.error", {
          error: vibe64SessionDebugError(error),
          sessionId: context.sessionId
        });
      });
    }
  }

  return Object.freeze({
    cleanupReasoningSummary,
    disposeReasoningSummary,
    publishOpenCodeProgress,
    dropOpenCodeProgress,
    projectReasoning,
    publishConversationTurn
  });
}

export { createOpenCodeConversationPresentation, conversationMessageId, upstreamMessageId, OPENCODE_AGENT_RUN_ID };
