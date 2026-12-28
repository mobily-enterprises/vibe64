import { lstat, readdir } from "node:fs/promises";
import path from "node:path";
import { listProjectRuntimeRoots } from "@local/vibe64-core/server/projectState";
import { publishStateUpgradeFiles, readUpgradeFile } from "@local/vibe64-core/server/stateUpgradeFiles";
import { createVibe64SessionStore } from "@local/vibe64-runtime/server/sessionStore";
import { isValidVibe64SessionId } from "@local/vibe64-runtime/server/sessionRecordRules";
import { isRecord } from "@jskit-ai/kernel/shared/support/normalize";

// Frozen for this published upgrade: the texts shared/planState.js gave on 15 Dec 2026 (PLAN_WAITING_WHY,
// CHECK_FAILED_AFTER_FIX), and the one the release before it wrote when the final check failed again after its one
// automatic fix (PLAN_STOP_AFTER_FIX).
const WAITING_WHY = Object.freeze({
  question: "the AI asked you something",
  ended: "the AI ended its turn without finishing",
  stalled: "2 turns without progress",
  interrupted: "the AI's turn was interrupted",
  "check-failed": "the final check failed",
  "check-not-run": "the final check couldn't run",
  "check-stopped": "the final check was stopped"
});
const CHECK_FAILED_AFTER_FIX = "the final check still fails after one fix";
const PLAN_STOP_AFTER_FIX = "tests still failing after one fix";
// What the person's Stop leaves of a running final check now (assistantRoutingCancellation.js): no check runs, so the
// plan waits with its check stopped. Paused in Checking with no `waiting` is a check still running (planChecking).
const CHECK_STOPPED_MESSAGE = "The plan's final check was stopped at your request: your next message runs it again.";
// How to go on, as the release before wrote it into a stop's message (its turnInterruptions.js interruptionStop and
// notResumed with Retry, NEEDS_ANSWER, checkStop, reconcile and startPlanReview), and as this release says it.
const RETRY_WORDS = Object.freeze([
  ["The AI needs your answer: reply in chat, then press Retry to carry the plan on.",
    "The AI needs your answer: your reply in chat carries the plan on."],
  ["doesn't start by itself in this chat: Retry starts it.", "doesn't start by itself in this chat: your next message starts it."],
  [": Retry runs it again.", ": your next message runs it again."],
  ["Choose Retry to try again.", "Send a message to go on."],
  ["choose Retry.", "send a message."]
]);
const PHASES = Object.freeze(["building", "checking"]);
// A plan's record is small: assistantWorkPlan.js reads at most 1 MiB of it.
const RECORD_LIMIT = 1024 * 1024;
// A temporary chat's folder name, as assistantWorkPlan.js's workPlanPath accepts it.
const CONVERSATION_ID = /^[a-zA-Z0-9_-]{1,128}$/u;

/** The refusal for a record this upgrade can't read: it names the file and never guesses. */
const unreadable = (filePath, why) => new Error(`The plan record ${filePath} is unreadable (${why}). Inspect it before upgrading.`);

/** A record as the release of 15 Dec 2026 writes it (assistantWorkPlan.js writePlanState). */
const recordText = (record) => JSON.stringify({ schemaVersion: 2, ...record }) + "\n";

/** Whether a record is already schemaVersion 2, as assistantWorkPlan.js's validPlanRecord reads one. */
const currentRecord = (record) => record.schemaVersion === 2 && typeof record.on === "boolean" && PHASES.includes(record.phase) &&
  (record.waiting === undefined || typeof record.waiting?.kind === "string") &&
  (record.automaticFix === undefined || record.automaticFix === "used");

/** A stop's message with the release before's Retry words (RETRY_WORDS) as this release says them. */
const currentWords = (message) => RETRY_WORDS.reduce((text, [before, now]) => text.replaceAll(before, now), String(message || "").trim());

/**
 * A waiting plan's facts, as shared/planState.js's planWaiting keeps them: its message, and for a final check its part,
 * its first 20 error lines, its check's id and log, and what it still owes the person.
 */
function waitingFacts(stopped) {
  const lines = Array.isArray(stopped.firstLines) ? stopped.firstLines.filter((line) => typeof line === "string").slice(0, 20) : [];
  const checkId = typeof stopped.checkId === "string" ? stopped.checkId : "";
  return {
    message: currentWords(stopped.message),
    ...(stopped.part ? { part: stopped.part } : {}),
    ...(lines.length ? { firstLines: lines } : {}),
    ...(checkId ? { checkId, log: typeof stopped.log === "string" && stopped.log ? stopped.log : `vibe64-helper check follow ${checkId}` } : {}),
    ...(["fix", "report"].includes(stopped.owed) ? { owed: stopped.owed } : {})
  };
}

