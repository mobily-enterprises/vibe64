// A turn that ends without finishing and without the person stopping it: what ended it, the permanent entry in its
// chat's history, the note its AI gets when it is resumed, and the words that stop it. A chat's turn is resumed by
// itself only when a planned, recoverable stop cut it (resumesByItself); every other end leaves it to the person's next message
// (assistantRoutingInterruptions.js: a plan waits for the person, still on). Goals and AI tasks keep their own resume
// and the rule that stops a loop.
//
// A server run is one editor process's life. Each writes a small record in the system root as it starts and adds its
// stop as it shuts down; a run whose record has no stop ended without shutting down. A turn's request names the run
// that sent it (`serverRunId`), so the next run tells an orderly stop, an update (the stopped run's version differs)
// and an unexpected one apart, and the crash record (vibe64-core's crashRecords.js) names what crashed.

import { randomUUID } from "node:crypto";
import { readdir, readFile, rm } from "node:fs/promises";
import path from "node:path";
import { writeFileAtomic, writeFileAtomicSync } from "@local/vibe64-core/server/atomicFile";
import { crashForInterruptedTurn, recordVibe64CrashResumedTurns } from "@local/vibe64-core/server/crashRecords";
import { crashMessage } from "@local/vibe64-core/shared/crashText";
import { logOperationalEvent } from "@local/vibe64-core/server/logging";
import { VIBE64_ASSISTANT_ACCESS_ERROR_CODES } from "@local/vibe64-runtime/shared";
import {
  TURN_INTERRUPTION_CAUSES as INTERRUPTION_CAUSE,
  TURN_RESUME_LOOP_LIMIT,
  TURN_RESUME_PLANNED_LOOP_LIMIT,
  turnInterruptionHeadline,
  turnInterruptionLines,
  turnInterruptionLoopError,
  turnInterruptionPlanned,
  utcClock
} from "../shared/turnInterruptionText.js";

/**
 * Interruptions in a row: each came within this time of the resume before it. systemd restarts a crashed editor
 * within seconds and the editor is ready again well inside a minute, so a turn that brings the server down (or keeps
 * losing its engine) is interrupted again within a minute or two of each resume. Ten minutes catches that with room
 * for a slow start, while a long turn or goal hit by unrelated ends (two crashes hours apart, say) still resumes each
 * time.
 */
const TURN_RESUME_LOOP_WINDOW_MS = 10 * 60_000;
const SERVER_RUNS_DIR = "server-runs";
const SERVER_RUNS_KEPT = 20;
// Enough for the longest run the loop rule reads: the planned stops before the last one it allows.
const INTERRUPTIONS_KEPT = TURN_RESUME_PLANNED_LOOP_LIMIT - 1;
const RUN_ID_PATTERN = /^[0-9a-f-]{36}$/u;

/**
 * When a process started, in clock ticks since boot (field 22 of Linux's /proc/<pid>/stat), or null where there is
 * no /proc. With its pid it names one process: a pid reused after a crash has another start.
 * @param {number | string} pid
 */
async function processStart(pid) {
  try {
    const stat = await readFile(`/proc/${pid}/stat`, "utf8");
    // The command name (field 2) is parenthesised and may hold spaces; the fields after it are plain.
    return stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19] || null;
  } catch {
    return null;
  }
}

/**
 * This editor process's run: its record in `<systemRoot>/server-runs`, written as it starts; its planned stop; how an
 * earlier run ended, seen from this one; and how many of the turns a crash interrupted it resumed, which the crash's
 * record keeps. Without a system root nothing is written and an earlier run reads as unknown.
 * @param {{ systemRoot?: string, version?: string | null, now?: () => number, logger?: object }} options version: the
 *   app's (studioAppVersion), which tells an update from a restart; null when unknown
 */
