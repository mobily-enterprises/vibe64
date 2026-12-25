// A planned restart, as everything in the editor's process sees it (plannedRestartNotice.js has the notice's rules).
// One reader follows the host's notice file: while a valid notice is in force, every crucial operation is refused
// with a plain sentence naming the restart time, and what already runs is left alone. For the chats the notice is
// information only: it holds back none of their steps and starts none. The reader keeps its own
// durable record of each notice, keyed by its id, in the editor's private state (the terminals service gives it
// editor-private/planned-restarts): the chats told about it, the crucial operations and session commands running when it
// came and when the editor stopped, and how it ended. A session, which never writes there, can't plant one.
//
// How a notice ends:
// - The editor stops while it is in force and starts again at or after a minute before its restart time, finding no
//   notice file: it restarted. The chats that were working resume once, as after any orderly restart (their resume
//   names what was stopped). The editor's banner says so once.
// - It expires, or the host removes it, while the editor runs, or the editor starts again earlier than that: it did
//   not happen. The chats told about it hear so; nothing was stopped, so nothing carries on or needs clearing.
//
// A sleep's notice (the host stopping its machine while it is unused) is followed the same way, with its record's kind
// "sleep", but refuses nothing by itself: only while the host's readiness (PLANNED_SLEEP_READINESS_TOKEN) says the
// machine is still unused are crucial operations refused, in a sleep's words. The AI is told nothing about it. After it
// the editor's banner says when the workspace slept and woke.
//
// One process runs one editor server at a time: each server configures the reader as it starts
// (configurePlannedRestart), and everything else reads that one (plannedRestart()).

import { readdir, readFile, rm } from "node:fs/promises";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { AppError } from "@jskit-ai/kernel/server/runtime";
import { silentLogger } from "@jskit-ai/kernel/server/runtime/logger";
import { writeFileAtomic, writeFileAtomicSync, serializeByKey } from "./atomicFile.js";
import { logOperationalEvent } from "./logging.js";
import { sha256Hex } from "./sha256Hex.js";
import {
  PLANNED_RESTART_REFUSAL_CODE,
  crucialOperationLabel,
  plannedRestartNoticeFrom,
  plannedRestartRefusalMessage,
  plannedRestartResumeMessage,
  plannedRestartWarning,
  readBootId
} from "./plannedRestartNotice.js";

const RECORD_SCHEMA = "vibe64.planned-restart-record.v1";
const RECORD_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}\.json$/u;
// A machine's boot id, as its notice gave it: a saved record still in force names the boot its notice was written in.
const BOOT_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;
// How often the notice file is read; a notice names its restart's time, minutes ahead.
const POLL_MS = 5_000;
// An editor that started at or after this long before the restart time, with no notice file, is the restarted one.
const RESTART_START_SLACK_MS = 60_000;
const RECORDS_KEPT = 20;
const LISTED_MAX = 50;
// How long after a restart the editor's banner may still say what it stopped.
const RESTARTED_SHOWN_MS = 30 * 60_000;

const component = "vibe64.planned_restart";

/**
 * A host that stops its machine while it is unused provides its readiness for a planned sleep here: `isSleepReady`,
 * given the sleep's notice, is true only while the machine is still unused and takes that sleep.
 * @typedef {{ isSleepReady: (notice: { id: string }) => boolean }} PlannedSleepReadiness
 */
const PLANNED_SLEEP_READINESS_TOKEN = "vibe64.planned-sleep-readiness";
/** Without such a host: never ready, so a sleep's notice refuses nothing. @type {PlannedSleepReadiness} */
const NO_PLANNED_SLEEP_READINESS = Object.freeze({ isSleepReady: () => false });

// A tracked command whole, on one line: the AI's resume note names it so; the banner shows a short piece of it.
const commandText = command => String(command || "").replace(/\s+/gu, " ").trim();
const chatKey = chat => `${chat.sessionId}\n${chat.conversationId || ""}`;

