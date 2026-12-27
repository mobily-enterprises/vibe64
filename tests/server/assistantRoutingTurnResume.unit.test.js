import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { configurePlannedRestart } from "@local/vibe64-core/server/plannedRestart";
import { createServerRun } from "../../packages/vibe64-terminals/src/server/turnInterruptions.js";
import { readPlanState, writePlanState } from "../../packages/vibe64-terminals/src/server/assistantWorkPlan.js";
import { planRunState } from "../../packages/vibe64-terminals/src/shared/planState.js";
import { requestView } from "@local/vibe64-runtime/shared/assistantRequestState";
import { assistantRoutingRequestIsUnresolved } from "@local/vibe64-runtime/shared/assistantRouting";
import { fixture, planDocument, publishPlanFixture, reportOutcome } from "../fixtures/assistantRouting.js";
import { completePlan, finish, implement, tickItems } from "../fixtures/assistantPlanFlow.js";

const APP_VERSION = "0.1.86";

// Where the plan's record leaves it: working, checking, waiting or paused (planRunState).
const runState = async (f) => planRunState(await readPlanState(f.context));
/** The person's Resume of the fixture's built plan, paused before its Review and Deslop: that review starts. */
async function resumeReview(f) {
  await writePlanState(f.context, { on: false, phase: "building" });
  await f.service.send("session-1", { messageId: "plan-1", message: "Implement the plan.", submissionKind: "send", planAction: "resume" }, f.context);
}

// An AI turn that ends without finishing, and without the person stopping it, is resumed by itself only after an
// orderly restart, which keeps the state: once, in the same conversation, with Vibe64's note leading its message. Any
// other end (a crash, the AI engine, a lost connection, an overloaded service, a sign-out, a usage limit, the AI's
// error) ends its request with its reason, and the person's next message goes on (a plan's waits for the person, whose
// next message carries it on). Its chat's history keeps an entry of what happened and what
// Vibe64 did: red for a stop, one informational line for a restart it carried on through. The server-level proof (a
// real process killed mid-turn) is turnResumeAfterKill.integration.test.js.

const request = { messageId: "request-1", message: "Yes, implement it.", submissionKind: "send" };
// After the per-turn role instructions every routed message carries, the note leads the request itself: the person's,
// since nothing started the chat's ready plan (a plan not Building is no request's to build, 23 Dec 2026).
const NOTE = /\n\n\[Vibe64 note: your previous turn was interrupted\. [^\n]*\]\n\nContinue the person's request from its current state/u;

/**
 * A chat whose first turn is running under one server run, in its own system root; `next()` is the server after it.
 * With `stopWhileSending`, that server's orderly stop begins while the message is being sent: its prompt is out and
 * its receipt not yet back.
 * @param {import("node:test").TestContext} t
 * @param {object} [options] the routing fixture's options
 * @param {{ stopWhileSending?: boolean }} [how]
 */