function createServerRun({ systemRoot = "", version = null, now = Date.now, logger = null } = {}) {
  const id = randomUUID();
  const startedAt = new Date(now()).toISOString();
  const folder = systemRoot ? path.join(systemRoot, SERVER_RUNS_DIR) : "";
  const record = { id, pid: process.pid, processStart: null, startedAt, version: version || null, stoppedAt: null, stopReason: "" };
  const fileOf = runId => path.join(folder, `${runId}.json`);
  // Each crash this run met: how many of its interrupted turns it resumed, and the count's latest write.
  const crashResumes = new Map();
  const warn = (error, message) => {
    if (!logger) return;
    logOperationalEvent(logger, "warn", {
      component: "vibe64.turn_resume",
      event: "vibe64.turn_resume.server_run_record_failed",
      error: error?.message,
      code: error?.code
    }, message);
  };

  async function write() {
    if (!folder) return;
    await writeFileAtomic(fileOf(id), `${JSON.stringify(record)}\n`, { directoryMode: 0o770, fileMode: 0o660 });
  }

  /** An earlier run's record, or null when it is unknown. @param {string} runId */
  async function read(runId) {
    if (!folder || !RUN_ID_PATTERN.test(String(runId || ""))) return null;
    try {
      return JSON.parse(await readFile(fileOf(runId), "utf8"));
    } catch {
      return null;
    }
  }

  // The run that started last before this one, which a task left without its sender's run was left by.
  let previousRunId = "";
  let startDone = false;
  // Writes this run's record, finds the one before it and removes the oldest beyond those kept. Never throws.
  const started = (async () => {
    record.processStart = await processStart(process.pid);
    try {
      await write();
      if (!folder) return;
      const names = (await readdir(folder)).filter(name => name.endsWith(".json") && RUN_ID_PATTERN.test(name.slice(0, -5)));
      const runs = (await Promise.all(names.map(async name => ({ name, id: name.slice(0, -5), at: (await read(name.slice(0, -5)))?.startedAt || "" }))))
        .sort((left, right) => left.at.localeCompare(right.at));
      previousRunId = runs.filter(run => run.id !== id && run.at <= startedAt).at(-1)?.id || "";
      for (const run of runs.slice(0, Math.max(0, runs.length - SERVER_RUNS_KEPT))) {
        if (run.id !== id && run.id !== previousRunId) await rm(path.join(folder, run.name), { force: true });
      }
    } catch (error) {
      warn(error, "This server run's record could not be written; the turns it leaves are reported without their cause.");
    }
  })().finally(() => {
    startDone = true;
  });

  /**
   * Records that this run is shutting down in order. Once this run's record is written, as it is long before any stop,
   * the stop is written synchronously as it begins: a stop past its deadline exits at once (server.js), and an
   * asynchronous write then never lands, so the next run read the turns it cut as a crash's and resumed none (22 Dec
   * 2026, 1 s into a planned restart's stop). Never throws.
   * @param {string} reason
   */
  async function recordPlannedStop(reason = "server-shutdown") {
    if (!startDone) await started;
    if (record.stoppedAt) return;
    record.stoppedAt = new Date(now()).toISOString();
    record.stopReason = String(reason || "server-shutdown");
    if (!folder) return;
    try {
      writeFileAtomicSync(fileOf(id), `${JSON.stringify(record)}\n`, { directoryMode: 0o770, fileMode: 0o660 });
    } catch (error) {
      warn(error, "This server run's planned stop could not be recorded; its interrupted turns will read as an unexpected stop.");
    }
  }

  /**
   * How the run that sent a turn ended, or null when it is this run (which has not ended).
   * @param {string} runId the request's `serverRunId`; "" for a request an older Vibe64 sent
   * @returns {Promise<{ cause: string, at: string, crashMessage?: string, crashId?: string, unknownRun?: boolean } | null>}
   */
  async function endOf(runId) {
    if (runId === id) return null;
    await started;
    const previous = await read(runId);
    if (previous?.stoppedAt) {
      const updated = Boolean(previous.version && record.version && previous.version !== record.version);
      return { cause: updated ? INTERRUPTION_CAUSE.UPDATE : INTERRUPTION_CAUSE.RESTART, at: previous.stoppedAt };
    }
    // No stop recorded: the run ended without shutting down, or it is unknown (an older Vibe64 sent the turn, or its
    // record is gone). A known run's first crash record from its start on says what happened and when; an unknown
    // run's start is unknown, so no record is taken for its own.
    const crash = systemRoot && previous?.startedAt
      ? await crashForInterruptedTurn({ systemRoot, startedAt: previous.startedAt }).catch(() => null)
      : null;
    if (crash) return { cause: INTERRUPTION_CAUSE.CRASH, at: crash.at || startedAt, crashMessage: crashMessage(crash), crashId: crash.id };
    return { cause: INTERRUPTION_CAUSE.CRASH, at: startedAt, ...(previous ? {} : { unknownRun: true }) };
  }

  /** How the run before this one ended, for work left without naming the run that sent it. */
  async function previousEnd() {
    await started;
    return endOf(previousRunId);
  }

  /**
   * Whether the process of an earlier run still runs: during a brief overlap (a restart that starts the next server
   * before the last has exited) its turns are its own, so this run leaves them to it. Its pid must still name the
   * same process: on Linux its start must match too, so a pid reused after a crash, or one on another machine after a
   * move, reads as ended.
   * @param {string} runId
   */
  async function isRunning(runId) {
    if (!runId || runId === id) return false;
    const previous = await read(runId);
    const pid = Number(previous?.pid);
    if (!Number.isSafeInteger(pid) || pid <= 0 || pid === process.pid) return false;
    try {
      process.kill(pid, 0);
    } catch (error) {
      if (error?.code !== "EPERM") return false;
    }
    if (!previous.processStart) return true;
    return await processStart(pid) === previous.processStart;
  }

  /**
   * Counts one interrupted turn of a crash, resumed or not, into the crash's record (its `resumed`). Never throws.
   * @param {string} crashId
   * @param {boolean} resumed
   */
  async function countCrashTurn(crashId, resumed) {
    if (!systemRoot || !crashId) return;
    const counted = crashResumes.get(crashId) || { resumed: 0, write: Promise.resolve() };
    if (resumed) counted.resumed += 1;
    const total = counted.resumed;
    counted.write = counted.write.then(() => recordVibe64CrashResumedTurns({ systemRoot, id: crashId, resumed: total }))
      .catch(error => warn(error, "The crash record could not be told how many interrupted turns were resumed."));
    crashResumes.set(crashId, counted);
    await counted.write;
  }

  return Object.freeze({
    id,
    startedAt,
    started,
    endOf,
    previousEnd,
    isRunning,
    recordPlannedStop,
    read,
    countCrashTurn
  });
}

