import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { studioAppVersion } from "@local/vibe64-core/server/studioRoots";
import { CRASH_KIND, crashRecordId, readVibe64CrashRecords, writeCrashRecordSync } from "@local/vibe64-core/server/crashRecords";
import {
  TURN_RESUME_LOOP_WINDOW_MS,
  TURN_RESUME_PLANNED_LOOP_LIMIT,
  createServerRun,
  helpersRunningLine,
  interruptionNotice,
  nextTurnInterruptions,
  interruptionStop,
  restartResumes,
  resumeNoteForAi,
  signInRefusedAgain,
  turnEnding
} from "../../packages/vibe64-terminals/src/server/turnInterruptions.js";
import {
  turnInterruptionAccountWait,
  turnInterruptionCarriedOn,
  turnInterruptionLines
} from "../../packages/vibe64-terminals/src/shared/turnInterruptionText.js";

async function systemRoot(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), "v64-server-runs-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

test("a server run tells how the run before it ended: an orderly stop, an update, a crash with its record", async t => {
  const root = await systemRoot(t);
  // Three servers one after another, a second apart.
  const start = Date.now() - 10_000;
  const stopped = createServerRun({ systemRoot: root, now: () => start });
  await stopped.recordPlannedStop("server-shutdown");
  const crashed = createServerRun({ systemRoot: root, now: () => start + 1000 });
  await crashed.started;
  const now = createServerRun({ systemRoot: root, version: "0.1.86", now: () => start + 2000 });
  await now.started;
  assert.equal(await now.endOf(now.id), null, "this run has not ended");
  assert.deepEqual(await now.endOf(stopped.id), { cause: "restart", at: JSON.parse(await readFile(path.join(root, "server-runs", `${stopped.id}.json`), "utf8")).stoppedAt });
  // No crash record yet: an unexpected end, at this run's start.
  assert.deepEqual(await now.endOf(crashed.id), { cause: "crash", at: now.startedAt });
  // The crash record from that run's start on names what crashed and when.
  const at = new Date().toISOString();
  const id = crashRecordId(at, 4242);
  writeCrashRecordSync({ systemRoot: root, record: { id, at, pid: 4242, kind: CRASH_KIND.FATAL_ERROR,
    error: { name: "Error", message: "read ECONNRESET", code: "ECONNRESET", stack: null }, uptimeSeconds: 10, version: "0.1.0",
    activeTurns: 2, resumed: null } });
  assert.deepEqual(await now.endOf(crashed.id), { cause: "crash", at, crashMessage: "read ECONNRESET", crashId: id });
  // A run whose record is gone (an older Vibe64 sent the turn) is an unknown run.
  assert.deepEqual(await now.endOf(""), { cause: "crash", at: now.startedAt, unknownRun: true });
  // An earlier release that stopped in order: an update.
  const earlier = path.join(root, "server-runs", `${stopped.id}.json`);
  await writeFile(earlier, JSON.stringify({ ...JSON.parse(await readFile(earlier, "utf8")), version: "0.0.0-earlier" }));
  assert.equal((await now.endOf(stopped.id)).cause, "update");
  assert.deepEqual(await now.previousEnd(), await now.endOf(crashed.id), "the run before this one is the last to start");
  // The crash's turns resumed are counted into its record, once each.
  await now.countCrashTurn(id, true);
  await now.countCrashTurn(id, false);
  await now.countCrashTurn(id, true);
  const [record] = (await readVibe64CrashRecords({ systemRoot: root })).records;
  assert.equal(record.resumed, 2);
});

// 22 Dec 2026: a planned restart's stop overran its deadline and the editor exited 1 s in, before the stop's mark was
// written, so the next run read the four turns it cut as a crash and resumed none.
test("an orderly stop is on its run's record as it begins, before a stop past its deadline can exit", async t => {
  const root = await systemRoot(t);
  const run = createServerRun({ systemRoot: root });
  await run.started;
  const stopping = run.recordPlannedStop("server-shutdown");
  const record = JSON.parse(readFileSync(path.join(root, "server-runs", `${run.id}.json`), "utf8"));
  assert.equal(record.stopReason, "server-shutdown");
  assert.ok(record.stoppedAt, "the stop is on record at once");
  await stopping;
  const next = createServerRun({ systemRoot: root });
  assert.equal((await next.endOf(run.id)).cause, "restart");
});

