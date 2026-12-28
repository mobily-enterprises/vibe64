import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fixture, reportOutcome } from "../fixtures/assistantRouting.js";
import { finish } from "../fixtures/assistantPlanFlow.js";
import { writeFile } from "node:fs/promises";
import { readPlanState, readWorkPlan } from "../../packages/vibe64-terminals/src/server/assistantWorkPlan.js";
import { NO_SERVER_RUN, createServerRun } from "../../packages/vibe64-terminals/src/server/turnInterruptions.js";
import { createFakeGenesisPassRun } from "./fakeGenesisPassRun.js";

// Passes out of plans (the owner, 26 Dec 2026): a pass request runs with no plan, and Vibe64 drives its run's five steps
// (Genesis 1.12.1) from Genesis's facts at every turn end (passRunSteps.js): once read holds on a clean tree, it sends
// the run's own Review and Deslop of startCommit..HEAD, writes `reviewed` through HEAD when that turn ends, finishes the
// run (Genesis's record commit) and saves the work, with no final check (the owner, 28 Dec 2026). 25 Dec 2026: a small
// "Since it last ran" Data pass made no plan, so it got no review, no save and no record.

const PASS_REQUEST = { messageId: "pass-1", message: "Security pass the whole app.", genesisTask: "security-pass", submissionKind: "send" };
const FILES = ["src/a.js", "src/b.js"];

/**
 * A Senior chat with a session source, whose routing drives passes through a stand-in for Genesis's pass runs. The
 * routing takes the stand-in's calls as it starts, so a test that has Genesis refuse a step sets `genesis.refuseStep`.
 */
async function passFixture(t, { genesisSetup, ...options } = {}, preferences = { mode: "senior" }) {
  const genesis = createFakeGenesisPassRun({ files: FILES, titles: { "security-pass": "Security pass" } });
  const step = genesis.step;
  genesis.step = (context, input) => (genesis.refuseStep ? genesis.refuseStep(context, input) : step(context, input));
  // The routing takes the stand-in's calls as it starts: a test changes them here, before it does.
  await genesisSetup?.(genesis);
  const f = await fixture(t, preferences, { readyPlan: false, source: true, passRun: genesis, ...options });
  genesis.head = await f.source.head();
  return { f, genesis };
}

/** The pass request, sent: Vibe64 starts its run before its prompt goes (admission), so the request names its run. */
async function sendPass(f) {
  await f.service.send("session-1", PASS_REQUEST, f.context);
  const run = f.state().passRun;
  assert.equal(run?.pass, "security-pass", "the request names the run Vibe64 started for it");
  return run;
}

/** The AI's own pass work: every ledger file read and ticked, and one finding fixed in a commit and recorded. */
async function readAndFix(f, genesis) {
  await genesis.tick(f.context, { files: FILES, by: "host:vibe64" });
  const commit = await f.source.commit("Check the owner on delete");
  genesis.head = commit;
  await genesis.finding(f.context, { summary: "Check the owner on delete", commit });
}

const stepsWritten = (genesis) => genesis.calls.filter(([name]) => name === "step").map(([, input]) => input.step);