/** A server run that records nothing, for callers without a system root: every turn is this run's own. */
const NO_SERVER_RUN = Object.freeze({
  id: "",
  startedAt: "",
  started: Promise.resolve(),
  endOf: async () => null,
  previousEnd: async () => null,
  isRunning: async () => false,
  recordPlannedStop: async () => {},
  read: async () => null,
  countCrashTurn: async () => {}
});

// What an engine adds to its own failure message, which the red entry replaces with what Vibe64 did.
const SEND_A_MESSAGE_HINT = /\s*(The conversation so far is saved|Saved file changes remain)[;,.]?\s*(send a message to continue)?\.?\s*$/iu;
// A sign-in refused: also Claude Code's "· Please run /login" on each such refusal, and JSKIT's answer for a
// conversation whose account signed out under it ("Claude isn't connected. Sign in to Claude, ...").
const SIGN_IN = /not (signed|logged) in|sign in again|log in again|please (log|sign) in|please run \/login|isn't connected\. sign in|authentication (failed|error)|invalid (api key|credentials|token)|unauthori[sz]ed|\b401\b|oauth token (has )?expired/iu;
// An AI account's usage limit or exhausted credit, in each engine's words: Claude Code's ("You've hit your session
// limit", "You've reached your Fable limit", "You've hit your monthly spend limit", "You're out of usage credits",
// "You've hit your team's shared budget", "Your org is out of usage"), Codex's ("You’ve hit your usage limit", "You
// hit your spend cap") and its providers' ("Insufficient Balance", "You exceeded your current quota"). The apostrophe
// is either kind.
const USAGE_LIMIT = new RegExp(["usage limit", "(?<!context )limit reached", "limit (was )?exceeded", "(hit|reached) your (\\S+ ){0,3}limit",
  "spend (limit|cap)", "shared budget", "out of (usage )?credits?", "out of usage", "credit balance",
  "insufficient (credit|quota|funds|balance)", "quota exceeded", "exceeded your (current )?quota"].join("|"), "iu");
// The conversation no longer fits the model's context, in each engine's words: Claude Code's ("Prompt is too long",
// "Context limit reached"), Codex's ("Codex ran out of room in the model's context window") and the providers'.
const CONTEXT_TOO_LONG = new RegExp(["prompt is too long", "input is too long", "context limit reached",
  "out of room in the model's context window", "context_length_exceeded", "contextwindowexceeded", "maximum context length",
  "exceeds? (the )?(model's )?(maximum )?context (window|length)"].join("|"), "iu");
const OVERLOADED = /overloaded|\b529\b|\b503\b|temporarily unavailable|service unavailable|rate.?limit|too many requests|\b429\b/iu;
const CONNECTION = /connection (to|with) .* (was )?lost|observation was lost|econnreset|econnrefused|etimedout|socket hang up|network error|fetch failed|connection (closed|reset|error)/iu;
// The engine's process itself ended under the turn (Claude Code's "Claude stopped unexpectedly (exit 137)").
const ENGINE_DIED = /stopped unexpectedly/iu;
// The engine stopping a turn because the signed-in account changed (JSKIT's Claude: "The signed-in Claude account
// changed."; its Codex: "The selected Codex account changed ...").
const ACCOUNT_CHANGED = /\b(signed-in|selected) (\S+ )?account changed\b/iu;

const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
const HOUR_MS = 3_600_000;
// A reset Vibe64 waits for: from an hour before the turn ended (clocks differ) to a month after it (a monthly limit).
const RESET_WINDOW_MS = { before: HOUR_MS, after: 31 * 24 * HOUR_MS };
// Claude Code's reset after its limit, on its own clock and in its time zone: " · resets 3:30pm (UTC)", " · resets Dec
// 4, 4pm (Europe/London)", the year too when it is not this one; also " · this limit resets …" and " · your session
// limit resets …".
const CLAUDE_RESET = /\s*·\s*(?:this limit |your [^·]*? )?resets (?:([a-z]{3}) (\d{1,2}), (?:(\d{4}), )?)?(\d{1,2})(?::(\d{2}))?(am|pm) \(([^)]+)\)/iu;
// Codex's, on Vibe64's own clock, as it runs beside it: "… or try again at 3:30 PM." or "Try again at Dec 1st, 2026 3:30 PM."
const CODEX_RESET = /,?\s*(?:or )?try again at (?:([a-z]{3}) (\d{1,2})(?:st|nd|rd|th), (\d{4}) )?(\d{1,2}):(\d{2}) (am|pm)\.?/iu;
// Claude Code's older words, its reset's epoch seconds after them: "Claude AI usage limit reached|1767225600".
const EPOCH_RESET = /\|(\d{9,11})\s*$/u;