/**
 * @param {object} [options]
 * @param {string} [options.noticeFile] the host's notice path; without one no notice is ever read
 * @param {string} [options.recordsRoot] where the durable records live; without one nothing is recorded
 * @param {object} [options.logger]
 * @param {() => number} [options.now]
 * @param {() => string} [options.bootId] this machine's boot id
 * @param {number} [options.startedAtMs] when this editor process started
 * @param {number} [options.pollMs]
 * @param {(notice: { id: string }) => boolean} [options.isSleepReady] whether the host's machine is still unused and
 *   takes the sleep this notice names (PlannedSleepReadiness); never, without a host that stops its machine
 */
function createPlannedRestart({
  noticeFile = "",
  recordsRoot = "",
  logger = silentLogger,
  now = Date.now,
  bootId = readBootId,
  startedAtMs = Date.now(),
  pollMs = POLL_MS,
  isSleepReady = NO_PLANNED_SLEEP_READINESS.isSleepReady
} = {}) {
  const machineBootId = noticeFile ? String(bootId() || "") : "";
  let notice = null;
  let record = null;
  let fileSeen = false;
  let restarted = null;
  // The sessions whose AI this process resumed after the planned restart it started after: the banner's "picked up".
  const resumedSessions = new Set();
  let polling = null;
  let pollTimer = null;
  let expiryTimer = null;
  let ready = null;
  const warned = new Set();
  const listeners = new Set();
  const crucial = new Map();
  const commands = new Map();
  const writes = new Map();
  // Each record as it was last saved: a write that was waiting writes that one, never an older copy over the stop's.
  const latest = new Map();
  const saving = new Set();

  const warn = (event, fields, message) => logOperationalEvent(logger, "warn", { component, event: `${component}.${event}`, ...fields }, message);
  const recordFile = id => path.join(recordsRoot, `${id}.json`);
  const current = () => (notice && now() < notice.expiresAtMs ? notice : null);
  const noticeTimes = ({ restartAt, expiresAt }) => ({ restartAt, expiresAt });
  const noticeOf = saved => ({
    id: saved.id,
    kind: saved.kind || "restart",
    restartAt: saved.restartAt,
    expiresAt: saved.expiresAt,
    reason: saved.reason,
    restartAtMs: Date.parse(saved.restartAt),
    expiresAtMs: Date.parse(saved.expiresAt)
  });

  function emit(event) {
    for (const listener of [...listeners]) {
      try {
        listener(event);
      } catch (error) {
        warn("listener_failed", { error: error?.message }, "A planned restart listener failed.");
      }
    }
  }

  function snapshot() {
    return {
      operations: [...crucial.values()].slice(0, LISTED_MAX).map(({ startedAt: _startedAt, ...entry }) => entry),
      commands: [...commands.values()].slice(0, LISTED_MAX)
    };
  }

  /** Keeps a record write in `saving` until it ends, so settled() can wait for it. */
  function track(promise) {
    const tracked = promise.finally(() => saving.delete(tracked));
    saving.add(tracked);
    return tracked;
  }

  /** Writes the record, after every earlier write of it. A failure is logged: the gate itself never depends on it. */
  function save(saved) {
    if (!recordsRoot) return Promise.resolve();
    latest.set(saved.id, saved);
    const write = () => writeFileAtomic(recordFile(saved.id), `${JSON.stringify(latest.get(saved.id))}\n`, { directoryMode: 0o700, fileMode: 0o600 });
    return track(serializeByKey(writes, saved.id, write)
      .catch(error => warn("record_failed", { noticeId: saved.id, error: error?.message }, "The planned restart's record could not be written.")));
  }

  /** Resolves once every record write started so far has finished. */
  async function settled() {
    if (!saving.size) return;
    await Promise.all([...saving]);
    await settled();
  }

  async function readRecords() {
    if (!recordsRoot) return [];
    const names = await readdir(recordsRoot).catch(() => []);
    const records = await Promise.all(names.filter(name => RECORD_NAME.test(name)).map(async name => {
      try {
        const saved = JSON.parse(await readFile(path.join(recordsRoot, name), "utf8"));
        return saved?.schema === RECORD_SCHEMA && `${saved.id}.json` === name ? saved : null;
      } catch {
        return null;
      }
    }));
    return records.filter(Boolean).sort((left, right) => String(left.noticedAt).localeCompare(String(right.noticedAt)));
  }

  async function pruneRecords() {
    const records = await readRecords();
    for (const old of records.slice(0, Math.max(0, records.length - RECORDS_KEPT))) {
      if (old.id !== record?.id) await rm(recordFile(old.id), { force: true }).catch(() => null);
    }
  }

  function scheduleExpiry() {
    clearTimeout(expiryTimer);
    if (!notice) return;
    const expiring = notice;
    expiryTimer = setTimeout(() => {
      if (notice === expiring) end("expired");
    }, Math.max(0, expiring.expiresAtMs - now()) + 5);
    expiryTimer.unref();
  }

  function begin(next, savedRecord) {
    notice = next;
    if (savedRecord?.state === "in-force") {
      // The window goes on after an earlier stop of this editor: the next stop is the one its record names.
      record = {
        ...savedRecord,
        kind: next.kind,
        restartAt: next.restartAt,
        expiresAt: next.expiresAt,
        reason: next.reason,
        stoppedAt: null,
        atRestart: null
      };
      void save(record);
      scheduleExpiry();
      return;
    }
    record = {
      schema: RECORD_SCHEMA,
      id: next.id,
      kind: next.kind,
      restartAt: next.restartAt,
      expiresAt: next.expiresAt,
      reason: next.reason,
      bootId: next.bootId,
      state: "in-force",
      noticedAt: new Date(now()).toISOString(),
      chats: [],
      atNotice: snapshot(),
      stoppedAt: null,
      atRestart: null,
      endedAt: null,
      restartedAt: null
    };
    void track(save(record).then(pruneRecords));
    scheduleExpiry();
    logOperationalEvent(
      logger,
      "warn",
      { component, event: `${component}.notice_started`, noticeId: next.id, kind: next.kind, ...noticeTimes(next) },
      next.kind === "sleep"
        ? "A planned sleep notice is in force: crucial operations pause only while the host is ready for it."
        : "A planned restart notice is in force: crucial operations are paused."
    );
    emit({ type: "started", notice: next, record });
  }

  function end(cause) {
    const ended = notice;
    const endedRecord = record;
    notice = null;
    record = null;
    clearTimeout(expiryTimer);
    if (!ended || !endedRecord) return;
    const saved = { ...endedRecord, state: cause, endedAt: new Date(now()).toISOString() };
    void save(saved);
    logOperationalEvent(
      logger,
      "warn",
      { component, event: `${component}.notice_ended`, noticeId: ended.id, cause },
      "The planned restart did not happen: crucial operations are open again."
    );
    emit({ type: "ended", notice: ended, cause, record: saved });
  }

  /** Reads the notice file once and follows what it says now. */
  async function readNotice() {
    let text = null;
    try {
      text = await readFile(noticeFile, "utf8");
    } catch (error) {
      if (!["ENOENT", "ENOTDIR"].includes(error?.code)) {
        const key = `read:${error?.code}`;
        if (!warned.has(key)) {
          warned.add(key);
          warn("notice_unreadable", { code: error?.code, error: error?.message }, "The planned restart notice could not be read; it is ignored.");
        }
      }
    }
    fileSeen = text !== null;
    const parsed = text === null ? null : plannedRestartNoticeFrom(text, { bootId: machineBootId, nowMs: now() });
    if (parsed?.ignored) {
      // One warning for each notice the file holds, however often it is read again.
      const key = sha256Hex(`${parsed.ignored}\n${text}`);
      if (!warned.has(key)) {
        warned.add(key);
        warn("notice_ignored", { reason: parsed.ignored }, `The planned restart notice is ignored: ${parsed.ignored}.`);
      }
    }
    return { next: parsed?.notice || null, text };
  }

  async function follow({ next }, savedRecords = null) {
    if (notice && (!next || next.id !== notice.id)) end(now() >= notice.expiresAtMs ? "expired" : "cancelled");
    if (!next) return;
    if (notice?.id === next.id) {
      if (notice.kind !== next.kind || notice.restartAtMs !== next.restartAtMs || notice.expiresAtMs !== next.expiresAtMs ||
        notice.reason !== next.reason) {
        begin(next, record);
      }
      return;
    }
    const known = savedRecords || await readRecords();
    begin(next, known.find(saved => saved.id === next.id) || null);
  }

  async function poll() {
    if (!noticeFile) return;
    if (polling) return polling;
    polling = (async () => follow(await readNotice()))().catch(error => {
      warn("poll_failed", { error: error?.message }, "The planned restart notice could not be followed.");
    }).finally(() => {
      polling = null;
    });
    return polling;
  }

  /**
   * The editor's first look: a record this process's start shows restarted, ended or still in force, then the notice
   * as it is. Never rejects.
   */
  async function decide() {
    const savedRecords = await readRecords();
    const seen = noticeFile ? await readNotice() : { next: null, text: null };
    // Only a record this editor wrote reaches here: the records are in its private state, which no session writes. Of
    // those, only one that names the boot its notice was written in is still in force (every notice names one).
    for (const saved of savedRecords.filter(entry => entry.state === "in-force" && BOOT_ID.test(String(entry.bootId || "")))) {
      if (seen.next?.id === saved.id) continue;
      const startedLate = startedAtMs >= Date.parse(saved.restartAt) - RESTART_START_SLACK_MS;
      if (startedLate && !fileSeen) {
        restarted = { ...saved, state: "restarted", restartedAt: new Date(startedAtMs).toISOString() };
        await save(restarted);
        logOperationalEvent(
          logger,
          "warn",
          { component, event: `${component}.restarted`, noticeId: saved.id },
          "The editor restarted for the planned restart: what was working resumes."
        );
        emit({ type: "restarted", record: restarted });
      } else {
        const ended = { ...saved, state: "cancelled", endedAt: new Date(now()).toISOString() };
        await save(ended);
        emit({ type: "ended", notice: noticeOf(saved), cause: "cancelled", record: ended });
      }
    }
    await follow(seen, savedRecords);
  }

  /** Starts following the notice file; resolves once this process's start is decided. Never rejects. */
  function start() {
    if (ready) return ready;
    ready = decide().catch(error => warn("start_failed", { error: error?.message }, "The planned restart records could not be read."));
    if (noticeFile && pollMs > 0) {
      pollTimer = setInterval(() => void poll(), pollMs);
      pollTimer.unref();
    }
    return ready;
  }

  /** Stops following the notice file; resolves once the records being written are written. */
  function stop() {
    clearInterval(pollTimer);
    clearTimeout(expiryTimer);
    pollTimer = null;
    listeners.clear();
    return settled();
  }

  /** The notice that refuses crucial operations now: a restart's in force, or a sleep's while the host is ready for it. */
  function refusing() {
    const active = current();
    return active && (active.kind !== "sleep" || isSleepReady(active)) ? active : null;
  }

  /**
   * A crucial operation's refusal while a notice is in force (a sleep's only while the host is ready for it), or null.
   * `typicalMs` is how long the operation usually takes: one that would not finish before the restart is refused, which
   * every start in the window is.
   * @param {{ operation: string, label?: string, typicalMs?: number, after?: string }} input
   * @returns {{ code: string, message: string, restartAt: string } | null}
   */
  function refusal({ operation, label = "", after = "" } = {}) {
    const active = refusing();
    if (!active) return null;
    return {
      code: PLANNED_RESTART_REFUSAL_CODE,
      message: plannedRestartRefusalMessage(active, operation, now(), { label, after }),
      restartAt: active.restartAt
    };
  }

  /** Throws a crucial operation's refusal while a notice is in force. */
  function refuse(operation, options = {}) {
    const refused = refusal({ ...options, operation });
    if (!refused) return;
    throw new AppError(409, refused.message, {
      code: refused.code,
      details: { restartAt: refused.restartAt, operation }
    });
  }

  /**
   * Refuses a crucial operation while a notice is in force; otherwise records it as running until `end()`, so the
   * notice's record names it when the notice comes or the editor stops.
   * @param {string} operation
   * @param {{ sessionId?: string, label?: string }} [options]
   */
  function beginCrucial(operation, { sessionId = "", label = "" } = {}) {
    refuse(operation, { label });
    const token = randomUUID();
    crucial.set(token, {
      operation,
      label: crucialOperationLabel(operation, label),
      sessionId: String(sessionId || ""),
      startedAt: new Date(now()).toISOString()
    });
    let ended = false;
    return Object.freeze({
      end() {
        if (ended) return;
        ended = true;
        crucial.delete(token);
      }
    });
  }

  /**
   * The crucial operations running now, notice or not, each by its operation id and when it began: a host that stops
   * the machine while it is unused reads them as use.
   * @returns {{ id: string, startedAt: string }[]}
   */
  function crucialRunning() {
    return [...crucial.values()].map(entry => ({ id: entry.operation, startedAt: entry.startedAt }));
  }

  /** A session command running until `end()`, named by the notice's record. */
  function trackCommand(sessionId, command) {
    const token = randomUUID();
    commands.set(token, { sessionId: String(sessionId || ""), command: commandText(command) });
    return Object.freeze({ end: () => void commands.delete(token) });
  }

  /** The note for an AI turn starting now, or "" outside a restart's window: a sleep tells the AI nothing. */
  function warning() {
    const active = current();
    return active && active.kind !== "sleep" ? plannedRestartWarning(active, now()) : "";
  }

  /**
   * Records a chat told about the notice in force: steered, or a turn led by the note.
   * @param {{ sessionId: string, conversationId?: string, sessionName?: string, steered?: boolean }} chat
   */
  function noteTold({ sessionId, conversationId = "", sessionName = "", steered = false }) {
    if (!current() || !record) return;
    const key = chatKey({ sessionId, conversationId });
    if (record.chats.some(chat => chatKey(chat) === key) || record.chats.length >= LISTED_MAX) return;
    record = { ...record, chats: [...record.chats, { sessionId, conversationId, sessionName: String(sessionName || ""), steered }] };
    void save(record);
  }

  /** Records, as the editor stops in the window, what it stops. Synchronous: the stop never waits. */
  function recordStop() {
    if (!current() || !record || !recordsRoot || record.stoppedAt) return;
    record = { ...record, stoppedAt: new Date(now()).toISOString(), atRestart: snapshot() };
    latest.set(record.id, record);
    try {
      writeFileAtomicSync(recordFile(record.id), `${JSON.stringify(record)}\n`, { directoryMode: 0o700, fileMode: 0o600 });
    } catch (error) {
      warn("stop_record_failed", { noticeId: record.id, error: error?.message }, "The planned restart's stop could not be recorded.");
    }
    // A write already under way renames its older copy over this one when it ends: the stop's is written again after it.
    if (writes.has(record.id)) void save(record);
  }

  /** What the restart stopped in one session, in words. */
  function stoppedIn(saved, sessionId) {
    const at = saved.atRestart || saved.atNotice || { operations: [], commands: [] };
    return [
      "your turn",
      ...at.operations.filter(entry => entry.sessionId === sessionId).map(entry => entry.label),
      ...at.commands.filter(entry => entry.sessionId === sessionId).map(entry => `the command \`${entry.command}\``)
    ];
  }

  /**
   * The note that leads a turn this process resumes after the planned restart, or "" when it did not restart for one.
   * @param {{ sessionId: string }} chat
   */
  async function resumeNote({ sessionId }) {
    await (ready || Promise.resolve());
    if (!restarted) return "";
    const at = Date.parse(restarted.stoppedAt || restarted.restartAt);
    return plannedRestartResumeMessage(at, stoppedIn(restarted, String(sessionId || "")));
  }

  /**
   * Records a session whose AI this process resumed after the planned restart: only these are the banner's sessions
   * that picked up where they left off, never the chats only told of the notice (a turn the restart did not cut, or
   * one Vibe64 did not resume, is told and not resumed).
   * @param {{ sessionId: string }} chat
   */
  function noteResumed({ sessionId }) {
    if (restarted && sessionId) resumedSessions.add(String(sessionId));
  }

  /**
   * What the editor's banner shows: the notice in force, and for a while after the restart (or the sleep) its kind,
   * when the workspace stopped (`restartedAt`) and when this editor started again (`backAt`), the sessions whose AI
   * picked up (`sessions`) and what it stopped.
   */
  function status() {
    const active = current();
    const names = new Map((restarted?.chats || []).map(chat => [chat.sessionId, chat.sessionName]));
    const at = restarted ? restarted.atRestart || restarted.atNotice : null;
    const shown = restarted && now() - Date.parse(restarted.restartedAt) < RESTARTED_SHOWN_MS;
    return {
      active: active ? { id: active.id, kind: active.kind, ...noticeTimes(active), reason: active.reason } : null,
      restarted: shown ? {
        id: restarted.id,
        kind: restarted.kind || "restart",
        restartedAt: restarted.stoppedAt || restarted.restartAt,
        backAt: restarted.restartedAt,
        reason: restarted.reason,
        sessions: resumedSessions.size,
        stopped: [
          ...at.operations.map(entry => ({ label: entry.label, sessionName: names.get(entry.sessionId) || "" })),
          // A page still running an earlier client shows only the label.
          ...at.commands.map(entry => ({ label: "the command", command: entry.command, sessionName: names.get(entry.sessionId) || "" }))
        ]
      } : null
    };
  }

  /** The record of the planned restart this process started after, or null. */
  function restartedRecord() {
    return restarted;
  }

  /** @param {(event: { type: string, notice?: object, cause?: string, record: object }) => void} listener */
  function onChange(listener) {
    listeners.add(listener);
    return () => void listeners.delete(listener);
  }

  return Object.freeze({
    beginCrucial,
    crucialRunning,
    current,
    noteResumed,
    noteTold,
    onChange,
    poll,
    get ready() {
      return ready || Promise.resolve();
    },
    recordStop,
    refusal,
    refuse,
    restartedRecord,
    resumeNote,
    settled,
    start,
    status,
    stop,
    trackCommand,
    warning
  });
}