// 22 Dec 2026: a hosted release bundles this module where no package.json is, so every run recorded version null and an
// update read as a restart. The version is the app root's, which a host's release names itself in.
test("a server run records the app's version, read from the app root wherever the modules are", async t => {
  const root = await systemRoot(t);
  const appRoot = path.join(root, "app");
  await mkdir(appRoot);
  await writeFile(path.join(appRoot, "package.json"), JSON.stringify({ name: "composed", version: "0.1.86+abcdef0" }));
  const env = { VIBE64_APP_ROOT: appRoot };
  assert.equal(studioAppVersion({ env }), "0.1.86+abcdef0");
  assert.equal(studioAppVersion({ env: { VIBE64_APP_ROOT: path.join(root, "none") } }), null, "no package.json: unknown");
  const run = createServerRun({ systemRoot: root, version: studioAppVersion({ env }) });
  await run.started;
  assert.equal(JSON.parse(await readFile(path.join(root, "server-runs", `${run.id}.json`), "utf8")).version, "0.1.86+abcdef0");
});

test("a server run keeps the last runs' records and never the oldest beyond them", async t => {
  const root = await systemRoot(t);
  const ids = [];
  for (let index = 0; index < 23; index += 1) {
    const run = createServerRun({ systemRoot: root, now: () => Date.UTC(2026, 10, 24, 4, 0, index) });
    await run.started;
    ids.push(run.id);
  }
  // The runs started at seconds 3 to 22 stay; the three oldest are gone.
  assert.deepEqual((await readdir(path.join(root, "server-runs"))).sort(), ids.slice(3).map(id => `${id}.json`).sort());
});

test("an earlier run still runs only while its own process does: not this one, not a dead or reused pid", async t => {
  const root = await systemRoot(t);
  const own = createServerRun({ systemRoot: root });
  await own.started;
  const now = createServerRun({ systemRoot: root });
  await now.started;
  assert.equal(await now.isRunning(own.id), false, "a run of this process (in a test) is not another server");
  assert.equal(await now.isRunning(now.id), false);
  assert.equal(await now.isRunning(""), false);
  const other = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
  t.after(() => { if (other.exitCode === null && other.signalCode === null) other.kill("SIGKILL"); });
  const file = path.join(root, "server-runs", `${own.id}.json`);
  const record = JSON.parse(await readFile(file, "utf8"));
  const stat = await readFile(`/proc/${other.pid}/stat`, "utf8").catch(() => "");
  const start = stat ? stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19] : null;
  await writeFile(file, JSON.stringify({ ...record, pid: other.pid, processStart: start }));
  assert.equal(await now.isRunning(own.id), true, "the earlier server's process still runs");
  if (start) {
    // The same pid with another start is another process: the earlier server ended.
    await writeFile(file, JSON.stringify({ ...record, pid: other.pid, processStart: `${start}1` }));
    assert.equal(await now.isRunning(own.id), false);
  }
  const exited = new Promise(resolve => other.once("exit", resolve));
  other.kill("SIGKILL");
  await exited;
  await writeFile(file, JSON.stringify({ ...record, pid: other.pid, processStart: start }));
  assert.equal(await now.isRunning(own.id), false, "an exited process no longer runs the turn");
});

test("the loop rule resumes an unplanned end twice in a row and stops the third, each within the window of the resume before it", () => {
  const now = Date.parse("2026-11-24T04:20:00.000Z");
  const first = nextTurnInterruptions(undefined, { key: "a", at: "2026-11-24T04:18:05.000Z", cause: "crash" }, now);
  assert.equal(first.resume, true);
  assert.equal(first.history.length, 1);
  assert.equal(first.history[0].resumedAt, new Date(now).toISOString());
  const repeated = nextTurnInterruptions(first.history, { key: "a", at: "2026-11-24T04:18:05.000Z", cause: "crash" }, now + 1000);
  assert.equal(repeated.repeated, true);
  assert.equal(repeated.history, first.history);
  // The second unplanned end in a row is resumed too.
  const second = nextTurnInterruptions(first.history, { key: "b", at: "x", cause: "engine" }, now + 60_000);
  assert.deepEqual([second.resume, second.loop], [true, false]);
  // The third, within the window of the second's resume, stops: the person's Continue carries it on.
  const loop = nextTurnInterruptions(second.history, { key: "c", at: "x", cause: "crash" }, now + 60_000 + TURN_RESUME_LOOP_WINDOW_MS - 1);
  assert.deepEqual([loop.resume, loop.loop, loop.entry.resumedAt], [false, true, null]);
  const later = nextTurnInterruptions(second.history, { key: "c", at: "x", cause: "crash" }, now + 60_000 + TURN_RESUME_LOOP_WINDOW_MS);
  assert.equal(later.resume, true, "one long after the last resume starts a new run");
  // A second end long after the first's resume starts the count again, so the third in a row is one more.
  const slow = nextTurnInterruptions(first.history, { key: "b", at: "x", cause: "crash" }, now + TURN_RESUME_LOOP_WINDOW_MS);
  assert.equal(nextTurnInterruptions(slow.history, { key: "c", at: "x", cause: "crash" }, now + TURN_RESUME_LOOP_WINDOW_MS + 1000).resume, true);
  // After a loop stop the next interruption is resumed again: Continue resumed it, or it ran on.
  assert.equal(nextTurnInterruptions(loop.history, { key: "d", at: "x", cause: "crash" }, now + 2 * 60_000).resume, true);
  assert.equal(nextTurnInterruptions(undefined, { key: "a", at: "x", cause: "sign-in" }, now, { resumes: false }).resume, false);
});