/** The wall-clock fields of a time in a time zone (Vibe64's own when none is named); throws for an unknown zone. */
function wallClock(ms, timeZone) {
  const fields = ["year", "month", "day", "hour", "minute", "second"];
  const format = Object.fromEntries(fields.map(field => [field, "numeric"]));
  const parts = new Intl.DateTimeFormat("en-US", { ...format, timeZone, hourCycle: "h23" }).formatToParts(ms);
  const field = type => Number(parts.find(part => part.type === type)?.value);
  return {
    year: field("year"),
    month: field("month") - 1,
    day: field("day"),
    hour: field("hour"),
    minute: field("minute"),
    second: field("second")
  };
}

/** The time a wall clock in a time zone reads (Vibe64's own when none is named), in milliseconds. */
function fromWallClock({ year, month, day, hour, minute }, timeZone) {
  const asUtc = Date.UTC(year, month, day, hour, minute);
  const offset = at => {
    const wall = wallClock(at, timeZone);
    return Date.UTC(wall.year, wall.month, wall.day, wall.hour, wall.minute, wall.second) - Math.floor(at / 1000) * 1000;
  };
  // Twice, so a time across a daylight-saving change from asUtc takes the offset it has itself.
  return asUtc - offset(asUtc - offset(asUtc));
}

/**
 * When an engine says the limit resets, read from its words: a time alone is its next one, today or tomorrow (from an
 * hour before `now`, as the clocks may differ); a date without a year is this year's. null for an unknown month or
 * time zone.
 * @param {{ month?: string, day?: string, year?: string, hour: string, minute?: string, meridiem: string,
 *   timeZone?: string }} words
 * @param {number} now
 */
function resetFromWords(words, now) {
  try {
    const today = wallClock(now, words.timeZone);
    const hour = Number(words.hour) % 12 + (words.meridiem.toLowerCase() === "pm" ? 12 : 0);
    const month = words.month ? MONTHS.indexOf(words.month.toLowerCase()) : today.month;
    if (month < 0) return null;
    const wall = {
      year: words.year ? Number(words.year) : today.year,
      month,
      day: words.day ? Number(words.day) : today.day,
      hour,
      minute: Number(words.minute || 0)
    };
    let at = fromWallClock(wall, words.timeZone);
    if (!words.day && at < now - HOUR_MS) at = fromWallClock({ ...wall, day: wall.day + 1 }, words.timeZone);
    return at;
  } catch {
    return null;
  }
}

/**
 * A usage limit's reset, as its engine names it, and its words without it (Claude Code's older epoch, which only a
 * machine reads, goes in any case; a reset Vibe64 does not take keeps its words for the person to read).
 * @param {string} detail
 * @param {number} now
 * @returns {{ detail: string, resetAt?: string }}
 */
function usageLimitReset(detail, now) {
  const within = at => Number.isFinite(at) && at >= now - RESET_WINDOW_MS.before && at <= now + RESET_WINDOW_MS.after;
  const epoch = detail.match(EPOCH_RESET);
  if (epoch) {
    const at = Number(epoch[1]) * 1000;
    const words = detail.slice(0, epoch.index).trim();
    return within(at) ? { detail: words, resetAt: new Date(at).toISOString() } : { detail: words };
  }
  // Both name the same fields in the same order; only Claude Code's names its time zone.
  const match = detail.match(CLAUDE_RESET) || detail.match(CODEX_RESET);
  const [, month, day, year, hour, minute, meridiem, timeZone] = match || [];
  const at = match ? resetFromWords({ month, day, year, hour, minute, meridiem, timeZone }, now) : null;
  if (!within(at)) return { detail };
  return { detail: `${detail.slice(0, match.index)}${detail.slice(match.index + match[0].length)}`.trim(), resetAt: new Date(at).toISOString() };
}

/**
 * The latest interruption's usage limit, while it holds: its reset is still to come.
 * @param {Array<{ cause: string, resetAt?: string }> | undefined} history newest last
 * @param {number} now
 */
function usageLimitHolding(history, now) {
  const latest = Array.isArray(history) ? history.at(-1) : null;
  return latest?.cause === INTERRUPTION_CAUSE.USAGE_LIMIT && Date.parse(latest.resetAt || "") > now ? latest : null;
}