// readable-check: allow module-state - shared resource: one editor server per process follows one notice file, which every operation's gate reads
let processPlannedRestart = createPlannedRestart();

/**
 * Makes this the process's reader, replacing (and stopping) the one before; the next server of a process that runs
 * several, as tests do, starts with its own.
 * @param {Parameters<typeof createPlannedRestart>[0]} options
 */
function configurePlannedRestart(options) {
  processPlannedRestart.stop();
  processPlannedRestart = createPlannedRestart(options);
  return processPlannedRestart;
}

/** The process's planned restart reader. */
function plannedRestart() {
  return processPlannedRestart;
}

/**
 * Throws a crucial operation's refusal while a planned restart notice is in force.
 * @param {string} operation an id from CRUCIAL_OPERATIONS
 * @param {{ label?: string, after?: string }} [options]
 */
function refuseDuringPlannedRestart(operation, options) {
  processPlannedRestart.refuse(operation, options);
}

/**
 * Refuses a crucial operation while a notice is in force; otherwise tracks it until `end()`.
 * @param {string} operation
 * @param {{ sessionId?: string, label?: string }} [options]
 */
function beginCrucialOperation(operation, options) {
  return processPlannedRestart.beginCrucial(operation, options);
}

/**
 * Runs a crucial operation: refused while a notice is in force, otherwise tracked while it runs.
 * @template T
 * @param {string} operation
 * @param {{ sessionId?: string, label?: string }} options
 * @param {() => Promise<T>} run
 * @returns {Promise<T>}
 */
async function withCrucialOperation(operation, options, run) {
  const crucial = processPlannedRestart.beginCrucial(operation, options);
  try {
    return await run();
  } finally {
    crucial.end();
  }
}

export {
  NO_PLANNED_SLEEP_READINESS,
  PLANNED_SLEEP_READINESS_TOKEN,
  beginCrucialOperation,
  configurePlannedRestart,
  createPlannedRestart,
  plannedRestart,
  refuseDuringPlannedRestart,
  withCrucialOperation
};
