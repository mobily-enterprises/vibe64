import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fixture, reportOutcome } from "../fixtures/assistantRouting.js";
import { finish } from "../fixtures/assistantPlanFlow.js";
import { writeFile } from "node:fs/promises";
import { readPlanState, readWorkPlan, writePlanState } from "../../packages/vibe64-terminals/src/server/assistantWorkPlan.js";
import { readPassCheck } from "../../packages/vibe64-terminals/src/server/passCheckState.js";
import { createServerRun } from "../../packages/vibe64-terminals/src/server/turnInterruptions.js";
import { createFakeGenesisPassRun } from "./fakeGenesisPassRun.js";

// Passes out of plans (the owner, 26 Dec 2026): a pass request runs with no plan, and Vibe64 drives its run's six steps
// from Genesis's status (passRunSteps.js): the AI's report of the run finished is refused while a file is unread or a
// finding open, naming the missing marker; then Vibe64 writes `fixed`, sends the run's own Review and Deslop of
// startCommit..HEAD, writes `reviewed` through HEAD when it completes, and runs the final check, whose pass writes
// `verified`, finishes the run (Genesis's record commit) and saves the work. 25 Dec 2026: a small "Since it last ran"
// Data pass made no plan, so it got no check, no review, no save and no record, and its ledger stayed open.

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

/** The AI's own pass work: every ledger file read and ticked, and one finding fixed in a commit and proven. */
async function readAndFix(f, genesis) {
  await genesis.tick(f.context, { files: FILES, by: "host:vibe64" });
  const { n } = await genesis.fixAdd(f.context, { summary: "Check the owner on delete", tests: ["tests/a.test.js"], files: ["src/a.js"] });
  const commit = await f.source.commit("Check the owner on delete");
  genesis.head = commit;
  await genesis.fixCheck(f.context, { n, commit, red: { exit: 1, ref: "red-1" }, green: { exit: 0, ref: "green-1" } });
}

const stepsWritten = (genesis) => genesis.calls.filter(([name]) => name === "step").map(([, input]) => input.step);

test("a pass request's report of its run finished is refused while a file is unread, naming the missing marker", async (t) => {
  const { f } = await passFixture(t);
  await sendPass(f);
  assert.match(f.sends[0].input.message, /This request runs a Genesis pass, with no plan: its run's steps are Genesis's/u,
    "the pass's turn hears how its run finishes");
  assert.match(f.sends[0].input.message, /never run vibe64-helper session save during the pass/u);
  await assert.rejects(reportOutcome(f, "complete"), (error) => {
    assert.equal(error.code, "vibe64_assistant_workflow_pass_unread");
    assert.match(error.message, /marker read is missing, with 2 files unread on its ledger: src\/a\.js, src\/b\.js/u);
    assert.match(error.message, /vibe64-helper pass tick/u);
    return true;
  });
  await assert.rejects(reportOutcome(f, "handoff"), { code: "vibe64_assistant_workflow_pass_unread" }, "handoff reports it finished too");
  await reportOutcome(f, "continue");
  assert.equal(f.state().outcome.decision, "continue", "a report that the run goes on goes through");
  assert.equal(await readWorkPlan(f.context), null, "the pass made no plan");
});

test("a pass request's report is refused while a file the AI left out waits for the person, and while a finding is open", async (t) => {
  const { f, genesis } = await passFixture(t);
  await sendPass(f);
  await genesis.tick(f.context, { files: ["src/a.js"] });
  await genesis.leaveOut(f.context, { files: ["src/b.js"], reason: "generated", by: "agent" });
  await assert.rejects(reportOutcome(f, "complete"), (error) => {
    assert.equal(error.code, "vibe64_assistant_workflow_pass_waiting");
    assert.match(error.message, /1 file you left out wait for the person: src\/b\.js\. Only the person leaves a file out/u);
    return true;
  });
  await genesis.add(f.context, { files: ["src/b.js"] });
  await genesis.tick(f.context, { files: ["src/b.js"] });
  await genesis.fixAdd(f.context, { summary: "Check the owner on delete", tests: ["tests/a.test.js"] });
  await assert.rejects(reportOutcome(f, "complete"), (error) => {
    assert.equal(error.code, "vibe64_assistant_workflow_pass_findings_open");
    assert.match(error.message, /marker fixed is missing while a finding is open: 1, “Check the owner on delete”/u);
    assert.match(error.message, /vibe64-helper pass fix check <n> --commit <sha>/u);
    return true;
  });
});

