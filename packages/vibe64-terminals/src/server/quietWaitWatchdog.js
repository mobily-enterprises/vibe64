// The quiet-wait watchdog: a Main turn whose reply is written and that waits only on its background items (commands
// or agents its engine runs beside it) can wait for ever on something that never started or no longer works. Once
// its items have all been quiet for QUIET_WAIT_MS, with no chat event either, Vibe64 wakes the turn's AI with one note,
// as Vibe64's and not the person's words: each quiet item, how long it has been quiet and its last output line,
// asking whether it still works or waits on something that never started. Once per quiet stretch: a task's own activity
// (its progress, taskActivity) or an event of the person's or the AI's starts a new one, never the note itself: neither
// its admission, which comes while it is delivered, nor the AI's reply to it, for which the turn leaves its background
// wait and comes back to it (away). The page shows the stretch from the wake until it ends. The timer lives in the server
// that owns the turn, only in memory, and stops with the turn. The same note path wakes a turn that repeats one command
// (agentCommandRepeats.js).

import { toText as text } from "@jskit-ai/kernel/shared/support/normalize";
import { logOperationalEvent } from "@local/vibe64-core/server/logging";
import { projectSessionKey } from "@local/vibe64-core/server/projectRequestContext";

const MINUTE_MS = 60_000;
const QUIET_WAIT_MS = 10 * MINUTE_MS;
const NO_OUTPUT = "no output yet";
// A task seen working whose progress carried no line of output.
const NO_LINE = "none shown in its progress";
const OUTPUT_CHARACTERS = 200;

const minutes = (ms) => `${Math.max(1, Math.floor(ms / MINUTE_MS))} min`;

/** When the item was last seen working: its activity this wait saw, else the output time its record keeps; or NaN. */
function activeAt(item, seen) {
  return seen?.outputAt ?? Date.parse(text(item.outputAt));
}

/**
 * An item's last output line, as its activity or its record keeps it, cut short; for an item seen working without one,
 * that none was shown; otherwise "no output yet".
 */
function lastOutputLine(item, seen) {
  const lines = text(seen?.lastOutput || item?.lastOutput).split(/\r?\n/u).map((line) => line.trim()).filter(Boolean);
  const line = lines.at(-1) || "";
  if (!line) return Number.isFinite(activeAt(item, seen)) ? NO_LINE : NO_OUTPUT;
  const cut = line.length > OUTPUT_CHARACTERS ? `${line.slice(0, OUTPUT_CHARACTERS - 1)}…` : line;
  return `"${cut.replaceAll("`", "'")}"`;
}

/** What starts a new stretch: the items' ids, statuses and output. */
function itemsKey(items) {
  return JSON.stringify(items.map((item) => [item.id, item.status || "", text(item.lastOutput), text(item.outputAt)]));
}

/**
 * Since when the item has been quiet: its last activity; with none seen, its start or the stretch's, whichever is later
 * (what it did before the stretch was not seen).
 */
function quietSince(item, seen, stretchMs) {
  const active = activeAt(item, seen);
  if (Number.isFinite(active)) return active;
  const started = Date.parse(text(item.startedAt));
  return Number.isFinite(started) ? Math.max(started, stretchMs) : stretchMs;
}

function quietNote({ items, activity, stretchMs }, nowMs) {
  const listed = items.map((item) => {
    const label = text(item.label);
    const seen = activity.get(item.id);
    return `\`${item.id}\`${label ? ` (${label.replaceAll("`", "'")})` : ""}: quiet for ${minutes(nowMs - quietSince(item, seen, stretchMs))},` +
      ` last output ${lastOutputLine(item, seen)}`;
  });
  return [
    `Vibe64 noticed this turn has waited ${minutes(nowMs - stretchMs)} on its background tasks with no output from them`,
    `and nothing else happening in the chat. ${listed.join("; ")}.`,
    "For each one: does it still work, or does it wait on something that never started?",
    "Stop what can no longer finish; when you keep waiting, say for what and until when.",
    "This note comes once per quiet stretch."
  ].join(" ");
}

/**
 * @param {object} dependencies
 * @param {(sessionId: string, message: string) => Promise<unknown>} dependencies.note Vibe64's note to the session's
 *   running Main turn (mainChatNote.js's steer, for the person whose request it runs)
 * @param {import("@jskit-ai/kernel/server/types").RuntimeLogger} [dependencies.logger]
 * @param {() => number} [dependencies.now]
 * @param {(run: () => void, ms: number) => unknown} [dependencies.setTimer]
 * @param {(timer: unknown) => void} [dependencies.clearTimer]
 * @param {number} [dependencies.quietMs]
 */