/**
 * How a turn that ended while this run sent it ended, when it did not complete and was not cancelled: its engine died
 * or stopped it, its connection was lost, the AI service was overloaded, the account needs signing in or reached its
 * limit (with when it resets, `resetAt`, when its engine says), or the AI reported another error. A conversation too
 * long for the model's context while the turn before reached its limit, which has not reset yet, is that limit: the
 * engine could not compact its context while its account refuses every request. null for a turn that completed, was
 * cancelled, or left nothing to say.
 * @param {{ state?: string, error?: string, observationError?: string }} run the ended agent run
 * @param {{ now?: number, history?: Array<{ cause: string, resetAt?: string }> }} [options] history: the request's
 *   interruptions so far, newest last
 * @returns {{ cause: string, detail: string, resetAt?: string } | null}
 */
function turnEnding(run = {}, { now = Date.now(), history = [] } = {}) {
  const state = String(run.state || "");
  if (!["interrupted", "failed", "timed_out"].includes(state)) return null;
  const error = String(run.error || "").trim();
  const detail = error.replace(SEND_A_MESSAGE_HINT, "").trim();
  const observation = String(run.observationError || "").trim();
  if (ENGINE_DIED.test(error)) return { cause: INTERRUPTION_CAUSE.ENGINE, detail };
  if (ACCOUNT_CHANGED.test(error)) return { cause: INTERRUPTION_CAUSE.ACCOUNT_CHANGE, detail };
  if (USAGE_LIMIT.test(error)) return { cause: INTERRUPTION_CAUSE.USAGE_LIMIT, ...usageLimitReset(detail, now) };
  const limit = CONTEXT_TOO_LONG.test(error) ? usageLimitHolding(history, now) : null;
  if (limit) {
    const tooLong = detail.split(/[.·\n]/u)[0].trim();
    const words = `${tooLong}, as the AI can't free room in its context until the limit resets`;
    return { cause: INTERRUPTION_CAUSE.USAGE_LIMIT, detail: words, resetAt: limit.resetAt };
  }
  if (SIGN_IN.test(error)) return { cause: INTERRUPTION_CAUSE.SIGN_IN, detail };
  if (observation || CONNECTION.test(error)) return { cause: INTERRUPTION_CAUSE.CONNECTION, detail: observation || detail };
  if (OVERLOADED.test(error)) return { cause: INTERRUPTION_CAUSE.OVERLOADED, detail };
  // Interrupted with a reason of its own, the turn was stopped by its engine (an account change is named above),
  // not by the AI's failure, nor by the person, whose Stop interrupts with nothing to say and marks the request stopped.
  if (state === "interrupted" && error) return { cause: INTERRUPTION_CAUSE.ENGINE, detail };
  if (state === "failed" || state === "timed_out" || error) return { cause: INTERRUPTION_CAUSE.FAILED, detail };
  return null;
}

/**
 * Whether the host's side cut the turn, not the AI, its account or the person (F21): Vibe64 lost the engine's events
 * (an observation error: JSKIT's Claude client failing, "Claude event processing exceeded its queue limit.", or a
 * connection lost), or the engine's process died. Not an engine's stop with a reason of its own (the signed-in account
 * changed), the AI's error, an overloaded service, a sign-in or a usage limit.
 * @param {{ state?: string, error?: string, observationError?: string }} run the ended agent run
 * @param {{ cause: string } | null} ending its turnEnding
 */
function turnCutByHost(run, ending) {
  if (ending?.cause === INTERRUPTION_CAUSE.CONNECTION) return true;
  return ending?.cause === INTERRUPTION_CAUSE.ENGINE && ENGINE_DIED.test(String(run?.error || ""));
}

/**
 * Whether Vibe64 stopped in order and started again (a restart or an update), which keeps the state: its resume is led
 * by the restart's own note, and a plan's check a restart cut runs again.
 * @param {string} cause
 */
const restartResumes = cause => turnInterruptionPlanned(cause);

/**
 * The one rule for a chat's turn cut for a planned, recoverable reason: Vibe64 resumes it by itself from the session's
 * state, as the person left it. Resumed now: after an orderly restart or an update, and after an AI account change
 * (F87, 27 Dec 2026: the owner changed the signed-in account and a pass's turn sat "Not resumed" until a nudge), once
 * per request: a turn a change cuts again stops for the person, so changes never loop it. A usage limit's cut turn is
 * resumed once too, but later, when its limit resets or its AI account changes (F54, assistantRoutingInterruptions.js
 * resumeAfterLimit, which its interruption's `limitWait` records). A crash, the AI engine's own stop, a lost connection,
 * an overloaded service, a sign-out and the AI's own error leave it to the person's next message (7 Dec 2026: "A
 * failure ... should stop things, with the correct message, and then the retry is up to the user"; a plan waits for
 * them, still on), but for a pass's turn the host cut (passHostResume).
 * @param {{ cause: string }} interruption
 * @param {Array<{ cause: string, resumedAt?: string | null }> | undefined} history the request's interruptions before it
 */