async function runningTurn(t, options = {}, { stopWhileSending = false } = {}) {
  const root = await mkdtemp(path.join(os.tmpdir(), "v64-turn-resume-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  // Each run names the app's version, as the service gives it (studioAppVersion): an earlier release's differs.
  const first = createServerRun({ systemRoot: root, version: APP_VERSION });
  await first.started;
  const f = await fixture(t, { mode: "senior" }, { serverRun: first, ...options });
  if (stopWhileSending) {
    const dispatch = f.holdDispatch();
    const sending = f.service.send("session-1", request, f.context);
    await dispatch.started;
    await first.recordPlannedStop("server-shutdown");
    const closed = f.service.close();
    dispatch.release();
    await Promise.all([sending, closed]);
    assert.notEqual(f.state().stopped, true, "the server's stop is not the person's Stop");
  } else {
    await f.service.send("session-1", request, f.context);
  }
  assert.equal(f.state().status, "working");
  assert.equal(f.state().serverRunId, first.id);
  return {
    f,
    first,
    /** This server run's record. */
    runFile: run => path.join(root, "server-runs", `${run.id}.json`),
    /** The next server: its own run beside the earlier ones. */
    async next(overrides = {}) {
      const run = createServerRun({ systemRoot: root, version: APP_VERSION });
      await run.started;
      return { run, routing: f.restart({ serverRun: run, ...overrides }) };
    },
    notices: () => [...f.notices.values()].map(turn => turn.system),
    entries: () => [...f.notices.values()].map(turn => turn.system.data?.vibe64TurnInterruption).filter(Boolean)
  };
}

test("a turn carries on through planned restarts however close together, each told in one informational line", async t => {
  const h = await runningTurn(t);
  let run = h.first;
  for (let restart = 1; restart <= 3; restart += 1) {
    // Each server stops in order, as a release, its rollback and a machine restart stop it.
    await run.recordPlannedStop("server-shutdown");
    const next = await h.next();
    await next.routing.reconcile("session-1", h.f.context);
    assert.equal(h.f.sends.length, restart + 1, `restart ${restart} is carried on with exactly one message`);
    run = next.run;
  }
  assert.equal(h.f.state().status, "working");
  assert.equal(h.f.state().error, undefined);
  assert.deepEqual(h.notices().map(notice => notice.text.replace(/\d\d:\d\d/u, "HH:MM")),
    Array(3).fill("Vibe64 was restarted at HH:MM UTC; this turn carried on."));
  assert.deepEqual(h.entries().map(entry => [entry.cause, entry.outcome]), Array(3).fill(["restart", "resumed"]));
});

test("an orderly restart and an update are named as such", async t => {
  const h = await runningTurn(t);
  await h.first.recordPlannedStop("server-shutdown");
  await (await h.next()).routing.reconcile("session-1", h.f.context);
  assert.match(h.notices()[0].text, /^Vibe64 was restarted at \d\d:\d\d UTC; this turn carried on\.$/u);
  assert.match(h.f.sends[1].input.message, /Vibe64 restarted at \d\d:\d\d UTC \(it was stopped and started again\)\./u,
    "the AI's note still says what stopped its turn");
  // An earlier release's run that stopped in order: this server's version differs.
  const updated = await runningTurn(t);
  const file = updated.runFile(updated.first);
  const record = JSON.parse(await readFile(file, "utf8"));
  await writeFile(file, JSON.stringify({ ...record, version: "0.0.0-earlier", stoppedAt: new Date().toISOString() }));
  await (await updated.next()).routing.reconcile("session-1", updated.f.context);
  assert.match(updated.notices()[0].text, /^Vibe64 was updated at \d\d:\d\d UTC; this turn carried on\.$/u);
  assert.match(updated.f.sends[1].input.message, /Vibe64 was updated at/u);
});

// A restart cuts the turn off while its run is still stored active: the run the next server settles is that stored run,
// so the helpers it had running reach the resumed turn's note, to be resumed by their ids rather than started again.
test("a turn a planned restart cut off names the helpers its stored run had running in its resume note", async t => {
  const h = await runningTurn(t);
  h.f.context.session.agentRuns = [{ providerTurnId: h.f.state().turnId, state: "active", backgroundItems: [
    { id: "agent-7f3", kind: "local_agent", label: "Review the data layer", status: "running" },
    { id: "watch-1", kind: "local_bash", label: "Watches the build", status: "running" }
  ] }];
  await h.first.recordPlannedStop("server-shutdown");
  await (await h.next()).routing.reconcile("session-1", h.f.context);
  assert.equal(h.f.sends.length, 2, "the turn is resumed once");
  assert.ok(h.f.sends[1].input.message.includes("These helpers were running: agent-7f3 (Review the data layer). Resume " +
    "each by its id with SendMessage rather than starting it again."), h.f.sends[1].input.message);
});

// A server's stop that catches a message while it is being sent leaves its request as the sending leaves it: the turn
// it started is resumed by the next server, as after a crash, never stopped as the person's Stop would stop it.
test("a turn whose message an orderly stop catches while it is sent is resumed once by the next server", async t => {
  const h = await runningTurn(t, {}, { stopWhileSending: true });
  assert.equal(h.f.state().delivery, "accepted");
  await (await h.next()).routing.reconcile("session-1", h.f.context);
  assert.equal(h.f.sends.length, 2, "the turn is resumed with exactly one message");
  assert.match(h.f.sends[1].input.message, NOTE);
  const [entry] = h.entries();
  assert.deepEqual({ cause: entry?.cause, outcome: entry?.outcome }, { cause: "restart", outcome: "resumed" });
  assert.match(h.notices()[0].text, /^Vibe64 was restarted at \d\d:\d\d UTC; this turn carried on\.$/u);
});

test("a turn the person stopped is never resumed; a Stop the crash overtook says so", async t => {
  const h = await runningTurn(t);
  // Stop was saved, but the turn's end was never reported before the server died.
  h.f.metadata.assistant_routing_request = JSON.stringify({ ...h.f.state(), stopped: true });
  await (await h.next()).routing.reconcile("session-1", h.f.context);
  assert.equal(h.f.sends.length, 1, "a stopped turn is not resumed");
  assert.equal(h.f.state().status, "complete");
  assert.equal(h.entries()[0].outcome, "stopped");
  assert.match(h.notices()[0].text, /\nNot resumed: you stopped this turn\.$/u);
  // A turn the person stopped that ended as stopped gets no entry at all.
  const quiet = await runningTurn(t);
  await quiet.f.service.afterTurn("session-1", { payload: { agentRun: { active: false, state: "cancelled", providerTurnId: "turn-1" } } }, quiet.f.context);
  assert.equal(quiet.f.sends.length, 1);
  assert.deepEqual(quiet.entries(), []);
});

test("a finished turn is never resumed", async t => {
  const h = await runningTurn(t);
  await h.f.service.afterTurn("session-1", { payload: { agentRun: { active: false, state: "completed", providerTurnId: "turn-1" } } }, h.f.context);
  await (await h.next()).routing.reconcile("session-1", h.f.context);
  assert.equal(h.f.sends.length, 1);
  assert.deepEqual(h.entries(), []);
});

test("a message the previous server never sent is sent once after an orderly restart, and after a crash ends its request saying why; one it may have sent is checked, never repeated", async t => {
  // The server stopped while preparing to send: no attempt was made.
  const unsent = async (h) => {
    const preparing = { ...h.f.state(), status: "working", delivery: "sending" };
    delete preparing.attemptedMessageId;
    delete preparing.turnId;
    h.f.metadata.assistant_routing_request = JSON.stringify(preparing);
    h.f.receipts.clear();
  };
  const h = await runningTurn(t);
  await unsent(h);
  await h.first.recordPlannedStop("server-shutdown");
  await (await h.next()).routing.reconcile("session-1", h.f.context);
  assert.equal(h.f.sends.length, 2);
  assert.equal(h.f.sends[1].input.messageId, request.messageId, "the person's own message, as they sent it");
  assert.equal(h.f.sends[1].input.message, h.f.sends[0].input.message);
  assert.equal(h.notices()[0].messageId, "vibe64-turn-interrupted:request-1:unsent:resumed");

  // The server died instead: the request ends with why, and the person's next message goes on.
  const crashed = await runningTurn(t);
  await unsent(crashed);
  const afterCrash = await crashed.next();
  await afterCrash.routing.reconcile("session-1", crashed.f.context);
  assert.equal(crashed.f.sends.length, 1, "nothing is sent");
  assert.deepEqual([crashed.f.state().status, crashed.f.state().delivery, crashed.f.state().error],
    ["complete", "failed", "Vibe64 restarted (the server stopped unexpectedly). Send a message to go on."]);
  assert.equal(crashed.entries()[0].outcome, "not-resumed");
  await afterCrash.routing.send("session-1", { ...request, messageId: "request-2" }, crashed.f.context);
  assert.equal(crashed.f.sends.length, 2);
  assert.deepEqual([crashed.f.state().messageId, crashed.f.state().status, crashed.f.state().error], ["request-2", "working", undefined]);

  const unsure = await runningTurn(t);
  unsure.f.metadata.assistant_routing_request = JSON.stringify({ ...unsure.f.state(), status: "working", delivery: "sending", turnId: "" });
  unsure.f.receipts.clear();
  await (await unsure.next()).routing.reconcile("session-1", unsure.f.context);
  assert.equal(unsure.f.sends.length, 1, "an attempt the AI may have received is never sent again");
  assert.equal(unsure.f.state().delivery, "uncertain");
  assert.equal(unsure.entries()[0].outcome, "uncertain");
});

// 16 Dec 2026's class: a refusal that proves the message never reached the AI (its attachment gone, found while its input
// was prepared), even once its attempt was recorded, ends it unsent, failed with Retry, never uncertain, so it holds
// neither its chat nor Zap.
test("a message the next server finds it can't send ends failed with Retry, never holding its chat", async t => {
  const h = await runningTurn(t);
  const preparing = { ...h.f.state(), status: "working", delivery: "sending" };
  delete preparing.attemptedMessageId;
  delete preparing.turnId;
  h.f.metadata.assistant_routing_request = JSON.stringify(preparing);
  h.f.receipts.clear();
  await h.first.recordPlannedStop("server-shutdown");
  const refusal = Object.assign(new Error("This attachment is no longer available."), { delivery: "not-sent" });
  // The next server's own dispatch replaces the fixture's, which alone records `sends`: its attempts are counted here.
  let attempts = 0;
  const { routing } = await h.next({ dispatch: async (_id, input) => {
    attempts += 1;
    await input.onPromptSending({ threadId: "native-thread" });
    throw refusal;
  } });
  await routing.reconcile("session-1", h.f.context);
  const saved = h.f.state();
  assert.deepEqual([saved.status, saved.delivery, Object.hasOwn(saved, "attemptedMessageId")], ["complete", "failed", false]);
  assert.equal(assistantRoutingRequestIsUnresolved(saved, h.f.assignments.senior), false);
  assert.equal(attempts, 1, "the next server tries the unsendable message once, and sends nothing after it");
  await routing.reconcile("session-1", h.f.context);
  assert.equal(attempts, 1, "a failed message is never tried again on its own");
  assert.equal(h.f.sends.length, 1, "nothing reached the AI after the first turn");
});

test("a turn an earlier server still runs is left to it until that server has exited", async t => {
  const h = await runningTurn(t);
  // The earlier server is stopping in order, and its record names a process that still runs, as during a brief overlap
  // at restart.
  await h.first.recordPlannedStop("server-shutdown");
  const other = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
  t.after(() => { if (other.exitCode === null) other.kill("SIGKILL"); });
  const file = h.runFile(h.first);
  const start = (await readFile(`/proc/${other.pid}/stat`, "utf8").catch(() => "")).split(") ")[1]?.split(" ")[19] || null;
  await writeFile(file, JSON.stringify({ ...JSON.parse(await readFile(file, "utf8")), pid: other.pid, processStart: start }));
  const { routing } = await h.next();
  await routing.reconcile("session-1", h.f.context);
  assert.equal(h.f.sends.length, 1, "nothing is sent while the earlier server may still run the turn");
  assert.equal(h.f.state().status, "working");
  const exited = new Promise(resolve => other.once("exit", resolve));
  other.kill("SIGKILL");
  await exited;
  await routing.reconcile("session-1", h.f.context);
  assert.equal(h.f.sends.length, 2);
});

test("a temporary chat's turn is resumed the same way after a restart unless its read says it completed; a Main chat goal's turn is left to goal recovery", async t => {
  const h = await runningTurn(t, { allowAuto: false });
  h.f.context.routingConversationId = "chat-1";
  await h.first.recordPlannedStop("server-shutdown");
  await (await h.next()).routing.reconcile("session-1", h.f.context);
  assert.equal(h.f.sends.length, 2, "a temporary chat continues its own interrupted turn");
  assert.equal(h.entries()[0].outcome, "resumed");

  // A turn the earlier server's shutdown left whose answer had arrived: the chat's read (JSKIT's, from OpenCode's
  // history) reports it completed, so it is finished, never resumed.
  const answered = await runningTurn(t, { allowAuto: false });
  answered.f.context.routingConversationId = "chat-1";
  await answered.first.recordPlannedStop("server-shutdown");
  answered.f.agent.sessionState = async () => ({ turn: { id: answered.f.state().turnId, status: "completed", active: false } });
  await (await answered.next()).routing.reconcile("session-1", answered.f.context);
  assert.equal(answered.f.sends.length, 1, "a completed turn is not resumed");
  assert.deepEqual(answered.entries(), [], "and gets no red entry");

  const goal = await runningTurn(t);
  goal.f.agent.readGoal = async () => ({ status: "available", goal: { status: "active", objective: "All checks pass" } });
  await (await goal.next()).routing.reconcile("session-1", goal.f.context);
  assert.equal(goal.f.sends.length, 1);
  assert.deepEqual(goal.entries(), []);
});

// An AI task's chat (temporaryConversationTurns.js's routingConversationTask) is its task's to continue after an
// interruption (vibe64-ai-tasks): routing's resume would send the AI a second message beside the task runner's.
test("an AI task's interrupted chat turn is left to its task: routing neither resumes nor stops it, after a restart or a crash", async t => {
  for (const [how, planned] of [["after a restart", true], ["after a crash", false]]) {
    const h = await runningTurn(t, { allowAuto: false });
    Object.assign(h.f.context, { routingConversationId: "task-chat-1", routingConversationTask: true });
    if (planned) await h.first.recordPlannedStop("server-shutdown");
    await (await h.next()).routing.reconcile("session-1", h.f.context);
    assert.equal(h.f.sends.length, 1, `nothing is sent ${how}`);
    assert.deepEqual(h.entries(), [], `no entry is written ${how}`);
    assert.deepEqual(h.f.state().interruptions ?? [], [], `no interruption is recorded ${how}`);
  }
});

// Restart recovery (serviceTurnRecovery.js) gives up on a turn it can't settle, such as one whose sender the project no
// longer authorizes: routing's stopUnrecovered ends its request with why, once, naming the run that sent it.
const UNRECOVERED = "The person who sent it can no longer use this project.";
const NOT_RESUMED = "Vibe64 could not resume this turn after the restart: The person who sent it can no longer use this project. Send a message to go on.";

test("a turn restart recovery gave up on ends its request with why, once, naming the run that sent it", async t => {
  const h = await runningTurn(t);
  const { routing } = await h.next();
  assert.equal(await routing.stopUnrecovered("session-1", {}, { messageId: request.messageId, error: UNRECOVERED }), true);
  const stopped = h.f.state();
  assert.deepEqual([stopped.status, stopped.delivery, stopped.error, stopped.recoveryStopped],
    ["complete", "accepted", NOT_RESUMED, h.first.id]);
  assert.equal(h.f.sends.length, 1, "nothing is sent");
  assert.deepEqual(h.entries().map(entry => [entry.cause, entry.outcome]), [["crash", "not-resumed"]]);
  // Recovery's next attempt finds it ended: nothing changes, and its entry is written once.
  assert.equal(await routing.stopUnrecovered("session-1", {}, { messageId: request.messageId, error: UNRECOVERED }), false);
  assert.deepEqual(h.f.state(), stopped);
  assert.equal(h.notices().length, 1);
});

test("restart recovery's stop leaves alone a request that has since been replaced, and a Main chat goal's turn", async t => {
  const h = await runningTurn(t);
  const { routing } = await h.next();
  const before = h.f.state();
  assert.equal(await routing.stopUnrecovered("session-1", {}, { messageId: "request-0", error: UNRECOVERED }), false);
  assert.deepEqual(h.f.state(), before, "the request recovery saw was replaced by this one");
  h.f.agent.readGoal = async () => ({ status: "available", goal: { status: "active", objective: "All checks pass" } });
  assert.equal(await routing.stopUnrecovered("session-1", {}, { messageId: request.messageId, error: UNRECOVERED }), false);
  assert.deepEqual(h.f.state(), before, "a Main chat goal's turn is its goal recovery's");
  assert.deepEqual(h.entries(), []);
});

test("a request left being sent that restart recovery gave up on is never sent again: uncertain once attempted, else failed", async t => {
  for (const [attempted, delivery] of [[true, "uncertain"], [false, "failed"]]) {
    const h = await runningTurn(t);
    const left = { ...h.f.state(), delivery: "sending" };
    assert.ok(left.attemptedMessageId, "the running request's send was attempted");
    if (!attempted) delete left.attemptedMessageId;
    h.f.metadata.assistant_routing_request = JSON.stringify(left);
    const { routing } = await h.next();
    assert.equal(await routing.stopUnrecovered("session-1", {}, { messageId: request.messageId, error: UNRECOVERED }), true);
    assert.deepEqual([h.f.state().status, h.f.state().delivery, h.f.state().error], ["complete", delivery, NOT_RESUMED]);
    assert.equal(h.f.sends.length, 1, "nothing is sent");
  }
});

// The simple machine (7 Dec 2026): an interruption ends the request with its reason and one plain message; nothing
// resumes it by itself (no backoff, no account-set resume, no loop rule; but a usage limit's cut turn resumes once its
// AI account changes or its limit resets, assistantRoutingLimitResume.unit.test.js), and the person's next
// message goes on as a new request (10 Dec 2026). A restart keeps the state: a working turn is resumed once, and a plan's check that was running runs whole
// again. The planned-restart notice is information only: it holds no step back.

/** Every timer of a second or more that `run` sets: a resume waiting out a backoff or a limit sets one. */
async function longTimers(t, run) {
  const delays = [];
  const realSetTimeout = globalThis.setTimeout;
  const timers = t.mock.method(globalThis, "setTimeout", (callback, ms, ...args) => {
    if (ms >= 1000) delays.push(ms);
    return realSetTimeout(callback, ms, ...args);
  });
  try {
    await run();
  } finally {
    timers.mock.restore();
  }
  return delays;
}

const limitWords = () => {
  const reset = new Date(Math.ceil((Date.now() + 2 * 3_600_000) / 60_000) * 60_000);
  const hours = reset.getUTCHours();
  return `You've hit your session limit · resets ${hours % 12 || 12}:${String(reset.getUTCMinutes()).padStart(2, "0")}${hours < 12 ? "am" : "pm"} (UTC)`;
};

for (const [cause, run, outcome, error] of [
  ["connection", { error: "Codex stopped.", observationError: "The connection to Codex was lost." }, "not-resumed",
    /^The connection to the AI was lost: The connection to Codex was lost\. Send a message to go on\.$/u],
  ["overloaded", { error: "Overloaded (529)" }, "not-resumed", /^The AI service was overloaded: Overloaded \(529\)\. Send a message to go on\.$/u],
  ["usage-limit", { error: limitWords() }, "usage-limit",
    /^The AI account reached its usage limit: You've hit your session limit\. Vibe64 resumes it once the limit resets or the AI account changes, or send a message to go on now\.$/u],
  ["sign-in", { error: "Not logged in · Please run /login" }, "sign-in",
    /^The AI account needs signing in again: Not logged in · Please run \/login\. Sign in to it again in AI Accounts, then send a message\.$/u],
  ["engine", { error: "Claude stopped unexpectedly (exit 1). The conversation so far is saved; send a message to continue." }, "not-resumed",
    /^The AI engine stopped: Claude stopped unexpectedly \(exit 1\)\. Send a message to go on\.$/u],
  ["failed", { error: "Model refused the request." }, "not-resumed", /^The AI stopped with an error: Model refused the request\. Send a message to go on\.$/u]
]) {
  test(`a turn the ${cause} interrupted ends its request with its reason and no timer: nothing runs until the person's next message`, async t => {
    const h = await runningTurn(t);
    const { engineId, modelProviderId } = h.f.assignments.senior;
    if (cause === "sign-in") h.f.connections.set(`${engineId}:${modelProviderId}`, { available: false, connectionIdentity: "" });
    const timers = await longTimers(t, () => h.f.service.afterTurn("session-1",
      { payload: { agentRun: { active: false, state: "failed", providerTurnId: "turn-1", ...run } } }, h.f.context));
    assert.deepEqual(timers, [], "nothing waits to resume it");
    assert.equal(h.f.sends.length, 1, "nothing is sent");
    const stopped = h.f.state();
    assert.deepEqual([stopped.status, stopped.delivery, stopped.resumeAt], ["complete", "accepted", undefined]);
    assert.match(stopped.error, error);
    assert.equal(stopped.followup, undefined, "nothing is prepared to resume");
    assert.deepEqual(h.entries().map(entry => [entry.cause, entry.outcome]), [[cause, outcome]]);
    // Reconciling, as the page and the next server do, starts nothing either.
    await h.f.service.reconcile("session-1", h.f.context);
    assert.equal(h.f.sends.length, 1);
    // The person's next message starts a new request, sent as they wrote it.
    h.f.connections.clear();
    await h.f.service.send("session-1", { ...request, messageId: "request-2" }, h.f.context);
    assert.equal(h.f.sends.length, 2);
    assert.doesNotMatch(h.f.sends[1].input.message, NOTE);
    assert.deepEqual([h.f.state().messageId, h.f.state().status, h.f.state().error], ["request-2", "working", undefined]);
  });
}

// A plan is never left working with no turn running and nothing on its way (the owner, 24 Dec 2026, item 17, superseding
// 22 Dec's open request with Continue, which a turn that had reported its outcome left with no Continue at all): a plan's
// turn an interruption ended, not resumed, leaves the plan waiting for the person, still on, as their Stop does, and its
// request ends with that wait; the red entry says why. Nothing runs by itself; the person's next message carries it on.
test("a plan's turn an interruption ends leaves the plan waiting for the person and its request ended, its red entry saying why: nothing runs by itself", async t => {
  const f = await fixture(t, { mode: "auto" }, { readyPlan: false });
  await publishPlanFixture(f.context, planDocument());
  await resumeReview(f);
  assert.equal(await runState(f), "working", JSON.stringify(f.state()));
  const sent = f.sends.length;
  const timers = await longTimers(t, () => f.service.afterTurn("session-1", { payload: { agentRun: { active: false, state: "failed",
    providerTurnId: f.state().turnId, error: "Codex stopped.", observationError: "The connection to Codex was lost." } } }, f.context));
  assert.deepEqual(timers, []);
  assert.equal(f.sends.length, sent, "nothing is sent");
  const { on, phase, waiting } = await readPlanState(f.context);
  assert.deepEqual([on, phase, waiting?.kind, waiting?.why], [true, "building", "interrupted", "the connection to the AI was lost"]);
  assert.deepEqual([f.state().status, f.state().error, requestView(f.state())], ["complete", undefined, "ended"]);
  assert.deepEqual(outcomes(f), ["not-resumed"], "its red entry says what ended the turn");
  await f.service.reconcile("session-1", f.context);
  assert.equal(f.sends.length, sent);
  await f.service.send("session-1", { messageId: "next-1", message: "Go on.", submissionKind: "send" }, f.context);
  assert.equal(f.sends.length, sent + 1, "the person's message carries the plan on");
  assert.equal(await runState(f), "working");
});

test("a turn the previous server was running when it crashed ends its request with its reason: the next server sends nothing until the person's next message", async t => {
  const h = await runningTurn(t);
  const { routing } = await h.next();
  await routing.reconcile("session-1", h.f.context);
  assert.equal(h.f.sends.length, 1, "nothing is sent");
  const stopped = h.f.state();
  assert.equal(stopped.status, "complete");
  assert.equal(stopped.error, "Vibe64 restarted (the server stopped unexpectedly). Send a message to go on.");
  assert.deepEqual(h.entries().map(entry => [entry.cause, entry.outcome]), [["crash", "not-resumed"]]);
  assert.match(h.notices()[0].text, /^Vibe64 restarted at \d\d:\d\d UTC \(the server stopped unexpectedly\)\.\nNot resumed\.$/u);
  await routing.reconcile("session-1", h.f.context);
  assert.equal(h.f.sends.length, 1);
  assert.equal(h.notices().length, 1, "its entry is written once");
  await routing.send("session-1", { ...request, messageId: "request-2" }, h.f.context);
  assert.equal(h.f.sends.length, 2);
  assert.doesNotMatch(h.f.sends[1].input.message, NOTE);
  assert.deepEqual([h.f.state().messageId, h.f.state().status], ["request-2", "working"]);
});

test("a restart resumes a working turn once; a resume that can't be sent ends its request with the reason", async t => {
  const h = await runningTurn(t);
  await h.first.recordPlannedStop("server-shutdown");
  const { routing } = await h.next();
  await routing.reconcile("session-1", h.f.context);
  await routing.reconcile("session-1", h.f.context);
  assert.equal(h.f.sends.length, 2, "resumed with exactly one message");
  assert.match(h.f.sends[1].input.message, NOTE);

  const refused = await runningTurn(t);
  await refused.first.recordPlannedStop("server-shutdown");
  // The AI account its person used can't be used after the restart: the resume is refused before anything is sent.
  const { engineId, modelProviderId } = refused.f.assignments.senior;
  refused.f.connections.set(`${engineId}:${modelProviderId}`, { available: false, connectionIdentity: "" });
  const next = await refused.next();
  const timers = await longTimers(t, () => next.routing.reconcile("session-1", refused.f.context));
  assert.deepEqual(timers, []);
  assert.equal(refused.f.sends.length, 1, "nothing is sent");
  const stopped = refused.f.state();
  assert.equal(stopped.status, "complete");
  assert.match(stopped.error, /^Vibe64 could not resume this turn after the restart: .+\. Send a message to go on\.$/u);
  assert.equal(refused.entries().at(-1).outcome, "failed");
  // An AI account set now starts nothing: only the person's next message does.
  refused.f.connections.clear();
  await next.routing.reconcile("session-1", refused.f.context);
  assert.equal(refused.f.sends.length, 1);
  await next.routing.send("session-1", { ...request, messageId: "request-2" }, refused.f.context);
  assert.equal(refused.f.sends.length, 2);
  assert.deepEqual([refused.f.state().messageId, refused.f.state().status], ["request-2", "working"]);
});

// A resumed or retried Review and Deslop goes on from where it stopped: it hears "continue", never the whole brief again,
// and keeps the record of when it was sent.
test("a restart resumes the plan's Review and Deslop with “continue” and keeps its record of being sent", async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), "v64-turn-resume-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const first = createServerRun({ systemRoot: root });
  await first.started;
  const f = await fixture(t, { mode: "auto" }, { readyPlan: false, serverRun: first, source: true });
  await publishPlanFixture(f.context, planDocument());
  await resumeReview(f);
  const marker = f.metadata.plan_review_commit;
  assert.match(marker, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/u, "the review is recorded as sent");
  assert.equal(f.state().stage, "review");
  // The review edits a file before the restart.
  await writeFile(path.join(f.source.source, "form.js"), "export const form = { reviewed: true };\n");
  await first.recordPlannedStop("server-shutdown");
  const run = createServerRun({ systemRoot: root });
  await run.started;
  await f.restart({ serverRun: run }).reconcile("session-1", f.context);
  assert.equal(f.sends.length, 2, "resumed with exactly one message");
  const resumed = f.sends[1].input.message;
  assert.match(resumed, /\n\n\[[^\n]*\]\n\nContinue the plan's Review and Deslop from where it stopped\.$/u);
  assert.doesNotMatch(resumed, /Original request:/u);
  assert.equal(f.metadata.plan_review_commit, marker);
});

// A Review and Deslop sent before 24 Dec 2026 recorded a snapshot commit under the same key, not a time: a restart after
// the release still finds that review sent and resumes it with "continue", and leaves its record as it was.
test("a restart resumes a Review and Deslop recorded as a snapshot commit before 24 Dec with “continue”", async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), "v64-turn-resume-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const first = createServerRun({ systemRoot: root });
  await first.started;
  const f = await fixture(t, { mode: "auto" }, { readyPlan: false, serverRun: first, source: true });
  await publishPlanFixture(f.context, planDocument());
  await resumeReview(f);
  const snapshot = "3f".repeat(20);
  f.metadata.plan_review_commit = snapshot;
  await first.recordPlannedStop("server-shutdown");
  const run = createServerRun({ systemRoot: root });
  await run.started;
  await f.restart({ serverRun: run }).reconcile("session-1", f.context);
  assert.equal(f.sends.length, 2, "resumed with exactly one message");
  const resumed = f.sends[1].input.message;
  assert.match(resumed, /\n\n\[[^\n]*\]\n\nContinue the plan's Review and Deslop from where it stopped\.$/u);
  assert.doesNotMatch(resumed, /Original request:/u, "never the whole brief again");
  assert.equal(f.metadata.plan_review_commit, snapshot, "the old record is kept as it was");
});

/** A native turn's end, as its engine reports it. */
const end = (turnId, state = "completed", extra = {}) => ({ payload: { agentRun: { active: false, state, providerTurnId: turnId, ...extra } } });
const turnRunning = (id) => async () => ({ turn: { active: true, id } });
const outcomes = (f) => [...f.notices.values()].map(turn => turn.system.data?.vibe64TurnInterruption?.outcome).filter(Boolean);

/**
 * A plan the person's Retry set building in Auto, its turn (turn-1, the plan's Review and Deslop: every item is proven)
 * running under the first server run, which then stops in order; `routing` is the next server's, which has not
 * recovered the turn yet.
 */
async function buildingPlanRestarted(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), "v64-turn-resume-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const first = createServerRun({ systemRoot: root });
  await first.started;
  const f = await fixture(t, { mode: "auto" }, { readyPlan: false, serverRun: first });
  await publishPlanFixture(f.context, planDocument());
  await resumeReview(f);
  assert.deepEqual([await runState(f), f.state().turnId, f.state().serverRunId], ["working", "turn-1", first.id]);
  await first.recordPlannedStop("server-shutdown");
  const run = createServerRun({ systemRoot: root });
  await run.started;
  return { f, run, routing: f.restart({ serverRun: run }) };
}

