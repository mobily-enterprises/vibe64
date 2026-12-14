import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { __testables, manageWorkPlan, readPlanState, readWorkPlan, readWorkPlanPage, writePlanState } from "../../packages/vibe64-terminals/src/server/assistantWorkPlan.js";
import { planStopFailed, planStopRecord } from "../../packages/vibe64-terminals/src/shared/planState.js";
import { createCheckRecords } from "../../packages/vibe64-terminals/src/server/checkRecords.js";
import { createRecordedCheckRunner } from "../../packages/vibe64-terminals/src/server/checkRunnerRecords.js";
import { fixture, publishPlanFixture, reportOutcome } from "../fixtures/assistantRouting.js";
import { NO_SERVER_RUN } from "../../packages/vibe64-terminals/src/server/turnInterruptions.js";
import { end, finish, fixedOnce, implement, implementAndReview, noticeTexts, planWith, startPlan, tickItems, completePlan, writePlan } from "../fixtures/assistantPlanFlow.js";
import { assistantNextStep } from "../../packages/vibe64-terminals/src/shared/assistantNextStep.js";
import { sessionWaitsForPerson } from "../../packages/vibe64-terminals/src/shared/assistantWorkPlan.js";
import { agentMessageActionInputValidator, agentMessageInputValidator } from "../../packages/vibe64-sessions/src/server/inputSchemas.js";

// The simple plan machine (owner, 7 Dec 2026: "A failure in the tests should stop things, with the correct message,
// and then the retry is up to the user"): Building (its Review and Deslop last) → Checking → Done, or Stopped with one
// message. The final check runs every part, even after one fails. A failed check gets one automatic Fix it, then the
// check again (the owner, 9 Dec 2026); a second failure, or a check that couldn't run, stops the plan, and a report turn,
// which fixes nothing, explains it in the AI's reply before Fix it or Retry. A person's message while the plan builds or
// checks is never refused: it goes to the AI, while a running check runs on.

/** The host's check runner, whose whole runs answer `answers` in turn; `hold` keeps the next whole run going. */
function hostRunner(...answers) {
  const calls = { whole: 0, named: 0, requests: [] };
  let held = null;
  return {
    calls,
    hold() {
      const gate = { started: Promise.withResolvers(), answer: Promise.withResolvers() };
      held = gate;
      return { started: gate.started.promise, answer: (value) => gate.answer.resolve(value) };
    },
    async runWhole(request) {
      calls.whole += 1;
      calls.requests.push(request);
      if (held) {
        const gate = held;
        held = null;
        gate.started.resolve();
        return gate.answer.promise;
      }
      return answers[Math.min(calls.whole, answers.length) - 1];
    },
    async runNamedFiles({ runArgv }) {
      calls.named += 1;
      return { command: runArgv.join(" "), counts: null, exit: 0, runId: `named-${calls.named}`, failedFiles: [] };
    }
  };
}
const PASSED = { command: "npm run lint; npm test", counts: { passed: 3, failed: 0 }, exit: 0, runId: "c-7 c-8",
  parts: [{ label: "lint", command: "npm run lint", exit: 0, runId: "c-7", failedFiles: [] },
    { label: "unit tests", command: "npm test", exit: 0, runId: "c-8", failedFiles: [] }] };
// The host stopped at the first failing part (fail fast): browser tests never ran.
const FAILED = { command: "npm run lint; npm test", counts: { passed: 2, failed: 1 }, exit: 1, runId: "c-7 c-8",
  parts: [{ label: "lint", command: "npm run lint", exit: 0, runId: "c-7", failedFiles: [] },
    { label: "unit tests", command: "npm test", exit: 1, runId: "c-8", failedFiles: ["tests/form.test.js"],
      firstLines: ["✖ rejects a blank name", "AssertionError: expected 400, got 200"] }],
  notRun: ["browser tests"] };
// Item 9 (8 Dec 2026): what an AI turn that starts while the plan's final check runs hears before its message.
const PLAN_CHECKING_NOTE = "The plan's final check is running in the background. Your messages don't stop it; only the person's Stop does. " +
  "If this turn changes the code, the check's result won't count: the plan stops and Resume runs it on the new code. " +
  "Nothing is saved automatically, and vibe64-helper session save refuses, until the check passes.";
// Item 29: what another session's message hears before it.
const PROJECT_MESSAGE_NOTE = "This is another session's message: answer it as a request of its own; it does not continue this chat's plan.";
const literal = (text) => text.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
/** Another session's message (projectMessage.js), as it reaches this chat. */
const projectMessage = (messageId, body) => ({ messageId, message: `From project online (session other)\n\n${body}`, displayMessage: body,
  turnMetadata: { projectMessage: { sourceProject: "online", sourceSession: "other", messageId, body, direction: "received" } } });
const fields = (record, names) => Object.fromEntries(names.map((name) => [name, record?.[name]]));
const message = (messageId, text, extra = {}) => ({ messageId, message: text, submissionKind: "send", ...extra });
// What Router reads of the chat: the agreed rule it checks for (the fixture's own conversation).
const ROUTER_TAIL = async () => [{ user: { text: "Please propose validation." }, messages: [{ role: "assistant", text: "Add the agreed required-field rule." }] }];

async function checked(t, runner, options = {}) {
  const f = await fixture(t, { mode: "auto" }, { readyPlan: false, checkRunner: runner, ...options });
  await implementAndReview(f);
  f.context.runtime.store.readConversationTail = ROUTER_TAIL;
  return f;
}

test("the Review and Deslop runs inside Building, before the final check, which proves the reviewed code", async (t) => {
  const runner = hostRunner(PASSED);
  const f = await fixture(t, { mode: "auto" }, { readyPlan: false, checkRunner: runner });
  await implement(f);
  assert.equal(runner.calls.whole, 0, "nothing is checked before the Review and Deslop");
  assert.equal((await readPlanState(f.context))?.state, "building");
  await tickItems(f);
  await completePlan(f);
  await finish(f, "complete");
  assert.equal(runner.calls.whole, 1);
  // Done: the plan is archived.
  assert.equal(await readWorkPlan(f.context), null);
  assert.equal(await readPlanState(f.context), null);
});

// Item 15 (8 Dec 2026): with "Run full test suite after plan" off, the plan's turns hear that the plan is Done once its
// Review and Deslop completes it, and nothing promises them a final check.
test("with the full test suite off, the plan's implementation and Review and Deslop turns are told it is Done without a final check", async (t) => {
  const done = "This chat runs no full test suite after the plan: once the plan's Review and Deslop completes it, the plan is Done.";
  const promises = /Vibe64 runs (?:them|it) once|as the plan's final check|runs once, at the plan's end|runs the whole suite once after this review/u;
  const f = await fixture(t, { mode: "auto", fullTestSuite: false }, { readyPlan: false, checkRunner: hostRunner(PASSED) });
  await implement(f);
  const [implementation, review] = f.sends.slice(-2).map(({ input }) => input.message);
  assert.equal(f.state().planReview, true, "the last turn sent is the plan's Review and Deslop");
  for (const [name, sent] of Object.entries({ implementation, review })) {
    assert.ok(sent.includes(done), `${name} says the plan is Done`);
    assert.doesNotMatch(sent, promises, `${name} promises no final check`);
  }
  assert.match(review, /Run no whole-project checks, such as one whole run of the test suite/u);
});

// The owner, 9 Dec 2026: the banner keeps a short plain headline ("Plan stopped: tests still failing after one fix"),
// never the parts' internal labels; what failed is the AI's to say, in its reply.
const AFTER_ONE_FIX = "tests still failing after one fix";
test("a final check that fails again after its automatic fix stops the plan with one message, its first error lines and its log; its headline names no part", async (t) => {
  const runner = hostRunner(FAILED);
  const f = await checked(t, runner);
  await fixedOnce(f);
  const planState = await readPlanState(f.context);
  assert.equal(planState.state, "stopped");
  assert.deepEqual(fields(planState.stopped, ["reason", "summary", "stoppedIn", "part", "firstLines", "checkId", "log"]), {
    reason: "check-failed", summary: AFTER_ONE_FIX, stoppedIn: "checking", part: "unit tests",
    firstLines: ["✖ rejects a blank name", "AssertionError: expected 400, got 200"], checkId: "c-8", log: "vibe64-helper check follow c-8"
  });
  assert.match(planState.stopped.message, /unit tests \(npm test\) exited 1/u);
  assert.match(planState.stopped.message, /Not run: browser tests/u);
  // No item's tests ran again: the plan's two turns, the automatic fix and its Review and Deslop, then the report turn.
  assert.deepEqual([runner.calls.whole, runner.calls.named, f.sends.length], [2, 0, 5]);
  assert.equal((await readWorkPlan(f.context)).status, "completed", "the plan stays, as its Review and Deslop left it");
  // The plan bar reads the same record.
  const { current } = await readWorkPlanPage(f.context, { summary: true });
  assert.equal(current.step.planState.stopped.summary, AFTER_ONE_FIX);
});

// E80, 8 Dec 2026: Katie's final check stopped at its first failing part (unit tests), with six parts not run, so each
// Fix it found only the next failure and the whole check ran again each time. The final check runs every part and
// reports every failure: the plan stops once, naming each failing part with its files, first lines and log.
test("the plan stops once with every failing part of its final check, each with its files, first lines and log", async (t) => {
  const BOTH = { command: "npm run lint; npm test; npm run test:e2e", counts: { passed: 4, failed: 2 }, exit: 1, runId: "c-7 c-8 c-9",
    parts: [{ label: "lint", command: "npm run lint", exit: 1, runId: "c-7", failedFiles: ["src/form.js"], firstLines: ["src/form.js: 'x' is unused"] },
      { label: "unit tests", command: "npm test", exit: 1, runId: "c-8", failedFiles: ["tests/form.test.js"], firstLines: ["✖ rejects a blank name"] },
      { label: "browser tests", command: "npm run test:e2e", exit: 0, runId: "c-9", failedFiles: [] }] };
  const f = await checked(t, hostRunner(BOTH));
  await fixedOnce(f);
  const { stopped } = await readPlanState(f.context);
  assert.deepEqual(fields(stopped, ["reason", "summary", "part", "firstLines", "checkId"]), {
    reason: "check-failed", summary: AFTER_ONE_FIX, part: "lint and unit tests",
    firstLines: ["lint:", "src/form.js: 'x' is unused", "unit tests:", "✖ rejects a blank name"], checkId: "c-7"
  });
  for (const said of [/lint \(npm run lint\) exited 1/u, /unit tests \(npm test\) exited 1/u, /src\/form\.js/u, /tests\/form\.test\.js/u,
    /vibe64-helper check follow c-7/u, /vibe64-helper check follow c-8/u]) assert.match(stopped.message, said);
  assert.doesNotMatch(stopped.message, /browser tests/u, "a part that passed is not a failure");
});

test("a check that couldn't run stops the plan too, saying why and naming the part", async (t) => {
  const runner = hostRunner({ refusal: { reason: "check c-9 was lost, so it ended without its tests' exit status", fix: "", part: "unit tests", runId: "c-9" } });
  const f = await checked(t, runner);
  const { stopped } = await readPlanState(f.context);
  assert.deepEqual(fields(stopped, ["reason", "summary", "stoppedIn", "part", "log"]), {
    reason: "check-not-run", summary: "the final check couldn't run", stoppedIn: "checking", part: "unit tests", log: "vibe64-helper check follow c-9"
  });
  assert.match(stopped.message, /was lost/u);
});

// 9 Dec 2026: a plan's quick check couldn't run, so the plan stopped with its changed files unsaved; the person's next,
// unrelated request finished ("Work finished.") and Automatically save changes saved the whole session, the stopped
// plan's files with it, which no check had looked at. A plan's work is never saved that no check looked at: while the
// plan is Stopped or Checking, automatic save saves nothing and the chat says why.
const AUTO_SAVE_STARTED = "Save started automatically (Chat settings: Automatically save changes)";
const SAVE_WAITS_STOPPED = "Automatic save waits: the plan's final check hasn't passed. Retry the plan to check and save its work.";
const SAVE_WAITS_CHECKING = "Automatic save waits: the plan's final check is running. Its work is saved once the check passes.";
/** A fixture whose automatic save (Automatically save changes, on for a new chat) counts each save it runs. */
async function saving(t, runner) {
  const saves = [];
  const onPlanCompleted = async () => { saves.push(saves.length); return "Saved automatically."; };
  return Object.assign(await fixture(t, { mode: "auto" }, { readyPlan: false, checkRunner: runner, onPlanCompleted }), { saves });
}

test("a request that finishes while the plan is Stopped saves nothing automatically, and the chat says the plan's check hasn't passed", async (t) => {
  const f = await saving(t, hostRunner({ refusal: { reason: "the test machine refused the check", part: "jskit check", runId: "c-9" } }));
  await implementAndReview(f);
  assert.equal((await readPlanState(f.context)).stopped.reason, "check-not-run");
  // The report turn that says why it couldn't run ends first.
  await f.service.afterTurn("session-1", end(f.state()), f.context);
  f.context.runtime.store.readConversationTail = ROUTER_TAIL;
  await f.service.send("session-1", message("m-2", "Run vibe64-helper session update."), f.context);
  // Its turn hears that nothing is saved automatically meanwhile, so its reply promises no automatic save.
  assert.match(f.sends.at(-1).input.message, /Nothing is saved automatically while the plan is stopped, and vibe64-helper session save refuses: never say this work will be saved automatically\./u);
  await finish(f, "handoff", { involved: false, explanation: "Updated the session. No plan involved." });
  assert.equal(f.state().status, "complete", "the request finished");
  assert.deepEqual(f.saves, [], "nothing was saved");
  const notices = noticeTexts(f);
  assert.ok(notices.includes(SAVE_WAITS_STOPPED), notices.join("\n"));
  assert.ok(!notices.includes(AUTO_SAVE_STARTED), "no save started");
  assert.equal((await readPlanState(f.context)).stopped.reason, "check-not-run", "the plan stays Stopped");
});