test("a planned stop (a release, a rollback, a restart) never counts: what ran carries on, and the stops between unplanned ends neither count nor part them", () => {
  const now = Date.parse("2026-11-24T04:20:00.000Z");
  let history;
  // A move's reboot, the rollback four minutes later, the release again, and five more: each carries on.
  for (const [index, cause] of ["restart", "update", "update", "restart", "update", "restart", "update", "restart", "update"].entries()) {
    const decision = nextTurnInterruptions(history, { key: `p${index}`, at: "x", cause }, now + index * 60_000);
    assert.deepEqual([decision.resume, decision.loop], [true, false], `planned stop ${index + 1}`);
    history = decision.history;
  }
  // Unplanned ends with planned stops between them: the third unplanned end in a row still stops.
  history = undefined;
  const causes = ["crash", "update", "crash", "restart", "crash"];
  const decisions = causes.map((cause, index) => {
    const decision = nextTurnInterruptions(history, { key: `u${index}`, at: "x", cause }, now + index * 60_000);
    history = decision.history;
    return decision.resume;
  });
  assert.deepEqual(decisions, [true, true, true, true, false]);
});

test("the backstop: a turn that keeps stopping Vibe64 in order at once stops at the tenth planned stop in a row", () => {
  const now = Date.parse("2026-11-24T04:20:00.000Z");
  let history;
  const resumes = [];
  for (let index = 0; index < TURN_RESUME_PLANNED_LOOP_LIMIT; index += 1) {
    const decision = nextTurnInterruptions(history, { key: `k${index}`, at: "x", cause: "restart" }, now + index * 30_000);
    history = decision.history;
    resumes.push(decision.resume);
  }
  assert.deepEqual(resumes, [...Array(TURN_RESUME_PLANNED_LOOP_LIMIT - 1).fill(true), false]);
  // Ten minutes of work between two of them is progress: the run starts again.
  history = undefined;
  for (let index = 0; index < TURN_RESUME_PLANNED_LOOP_LIMIT; index += 1) {
    const gap = index === 5 ? TURN_RESUME_LOOP_WINDOW_MS : 30_000;
    const decision = nextTurnInterruptions(history, { key: `g${index}`, at: "x", cause: "update" }, now + index * 30_000 + (index >= 5 ? gap : 0));
    assert.equal(decision.resume, true, `planned stop ${index + 1}`);
    history = decision.history;
  }
  assert.equal(history.length, TURN_RESUME_PLANNED_LOOP_LIMIT - 1, "the history keeps what the backstop reads");
});

