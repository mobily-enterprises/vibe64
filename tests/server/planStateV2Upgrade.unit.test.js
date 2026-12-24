import assert from "node:assert/strict";
import { mkdir, mkdtemp, readdir, readFile, rm, truncate, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createVibe64SessionStore } from "@local/vibe64-runtime/server/sessionStore";
import planOnFlag from "../../packages/vibe64-core/src/server/stateUpgrades/20261215-plan-on-flag.js";
import { planChecking, readPlanState } from "../../packages/vibe64-terminals/src/server/assistantWorkPlan.js";
import { __testables, upgradePlanOnFlag } from "../../packages/vibe64-terminals/src/server/planOnFlagUpgrade.js";
import { CHECK_FAILED_AFTER_FIX, PLAN_WAITING_WHY, planRunState } from "../../packages/vibe64-terminals/src/shared/planState.js";
import { IO_COUNTED, bytesRead } from "./processIo.js";

// 20261215-plan-on-flag: a plan is on until the person pauses it. Every plan record a release before it saved
// (schemaVersion 1, with a Stopped state) keeps the plan as it was in schemaVersion 2: a Stopped plan waits for the
// person, one the person stopped is Paused, and an earlier editor's verification.json goes.

const { recordV2 } = __testables;
const AT = "2026-12-14T10:00:00.000Z";
const v1 = (fields) => ({ schemaVersion: 1, at: AT, ...fields });
const stoppedIn = (phase, stopped) => v1({ state: "stopped", stopped: { summary: "", message: "", stoppedIn: phase, ...stopped } });
const convert = (record) => recordV2(record, "/state/plans/state.json");

test("building and checking stay on, in their phase, with the check's part", () => {
  assert.deepEqual(convert(v1({ state: "building" })), { on: true, phase: "building", at: AT });
  assert.deepEqual(convert(v1({ state: "checking", part: { name: "test:full", index: 2 } })),
    { on: true, phase: "checking", at: AT, part: { name: "test:full", index: 2 } });
});

test("the person's Stop, or the message that stopped the plan, becomes Paused in the phase it stopped in", () => {
  assert.deepEqual(convert(stoppedIn("building", { reason: "stop", summary: "you pressed Stop", message: "Stopped at your request." })),
    { on: false, phase: "building", at: AT });
  // Stopped in its final check, no check runs: Paused with the check stopped, as Stop leaves a running check now. Paused
  // Checking with no `waiting` is a check still running (planChecking), which would keep the session Checking for good.
  const checkStopped = { kind: "check-stopped", why: PLAN_WAITING_WHY["check-stopped"],
    message: "The plan's final check was stopped at your request: your next message runs it again." };
  for (const [reason, message] of [["message", "You sent a message while the plan was running: Retry goes on with it."],
    ["stop", "Stopped at your request: Retry goes on with the plan."]]) {
    assert.deepEqual(convert(stoppedIn("checking", { reason, summary: "you sent a message", message })),
      { on: false, phase: "checking", at: AT, waiting: checkStopped }, reason);
  }
});

// The release before wrote how to go on into a stop's message ("Choose Retry to try again."), which the person reads under
// the plan's line and the AI reads in its turn: each becomes the words that carry the plan on now, never Retry.
test("the release before's Retry words in a stop's message become what carries the plan on now", () => {
  for (const [reason, phase, message, now] of [
    ["interrupted", "building", "The AI engine stopped. Choose Retry to try again.", "The AI engine stopped. Send a message to go on."],
    ["interrupted", "building", "Codex is signed out. Sign in to it again in AI Accounts, then choose Retry.",
      "Codex is signed out. Sign in to it again in AI Accounts, then send a message."],
    ["interrupted", "building", "Codex reached its usage limit. Once the limit resets, choose Retry.",
      "Codex reached its usage limit. Once the limit resets, send a message."],
    ["interrupted", "building", "Vibe64 could not resume this turn after the restart: busy. Choose Retry to try again.",
      "Vibe64 could not resume this turn after the restart: busy. Send a message to go on."],
    ["interrupted", "checking", "The editor stopped unexpectedly while the plan's final check ran: Retry runs it again.",
      "The editor stopped unexpectedly while the plan's final check ran: your next message runs it again."],
    ["check-stopped", "checking", "The plan's final check was stopped before it finished: Retry runs it again.",
      "The plan's final check was stopped before it finished: your next message runs it again."],
    ["ended", "building", "Every item is proven. Its Review and Deslop doesn't start by itself in this chat: Retry starts it.",
      "Every item is proven. Its Review and Deslop doesn't start by itself in this chat: your next message starts it."],
    ["question", "building", "The AI needs your answer: reply in chat, then press Retry to carry the plan on.",
      "The AI needs your answer: your reply in chat carries the plan on."]
  ]) {
    const { waiting } = convert(stoppedIn(phase, { reason, message }));
    assert.equal(waiting.message, now, message);
    assert.doesNotMatch(waiting.message, /Retry/u, message);
  }
});