// 10 Dec 2026: an orderly restart ended a plan's turn, and the person's message came 18 s later, as a steer, before
// recovery had resumed the turn. The resume met the turn that message was starting (JSKIT's conversation_busy: "Wait for
// the pending instruction to be admitted before steering again.") and the plan stopped: "the turn could not be resumed
// after the restart". A conversation busy with the person's message stops nothing: the request waits as a refused step
// does, the message's turn becomes the request's turn (joinSteering), and the plan goes on with it.
async function steeredAfterRestart(t) {
  const { f, run, routing } = await buildingPlanRestarted(t);
  f.rejectAdmission({ ok: false, delivered: false, code: "conversation_busy",
    error: "Wait for the pending instruction to be admitted before steering again." });
  await routing.reconcile("session-1", f.context);
  assert.equal(f.sends.length, 1, "nothing is sent");
  assert.equal(await runState(f), "working", "the plan does not stop");
  assert.deepEqual([f.state().status, f.state().delivery], ["complete", "pending"], f.state().error);
  // The message's own admission, steered: the request it would join had ended, so the turn running is no open
  // request's (22 Dec 2026, case 7). It ends that turn and goes as the chat's new request, which carries the plan on.
  f.rejectAdmission(null);
  f.agent.sessionState = async () => (f.interrupts.length ? { turn: { active: false } } : { turn: { active: true, id: "turn-1" } });
  await routing.send("session-1", { messageId: "steer-1", message: "How far did it get?", submissionKind: "steer" }, f.context);
  const state = f.state();
  assert.equal(f.interrupts.length, 1);
  assert.deepEqual([state.messageId, state.status, state.delivery, state.turnId, state.error],
    ["steer-1", "working", "accepted", "turn-2", undefined], "the message's turn is the plan's turn now");
  f.agent.sessionState = turnRunning("turn-2");
  return { f, run, routing };
}