/**
 * A schemaVersion 1 record (`{ state, at, part?, stopped? }`) as the schemaVersion 2 one, the plan kept as it was:
 * Building or Checking stays on; the person's Stop, or their message that stopped it, becomes Paused (in its final
 * check, with that check stopped, since none runs); the AI's wait for something outside the chat waits for it in the
 * AI's words; any other stop waits for the person, with its reason's new words and its facts, and a stop after the one
 * automatic fix records that fix as used.
 * @param {object} saved the record as read
 * @param {string} filePath where it is, for the refusal
 */
function recordV2(saved, filePath) {
  if (saved.schemaVersion === 2) throw unreadable(filePath, "a schemaVersion 2 record without its flag or phase");
  if (saved.schemaVersion !== 1) throw unreadable(filePath, "unknown schemaVersion");
  const at = typeof saved.at === "string" ? { at: saved.at } : {};
  if (PHASES.includes(saved.state)) return { on: true, phase: saved.state, ...at, ...(saved.part ? { part: saved.part } : {}) };
  if (saved.state !== "stopped") throw unreadable(filePath, "unknown state");
  const stopped = saved.stopped;
  if (!isRecord(stopped) || !PHASES.includes(stopped.stoppedIn)) throw unreadable(filePath, "no stop it can read");
  const phase = stopped.stoppedIn;
  if (stopped.reason === "stop" || stopped.reason === "message") {
    if (phase === "building") return { on: false, phase, ...at };
    return { on: false, phase, ...at, waiting: { kind: "check-stopped", why: WAITING_WHY["check-stopped"], message: CHECK_STOPPED_MESSAGE } };
  }
  if (stopped.reason === "wait") {
    const why = String(stopped.summary || "").trim();
    if (!why) throw unreadable(filePath, "a wait without what it waits for");
    return { on: true, phase, ...at, waiting: { kind: "outside", why, message: String(stopped.message || "").trim() } };
  }
  if (!Object.hasOwn(WAITING_WHY, stopped.reason)) throw unreadable(filePath, "unknown stop reason");
  const afterFix = stopped.summary === PLAN_STOP_AFTER_FIX;
  const waiting = { kind: stopped.reason, why: afterFix ? CHECK_FAILED_AFTER_FIX : WAITING_WHY[stopped.reason], ...waitingFacts(stopped) };
  return { on: true, phase, ...at, waiting, ...(afterFix ? { automaticFix: "used" } : {}) };
}

/**
 * An earlier editor's failed Verification (verification.json) as the waiting plan the release before this one read it
 * as (its assistantWorkPlan.js earlierFailedVerification): Checking, waiting for the person after a failed final check,
 * with the command, exit, failing items and check id it recorded.
 */
function failedVerificationRecord(verification, at) {
  const run = isRecord(verification?.run) ? verification.run : {};
  const items = (Array.isArray(verification?.failed) ? verification.failed : [])
    .map((entry) => `item ${entry?.item}, “${entry?.title}”${entry?.failing?.length ? `: ${entry.failing.join(", ")}` : ""}`);
  const message = `The plan's final check failed: ${run.command || "its Verification"} exited ${run.exit ?? "with a failure"}` +
    `${items.length ? ` (${items.join("; ")})` : ""}.`;
  const checkId = typeof run.runId === "string" ? run.runId.split(" ").at(-1) : "";
  return { on: true, phase: "checking", at, waiting: { kind: "check-failed", why: WAITING_WHY["check-failed"], ...waitingFacts({ message, checkId }) } };
}