test("the AI's wait for something outside the chat waits for it, in the AI's words", () => {
  assert.deepEqual(convert(stoppedIn("building", { reason: "wait", summary: "the other session's commit", message: "Waiting for its Save." })),
    { on: true, phase: "building", at: AT, waiting: { kind: "outside", why: "the other session's commit", message: "Waiting for its Save." } });
});

// The upgrade is frozen with the words shared/planState.js gave on 15 Dec 2026; planState's own wait with no why of its
// own has read "your next message carries it on" since 22 Dec 2026 (the bar never says a turn ended).
const FROZEN_WHY = Object.freeze({ ended: "the AI ended its turn without finishing" });

test("every other stop waits for the person with its reason's new words and its facts", () => {
  for (const reason of ["question", "ended", "stalled", "interrupted", "check-not-run", "check-stopped"]) {
    const phase = reason.startsWith("check-") ? "checking" : "building";
    assert.deepEqual(convert(stoppedIn(phase, { reason, summary: "old words: reply, then press Retry", message: " Why it stopped. " })),
      { on: true, phase, at: AT, waiting: { kind: reason, why: FROZEN_WHY[reason] || PLAN_WAITING_WHY[reason], message: "Why it stopped." } },
      reason);
  }
  const lines = Array.from({ length: 25 }, (_value, index) => `error ${index}`);
  const failed = convert(stoppedIn("checking", { reason: "check-failed", summary: "the final check failed", message: "test:full failed.",
    part: "test:full", firstLines: [...lines, 7], checkId: "c42", log: "vibe64-helper check follow c42", owed: "report" }));
  assert.deepEqual(failed, { on: true, phase: "checking", at: AT, waiting: { kind: "check-failed", why: PLAN_WAITING_WHY["check-failed"],
    message: "test:full failed.", part: "test:full", firstLines: lines.slice(0, 20), checkId: "c42", log: "vibe64-helper check follow c42",
    owed: "report" } });
  assert.equal(convert(stoppedIn("checking", { reason: "check-failed", checkId: "c7" })).waiting.log, "vibe64-helper check follow c7",
    "a check id without its log gets the log's command");
});

test("a stop after the one automatic fix waits with the after-fix words and records the fix as used", () => {
  assert.deepEqual(convert(stoppedIn("checking", { reason: "check-failed", summary: "tests still failing after one fix", message: "Still failing." })),
    { on: true, phase: "checking", at: AT, automaticFix: "used",
      waiting: { kind: "check-failed", why: CHECK_FAILED_AFTER_FIX, message: "Still failing." } });
});

test("a record it can't read refuses, naming its file", () => {
  const refuses = (record) => assert.throws(() => convert(record), /\/state\/plans\/state\.json is unreadable/u);
  refuses({ schemaVersion: 3, on: true, phase: "building" });
  refuses(v1({ state: "paused" }));
  refuses(v1({ state: "stopped" }));
  refuses(stoppedIn("reviewing", { reason: "stop" }));
  refuses(stoppedIn("building", { reason: "cancelled" }));
  refuses(stoppedIn("building", { reason: "wait", summary: " " }));
});

/** Every file under `root`, by its path from `root`, with its text. */
async function snapshot(root, prefix = "") {
  const result = {};
  for (const entry of await readdir(root, { withFileTypes: true }).catch((error) => error.code === "ENOENT" ? [] : Promise.reject(error))) {
    const name = path.join(prefix, entry.name);
    if (entry.isDirectory()) Object.assign(result, await snapshot(path.join(root, entry.name), name));
    else result[name] = await readFile(path.join(root, entry.name), "utf8");
  }
  return result;
}

async function put(filePath, contents) {
  await mkdir(path.dirname(filePath), { recursive: true });
  await writeFile(filePath, contents);
}

const json = (value) => JSON.stringify(value) + "\n";

async function workspace(t) {
  const systemRoot = await mkdtemp(path.join(os.tmpdir(), "vibe64-plan-on-flag-"));
  t.after(() => rm(systemRoot, { recursive: true, force: true }));
  const projectRuntimeRoot = path.join(systemRoot, "projects/project-one");
  const store = createVibe64SessionStore({ projectContextRoot: systemRoot, projectRuntimeRoot });
  const { activeSessionsRoot, closingSessionsRoot } = store.paths();
  return { systemRoot, store, activeSessionsRoot, closingSessionsRoot };
}