test("a resume refused because the person's message is starting a turn stops nothing: that turn carries the plan on", async t => {
  const { f, run, routing } = await steeredAfterRestart(t);
  // It names this server's run, which sent it: its end is read against this run, not the restart.
  assert.equal(f.state().serverRunId, run.id);
  // A second recovery of the chat (the pass's one more try, a page opening it) leaves it as it is.
  await routing.reconcile("session-1", f.context);
  assert.equal(f.sends.length, 2);
  assert.deepEqual([f.state().status, f.state().delivery, f.state().turnId], ["working", "accepted", "turn-2"]);
  // The message's turn reports and ends: the plan's next turn starts by itself.
  await reportOutcome(f, "continue", { involved: true });
  f.agent.sessionState = async () => ({ turn: { active: false } });
  await routing.afterTurn("session-1", end("turn-2"), f.context);
  assert.equal(f.sends.length, 3);
  assert.equal(f.sends[2].input.displayMessage, "Senior reviews and deslops the plan's changes.");
  assert.deepEqual([f.state().status, f.state().turnId], ["working", "turn-3"]);
  assert.equal(await runState(f), "working");
});

test("the person's message's turn that carries the plan on after a restart is this server's: its own failure is never resumed as the restart", async t => {
  const { f, routing } = await steeredAfterRestart(t);
  f.agent.sessionState = async () => ({ turn: { active: false } });
  await routing.afterTurn("session-1", end("turn-2", "failed", { error: "Codex stopped.", observationError: "The connection to Codex was lost." }), f.context);
  assert.equal(f.sends.length, 2, "nothing is resumed");
  // The engine's failure, not resumed, leaves the plan waiting for the person (the owner, 24 Dec 2026, item 17), its
  // request ended with that wait, and its red entry says what ended it.
  const { waiting } = await readPlanState(f.context);
  assert.deepEqual([waiting?.why, requestView(f.state()), outcomes(f).at(-1)], ["the connection to the AI was lost", "ended", "not-resumed"]);
});