/** A small record's text and when it was written, or null without one; anything but a regular small file refuses. */
async function readRecord(filePath) {
  let info;
  try {
    info = await lstat(filePath);
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
  if (!info.isFile()) throw unreadable(filePath, "not a regular file");
  if (info.size > RECORD_LIMIT) throw unreadable(filePath, "over 1 MiB");
  return { text: await readUpgradeFile(filePath), at: info.mtime.toISOString() };
}

function parsed(filePath, text) {
  let value;
  try {
    value = JSON.parse(text);
  } catch {
    throw unreadable(filePath, "not JSON");
  }
  if (!isRecord(value)) throw unreadable(filePath, "not an object");
  return value;
}

/**
 * One chat's plan folder's changes: its state.json in schemaVersion 2 (unchanged when it already is), and its
 * verification.json removed, a failed one becoming the waiting record when the folder has no state.json (the release
 * before this one read state.json first). Nothing for a folder with neither.
 * @param {string} plansRoot the chat's `plans` folder
 * @returns {Promise<{ filePath: string, original: string, contents: string | null }[]>}
 */
async function planFolderChanges(plansRoot) {
  if (!await folderThere(plansRoot)) return [];
  const statePath = path.join(plansRoot, "state.json");
  const verificationPath = path.join(plansRoot, "verification.json");
  const state = await readRecord(statePath);
  const verification = await readRecord(verificationPath);
  const changes = [];
  if (state) {
    const saved = parsed(statePath, state.text);
    if (!currentRecord(saved)) {
      changes.push({ filePath: statePath, original: state.text, contents: recordText(recordV2(saved, statePath)) });
    }
  }
  if (verification) {
    const saved = parsed(verificationPath, verification.text);
    if (saved.schemaVersion !== 1) throw unreadable(verificationPath, "unknown schemaVersion");
    if (!state && saved.status === "failed") {
      const record = failedVerificationRecord(saved.verification, verification.at);
      changes.push({ filePath: statePath, original: null, contents: recordText(record) });
    }
    changes.push({ filePath: verificationPath, original: verification.text, contents: null });
  }
  return changes;
}

/** Whether a folder is there: false when missing; a link or anything but a folder refuses, never followed. */
async function folderThere(root) {
  try {
    if ((await lstat(root)).isDirectory()) return true;
  } catch (error) {
    if (error.code === "ENOENT") return false;
    throw error;
  }
  throw new Error(`The plan upgrade needs a regular folder at ${root}. Inspect it before upgrading.`);
}

/** A folder's entries, [] when it is missing; a link in it refuses, never followed. */
async function folderEntries(root) {
  if (!await folderThere(root)) return [];
  const entries = await readdir(root, { withFileTypes: true });
  if (entries.some((entry) => entry.isSymbolicLink())) throw new Error(`The plan upgrade found a symbolic link in ${root}. Inspect it before upgrading.`);
  return entries.sort((left, right) => left.name.localeCompare(right.name));
}

/**
 * Every plan folder of a project's open and closing sessions: Main chat's (`<session>/plans`) and each temporary chat's
 * (`<session>/conversations/<id>/plans`), as assistantWorkPlan.js's workPlanPath keeps them. An archived session's plan
 * never runs again and nothing reads its record, so its archive is left as it is.
 */
async function projectPlanFolders(projectRuntimeRoot) {
  const store = createVibe64SessionStore({ projectContextRoot: projectRuntimeRoot, projectRuntimeRoot });
  const { activeSessionsRoot, closingSessionsRoot } = store.paths();
  const folders = [];
  for (const sessionsRoot of [activeSessionsRoot, closingSessionsRoot]) {
    for (const session of await folderEntries(sessionsRoot)) {
      if (!session.isDirectory() || !isValidVibe64SessionId(session.name)) continue;
      const sessionRoot = path.join(sessionsRoot, session.name);
      folders.push(path.join(sessionRoot, "plans"));
      for (const conversation of await folderEntries(path.join(sessionRoot, "conversations"))) {
        if (conversation.isDirectory() && CONVERSATION_ID.test(conversation.name)) {
          folders.push(path.join(sessionRoot, "conversations", conversation.name, "plans"));
        }
      }
    }
  }
  return folders;
}

/**
 * 20261215: a plan is on until the person pauses it. Every plan record (schemaVersion 1, with a Stopped state) becomes
 * schemaVersion 2 with its on/off flag and, when it can't go on by itself, why it waits; every earlier editor's
 * verification.json goes, a failed one becoming a plan waiting after its failed final check. Nothing is sent or replayed.
 */
async function upgradePlanOnFlag(context) {
  return publishStateUpgradeFiles({
    ...context,
    prepareUpdates: async () => {
      const updates = [];
      for (const projectRuntimeRoot of await listProjectRuntimeRoots(context.systemRoot)) {
        const staged = [];
        for (const plansRoot of await projectPlanFolders(projectRuntimeRoot)) staged.push(...await planFolderChanges(plansRoot));
        context.report("info", `${path.basename(projectRuntimeRoot)}: ${staged.length} plan record change(s) for plans on until paused.`);
        updates.push(...staged);
      }
      return updates;
    }
  });
}

const __testables = Object.freeze({ failedVerificationRecord, planFolderChanges, recordV2 });

export { projectPlanFolders, upgradePlanOnFlag, __testables };