function resumesByItself(interruption, history) {
  if (restartResumes(interruption.cause)) return true;
  if (interruption.cause !== INTERRUPTION_CAUSE.ACCOUNT_CHANGE) return false;
  return !(Array.isArray(history) ? history : [])
    .some(entry => entry?.cause === INTERRUPTION_CAUSE.ACCOUNT_CHANGE && entry.resumedAt);
}

// The words a waiting plan's bar shows after "Waiting for you: ", by what ended its turn.
const STOP_SUMMARIES = Object.freeze({
  [INTERRUPTION_CAUSE.CRASH]: "Vibe64 stopped unexpectedly",
  [INTERRUPTION_CAUSE.ENGINE]: "the AI engine stopped",
  [INTERRUPTION_CAUSE.ACCOUNT_CHANGE]: "the AI account changed",
  [INTERRUPTION_CAUSE.CONNECTION]: "the connection to the AI was lost",
  [INTERRUPTION_CAUSE.OVERLOADED]: "the AI service was overloaded",
  [INTERRUPTION_CAUSE.FAILED]: "the AI stopped with an error"
});

/**
 * How a chat's turn this interruption stopped reads: its red entry's outcome (an entry the chat already renders), the
 * plain error, which says the person's next message goes on, and the few words a waiting plan's bar shows after
 * "Waiting for you: ".
 * @param {{ cause: string, detail?: string, crashMessage?: string, unknownRun?: boolean }} interruption
 * @returns {{ outcome: string, error: string, summary: string }}
 */
function interruptionStop(interruption) {
  // The plain words of what ended it, without the time its red entry shows; then how to go on: the person's next
  // message, which carries a waiting plan on, or for a request, which ends, starts the next.
  const headline = turnInterruptionHeadline({ ...interruption, at: "" }, utcClock);
  const goOn = "send a message";
  if (interruption.cause === INTERRUPTION_CAUSE.SIGN_IN) {
    const error = `${headline} Sign in to it again in AI Accounts, then ${goOn}.`;
    return { outcome: "sign-in", error, summary: "the AI account is signed out" };
  }
  if (interruption.cause === INTERRUPTION_CAUSE.USAGE_LIMIT) {
    // Vibe64 resumes it by itself (assistantRoutingInterruptions.js resumeAfterLimit); the person's message goes on now.
    const error = `${headline} Vibe64 resumes it once the limit resets or the AI account changes, or ${goOn} to go on now.`;
    return { outcome: "usage-limit", error, summary: "the AI account reached its usage limit" };
  }
  const summary = STOP_SUMMARIES[interruption.cause] || "the turn was interrupted";
  return { outcome: "not-resumed", error: `${headline} Send a message to go on.`, summary };
}

/**
 * A chat request's interruptions with this one recorded once, newest last and bounded: an interruption seen before
 * (another pass, another process) is `repeated` and decides nothing again. Its usage limit's reset stays, which tells a
 * later turn's context error while the limit holds (turnEnding).
 * @param {Array<{ key: string }> | undefined} history
 * @param {{ key: string, at: string, cause: string, resetAt?: string }} interruption
 * @param {boolean} resumed whether it is resumed (a restart's)
 */
function recordInterruption(history, interruption, resumed) {
  const previous = Array.isArray(history) ? history : [];
  if (previous.some(entry => entry?.key === interruption.key)) return { history: previous, repeated: true };
  const entry = {
    key: interruption.key,
    at: interruption.at,
    cause: interruption.cause,
    resumedAt: resumed ? new Date().toISOString() : null,
    ...(interruption.resetAt ? { resetAt: interruption.resetAt } : {})
  };
  return { history: [...previous, entry].slice(-INTERRUPTIONS_KEPT), repeated: false };
}

/**
 * The entry's system message: red, or one informational line for a planned stop what ran carried on through. Its id
 * names the interrupted turn, the interruption and the outcome, so each is written once however many processes or
 * passes see it (a conversation never stores a message id twice).
 * @param {{ key: string, cause: string, at: string, detail?: string, crashMessage?: string, unknownRun?: boolean,
 *   resetAt?: string }} interruption resetAt: when its usage limit resets
 * @param {string} outcome resumed, resuming, loop, stopped, account, usage-limit, not-resumed, uncertain or failed
 * @param {{ error?: string, goal?: boolean, resumeAt?: string, newConnection?: boolean, connected?: boolean }} [options]
 *   newConnection: it continued on the AI account connected now, which changed since it ran; connected: it waits
 *   although AI Accounts shows its account connected, as the AI refused the sign-in again
 */