test("the numbered upgrade refuses without its owner, checks without writing, converts every chat's record with a backup, and a second run changes nothing", async (t) => {
  const { systemRoot, store, activeSessionsRoot, closingSessionsRoot } = await workspace(t);
  await store.createSession({ sessionId: "main", runtimeKind: "genesis" });
  const mainPlans = path.join(activeSessionsRoot, "main/plans");
  const helperPlans = path.join(activeSessionsRoot, "main/conversations/helper/plans");
  const stopped = json(stoppedIn("building", { reason: "stop", summary: "you pressed Stop", message: "Stopped at your request." }));
  await put(path.join(mainPlans, "state.json"), stopped);
  await put(path.join(mainPlans, "current.md"), "# Plan\n");
  await put(path.join(helperPlans, "state.json"), json(stoppedIn("building", { reason: "question", message: "Which table?" })));
  // A Checking plan in a closing session, and a v2 record beside an earlier editor's passed Verification.
  await put(path.join(closingSessionsRoot, "closing-one/plans/state.json"), json(v1({ state: "checking", part: "lint" })));
  // A plan the person stopped during its final check: Paused, and no check runs.
  await put(path.join(activeSessionsRoot, "stopped-check/plans/state.json"),
    json(stoppedIn("checking", { reason: "stop", summary: "you pressed Stop", message: "Stopped at your request." })));
  const current = json({ schemaVersion: 2, on: true, phase: "building", at: AT });
  await put(path.join(activeSessionsRoot, "current/plans/state.json"), current);
  await put(path.join(activeSessionsRoot, "current/plans/verification.json"), json({ schemaVersion: 1, status: "passed" }));
  // An earlier editor's failed Verification with no record beside it, the plan the release before read as Stopped.
  await put(path.join(activeSessionsRoot, "verified/plans/verification.json"), json({ schemaVersion: 1, status: "failed",
    verification: { run: { command: "npm test", exit: 1, runId: "host c9" }, failed: [{ item: 2, title: "Save", failing: ["save.test.js"] }] } }));

  const backupRoot = path.join(systemRoot, "upgrades/backups/20261215-plan-on-flag");
  const context = { systemRoot, backupRoot, report: () => {}, upgradePlanOnFlag };
  assert.equal(planOnFlag.id, "20261215-plan-on-flag");
  await assert.rejects(planOnFlag.run({ systemRoot, backupRoot, report: () => {} }), /candidate upgrade-state command/u);
  const before = await snapshot(systemRoot);
  await planOnFlag.run({ ...context, apply: false });
  assert.deepEqual(await snapshot(systemRoot), before, "the check writes nothing");

  await planOnFlag.run({ ...context, apply: true });
  const read = (sessionId, routingConversationId = "") => readPlanState({ runtime: { store }, session: { sessionId }, routingConversationId });
  assert.deepEqual(await read("main"), { on: false, phase: "building", at: AT }, "the person's Stop is Paused, read by this release");
  assert.deepEqual(await read("main", "helper"), { on: true, phase: "building", at: AT,
    waiting: { kind: "question", why: PLAN_WAITING_WHY.question, message: "Which table?" } });
  assert.deepEqual(JSON.parse(await readFile(path.join(closingSessionsRoot, "closing-one/plans/state.json"), "utf8")),
    { schemaVersion: 2, on: true, phase: "checking", at: AT, part: "lint" });
  const stoppedCheck = { runtime: { store }, session: { sessionId: "stopped-check" } };
  assert.deepEqual([planRunState(await readPlanState(stoppedCheck)), await planChecking(stoppedCheck)], ["paused", false],
    "a plan stopped in its final check reads Paused, its check not running");
  assert.equal(await readFile(path.join(activeSessionsRoot, "current/plans/state.json"), "utf8"), current, "a v2 record is left byte for byte");
  await assert.rejects(readFile(path.join(activeSessionsRoot, "current/plans/verification.json")), { code: "ENOENT" });
  await assert.rejects(readFile(path.join(activeSessionsRoot, "verified/plans/verification.json")), { code: "ENOENT" });
  const verified = JSON.parse(await readFile(path.join(activeSessionsRoot, "verified/plans/state.json"), "utf8"));
  assert.ok(Number.isFinite(Date.parse(verified.at)));
  assert.deepEqual({ ...verified, at: "" }, { schemaVersion: 2, on: true, phase: "checking", at: "", waiting: { kind: "check-failed",
    why: PLAN_WAITING_WHY["check-failed"], message: "The plan's final check failed: npm test exited 1 (item 2, “Save”: save.test.js).",
    checkId: "c9", log: "vibe64-helper check follow c9" } });
  assert.equal(await readFile(path.join(mainPlans, "current.md"), "utf8"), "# Plan\n");
  const backups = await snapshot(backupRoot);
  assert.equal(backups[path.join("before", path.relative(systemRoot, path.join(mainPlans, "state.json")))], stopped, "the old record is backed up");

  const after = await snapshot(systemRoot);
  await planOnFlag.run({ ...context, apply: true });
  assert.deepEqual(await snapshot(systemRoot), after, "a retry changes nothing");
  const freshBackups = path.join(systemRoot, "upgrades/backups/again");
  await planOnFlag.run({ ...context, backupRoot: freshBackups, apply: true });
  assert.deepEqual(await snapshot(systemRoot), after, "a second run finds nothing to change and backs nothing up");
});