// whs2, 10 Dec 2026: Plan A stopped at 14:29 (a turn ended unreported); the AI's later reports of the plan were answered
// ok and moved nothing, and it told the person Vibe64's Review and Deslop was running. Only Retry or Fix it goes on.
test("a report of the plan's own while the plan is stopped is refused, saying only Retry or Fix it goes on; the request's own report isn't", async (t) => {
  const f = await fixture(t, { mode: "auto" }, { readyPlan: false });
  await publishPlanFixture(f.context, planWith());
  await writePlanState(f.context, { state: "stopped", at: "2026-12-10T14:29:59.855Z", stopped: planStopRecord({ reason: "ended",
    summary: "the AI ended its turn without finishing", message: "The implementation turn ended without reporting how far it got." }) });
  f.context.runtime.store.readConversationTail = ROUTER_TAIL;
  await f.service.send("session-1", message("m-1", "Aren't you supposed to continue on with plan B?"), f.context);
  await assert.rejects(reportOutcome(f, "handoff", { involved: true }), (error) => {
    assert.equal(error.code, "vibe64_assistant_workflow_plan_stopped");
    assert.match(error.message, /plan is stopped \(the AI ended its turn without finishing, since 2026-12-10T14:29:59\.855Z\)/u);
    assert.match(error.message, /until the person chooses Retry or Fix it/u);
    return true;
  });
  await finish(f, "handoff", { involved: false });
  assert.equal(f.state().status, "complete", "the request's own report finishes it");
  assert.equal((await readPlanState(f.context)).state, "stopped", "the plan stays stopped");
});

test("a request that finishes while the plan's final check runs saves nothing then; the check's pass makes the plan Done and saves it once", async (t) => {
  const runner = hostRunner(PASSED);
  const f = await saving(t, runner);
  await implement(f);
  await tickItems(f);
  await completePlan(f);
  const gate = runner.hold();
  const ending = finish(f, "complete");
  await gate.started;
  f.context.runtime.store.readConversationTail = ROUTER_TAIL;
  await f.service.send("session-1", message("m-2", "Also rename the Save button"), f.context);
  await finish(f, "handoff", { involved: false });
  assert.equal(f.state().status, "complete", "the request finished");
  assert.deepEqual(f.saves, [], "nothing was saved while the plan checks");
  assert.ok(noticeTexts(f).includes(SAVE_WAITS_CHECKING), noticeTexts(f).join("\n"));
  gate.answer(PASSED);
  await ending;
  assert.equal(await readWorkPlan(f.context), null, "its pass made the plan Done");
  assert.deepEqual(f.saves, [0], "the plan's work is saved once, after its check passed");
});

// The owner, 9 Dec 2026: "fix EVERYTHING". A temporary chat's plan keeps its built work in the same source: while it is
// Stopped, Main chat's automatic save waits for it too, naming the chat, and saves once that plan is Done.
test("a Main chat request that finishes while an open temporary chat's plan is Stopped saves nothing, naming that chat; once that plan is Done it saves", async (t) => {
  const f = await saving(t, hostRunner(PASSED));
  // Its item built, the chat's plan stopped before its Review and Deslop, which a temporary chat never starts by itself.
  f.conversations.push({ conversationId: "chat-2", number: 2, status: "ready", title: "Try the menu" });
  const chat = { ...f.context, routingConversationId: "chat-2" };
  await publishPlanFixture(chat, planWith());
  await writePlanState(chat, { state: "stopped", at: new Date().toISOString(), stopped: planStopRecord({ reason: "ended",
    summary: "its Review and Deslop waits for Retry", message: "Every item is proven. Its Review and Deslop doesn't start by itself in this chat: Retry starts it." }) });
  f.context.runtime.store.readConversationTail = ROUTER_TAIL;
  await f.service.send("session-1", message("m-1", "Rename the Save button"), f.context);
  await finish(f, "handoff", { involved: false });
  assert.equal(f.state().status, "complete", "the request finished");
  assert.deepEqual(f.saves, [], "nothing was saved");
  const waits = 'Automatic save waits: the plan in the chat "Try the menu" stopped before its final check passed. ' +
    "Automatic save runs again once that plan is Done.";
  assert.ok(noticeTexts(f).includes(waits), noticeTexts(f).join("\n"));
  // Done: the chat's plan is archived, which drops its state.
  const plan = await readWorkPlan(chat);
  await manageWorkPlan(chat, { operation: "archive", expectedRevision: plan.revision, expectedProgressRevision: plan.progressRevision || "" }, "user");
  assert.equal(await readPlanState(chat), null);
  f.context.runtime.store.readConversationTail = ROUTER_TAIL;
  await f.service.send("session-1", message("m-2", "Also rename the Cancel button"), f.context);
  await finish(f, "handoff", { involved: false });
  assert.equal(f.state().status, "complete", "the next request finished");
  assert.deepEqual(f.saves, [0], "saved once the chat's plan is Done");
});