test("a pass run read gets Vibe64's own Review and Deslop of the run's changes at its turn's end, with no plan", async (t) => {
  const pages = [];
  const { f, genesis } = await passFixture(t, { passRunChanged: async (change) => { pages.push(change); return null; } });
  const run = await sendPass(f);
  await readAndFix(f, genesis);
  const sent = f.sends.length;
  await finish(f, "complete");
  assert.deepEqual(stepsWritten(genesis), [], "Genesis wrote read itself; Vibe64 writes nothing before the review");
  assert.match(f.sends[0].input.message, /This request runs a Genesis pass, with no plan: its run's steps are Genesis's/u,
    "the pass's turn hears how its run finishes");
  assert.match(f.sends[0].input.message, /never run vibe64-helper session save during the pass/u);
  // The owner, 28 Dec 2026: the turn moves nothing by its report, runs its focused tests, and a pass has no final check.
  assert.match(f.sends[0].input.message, /run the focused tests of what you changed together, commit everything and end your turn: at every turn's end Vibe64 reads the run's state and moves it on once those hold, whatever you report/u);
  assert.match(f.sends[0].input.message, /a pass has no final check, and the whole Verification runs only when the person asks/u);
  assert.doesNotMatch(f.sends[0].input.message, /final check on a test machine|refuses it before/u);
  assert.ok(pages.some((change) => change.request?.passRun?.runId === run.runId && change.sourceRoot === f.source.source),
    "the session's pass-run pages follow the step");
  assert.equal(f.sends.length, sent + 1, "the review went as Vibe64's own turn");
  const review = f.sends.at(-1).input.message;
  assert.match(review, /Security pass's Review and Deslop: the run read every file on its ledger/u);
  assert.ok(review.includes(run.startCommit), "Genesis's requests review the run's own changes, from the commit it started at");
  // The workflow's own outcome rules lead every turn (assistantRoutingDelivery.js); the review's brief is the pass's.
  assert.doesNotMatch(review.slice(review.indexOf("Security pass's Review and Deslop")), /plan helper|- \[x\]|Plan and Progress/u,
    "nothing in the review's brief is a plan's");
  const state = f.state();
  assert.equal(state.stage, "review");
  assert.equal(state.planReview, true);
  assert.equal(state.planInvolved, false);
  assert.equal(await readWorkPlan(f.context), null);
});

test("a small pass runs start, read, fix, review, finish and save with its record, with no final check and no plan", async (t) => {
  const saves = [];
  const wholeRuns = [];
  const checkRunner = { runWhole: async (request) => { wholeRuns.push(request); return { exit: 0, runId: "whole", command: "verify" }; } };
  const { f, genesis } = await passFixture(t, { checkRunner, onPlanCompleted: async () => { saves.push("saved"); return "Saved."; } },
    { mode: "senior", autoSave: true });
  await sendPass(f);
  await readAndFix(f, genesis);
  await finish(f, "complete");
  await finish(f, "complete");
  await until(() => genesis.sessions.get("session-1").done.length === 1, "the run finished");
  assert.deepEqual(stepsWritten(genesis), ["reviewed"], "no verified: the pass is finished on its focused tests");
  assert.equal(wholeRuns.length, 0, "the whole Verification runs only when the person asks");
  const reviewed = genesis.calls.find(([name, input]) => name === "step" && input.step === "reviewed")[1];
  assert.equal(reviewed.through, await f.source.head(), "the review is recorded through HEAD");
  assert.ok(genesis.calls.some(([name, input]) => name === "finish" && input.next === false), "Vibe64 finished it, starting no next pass itself");
  await until(() => saves.length === 1, "the work was saved");
  assert.equal(f.state().status, "complete");
  assert.equal(await readWorkPlan(f.context), null);
});

// The owner, 26 Dec 2026: a person's message during a running pass joins the pass's current step as a message mid-plan
// joins the work: the same request, role and model, no new run, no plan; the driver goes on from the same step.
test("a person's message during a pass's turn joins that turn: same request and model, same run, and the driver goes on", async (t) => {
  // A message sent while a turn runs is a steer of it, as the chat sends it (a send there is refused for every request).
  for (const submissionKind of ["steer"]) {
    const { f, genesis } = await passFixture(t);
    const run = await sendPass(f);
    const before = { messageId: f.state().messageId, turnId: f.state().turnId, mode: f.state().resolvedMode };
    const starts = genesis.calls.filter(([name]) => ["start", "queueAdd", "queueNext"].includes(name)).length;
    f.agent.sessionState = async () => ({ turn: { active: true, id: before.turnId } });
    await f.service.send("session-1", { messageId: `person-${submissionKind}`, message: "Also look at the export route.", submissionKind },
      f.context);
    f.agent.sessionState = async () => ({ turn: { active: false } });
    assert.deepEqual([f.state().messageId, f.state().turnId, f.state().passRun], [before.messageId, before.turnId, run],
      `${submissionKind}: the message joined the pass's own request and turn, its run unchanged`);
    assert.equal(f.sends.length, 2, `${submissionKind}: it went into the running turn`);
    assert.equal(f.sends.at(-1).selection, undefined, `${submissionKind}: steered into that turn, on its own model`);
    assert.deepEqual([f.state().resolvedMode, f.state().steering.map(({ messageId }) => messageId)],
      [before.mode, [`person-${submissionKind}`]], `${submissionKind}: the same role, the message steering it`);
    assert.match(f.sends.at(-1).input.message, /Also look at the export route\./u, `${submissionKind}: the turn hears it`);
    assert.equal(genesis.calls.filter(([name]) => ["start", "queueAdd", "queueNext"].includes(name)).length, starts,
      `${submissionKind}: no new run`);
    assert.equal(await readWorkPlan(f.context), null, `${submissionKind}: no plan`);
    // The AI does what it asked on the pass (a file added and read), and the driver goes on from the same step.
    await genesis.add(f.context, { files: ["src/export.js"], by: "host:vibe64" });
    await genesis.tick(f.context, { files: [...FILES, "src/export.js"], by: "host:vibe64" });
    await finish(f, "complete");
    assert.equal(f.state().stage, "review", `${submissionKind}: the run went on to its Review and Deslop`);
  }
});

test("a whole-suite run in the shell during a pass's turn is refused as a plan's is", async (t) => {
  const { f, genesis } = await passFixture(t, { turnShellRuns: { start: async () => ({}), wholeSuiteRuns: async () => ["npm test"] } });
  await sendPass(f);
  await genesis.tick(f.context, { files: FILES });
  await assert.rejects(reportOutcome(f, "complete"), (error) => {
    assert.equal(error.code, "vibe64_assistant_workflow_whole_suite_run");
    assert.match(error.message, /while the pass runs\. A pass's turns never run the whole Verification/u);
    return true;
  });
});

test("a pass's turn an orderly restart cut off resumes with its run's step from Genesis's status", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "v64-pass-resume-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const first = createServerRun({ systemRoot: root, version: "0.1.86" });
  await first.started;
  const { f, genesis } = await passFixture(t, { serverRun: first });
  await sendPass(f);
  await genesis.tick(f.context, { files: FILES });
  await first.recordPlannedStop("server-shutdown");
  const next = createServerRun({ systemRoot: root, version: "0.1.86" });
  await next.started;
  await f.restart({ serverRun: next }).reconcile("session-1", f.context);
  assert.equal(f.sends.length, 2, "the turn is resumed once");
  assert.ok(f.sends[1].input.message.includes("[Vibe64: Continue Security pass: step 3 of 4 (vibe64-helper pass status).]"),
    f.sends[1].input.message);
});

/** Waits for what the routing does after its lock, failing with `what` after `ms`. */
async function until(condition, what, { ms = 5000 } = {}) {
  const deadline = Date.now() + ms;
  while (!(await condition())) {
    if (Date.now() > deadline) assert.fail(`timed out waiting for: ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

// F95 and F74 (live, 27 Dec 2026): a pass's turn ended with its ledger read, its final reply saying Vibe64 runs Review
// and Deslop next, but no report of the run finished reached Vibe64 (the turn started from the person's answer to the
// pass's numbered question; two UX passes never reported at all), and nothing drove the run. At a pass's turn's end
// Vibe64 reads Genesis's status itself and moves the run on.
const FINISHED_WORDS = "The fix step is finished: every finding is recorded, and Vibe64 runs Review and Deslop next.";

/** The turn ends with `text` as its final reply and nothing reported for it. */
async function endUnreported(f, text = FINISHED_WORDS) {
  const state = f.state();
  f.context.runtime.store.readConversationTail = async () => [{ user: { messageId: state.messageId, text: "Carry on." },
    assistant: { text }, messages: [{ role: "user", messageId: state.messageId, text: "Carry on." }, { role: "assistant", text }] }];
  await f.service.afterTurn("session-1", { payload: { agentRun: { active: false, state: "completed", providerTurnId: state.turnId } } },
    f.context);
}

/**
 * The pass's turn ends asking the person a numbered question while files are unread: the question holds nothing, and
 * the run goes on in one more turn of the request, told what holds it.
 */
async function askAndGoOn(f) {
  const before = f.sends.length;
  await endUnreported(f, "I need one thing from you.\n\n[1] Shall I leave the generated files out?");
  assert.deepEqual([f.state().status, f.state().awaitingAnswer], ["working", undefined], "the question holds nothing");
  assert.equal(f.sends.length, before + 1, "the run goes on, told what holds it");
}

test("a pass turn that ends on a numbered question with files unread goes on, and its next turn's end goes on to Review", async (t) => {
  const { f, genesis } = await passFixture(t);
  const run = await sendPass(f);
  await askAndGoOn(f);
  assert.equal(f.state().passRun?.runId, run.runId, "the same run");
  await readAndFix(f, genesis);
  const sent = f.sends.length;
  await endUnreported(f);
  assert.deepEqual([f.state().stage, f.state().planReview, f.state().status], ["review", true, "working"]);
  assert.equal(f.sends.length, sent + 1, "the run's Review and Deslop went as Vibe64's own turn");
  assert.match(f.sends.at(-1).input.message, /Security pass's Review and Deslop/u);
});

test("a pass turn that ends unreported with its ledger read moves on, whatever its findings record", async (t) => {
  const { f, genesis } = await passFixture(t);
  await sendPass(f);
  await genesis.tick(f.context, { files: FILES, by: "host:vibe64" });
  genesis.head = await f.source.commit("Check the owner on delete");
  await genesis.finding(f.context, { summary: "Check the owner on delete", commit: genesis.head });
  await genesis.finding(f.context, { summary: "Rename a helper", reason: "Not a defect." });
  await endUnreported(f);
  assert.equal(f.state().stage, "review", "the Review and Deslop started");
});

// Review of the simplified set, 28 Dec 2026: a pass turn whose run's facts don't hold ended its request silently. Its end
// now tells the AI exactly what holds the run (the files unread or waiting, the paths uncommitted) in one more turn, and
// the same facts at that turn's end leave the pass waiting for the person, in those words, never in a loop of turns.
test("a pass turn that ends with a file unread, a file waiting for the person or uncommitted changes is told why, once", async (t) => {
  for (const [unsettled, why] of [["unread", /1 file unread on its ledger: src\/b\.js/u],
    ["waiting", /1 file you left out waits? for the person: src\/b\.js/u], ["uncommitted", /uncommitted changes to a tracked file: form\.js/u]]) {
    const { f, genesis } = await passFixture(t);
    await sendPass(f);
    await genesis.tick(f.context, { files: unsettled === "uncommitted" ? FILES : ["src/a.js"], by: "host:vibe64" });
    if (unsettled === "waiting") await genesis.leaveOut(f.context, { files: ["src/b.js"], reason: "generated", by: "agent" });
    if (unsettled === "uncommitted") await writeFile(`${f.source.source}/form.js`, "export const form = { uncommitted: true };\n");
    const sent = f.sends.length;
    await endUnreported(f);
    assert.deepEqual(stepsWritten(genesis), [], `${unsettled}: nothing written`);
    assert.equal(f.sends.length, sent + 1, `${unsettled}: one more turn, told why`);
    assert.match(f.sends.at(-1).input.message, why, unsettled);
    assert.deepEqual([f.state().status, f.state().stage], ["working", "implementation"], `${unsettled}: the request goes on`);
    await endUnreported(f);
    assert.equal(f.sends.length, sent + 1, `${unsettled}: the same facts send no second turn`);
    assert.deepEqual([f.state().status, f.state().awaitingAnswer], ["complete", true], `${unsettled}: the pass waits for the person`);
    assert.ok([...f.notices.values()].some((turn) => why.test(turn.system.text)), `${unsettled}: in those words`);
  }
});

// Review of the simplified set, 28 Dec 2026: a turn that reports continue still has work to do, so its run's facts move
// nothing at its end; any other end moves the step on the facts.
test("a pass turn that reports continue holds the step, though its run's facts hold", async (t) => {
  const { f, genesis } = await passFixture(t);
  await sendPass(f);
  await genesis.tick(f.context, { files: FILES, by: "host:vibe64" });
  const sent = f.sends.length;
  await finish(f, "continue");
  assert.equal(f.state().stage, "implementation", "no review yet");
  assert.equal(f.sends.length, sent + 1, "the implementation goes on");
  assert.equal(f.sends.at(-1).input.displayMessage, "Continue implementation.");
  await finish(f, "complete");
  assert.equal(f.state().stage, "review", "its next end, reported complete, moves the step");
});

// Review of the simplified set, 28 Dec 2026: a pass request an earlier release left in its final check (planVerification
// running) went down the plan's check path at the restart. It never does: its check is no longer the pass's, and the
// pass goes on from Genesis's facts, here reviewed at HEAD, so it finishes; no plan record is written.
test("a pass request an earlier release left in its final check goes on from its facts at the restart, never a plan check", async (t) => {
  const { f, genesis } = await passFixture(t, { serverRun: { ...NO_SERVER_RUN, id: "run-1" } });
  await sendPass(f);
  await readAndFix(f, genesis);
  await endUnreported(f);
  await genesis.step(f.context, { step: "reviewed", through: genesis.head });
  f.metadata.assistant_routing_request = JSON.stringify({ ...f.state(), planReview: false, serverRunId: "run-1",
    planVerification: { status: "running", startedAt: "2026-12-27T09:00:00.000Z" } });
  const next = f.restart({ serverRun: { ...NO_SERVER_RUN, id: "run-2", endOf: async () => ({ cause: "update", at: "2026-12-28T09:00:00.000Z" }) } });
  await next.reconcile("session-1", f.context);
  await until(() => genesis.sessions.get("session-1").done.length === 1, "the run finished");
  assert.equal(await readPlanState(f.context), null, "no plan record is written");
  assert.equal(f.state().planVerification, undefined);
  assert.equal(f.state().status, "complete");
});

test("a pass turn's end moves its run on once, and its Review and Deslop's own end records the review, reported or not", async (t) => {
  const { f, genesis } = await passFixture(t);
  await sendPass(f);
  await readAndFix(f, genesis);
  await endUnreported(f);
  const sent = f.sends.length;
  // The same turn's end, heard twice (a reconnect).
  await f.service.afterTurn("session-1", { payload: { agentRun: { active: false, state: "completed", providerTurnId: "turn-1" } } },
    f.context);
  assert.equal(f.sends.length, sent, "no second Review and Deslop");
  assert.deepEqual(stepsWritten(genesis), []);
  // The review's turn ends without a report, asking the person something: its end records it all the same.
  await endUnreported(f, "Reviewed.\n\n[1] Shall I also rename the helper?");
  assert.equal(stepsWritten(genesis)[0], "reviewed", "the review is recorded through HEAD at its turn's end");
});

// F95 (live, 27 Dec 2026): a turn after the question's first reported complete with the question's turn's identity, read
// there and still in its conversation, and was refused with nothing naming the identity that counts; its report with the
// current identity went through. The refusal names it, and the accepted report goes on at the turn's end.
test("a pass turn after its question's turn that reports with that turn's identity hears its own, then goes on", async (t) => {
  const { f, genesis } = await passFixture(t);
  await sendPass(f);
  const asked = { messageId: f.state().messageId, turnId: f.state().turnId };
  await askAndGoOn(f);
  await readAndFix(f, genesis);
  const current = f.state();
  assert.notEqual(current.turnId, asked.turnId, "the next turn's own");
  await assert.rejects(reportOutcome(f, "complete", { messageId: asked.messageId, turnId: asked.turnId }), (error) => {
    assert.equal(error.code, "vibe64_assistant_workflow_outcome_mismatch");
    assert.ok(error.message.includes(`This turn's workflow identity is ${JSON.stringify({ messageId: current.messageId,
      turnId: current.turnId, stage: "implementation" })}`), error.message);
    return true;
  });
  assert.deepEqual(stepsWritten(genesis), [], "the refused report wrote nothing");
  const sent = f.sends.length;
  await finish(f, "complete");
  assert.equal(f.sends.length, sent + 1, "the Review and Deslop started at the turn's end");
  assert.equal(f.state().stage, "review");
});

// The owner, 28 Dec 2026 (live, Mobilynet): a pass's facts held at 23:49 (nothing unread, nothing waiting, nothing to
// commit), but its turn ended on numbered questions, so the step moved only at 00:01, once they were answered. At every
// pass turn's end Vibe64 reads Genesis's status and the tree, and moves the step when its facts hold, whatever the turn
// reported or asked: a pass's numbered question never holds the run.
test("a pass turn that ends on numbered questions moves on at once when the run's facts hold", async (t) => {
  const { f, genesis } = await passFixture(t);
  await sendPass(f);
  await genesis.tick(f.context, { files: FILES, by: "host:vibe64" });
  const sent = f.sends.length;
  await endUnreported(f, "Every file is read.\n\n[1] Shall I also look at the export route?");
  assert.equal(f.state().stage, "review", "the run's Review and Deslop started");
  assert.equal(f.state().awaitingAnswer, undefined, "the question holds nothing");
  assert.equal(f.sends.length, sent + 1, "the review went as Vibe64's own turn");
  assert.match(f.sends.at(-1).input.message, /Security pass's Review and Deslop/u);
});

test("a pass turn that reports wait moves on at once when the run's facts hold", async (t) => {
  const { f, genesis } = await passFixture(t);
  await sendPass(f);
  await genesis.tick(f.context, { files: FILES, by: "host:vibe64" });
  const sent = f.sends.length;
  await finish(f, "wait", { waitsFor: "a test machine" });
  assert.equal(f.state().stage, "review", "the run's Review and Deslop started");
  assert.equal(f.sends.length, sent + 1, "the review went as Vibe64's own turn");
  assert.match(f.sends.at(-1).input.message, /Security pass's Review and Deslop/u);
});

// Genesis 1.12.1's `pass review` composes the run's review and deslop prompts over its own changes, the review's ending
// with a PASS REVIEW section (the run's whole diff, tests included, and its findings), the pass's honesty check: the
// run's review turn carries them as Genesis wrote them, never a request for Genesis to compose again.
test("a pass's review turn carries Genesis's pass review prompts, PASS REVIEW section and all", async (t) => {
  const { f, genesis } = await passFixture(t);
  await sendPass(f);
  await readAndFix(f, genesis);
  await endUnreported(f);
  assert.ok(genesis.calls.some(([name]) => name === "review"), "Vibe64 asked Genesis for the run's review");
  const sent = f.sends.at(-1).input;
  assert.match(sent.message, /PASS REVIEW/u, "the honesty check reaches the review turn");
  assert.match(sent.message, /Deslop prompt over the run's changes/u, "and the deslop prompt");
  assert.equal(sent.genesisTask, undefined, "the prompts are Genesis's own: nothing renders them again");
});

// The owner, 28 Dec 2026: "The user must be told as soon as the pass is over and be given the chance to make a plan for
// it." Genesis 1.12.2's finish answers the run's later.md lines (`later`, word for word); the pass's finish says them,
// one line each, with the decisions its report took, and asks one numbered question; answering "Make a plan for these"
// asks the AI for a plan naming each item, which the person reviews and starts like any plan.
const LATER = [
  "- Rotate the payments key — deferred because only the person holds it — src/pay.js:12 (security pass, 2026-12-28)",
  "- Confirm the new email sender domain — deferred because it needs the person's DNS — src/mail.js:40 (security pass, 2026-12-28)"
];

const DECIDED = "Reviewed and deslopped.\n\nDecisions taken:\n- Kept the old export format for now.\n\nLater:\n- none new\n";

/** A pass run to its finish, Genesis answering `later`, its report `report`: the fixture, and the finish's notice. */
async function finishedPass(t, { later = LATER, report = DECIDED } = {}) {
  const { f, genesis } = await passFixture(t, { genesisSetup: (fake) => {
    const finished = fake.finish;
    fake.finish = async (...args) => ({ ...await finished(...args), later });
  } }, { mode: "senior", autoSave: true });
  await sendPass(f);
  await readAndFix(f, genesis);
  await endUnreported(f);
  await endUnreported(f, report);
  await until(() => genesis.sessions.get("session-1").done.length === 1, "the run finished");
  const finished = [...f.notices.values()].find((turn) => turn.system.messageId.startsWith("assistant-pass-finished:"))?.system.text;
  assert.ok(finished, "the pass's finish is said");
  return { f, finished };
}

/** The person's answer to the finish's question, the finish the newest thing in the chat. */
async function answer(f, finished, message) {
  f.context.runtime.store.readConversationTail = async () => [{ turnId: "t-finish",
    system: { messageId: "assistant-pass-finished:pass-1", text: finished } }];
  return f.service.send("session-1", { messageId: `answer-${f.sends.length}`, message, submissionKind: "send" }, f.context);
}

test("a finished pass lists the later items it added and asks to plan them; the answer asks for a plan naming each", async (t) => {
  const { f, finished } = await finishedPass(t);
  assert.match(finished, /later items/u, "the finish names the later items");
  for (const line of LATER) assert.ok(finished.includes(line), `word for word: ${line}`);
  assert.match(finished, /Decisions taken:\n- Kept the old export format for now\./u, "and the decisions taken, but no Later list's");
  assert.doesNotMatch(finished, /none new/u);
  assert.match(finished, /\[1\] Make a plan for these later items\?\nPossible answers:\n- Make a plan for these\n- Not now/u);

  // The person answers with the chat's answer controls: the AI is asked for a plan naming each item.
  await answer(f, finished, "[1] Make a plan for these");
  const asked = f.sends.at(-1).input.message;
  for (const line of LATER) assert.ok(asked.includes(line), `the plan request names ${line}`);
  assert.match(asked, /vibe64-helper plan new/u, "as a plan for the person to review and start");
});

// The review of the later items (28 Dec 2026): every form of the answer. Colleague's answer_questions adds the
// person's context after the answer; "Not now" makes no AI turn; any other reply reaches the AI with what it answers.
test("the plan answer with Colleague's added context asks for the plan with that context", async (t) => {
  const { f, finished } = await finishedPass(t);
  await answer(f, finished, "[1] Make a plan for these\n\nGroup them by file, please.");
  const asked = f.sends.at(-1).input.message;
  for (const line of LATER) assert.ok(asked.includes(line), `the plan request names ${line}`);
  assert.match(asked, /vibe64-helper plan new/u);
  assert.match(asked, /Group them by file, please\./u, "the person's context goes with it");
});

test("Not now, in any form, makes no AI turn: Vibe64 records the person's answer and nothing more", async (t) => {
  for (const message of ["[1] Not now", "not now", "[1] Not now\n\nMaybe next week."]) {
    const { f, finished } = await finishedPass(t);
    const sent = f.sends.length;
    const before = f.state();
    const result = await answer(f, finished, message);
    assert.equal(result?.delivered, true, message);
    assert.equal(f.sends.length, sent, `no AI turn for ${JSON.stringify(message)}`);
    assert.equal(await f.context.runtime.store.conversationMessageIdExists("session-1", `answer-${sent}`), true, "the answer is recorded");
    assert.deepEqual(f.state(), before, "nothing else changes");
  }
});

test("any other reply to the finish's question reaches the AI with the question and the items it answers", async (t) => {
  const { f, finished } = await finishedPass(t);
  await answer(f, finished, "[1] Only the payments key, the email can wait.");
  const asked = f.sends.at(-1).input.message;
  assert.match(asked, /Make a plan for these later items\?/u, "the AI knows what was asked");
  for (const line of LATER) assert.ok(asked.includes(line), `and of which items: ${line}`);
  assert.match(asked, /Only the payments key, the email can wait\./u);
  assert.doesNotMatch(asked, /vibe64-helper plan new/u, "no plan is asked for");
});

test("a pass that took decisions but left nothing for later lists them and asks nothing", async (t) => {
  const { finished } = await finishedPass(t, { later: [] });
  assert.match(finished, /Decisions taken:\n- Kept the old export format for now\./u);
  assert.doesNotMatch(finished, /\[1\]|Left for later/u);
});