test("an unreadable record stops the upgrade with its path, before anything is written", async (t) => {
  for (const [file, text] of [["state.json", "{"], ["state.json", json({ schemaVersion: 7 })], ["verification.json", "[]"]]) {
    const { systemRoot, activeSessionsRoot } = await workspace(t);
    await put(path.join(activeSessionsRoot, "a/plans/state.json"), json(v1({ state: "building" })));
    const broken = path.join(activeSessionsRoot, "b/plans", file);
    await put(broken, text);
    const before = await snapshot(systemRoot);
    const backupRoot = path.join(systemRoot, "upgrades/backups/20261215-plan-on-flag");
    for (const apply of [false, true]) {
      await assert.rejects(planOnFlag.run({ systemRoot, backupRoot, report: () => {}, upgradePlanOnFlag, apply }),
        (error) => error.message.includes(`${broken} is unreadable`), `${file}: ${text}`);
    }
    assert.deepEqual(await snapshot(systemRoot), before, "nothing is written");
  }
});

/** One apply of the upgrade: the bytes it read through read calls (rchar) and its wall time in milliseconds. */
async function measuredApply(systemRoot) {
  const before = bytesRead();
  const started = performance.now();
  await planOnFlag.run({ systemRoot, backupRoot: path.join(systemRoot, "upgrades/backups/20261215-plan-on-flag"), report: () => {},
    upgradePlanOnFlag, apply: true });
  return { read: bytesRead() - before, ms: performance.now() - started };
}

// An upgrade's cost follows what it changes, never what is stored (docs/state-upgrades.md, the size rule): it reads
// only plan records, never a plan, its Progress, an archive or anything else a session holds.
test("its cost follows the plan records, never the sessions' other files or archives", IO_COUNTED, async (t) => {
  const small = await workspace(t);
  await put(path.join(small.activeSessionsRoot, "one/plans/state.json"), json(stoppedIn("building", { reason: "ended" })));
  const smallRun = await measuredApply(small.systemRoot);

  const large = await workspace(t);
  await put(path.join(large.activeSessionsRoot, "one/plans/state.json"), json(stoppedIn("building", { reason: "ended" })));
  await put(path.join(large.store.paths().archivedSessionsRoot, "old.tar.gz"), "");
  await truncate(path.join(large.store.paths().archivedSessionsRoot, "old.tar.gz"), 4 * 1024 ** 3);
  for (let index = 0; index < 300; index += 1) {
    const plans = path.join(large.activeSessionsRoot, `s${index}/plans`);
    await put(path.join(plans, "current.md"), "");
    await truncate(path.join(plans, "current.md"), 16 * 1024 ** 2);
    await put(path.join(plans, "item-checks.json"), json({ schemaVersion: 1, records: [] }));
    await put(path.join(large.activeSessionsRoot, `s${index}/conversations/helper/plans/progress.md`), "");
  }
  const largeRun = await measuredApply(large.systemRoot);
  assert.ok(largeRun.read - smallRun.read < 1024 * 1024, `5 GiB more stored read ${largeRun.read - smallRun.read} bytes more`);
  // The bytes above are the proof of the size rule. The time is only compared with the small run's, on the same machine
  // and load, never with a clock of its own: a busy test machine slows both.
  assert.ok(largeRun.ms < 20 * Math.max(smallRun.ms, 250), `the large apply took ${Math.round(largeRun.ms)} ms, the small ${Math.round(smallRun.ms)} ms`);
  assert.equal(JSON.parse(await readFile(path.join(large.activeSessionsRoot, "one/plans/state.json"), "utf8")).waiting.kind, "ended");
});