function createQuietWaitWatchdog({
  note,
  logger = null,
  now = Date.now,
  setTimer = (run, ms) => setTimeout(run, ms).unref(),
  clearTimer = clearTimeout,
  quietMs = QUIET_WAIT_MS
}) {
  /**
   * Both maps are kept by project and session (projectSessionKey, of the project each call runs in): a session's id is
   * unique only within its project, so one project's turn never ends, restarts or hides another's wait of the same id.
   * answering: the turn left its background wait after the note, to answer it; activity: each item's last progress seen
   * @type {Map<string, { slot: string, turnId: string, items: object[], key: string, stretchMs: number, woke: boolean,
   *   answering: boolean, activity: Map<string, { outputAt: number, lastOutput: string }>, timer: unknown, onShown: () => unknown }>}
   */
  const waits = new Map();
  /** Each session's notes being delivered: what happens in its chat meanwhile is the note's own admission. */
  const delivering = new Map();

  function noteFailed(sessionId) {
    return (error) => {
      if (!logger) return;
      logOperationalEvent(logger, "warn", {
        code: error?.code,
        component: "vibe64.quiet_wait",
        error: error?.message,
        event: "vibe64.quiet_wait.note_failed",
        sessionId
      }, "Vibe64's note to a waiting turn failed; the turn itself was not affected.");
    };
  }

  /**
   * Vibe64's note to the session's running Main turn; a failure is only logged.
   * @param {string} sessionId
   * @param {string} message
   */
  function sendNote(sessionId, message) {
    return deliver(sessionId, projectSessionKey(sessionId), message);
  }

  /** sendNote's delivery, counted under the session's key (`slot`), which a timer's wake carries from its watch. */
  async function deliver(sessionId, slot, message) {
    delivering.set(slot, (delivering.get(slot) || 0) + 1);
    try {
      return await note(sessionId, message);
    } catch (error) {
      noteFailed(sessionId)(error);
      return null;
    } finally {
      const left = delivering.get(slot) - 1;
      if (left) delivering.set(slot, left);
      else delivering.delete(slot);
    }
  }

  /** Tells the page what read() shows changed: the stretch went quiet, or a quiet one ended. */
  function shownChanged(sessionId, wait) {
    try {
      void Promise.resolve(wait.onShown()).catch(noteFailed(sessionId));
    } catch (error) {
      noteFailed(sessionId)(error);
    }
  }

  function schedule(sessionId, wait) {
    if (wait.timer !== undefined) clearTimer(wait.timer);
    wait.timer = setTimer(() => fire(sessionId, wait), Math.max(0, wait.stretchMs + quietMs - now()));
  }

  function fire(sessionId, wait) {
    wait.timer = undefined;
    if (waits.get(wait.slot) !== wait || wait.woke) return;
    const nowMs = now();
    // A clock that ran slow against its timer waits the rest.
    if (nowMs - wait.stretchMs < quietMs) return schedule(sessionId, wait);
    wait.woke = true;
    void deliver(sessionId, wait.slot, quietNote(wait, nowMs));
    shownChanged(sessionId, wait);
  }

  /**
   * The session's Main turn waits only on these background items: its reply is written. A new turn, or items whose
   * ids, statuses or output changed, start a new quiet stretch; the same items keep the stretch going, also when the turn
   * comes back from answering the note.
   * @param {string} sessionId
   * @param {{ turnId: string, items: Array<{ id: string, label?: string, status?: string, startedAt?: string,
   *   lastOutput?: string, outputAt?: string }>, onShown?: () => unknown }} waiting onShown: called when what read()
   *   shows changes (the stretch went quiet, after the note, or a quiet stretch ended), so the page can say so
   */
  function watch(sessionId, { turnId, items, onShown = () => undefined }) {
    const listed = Array.isArray(items) ? items.filter((item) => text(item?.id)) : [];
    if (!sessionId || !turnId || !listed.length) return stop(sessionId);
    const key = itemsKey(listed);
    const slot = projectSessionKey(sessionId);
    const wait = waits.get(slot);
    if (wait?.turnId === turnId) {
      wait.items = listed;
      wait.onShown = onShown;
      wait.answering = false;
      if (wait.key !== key) {
        wait.key = key;
        restart(sessionId, wait);
      }
      return;
    }
    stop(sessionId);
    const started = {
      slot,
      turnId,
      items: listed,
      key,
      stretchMs: now(),
      woke: false,
      answering: false,
      activity: new Map(),
      timer: undefined,
      onShown
    };
    waits.set(slot, started);
    schedule(sessionId, started);
  }

  function restart(sessionId, wait) {
    const woke = wait.woke;
    wait.stretchMs = now();
    wait.woke = false;
    wait.answering = false;
    schedule(sessionId, wait);
    if (woke) shownChanged(sessionId, wait);
  }

  /**
   * Something happened in the session's chat (a message, the turn's state, a task's own change): a new quiet stretch,
   * unless it is Vibe64's own note's: its admission, which comes while the note is delivered, or the AI's reply to it.
   * A message admitted into the turn while the AI answers the note is someone's own (the person's): the turn works on,
   * not waits, so the wait ends, and the next watch (the turn back in its background wait) starts a fresh stretch.
   * @param {string} sessionId
   * @param {{ admitted?: boolean }} [event] admitted: a message was admitted into the turn
   */
  function activity(sessionId, { admitted = false } = {}) {
    const slot = projectSessionKey(sessionId);
    const wait = waits.get(slot);
    if (!wait || delivering.has(slot)) return;
    if (!wait.answering) restart(sessionId, wait);
    else if (admitted) stop(sessionId);
  }

  /**
   * One of the items the turn waits on reported progress (Claude's task frames): it works, so a new quiet stretch, and
   * the item has been quiet only since now, its last output line the progress's, if it carried one. While the AI
   * answers the note the turn works, not waits: the wait ends, and the next watch starts a fresh stretch.
   * @param {string} sessionId
   * @param {string} itemId
   * @param {string} [output]
   */
  function taskActivity(sessionId, itemId, output = "") {
    const wait = waits.get(projectSessionKey(sessionId));
    if (!wait?.items.some((item) => item.id === itemId)) return;
    if (wait.answering) return stop(sessionId);
    const lastOutput = text(output) || wait.activity.get(itemId)?.lastOutput || "";
    wait.activity.set(itemId, { outputAt: now(), lastOutput });
    restart(sessionId, wait);
  }

  /**
   * The session's turn left its background wait, though it still has background items: it works again. After the note
   * that is the AI answering it, so the stretch goes on, shown, until the turn comes back to the wait (watch), unless a
   * message admitted meanwhile or a task's progress ends it; otherwise the wait is over.
   * @param {string} sessionId
   */
  function away(sessionId) {
    const wait = waits.get(projectSessionKey(sessionId));
    if (wait?.woke) wait.answering = true;
    else stop(sessionId);
  }

  /** The session's turn no longer waits only on background items, or ended. @param {string} sessionId */
  function stop(sessionId) {
    const slot = projectSessionKey(sessionId);
    const wait = waits.get(slot);
    if (!wait) return;
    if (wait.timer !== undefined) clearTimer(wait.timer);
    waits.delete(slot);
    if (wait.woke) shownChanged(sessionId, wait);
  }

  /**
   * The quiet stretch the page shows, once it has lasted QUIET_WAIT_MS: its start and how many items it waits on.
   * @param {string} sessionId
   * @param {string} turnId
   * @returns {{ since: string, items: number } | null}
   */
  function read(sessionId, turnId) {
    const wait = waits.get(projectSessionKey(sessionId));
    if (!wait?.woke || wait.turnId !== turnId) return null;
    return { since: new Date(wait.stretchMs).toISOString(), items: wait.items.length };
  }

  return Object.freeze({
    activity,
    away,
    note: sendNote,
    read,
    stop,
    taskActivity,
    watch
  });
}

/** For a host with no watchdog: nothing is watched, and a note goes nowhere. */
const NO_QUIET_WAIT_WATCHDOG = Object.freeze({
  activity() {},
  away() {},
  taskActivity() {},
  note: async () => null,
  read: () => null,
  stop() {},
  watch() {}
});

export {
  NO_QUIET_WAIT_WATCHDOG,
  QUIET_WAIT_MS,
  createQuietWaitWatchdog
};