// The same incident's second half. A resume that can't be sent stops the plan, and its request ends keeping the delivery
// its send left ("sending"). A later recovery of the chat read that as left sending: it marked the person's message
// failed ("Preparation was interrupted"), then sent the resume again, which the message's running turn refused
// ("Wait for the current turn to finish"), marking it failed once more. One interruption is decided once.
test("a resume that can't be sent leaves the plan waiting once: a later recovery sends nothing and marks no message failed", async t => {
  const { f, routing } = await buildingPlanRestarted(t);
  f.rejectAdmission({ ok: false, delivered: false, error: "The AI engine did not start." });
  await routing.reconcile("session-1", f.context);
  assert.equal((await readPlanState(f.context))?.waiting?.why, "the turn could not be resumed after the restart");
  assert.deepEqual([f.state().status, f.state().delivery], ["complete", "sending"]);
  assert.deepEqual(outcomes(f), ["resumed", "failed"]);
  // The person's message started a turn of its own meanwhile.
  f.rejectAdmission(null);
  f.agent.sessionState = turnRunning("turn-2");
  await routing.reconcile("session-1", f.context);
  assert.equal(f.sends.length, 1, "nothing is sent again");
  assert.deepEqual([f.state().status, f.state().error], ["complete", undefined]);
  assert.notEqual(f.state().delivery, "failed", "the request's message is not marked failed");
  assert.deepEqual(outcomes(f), ["resumed", "failed"], "its entry is written once");
});