function interruptionNotice(interruption, outcome, { error = "", goal = false, resumeAt = "", newConnection = false, connected = false } = {}) {
  const entry = {
    cause: interruption.cause,
    at: interruption.at,
    outcome,
    ...(interruption.detail ? { detail: String(interruption.detail).slice(0, 500) } : {}),
    ...(interruption.crashMessage ? { crashMessage: String(interruption.crashMessage).slice(0, 500) } : {}),
    ...(interruption.unknownRun ? { unknownRun: true } : {}),
    ...(interruption.resetAt ? { resetAt: interruption.resetAt } : {}),
    ...(error ? { error: String(error).slice(0, 500) } : {}),
    ...(goal ? { goal: true } : {}),
    ...(resumeAt ? { resumeAt } : {}),
    ...(newConnection ? { newConnection: true } : {}),
    ...(connected ? { connected: true } : {})
  };
  return {
    messageId: `vibe64-turn-interrupted:${interruption.key}:${outcome}`,
    text: turnInterruptionLines(entry, utcClock).join("\n"),
    data: { vibe64TurnInterruption: entry }
  };
}

// The background item kinds that are helpers (Claude's subagents), which SendMessage resumes by id; the rest are
// commands (Claude's `local_bash`, Codex's `command`), which are simply run again.
const HELPER_KINDS = new Set(["local_agent"]);

/**
 * The line a resumed turn's note adds for the helpers its turn had running when it stopped, named by id and
 * description, or "" when it had none: resumed by id, so a helper is not started again from scratch.
 * @param {Array<{ id: string, kind: string, label: string }> | undefined} backgroundItems the stopped turn's
 *   background items (backgroundItems.js)
 */
function helpersRunningLine(backgroundItems) {
  const helpers = (Array.isArray(backgroundItems) ? backgroundItems : [])
    .filter(item => item?.id && HELPER_KINDS.has(item.kind));
  if (!helpers.length) return "";
  const named = helpers.map(({ id, label }) => (label ? `${id} (${label})` : id)).join(", ");
  // A helper's brief needs no run line: a pass's ledger is ticked by any agent's reads (24 Dec 2026).
  return `These helpers were running: ${named}. Resume each by its id with SendMessage rather than starting it again.`;
}

/**
 * The note that leads the resumed turn's message to the AI, naming the helpers its turn had running (helpersRunningLine).
 * @param {{ cause: string, at: string, detail?: string, crashMessage?: string, unknownRun?: boolean,
 *   backgroundItems?: Array<{ id: string, kind: string, label: string }> }} interruption
 */
function resumeNoteForAi(interruption) {
  const headline = turnInterruptionHeadline(interruption, utcClock);
  const helpers = helpersRunningLine(interruption.backgroundItems);
  return `[Vibe64 note: your previous turn was interrupted. ${headline} Vibe64 resumed this conversation. Your work ` +
    "so far is kept. Before repeating any step, check the state of what you were doing (files, Git, commands you " +
    `started, anything half-done), then continue.${helpers ? ` ${helpers}` : ""}]`;
}

/**
 * How many earlier interruptions like this one came in a row before it: going back from now, each came within
 * TURN_RESUME_LOOP_WINDOW_MS of the resume before it, and one not resumed (a loop stop, a cause never resumed) or a
 * longer gap ends the run. Interruptions of the other kind in between neither count nor end it.
 * @param {Array<{ cause: string, resumedAt?: string | null }>} previous newest last
 * @param {number} nowMs
 * @param {boolean} planned
 */
function interruptionsInARow(previous, nowMs, planned) {
  let count = 0;
  let after = nowMs;
  for (const entry of [...previous].reverse()) {
    const resumed = Date.parse(entry?.resumedAt || "");
    if (!Number.isFinite(resumed) || after - resumed >= TURN_RESUME_LOOP_WINDOW_MS) break;
    if (turnInterruptionPlanned(entry.cause) === planned) count += 1;
    after = resumed;
  }
  return count;
}

/**
 * The account-wait mark on an interruptions record, a Main or temporary chat's request's or a goal's: its latest
 * interruption awaits an AI account its person can use, naming what continues it once one is set (the request's
 * prepared resume, the goal's intent), as waitForAccount in assistantRoutingInterruptions.js and serviceGoalAccountWait.js
 * write it. Setting an account clears it as it continues that work, once.
 * @param {Array<{ awaitsAccount?: string }> | undefined} history
 * @param {string | undefined} id
 */
function awaitsAccount(history, id) {
  return Boolean(id) && Array.isArray(history) && history.at(-1)?.awaitsAccount === id;
}

/**
 * A chat request's usage-limit wait (F54): its latest interruption is a usage limit that cut its turn, still marked with
 * what resumes it by itself (`limitWait`: the AI connection it was cut on, the reset still to come, whether its plan
 * waits with it), which assistantRoutingInterruptions.js writes as it stops the turn and clears, once, as it resumes it.
 * @param {{ interruptions?: Array<Record<string, any>> } | null | undefined} request
 * @returns {Record<string, any> | null} the marked interruption
 */