test("a sign-in refusal right after Vibe64 continued from one is refused again; its wait says what AI Accounts shows", () => {
  const now = Date.parse("2026-11-29T05:33:00.000Z");
  const signIn = { key: "a", at: "2026-11-29T05:32:47.402Z", cause: "sign-in", detail: "Not logged in · Please run /login" };
  assert.equal(signInRefusedAgain(undefined, now), false);
  const continued = nextTurnInterruptions(undefined, signIn, now).history;
  assert.equal(signInRefusedAgain(continued, now + 60_000), true);
  assert.equal(signInRefusedAgain(continued, now + TURN_RESUME_LOOP_WINDOW_MS), false, "one long after the continuation is a new refusal");
  // A refusal that waited (not continued), and another cause continued, are no continuation from a sign-in.
  assert.equal(signInRefusedAgain(nextTurnInterruptions(undefined, signIn, now, { resumes: false }).history, now + 1000), false);
  assert.equal(signInRefusedAgain(nextTurnInterruptions(undefined, { ...signIn, cause: "engine" }, now).history, now + 1000), false);
  // Refused again although AI Accounts shows the account connected: the wait says so, and what the person can do.
  const waiting = interruptionNotice(signIn, "account", { connected: true });
  assert.equal(waiting.text, "The AI account needs signing in again at 05:32 UTC: Not logged in · Please run /login.\n" +
    "Not resumed yet: the AI still says it isn't signed in, although AI Accounts shows the account connected. Sign in to it " +
    "again in AI Accounts, and Vibe64 continues it, or choose Continue to try again now.");
  assert.equal(waiting.data.vibe64TurnInterruption.connected, true);
  assert.match(interruptionNotice(signIn, "account", { connected: true, goal: true }).text, /, or choose Continue to try again now\.$/u);
  assert.equal(turnInterruptionAccountWait("sign-in", "", { connected: true }), "The AI still says it isn't signed in, although AI " +
    "Accounts shows the account connected. Sign in to it again in AI Accounts, and Vibe64 continues this turn, or choose Continue to try again now.");
  assert.equal(turnInterruptionAccountWait("sign-in"), "Sign in to the AI account again in AI Accounts, and Vibe64 continues this turn.");
  // No error text to quote: the wait is the Vibe64 sentence alone, never one that begins with a stray full stop.
  assert.equal(turnInterruptionAccountWait("account"), "Vibe64 continues this turn once an AI account you can use is set in AI Accounts.");
  assert.equal(turnInterruptionAccountWait("account", "", { goal: true }), "Vibe64 continues the goal once an AI account you can use is set in AI Accounts.");
  assert.equal(turnInterruptionAccountWait("account", "Your plan ended."), "Your plan ended. Vibe64 continues this turn once an AI account you can use is set in AI Accounts.");
  // The loop rule's stop names the sign-in.
  assert.equal(interruptionNotice(signIn, "loop").text, "The AI account needs signing in again at 05:32 UTC: Not logged in · Please run /login.\n" +
    "Not resumed: stopped: the AI account was signed out three times in a row while it ran.");
});

test("what ended a turn this server sent, and that a chat's turn resumes by itself only after an orderly restart", () => {
  const ended = (state, error = "", observationError = "") => turnEnding({ state, error, observationError });
  assert.equal(ended("completed"), null);
  assert.equal(ended("cancelled"), null);
  assert.equal(ended("interrupted"), null, "an interrupt with nothing to say is the person's Stop");
  assert.deepEqual(ended("failed", "Claude stopped unexpectedly (exit 1). The conversation so far is saved; send a message to continue."),
    { cause: "engine", detail: "Claude stopped unexpectedly (exit 1)." });
  assert.equal(ended("failed", "", "The connection to Codex was lost.").cause, "connection");
  assert.equal(ended("failed", "read ECONNRESET").cause, "connection");
  assert.equal(ended("failed", "API Error: 529 Overloaded").cause, "overloaded");
  assert.equal(ended("failed", "Not logged in · Please run /login").cause, "sign-in");
  // Claude Code's refusal of a revoked sign-in, and JSKIT's answer for a conversation whose account signed out under it.
  assert.equal(ended("failed", "OAuth token revoked · Please run /login").cause, "sign-in");
  assert.equal(ended("failed", "Claude isn't connected. Sign in to Claude, then send your message again.").cause, "sign-in");
  assert.equal(ended("failed", "Claude AI usage limit reached|1767225600").cause, "usage-limit");
  assert.equal(ended("failed", "Model refused the request.").cause, "failed");
  assert.equal(ended("timed_out").cause, "failed");
  assert.deepEqual(["crash", "restart", "update", "engine", "connection", "overloaded", "sign-in", "usage-limit", "failed"].map(restartResumes),
    [false, true, true, false, false, false, false, false, false]);
  // Every other end stops it: its red entry's outcome, its one plain message, and the words a stopped plan's bar shows.
  assert.deepEqual(interruptionStop({ cause: "connection", detail: "The connection to Codex was lost." }), { outcome: "not-resumed",
    error: "The connection to the AI was lost: The connection to Codex was lost. Send a message to go on.",
    summary: "the connection to the AI was lost" });
  assert.deepEqual(interruptionStop({ cause: "sign-in" }), { outcome: "sign-in",
    error: "The AI account needs signing in again. Sign in to it again in AI Accounts, then send a message.",
    summary: "the AI account is signed out" });
  assert.deepEqual(interruptionStop({ cause: "usage-limit", detail: "You've hit your session limit" }), { outcome: "usage-limit",
    error: "The AI account reached its usage limit: You've hit your session limit. Vibe64 resumes it once the limit resets or " +
      "the AI account changes, or send a message to go on now.",
    summary: "the AI account reached its usage limit" });
  assert.equal(interruptionStop({ cause: "crash" }).error, "Vibe64 restarted (the server stopped unexpectedly). Send a message to go on.");
});