test("a plan's turn restart recovery gave up on leaves the plan waiting for the person, its request ended without failing", async t => {
  const { f, routing } = await buildingPlanRestarted(t);
  const { messageId, serverRunId } = f.state();
  assert.equal(await routing.stopUnrecovered("session-1", {}, { messageId, error: UNRECOVERED }), true);
  const { on, waiting } = await readPlanState(f.context);
  assert.deepEqual([on, waiting?.kind, waiting?.why, waiting?.message],
    [true, "interrupted", "the turn could not be resumed after the restart", NOT_RESUMED]);
  assert.deepEqual([f.state().status, f.state().error, f.state().recoveryStopped], ["complete", undefined, serverRunId]);
  assert.equal(f.sends.length, 1, "nothing is sent");
  assert.deepEqual(outcomes(f), ["not-resumed"]);
});

test("a restart while the plan's check runs runs the whole check again, and sends the AI nothing", async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), "v64-turn-resume-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const first = createServerRun({ systemRoot: root });
  await first.started;
  const runs = [];
  // The host's runner: the first whole run is still running when the editor restarts; the second passes.
  const checkRunner = {
    runWhole: () => {
      runs.push(Date.now());
      if (runs.length === 1) return new Promise(() => {});
      return Promise.resolve({ command: "npm run verify", counts: { passed: 1, failed: 0 }, exit: 0, runId: "whole-2" });
    },
    runNamedFiles: async ({ runArgv }) => ({ command: runArgv.join(" "), counts: { passed: 1, failed: 0 }, exit: 0, runId: "named" })
  };
  const f = await fixture(t, { mode: "auto" }, { readyPlan: false, serverRun: first, checkRunner });
  // The plan is built and reviewed: its final check starts as the Review and Deslop's turn ends.
  await implement(f);
  await tickItems(f);
  await completePlan(f);
  void finish(f, "complete");
  const deadline = Date.now() + 5_000;
  while (!runs.length) {
    assert.ok(Date.now() < deadline, "the plan's check starts");
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  const sent = f.sends.length;
  await first.recordPlannedStop("server-shutdown");
  const next = createServerRun({ systemRoot: root });
  await next.started;
  await f.restart({ serverRun: next }).reconcile("session-1", f.context);
  // Reconcile never waits for the check it started: the check's run and end come on their own.
  const ended = Date.now() + 5_000;
  while (runs.length < 2 || f.state().planVerification?.status === "running") {
    assert.ok(Date.now() < ended, "the check runs again and ends");
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  assert.equal(runs.length, 2, "the whole check runs again");
  assert.equal(f.sends.length > sent ? f.sends.at(-1).input.message.includes("[Vibe64 note: your previous turn was interrupted") : false, false,
    "the AI's turn is not resumed");
  assert.notEqual(f.state().planVerification?.status, "running", "the check's end is recorded");
});