// The owner, 9 Dec 2026: "AI fixes it, re-checks once, AND if it STILL fails, Stop, but always explained clearly why
// something isn't quite right and what the user should do -- written in the ai message, not in a ... banner at the
// bottom". A failed final check gets one automatic Fix it, sent as the person's own press sends it, then the check runs
// again; a second failure stops the plan, and the report turn (item 26) explains it in the AI's reply.
const AUTOMATIC_FIX = "The plan's final check failed: Vibe64 has the AI fix it once, as Fix it does, then runs the check again.";
const FIX_IT = "Fix what stopped the plan.";
test("a failed final check gets one automatic Fix it, sent as the person's own, then the check runs again: its pass makes the plan Done", async (t) => {
  const runner = hostRunner(FAILED, PASSED);
  const f = await checked(t, runner);
  assert.equal((await readPlanState(f.context)).state, "building", "not stopped for the person: the fix builds");
  assert.equal((await readWorkPlan(f.context)).status, "active", "the fix works on the plan again");
  assert.equal(f.sends.length, 3, "the plan's two turns, then the fix: no report turn");
  // The person's Fix it, exactly: its message, on Junior, told what failed, its first error lines and its log.
  const fix = f.sends.at(-1);
  assert.equal(fix.input.displayMessage, FIX_IT);
  assert.equal(fix.selection.modelId, f.assignments.junior.modelId);
  for (const fact of [/unit tests \(npm test\) exited 1/u, /AssertionError: expected 400, got 200/u, /vibe64-helper check follow c-8/u]) {
    assert.match(fix.input.message, fact);
  }
  // A fix that can't fix it says why in its own reply.
  assert.match(fix.input.message, /If you can't fix it, your reply tells the person in plain words what failed/u);
  assert.match(fix.input.message, /Anything you need from the person \(an answer, an OK, a choice, a fix outside the code\) must be a numbered question in your reply\. This is the plan's one automatic fix: never report wait; the check runs again once you report the plan finished\./u);
  assert.doesNotMatch(fix.input.message, /report wait only for something outside the person/u, "the automatic fix is never told it may wait");
  // 10 Dec 2026 (an AI "fixed" a machine's overload by undoing a seven-part split): how the check runs again, plainly.
  for (const rule of [
    /The final check's parts that failed: unit tests\./u,
    /Run again with nothing changed, or with only the failing test files changed, it reruns only what failed, and every other part keeps its pass; any other change \(the app's code, a shared test helper, configuration, dependencies\) reruns every part\./u,
    /A failure the machine caused \(load, a time limit, a broken download, a part cut off\) gets no change to the code: change nothing, say why in your reply and report the plan finished: the check runs again\./u,
    /Never change how the Stack's Verification is split into parts, or what a part runs, to make the check pass: that is the person's decision\./u
  ]) assert.match(fix.input.message, rule);
  assert.equal(f.state().automaticFix, true, "the request the automatic fix started says so");
  // 14 Dec 2026: the chat showed it in the person's bubble. Nobody typed it: it is Vibe64's.
  assert.deepEqual([fix.input.turnMetadata?.actorId, fix.input.turnMetadata?.actorDisplayName], ["app", "Vibe64"]);
  assert.ok(noticeTexts(f).includes(AUTOMATIC_FIX), noticeTexts(f).join("\n"));
  await fixedOnce(f);
  assert.equal(runner.calls.whole, 2, "the check ran again, once");
  assert.equal(await readWorkPlan(f.context), null, "its pass made the plan Done");
});

// 14 Dec 2026, vibe64-control: the automatic fix found nothing to change and reported wait for "the final check to run again
// on the test machine", which only Retry runs, so the plan sat waiting. Its wait is refused; reported finished, the check
// runs again, and a second failure stops the plan with Retry.
test("a failed check's automatic fix can't wait: refused, it reports the plan finished, the check runs again, and a second failure stops with Retry", async (t) => {
  const runner = hostRunner(FAILED);
  const f = await checked(t, runner);
  assert.equal(f.sends.at(-1).input.displayMessage, FIX_IT);
  await assert.rejects(reportOutcome(f, "wait", { involved: true, waitsFor: "the final check to run again on the test machine" }),
    (error) => error.code === "vibe64_assistant_workflow_fix_rechecks" &&
      /If you changed nothing because the failure wasn't the change's \(load, a time limit, a flaky test\), say why in your reply and report the plan finished/u.test(error.message));
  assert.equal((await readPlanState(f.context)).state, "building", "the wait stopped nothing");
  assert.notEqual(f.state().outcome?.decision, "wait", "and recorded nothing");
  await fixedOnce(f);
  assert.equal(runner.calls.whole, 2, "the check ran again by itself");
  const record = await readPlanState(f.context);
  assert.deepEqual(fields(record.stopped, ["reason", "summary"]), { reason: "check-failed", summary: AFTER_ONE_FIX });
  const { current } = await readWorkPlanPage(f.context, { summary: true });
  const card = assistantNextStep({ step: current.step, planContinues: true });
  assert.deepEqual([card.primary?.label, card.secondary?.label], ["Fix it", "Retry"]);
});

// Its Review and Deslop is told "Needs you: numbered questions ...; report wait": the fix's own turn alone can't wait.
test("a failed check's automatic fix's Review and Deslop may still report wait with its Needs you questions", async (t) => {
  const f = await checked(t, hostRunner(FAILED));
  await finish(f, "handoff");
  assert.deepEqual([f.state().automaticFix, f.state().stage], [true, "review"]);
  const reported = await reportOutcome(f, "wait", { involved: true, waitsFor: "your answer to the review's question" });
  assert.equal(reported.outcome.decision, "wait");
});

const REPORTS = "The plan's final check failed again after one automatic fix, so the plan has stopped. This turn only explains: " +
  "change no files, run no fix.";
test("a check that fails again after its automatic fix stops the plan: one Senior report turn explains it in its reply; nothing else happens until Fix it or Retry", async (t) => {
  const runner = hostRunner(FAILED);
  const f = await checked(t, runner);
  await fixedOnce(f);
  const record = await readPlanState(f.context);
  assert.deepEqual(fields(record.stopped, ["reason", "summary"]), { reason: "check-failed", summary: AFTER_ONE_FIX });
  assert.equal(runner.calls.whole, 2, "exactly one automatic fix: no third check");
  assert.equal(f.sends.filter(({ input }) => input.displayMessage === FIX_IT).length, 1, "one automatic fix");
  assert.equal(f.sends.length, 5, "the plan's two turns, the fix and its Review and Deslop, then exactly one report turn");
  const report = f.sends.at(-1);
  assert.equal(report.selection.modelId, f.assignments.senior.modelId, "on Senior");
  assert.equal(report.input.displayMessage, "What failed in the final check?");
  const said = report.input.message;
  assert.ok(said.includes(REPORTS), said);
  assert.match(said, /Before treating a failing check as a defect in the code, check the environment it ran in/u);
  // What the reply says, in plain words: what failed, why, what was tried and what the person should do.
  for (const asks of [/tell the person, in plain words, in your reply: what failed \(each failing part, and the test files it named\)/u,
    /why you think it failed \(the environment or the code, and the evidence\)/u,
    /what was tried \(Vibe64 already had the AI fix it once \(Fix it\) and ran the check again, which failed again\)/u,
    /what they should do next: Retry, once an environmental cause is fixed; a decision only they can make; or a fix outside the code/u]) {
    assert.match(said, asks);
  }
  for (const fact of [/unit tests \(npm test\) exited 1/u, /tests\/form\.test\.js/u, /AssertionError: expected 400, got 200/u,
    /vibe64-helper check follow c-8/u, /Not run: browser tests/u]) {
    assert.match(said, fact);
  }
  assert.doesNotMatch(said, /Continue the authorised work/u, "not a continuation of the plan's work");
  assert.equal(f.state().workflow, false);
  assert.equal(f.state().planInvolved, false);
  // The card: its short headline and its buttons, nothing under it.
  const { current } = await readWorkPlanPage(f.context, { summary: true });
  const card = assistantNextStep({ step: current.step, planContinues: true });
  assert.deepEqual([card.headline, card.supporting, card.primary?.label, card.secondary?.label],
    [`Plan stopped: ${AFTER_ONE_FIX}`, "", "Fix it", "Retry"]);
  // Its end, a reconcile and the turn's end again start nothing: the plan stays Stopped, its record as it was.
  const before = { sends: f.sends.length, whole: runner.calls.whole };
  await f.service.afterTurn("session-1", { payload: { agentRun: { active: false, state: "completed", providerTurnId: f.state().turnId } } }, f.context);
  await f.service.reconcile("session-1", f.context);
  await f.service.afterTurn("session-1", { payload: { agentRun: { active: false, state: "completed", providerTurnId: f.state().turnId } } }, f.context);
  assert.deepEqual({ sends: f.sends.length, whole: runner.calls.whole }, before);
  assert.equal(f.state().status, "complete", "the report turn completes when it ends");
  assert.deepEqual(await readPlanState(f.context), record, "the plan stays Stopped, its record unchanged");
  assert.equal((await readWorkPlan(f.context)).status, "completed");
});

// The evidence (9 Dec 2026): during a plan's final check the person asked the AI two questions, so a message replaced
// the check's request (E81), and when the check failed its report turn was skipped: the plan stopped with a banner and
// no words in the chat. The report turn runs all the same once the person's own turn has ended.
test("the report turn explains a second failure even when a person's message replaced the check's request (E81)", async (t) => {
  const runner = hostRunner(FAILED);
  const f = await checked(t, runner);
  // The automatic fix, its Review and Deslop, then the check again, during which the person asks something.
  await finish(f, "handoff");
  await completePlan(f);
  const gate = runner.hold();
  const ending = finish(f, "complete");
  await gate.started;
  f.context.runtime.store.readConversationTail = ROUTER_TAIL;
  await f.service.send("session-1", message("m-2", "Why is the check so slow?"), f.context);
  await finish(f, "handoff", { involved: false });
  assert.deepEqual([f.state().messageId, f.state().status], ["m-2", "complete"], "the message's own turn ended");
  const sends = f.sends.length;
  gate.answer(FAILED);
  await ending;
  assert.equal((await readPlanState(f.context)).stopped.summary, AFTER_ONE_FIX);
  assert.equal(f.sends.length, sends + 1, "the report turn, and nothing else");
  const report = f.sends.at(-1);
  assert.equal(report.input.displayMessage, "What failed in the final check?");
  assert.ok(report.input.message.includes(REPORTS), report.input.message);
  assert.equal(runner.calls.whole, 2, "no second automatic fix");
});

test("the person's own Retry or Fix it gives the next failure its one automatic fix again", async (t) => {
  // Retry: the check runs again, fails, and the automatic fix follows it.
  const runner = hostRunner(FAILED);
  const f = await checked(t, runner);
  await fixedOnce(f);
  assert.equal((await readPlanState(f.context)).stopped.summary, AFTER_ONE_FIX);
  await f.service.afterTurn("session-1", end(f.state()), f.context);
  const sends = f.sends.length;
  await f.service.send("session-1", message("retry-1", "Retry the plan.", { passAction: "continue" }), f.context);
  await waitFor(() => f.sends.length > sends);
  assert.equal(runner.calls.whole, 3);
  assert.equal(f.sends.at(-1).input.displayMessage, FIX_IT, "the automatic fix, again");
  assert.equal((await readPlanState(f.context)).state, "building");
  assert.equal(f.state().automaticFix, true);

  // Fix it: the person's own fix (a request without the field), whose check fails: the automatic fix follows it.
  const g = await checked(t, hostRunner(FAILED));
  await fixedOnce(g);
  await g.service.afterTurn("session-1", end(g.state()), g.context);
  await g.service.send("session-1", message("fix-1", FIX_IT, { passAction: "fix" }), g.context);
  assert.equal(g.state().automaticFix, undefined, "the person's own Fix it");
  assert.match(g.sends.at(-1).input.message, /must be a numbered question in your reply; report wait only for something outside the person, with waitsFor\./u,
    "the person's own Fix it may wait for something outside them");
  assert.notEqual(g.sends.at(-1).input.turnMetadata?.actorId, "app", "the person's own Fix it shows as theirs");
  const personal = g.sends.length;
  await fixedOnce(g);
  assert.equal(g.sends.length, personal + 2, "its Review and Deslop, then the automatic fix");
  assert.equal(g.sends.at(-1).input.displayMessage, FIX_IT);
  assert.equal(g.state().automaticFix, true);
  assert.equal((await readPlanState(g.context)).state, "building");
});

// 11 Dec 2026, public's "general": the person asked the AI to skip the full test suite, the AI stopped the check's parts,
// and the plan stopped as "the final check couldn't run", with a turn asking the AI why. A stopped check failed nothing.
test("a check the host answers stopped stops the plan as stopped, with no fix and no report turn: Retry runs it again", async (t) => {
  const runner = hostRunner({ refusal: { reason: "stopped", fix: "" } });
  const f = await checked(t, runner);
  const { state, stopped } = await readPlanState(f.context);
  assert.deepEqual([state, ...Object.values(fields(stopped, ["reason", "summary", "stoppedIn"]))],
    ["stopped", "check-stopped", "the final check was stopped", "checking"]);
  assert.equal(stopped.message, "The plan's final check was stopped before it finished: Retry runs it again.");
  assert.equal(planStopFailed(stopped), false, "nothing failed: the calm look, Retry alone");
  assert.equal(f.sends.length, 2, "the plan's two turns: no fix, no report turn");
  assert.ok(!noticeTexts(f).includes(AUTOMATIC_FIX));
});

test("a check that couldn't run gets no automatic fix: the plan stops, and a report turn says in its reply why and what to do", async (t) => {
  const reason = "the test machine refused the check: its /dev/shm is 64 MB";
  const runner = hostRunner({ refusal: { reason, part: "unit tests", runId: "c-9" } });
  const f = await checked(t, runner);
  assert.deepEqual(fields((await readPlanState(f.context)).stopped, ["reason", "summary"]),
    { reason: "check-not-run", summary: "the final check couldn't run" });
  assert.equal(runner.calls.whole, 1);
  assert.equal(f.sends.length, 3, "the plan's two turns, then the report turn: no fix");
  assert.ok(!noticeTexts(f).includes(AUTOMATIC_FIX));
  const report = f.sends.at(-1);
  assert.equal(report.selection.modelId, f.assignments.senior.modelId, "on Senior");
  assert.equal(report.input.displayMessage, "Why couldn't the final check run?");
  const said = report.input.message;
  assert.ok(said.includes("The plan's final check couldn't run, so the plan has stopped: nothing in the code failed, and nothing was fixed. " +
    "This turn only explains: change no files, run no fix and no check."), said);
  assert.match(said, /tell the person, in plain words, in your reply: which check couldn't run and why, and what they should do/u);
  assert.match(said, new RegExp(literal(reason), "u"));
  assert.match(said, /vibe64-helper check follow c-9/u);
  // The card: its headline alone; why is the AI's to say.
  const { current } = await readWorkPlanPage(f.context, { summary: true });
  const card = assistantNextStep({ step: current.step, planContinues: true });
  assert.deepEqual([card.headline, card.supporting], ["Plan stopped: the final check couldn't run", ""]);
});

test("a full test suite the host stopped after 20 failures: the report turn says so", async (t) => {
  const f = await checked(t, hostRunner({ ...FAILED, stoppedAfterFailures: 20 }));
  await fixedOnce(f);
  assert.match(f.sends.at(-1).input.message, /The failure: Stopped after 20 failing tests: something systemic is likely\./u);
});

// The owner, 9 Dec 2026: the explanation always comes, and the state machine stays simple. A final check that stops the
// plan while the person's own answer runs owes its automatic fix (or, for a check that couldn't run, its report turn):
// Vibe64 starts nothing beside that answer, and starts it through the same path once the answer ends, once only.
test("a final check that stops the plan while the person's answer runs starts its automatic fix, or its report turn, once that answer ends", async (t) => {
  async function checkBesideAnswer(answer) {
    const runner = hostRunner(answer);
    const f = await fixture(t, { mode: "auto" }, { readyPlan: false, checkRunner: runner });
    await implement(f);
    await tickItems(f);
    await completePlan(f);
    const gate = runner.hold();
    const ending = finish(f, "complete");
    await gate.started;
    f.context.runtime.store.readConversationTail = ROUTER_TAIL;
    await f.service.send("session-1", message("m-2", "Why is the check so slow?"), f.context);
    const sends = f.sends.length;
    gate.answer(answer);
    await ending;
    assert.equal(f.sends.length, sends, "nothing beside the person's answer");
    return { f, sends };
  }
  // A failure: the automatic fix waits for the answer's end, then goes as the person's Fix it, once.
  const failing = await checkBesideAnswer(FAILED);
  assert.deepEqual(fields((await readPlanState(failing.f.context)).stopped, ["reason", "summary", "owed"]),
    { reason: "check-failed", summary: "the final check failed", owed: "fix" });
  await finish(failing.f, "handoff", { involved: false });
  await waitFor(() => failing.f.sends.length > failing.sends);
  assert.equal(failing.f.sends.length, failing.sends + 1, "the automatic fix, and nothing else");
  assert.equal(failing.f.sends.at(-1).input.displayMessage, FIX_IT);
  assert.equal(failing.f.state().automaticFix, true);
  assert.equal((await readPlanState(failing.f.context)).state, "building");
  assert.ok(noticeTexts(failing.f).includes(AUTOMATIC_FIX), noticeTexts(failing.f).join("\n"));
  const fixing = failing.f.sends.length;
  await failing.f.service.reconcile("session-1", failing.f.context);
  assert.equal(failing.f.sends.length, fixing, "once");

  // A check that couldn't run: its report turn waits for the answer's end, then explains it in its reply, once.
  const refused = await checkBesideAnswer({ refusal: { reason: "the test machine refused the check", part: "unit tests", runId: "c-9" } });
  assert.equal((await readPlanState(refused.f.context)).stopped.owed, "report");
  await finish(refused.f, "handoff", { involved: false });
  assert.equal(refused.f.sends.length, refused.sends + 1, "the report turn, and nothing else");
  assert.equal(refused.f.sends.at(-1).input.displayMessage, "Why couldn't the final check run?");
  assert.equal((await readPlanState(refused.f.context)).stopped.owed, undefined, "nothing owed any more");
  await refused.f.service.afterTurn("session-1", end(refused.f.state()), refused.f.context);
  assert.equal(refused.f.sends.length, refused.sends + 1, "the report's own end starts nothing more");
});

// A check that couldn't run gets its report turn (above); a failed one, its automatic fix. Vibe64 starts no turn of its
// own beside the person's: a message's turn that still runs as the check ends, a goal, or after their Stop.
test("no automatic fix and no report turn beside a message's turn that still runs, after a person's Stop, or with a goal running; the AI-run check's own turn is its report", async (t) => {
  // A message replaced the check's request (E81) and its turn still runs: the person is talking to the AI.
  const runner = hostRunner(FAILED);
  const f = await fixture(t, { mode: "auto" }, { readyPlan: false, checkRunner: runner });
  await implement(f);
  await tickItems(f);
  await completePlan(f);
  const gate = runner.hold();
  const ending = finish(f, "complete");
  await gate.started;
  f.context.runtime.store.readConversationTail = ROUTER_TAIL;
  await f.service.send("session-1", message("m-2", "Also rename the Save button"), f.context);
  const sends = f.sends.length;
  gate.answer(FAILED);
  await ending;
  assert.deepEqual(fields((await readPlanState(f.context)).stopped, ["reason", "summary"]),
    { reason: "check-failed", summary: "the final check failed" });
  assert.equal(f.sends.length, sends, "no automatic fix and no report turn beside the message's");
  assert.equal(f.state().messageId, "m-2");

  // The person's Stop during the check.
  const stopping = hostRunner(FAILED);
  const g = await fixture(t, { mode: "auto" }, { readyPlan: false, checkRunner: stopping });
  await implement(g);
  await tickItems(g);
  await completePlan(g);
  const held = stopping.hold();
  const ended = finish(g, "complete");
  await held.started;
  await g.service.stop("session-1", g.context);
  held.answer(FAILED);
  await ended;
  assert.equal((await readPlanState(g.context)).stopped.reason, "stop");
  assert.equal(g.sends.length, 2);

  // Without a host runner, the AI's own check turn reports: after its automatic fix, the check turn's second failure stops
  // the plan with no report turn after it.
  const h = await fixture(t, { mode: "auto" }, { readyPlan: false, checkRunner: null });
  await implementAndReview(h);
  await finish(h, "wait", { explanation: "unit tests failed." });
  await fixedOnce(h);
  await finish(h, "wait", { explanation: "unit tests still failed." });
  assert.deepEqual(fields((await readPlanState(h.context)).stopped, ["reason", "summary"]), { reason: "check-failed", summary: AFTER_ONE_FIX });
  assert.equal(h.sends.length, 6, "the plan's two turns, its check turn, the fix, its Review and Deslop and the check turn again: no report turn");

  // A goal running in the chat: Vibe64 starts no turn of its own beside it, as for the plan's Review and Deslop.
  const goalRunner = hostRunner(FAILED);
  const k = await fixture(t, { mode: "auto" }, { readyPlan: false, checkRunner: goalRunner });
  await implement(k);
  await tickItems(k);
  await completePlan(k);
  const goalHeld = goalRunner.hold();
  const goalEnded = finish(k, "complete");
  await goalHeld.started;
  k.agent.readGoal = async () => ({ status: "available", goal: { status: "active" } });
  goalHeld.answer(FAILED);
  await goalEnded;
  assert.equal((await readPlanState(k.context)).stopped.reason, "check-failed");
  assert.equal(k.sends.length, 2, "no automatic fix and no report turn beside the goal");
  assert.deepEqual([k.state().status, k.state().error, k.state().displayMessage], ["complete", undefined, undefined],
    "the check's request ended: no report turn prepared to wait for the goal");
});

test("Fix it goes back to Building, telling the AI what failed; its finished report goes through Review and Deslop to the final check again", async (t) => {
  const runner = hostRunner(FAILED, FAILED, PASSED);
  const f = await checked(t, runner);
  await fixedOnce(f);
  await f.service.send("session-1", message("fix-1", "Fix what stopped the plan.", { passAction: "fix" }), f.context);
  const sent = f.sends.at(-1);
  assert.equal(sent.selection.modelId, f.assignments.junior.modelId);
  assert.match(sent.input.message, /unit tests \(npm test\) exited 1/u);
  assert.match(sent.input.message, /AssertionError: expected 400, got 200/u);
  assert.match(sent.input.message, /vibe64-helper check follow c-8/u);
  // Item 25: the environment first, before the code.
  const environment = sent.input.message.indexOf("Before treating a failing check as a defect in the code, check the environment it ran in");
  assert.ok(environment > 0 && environment < sent.input.message.indexOf("Fix what failed"), "the environment rule comes before Fix what failed");
  assert.equal((await readPlanState(f.context)).state, "building");
  assert.equal((await readWorkPlan(f.context)).status, "active", "the fix works on the plan again");
  // The fix's finished report: its Review and Deslop again, then the final check.
  await finish(f, "handoff");
  assert.deepEqual([f.state().stage, f.state().planReview, runner.calls.whole], ["review", true, 2]);
  await completePlan(f);
  await finish(f, "complete");
  assert.equal(runner.calls.whole, 3);
  assert.equal(await readWorkPlan(f.context), null, "the check passed: Done");
});

test("Retry re-enters the state the plan stopped in: Checking runs the whole final check again", async (t) => {
  const runner = hostRunner(FAILED, FAILED, PASSED);
  // The host's runner as Vibe64 receives it (Vibe64TerminalsFeature.js): wrapped over the project's check records, in
  // the session's own source.
  const state = await mkdtemp(path.join(os.tmpdir(), "vibe64-plan-check-records-"));
  t.after(() => rm(state, { force: true, recursive: true }));
  const records = createCheckRecords({ stateRoot: async () => state, environment: async () => ({}), copiesOf: () => [] });
  const verification = ["lint", "unit tests", "browser tests"].map((label) => ({ label, argv: ["npm", "run", label.replace(" ", ":")] }));
  const f = await checked(t, createRecordedCheckRunner(runner, { records, stack: async () => ({ verification, testFiles: [] }) }), { source: true });
  await fixedOnce(f);
  // E79: the host is given the parts that passed on exactly what they check (`answered`: lint, in the first run), which
  // it doesn't run again, and the session's tree beside them.
  assert.deepEqual(runner.calls.requests.slice(0, 2).map((request) => Object.keys(request.answered)), [[], ["lint"]]);
  assert.match(runner.calls.requests[1].tree, /^[a-f0-9]{64}$/u);
  const sends = f.sends.length;
  const answer = await f.service.send("session-1", message("retry-1", "Retry the plan.", { passAction: "continue" }), f.context);
  assert.equal(answer.verification, "running");
  // The check runs after the delivery lock; wait for its end.
  for (let tries = 0; tries < 100 && await readWorkPlan(f.context); tries += 1) await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(runner.calls.whole, 3);
  assert.deepEqual(Object.keys(runner.calls.requests[2].answered), ["lint"], "the host goes on where it stopped: lint passed, unit tests run");
  assert.equal(runner.calls.requests[2].tree, runner.calls.requests[1].tree, "on the same tree");
  assert.equal(f.sends.length, sends, "no AI turn: the host ran the check");
  assert.equal(await readWorkPlan(f.context), null);
});

// E81, 8 Dec 2026 (the owner: "unless the user presses STOP, tests must continue"): a message pauses the AI's work,
// never a running check; only Stop stops a check. The message goes to the AI, the check runs to its end, and its result
// is the plan's: a pass makes it Done, a failure stops it with every failure.
test("a message while the plan checks goes to the AI and the check runs on: its pass makes the plan Done", async (t) => {
  const runner = hostRunner(PASSED);
  const f = await fixture(t, { mode: "auto" }, { readyPlan: false, checkRunner: runner });
  await implement(f);
  await tickItems(f);
  await completePlan(f);
  const gate = runner.hold();
  const ending = finish(f, "complete");
  await gate.started;
  f.context.runtime.store.readConversationTail = ROUTER_TAIL;
  const answer = await f.service.send("session-1", message("m-2", "Also rename the Save button"), f.context);
  assert.equal(answer.delivered, true);
  assert.match(f.sends.at(-1).input.message, /Also rename the Save button/u);
  // Item 9: the turn hears that the check runs on, that only Stop stops it, and what a code change does to it.
  assert.match(f.sends.at(-1).input.message, new RegExp(literal(PLAN_CHECKING_NOTE), "u"));
  assert.doesNotMatch(f.sends.at(-1).input.message, /This chat's plan is stopped/u);
  assert.equal((await readPlanState(f.context)).state, "checking", "the check goes on");
  assert.equal(runner.calls.requests[0].signal.aborted, false, "the running check is not stopped");
  // 8 Dec 2026 (Katie's plan): the bar stayed at the part running when the message came, "part 2 of 9 (lint)", for the
  // rest of the check. The bar shows the part actually running, whatever messages arrive.
  runner.calls.requests[0].onPart({ label: "database tests", index: 3, count: 9 });
  for (let tries = 0; tries < 100 && (await readPlanState(f.context))?.part?.index !== 3; tries += 1) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.deepEqual((await readPlanState(f.context)).part, { index: 3, count: 9, label: "database tests" });
  gate.answer(PASSED);
  await ending;
  assert.equal(await readWorkPlan(f.context), null, "its pass made the plan Done: archived");
  assert.equal(f.state().messageId, "m-2", "the message's own request goes on as it was");
  assert.notEqual(f.state().status, "complete", "the plan's end never ends the message's request");
});

// E81: a pass counts for the tree it ran on. Where the message's answer changed the code meanwhile, the plan pauses, and
// Resume runs what the new code needs (E79), never a Done for code the check didn't see.
test("a check that passed while a message's answer changed the code pauses the plan for Resume, never Done", async (t) => {
  const runner = hostRunner(PASSED);
  const f = await fixture(t, { mode: "auto" }, { readyPlan: false, checkRunner: runner, source: true });
  await implement(f);
  await tickItems(f);
  await completePlan(f);
  const gate = runner.hold();
  const ending = finish(f, "complete");
  await gate.started;
  f.context.runtime.store.readConversationTail = ROUTER_TAIL;
  await f.service.send("session-1", message("m-2", "Also rename the Save button"), f.context);
  await writeFile(path.join(f.source.source, "renamed.txt"), "Save is now Keep\n");
  gate.answer(PASSED);
  await ending;
  assert.deepEqual(fields((await readPlanState(f.context)).stopped, ["reason", "stoppedIn"]), { reason: "message", stoppedIn: "checking" });
  assert.match((await readPlanState(f.context)).stopped.message, /The code changed while the plan's final check ran: Resume runs it on the new code\./u);
  assert.equal((await readWorkPlan(f.context)).status, "completed", "not archived: no Done for code the check didn't see");
});

test("a check a message ran beside that fails stops the plan with its failure; Stop during a check stops it", async (t) => {
  const runner = hostRunner(FAILED);
  const f = await fixture(t, { mode: "auto" }, { readyPlan: false, checkRunner: runner });
  await implement(f);
  await tickItems(f);
  await completePlan(f);
  const gate = runner.hold();
  const ending = finish(f, "complete");
  await gate.started;
  f.context.runtime.store.readConversationTail = ROUTER_TAIL;
  await f.service.send("session-1", message("m-2", "Also rename the Save button"), f.context);
  gate.answer(FAILED);
  await ending;
  assert.deepEqual(fields((await readPlanState(f.context)).stopped, ["reason", "stoppedIn", "part"]),
    { reason: "check-failed", stoppedIn: "checking", part: "unit tests" });

  const stopping = hostRunner(PASSED);
  const g = await fixture(t, { mode: "auto" }, { readyPlan: false, checkRunner: stopping });
  await implement(g);
  await tickItems(g);
  await completePlan(g);
  const held = stopping.hold();
  const ended = finish(g, "complete");
  await held.started;
  await g.service.stop("session-1", g.context);
  assert.equal(stopping.calls.requests[0].signal.aborted, true, "Stop stops the check");
  assert.deepEqual(fields((await readPlanState(g.context)).stopped, ["reason", "stoppedIn"]), { reason: "stop", stoppedIn: "checking" });
  held.answer(PASSED);
  await ended;
  assert.equal((await readPlanState(g.context)).state, "stopped", "a check that ends after Stop changes nothing");
});

// Item 32, 8 Dec 2026 (the owner: "A plan continues when a person speaks"): a message between the plan's turns no
// longer stops the plan and goes as a request of its own (it did, until then, and only Retry went on). It joins the
// plan's next turn as accepted steering, and that turn starts as it would have.
const STEERED = (messageId, text) => new RegExp(literal(`Accepted steering: ${JSON.stringify([{ messageId, text }])}`), "u");
test("a message between the plan's turns joins its next turn: the plan builds on, and the message is no request of its own", async (t) => {
  const f = await fixture(t, { mode: "auto" }, { readyPlan: false, checkRunner: hostRunner(PASSED) });
  await implement(f);
  const sent = f.sends.length;
  const answer = await f.service.send("session-1", message("m-2", "What does item 1 change?"), f.context);
  assert.deepEqual(fields(answer, ["ok", "delivered", "messageId"]), { ok: true, delivered: true, messageId: "m-2" });
  assert.equal(f.sends.length, sent, "no turn of its own");
  assert.equal(f.receipts.get("m-2")?.text, "What does item 1 change?", "the person's message is in the chat");
  assert.equal(f.state().messageId, "request-1", "the plan's request goes on");
  assert.equal((await readPlanState(f.context)).state, "building", "the message never stops the plan");
  // The running Review and Deslop reports continue and ends: its next turn carries the message.
  await finish(f, "continue");
  assert.equal(f.sends.length, sent + 1);
  assert.match(f.sends.at(-1).input.message, STEERED("m-2", "What does item 1 change?"));
  assert.equal((await readPlanState(f.context)).state, "building");
});

// A joined message is never lost (the owner's promise): one no turn of the plan received, because the plan went to its
// host-run final check or stopped, is answered as a request of the person's own, as a message to a stopped or checking
// plan is. One a turn received is not answered again.
const ANSWER_JOINED = "Answer my message above.";
/** What Router and the turn-end check read: the turn's final reply, under the turn's own message. */
const turnTail = (f) => async () => [{ user: { messageId: f.state().followup?.messageId || f.state().messageId, text: "Please propose validation." },
  assistant: { text: "Add the agreed required-field rule." }, messages: [{ role: "assistant", text: "Add the agreed required-field rule." }] }];
const waitFor = async (check) => { for (let tries = 0; tries < 200 && !await check(); tries += 1) await new Promise((resolve) => setTimeout(resolve, 10)); };
test("a joined message no turn received is answered as the person's own request: when the plan goes to its host check, or stops", async (t) => {
  // The Review and Deslop reports complete, the message arrives before its end is decided, and the host check follows.
  const runner = hostRunner(PASSED);
  const f = await fixture(t, { mode: "auto" }, { readyPlan: false, checkRunner: runner });
  await implement(f);
  await tickItems(f);
  await completePlan(f);
  await reportOutcome(f, "complete", { involved: true });
  const gate = runner.hold();
  await f.service.send("session-1", message("m-2", "Also rename the Save button"), f.context);
  f.context.runtime.store.readConversationTail = turnTail(f);
  const ending = f.service.afterTurn("session-1", end(f.state()), f.context);
  await gate.started;
  await waitFor(() => f.sends.at(-1).input.displayMessage === ANSWER_JOINED);
  assert.equal(f.sends.at(-1).input.displayMessage, ANSWER_JOINED);
  assert.match(f.sends.at(-1).input.message, /Also rename the Save button/u);
  assert.match(f.sends.at(-1).input.message, new RegExp(literal(PLAN_CHECKING_NOTE), "u"));
  assert.equal(runner.calls.requests[0].signal.aborted, false, "the check runs on");
  gate.answer(PASSED);
  await ending;
  assert.equal(await readWorkPlan(f.context), null, "the check's pass made the plan Done");

  // The implementing turn ends without reporting: the plan stops, and the message is answered.
  const g = await fixture(t, { mode: "auto" }, { readyPlan: false, checkRunner: hostRunner(PASSED) });
  await publishPlanFixture(g.context, planWith().replace("- [x] Required", "- [ ] Required"));
  const { revision } = await readWorkPlan(g.context);
  await g.service.send("session-1", message("request-1", "Implement the saved plan.", { planRevision: revision }), g.context);
  await g.service.send("session-1", message("m-3", "Also rename the Save button"), g.context);
  g.context.runtime.store.readConversationTail = turnTail(g);
  await g.service.afterTurn("session-1", end(g.state()), g.context);
  assert.equal((await readPlanState(g.context)).stopped.reason, "ended");
  assert.equal(g.sends.at(-1).input.displayMessage, ANSWER_JOINED);
  assert.match(g.sends.at(-1).input.message, /This chat's plan is stopped/u);
  assert.match(g.sends.at(-1).input.message, /Also rename the Save button/u);
});

test("a joined message the plan's next turn received is not answered again when the plan later stops", async (t) => {
  const f = await fixture(t, { mode: "auto" }, { readyPlan: false, checkRunner: hostRunner(PASSED) });
  await implement(f);
  await f.service.send("session-1", message("m-2", "What does item 1 change?"), f.context);
  await finish(f, "continue");
  assert.match(f.sends.at(-1).input.message, STEERED("m-2", "What does item 1 change?"));
  const sent = f.sends.length;
  // That turn ends without reporting: the plan stops, and nothing is sent for the message it received.
  f.context.runtime.store.readConversationTail = turnTail(f);
  await f.service.afterTurn("session-1", end(f.state()), f.context);
  assert.equal((await readPlanState(f.context)).stopped.reason, "ended");
  assert.equal(f.sends.length, sent);
});

test("a message with attachments can't join the plan's next turn: it is refused unsent, the plan building on", async (t) => {
  const f = await fixture(t, { mode: "auto" }, { readyPlan: false, checkRunner: hostRunner(PASSED) });
  await implement(f);
  await assert.rejects(f.service.send("session-1", message("m-2", "Like this", { attachmentIds: ["upload-1"] }), f.context),
    (error) => error.code === "vibe64_assistant_routing_attachments_plan_between_turns" && error.delivery === "not-sent");
  assert.equal(f.state().messageId, "request-1");
  assert.equal((await readPlanState(f.context)).state, "building");
});

test("a hand-over to Senior that couldn't start ends its request saying why; the next message is a request of its own", async (t) => {
  const f = await fixture(t, { mode: "auto" }, { readyPlan: false, checkRunner: hostRunner(PASSED) });
  await publishPlanFixture(f.context, planWith().replace("- [x] Required", "- [ ] Required"));
  const { revision } = await readWorkPlan(f.context);
  await f.service.send("session-1", message("request-1", "Implement the saved plan.", { planRevision: revision }), f.context);
  const { turnId } = f.state();
  const native = f.agent.sessionState;
  f.agent.sessionState = async () => ({ turn: { active: true, id: turnId } });
  await f.service.handPlanToSenior("session-1", { messageId: "request-1", turnId, operation: "write" }, f.context);
  // Senior's turn can't start: another turn runs when Junior's ends.
  f.agent.sessionState = async () => ({ turn: { active: true, id: "someone-elses-turn" } });
  await f.service.afterTurn("session-1", end(f.state()), f.context);
  f.agent.sessionState = native;
  assert.deepEqual(fields(f.state(), ["status", "delivery", "stage", "resumeImplementation"]),
    { status: "complete", delivery: "pending", stage: "planning", resumeImplementation: true });
  assert.equal(f.state().error, "Wait for the current turn to finish before sending a new request.", "it says why it ended");
  assert.equal(assistantNextStep({ request: f.state() }).primary, null, "nothing continues it");
  const sent = f.sends.length;
  f.context.runtime.store.readConversationTail = ROUTER_TAIL;
  await f.service.send("session-1", message("m-2", "Also keep the old label."), f.context);
  assert.equal(f.sends.length, sent + 1, "the message reached the AI");
  assert.notEqual(f.sends.at(-1).input.displayMessage, "Senior changes the plan.", "the hand-over that couldn't start never runs");
  assert.match(f.sends.at(-1).input.message, /Also keep the old label\./u);
  assert.deepEqual(fields(f.state(), ["messageId", "status", "planInvolved"]), { messageId: "m-2", status: "working", planInvolved: false });
  // The plan the hand-over came from pauses at the message: its Retry goes on.
  assert.equal((await readPlanState(f.context)).stopped.reason, "message");
});

test("the person's Stop stops the plan; the AI asking something, or two turns without progress, stop it too", async (t) => {
  const f = await fixture(t, { mode: "auto" }, { readyPlan: false, checkRunner: hostRunner(PASSED) });
  await implement(f);
  await f.service.stop("session-1", f.context);
  assert.deepEqual(fields((await readPlanState(f.context)).stopped, ["reason", "summary", "stoppedIn"]),
    { reason: "stop", summary: "you pressed Stop", stoppedIn: "building" });

  const g = await fixture(t, { mode: "auto" }, { readyPlan: false, checkRunner: hostRunner(PASSED) });
  await implement(g);
  await finish(g, "continue", { progress: false });
  assert.equal((await readPlanState(g.context)).state, "building", "one turn without progress goes on");
  await finish(g, "continue", { progress: false });
  assert.deepEqual(fields((await readPlanState(g.context)).stopped, ["reason", "summary"]), { reason: "stalled", summary: "2 turns without progress" });
});

// Where the AI needs the person, the plan stops, and their reply, then Retry, carries it on (the owner, 11 Dec 2026: "if
// keeping the structure simple means answering and then clicking a button, be it. But it should say 'retry'"). This
// retires item 33 (8 Dec 2026), where the answer carried the plan on by itself: a stopped plan has one way on. Anything
// the AI needs from the person (an answer, an OK, a choice) is a numbered question, which stops it needing their answer.
const ASKED = "[1] Should a blank surname be refused too?\nPossible answers:\n- Yes\n- No";
const NEEDS_ANSWER = { reason: "question", summary: "the AI needs your answer: reply, then press Retry" };
async function askAtTurnEnd(f) {
  f.context.runtime.store.readConversationTail = async () => [{ user: { messageId: f.state().followup?.messageId || f.state().messageId,
    text: "Execute the plan" }, messages: [{ role: "assistant", text: ASKED }] }];
  await f.service.afterTurn("session-1", end(f.state()), f.context);
  const stopped = (await readPlanState(f.context)).stopped;
  assert.deepEqual(fields(stopped, ["reason", "summary"]), NEEDS_ANSWER);
  assert.deepEqual(sessionWaitsForPerson({ status: "active", planStopped: stopped }),
    { needsPerson: true, waitsFor: `Plan stopped: ${NEEDS_ANSWER.summary}` }, "a question needs the person");
}
test("the AI's question stops the plan needing the person's answer, asked in Auto or with a wait report in Senior's chat, and Retry goes on", async (t) => {
  // Asked in Junior's implementation.
  const f = await fixture(t, { mode: "auto" }, { readyPlan: false, checkRunner: hostRunner(PASSED) });
  await publishPlanFixture(f.context, planWith().replace("- [x] Required", "- [ ] Required"));
  const { revision } = await readWorkPlan(f.context);
  await f.service.send("session-1", message("request-1", "Implement the saved plan.", { planRevision: revision }), f.context);
  await askAtTurnEnd(f);
  const card = assistantNextStep({ step: (await readWorkPlanPage(f.context, { summary: true })).current.step, planContinues: true });
  assert.deepEqual([card.headline, card.primary?.label], ["Plan stopped: the AI needs your answer: reply, then press Retry", "Retry"]);
  // The answer is a request of its own: the plan stays stopped, and the AI hears to tell the person to press Retry.
  f.context.runtime.store.readConversationTail = ROUTER_TAIL;
  await f.service.send("session-1", message("answer-1", "Yes"), f.context);
  assert.equal((await readPlanState(f.context)).state, "stopped", "the answer alone never carries the plan on");
  assert.equal(f.state().messageId, "answer-1");
  assert.match(f.sends.at(-1).input.message, /tell them to press Retry above the message box to carry the plan on/u);
  await f.service.afterTurn("session-1", end(f.state()), f.context);
  // Retry carries it on.
  await f.service.send("session-1", message("retry-1", "Retry the plan.", { passAction: "continue" }), f.context);
  assert.equal((await readPlanState(f.context)).state, "building");
  assert.match(f.sends.at(-1).input.message, /The person resumed the plan where it stopped; nothing failed\. Continue implementing the plan/u);

  // The person's OK in Senior's direct chat (sas geoff, 11 Dec 2026: a "wait" for the person's OK on AWS changes stopped the
  // plan as "ended"): anything the AI needs from the person is a numbered question, whatever outcome it reports, so the
  // plan stops needing their answer, and the session shows it needs them.
  const g = await fixture(t, { mode: "senior" }, { readyPlan: false, checkRunner: hostRunner(PASSED) });
  await publishPlanFixture(g.context, planWith().replace("- [x] Required", "- [ ] Required"));
  await g.service.send("session-1", message("request-2", "Build the plan."), g.context);
  await startPlan(g);
  await reportOutcome(g, "wait", { involved: true, explanation: "Items 5 and 7 wait for your OK on the AWS changes.",
    waitsFor: "your OK on the AWS changes" });
  g.context.runtime.store.readConversationTail = async () => [{ user: { messageId: g.state().messageId, text: "Build the plan." },
    messages: [{ role: "assistant", text: "[1] May I apply the AWS changes for items 5 and 7?\nPossible answers:\n- Yes\n- No" }] }];
  await g.service.afterTurn("session-1", end(g.state()), g.context);
  const stopped = (await readPlanState(g.context)).stopped;
  assert.deepEqual(fields(stopped, ["reason", "summary"]), NEEDS_ANSWER);
  assert.equal(sessionWaitsForPerson({ status: "active", planStopped: stopped }).needsPerson, true);
});

// A plan whose AI waits for something outside the chat (another session's commit, a deploy, a test machine, a release,
// a person outside the chat) says what, in the AI's own words from its wait report, never "the AI needs your answer"
// when nothing was asked (14 Dec 2026: "nobody is asking questions?"), and needs nothing of the person: the next message
// the session receives, another session's or the person's, carries it on as its next turn, as Retry would (the owner:
// "It's insane that it asks me to retry"). A wait report that doesn't say what it waits for is refused.
const PLAN_WAIT_GOES_ON = "The next message carries the plan on, yours or another session's.";
test("a plan whose AI waits for something outside the chat says what, in the AI's words, and the next message carries it on", async (t) => {
  const explanation = "Nothing is needed from the person: item 1 waits for it.";
  for (const [index, waitsFor] of ["the shop session to commit its recordings and message back", "the staging deploy to finish"].entries()) {
    const f = await fixture(t, { mode: "auto" }, { readyPlan: false, checkRunner: hostRunner(PASSED) });
    await publishPlanFixture(f.context, planWith().replace("- [x] Required", "- [ ] Required"));
    const { revision } = await readWorkPlan(f.context);
    await f.service.send("session-1", message("request-1", "Implement the saved plan.", { planRevision: revision }), f.context);
    if (index === 0) {
      // A wait that names nothing, or more than one line, is refused, saying what a wait gives; only a wait takes waitsFor.
      for (const unnamed of [undefined, " ", "the shop session\nand the deploy"]) {
        await assert.rejects(reportOutcome(f, "wait", { involved: true, explanation, waitsFor: unnamed }),
          { code: "vibe64_assistant_workflow_wait_unnamed", message: /waitsFor/u }, JSON.stringify(unnamed));
      }
      await assert.rejects(reportOutcome(f, "continue", { involved: true, waitsFor }), { code: "vibe64_assistant_workflow_wait_unnamed" });
    }
    await finish(f, "wait", { explanation, waitsFor });
    const stopped = (await readPlanState(f.context)).stopped;
    assert.deepEqual(fields(stopped, ["reason", "summary", "message"]), { reason: "wait", summary: waitsFor, message: explanation });
    const line = `Waiting for: ${waitsFor}`;
    const card = assistantNextStep({ step: (await readWorkPlanPage(f.context, { summary: true })).current.step, planContinues: true });
    assert.deepEqual([card.headline, card.supporting, card.primary, card.secondary], [line, PLAN_WAIT_GOES_ON, null, null]);
    assert.deepEqual(sessionWaitsForPerson({ status: "active", planStopped: stopped }), { needsPerson: false, waitsFor: line });
    // The next message carries it on as its next turn: another session's after its commit, the person's after the deploy.
    f.context.runtime.store.readConversationTail = ROUTER_TAIL;
    const next = index === 0 ? projectMessage("pm-1", "Recordings committed at abc123.") : message("deployed-1", "The staging deploy finished.");
    await f.service.send("session-1", next, f.context);
    assert.equal((await readPlanState(f.context)).state, "building", "the plan builds again");
    assert.deepEqual(fields(f.state(), ["messageId", "stage", "planInvolved"]), { messageId: next.messageId, stage: "implementation", planInvolved: true });
    const sent = f.sends.at(-1).input;
    assert.match(sent.message, new RegExp(`this chat's plan was waiting for ${literal(waitsFor)}; the message below carries it on` +
      `[\\s\\S]*${literal(next.displayMessage || next.message)}[\\s\\S]*Continue implementing the plan`, "u"));
    assert.doesNotMatch(sent.message, new RegExp(literal(PROJECT_MESSAGE_NOTE), "u"), "it is the plan's turn, not a request of its own");
    assert.equal(sent.displayMessage, next.displayMessage || next.message, "the chat shows the message as sent");
  }
});

// Every other stop keeps its one way on: a message at a plan stopped on the AI's question or a failed final check, the
// person's or another session's, is a request of its own, and only Retry or Fix it carries the plan on.
test("a message at a plan stopped on a question or a failed check is a request of its own: only Retry or Fix it carries the plan on", async (t) => {
  const asked = await fixture(t, { mode: "auto" }, { readyPlan: false, checkRunner: hostRunner(PASSED) });
  await publishPlanFixture(asked.context, planWith().replace("- [x] Required", "- [ ] Required"));
  const { revision } = await readWorkPlan(asked.context);
  await asked.service.send("session-1", message("request-1", "Implement the saved plan.", { planRevision: revision }), asked.context);
  await askAtTurnEnd(asked);
  const failed = await checked(t, hostRunner(FAILED));
  await fixedOnce(failed);
  // Its report turn, which explains the failure, ends.
  await failed.service.afterTurn("session-1", end(failed.state()), failed.context);
  for (const f of [asked, failed]) {
    const stopped = await readPlanState(f.context);
    assert.equal(sessionWaitsForPerson({ status: "active", planStopped: stopped.stopped }).needsPerson, true, stopped.stopped.reason);
    f.context.runtime.store.readConversationTail = ROUTER_TAIL;
    for (const next of [projectMessage("pm-1", "Recordings committed at abc123."), message("person-1", "Anything new?")]) {
      await f.service.send("session-1", next, f.context);
      assert.deepEqual(await readPlanState(f.context), stopped, `${stopped.stopped.reason}: the plan stays as it stopped`);
      assert.equal(f.state().planInvolved, false, `${stopped.stopped.reason}: a request of its own`);
      await f.service.afterTurn("session-1", end(f.state()), f.context);
    }
  }
});

test("where the AI that needs the person had completed the plan, the reply is its own request and Retry runs the final check", async (t) => {
  const runner = hostRunner(PASSED);
  const f = await fixture(t, { mode: "auto" }, { readyPlan: false, checkRunner: runner });
  await implement(f);
  await tickItems(f);
  await completePlan(f);
  await reportOutcome(f, "complete", { involved: true });
  // The Review and Deslop completed the plan, then asked something.
  await askAtTurnEnd(f);
  f.context.runtime.store.readConversationTail = ROUTER_TAIL;
  await f.service.send("session-1", message("answer-1", "Yes"), f.context);
  assert.equal((await readPlanState(f.context)).state, "stopped");
  assert.equal(runner.calls.whole, 0, "no check runs on the answer");
  await f.service.afterTurn("session-1", end(f.state()), f.context);
  const gate = runner.hold();
  await f.service.send("session-1", message("retry-1", "Retry the plan.", { passAction: "continue" }), f.context);
  await gate.started;
  gate.answer(PASSED);
  await f.service.close();
  assert.equal(await readWorkPlan(f.context), null, "the check's pass made the plan Done");
});

// A stopped plan offers Retry alone where nothing failed for the AI to fix (assistantNextStep.js), so the one message
// an interruption stops it with names Retry, never the chat's Continue (7 Dec 2026).
test("a plan turn the AI's error or a lost connection ends stops the plan, its one message naming Retry", async (t) => {
  for (const [error, message] of [
    ["", "The AI stopped with an error. Choose Retry to try again."],
    ["The connection to Codex was lost.", "The connection to the AI was lost: The connection to Codex was lost. Choose Retry to try again."],
    ["Not logged in · Please run /login", "The AI account needs signing in again: Not logged in · Please run /login. Sign in to it again in AI Accounts, then choose Retry."]
  ]) {
    const f = await fixture(t, { mode: "auto" }, { readyPlan: false, checkRunner: hostRunner(PASSED) });
    await implement(f);
    const sends = f.sends.length;
    await f.service.afterTurn("session-1", { payload: { agentRun: { active: false, state: "failed", error, providerTurnId: f.state().turnId } } }, f.context);
    const { state, stopped } = await readPlanState(f.context);
    assert.deepEqual([state, stopped.reason, stopped.stoppedIn, stopped.message], ["stopped", "interrupted", "building", message], error);
    assert.equal(f.sends.length, sends, "nothing goes on by itself");
  }
});

test("no step limit: Building chains the AI's own continue turns for as long as they make progress", async (t) => {
  const f = await fixture(t, { mode: "auto" }, { readyPlan: false, checkRunner: hostRunner(PASSED) });
  await implement(f);
  for (let turn = 0; turn < 10; turn += 1) await finish(f, "continue");
  assert.equal(f.sends.length, 12);
  assert.equal(f.state().status, "working");
  assert.equal((await readPlanState(f.context)).state, "building");
});

test("without a host runner, one AI turn runs the final check in Checking; its failure gets the automatic fix, and a second stops the plan with its report", async (t) => {
  const f = await fixture(t, { mode: "auto" }, { readyPlan: false, checkRunner: null });
  await implementAndReview(f);
  assert.equal((await readPlanState(f.context)).state, "checking");
  assert.match(f.sends.at(-1).input.message, /final check/u);
  await finish(f, "wait", { explanation: "unit tests failed: tests/form.test.js rejects a blank name (expected 400, got 200)." });
  // The automatic Fix it, told what the check turn reported.
  assert.equal((await readPlanState(f.context)).state, "building");
  assert.equal(f.sends.at(-1).input.displayMessage, FIX_IT);
  assert.match(f.sends.at(-1).input.message, /expected 400, got 200/u);
  await fixedOnce(f);
  assert.equal((await readPlanState(f.context)).state, "checking", "the check turn runs again");
  await finish(f, "wait", { explanation: "unit tests still fail: tests/form.test.js rejects a blank name (expected 400, got 200)." });
  const { stopped } = await readPlanState(f.context);
  assert.deepEqual(fields(stopped, ["reason", "stoppedIn", "summary"]), { reason: "check-failed", stoppedIn: "checking", summary: AFTER_ONE_FIX });
  assert.match(stopped.message, /still fail/u);
  assert.equal((await readWorkPlan(f.context)).status, "completed");
});

test("without a host runner, the AI turn's pass finishes the plan", async (t) => {
  const f = await fixture(t, { mode: "auto" }, { readyPlan: false, checkRunner: null });
  await implementAndReview(f);
  await finish(f, "complete", { explanation: "lint and unit tests passed." });
  assert.equal(await readWorkPlan(f.context), null);
});

test("an earlier editor's failed Verification record loads as Stopped in Checking", async (t) => {
  const f = await fixture(t, { mode: "auto" }, { readyPlan: false, checkRunner: hostRunner(PASSED) });
  await implement(f);
  const folder = path.dirname(__testables.workPlanPath(f.context));
  await mkdir(folder, { recursive: true });
  // An earlier editor kept no plan state: only how the plan's Verification went.
  await rm(path.join(folder, "state.json"), { force: true });
  await writeFile(path.join(folder, "verification.json"), JSON.stringify({ schemaVersion: 1, status: "failed", verification: {
    status: "failed", run: { command: "npm run verify", exit: 1, runId: "whole-1" },
    failed: [{ item: 1, title: "Required-name validation", files: ["tests/form.test.js"], failing: ["tests/form.test.js"] }] } }));
  const { state, stopped } = await readPlanState(f.context);
  assert.equal(state, "stopped");
  assert.deepEqual(fields(stopped, ["reason", "stoppedIn", "checkId", "log"]),
    { reason: "check-failed", stoppedIn: "checking", checkId: "whole-1", log: "vibe64-helper check follow whole-1" });
  assert.match(stopped.message, /tests\/form\.test\.js/u);
});

// Coordinator's decision, 7 Dec 2026: only an orderly restart (a planned stop or an update) keeps the plan's state; a
// crash is a failure like any other, and a check that crashed the editor never reruns itself in a loop.
for (const [cause, reruns] of [["restart", true], ["update", true], ["crash", false]]) {
  test(`after ${cause === "crash" ? "a crash" : `an orderly ${cause}`}, a plan that was Checking ${reruns ? "runs its whole final check again" : "stops, and nothing runs until Retry"}`, async (t) => {
    const runner = hostRunner(PASSED);
    const f = await fixture(t, { mode: "auto" }, { readyPlan: false, checkRunner: runner, serverRun: { ...NO_SERVER_RUN, id: "run-1" } });
    await implement(f);
    await tickItems(f);
    await completePlan(f);
    // The editor stops while the check runs: the next one finds the plan Checking.
    const gate = runner.hold();
    const ending = finish(f, "complete");
    await gate.started;
    const next = f.restart({ serverRun: { ...NO_SERVER_RUN, id: "run-2", endOf: async (id) => id === "run-1" ? { cause, at: "2026-12-07T09:00:00.000Z" } : null } });
    await next.reconcile("session-1", f.context);
    if (reruns) {
      // Reconcile never waits for the check it started: the check's end comes on its own.
      await waitFor(async () => await readWorkPlan(f.context) === null);
      assert.equal(runner.calls.whole, 2);
      assert.equal(await readWorkPlan(f.context), null, "the check that ran again passed: Done");
    } else {
      assert.equal(runner.calls.whole, 1, "no rerun after a crash");
      assert.deepEqual(fields((await readPlanState(f.context)).stopped, ["reason", "stoppedIn"]), { reason: "interrupted", stoppedIn: "checking" });
      await next.reconcile("session-1", f.context);
      assert.equal(runner.calls.whole, 1, "nothing runs until Retry");
    }
    gate.answer(PASSED);
    await ending;
  });
}

// Replaces the paused-plan carry-over (planPaused, 1 Dec 2026): the Stopped record beside the plan is what keeps it.
test("after the person's Stop, a message is answered as its own request: the plan stays stopped until Retry", async (t) => {
  const f = await fixture(t, { mode: "auto" }, { readyPlan: false, checkRunner: hostRunner(PASSED) });
  await implement(f);
  await f.service.stop("session-1", f.context);
  f.context.runtime.store.readConversationTail = ROUTER_TAIL;
  await f.service.send("session-1", message("m-2", "Why did the header change?"), f.context);
  const sent = f.sends.at(-1).input.message;
  // Item 27: the note lets the AI talk about anything; it names Retry and Fix it only for a person who asks to go on.
  assert.match(sent, /This chat's plan is stopped, and your reply doesn't change that\. Answer the message below as a request of its own/u);
  assert.match(sent, /Don't steer your reply back to the plan: only if the person asks to go on with it, tell them to choose Retry or Fix it above the message box\./u);
  assert.equal(sent.match(/Retry or Fix it/gu).length, 1, "Retry and Fix it are named once, for a person who asks to go on");
  assert.doesNotMatch(sent, /The plan's final check is running in the background/u, "a stopped plan's note only");
  assert.match(sent, /Why did the header change\?/u);
  // Its report naming the plan's revisions is refused, saying the plan is stopped (whs2, 10 Dec 2026: answered ok, it
  // moved nothing and the AI said the plan went on); its report of its own request finishes it.
  await assert.rejects(reportOutcome(f, "handoff", { involved: true }), { code: "vibe64_assistant_workflow_plan_stopped" });
  await finish(f, "handoff", { involved: false });
  assert.equal(f.state().planInvolved, false);
  assert.equal((await readPlanState(f.context)).stopped.reason, "stop");
  assert.equal(f.sends.filter(({ input }) => input.displayMessage === "Senior reviews and deslops the plan's changes.").length, 1,
    "only the Review and Deslop the plan had started");
});

// Review findings on the simple plan machine (7 Dec 2026), each the way a plan got stuck or a message was refused.

test("Retry at Checking answers at once; a message while that check runs reaches the AI, and the check runs on (E81)", async (t) => {
  const runner = hostRunner(FAILED, FAILED, PASSED);
  const f = await checked(t, runner);
  await fixedOnce(f);
  f.context.runtime.store.readConversationTail = ROUTER_TAIL;
  const gate = runner.hold();
  const retried = f.service.send("session-1", message("retry-1", "Retry the plan.", { passAction: "continue" }), f.context);
  await gate.started;
  // The check runs for as long as the Verification takes: the Retry never waits for it.
  const answer = await Promise.race([retried, new Promise((resolve) => setTimeout(() => resolve("still waiting"), 2000))]);
  assert.equal(answer?.verification, "running", "the Retry answers while its check runs");
  // A second Retry while the check runs starts nothing, and says the plan waits on background commands (item 11).
  await assert.rejects(f.service.send("session-1", message("retry-2", "Retry the plan.", { passAction: "continue" }), f.context),
    (error) => error.code === "vibe64_assistant_routing_plan_running" &&
      error.message === "The plan is waiting on background commands (its full test suite): Retry goes on once it stops.");
  const sent = await f.service.send("session-1", message("m-2", "Also rename the Save button"), f.context);
  assert.equal(sent.delivered, true, "never refused while the check runs");
  assert.match(f.sends.at(-1).input.message, /Also rename the Save button/u);
  assert.equal((await readPlanState(f.context)).state, "checking", "the check goes on");
  assert.equal(runner.calls.requests[2].signal.aborted, false, "the running check is not stopped");
  gate.answer(PASSED);
  // Routing's close waits for the check's end, as the server's own shutdown does.
  await f.service.close();
  assert.equal(await readWorkPlan(f.context), null, "its pass made the plan Done");
});

test("an earlier editor's Verification of a plan its Review and Deslop never completed goes to that review after the update, never Done", async (t) => {
  // The host ran it: the next server finds the request checking a plan still active.
  const runner = hostRunner(PASSED);
  const f = await fixture(t, { mode: "auto" }, { readyPlan: false, checkRunner: runner, serverRun: { ...NO_SERVER_RUN, id: "run-1" } });
  await publishPlanFixture(f.context, planWith());
  const { revision } = await readWorkPlan(f.context);
  await f.service.send("session-1", message("request-1", "Implement the saved plan.", { planRevision: revision }), f.context);
  const statePath = path.join(path.dirname(__testables.workPlanPath(f.context)), "state.json");
  f.metadata.assistant_routing_request = JSON.stringify({ ...f.state(), serverRunId: "run-1",
    planVerification: { status: "running", startedAt: "2026-12-06T09:00:00.000Z" } });
  await rm(statePath, { force: true });
  const next = f.restart({ serverRun: { ...NO_SERVER_RUN, id: "run-2", endOf: async () => ({ cause: "update", at: "2026-12-07T09:00:00.000Z" }) } });
  await next.reconcile("session-1", f.context);
  assert.equal(runner.calls.whole, 0, "no check of code its review hasn't seen");
  assert.equal((await readWorkPlan(f.context))?.status, "active", "the plan is not archived");
  assert.deepEqual([f.state().stage, f.state().planReview, f.state().planVerification], ["review", true, undefined]);
  assert.equal(f.sends.at(-1).input.displayMessage, "Senior reviews and deslops the plan's changes.");
  assert.equal((await readPlanState(f.context)).state, "building");

  // An AI turn ran it (a host without a runner): its pass goes to the review too. The plan's state says Checking, as
  // every editor since 8 Dec 2026 writes it: whether the turn works the plan is the plan's state's to say (worksPlan,
  // 11 Dec 2026), and no reader is kept for data from before it (the owner, 10 Dec 2026: no shims, no past).
  const g = await fixture(t, { mode: "auto" }, { readyPlan: false, checkRunner: null });
  await publishPlanFixture(g.context, planWith());
  await g.service.send("session-1", message("request-1", "Implement the saved plan.", { planRevision: (await readWorkPlan(g.context)).revision }), g.context);
  g.metadata.assistant_routing_request = JSON.stringify({ ...g.state(), wholeChecks: { status: "run" } });
  await writePlanState(g.context, { state: "checking", at: "2026-12-07T09:00:00.000Z" });
  await finish(g, "complete", { explanation: "lint and unit tests passed." });
  assert.equal((await readWorkPlan(g.context))?.status, "active", "the plan is not archived");
  assert.deepEqual([g.state().stage, g.state().planReview, g.state().wholeChecks], ["review", true, undefined]);
  assert.equal(g.sends.at(-1).input.displayMessage, "Senior reviews and deslops the plan's changes.");
});

// Item 32: a message while Senior changes the plan being built joins Senior's next turn too; the plan builds on.
test("a message while Senior changes the plan being built joins the next turn: the plan builds on", async (t) => {
  const f = await fixture(t, { mode: "auto" }, { readyPlan: false, checkRunner: hostRunner(PASSED) });
  await publishPlanFixture(f.context, planWith().replace("- [x] Required", "- [ ] Required"));
  const { revision } = await readWorkPlan(f.context);
  await f.service.send("session-1", message("request-1", "Implement the saved plan.", { planRevision: revision }), f.context);
  // Junior's turn hands a plan change to Senior: once it ends, Senior's planning turn runs, to resume the implementation.
  const { turnId } = f.state();
  const native = f.agent.sessionState;
  f.agent.sessionState = async () => ({ turn: { active: true, id: turnId } });
  await f.service.handPlanToSenior("session-1", { messageId: "request-1", turnId, operation: "write" }, f.context);
  f.agent.sessionState = native;
  await f.service.afterTurn("session-1", end(f.state()), f.context);
  assert.deepEqual([f.state().stage, f.state().resumeImplementation], ["planning", true]);
  const sent = f.sends.length;
  await f.service.send("session-1", message("m-2", "Actually, keep the old label."), f.context);
  assert.equal(f.sends.length, sent, "no turn of its own");
  assert.deepEqual([f.state().messageId, f.state().steering.map(({ messageId }) => messageId)], ["request-1", ["m-2"]]);
  assert.equal((await readPlanState(f.context)).state, "building");
});

// Item 34, 8 Dec 2026 (the owner: "it would be BETTER if the role changed to senior"): asked mid-build to change the
// plan, Junior's turn hands it to Senior (vibe64-helper plan handoff), Senior changes the plan in its own turn, and the
// implementation resumes by itself. The person's steer stopped the plan first until items 31 and 32, so Senior's
// planning turn ran and nothing resumed the build.
test("a steer asking to change the plan mid-build goes Junior → Senior → Junior by the hand-over, the plan Building throughout", async (t) => {
  const f = await fixture(t, { mode: "auto" }, { readyPlan: false, checkRunner: hostRunner(PASSED) });
  await publishPlanFixture(f.context, planWith().replace("- [x] Required", "- [ ] Required"));
  const { revision } = await readWorkPlan(f.context);
  await f.service.send("session-1", message("request-1", "Implement the saved plan.", { planRevision: revision }), f.context);
  const { turnId } = f.state();
  const native = f.agent.sessionState;
  f.agent.sessionState = async () => ({ turn: { active: true, id: turnId } });
  await f.service.send("session-1", { messageId: "steer-1", message: "Also add a surname check to the plan.", submissionKind: "steer" }, f.context);
  // Junior may not change the plan's scope: its turn hands the change to Senior.
  await f.service.handPlanToSenior("session-1", { messageId: "request-1", turnId, operation: "write" }, f.context);
  f.agent.sessionState = native;
  assert.equal((await readPlanState(f.context)).state, "building");
  await f.service.afterTurn("session-1", end(f.state()), f.context);
  assert.deepEqual(fields(f.state(), ["stage", "resolvedMode", "resumeImplementation"]), { stage: "planning", resolvedMode: "senior", resumeImplementation: true });
  assert.equal(f.sends.at(-1).input.displayMessage, "Senior changes the plan.");
  assert.match(f.sends.at(-1).input.message, STEERED("steer-1", "Also add a surname check to the plan."));
  assert.equal((await readPlanState(f.context)).state, "building");
  // Senior changes the plan in its own turn and reports handoff: Junior's implementation resumes by itself.
  await writePlan(f, (text) => text.replace("- [ ] Required-name validation", "- [ ] Required-name validation\n- [ ] Blank surname"), "senior");
  const sent = f.sends.length;
  await finish(f, "handoff");
  assert.equal(f.sends.length, sent + 1, "the implementation resumed by itself");
  assert.deepEqual(fields(f.state(), ["stage", "resolvedMode", "resumeImplementation"]), { stage: "implementation", resolvedMode: "junior", resumeImplementation: undefined });
  assert.match(f.sends.at(-1).input.message, /Senior has changed it, so read it again and work its remaining items/u);
  assert.equal(f.sends.at(-1).selection.modelId, f.assignments.junior.modelId);
  assert.equal((await readPlanState(f.context)).state, "building");
});

test("an error ending the final check stops the plan, saying why: it never stays Checking with nothing running", async (t) => {
  const f = await fixture(t, { mode: "auto" }, { readyPlan: false, checkRunner: hostRunner(PASSED) });
  await implement(f);
  await tickItems(f);
  await completePlan(f);
  const { store } = f.context.runtime;
  const write = store.writeConversationSystemMessage;
  store.writeConversationSystemMessage = async (id, value) => {
    if (value.messageId.startsWith("assistant-plan-check-passed:")) throw new Error("the chat's log is not writable");
    return write(id, value);
  };
  await finish(f, "complete");
  const { state, stopped } = await readPlanState(f.context);
  assert.deepEqual([state, stopped.reason, stopped.stoppedIn], ["stopped", "check-not-run", "checking"]);
  assert.match(stopped.message, /the chat's log is not writable/u);
  assert.equal(f.state().status, "complete", "nothing is left to continue but Fix it or Retry");
});

// Item 31, 8 Dec 2026 (the owner: "A plan continues when a person speaks"): a steer into the plan's running turn
// no longer stops the plan (it did, MESSAGE_STOP, until then). It reaches the turn, whose report it makes stale; the
// turn's next report moves the plan on as any turn's does.
test("a message steered into the plan's running turn reaches it and the plan builds on: that turn's next report moves it", async (t) => {
  const runner = hostRunner(PASSED);
  const f = await fixture(t, { mode: "auto" }, { readyPlan: false, checkRunner: runner });
  // Its Review and Deslop runs.
  await implement(f);
  const { turnId } = f.state();
  const native = f.agent.sessionState;
  f.agent.sessionState = async () => ({ turn: { active: true, id: turnId } });
  const answer = await f.service.send("session-1", { messageId: "steer-1", message: "Also keep the old label.", submissionKind: "steer" }, f.context);
  f.agent.sessionState = native;
  assert.equal(answer.delivered, true);
  assert.match(f.sends.at(-1).input.message, /^Also keep the old label\./u);
  assert.equal(f.state().turnId, turnId, "it joined the running turn");
  assert.deepEqual(f.state().steering.map(({ messageId }) => messageId), ["steer-1"]);
  assert.equal((await readPlanState(f.context)).state, "building", "the steer never stops the plan");
  await tickItems(f);
  await completePlan(f);
  await finish(f, "complete");
  assert.equal(runner.calls.whole, 1, "the turn's report moved the plan to its final check");
  assert.equal(await readWorkPlan(f.context), null, "its final check passed: the plan is done and archived");
});

test("a person's steer while a Save holds the lock reaches the plan's running turn and the plan builds on", async (t) => {
  const f = await fixture(t, { mode: "auto" }, { readyPlan: false, checkRunner: hostRunner(PASSED) });
  await implement(f);
  const planRequest = f.state();
  const native = f.agent.sessionState;
  f.agent.sessionState = async () => ({ turn: { active: true, id: planRequest.turnId } });
  const save = f.holdLock({ whileAssistantWorks: true });
  await save.started;
  const steered = await f.service.send("session-1", { messageId: "steer-1", message: "Also keep the old label.", submissionKind: "steer" }, f.context);
  save.release();
  await save.ended;
  f.agent.sessionState = native;
  assert.equal(steered.delivered, true);
  assert.equal((await readPlanState(f.context)).state, "building", "not stopped");
  assert.deepEqual([f.state().messageId, f.state().steering.map(({ messageId }) => messageId)], [planRequest.messageId, ["steer-1"]]);
});

// The Review and Deslop of items 31-34 (8 Dec 2026), each found by reading the code: where nothing would take a
// person's message, or a message still stopped the plan.
test("a turn the person steered after its report, that ends without reporting again, goes on with its step: no stop", async (t) => {
  const f = await fixture(t, { mode: "auto" }, { readyPlan: false, checkRunner: hostRunner(PASSED) });
  await implement(f);
  await reportOutcome(f, "continue", { involved: true });
  const { turnId } = f.state();
  const native = f.agent.sessionState;
  f.agent.sessionState = async () => ({ turn: { active: true, id: turnId } });
  await f.service.send("session-1", { messageId: "steer-1", message: "Also keep the old label.", submissionKind: "steer" }, f.context);
  f.agent.sessionState = native;
  const sent = f.sends.length;
  f.context.runtime.store.readConversationTail = turnTail(f);
  await f.service.afterTurn("session-1", end(f.state()), f.context);
  assert.equal((await readPlanState(f.context)).state, "building", "a person's message never stops the plan");
  assert.equal(f.sends.length, sent + 1, "the step goes on with a turn of its own");
  assert.match(f.sends.at(-1).input.message, STEERED("steer-1", "Also keep the old label."));
});

// 12 Dec 2026: the turn a steer made end without a report of its own counted as a turn without progress, so the person's
// message to a plan whose earlier turn made none stopped it ("Two turns reported no progress"). It counts as neither now.
// And a steer into Senior's change to a building plan joined nothing, so the change's report stood whatever the person
// said; it joins that change as any plan turn's steer does, and Senior goes on with it.
test("a turn the person steered after its report moves no count of turns without progress, and Senior's change to a building plan takes the steer too", async (t) => {
  const steer = { messageId: "steer-1", message: "Also keep the old label.", submissionKind: "steer" };
  async function steered(f) {
    const native = f.agent.sessionState;
    f.agent.sessionState = async () => ({ turn: { active: true, id: f.state().turnId } });
    await f.service.send("session-1", steer, f.context);
    f.agent.sessionState = native;
    f.context.runtime.store.readConversationTail = turnTail(f);
    const [sent, stalled] = [f.sends.length, f.state().stalledTurns];
    await f.service.afterTurn("session-1", end(f.state()), f.context);
    const record = await readPlanState(f.context);
    assert.equal(record.state, "building", record.stopped?.message);
    assert.equal(f.sends.length, sent + 1, "the step goes on with a turn of its own");
    assert.match(f.sends.at(-1).input.message, STEERED(steer.messageId, steer.message));
    assert.equal(f.state().stalledTurns, stalled, "the steered turn moves no count of turns without progress");
  }
  const building = async () => {
    const f = await fixture(t, { mode: "auto" }, { readyPlan: false, checkRunner: hostRunner(PASSED) });
    await publishPlanFixture(f.context, planWith().replace("- [x] Required", "- [ ] Required"));
    const { revision } = await readWorkPlan(f.context);
    await f.service.send("session-1", message("request-1", "Implement the saved plan.", { planRevision: revision }), f.context);
    return f;
  };
  // An earlier turn made no progress; this one reports progress, then the person steers it.
  const f = await building();
  f.metadata.assistant_routing_request = JSON.stringify({ ...f.state(), stalledTurns: 1 });
  await reportOutcome(f, "continue", { involved: true });
  await steered(f);
  assert.equal(f.sends.at(-1).input.displayMessage, "Continue implementation.");
  // Senior's change, which reported no progress: the steer after its report joins it, and Senior goes on changing the
  // plan with it, to hand the implementation back once saved.
  const g = await building();
  const { turnId } = g.state();
  g.agent.sessionState = async () => ({ turn: { active: true, id: turnId } });
  await g.service.handPlanToSenior("session-1", { messageId: "request-1", turnId, operation: "write" }, g.context);
  g.agent.sessionState = async () => ({ turn: { active: false } });
  await g.service.afterTurn("session-1", end(g.state()), g.context);
  await writePlan(g, (text) => text.replace("- [ ] Required-name validation", "- [ ] Required-name validation\n- [ ] Blank surname"), "senior");
  await reportOutcome(g, "handoff", { involved: true, progress: false });
  await steered(g);
  assert.deepEqual(fields(g.state(), ["stage", "resolvedMode", "resumeImplementation"]), { stage: "planning", resolvedMode: "senior", resumeImplementation: true });
  assert.equal(g.sends.at(-1).input.displayMessage, "Continue planning.");
});

test("a message at a plan whose first turn never left (refused) is answered, never joined to a turn nobody sends", async (t) => {
  const f = await fixture(t, { mode: "auto" }, { readyPlan: false, checkRunner: hostRunner(PASSED) });
  await publishPlanFixture(f.context, planWith().replace("- [x] Required", "- [ ] Required"));
  const { revision } = await readWorkPlan(f.context);
  f.rejectAdmission({ ok: false, delivered: false, code: "conversation_invalid_message", error: "Refused." });
  await assert.rejects(f.service.send("session-1", message("request-1", "Implement the saved plan.", { planRevision: revision }), f.context));
  f.rejectAdmission(undefined);
  assert.deepEqual(fields(f.state(), ["status", "delivery"]), { status: "complete", delivery: "failed" });
  const sent = f.sends.length;
  await f.service.send("session-1", message("m-2", "Is it running?"), f.context);
  assert.equal(f.sends.length, sent + 1, "the message reached the AI");
  assert.match(f.sends.at(-1).input.message, /Is it running\?/u);
  assert.notEqual((await readPlanState(f.context)).state, "building", "no plan reads Building with nothing to build it");
});

// 12 Dec 2026: the AI engine stopped a building plan to change the signed-in account; the person's "Continue!" started a
// turn that went on with the plan's work for hours, while Retry was greyed out and refused ("The assistant started another
// turn") and the plan bar said the plan was stopped. The person's Retry and Fix it now join such a turn as their message
// does (item 31): the plan is Building again with that turn's request, and the turn's end goes on with the plan, or stops
// it, as a building plan's own turn's end does. Nothing second starts, and the plan's states stay its own.
const ENGINE_STOPPED = "The signed-in Claude account changed.";
/** A building plan the AI engine stopped, then the person's message: a request of its own, whose turn now runs. */
async function messageAfterEngineStop(t, mode = "auto", runner = hostRunner(PASSED)) {
  const f = await fixture(t, { mode }, { readyPlan: false, checkRunner: runner });
  await publishPlanFixture(f.context, planWith().replace("- [x] Required", "- [ ] Required"));
  if (mode === "auto") {
    const { revision } = await readWorkPlan(f.context);
    await f.service.send("session-1", message("request-1", "Implement the saved plan.", { planRevision: revision }), f.context);
  } else {
    await f.service.send("session-1", message("request-1", "Build the plan."), f.context);
    await startPlan(f);
  }
  await f.service.afterTurn("session-1", { payload: { agentRun: { active: false, state: "interrupted", error: ENGINE_STOPPED,
    providerTurnId: f.state().turnId } } }, f.context);
  assert.deepEqual(fields((await readPlanState(f.context)).stopped, ["reason", "summary"]), { reason: "interrupted", summary: "the AI engine stopped" });
  f.context.runtime.store.readConversationTail = ROUTER_TAIL;
  await f.service.send("session-1", message("continue-1", "Continue!"), f.context);
  assert.match(f.sends.at(-1).input.message, /This chat's plan is stopped, and your reply doesn't change that/u, "a request of its own");
  assert.deepEqual(fields(f.state(), ["messageId", "status", "workflow", "stage", "planInvolved"]),
    { messageId: "continue-1", status: "working", workflow: true, stage: "implementation", planInvolved: false });
  return f;
}
/** A stopped plan's Retry (or Fix it), as the browser sends it (no submission kind), while the request's turn runs. */
async function pressWhileWorking(f, passAction = "continue", messageId = "retry-1", options = {}) {
  const native = f.agent.sessionState;
  f.agent.sessionState = async () => ({ turn: { active: true, id: f.state().turnId } });
  try {
    return await f.service.send("session-1", { messageId, message: "Resume the plan where it stopped.", passAction, ...options.input },
      { ...f.context, ...options.routing });
  } finally { f.agent.sessionState = native; }
}
const PLAN_JOINED = /^\[Vibe64: the person chose to go on with this chat's plan, and your running turn carries it from now on/u;
const AFTER_TURN = { code: "vibe64_assistant_routing_plan_action_after_turn", delivery: "not-sent",
  message: "This answer can't carry the plan on: choose Retry or Fix it once it ends." };

test("Retry while the person's message's turn runs joins that turn: the plan builds again, nothing second starts, and its next report moves the plan on", async (t) => {
  for (const mode of ["auto", "senior"]) {
    const runner = hostRunner(PASSED);
    const f = await messageAfterEngineStop(t, mode, runner);
    const { turnId } = f.state();
    const sends = f.sends.length;
    const answer = await pressWhileWorking(f);
    assert.equal(answer.delivered, true, mode);
    // One steer into the running turn: no turn, request or final check of its own.
    assert.equal(f.sends.length, sends + 1, mode);
    const steer = f.sends.at(-1).input;
    assert.deepEqual([steer.submissionKind, steer.passAction, steer.displayMessage], ["steer", undefined, "Continue implementing the plan."], mode);
    assert.match(steer.message, PLAN_JOINED, mode);
    assert.match(steer.message, /The person resumed the plan where it stopped; nothing failed\. Continue implementing the plan/u, mode);
    assert.deepEqual(fields(f.state(), ["messageId", "turnId", "status", "planInvolved"]),
      { messageId: "continue-1", turnId, status: "working", planInvolved: true }, mode);
    assert.deepEqual(f.state().steering.map(({ messageId }) => messageId), ["retry-1"], mode);
    assert.equal((await readPlanState(f.context)).state, "building", "the plan bar no longer says stopped");
    assert.equal(runner.calls.whole, 0, mode);
    // A second press while the plan builds starts nothing.
    await assert.rejects(pressWhileWorking(f, "continue", "retry-2"), { code: "vibe64_assistant_routing_plan_running", delivery: "not-sent",
      message: "The plan is building: Retry goes on once it stops." });
    assert.equal(f.sends.length, sends + 1, mode);
    // The turn's report, with the plan's revisions as a plan's turn reports, moves the plan on: its next turn starts, as
    // after a building plan's own turn.
    await finish(f, "continue");
    assert.equal(f.sends.length, sends + 2, "the plan's next turn");
    assert.match(f.sends.at(-1).input.message, STEERED("retry-1", "Continue implementing the plan."));
    assert.deepEqual(fields(f.state(), ["messageId", "status", "stage"]), { messageId: "continue-1", status: "working", stage: "implementation" });
    assert.equal((await readPlanState(f.context)).state, "building", mode);
    assert.equal(runner.calls.whole, 0, mode);
  }
});

test("the turn Retry joined ends as a building plan's own turn does: an earlier report goes on, none stops the plan, and Stop stops it", async (t) => {
  // The turn reported its own outcome, without the plan's revisions as a stopped plan's message does, before the person
  // pressed Retry: that report went stale, and the turn ending without another goes on with the plan (item 31).
  const f = await messageAfterEngineStop(t);
  await reportOutcome(f, "continue", { involved: false });
  await pressWhileWorking(f);
  assert.equal(f.state().outcome, undefined, "the earlier report went stale");
  const sends = f.sends.length;
  f.context.runtime.store.readConversationTail = turnTail(f);
  await f.service.afterTurn("session-1", end(f.state()), f.context);
  assert.equal(f.sends.length, sends + 1, "the plan's next turn");
  assert.match(f.sends.at(-1).input.message, STEERED("retry-1", "Continue implementing the plan."));
  assert.deepEqual([f.state().status, (await readPlanState(f.context)).state], ["working", "building"]);

  // A turn that ends without reporting stops the plan, saying so, as a building plan's own turn does: never Building with
  // nothing running. Retry, with no turn running, goes on as it always has.
  const g = await messageAfterEngineStop(t);
  await pressWhileWorking(g);
  const before = g.sends.length;
  g.context.runtime.store.readConversationTail = turnTail(g);
  await g.service.afterTurn("session-1", end(g.state()), g.context);
  assert.deepEqual(fields((await readPlanState(g.context)).stopped, ["reason", "summary", "stoppedIn"]),
    { reason: "ended", summary: "the AI ended its turn without reporting", stoppedIn: "building" });
  assert.deepEqual([g.sends.length, g.state().status], [before, "complete"], "nothing goes on by itself");
  await g.service.send("session-1", message("retry-2", "Resume the plan where it stopped.", { passAction: "continue" }), g.context);
  assert.deepEqual([g.state().messageId, g.sends.length, (await readPlanState(g.context)).state], ["retry-2", before + 1, "building"]);

  // The person's Stop after Retry joined the turn stops the plan, as it stops any building plan.
  const h = await messageAfterEngineStop(t);
  await pressWhileWorking(h);
  await h.service.stop("session-1", h.context);
  assert.deepEqual(fields((await readPlanState(h.context)).stopped, ["reason", "summary", "stoppedIn"]),
    { reason: "stop", summary: "you pressed Stop", stoppedIn: "building" });
  assert.equal(h.state().status, "complete");
});

test("a press while a turn that can't carry the plan runs, or a Retry whose next step is the final check, waits for that turn; Fix it joins a message's turn", async (t) => {
  const runner = hostRunner(FAILED);
  const f = await checked(t, runner);
  await fixedOnce(f);
  const record = await readPlanState(f.context);
  assert.equal(record.stopped.summary, AFTER_ONE_FIX);
  // The report turn only explains, so it can't carry the plan: Retry and Fix it wait for it to end.
  assert.equal(f.state().workflow, false);
  const reporting = f.sends.length;
  for (const passAction of ["continue", "fix"]) await assert.rejects(pressWhileWorking(f, passAction, `press-${passAction}`), AFTER_TURN);
  assert.equal(f.sends.length, reporting);
  await f.service.afterTurn("session-1", end(f.state()), f.context);
  // The person's message after the report: its turn builds, but Retry's next step is the final check, which never runs
  // beside a turn.
  f.context.runtime.store.readConversationTail = ROUTER_TAIL;
  await f.service.send("session-1", message("m-3", "Why did it fail?"), f.context);
  const asked = f.sends.length;
  await assert.rejects(pressWhileWorking(f, "continue", "retry-3"), AFTER_TURN);
  // The failed check's automatic Fix it never joins a person's turn: it is refused as before, owed for the turn's end.
  await assert.rejects(pressWhileWorking(f, "fix", "automatic-fix", { input: { submissionKind: "send" }, routing: { automaticFix: true } }),
    { code: "vibe64_assistant_routing_turn_started" });
  assert.equal(f.sends.length, asked, "nothing sent");
  assert.deepEqual(await readPlanState(f.context), record, "the plan stays Stopped, its record unchanged");
  assert.equal(runner.calls.whole, 2, "no final check beside the turn");
  // The person's Fix it reopens the plan and joins that turn, telling the AI what failed, as Fix it's own request does.
  await pressWhileWorking(f, "fix", "fix-3");
  assert.equal(f.sends.length, asked + 1);
  const steer = f.sends.at(-1).input;
  assert.deepEqual([steer.submissionKind, steer.displayMessage], ["steer", FIX_IT]);
  assert.match(steer.message, PLAN_JOINED);
  assert.match(steer.message, /The plan stopped: /u);
  assert.deepEqual([(await readPlanState(f.context)).state, (await readWorkPlan(f.context)).status, f.state().messageId], ["building", "active", "m-3"]);
  assert.equal(runner.calls.whole, 2);
});

// Senior's change to a building plan works the plan (worksPlan: it is Building): its question stops the plan, which never reads
// Building with nothing to build it (10 Dec 2026); the person's reply, then Retry, carries the plan on (11 Dec 2026).
test("Senior's question while it changes a building plan stops the plan: the reply is a request of its own, and Retry carries it on", async (t) => {
  const f = await fixture(t, { mode: "auto" }, { readyPlan: false, checkRunner: hostRunner(PASSED) });
  await publishPlanFixture(f.context, planWith().replace("- [x] Required", "- [ ] Required"));
  const { revision } = await readWorkPlan(f.context);
  await f.service.send("session-1", message("request-1", "Implement the saved plan.", { planRevision: revision }), f.context);
  const { turnId } = f.state();
  const native = f.agent.sessionState;
  f.agent.sessionState = async () => ({ turn: { active: true, id: turnId } });
  await f.service.handPlanToSenior("session-1", { messageId: "request-1", turnId, operation: "write" }, f.context);
  f.agent.sessionState = native;
  await f.service.afterTurn("session-1", end(f.state()), f.context);
  assert.equal(f.state().stage, "planning");
  // Senior's planning turn asks the person something.
  f.context.runtime.store.readConversationTail = async () => [{ user: { messageId: f.state().followup?.messageId || f.state().messageId,
    text: "Senior changes the plan." }, messages: [{ role: "assistant", text: ASKED }] }];
  await f.service.afterTurn("session-1", end(f.state()), f.context);
  assert.deepEqual(fields(f.state(), ["status", "awaitingAnswer", "resumeImplementation"]), { status: "complete", awaitingAnswer: undefined,
    resumeImplementation: undefined });
  assert.equal((await readPlanState(f.context)).stopped.reason, "question", "the plan waits for the answer, never Building");
  f.context.runtime.store.readConversationTail = ROUTER_TAIL;
  const sent = f.sends.length;
  await f.service.send("session-1", message("answer-1", "Yes"), f.context);
  assert.equal(f.sends.length, sent + 1, "the answer reached the AI");
  assert.match(f.sends.at(-1).input.message, /Yes/u);
  assert.deepEqual([f.state().messageId, f.state().status], ["answer-1", "working"]);
  assert.equal((await readPlanState(f.context)).state, "stopped", "the answer alone never carries the plan on");
  await f.service.afterTurn("session-1", end(f.state()), f.context);
  await f.service.send("session-1", message("retry-1", "Retry the plan.", { passAction: "continue" }), f.context);
  assert.equal((await readPlanState(f.context)).state, "building", "Retry carries the plan on");
});

// A step is sent as it was prepared (10 Dec 2026: no Continue re-prepares it); a message that joined after it waits,
// joined, for the person's own request once that turn ends (takeUnanswered).
test("a message joining a step whose delivery is unconfirmed checks it, sending the step once as prepared; the message stays joined for after that turn", async (t) => {
  const f = await fixture(t, { mode: "auto" }, { readyPlan: false, checkRunner: hostRunner(PASSED) });
  await publishPlanFixture(f.context, planWith().replace("- [x] Required", "- [ ] Required"));
  const { revision } = await readWorkPlan(f.context);
  await f.service.send("session-1", message("request-1", "Implement the saved plan.", { planRevision: revision }), f.context);
  const { turnId } = f.state();
  const native = f.agent.sessionState;
  f.agent.sessionState = async () => ({ turn: { active: true, id: turnId } });
  await f.service.handPlanToSenior("session-1", { messageId: "request-1", turnId, operation: "write" }, f.context);
  f.agent.sessionState = native;
  // Senior's turn may have left: its admission's answer is lost.
  f.failAdmission();
  await f.service.afterTurn("session-1", end(f.state()), f.context);
  f.failAdmission(false);
  assert.deepEqual(fields(f.state(), ["status", "delivery"]), { status: "complete", delivery: "uncertain" });
  const prepared = f.state().followup.message;
  // The AI never received it: the message that joins it sends the step, once.
  f.agent.inspectMessageAdmission = async () => ({ admission: "not-admitted" });
  const sent = f.sends.length;
  await f.service.send("session-1", message("m-2", "Also keep the old label."), f.context);
  assert.equal(f.sends.length, sent + 1, "Check delivery sent the step once");
  assert.ok(f.sends.at(-1).input.message.includes(prepared), "the step as it was prepared");
  assert.doesNotMatch(f.sends.at(-1).input.message, /m-2|Also keep the old label/u, "never re-prepared");
  assert.equal(f.state().steering.find(({ messageId }) => messageId === "m-2")?.unanswered, true, "the message stays joined, for after that turn");
});

// Item 29, 8 Dec 2026: another session's "please run vibe64-helper session update" was routed in Auto as this chat's plan
// implementation, so a plan the owner had not approved began Building, and its turn's question then read "Plan stopped:
// the AI asked you something". Another session's message is answered as a request of its own, whatever Router says.
test("another session's message never starts an approved-but-unstarted plan, and its question stops nothing", async (t) => {
  // The fixture's active plan, not started; Router reads the message as implementation.
  const f = await fixture(t, { mode: "auto" }, { checkRunner: hostRunner(PASSED) });
  const answer = await f.service.send("session-1", projectMessage("pm-1", "Please run vibe64-helper session update."), f.context);
  assert.equal(answer.delivered, true);
  assert.deepEqual(fields(f.state(), ["stage", "workflow", "planInvolved"]), { stage: null, workflow: false, planInvolved: false });
  assert.equal(f.state().workPlan, null);
  const sent = f.sends.at(-1).input.message;
  assert.match(sent, new RegExp(literal(PROJECT_MESSAGE_NOTE), "u"));
  assert.match(sent, /Please run vibe64-helper session update\./u);
  assert.equal(await readPlanState(f.context), null, "no plan record: the plan did not start");
  // Its turn can't report the plan's revisions as a plan step.
  await assert.rejects(reportOutcome(f, "handoff", { involved: true }), (error) => error.code === "vibe64_assistant_workflow_outcome_mismatch");
  // Its turn ends with a question: nothing about the plan changes.
  f.context.runtime.store.readConversationTail = async () => [{ user: { messageId: "pm-1", text: "Please run vibe64-helper session update." },
    messages: [{ role: "assistant", text: "Which session should I update?\n\n1. This one\n2. The other one" }] }];
  await f.service.afterTurn("session-1", end(f.state()), f.context);
  assert.equal(await readPlanState(f.context), null);
  assert.equal((await readWorkPlan(f.context)).status, "active", "the plan waits for Implement plan");
});

test("another session's message neither stops nor continues a Building plan", async (t) => {
  const f = await fixture(t, { mode: "auto" }, { readyPlan: false, checkRunner: hostRunner(PASSED) });
  await implement(f);
  // Steered into the plan's running turn (its Review and Deslop), it reaches it and the plan builds on.
  const planRequest = f.state();
  const native = f.agent.sessionState;
  f.agent.sessionState = async () => ({ turn: { active: true, id: planRequest.turnId } });
  const answer = await f.service.send("session-1", projectMessage("pm-1", "Please run vibe64-helper session update."), f.context);
  // Steered while a Save holds the lock, it goes into that turn without the lock, and the plan builds on too.
  const save = f.holdLock({ whileAssistantWorks: true });
  await save.started;
  const steered = await f.service.send("session-1", { ...projectMessage("pm-0", "Please run vibe64-helper session update."),
    submissionKind: "steer" }, f.context);
  save.release();
  await save.ended;
  f.agent.sessionState = native;
  assert.equal(answer.delivered, true);
  assert.equal(steered.delivered, true);
  assert.equal((await readPlanState(f.context)).state, "building", "not stopped");
  assert.equal(f.state().messageId, planRequest.messageId, "the plan's own request goes on");
  // Between the plan's turns it starts no turn of its own, which would leave the plan Building with nothing working it.
  await assert.rejects(f.service.send("session-1", projectMessage("pm-2", "Please run vibe64-helper session update."), f.context),
    (error) => error.code === "vibe64_assistant_routing_project_message_plan_between_turns" && error.delivery === "not-sent");
  assert.equal((await readPlanState(f.context)).state, "building", "not stopped");
  assert.equal(f.state().messageId, planRequest.messageId);
  // The person's message between the plan's turns joins the next one (item 32; until then it stopped the plan).
  await f.service.send("session-1", message("m-3", "What does item 1 change?"), f.context);
  assert.equal((await readPlanState(f.context)).state, "building");
  assert.deepEqual([f.state().messageId, f.state().steering.at(-1)?.messageId], [planRequest.messageId, "m-3"]);
});

test("in a Senior chat, another session's message is a request of its own too, never the plan's work", async (t) => {
  // The fixture's active plan, not started: a Senior chat's own request would work it from the start.
  const f = await fixture(t, { mode: "senior" }, { checkRunner: hostRunner(PASSED) });
  await f.service.send("session-1", projectMessage("pm-1", "Please run vibe64-helper session update."), f.context);
  assert.deepEqual(fields(f.state(), ["stage", "workflow", "reviewsPlan", "planInvolved"]),
    { stage: null, workflow: false, reviewsPlan: false, planInvolved: false });
  assert.match(f.sends.at(-1).input.message, new RegExp(literal(PROJECT_MESSAGE_NOTE), "u"));
  assert.equal(await readPlanState(f.context), null, "the plan did not start");
});

test("at a stopped plan, another session's message hears it is a request of its own, not the person's stopped-plan note", async (t) => {
  const f = await fixture(t, { mode: "auto" }, { readyPlan: false, checkRunner: hostRunner(PASSED) });
  await implement(f);
  await f.service.stop("session-1", f.context);
  const stopped = await readPlanState(f.context);
  f.context.runtime.store.readConversationTail = ROUTER_TAIL;
  await f.service.send("session-1", projectMessage("pm-1", "Please run vibe64-helper session update."), f.context);
  const sent = f.sends.at(-1).input.message;
  assert.match(sent, new RegExp(literal(PROJECT_MESSAGE_NOTE), "u"));
  assert.doesNotMatch(sent, /This chat's plan is stopped/u);
  assert.deepEqual(await readPlanState(f.context), stopped, "the plan stays as it stopped");
});

test("a person's message can't pass as another session's: the send route and action refuse turnMetadata", async () => {
  const { messageId: _id, ...body } = projectMessage("pm-1", "Please run vibe64-helper session update.");
  for (const [name, validated] of [
    ["route", await agentMessageInputValidator.schema.patch(body)],
    ["action", await agentMessageActionInputValidator.schema.create({ sessionId: "session-1", ...body })]
  ]) {
    assert.equal(validated.errors.turnMetadata?.code, "FIELD_NOT_ALLOWED", name);
  }
});