test("a pass run read and proven gets fixed, then Vibe64's own Review and Deslop of the run's changes, with no plan", async (t) => {
  const pages = [];
  const { f, genesis } = await passFixture(t, { passRunChanged: async (change) => { pages.push(change); return null; } });
  const run = await sendPass(f);
  await readAndFix(f, genesis);
  const sent = f.sends.length;
  await finish(f, "complete");
  assert.deepEqual(stepsWritten(genesis), ["fixed"], "Vibe64 wrote fixed once the AI reported the run finished");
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

test("the run's Review and Deslop can't report complete with a finding of its own open; its handoff is rework", async (t) => {
  const { f, genesis } = await passFixture(t);
  await sendPass(f);
  await readAndFix(f, genesis);
  await finish(f, "complete");
  await genesis.fixAdd(f.context, { summary: "The deslop's own defect", tests: ["tests/b.test.js"] });
  await assert.rejects(reportOutcome(f, "complete"), { code: "vibe64_assistant_workflow_pass_findings_open" });
  await finish(f, "handoff");
  assert.equal(f.state().stage, "implementation", "the rework goes back to the pass's implementation");
  assert.deepEqual(stepsWritten(genesis), ["fixed"], "no review was recorded");
});

test("a small pass runs start, read, fix, review, verify, finish and save with its record, with no plan at all", async (t) => {
  const saves = [];
  const { f, genesis } = await passFixture(t, { onPlanCompleted: async () => { saves.push("saved"); return "Saved."; } },
    { mode: "senior", autoSave: true });
  await sendPass(f);
  await readAndFix(f, genesis);
  await finish(f, "complete");
  await finish(f, "complete");
  await until(() => genesis.sessions.get("session-1").done.length === 1, "the run finished");
  assert.deepEqual(stepsWritten(genesis), ["fixed", "reviewed", "verified"]);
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
    assert.deepEqual(stepsWritten(genesis), ["fixed"], `${submissionKind}: the run went on to fixed`);
    assert.equal(f.state().stage, "review", `${submissionKind}: and its Review and Deslop`);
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
  assert.ok(f.sends[1].input.message.includes("[Vibe64: Continue Security pass: step 3 of 6 (vibe64-helper pass status).]"),
    f.sends[1].input.message);
});

// 26 Dec 2026 (review H1): a run Genesis never moved past `read` (its ledger empty under Genesis before 1.11.1, which
// wrote no `read` for it) passed the report, `step fixed` was refused (PASS_STEP_OUT_OF_ORDER), and every refusal sent
// one more automatic implementation turn, forever.
test("a pass request's report is refused while Genesis never wrote read, with nothing unread or waiting", async (t) => {
  const { f, genesis } = await passFixture(t);
  await sendPass(f);
  await genesis.tick(f.context, { files: FILES });
  const run = genesis.sessions.get("session-1").run;
  run.steps = run.steps.filter(({ step }) => step !== "read");
  await assert.rejects(reportOutcome(f, "complete"), (error) => {
    assert.equal(error.code, "vibe64_assistant_workflow_pass_not_read");
    assert.match(error.message, /\(step 2 of 6\): Genesis never wrote its marker read/u);
    assert.match(error.message, /report wait/u);
    return true;
  });
  await assert.rejects(reportOutcome(f, "handoff"), { code: "vibe64_assistant_workflow_pass_not_read" });
  assert.deepEqual(stepsWritten(genesis), [], "nothing was written");
});

test("a step Genesis keeps refusing gets one automatic implementation turn, then the request waits for the person", async (t) => {
  const { f, genesis } = await passFixture(t);
  await sendPass(f);
  await readAndFix(f, genesis);
  const refused = [];
  genesis.refuseStep = async (_context, input) => {
    refused.push(input.step);
    throw Object.assign(new Error("fixed needs read first."), { code: "PASS_STEP_OUT_OF_ORDER", statusCode: 409 });
  };
  const sent = f.sends.length;
  await finish(f, "complete");
  assert.equal(f.sends.length, sent + 1, "the refusal's one automatic turn of the implementation");
  assert.match(f.sends.at(-1).input.message, /Genesis refused the next step: fixed needs read first\./u);
  assert.equal(f.state().status, "working");
  await finish(f, "complete");
  assert.deepEqual(refused, ["fixed", "fixed"]);
  assert.equal(f.sends.length, sent + 1, "the same refusal at the same step sends no second turn");
  const state = f.state();
  assert.deepEqual([state.status, state.awaitingAnswer], ["complete", true], "the request waits for the person");
  const waits = /Security pass waits for you: Genesis refused its next step again: fixed needs read first\./u;
  assert.ok([...f.notices.values()].some((turn) => waits.test(turn.system.text)), "in Genesis's words");
});

// 26 Dec 2026 (review M8): uncommitted tracked changes passed the report, the Review and Deslop and the whole
// Verification ran, and Genesis's finish then refused the tree (clean-tree), so both ran again.
test("a pass request's report is refused while a tracked file holds uncommitted changes, before fixed or reviewed", async (t) => {
  const { f, genesis } = await passFixture(t);
  await sendPass(f);
  await readAndFix(f, genesis);
  await writeFile(`${f.source.source}/form.js`, "export const form = { uncommitted: true };\n");
  await assert.rejects(reportOutcome(f, "complete"), (error) => {
    assert.equal(error.code, "vibe64_assistant_workflow_pass_uncommitted");
    assert.match(error.message, /uncommitted changes to a tracked file: form\.js\. Genesis finishes a pass only on a clean tree/u);
    return true;
  });
  assert.deepEqual(stepsWritten(genesis), [], "no fixed was written");
  genesis.head = await f.source.commit("The pass's last change");
  await finish(f, "complete");
  assert.deepEqual(stepsWritten(genesis), ["fixed"]);
  await writeFile(`${f.source.source}/form.js`, "export const form = { deslop: true };\n");
  await assert.rejects(reportOutcome(f, "complete"), { code: "vibe64_assistant_workflow_pass_uncommitted" },
    "the Review and Deslop's report too");
  assert.deepEqual(stepsWritten(genesis), ["fixed"], "no reviewed was written");
});

// 26 Dec 2026 (review H2): Stop during a pass's final check, with a person's paused plan beside it, wrote the plan's
// record and left the pass's Checking with nothing running.
test("the person's Stop of a pass's final check beside a paused plan stops the pass's check, not the plan", async (t) => {
  const started = Promise.withResolvers();
  const checkRunner = {
    runWhole: ({ signal }) => new Promise((resolve) => {
      started.resolve();
      signal.addEventListener("abort", () => resolve({ refusal: { reason: "stopped" } }));
    })
  };
  const { f, genesis } = await passFixture(t, { checkRunner });
  await sendPass(f);
  await readAndFix(f, genesis);
  await finish(f, "complete");
  const checking = finish(f, "complete");
  await started.promise;
  await writePlanState(f.context, { on: false, phase: "building", at: "2026-12-26T00:00:00.000Z" });
  await f.service.stop("session-1", f.context);
  await checking;
  assert.equal((await readPassCheck(f.context))?.waiting?.kind, "check-stopped", "the pass's check waits for the person");
  assert.match((await readPassCheck(f.context)).waiting.message, /The pass's final check was stopped at your request/u);
  assert.deepEqual(await readPlanState(f.context), { on: false, phase: "building", at: "2026-12-26T00:00:00.000Z" },
    "the paused plan's record is as it was");
  assert.ok(!stepsWritten(genesis).includes("verified"));
});

/** Waits for what the routing does after its lock, failing with `what` after `ms`. */
async function until(condition, what, { ms = 5000 } = {}) {
  const deadline = Date.now() + ms;
  while (!(await condition())) {
    if (Date.now() > deadline) assert.fail(`timed out waiting for: ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

// F30 (live, 26 Dec 2026): an ordinary request ran beside an open pass run (its message was taken for no run open), and
// its AI's complete, the pass's work all proven, took the plain path: no fixed, no Review and Deslop. Such a request was
// the pass's: its complete with the run read and fixed-pending is the pass's report, checked and driven as one.
test("an ordinary request's complete beside an open run read and fixed-pending drives the run, as the pass's report", async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "v64-pass-stray-"));
  t.after(() => rm(dir, { force: true, recursive: true }));
  const { f, genesis } = await passFixture(t, { genesisSetup: (fake) => { fake.stateDir = () => dir; } });
  await f.service.send("session-1", { messageId: "plain-1", message: "Carry on, please.", submissionKind: "send" }, f.context);
  assert.equal(f.state().passRun, undefined, "an ordinary request: no run was open");
  const started = await genesis.start(f.context, { pass: "security-pass", scope: { kind: "whole" }, request: "Security pass the whole app." });
  await readAndFix(f, genesis);
  await finish(f, "complete");
  assert.deepEqual(stepsWritten(genesis), ["fixed"], "Vibe64 wrote fixed for the run");
  const state = f.state();
  assert.equal(state.passRun?.runId, started.run.runId, "the request now drives the run");
  assert.equal(state.task, "security-pass");
  assert.deepEqual([state.stage, state.planReview], ["review", true], "the run's Review and Deslop went next");
  assert.match(f.sends.at(-1).input.message, /Security pass's Review and Deslop/u);
});

test("an ordinary request's complete beside a run not yet read stays the request's own", async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "v64-pass-stray-"));
  t.after(() => rm(dir, { force: true, recursive: true }));
  const { f, genesis } = await passFixture(t, { genesisSetup: (fake) => { fake.stateDir = () => dir; } });
  await f.service.send("session-1", { messageId: "plain-1", message: "What changed?", submissionKind: "send" }, f.context);
  await genesis.start(f.context, { pass: "security-pass", scope: { kind: "whole" }, request: "Security pass the whole app." });
  await finish(f, "complete");
  assert.deepEqual(stepsWritten(genesis), [], "nothing written to the run");
  assert.equal(f.state().passRun, undefined);
  assert.equal(f.state().status, "complete", "the request finished as its own");
});

// F30 (live, 26 Dec 2026): a pass's outcome took 17.8 s and 26 s in the editor under load. Its answer reads Genesis's
// status once, beside Git's status of tracked files rather than after it, and no plan: Genesis's status held open until
// the test lets it answer, so a second read, before or after it, is counted while the outcome waits.
test("a pass's outcome reads Genesis's status once, and answers once that one read answers", async (t) => {
  let slow = false;
  let reads = 0;
  let entered;
  const inStatus = new Promise((resolve) => { entered = resolve; });
  let answer;
  const answered = new Promise((resolve) => { answer = resolve; });
  const { f, genesis } = await passFixture(t, { genesisSetup: (fake) => {
    const status = fake.status;
    fake.status = async (...args) => {
      if (slow) {
        reads += 1;
        entered();
        await answered;
      }
      return status(...args);
    };
  } });
  await sendPass(f);
  await readAndFix(f, genesis);
  slow = true;
  let done = false;
  const outcome = reportOutcome(f, "complete").finally(() => { done = true; });
  await inStatus;
  assert.equal(done, false, "the outcome waits for Genesis's status");
  assert.equal(reads, 1, "one status read while the outcome waits");
  answer();
  await outcome;
  assert.equal(reads, 1, "one status read per outcome");
});

// F95 and F74 (live, 27 Dec 2026): a pass's turn ended with every finding proven or dismissed and its ledger read, its
// final reply saying Vibe64 runs Review and Deslop next, but no report of the run finished reached Vibe64 (the turn
// started from the person's answer to the pass's numbered question; two UX passes never reported at all): a pass
// request asks for no plan's report, so its turn's end took the reply as the request's end, and nothing drove the run.
// At a pass's implementation turn's end Vibe64 reads Genesis's status itself and moves the run on.
const FINISHED_WORDS = "The fix step is finished: every finding is proven or dismissed, and Vibe64 runs Review and Deslop next.";

/** The turn ends with `text` as its final reply and nothing reported for it. */
async function endUnreported(f, text = FINISHED_WORDS) {
  const state = f.state();
  f.context.runtime.store.readConversationTail = async () => [{ user: { messageId: state.messageId, text: "Carry on." },
    assistant: { text }, messages: [{ role: "user", messageId: state.messageId, text: "Carry on." }, { role: "assistant", text }] }];
  await f.service.afterTurn("session-1", { payload: { agentRun: { active: false, state: "completed", providerTurnId: state.turnId } } },
    f.context);
}

/** The pass's turn ends asking the person a numbered question, and Colleague answers it as its answer_question sends it. */
async function askAndAnswer(f) {
  await endUnreported(f, "I need one thing from you.\n\n[1] Shall I dismiss the generated files' finding?");
  assert.deepEqual([f.state().status, f.state().awaitingAnswer], ["complete", true], "the question ended the request");
  await f.service.send("session-1", { messageId: "mcp-answer-1", message: "Shall I dismiss the generated files' finding?\nyes",
    submissionKind: "send", turnMetadata: { orchestrator: true } }, f.context);
}

test("a pass turn started by answering its numbered question that ends with every finding settled goes on to Review", async (t) => {
  const { f, genesis } = await passFixture(t);
  const run = await sendPass(f);
  await askAndAnswer(f);
  assert.deepEqual([f.state().messageId, f.state().passRun?.runId], ["mcp-answer-1", run.runId], "the answer carries the run on");
  await readAndFix(f, genesis);
  const sent = f.sends.length;
  await endUnreported(f);
  assert.deepEqual(stepsWritten(genesis), ["fixed"], "Vibe64 wrote fixed itself");
  assert.deepEqual([f.state().stage, f.state().planReview, f.state().status], ["review", true, "working"]);
  assert.equal(f.sends.length, sent + 1, "the run's Review and Deslop went as Vibe64's own turn");
  assert.match(f.sends.at(-1).input.message, /Security pass's Review and Deslop/u);
});

test("a pass turn that ends unreported with every finding settled and reading done is recorded fixed and moves on", async (t) => {
  const { f, genesis } = await passFixture(t);
  await sendPass(f);
  await genesis.tick(f.context, { files: FILES, by: "host:vibe64" });
  const proven = await genesis.fixAdd(f.context, { summary: "Check the owner on delete", tests: ["tests/a.test.js"], files: ["src/a.js"] });
  genesis.head = await f.source.commit("Check the owner on delete");
  await genesis.fixCheck(f.context, { n: proven.n, commit: genesis.head, red: { exit: 1, ref: "red-1" }, green: { exit: 0, ref: "green-1" } });
  const dismissed = await genesis.fixAdd(f.context, { summary: "Rename a helper", tests: ["tests/b.test.js"] });
  await genesis.fixDismiss(f.context, { n: dismissed.n, reason: "Not a defect." });
  await endUnreported(f);
  assert.deepEqual(stepsWritten(genesis), ["fixed"]);
  assert.equal(f.state().stage, "review", "the Review and Deslop started");
});

test("a pass turn that ends unreported with a finding open, a file unread or uncommitted changes does not move on", async (t) => {
  for (const unsettled of ["unread", "open", "uncommitted"]) {
    const { f, genesis } = await passFixture(t);
    await sendPass(f);
    await genesis.tick(f.context, { files: unsettled === "unread" ? ["src/a.js"] : FILES, by: "host:vibe64" });
    if (unsettled === "open") await genesis.fixAdd(f.context, { summary: "Check the owner on delete", tests: ["tests/a.test.js"] });
    if (unsettled === "uncommitted") await writeFile(`${f.source.source}/form.js`, "export const form = { uncommitted: true };\n");
    const sent = f.sends.length;
    await endUnreported(f);
    assert.deepEqual(stepsWritten(genesis), [], `${unsettled}: nothing written`);
    assert.equal(f.sends.length, sent, `${unsettled}: no turn sent`);
    assert.equal(f.state().status, "complete", `${unsettled}: the turn's reply ends the request, as before`);
    assert.equal(f.state().stage, "implementation", `${unsettled}: no review`);
  }
});

test("a pass turn's end moves its settled run on once: its Review and Deslop's own end writes no second fixed", async (t) => {
  const { f, genesis } = await passFixture(t);
  await sendPass(f);
  await readAndFix(f, genesis);
  await endUnreported(f);
  const sent = f.sends.length;
  // The same turn's end, heard twice (a reconnect), and the review's turn ending without its report.
  await f.service.afterTurn("session-1", { payload: { agentRun: { active: false, state: "completed", providerTurnId: "turn-1" } } },
    f.context);
  await endUnreported(f, "Reviewed.");
  assert.deepEqual(stepsWritten(genesis), ["fixed"], "fixed once, and no reviewed without the review's report");
  assert.equal(f.sends.length, sent, "no second Review and Deslop");
});

// F95 (live, 27 Dec 2026): the turn started from the answer first reported complete with the question's turn's identity,
// read there and still in its conversation, and was refused with nothing naming the identity that counts; its report
// with the current identity went through. The refusal names it, and the accepted report goes on at the turn's end.
test("a pass turn started from an answer that reports with the question's turn's identity hears this turn's, then goes on", async (t) => {
  const { f, genesis } = await passFixture(t);
  await sendPass(f);
  const asked = { messageId: f.state().messageId, turnId: f.state().turnId };
  await askAndAnswer(f);
  await readAndFix(f, genesis);
  const current = f.state();
  assert.notEqual(current.turnId, asked.turnId, "the answer's own turn");
  await assert.rejects(reportOutcome(f, "complete", { messageId: asked.messageId, turnId: asked.turnId }), (error) => {
    assert.equal(error.code, "vibe64_assistant_workflow_outcome_mismatch");
    assert.ok(error.message.includes(`This turn's workflow identity is ${JSON.stringify({ messageId: "mcp-answer-1",
      turnId: current.turnId, stage: "implementation" })}`), error.message);
    return true;
  });
  assert.deepEqual(stepsWritten(genesis), [], "the refused report wrote nothing");
  const sent = f.sends.length;
  await finish(f, "complete");
  assert.deepEqual(stepsWritten(genesis), ["fixed"]);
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