test("the planned-restart notice is information only: the next automatic step starts in its window, led by the note", async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), "v64-restart-notice-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const noticeFile = path.join(root, "notice.json");
  const restartAt = Date.now() + 5 * 60_000;
  await writeFile(noticeFile, JSON.stringify({ schema: "vibe64.planned-restart.v1", id: "notice-1",
    restartAt: new Date(restartAt).toISOString(), expiresAt: new Date(restartAt + 60_000).toISOString(), reason: "Update", bootId: "boot-1" }));
  const reader = configurePlannedRestart({ noticeFile, bootId: () => "boot-1", pollMs: 0 });
  t.after(() => configurePlannedRestart({}));
  await reader.start();
  assert.equal(reader.current()?.id, "notice-1", "the notice is in force");
  const f = await fixture(t, { mode: "senior" });
  await f.service.send("session-1", request, f.context);
  await reportOutcome(f, "continue");
  await f.service.afterTurn("session-1", { payload: { agentRun: { active: false, state: "completed", providerTurnId: "turn-1" } } }, f.context);
  assert.equal(f.sends.length, 2, "the next step is sent, not owed");
  assert.match(f.sends[1].input.message, /^\[Vibe64: this workspace restarts at/u);
  assert.deepEqual([f.state().status, f.state().delivery, f.state().followup?.owed, f.state().error], ["working", "accepted", undefined, undefined]);
});