test("a turn that ended completed after one of its background items was stopped is no interruption; a failed one still is", () => {
  // JSKIT keeps the turn's own outcome when a background task ends by a stop (stopped or killed), so its run is completed.
  assert.equal(turnEnding({ state: "completed", error: "" }), null);
  assert.deepEqual(turnEnding({ state: "failed", error: "Model refused the request." }),
    { cause: "failed", detail: "Model refused the request." });
});

test("the red entry and the AI's note say what happened, with the time in UTC on the server and the viewer's own clock", () => {
  const interruption = { key: "m:t", cause: "crash", at: "2026-11-24T04:18:05.000Z", crashMessage: "read ECONNRESET", crashId: "x" };
  const notice = interruptionNotice(interruption, "resumed");
  assert.equal(notice.messageId, "vibe64-turn-interrupted:m:t:resumed");
  assert.equal(notice.text, "Vibe64 crashed at 04:18 UTC: read ECONNRESET.\nResumed after Vibe64 restarted at 04:18 UTC.");
  assert.deepEqual(notice.data.vibe64TurnInterruption, { cause: "crash", at: interruption.at, outcome: "resumed", crashMessage: "read ECONNRESET" });
  const perth = at => new Date(at).toLocaleTimeString("en-AU", { hour: "2-digit", minute: "2-digit", hour12: false, timeZone: "Australia/Perth" });
  assert.deepEqual(turnInterruptionLines(notice.data.vibe64TurnInterruption, perth),
    ["Vibe64 crashed at 12:18: read ECONNRESET.", "Resumed after Vibe64 restarted at 12:18."]);
  assert.equal(interruptionNotice({ ...interruption, crashMessage: "" }, "loop").text,
    "Vibe64 restarted at 04:18 UTC (the server stopped unexpectedly).\nNot resumed: stopped: Vibe64 stopped unexpectedly three times in a row while it ran.");
  assert.equal(interruptionNotice({ key: "g", cause: "update", at: interruption.at }, "loop", { goal: true }).text,
    "Vibe64 was updated at 04:18 UTC, which stopped this turn.\nNot resumed: stopped: Vibe64 was stopped and started again 10 times in a row while it ran. Choose Continue to try again.");
  assert.equal(interruptionNotice({ key: "o", cause: "overloaded", at: interruption.at }, "loop").text,
    "The AI service was overloaded at 04:18 UTC.\nNot resumed: stopped: the AI service was overloaded three times in a row while it ran.");
  // A planned stop that what ran carried on through is one informational line, not a red entry.
  const update = interruptionNotice({ key: "u", cause: "update", at: interruption.at }, "resumed", { goal: true });
  assert.equal(update.text, "Vibe64 was updated at 04:18 UTC; the goal carried on.");
  assert.deepEqual(update.data.vibe64TurnInterruption, { cause: "update", at: interruption.at, outcome: "resumed", goal: true });
  assert.equal(turnInterruptionCarriedOn(update.data.vibe64TurnInterruption), true);
  assert.equal(turnInterruptionCarriedOn(notice.data.vibe64TurnInterruption), false, "a crash's resume is still a red entry");
  assert.deepEqual(turnInterruptionLines(update.data.vibe64TurnInterruption, perth), ["Vibe64 was updated at 12:18; the goal carried on."]);
  assert.equal(interruptionNotice({ key: "r", cause: "restart", at: interruption.at }, "resumed").text,
    "Vibe64 was restarted at 04:18 UTC; this turn carried on.");
  // Continued on the AI account connected now, which changed since it last ran.
  assert.equal(interruptionNotice({ key: "r", cause: "restart", at: interruption.at }, "resumed", { goal: true, newConnection: true }).text,
    "Vibe64 was restarted at 04:18 UTC; the goal carried on with the AI account connected now.");
  assert.equal(interruptionNotice(interruption, "resumed", { goal: true, newConnection: true }).text,
    "Vibe64 crashed at 04:18 UTC: read ECONNRESET.\nResumed after Vibe64 restarted at 04:18 UTC, with the AI account connected now.");
  // A goal its restart could not continue says why, and what to do.
  assert.equal(interruptionNotice({ key: "n", cause: "restart", at: interruption.at }, "not-resumed",
    { goal: true, error: "Sign in to Claude Code with your Claude account before continuing." }).text,
  "Vibe64 restarted at 04:18 UTC (it was stopped and started again).\nNot resumed: Sign in to Claude Code with your Claude account before continuing. Choose Continue to try again.");
  assert.equal(interruptionNotice({ key: "n", cause: "restart", at: interruption.at }, "not-resumed").text,
    "Vibe64 restarted at 04:18 UTC (it was stopped and started again).\nNot resumed.");
  assert.equal(interruptionNotice({ key: "e", cause: "engine", at: interruption.at, detail: "Claude stopped unexpectedly (exit 137)." }, "failed",
    { error: "The AI account is unavailable." }).text,
  "The AI engine stopped at 04:18 UTC: Claude stopped unexpectedly (exit 137).\nThe resume could not be sent: The AI account is unavailable.");
  assert.equal(interruptionNotice({ key: "s", cause: "restart", at: interruption.at }, "stopped").text,
    "Vibe64 restarted at 04:18 UTC (it was stopped and started again).\nNot resumed: you stopped this turn.");
  assert.equal(resumeNoteForAi(interruption), "[Vibe64 note: your previous turn was interrupted. Vibe64 crashed at 04:18 UTC: " +
    "read ECONNRESET. Vibe64 resumed this conversation. Your work so far is kept. Before repeating any step, check the state " +
    "of what you were doing (files, Git, commands you started, anything half-done), then continue.]");
  assert.match(resumeNoteForAi({ key: "u", cause: "update", at: interruption.at }),
    /^\[Vibe64 note: your previous turn was interrupted\. Vibe64 was updated at 04:18 UTC, which stopped this turn\. Vibe64 resumed/u);
});

test("the resumed turn's note names the helpers that were running, to resume each by its id; shell commands are not helpers", () => {
  const at = "2026-11-24T04:18:05.000Z";
  const plain = "[Vibe64 note: your previous turn was interrupted. Vibe64 restarted at 04:18 UTC (it was stopped and " +
    "started again). Vibe64 resumed this conversation. Your work so far is kept. Before repeating any step, check the " +
    "state of what you were doing (files, Git, commands you started, anything half-done), then continue.]";
  const backgroundItems = [
    { id: "a1b2", kind: "local_agent", label: "Deslop the API", startedAt: at, status: "running" },
    { id: "watch", kind: "local_bash", label: "Watches the build", startedAt: at, status: "running" },
    { id: "c3d4", kind: "local_agent", label: "UI pass of Settings", startedAt: at, status: "stopping" },
    { id: "cmd-1", kind: "command", label: "npm test", startedAt: at, status: "running" }
  ];
  const line = "These helpers were running: a1b2 (Deslop the API), c3d4 (UI pass of Settings). Resume each by its id " +
    "with SendMessage rather than starting it again.";
  assert.equal(helpersRunningLine(backgroundItems), line);
  assert.equal(resumeNoteForAi({ key: "r", cause: "restart", at, backgroundItems }), `${plain.slice(0, -1)} ${line}]`);
  // With no helper running, the note is as it was.
  assert.equal(helpersRunningLine(backgroundItems.filter(item => item.kind !== "local_agent")), "");
  assert.equal(helpersRunningLine(undefined), "");
  assert.equal(resumeNoteForAi({ key: "r", cause: "restart", at, backgroundItems: [backgroundItems[1]] }), plain);
  assert.equal(resumeNoteForAi({ key: "r", cause: "restart", at }), plain);
});

test("an AI account's usage limit in each engine's words, with when it resets, and Prompt is too long while it holds", () => {
  const at = Date.parse("2026-11-30T14:39:10.000Z");
  const ended = (error, options = {}) => turnEnding({ state: "failed", error }, { now: at, ...options });
  // Claude Code names the limit and its reset in its own time zone: a time within the day, a date (and a year that
  // is not this one) beyond it, " · progress saved" after it when it says so.
  assert.deepEqual(ended("You've hit your session limit · resets 3:30pm (UTC)"),
    { cause: "usage-limit", detail: "You've hit your session limit", resetAt: "2026-11-30T15:30:00.000Z" });
  assert.deepEqual(ended("You've hit your weekly limit · resets Dec 4, 4pm (Australia/Perth) · progress saved"),
    { cause: "usage-limit", detail: "You've hit your weekly limit · progress saved", resetAt: "2026-12-04T08:00:00.000Z" });
  assert.equal(ended("You've hit your Opus limit · resets Jan 2, 2027, 3:30pm (UTC)", { now: Date.parse("2026-12-30T10:00:00.000Z") }).resetAt,
    "2027-01-02T15:30:00.000Z");
  assert.deepEqual(ended("You've hit your team's shared budget · your session limit resets 4pm (UTC)"),
    { cause: "usage-limit", detail: "You've hit your team's shared budget", resetAt: "2026-11-30T16:00:00.000Z" });
  // A time without its date is the next one: past midnight, it is tomorrow's.
  assert.equal(ended("You've hit your session limit · resets 12:30am (UTC)", { now: Date.parse("2026-11-30T23:50:00.000Z") }).resetAt,
    "2026-12-01T00:30:00.000Z");
  // Codex names it in the time zone it runs in, Vibe64's own.
  const local = new Date(at);
  let today = new Date(local.getFullYear(), local.getMonth(), local.getDate(), 15, 30).getTime();
  if (today < at - 3_600_000) today = new Date(local.getFullYear(), local.getMonth(), local.getDate() + 1, 15, 30).getTime();
  assert.deepEqual(ended("You’ve hit your usage limit. Upgrade to Pro (https://chatgpt.com/explore/pro), visit " +
    "https://chatgpt.com/settings/usage to purchase more credits or try again at 3:30 PM."), {
    cause: "usage-limit",
    detail: "You’ve hit your usage limit. Upgrade to Pro (https://chatgpt.com/explore/pro), visit https://chatgpt.com/settings/usage to purchase more credits",
    resetAt: new Date(today).toISOString()
  });
  assert.equal(ended("You’ve hit your usage limit. Try again at Dec 1st, 2026 3:30 PM.").resetAt,
    new Date(2026, 11, 1, 15, 30).toISOString());
  // Claude Code's older words carry the reset's epoch seconds.
  assert.equal(ended("Claude AI usage limit reached|1796056200").resetAt, "2026-11-30T16:30:00.000Z");
  // Limits and exhausted credit that name no reset, in Claude Code's, Codex's and the providers' words.
  for (const words of [
    "You've reached your Fable limit.",
    "You've hit your monthly spend limit · raise it at claude.ai/settings/usage",
    "You're out of usage credits. Switch to another model to continue.",
    "You've hit your team's shared budget. Switch to another model to continue.",
    "Your org is out of usage · contact your admin",
    "You hit your spend cap set in your workspace. Increase your spend cap to continue.",
    "Insufficient Balance",
    "You exceeded your current quota, please check your plan and billing details."
  ]) {
    const ending = ended(words);
    assert.deepEqual([ending.cause, ending.resetAt], ["usage-limit", undefined], words);
  }
  // A reset a day in the past, or months ahead, is not one Vibe64 waits for.
  assert.equal(ended("Claude AI usage limit reached|1767225600").resetAt, undefined);
  assert.equal(ended("You've hit your session limit · resets 3:30pm (Not/AZone)").resetAt, undefined);

  // Claude can't compact its context while its account's limit holds: the prompt it then sends is too long. That is
  // the limit, which resets when it said, not the AI's own error.
  const history = [{ key: "m:t1", at: "2026-11-30T14:39:10.000Z", cause: "usage-limit", resumedAt: "2026-11-30T14:39:10.000Z",
    resetAt: "2026-11-30T15:30:00.000Z" }];
  const tooLong = (now, error = "Prompt is too long") => turnEnding({ state: "failed", error }, { now: Date.parse(now), history });
  assert.deepEqual(tooLong("2026-11-30T14:40:35.000Z"), { cause: "usage-limit", resetAt: "2026-11-30T15:30:00.000Z",
    detail: "Prompt is too long, as the AI can't free room in its context until the limit resets" });
  assert.equal(tooLong("2026-11-30T14:40:35.000Z", "Codex ran out of room in the model's context window.").cause, "usage-limit");
  assert.equal(tooLong("2026-11-30T15:31:00.000Z").cause, "failed", "once the limit has reset it is the AI's error");
  assert.equal(turnEnding({ state: "failed", error: "Prompt is too long" }, { now: at }).cause, "failed", "and without a limit");
  assert.equal(tooLong("2026-11-30T14:40:35.000Z", "Model refused the request.").cause, "failed");
  // Its compaction refused by the limit, Claude Code names both: the limit, and its reset, is what it says.
  assert.deepEqual(ended("Prompt is too long · automatic compaction failed: You've hit your session limit · resets 3:30pm (UTC)"),
    { cause: "usage-limit", detail: "Prompt is too long · automatic compaction failed: You've hit your session limit",
      resetAt: "2026-11-30T15:30:00.000Z" });
});

test("a usage limit's red entry says when the limit resets, on the viewer's clock, and that Vibe64 resumes the turn then", () => {
  const limit = { key: "m:t", cause: "usage-limit", at: "2026-11-30T14:39:10.000Z", detail: "You've hit your session limit",
    resetAt: "2026-11-30T15:30:00.000Z" };
  const waiting = interruptionNotice(limit, "resuming", { resumeAt: "2026-11-30T15:31:00.000Z" });
  assert.equal(waiting.text,
    "The AI account reached its usage limit at 14:39 UTC: You've hit your session limit.\nThe limit resets at 15:30 UTC; Vibe64 resumes it then.");
  assert.deepEqual(waiting.data.vibe64TurnInterruption, { cause: "usage-limit", at: limit.at, outcome: "resuming", detail: limit.detail,
    resetAt: limit.resetAt, resumeAt: "2026-11-30T15:31:00.000Z" });
  // The viewer's clock: the time, and its day when asked.
  const perth = (at, { date = false } = {}) => {
    const time = new Date(at).toLocaleTimeString("en-AU", { hour: "2-digit", minute: "2-digit", hour12: false, timeZone: "Australia/Perth" });
    return date ? `${new Date(at).toLocaleDateString("en-AU", { day: "numeric", month: "short", timeZone: "Australia/Perth" })}, ${time}` : time;
  };
  assert.deepEqual(turnInterruptionLines(waiting.data.vibe64TurnInterruption, perth),
    ["The AI account reached its usage limit at 22:39: You've hit your session limit.", "The limit resets at 23:30; Vibe64 resumes it then."]);
  // A reset more than half a day after the stop names its day.
  const weekly = interruptionNotice({ ...limit, detail: "You've hit your weekly limit", resetAt: "2026-12-04T08:00:00.000Z" }, "resuming",
    { resumeAt: "2026-12-04T08:01:00.000Z" });
  assert.equal(weekly.text.split("\n")[1], "The limit resets at Dec 4, 08:00 UTC; Vibe64 resumes it then.");
  assert.match(perth("2026-12-04T08:00:00.000Z", { date: true }), /^4 Dec.* 16:00$/u);
  assert.equal(turnInterruptionLines(weekly.data.vibe64TurnInterruption, perth)[1],
    `The limit resets at ${perth("2026-12-04T08:00:00.000Z", { date: true })}; Vibe64 resumes it then.`);
  assert.equal(interruptionNotice(limit, "resumed").text.split("\n")[1], "Resumed after the usage limit reset.");
  assert.equal(interruptionNotice(limit, "loop").text.split("\n")[1],
    "Not resumed: stopped: the AI account reached its usage limit three times in a row while it ran.");
  // With no reset known, the request ends and Vibe64 resumes it once the AI account changes (F54); with one, at the reset too.
  const unknown = interruptionNotice({ key: "m:t", cause: "usage-limit", at: limit.at, detail: "You're out of usage credits" }, "usage-limit");
  assert.equal(unknown.text, "The AI account reached its usage limit at 14:39 UTC: You're out of usage credits.\n" +
    "Not resumed yet: Vibe64 resumes it once the AI account changes.");
  assert.equal(interruptionNotice(limit, "usage-limit").text.split("\n")[1],
    "Not resumed yet: Vibe64 resumes it when the limit resets at 15:30 UTC, or once the AI account changes.");
  assert.equal(interruptionNotice(limit, "resumed", { newConnection: true }).text.split("\n")[1], "Resumed with the AI account connected now.");
  // The loop rule keeps each interruption's reset, which tells a later Prompt is too long from the AI's own error.
  assert.equal(nextTurnInterruptions([], { ...limit }, Date.parse(limit.at)).entry.resetAt, limit.resetAt);
});

test("Claude Code's Context limit reached is its context, not a usage limit", () => {
  const ending = turnEnding({ state: "failed", error: "Context limit reached · /compact or /clear to continue" });
  assert.deepEqual([ending.cause, ending.detail], ["failed", "Context limit reached · /compact or /clear to continue"]);
});