function limitWaitOf(request) {
  const latest = Array.isArray(request?.interruptions) ? request.interruptions.at(-1) : null;
  return latest?.cause === INTERRUPTION_CAUSE.USAGE_LIMIT && latest.limitWait ? latest : null;
}

/**
 * The refusals of an AI account its person can't use now: not connected or signed out (Claude Code's own refusal of an
 * account that isn't signed in too, as reading Claude's goal or resolving its AI throws it), another person's, or the
 * engine's fence when the account changed between a check and a send. A turn or goal so refused waits for an account
 * (assistantRoutingInterruptions.js, serviceGoalAccountWait.js), and nothing that follows a turn's end needs one.
 */
const ACCOUNT_REFUSALS = Object.freeze([
  VIBE64_ASSISTANT_ACCESS_ERROR_CODES.UNAVAILABLE,
  VIBE64_ASSISTANT_ACCESS_ERROR_CODES.RESTRICTED,
  "vibe64_assistant_connection_changed",
  "vibe64_claude_account_required"
]);

/**
 * Whether a sign-in refusal comes right after Vibe64 continued the work from one: the latest interruption is a sign-in
 * that was continued (by itself, or by an AI account set) within TURN_RESUME_LOOP_WINDOW_MS. Such a refusal, with no AI
 * account set while its turn ran, is not continued by itself again: it waits for an account, so a refusal Vibe64 can't
 * see past (AI Accounts shows the account connected, the AI says it isn't signed in) never loops.
 * @param {Array<{ cause: string, resumedAt?: string | null }> | undefined} history newest last
 * @param {number} nowMs
 */
function signInRefusedAgain(history, nowMs) {
  const latest = Array.isArray(history) ? history.at(-1) : null;
  const resumed = Date.parse(latest?.resumedAt || "");
  return latest?.cause === INTERRUPTION_CAUSE.SIGN_IN && Number.isFinite(resumed) && nowMs - resumed < TURN_RESUME_LOOP_WINDOW_MS;
}

/**
 * The loop rule. A planned stop (a release, a rollback, a restart, recorded as the server stopped in order) never
 * counts toward an unplanned loop: what ran carries on. An unplanned end (a crash, a kill, an engine or a connection
 * lost) stops what ran the third time in a row (TURN_RESUME_LOOP_LIMIT), for the person's Continue. The one backstop
 * for planned stops: the tenth in a row (TURN_RESUME_PLANNED_LOOP_LIMIT), each moments after the resume before it, is
 * work that stops Vibe64 itself, and it stops too.
 * The interruptions to save come back newest last and bounded; an interruption seen before (another pass, another
 * process) is `repeated` and decides nothing again.
 * @param {Array<{ key: string, at: string, cause: string, resumedAt?: string | null, resetAt?: string }> | undefined} history
 * @param {{ key: string, at: string, cause: string, resetAt?: string }} interruption
 * @param {number} nowMs
 * @param {{ resumes?: boolean }} [options] whether the cause is one Vibe64 resumes at all
 */
function nextTurnInterruptions(history, interruption, nowMs, { resumes = true } = {}) {
  const previous = Array.isArray(history) ? history : [];
  const seen = previous.find(entry => entry?.key === interruption.key);
  if (seen) return { history: previous, resume: Boolean(seen.resumedAt), loop: false, repeated: true, entry: seen };
  const planned = turnInterruptionPlanned(interruption.cause);
  const limit = planned ? TURN_RESUME_PLANNED_LOOP_LIMIT : TURN_RESUME_LOOP_LIMIT;
  const loop = resumes && interruptionsInARow(previous, nowMs, planned) >= limit - 1;
  const resume = resumes && !loop;
  // Its usage limit's reset stays, which tells a later turn's context error while the limit holds (turnEnding).
  const entry = {
    key: interruption.key,
    at: interruption.at,
    cause: interruption.cause,
    resumedAt: resume ? new Date(nowMs).toISOString() : null,
    ...(interruption.resetAt ? { resetAt: interruption.resetAt } : {})
  };
  return { history: [...previous, entry].slice(-INTERRUPTIONS_KEPT), resume, loop, repeated: false, entry };
}

export {
  ACCOUNT_REFUSALS,
  INTERRUPTION_CAUSE,
  NO_SERVER_RUN,
  awaitsAccount,
  TURN_RESUME_LOOP_LIMIT,
  TURN_RESUME_LOOP_WINDOW_MS,
  TURN_RESUME_PLANNED_LOOP_LIMIT,
  createServerRun,
  helpersRunningLine,
  interruptionNotice,
  interruptionStop,
  limitWaitOf,
  nextTurnInterruptions,
  recordInterruption,
  restartResumes,
  resumeNoteForAi,
  resumesByItself,
  signInRefusedAgain,
  turnCutByHost,
  turnEnding,
  turnInterruptionLoopError as interruptionLoopError
};
