import assert from "node:assert/strict";
import { rm, writeFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { __testables, manageWorkPlan, readPlanState, readWorkPlan, readWorkPlanPage, writePlanState } from "../../packages/vibe64-terminals/src/server/assistantWorkPlan.js";
import { CHECK_FAILED_AFTER_FIX, planRunState, planWaiting, planWaitingLine } from "../../packages/vibe64-terminals/src/shared/planState.js";
import { requestView } from "@local/vibe64-runtime/shared/assistantRequestState";
import { fixture, publishPlanFixture, reportOutcome } from "../fixtures/assistantRouting.js";
import { NO_SERVER_RUN } from "../../packages/vibe64-terminals/src/server/turnInterruptions.js";
import { end, finish, fixedOnce, implement, implementAndReview, noticeTexts, planWith, startPlan, tickItems, completePlan, writePlan } from "../fixtures/assistantPlanFlow.js";
import { assistantNextStep } from "../../packages/vibe64-terminals/src/shared/assistantNextStep.js";
import { sessionWaitsForPerson } from "../../packages/vibe64-terminals/src/shared/assistantWorkPlan.js";
import { agentMessageActionInputValidator, agentMessageInputValidator } from "../../packages/vibe64-sessions/src/server/inputSchemas.js";

// The simple plan machine (owner, 7 Dec 2026: "A failure in the tests should stop things, with the correct message,
// and then the retry is up to the user"): Building (its Review and Deslop last) → Checking → Done, or Waiting for you
// with one message, the plan still on (15 Dec 2026). The final check runs every part, even after one fails. A failed
// check gets one automatic fix, recorded on the plan, then the check again (the owner, 9 Dec 2026); a second failure, or
// a check that couldn't run, leaves the plan waiting for the person, and a report turn, which fixes nothing, explains it
// in the AI's reply; the person's next message carries it on. A person's message while the plan builds or checks is
// never refused: it goes to the AI, while a running check runs on.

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
  "If this turn changes the code, the check's result won't count: the plan waits for the person, still on, and the person's next message runs it on the new code. " +
  "Nothing is saved automatically, and vibe64-helper session save refuses, until the check passes.";
// Item 29: what another session's message hears before it.
const PROJECT_MESSAGE_NOTE = "This is another session's message: answer it as a request of its own; it does not continue this chat's plan.";
const literal = (text) => text.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
/** Another session's message (projectMessage.js), as it reaches this chat. */
const projectMessage = (messageId, body) => ({ messageId, message: `From project online (session other)\n\n${body}`, displayMessage: body,
  turnMetadata: { projectMessage: { sourceProject: "online", sourceSession: "other", messageId, body, direction: "received" } } });
const fields = (record, names) => Object.fromEntries(names.map((name) => [name, record?.[name]]));
/** Where the plan's record leaves it: working, checking, waiting or paused (planRunState); null without a record. */
const runState = async (context) => planRunState(await readPlanState(context));
/** Why the plan waits for the person, or undefined. */
const waitingOf = async (context) => (await readPlanState(context))?.waiting;
// What the plan's next turn hears first when the person's message carries the plan on (assistantRoutingAdmission.js).
const PERSONS_MESSAGE_FIRST = "[Vibe64: The person's message comes first: answer it or do what it asks, then carry on with the plan.]";
// Colleague's message, as its MCP door marks it (the sessions owner's sendMainChatMessage).
const colleagueMessage = (messageId, text) => ({ ...message(messageId, text),
  turnMetadata: { source: "orchestrator", orchestrator: { client: "colleague", forPerson: "owner" } } });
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
  assert.equal(await runState(f.context), "working");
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

// The owner, 9 Dec 2026: the bar keeps a short plain line ("Waiting for you: the final check still fails after one
// fix"), never the parts' internal labels; what failed is the AI's to say, in its reply.
const AFTER_ONE_FIX = CHECK_FAILED_AFTER_FIX;
test("a final check that fails again after its automatic fix leaves the plan waiting with one message, its first error lines and its log; its line names no part", async (t) => {
  const runner = hostRunner(FAILED);
  const f = await checked(t, runner);
  await fixedOnce(f);
  const planState = await readPlanState(f.context);
  assert.deepEqual(fields(planState, ["on", "phase", "automaticFix"]), { on: true, phase: "checking", automaticFix: "used" });
  assert.deepEqual(fields(planState.waiting, ["kind", "why", "part", "firstLines", "checkId", "log"]), {
    kind: "check-failed", why: AFTER_ONE_FIX, part: "unit tests",
    firstLines: ["✖ rejects a blank name", "AssertionError: expected 400, got 200"], checkId: "c-8", log: "vibe64-helper check follow c-8"
  });
  assert.match(planState.waiting.message, /unit tests \(npm test\) exited 1/u);
  assert.match(planState.waiting.message, /Not run: browser tests/u);
  // No item's tests ran again: the plan's two turns, the automatic fix and its Review and Deslop, then the report turn.
  assert.deepEqual([runner.calls.whole, runner.calls.named, f.sends.length], [2, 0, 5]);
  assert.equal((await readWorkPlan(f.context)).status, "completed", "the plan stays, as its Review and Deslop left it");
  // The plan bar reads the same record.
  const { current } = await readWorkPlanPage(f.context, { summary: true });
  assert.equal(planWaitingLine(current.step.planState.waiting), `Waiting for you: ${AFTER_ONE_FIX}`);
});

// E80, 8 Dec 2026: Katie's final check stopped at its first failing part (unit tests), with six parts not run, so each
// Fix it found only the next failure and the whole check ran again each time. The final check runs every part and
// reports every failure: the plan waits once, naming each failing part with its files, first lines and log.
test("the plan waits once with every failing part of its final check, each with its files, first lines and log", async (t) => {
  const BOTH = { command: "npm run lint; npm test; npm run test:e2e", counts: { passed: 4, failed: 2 }, exit: 1, runId: "c-7 c-8 c-9",
    parts: [{ label: "lint", command: "npm run lint", exit: 1, runId: "c-7", failedFiles: ["src/form.js"], firstLines: ["src/form.js: 'x' is unused"] },
      { label: "unit tests", command: "npm test", exit: 1, runId: "c-8", failedFiles: ["tests/form.test.js"], firstLines: ["✖ rejects a blank name"] },
      { label: "browser tests", command: "npm run test:e2e", exit: 0, runId: "c-9", failedFiles: [] }] };
  const f = await checked(t, hostRunner(BOTH));
  await fixedOnce(f);
  const { waiting } = await readPlanState(f.context);
  assert.deepEqual(fields(waiting, ["kind", "why", "part", "firstLines", "checkId"]), {
    kind: "check-failed", why: AFTER_ONE_FIX, part: "lint and unit tests",
    firstLines: ["lint:", "src/form.js: 'x' is unused", "unit tests:", "✖ rejects a blank name"], checkId: "c-7"
  });
  for (const said of [/lint \(npm run lint\) exited 1/u, /unit tests \(npm test\) exited 1/u, /src\/form\.js/u, /tests\/form\.test\.js/u,
    /vibe64-helper check follow c-7/u, /vibe64-helper check follow c-8/u]) assert.match(waiting.message, said);
  assert.doesNotMatch(waiting.message, /browser tests/u, "a part that passed is not a failure");
});

test("a check that couldn't run leaves the plan waiting too, saying why and naming the part", async (t) => {
  const runner = hostRunner({ refusal: { reason: "check c-9 was lost, so it ended without its tests' exit status", fix: "", part: "unit tests", runId: "c-9" } });
  const f = await checked(t, runner);
  const { phase, waiting } = await readPlanState(f.context);
  assert.deepEqual({ phase, ...fields(waiting, ["kind", "why", "part", "log"]) }, {
    phase: "checking", kind: "check-not-run", why: "the final check couldn't run", part: "unit tests", log: "vibe64-helper check follow c-9"
  });
  assert.match(waiting.message, /was lost/u);
});

// 9 Dec 2026: a plan's quick check couldn't run, so the plan stopped with its changed files unsaved; the person's next,
// unrelated request finished ("Work finished.") and Automatically save changes saved the whole session, the stopped
// plan's files with it, which no check had looked at. A plan's work is never saved that no check looked at: while the
// plan waits for the person or checks, automatic save saves nothing and the chat says why.
const AUTO_SAVE_STARTED = "Save started automatically (Chat settings: Automatically save changes)";
const SAVE_WAITS_WAITING = "Automatic save waits: the plan is waiting for you: the final check couldn't run. Your next message " +
  "carries it on; its work is saved once its final check passes.";
const SAVE_WAITS_CHECKING = "Automatic save waits: the plan's final check is running. Its work is saved once the check passes.";
/** A fixture whose automatic save (Automatically save changes, on for a new chat) counts each save it runs. */
async function saving(t, runner) {
  const saves = [];
  const onPlanCompleted = async () => { saves.push(saves.length); return "Saved automatically."; };
  return Object.assign(await fixture(t, { mode: "auto" }, { readyPlan: false, checkRunner: runner, onPlanCompleted }), { saves });
}

// 15 Dec 2026: the person's own message carries a waiting plan on; a request of its own (Colleague's here) finishes
// beside it.
test("a request that finishes while the plan waits for the person saves nothing automatically, and the chat says what the plan waits for", async (t) => {
  const f = await saving(t, hostRunner({ refusal: { reason: "the test machine refused the check", part: "jskit check", runId: "c-9" } }));
  await implementAndReview(f);
  assert.equal((await waitingOf(f.context)).kind, "check-not-run");
  // The report turn that says why it couldn't run ends first.
  await f.service.afterTurn("session-1", end(f.state()), f.context);
  f.context.runtime.store.readConversationTail = ROUTER_TAIL;
  await f.service.send("session-1", colleagueMessage("m-2", "Run vibe64-helper session update."), f.context);
  // Its turn hears that nothing is saved automatically meanwhile, so its reply promises no automatic save.
  assert.match(f.sends.at(-1).input.message, /Nothing is saved automatically until the plan's final check passes, and vibe64-helper session save refuses: never say this work will be saved automatically\./u);
  await finish(f, "handoff", { involved: false, explanation: "Updated the session. No plan involved." });
  assert.equal(f.state().status, "complete", "the request finished");
  assert.deepEqual(f.saves, [], "nothing was saved");
  const notices = noticeTexts(f);
  assert.ok(notices.includes(SAVE_WAITS_WAITING), notices.join("\n"));
  assert.ok(!notices.includes(AUTO_SAVE_STARTED), "no save started");
  assert.equal((await waitingOf(f.context)).kind, "check-not-run", "the plan still waits for the person");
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

// The owner, 9 Dec 2026: "fix EVERYTHING". A temporary chat's plan keeps its built work in the same source: while it
// waits for the person, Main chat's automatic save waits for it too, naming the chat, and saves once that plan is Done.
test("a Main chat request that finishes while an open temporary chat's plan waits saves nothing, naming that chat; once that plan is Done it saves", async (t) => {
  const f = await saving(t, hostRunner(PASSED));
  // Its item built, the chat's plan waits before its Review and Deslop, which a temporary chat never starts by itself.
  f.conversations.push({ conversationId: "chat-2", number: 2, status: "ready", title: "Try the menu" });
  const chat = { ...f.context, routingConversationId: "chat-2" };
  await publishPlanFixture(chat, planWith());
  await writePlanState(chat, { on: true, phase: "building", at: new Date().toISOString(), waiting: planWaiting({ kind: "ended",
    why: "its Review and Deslop needs your message to start",
    message: "Every item is proven. Its Review and Deslop doesn't start by itself in this chat: your next message starts it." }) });
  f.context.runtime.store.readConversationTail = ROUTER_TAIL;
  await f.service.send("session-1", message("m-1", "Rename the Save button"), f.context);
  await finish(f, "handoff", { involved: false });
  assert.equal(f.state().status, "complete", "the request finished");
  assert.deepEqual(f.saves, [], "nothing was saved");
  const waits = 'Automatic save waits: the plan in the chat "Try the menu" is waiting for you. Automatic save runs again once that plan is Done.';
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
// bottom". A failed final check gets one automatic fix, Vibe64's own turn recorded on the plan (15 Dec 2026), then the
// check runs again; a second failure leaves the plan waiting for the person, and the report turn (item 26) explains it
// in the AI's reply.
const AUTOMATIC_FIX = "The plan's final check failed: Vibe64 has the AI fix it once, then runs the check again.";
const FIX = "Fix what failed in the plan's final check.";
test("a failed final check gets one automatic fix, Vibe64's own, recorded on the plan, then the check runs again: its pass makes the plan Done", async (t) => {
  const runner = hostRunner(FAILED, PASSED);
  const f = await checked(t, runner);
  assert.equal(await runState(f.context), "working", "nothing waits for the person: the fix builds");
  assert.equal((await readPlanState(f.context)).automaticFix, "used", "the plan records its one automatic fix");
  assert.equal((await readWorkPlan(f.context)).status, "active", "the fix works on the plan again");
  assert.equal(f.sends.length, 3, "the plan's two turns, then the fix: no report turn");
  // The plan's implementation, on Junior, told what failed, its first error lines and its log.
  const fix = f.sends.at(-1);
  assert.equal(fix.input.displayMessage, FIX);
  assert.equal(fix.selection.modelId, f.assignments.junior.modelId);
  for (const fact of [/The plan's final check failed: /u, /unit tests \(npm test\) exited 1/u, /AssertionError: expected 400, got 200/u,
    /vibe64-helper check follow c-8/u]) {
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
  // 14 Dec 2026: the chat showed it in the person's bubble. Nobody typed it: it is Vibe64's.
  assert.deepEqual([fix.input.turnMetadata?.actorId, fix.input.turnMetadata?.actorDisplayName], ["app", "Vibe64"]);
  assert.ok(noticeTexts(f).includes(AUTOMATIC_FIX), noticeTexts(f).join("\n"));
  await fixedOnce(f);
  assert.equal(runner.calls.whole, 2, "the check ran again, once");
  assert.equal(await readWorkPlan(f.context), null, "its pass made the plan Done");
  assert.equal(await readPlanState(f.context), null, "its record, the fix's mark with it, is gone");
});

// 14 Dec 2026, vibe64-control: the automatic fix found nothing to change and reported wait for "the final check to run again
// on the test machine", which nothing ran, so the plan sat waiting. Its wait is refused; reported finished, the check
// runs again, and a second failure leaves the plan waiting for the person.
test("a failed check's automatic fix can't wait: refused, it reports the plan finished, the check runs again, and a second failure waits for the person", async (t) => {
  const runner = hostRunner(FAILED);
  const f = await checked(t, runner);
  assert.equal(f.sends.at(-1).input.displayMessage, FIX);
  await assert.rejects(reportOutcome(f, "wait", { involved: true, waitsFor: "the final check to run again on the test machine" }),
    (error) => error.code === "vibe64_assistant_workflow_fix_rechecks" &&
      /If you changed nothing because the failure wasn't the change's \(load, a time limit, a flaky test\), say why in your reply and report the plan finished/u.test(error.message) &&
      /a second failure leaves the plan waiting for you/u.test(error.message));
  assert.equal(await runState(f.context), "working", "the wait held nothing");
  assert.notEqual(f.state().outcome?.decision, "wait", "and recorded nothing");
  await fixedOnce(f);
  assert.equal(runner.calls.whole, 2, "the check ran again by itself");
  const record = await readPlanState(f.context);
  assert.deepEqual([await runState(f.context), ...Object.values(fields(record.waiting, ["kind", "why"]))], ["waiting", "check-failed", AFTER_ONE_FIX]);
  assert.equal(record.on, true, "still on");
});

// Its Review and Deslop is told "Needs you: numbered questions ...; report wait": the fix's own turn alone can't wait.
test("a failed check's automatic fix's Review and Deslop may still report wait with its Needs you questions", async (t) => {
  const f = await checked(t, hostRunner(FAILED));
  await finish(f, "handoff");
  assert.deepEqual([(await readPlanState(f.context)).automaticFix, f.state().stage], ["used", "review"]);
  const reported = await reportOutcome(f, "wait", { involved: true, waitsFor: "your answer to the review's question" });
  assert.equal(reported.outcome.decision, "wait");
});

const REPORTS = "The plan's final check failed again after one automatic fix, so the plan waits for the person. This turn only " +
  "explains: change no files, run no fix.";
test("a check that fails again after its automatic fix leaves the plan waiting: one Senior report turn explains it in its reply; nothing else happens until the person's message", async (t) => {
  const runner = hostRunner(FAILED);
  const f = await checked(t, runner);
  await fixedOnce(f);
  const record = await readPlanState(f.context);
  assert.deepEqual(fields(record.waiting, ["kind", "why"]), { kind: "check-failed", why: AFTER_ONE_FIX });
  assert.equal(runner.calls.whole, 2, "exactly one automatic fix: no third check");
  assert.equal(f.sends.filter(({ input }) => input.displayMessage === FIX).length, 1, "one automatic fix");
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
    /what was tried \(Vibe64 already had the AI fix it once and ran the check again, which failed again\)/u,
    /what they should do next: once an environmental cause is fixed, tell me when it's sorted: your next message carries the plan on and runs the check again; a decision only they can make; or a fix outside the code/u]) {
    assert.match(said, asks);
  }
  assert.doesNotMatch(said.slice(said.indexOf(REPORTS)).split("\n\n")[0], /Retry|Fix it/u, "the report's ask names no Retry or Fix it");
  for (const fact of [/unit tests \(npm test\) exited 1/u, /tests\/form\.test\.js/u, /AssertionError: expected 400, got 200/u,
    /vibe64-helper check follow c-8/u, /Not run: browser tests/u]) {
    assert.match(said, fact);
  }
  assert.doesNotMatch(said, /Continue the authorised work/u, "not a continuation of the plan's work");
  assert.equal(f.state().workflow, false);
  assert.equal(f.state().planInvolved, false);
  // The bar: its short line, nothing under it.
  const { current } = await readWorkPlanPage(f.context, { summary: true });
  assert.equal(planWaitingLine(current.step.planState.waiting), `Waiting for you: ${AFTER_ONE_FIX}`);
  // Its end, a reconcile and the turn's end again start nothing: the plan still waits, its record as it was.
  const before = { sends: f.sends.length, whole: runner.calls.whole };
  await f.service.afterTurn("session-1", { payload: { agentRun: { active: false, state: "completed", providerTurnId: f.state().turnId } } }, f.context);
  await f.service.reconcile("session-1", f.context);
  await f.service.afterTurn("session-1", { payload: { agentRun: { active: false, state: "completed", providerTurnId: f.state().turnId } } }, f.context);
  assert.deepEqual({ sends: f.sends.length, whole: runner.calls.whole }, before);
  assert.equal(f.state().status, "complete", "the report turn completes when it ends");
  assert.deepEqual(await readPlanState(f.context), record, "the plan still waits, its record unchanged");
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
  assert.equal((await waitingOf(f.context)).why, AFTER_ONE_FIX);
  assert.equal(f.sends.length, sends + 1, "the report turn, and nothing else");
  const report = f.sends.at(-1);
  assert.equal(report.input.displayMessage, "What failed in the final check?");
  assert.ok(report.input.message.includes(REPORTS), report.input.message);
  assert.equal(runner.calls.whole, 2, "no second automatic fix");
});

// The owner's decision, 15 Dec 2026: the person's next message after a second failure is one more fix and check, their
// words first; it gives the plan back its one automatic fix, so the next failure gets it again.
const PERSONS_FIX_FIRST = "[Vibe64: The person's message comes first: answer it or do what it asks, then fix what failed in the plan's final check, as below.]";
test("the person's message after a second failure is one more fix and check, and the next failure gets its one automatic fix again", async (t) => {
  const runner = hostRunner(FAILED);
  const f = await checked(t, runner);
  await fixedOnce(f);
  assert.equal((await readPlanState(f.context)).automaticFix, "used");
  await f.service.afterTurn("session-1", end(f.state()), f.context);
  f.context.runtime.store.readConversationTail = ROUTER_TAIL;
  await f.service.send("session-1", message("fix-1", "The fixture was wrong: look again."), f.context);
  const persons = f.sends.at(-1);
  assert.ok(persons.input.message.includes(`${PERSONS_FIX_FIRST}\n\nThe fixture was wrong: look again.\n\nThe plan's final check failed: `), persons.input.message);
  for (const fact of [/unit tests \(npm test\) exited 1/u, /AssertionError: expected 400, got 200/u, /Fix what failed/u,
    /The check runs again once you report the plan finished\./u]) assert.match(persons.input.message, fact);
  assert.doesNotMatch(persons.input.message, /This is the plan's one automatic fix/u, "the person's own fix, not the automatic one");
  assert.equal(persons.input.displayMessage, "The fixture was wrong: look again.");
  assert.equal(persons.selection.modelId, f.assignments.junior.modelId);
  assert.notEqual(persons.input.turnMetadata?.actorId, "app", "the person's own message shows as theirs");
  assert.deepEqual(fields(await readPlanState(f.context), ["on", "phase", "waiting", "automaticFix"]),
    { on: true, phase: "building", waiting: undefined, automaticFix: undefined }, "carried on, the automatic fix given back");
  assert.equal((await readWorkPlan(f.context)).status, "active", "the plan opens again for the fix");
  const personal = f.sends.length;
  // Its Review and Deslop, then the check again, which fails: the automatic fix follows it.
  await fixedOnce(f);
  assert.equal(runner.calls.whole, 3);
  assert.equal(f.sends.length, personal + 2, "its Review and Deslop, then the automatic fix");
  assert.equal(f.sends.at(-1).input.displayMessage, FIX);
  assert.equal((await readPlanState(f.context)).automaticFix, "used");
  assert.equal(await runState(f.context), "working");
});

// 11 Dec 2026, public's "general": the person asked the AI to skip the full test suite, the AI stopped the check's parts,
// and the plan stopped as "the final check couldn't run", with a turn asking the AI why. A stopped check failed nothing.
test("a check the host answers stopped leaves the plan waiting as stopped, with no fix and no report turn: the person's next message runs it again", async (t) => {
  const runner = hostRunner({ refusal: { reason: "stopped", fix: "" } });
  const f = await checked(t, runner);
  const { phase, waiting } = await readPlanState(f.context);
  assert.deepEqual([phase, ...Object.values(fields(waiting, ["kind", "why"]))], ["checking", "check-stopped", "the final check was stopped"]);
  assert.equal(waiting.message, "The plan's final check was stopped before it finished: your next message runs it again.");
  assert.equal(f.sends.length, 2, "the plan's two turns: no fix, no report turn");
  assert.ok(!noticeTexts(f).includes(AUTOMATIC_FIX));
});

test("a check that couldn't run gets no automatic fix: the plan waits, and a report turn says in its reply why and what to do", async (t) => {
  const reason = "the test machine refused the check: its /dev/shm is 64 MB";
  const runner = hostRunner({ refusal: { reason, part: "unit tests", runId: "c-9" } });
  const f = await checked(t, runner);
  assert.deepEqual(fields(await waitingOf(f.context), ["kind", "why"]), { kind: "check-not-run", why: "the final check couldn't run" });
  assert.equal(runner.calls.whole, 1);
  assert.equal(f.sends.length, 3, "the plan's two turns, then the report turn: no fix");
  assert.ok(!noticeTexts(f).includes(AUTOMATIC_FIX));
  const report = f.sends.at(-1);
  assert.equal(report.selection.modelId, f.assignments.senior.modelId, "on Senior");
  assert.equal(report.input.displayMessage, "Why couldn't the final check run?");
  const said = report.input.message;
  assert.ok(said.includes("The plan's final check couldn't run, so the plan waits for the person: nothing in the code failed, and nothing " +
    "was fixed. This turn only explains: change no files, run no fix and no check."), said);
  assert.match(said, /tell the person, in plain words, in your reply: which check couldn't run and why, and what they should do: tell me when it's sorted: your next message carries the plan on and runs the check again/u);
  assert.doesNotMatch(said.slice(said.indexOf("The plan's final check couldn't run")).split("\n\n")[0], /Retry|Fix it/u,
    "the report's ask names no Retry or Fix it");
  assert.match(said, new RegExp(literal(reason), "u"));
  assert.match(said, /vibe64-helper check follow c-9/u);
  // The bar: its one line; why is the AI's to say.
  const { current } = await readWorkPlanPage(f.context, { summary: true });
  assert.equal(planWaitingLine(current.step.planState.waiting), "Waiting for you: the final check couldn't run");
});

test("a full test suite the host stopped after 20 failures: the report turn says so", async (t) => {
  const f = await checked(t, hostRunner({ ...FAILED, stoppedAfterFailures: 20 }));
  await fixedOnce(f);
  assert.match(f.sends.at(-1).input.message, /The failure: Stopped after 20 failing tests: something systemic is likely\./u);
});

// The owner, 9 Dec 2026: the explanation always comes, and the state machine stays simple. A final check that leaves the
// plan waiting while the person's own answer runs owes its automatic fix (or, for a check that couldn't run, its report
// turn): Vibe64 starts nothing beside that answer, and starts it through the same path once the answer ends, once only.
test("a final check that fails while the person's answer runs starts its automatic fix, or its report turn, once that answer ends", async (t) => {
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
    // The person's answer runs, as its engine says (never the request's state).
    f.turnRuns();
    const sends = f.sends.length;
    gate.answer(answer);
    await ending;
    assert.equal(f.sends.length, sends, "nothing beside the person's answer");
    return { f, sends };
  }
  // A failure: the automatic fix waits for the answer's end, then goes as Vibe64's own turn, once.
  const failing = await checkBesideAnswer(FAILED);
  assert.deepEqual(fields(await waitingOf(failing.f.context), ["kind", "why", "owed"]),
    { kind: "check-failed", why: "the final check failed", owed: "fix" });
  failing.f.turnIdle();
  await finish(failing.f, "handoff", { involved: false });
  await waitFor(() => failing.f.sends.length > failing.sends);
  assert.equal(failing.f.sends.length, failing.sends + 1, "the automatic fix, and nothing else");
  assert.equal(failing.f.sends.at(-1).input.displayMessage, FIX);
  assert.deepEqual(fields(await readPlanState(failing.f.context), ["phase", "waiting", "automaticFix"]),
    { phase: "building", waiting: undefined, automaticFix: "used" });
  assert.equal(await runState(failing.f.context), "working");
  assert.ok(noticeTexts(failing.f).includes(AUTOMATIC_FIX), noticeTexts(failing.f).join("\n"));
  const fixing = failing.f.sends.length;
  await failing.f.service.reconcile("session-1", failing.f.context);
  assert.equal(failing.f.sends.length, fixing, "once");

  // A check that couldn't run: its report turn waits for the answer's end, then explains it in its reply, once.
  const refused = await checkBesideAnswer({ refusal: { reason: "the test machine refused the check", part: "unit tests", runId: "c-9" } });
  assert.equal((await waitingOf(refused.f.context)).owed, "report");
  refused.f.turnIdle();
  await finish(refused.f, "handoff", { involved: false });
  assert.equal(refused.f.sends.length, refused.sends + 1, "the report turn, and nothing else");
  assert.equal(refused.f.sends.at(-1).input.displayMessage, "Why couldn't the final check run?");
  assert.equal((await waitingOf(refused.f.context)).owed, undefined, "nothing owed any more");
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
  // Its turn runs, as its engine says.
  f.turnRuns();
  const sends = f.sends.length;
  gate.answer(FAILED);
  await ending;
  assert.deepEqual(fields(await waitingOf(f.context), ["kind", "why"]), { kind: "check-failed", why: "the final check failed" });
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
  assert.equal((await waitingOf(g.context)).kind, "check-stopped");
  assert.equal(g.sends.length, 2);

  // Without a host runner, the AI's own check turn reports: after its automatic fix, the check turn's second failure leaves
  // the plan waiting with no report turn after it.
  const h = await fixture(t, { mode: "auto" }, { readyPlan: false, checkRunner: null });
  await implementAndReview(h);
  await finish(h, "wait", { explanation: "unit tests failed." });
  await fixedOnce(h);
  await finish(h, "wait", { explanation: "unit tests still failed." });
  assert.deepEqual(fields(await waitingOf(h.context), ["kind", "why"]), { kind: "check-failed", why: AFTER_ONE_FIX });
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
  assert.equal((await waitingOf(k.context)).kind, "check-failed");
  assert.equal(k.sends.length, 2, "no automatic fix and no report turn beside the goal");
  assert.deepEqual([k.state().status, k.state().error, k.state().displayMessage], ["complete", undefined, undefined],
    "the check's request ended: no report turn prepared to wait for the goal");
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
  assert.doesNotMatch(f.sends.at(-1).input.message, /The person's message comes first/u, "a host check's message never carries the plan");
  assert.equal(await runState(f.context), "checking", "the check goes on");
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

// E81: a pass counts for the tree it ran on. Where the message's answer changed the code meanwhile, the plan waits for
// the person, still on, never Done for code the check didn't see and never run again by itself: the person's next
// message runs it on the new code.
test("a check that passed while a message's answer changed the code leaves the plan waiting, never Done", async (t) => {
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
  const { on, phase, waiting } = await readPlanState(f.context);
  assert.deepEqual([on, phase, waiting.kind, waiting.why], [true, "checking", "check-stale", "the code changed while the final check ran"]);
  assert.match(waiting.message, /The code changed while the plan's final check ran: your next message runs it on the new code\./u);
  assert.equal((await readWorkPlan(f.context)).status, "completed", "not archived: no Done for code the check didn't see");
  assert.equal(runner.calls.whole, 1, "never run again by itself");
});

test("a check a message ran beside that fails leaves the plan waiting with its failure; Stop during a check stops it, the plan waiting", async (t) => {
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
  // Its turn runs, as its engine says.
  f.turnRuns();
  gate.answer(FAILED);
  await ending;
  const failed = await readPlanState(f.context);
  assert.deepEqual([failed.on, failed.phase, failed.waiting.kind, failed.waiting.part], [true, "checking", "check-failed", "unit tests"]);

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
  const stopped = await readPlanState(g.context);
  assert.deepEqual([stopped.on, stopped.phase, stopped.waiting.kind, stopped.waiting.why], [true, "checking", "check-stopped", "the final check was stopped"]);
  held.answer(PASSED);
  await ended;
  assert.deepEqual(await readPlanState(g.context), stopped, "a check that ends after Stop changes nothing");
});

// Item 32, 8 Dec 2026 (the owner: "A plan continues when a person speaks"): a message between the plan's turns no
// longer stops the plan and goes as a request of its own (it did, until then, and only Retry went on). It joins the
// plan's next turn as accepted steering, and that turn starts as it would have.
const STEERED = (messageId, text) => new RegExp(literal(`Accepted steering: ${JSON.stringify([{ messageId, text }])}`), "u");
test("a message between the plan's turns joins its next turn: the plan builds on, and the message is no request of its own", async (t) => {
  const f = await fixture(t, { mode: "auto" }, { readyPlan: false, checkRunner: hostRunner(PASSED) });
  await implement(f);
  const sent = f.sends.length;
  // Between the plan's turns: the running Review and Deslop reported where it got, and its turn's end is still to act
  // on it. (A turn that reported nothing has no next turn coming: a message then carries the plan on itself,
  // assistantRequestState.unit.test.js.)
  await reportOutcome(f, "continue", { involved: true });
  const answer = await f.service.send("session-1", message("m-2", "What does item 1 change?"), f.context);
  assert.deepEqual(fields(answer, ["ok", "delivered", "messageId"]), { ok: true, delivered: true, messageId: "m-2" });
  assert.equal(f.sends.length, sent, "no turn of its own");
  assert.equal(f.receipts.get("m-2")?.text, "What does item 1 change?", "the person's message is in the chat");
  assert.equal(f.state().messageId, "request-1", "the plan's request goes on");
  assert.equal(await runState(f.context), "working", "the message never stops the plan");
  // The running Review and Deslop reports continue and ends: its next turn carries the message.
  await finish(f, "continue");
  assert.equal(f.sends.length, sent + 1);
  assert.match(f.sends.at(-1).input.message, STEERED("m-2", "What does item 1 change?"));
  assert.equal(await runState(f.context), "working");
});

// A joined message is never lost (the owner's promise): one no turn of the plan received, because the plan went to its
// host-run final check or stopped, is answered as a request of the person's own, as a message to a stopped or checking
// plan is. One a turn received is not answered again.
const ANSWER_JOINED = "Answer my message above.";
/** What Router and the turn-end check read: the turn's final reply, under the turn's own message. */
const turnTail = (f) => async () => [{ user: { messageId: f.state().followup?.messageId || f.state().messageId, text: "Please propose validation." },
  assistant: { text: "Add the agreed required-field rule." }, messages: [{ role: "assistant", text: "Add the agreed required-field rule." }] }];
const waitFor = async (check) => { for (let tries = 0; tries < 200 && !await check(); tries += 1) await new Promise((resolve) => setTimeout(resolve, 10)); };
test("a joined message no turn received is answered as the person's own request: beside the host check, or carrying on the plan that waits", async (t) => {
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

  // The implementing turn ended without reporting, so no next turn of it is coming (the owner, 22 Dec 2026): the person's
  // message is the plan's next turn at once, their own words, answering them first.
  const g = await fixture(t, { mode: "auto" }, { readyPlan: false, checkRunner: hostRunner(PASSED) });
  await publishPlanFixture(g.context, planWith().replace("- [x] Required", "- [ ] Required"));
  const { revision } = await readWorkPlan(g.context);
  await g.service.send("session-1", message("request-1", "Implement the saved plan.", { planRevision: revision }), g.context);
  await g.service.send("session-1", message("m-3", "Also rename the Save button"), g.context);
  g.context.runtime.store.readConversationTail = turnTail(g);
  await g.service.afterTurn("session-1", end(g.state()), g.context);
  assert.deepEqual(await runState(g.context), "working", "carried on");
  assert.equal(g.sends.at(-1).input.displayMessage, "Also rename the Save button");
  assert.match(g.sends.at(-1).input.message, new RegExp(`${literal(PERSONS_MESSAGE_FIRST)}\\n\\nAlso rename the Save button\\n\\nContinue implementing the plan`, "u"));
  assert.deepEqual(fields(g.state(), ["stage", "planInvolved"]), { stage: "implementation", planInvolved: true });
});

test("a joined message the plan's next turn received is not answered again when the plan later waits for the person", async (t) => {
  const f = await fixture(t, { mode: "auto" }, { readyPlan: false, checkRunner: hostRunner(PASSED) });
  await implement(f);
  // Between the plan's turns: the running turn reported, and its end is still to act on it.
  await reportOutcome(f, "continue", { involved: true });
  await f.service.send("session-1", message("m-2", "What does item 1 change?"), f.context);
  await finish(f, "continue");
  assert.match(f.sends.at(-1).input.message, STEERED("m-2", "What does item 1 change?"));
  const sent = f.sends.length;
  // That turn ends without reporting: nothing moves (the owner, 22 Dec 2026), and nothing is sent for the message it
  // received; the person reads that the AI stopped without saying where it got.
  f.context.runtime.store.readConversationTail = turnTail(f);
  await f.service.afterTurn("session-1", end(f.state()), f.context);
  assert.equal((await waitingOf(f.context))?.kind, undefined);
  assert.equal(requestView(f.state()), "unreported");
  assert.equal(f.sends.length, sent);
});

test("a message with attachments can't join the plan's next turn: it is refused unsent, the plan building on", async (t) => {
  const f = await fixture(t, { mode: "auto" }, { readyPlan: false, checkRunner: hostRunner(PASSED) });
  await implement(f);
  // Between the plan's turns: the running turn reported, and its end is still to act on it.
  await reportOutcome(f, "continue", { involved: true });
  await assert.rejects(f.service.send("session-1", message("m-2", "Like this", { attachmentIds: ["upload-1"] }), f.context),
    (error) => error.code === "vibe64_assistant_routing_attachments_plan_between_turns" && error.delivery === "not-sent");
  assert.equal(f.state().messageId, "request-1");
  assert.equal(await runState(f.context), "working");
});

test("a hand-over to Senior that couldn't start ends its request saying why; the person's next message carries the plan on", async (t) => {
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
  await f.service.send("session-1", message("m-2", "Also keep the old label."), f.context);
  assert.equal(f.sends.length, sent + 1, "the message reached the AI");
  assert.notEqual(f.sends.at(-1).input.displayMessage, "Senior changes the plan.", "the hand-over that couldn't start never runs");
  assert.match(f.sends.at(-1).input.message, new RegExp(`${literal(PERSONS_MESSAGE_FIRST)}\\n\\nAlso keep the old label\\.`, "u"));
  // The plan is on: the person's message is its next turn.
  assert.deepEqual(fields(f.state(), ["messageId", "status", "planInvolved"]), { messageId: "m-2", status: "working", planInvolved: true });
  assert.equal(await runState(f.context), "working");
});

test("the person's Stop leaves the plan waiting for them, still on; the AI asking something, or two turns without progress, too", async (t) => {
  const f = await fixture(t, { mode: "auto" }, { readyPlan: false, checkRunner: hostRunner(PASSED) });
  await implement(f);
  await f.service.stop("session-1", f.context);
  const { waiting, ...record } = await readPlanState(f.context);
  assert.deepEqual([record.on, record.phase, waiting.kind, waiting.why], [true, "building", "ended", "you stopped the AI's turn"]);
  assert.equal(waiting.message, "Stopped at your request: your next message carries the plan on.");

  const g = await fixture(t, { mode: "auto" }, { readyPlan: false, checkRunner: hostRunner(PASSED) });
  await implement(g);
  await finish(g, "continue", { progress: false });
  assert.equal(await runState(g.context), "working", "one turn without progress goes on");
  await finish(g, "continue", { progress: false });
  assert.deepEqual(fields(await waitingOf(g.context), ["kind", "why"]), { kind: "stalled", why: "2 turns without progress" });
  assert.equal((await readPlanState(g.context)).on, true);
});

// Where the AI needs the person, the plan waits for them, still on, and their reply carries it on as its next turn,
// answered first (15 Dec 2026: no more "reply, then press Retry"). Anything the AI needs from the person (an answer, an
// OK, a choice) is a numbered question, which leaves the plan waiting for their answer.
const ASKED = "[1] Should a blank surname be refused too?\nPossible answers:\n- Yes\n- No";
const NEEDS_ANSWER = { kind: "question", why: "the AI asked you something" };
async function askAtTurnEnd(f) {
  f.context.runtime.store.readConversationTail = async () => [{ user: { messageId: f.state().followup?.messageId || f.state().messageId,
    text: "Execute the plan" }, messages: [{ role: "assistant", text: ASKED }] }];
  await f.service.afterTurn("session-1", end(f.state()), f.context);
  const waiting = await waitingOf(f.context);
  assert.deepEqual(fields(waiting, ["kind", "why"]), NEEDS_ANSWER);
  assert.equal(waiting.message, "The AI needs your answer: your reply in chat carries the plan on.");
  assert.deepEqual(sessionWaitsForPerson({ status: "active", planWaiting: waiting }),
    { needsPerson: true, waitsFor: `Waiting for you: ${NEEDS_ANSWER.why}` }, "a question needs the person");
}
test("the AI's question leaves the plan waiting for the person's answer, asked in Auto or with a wait report in Senior's chat; their reply carries it on", async (t) => {
  // Asked in Junior's implementation.
  const f = await fixture(t, { mode: "auto" }, { readyPlan: false, checkRunner: hostRunner(PASSED) });
  await publishPlanFixture(f.context, planWith().replace("- [x] Required", "- [ ] Required"));
  const { revision } = await readWorkPlan(f.context);
  await f.service.send("session-1", message("request-1", "Implement the saved plan.", { planRevision: revision }), f.context);
  await askAtTurnEnd(f);
  assert.equal((await readPlanState(f.context)).on, true, "waiting, still on");
  // The answer is the plan's next turn: answered first, then the plan goes on.
  await f.service.send("session-1", message("answer-1", "Yes"), f.context);
  assert.deepEqual([await runState(f.context), await waitingOf(f.context)], ["working", undefined]);
  assert.deepEqual(fields(f.state(), ["messageId", "stage", "planInvolved"]), { messageId: "answer-1", stage: "implementation", planInvolved: true });
  const sent = f.sends.at(-1);
  assert.match(sent.input.message, new RegExp(`${literal(PERSONS_MESSAGE_FIRST)}\\n\\nYes\\n\\nContinue implementing the plan`, "u"));
  assert.doesNotMatch(sent.input.message, /resumed the plan where it stopped/u);
  assert.equal(sent.input.displayMessage, "Yes", "the chat shows the person's words");
  assert.equal(sent.selection.modelId, f.assignments.junior.modelId);

  // The person's OK in Senior's direct chat (sas geoff, 11 Dec 2026: a "wait" for the person's OK on AWS changes stopped the
  // plan as "ended"): anything the AI needs from the person is a numbered question, whatever outcome it reports, so the
  // plan waits for their answer, and the session shows it needs them.
  const g = await fixture(t, { mode: "senior" }, { readyPlan: false, checkRunner: hostRunner(PASSED) });
  await publishPlanFixture(g.context, planWith().replace("- [x] Required", "- [ ] Required"));
  await g.service.send("session-1", message("request-2", "Build the plan."), g.context);
  await startPlan(g);
  await reportOutcome(g, "wait", { involved: true, explanation: "Items 5 and 7 wait for your OK on the AWS changes.",
    waitsFor: "your OK on the AWS changes" });
  g.context.runtime.store.readConversationTail = async () => [{ user: { messageId: g.state().messageId, text: "Build the plan." },
    messages: [{ role: "assistant", text: "[1] May I apply the AWS changes for items 5 and 7?\nPossible answers:\n- Yes\n- No" }] }];
  await g.service.afterTurn("session-1", end(g.state()), g.context);
  const waiting = await waitingOf(g.context);
  assert.deepEqual(fields(waiting, ["kind", "why"]), NEEDS_ANSWER);
  assert.equal(sessionWaitsForPerson({ status: "active", planWaiting: waiting }).needsPerson, true);
});

// The owner, 15 Dec 2026: only the person's own messages carry a waiting plan on. Colleague's message (sent for the
// person, through its MCP door) and another session's are requests of their own: the plan waits on, and their reports of
// the plan's revisions are refused, saying only the person's own next message carries it on.
test("a Colleague message never carries a waiting plan on: it is a request of its own, and can't report the plan's revisions", async (t) => {
  const f = await fixture(t, { mode: "auto" }, { readyPlan: false, checkRunner: hostRunner(PASSED) });
  await publishPlanFixture(f.context, planWith().replace("- [x] Required", "- [ ] Required"));
  const { revision } = await readWorkPlan(f.context);
  await f.service.send("session-1", message("request-1", "Implement the saved plan.", { planRevision: revision }), f.context);
  await askAtTurnEnd(f);
  const waiting = await readPlanState(f.context);
  f.context.runtime.store.readConversationTail = ROUTER_TAIL;
  await f.service.send("session-1", colleagueMessage("c-1", "Yes, refuse a blank surname too."), f.context);
  assert.deepEqual(await readPlanState(f.context), waiting, "the plan waits on, as it was");
  assert.deepEqual(fields(f.state(), ["messageId", "planInvolved"]), { messageId: "c-1", planInvolved: false });
  const sent = f.sends.at(-1).input.message;
  assert.match(sent, /\[Vibe64: This chat's plan is waiting for the person, and only their own next message carries it on/u);
  assert.doesNotMatch(sent, /The person's message comes first/u);
  await assert.rejects(reportOutcome(f, "handoff", { involved: true }), (error) => {
    assert.equal(error.code, "vibe64_assistant_workflow_plan_waiting");
    assert.match(error.message, /^This chat's plan is waiting for the person \(the AI asked you something, since [^)]+\): only their own next message carries it on\./u);
    return true;
  });
  await f.service.afterTurn("session-1", end(f.state()), f.context);
  assert.deepEqual(await readPlanState(f.context), waiting);
  // The person's own message then carries it on.
  await f.service.send("session-1", message("answer-1", "Yes"), f.context);
  assert.deepEqual([await runState(f.context), f.state().planInvolved], ["working", true]);
});

test("Colleague's message between a building plan's turns never joins the plan: refused, unsent, the plan's next turn as it was", async (t) => {
  const f = await fixture(t, { mode: "auto" }, { readyPlan: false, checkRunner: hostRunner(PASSED) });
  await implement(f);
  const sent = f.sends.length;
  await assert.rejects(f.service.send("session-1", colleagueMessage("c-1", "What does item 1 change?"), f.context), (error) => {
    assert.deepEqual([error.code, error.delivery], ["vibe64_assistant_routing_colleague_message_plan_between_turns", "not-sent"]);
    assert.match(error.message, /^This chat's plan is between two of its turns, so Colleague's message can't start a turn now\./u);
    return true;
  });
  assert.deepEqual([f.sends.length, f.state().messageId, f.state().steering], [sent, "request-1", []], "nothing joined the plan");
  // The plan's next turn carries no Colleague message.
  await finish(f, "continue");
  assert.doesNotMatch(f.sends.at(-1).input.message, /What does item 1 change\?/u);
});

test("Colleague's request while the plan is on with nothing running is its own: its end neither carries the plan on nor makes it wait", async (t) => {
  const f = await fixture(t, { mode: "auto" }, { readyPlan: false, checkRunner: hostRunner(PASSED) });
  await publishPlanFixture(f.context, planWith().replace("- [x] Required", "- [ ] Required"));
  await writePlanState(f.context, { on: true, phase: "building", at: new Date().toISOString() });
  f.context.runtime.store.readConversationTail = ROUTER_TAIL;
  await f.service.send("session-1", colleagueMessage("c-1", "What does item 1 change?"), f.context);
  assert.deepEqual([f.sends.length, f.state().planInvolved], [1, false]);
  assert.doesNotMatch(f.sends[0].input.message, /The person's message comes first/u);
  await f.service.afterTurn("session-1", end(f.state()), f.context);
  assert.equal(f.sends.length, 1, "nothing of the plan starts after it");
  assert.deepEqual(fields(await readPlanState(f.context), ["on", "phase", "waiting"]), { on: true, phase: "building", waiting: undefined });
});

// A plan whose AI waits for something outside the chat (another session's commit, a deploy, a test machine, a release,
// a person outside the chat) says what, in the AI's own words from its wait report ("Waiting for: <what>"), never "the AI
// needs your answer" when nothing was asked (14 Dec 2026: "nobody is asking questions?"). Only the person's own next
// message carries it on (the owner, 15 Dec 2026); another session's message is a request of its own. A wait report that
// doesn't say what it waits for is refused.
test("a plan whose AI waits for something outside the chat says what, in the AI's words; only the person's next message carries it on", async (t) => {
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
    const waiting = await waitingOf(f.context);
    assert.deepEqual(fields(waiting, ["kind", "why", "message"]), { kind: "outside", why: waitsFor, message: explanation });
    assert.equal((await readPlanState(f.context)).on, true);
    assert.deepEqual(sessionWaitsForPerson({ status: "active", planWaiting: waiting }), { needsPerson: true, waitsFor: `Waiting for: ${waitsFor}` });
    f.context.runtime.store.readConversationTail = ROUTER_TAIL;
    // Another session's message is a request of its own: the plan waits on.
    if (index === 0) {
      const record = await readPlanState(f.context);
      await f.service.send("session-1", projectMessage("pm-1", "Recordings committed at abc123."), f.context);
      assert.deepEqual(await readPlanState(f.context), record, "the plan waits on");
      assert.deepEqual(fields(f.state(), ["messageId", "planInvolved"]), { messageId: "pm-1", planInvolved: false });
      assert.match(f.sends.at(-1).input.message, new RegExp(literal(PROJECT_MESSAGE_NOTE), "u"));
      await f.service.afterTurn("session-1", end(f.state()), f.context);
    }
    // The person's next message carries it on as its next turn.
    const next = message("person-1", index === 0 ? "The shop session has committed." : "The staging deploy finished.");
    await f.service.send("session-1", next, f.context);
    assert.deepEqual([await runState(f.context), await waitingOf(f.context)], ["working", undefined], "the plan builds again");
    assert.deepEqual(fields(f.state(), ["messageId", "stage", "planInvolved"]), { messageId: "person-1", stage: "implementation", planInvolved: true });
    const sent = f.sends.at(-1).input;
    assert.match(sent.message, new RegExp(`${literal(PERSONS_MESSAGE_FIRST)}\\n\\n${literal(next.message)}\\n\\nContinue implementing the plan`, "u"));
    assert.equal(sent.displayMessage, next.message, "the chat shows the message as sent");
  }
});

// 16 Dec 2026: "Waiting for: session …'s move of public into public/ to save" stayed on a session for hours after that
// save, while the turn of the message that said so applied the work and reported it finished. The AI's later report in
// the chat, from a request beside the waiting plan, is its latest word on that wait; the plan still waits for the
// person's own message.
test("a plan waiting outside the chat waits for what the AI last said: a later wait renames it, any other report ends it", async (t) => {
  const f = await fixture(t, { mode: "auto" }, { readyPlan: false, checkRunner: hostRunner(PASSED) });
  await publishPlanFixture(f.context, planWith().replace("- [x] Required", "- [ ] Required"));
  const { revision } = await readWorkPlan(f.context);
  await f.service.send("session-1", message("request-1", "Implement the saved plan.", { planRevision: revision }), f.context);
  await finish(f, "wait", { explanation: "Item 1 needs the shop session's recordings.", waitsFor: "the shop session to commit its recordings" });
  assert.equal((await waitingOf(f.context)).kind, "outside");
  // Router gives Colleague's messages to Senior, who may report the work complete.
  f.router.respond = async () => ({ ok: true, text: '{"mode":"senior","reason":"implementation"}' });
  /** Colleague's message, whose turn reports `decision` and ends. */
  const reported = async (messageId, decision, extra) => {
    f.context.runtime.store.readConversationTail = ROUTER_TAIL;
    await f.service.send("session-1", colleagueMessage(messageId, "The shop session committed its recordings."), f.context);
    await reportOutcome(f, decision, extra);
    f.context.runtime.store.readConversationTail = async () => [{ user: { messageId, text: "The shop session committed." },
      assistant: { text: "Done." }, messages: [{ role: "assistant", text: "Done." }] }];
    await f.service.afterTurn("session-1", end(f.state()), f.context);
    return waitingOf(f.context);
  };
  const renamed = await reported("c-1", "wait", { explanation: "Recordings applied; item 1 needs the deploy.", waitsFor: "the staging deploy to finish" });
  assert.deepEqual(fields(renamed, ["kind", "why", "message"]),
    { kind: "outside", why: "the staging deploy to finish", message: "Recordings applied; item 1 needs the deploy." });
  const left = await reported("c-2", "complete", { explanation: "The deploy finished: item 1 is applied and proven." });
  assert.deepEqual(fields(left, ["kind", "message"]), { kind: "ended", message: "The deploy finished: item 1 is applied and proven." });
  assert.deepEqual(sessionWaitsForPerson({ status: "active", planWaiting: left }),
    { needsPerson: true, waitsFor: "Waiting for you: the AI went on from what it waited for" });
  assert.equal((await readPlanState(f.context)).on, true, "the plan still waits for the person's own message");
  // Any other wait is the person's: a report beside it leaves it as it is.
  const before = await readPlanState(f.context);
  await reported("c-3", "wait", { waitsFor: "the release" });
  assert.deepEqual(await readPlanState(f.context), before);
});

test("where the AI that needs the person had completed the plan, the reply is answered first, then the final check runs", async (t) => {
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
  // One turn answers the person first, on Senior; no check runs beside it.
  const sent = f.sends.at(-1);
  assert.match(sent.input.message, /\[Vibe64: The person's message comes first: answer it or do what it asks\. When your turn ends, Vibe64 runs the plan's final check again by itself/u);
  assert.match(sent.input.message, /\n\nYes/u);
  assert.equal(sent.selection.modelId, f.assignments.senior.modelId);
  assert.deepEqual([await runState(f.context), runner.calls.whole], ["working", 0]);
  // Its end runs the final check, whose pass makes the plan Done.
  const gate = runner.hold();
  const ending = f.service.afterTurn("session-1", end(f.state()), f.context);
  await gate.started;
  assert.equal(await runState(f.context), "checking");
  gate.answer(PASSED);
  await ending;
  assert.equal(await readWorkPlan(f.context), null, "the check's pass made the plan Done");
});

// An interruption is the engine's, never an act of the request's (the owner, 22 Dec 2026): the plan builds on, waiting for
// no one, and its request stays open, read as the AI having stopped without saying where it got, with Continue
// (assistantRequestState.js requestView). The chat's red entry says what ended the turn; nothing goes on by itself
// (7 Dec 2026).
test("a plan turn the AI's error or a lost connection ends leaves the plan building and its request open for Continue; its red entry says why", async (t) => {
  for (const [error, headline] of [
    ["", /^The AI stopped with an error at \d\d:\d\d UTC\.\n/u],
    ["The connection to Codex was lost.", /^The connection to the AI was lost at \d\d:\d\d UTC: The connection to Codex was lost\.\n/u],
    ["Not logged in · Please run /login", /^The AI account needs signing in again at \d\d:\d\d UTC: Not logged in · Please run \/login\.\n/u]
  ]) {
    const f = await fixture(t, { mode: "auto" }, { readyPlan: false, checkRunner: hostRunner(PASSED) });
    await implement(f);
    const sends = f.sends.length;
    await f.service.afterTurn("session-1", { payload: { agentRun: { active: false, state: "failed", error, providerTurnId: f.state().turnId } } }, f.context);
    const { on, phase, waiting } = await readPlanState(f.context);
    assert.deepEqual([on, phase, waiting], [true, "building", undefined], error);
    assert.deepEqual([f.state().status, f.state().error, requestView(f.state())], ["working", undefined, "unreported"], error);
    assert.ok(noticeTexts(f).some((text) => headline.test(text)), noticeTexts(f).join("\n---\n"));
    assert.equal(f.sends.length, sends, "nothing goes on by itself");
  }
});

test("no step limit: Building chains the AI's own continue turns for as long as they make progress", async (t) => {
  const f = await fixture(t, { mode: "auto" }, { readyPlan: false, checkRunner: hostRunner(PASSED) });
  await implement(f);
  for (let turn = 0; turn < 10; turn += 1) await finish(f, "continue");
  assert.equal(f.sends.length, 12);
  assert.equal(f.state().status, "working");
  assert.equal(await runState(f.context), "working");
});

test("without a host runner, one AI turn runs the final check in Checking; its failure gets the automatic fix, and a second leaves the plan waiting with its report", async (t) => {
  const f = await fixture(t, { mode: "auto" }, { readyPlan: false, checkRunner: null });
  await implementAndReview(f);
  assert.equal(await runState(f.context), "checking");
  assert.match(f.sends.at(-1).input.message, /final check/u);
  await finish(f, "wait", { explanation: "unit tests failed: tests/form.test.js rejects a blank name (expected 400, got 200)." });
  // The automatic fix, told what the check turn reported.
  assert.equal(await runState(f.context), "working");
  assert.equal(f.sends.at(-1).input.displayMessage, FIX);
  assert.match(f.sends.at(-1).input.message, /expected 400, got 200/u);
  await fixedOnce(f);
  assert.equal(await runState(f.context), "checking", "the check turn runs again");
  await finish(f, "wait", { explanation: "unit tests still fail: tests/form.test.js rejects a blank name (expected 400, got 200)." });
  const { on, phase, waiting } = await readPlanState(f.context);
  assert.deepEqual([on, phase, waiting.kind, waiting.why], [true, "checking", "check-failed", "the final check still fails after one fix"]);
  assert.match(waiting.message, /still fail/u);
  assert.equal((await readWorkPlan(f.context)).status, "completed");
});

test("without a host runner, the AI turn's pass finishes the plan", async (t) => {
  const f = await fixture(t, { mode: "auto" }, { readyPlan: false, checkRunner: null });
  await implementAndReview(f);
  await finish(f, "complete", { explanation: "lint and unit tests passed." });
  assert.equal(await readWorkPlan(f.context), null);
});

// Coordinator's decision, 7 Dec 2026: only an orderly restart (a planned stop or an update) keeps the plan's state; after
// a crash the plan waits for the person, and a check that crashed the editor never reruns itself in a loop.
for (const [cause, reruns] of [["restart", true], ["update", true], ["crash", false]]) {
  test(`after ${cause === "crash" ? "a crash" : `an orderly ${cause}`}, a plan that was Checking ${reruns ? "runs its whole final check again" : "waits for the person, and nothing runs until their next message"}`, async (t) => {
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
      const { on, phase, waiting } = await readPlanState(f.context);
      assert.deepEqual([on, phase, waiting.kind, waiting.why], [true, "checking", "interrupted", "Vibe64 stopped during the final check"]);
      await next.reconcile("session-1", f.context);
      assert.equal(runner.calls.whole, 1, "nothing runs until the person's next message");
    }
    gate.answer(PASSED);
    await ending;
  });
}

// Review findings on the simple plan machine (7 Dec 2026), each the way a plan got stuck or a message was refused.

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
  assert.equal(await runState(f.context), "working");

  // An AI turn ran it (a host without a runner): its pass goes to the review too. The plan's state says Checking, as
  // every editor since 8 Dec 2026 writes it: whether the turn works the plan is the plan's state's to say (worksPlan,
  // 11 Dec 2026), and no reader is kept for data from before it (the owner, 10 Dec 2026: no shims, no past).
  const g = await fixture(t, { mode: "auto" }, { readyPlan: false, checkRunner: null });
  await publishPlanFixture(g.context, planWith());
  await g.service.send("session-1", message("request-1", "Implement the saved plan.", { planRevision: (await readWorkPlan(g.context)).revision }), g.context);
  g.metadata.assistant_routing_request = JSON.stringify({ ...g.state(), wholeChecks: { status: "run" } });
  await writePlanState(g.context, { on: true, phase: "checking", at: "2026-12-07T09:00:00.000Z" });
  await finish(g, "complete", { explanation: "lint and unit tests passed." });
  assert.equal((await readWorkPlan(g.context))?.status, "active", "the plan is not archived");
  assert.deepEqual([g.state().stage, g.state().planReview, g.state().wholeChecks], ["review", true, undefined]);
  assert.equal(g.sends.at(-1).input.displayMessage, "Senior reviews and deslops the plan's changes.");

  // Paused as that check ran, the plan starts no review: it waits for the person's Resume, Building again.
  const h = await fixture(t, { mode: "auto" }, { readyPlan: false, checkRunner: null });
  await publishPlanFixture(h.context, planWith());
  await h.service.send("session-1", message("request-1", "Implement the saved plan.", { planRevision: (await readWorkPlan(h.context)).revision }), h.context);
  h.metadata.assistant_routing_request = JSON.stringify({ ...h.state(), wholeChecks: { status: "run" } });
  await writePlanState(h.context, { on: false, phase: "checking", at: "2026-12-07T09:00:00.000Z" });
  const sent = h.sends.length;
  await finish(h, "complete", { explanation: "lint and unit tests passed." });
  assert.equal(h.sends.length, sent, "no review turn while paused");
  assert.equal((await readWorkPlan(h.context))?.status, "active", "the plan is not archived");
  assert.equal(await runState(h.context), "paused");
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
  // Between Senior's turns: its change is saved and reported, and its turn's end is still to act on it.
  await writePlan(f, (text) => text.replace("- [ ] Required-name validation", "- [ ] Required-name validation\n- [ ] Blank surname"), "senior");
  await reportOutcome(f, "handoff", { involved: true, progress: false });
  const sent = f.sends.length;
  await f.service.send("session-1", message("m-2", "Actually, keep the old label."), f.context);
  assert.equal(f.sends.length, sent, "no turn of its own");
  assert.deepEqual([f.state().messageId, f.state().steering.map(({ messageId }) => messageId)], ["request-1", ["m-2"]]);
  assert.equal(await runState(f.context), "working");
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
  assert.equal(await runState(f.context), "working");
  await f.service.afterTurn("session-1", end(f.state()), f.context);
  assert.deepEqual(fields(f.state(), ["stage", "resolvedMode", "resumeImplementation"]), { stage: "planning", resolvedMode: "senior", resumeImplementation: true });
  assert.equal(f.sends.at(-1).input.displayMessage, "Senior changes the plan.");
  assert.match(f.sends.at(-1).input.message, STEERED("steer-1", "Also add a surname check to the plan."));
  assert.equal(await runState(f.context), "working");
  // Senior changes the plan in its own turn and reports handoff: Junior's implementation resumes by itself.
  await writePlan(f, (text) => text.replace("- [ ] Required-name validation", "- [ ] Required-name validation\n- [ ] Blank surname"), "senior");
  const sent = f.sends.length;
  await finish(f, "handoff");
  assert.equal(f.sends.length, sent + 1, "the implementation resumed by itself");
  assert.deepEqual(fields(f.state(), ["stage", "resolvedMode", "resumeImplementation"]), { stage: "implementation", resolvedMode: "junior", resumeImplementation: undefined });
  assert.match(f.sends.at(-1).input.message, /Senior has changed it, so read it again and work its remaining items/u);
  assert.equal(f.sends.at(-1).selection.modelId, f.assignments.junior.modelId);
  assert.equal(await runState(f.context), "working");
});

test("an error ending the final check leaves the plan waiting for the person, saying why: it never stays Checking with nothing running", async (t) => {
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
  const { on, phase, waiting } = await readPlanState(f.context);
  assert.deepEqual([on, phase, waiting.kind], [true, "checking", "check-not-run"]);
  assert.match(waiting.message, /the chat's log is not writable/u);
  assert.equal(f.state().status, "complete", "nothing is left to continue: the person's next message goes on");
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
  assert.equal(await runState(f.context), "working", "the steer never stops the plan");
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
  assert.equal(await runState(f.context), "working", "not stopped");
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
  assert.equal(await runState(f.context), "working", "a person's message never stops the plan");
  assert.equal(f.sends.length, sent + 1, "the step goes on with a turn of its own");
  assert.match(f.sends.at(-1).input.message, STEERED("steer-1", "Also keep the old label."));
});

// 12 Dec 2026: the turn a steer made end without a report of its own counted as a turn without progress, so the person's
// message to a plan whose earlier turn made none stopped it ("Two turns reported no progress"). It counts as neither now.
// And a steer into Senior's change to a building plan joined nothing, so the change's report stood whatever the person
// said; it joins that change as any plan turn's steer does, and Senior goes on with it.
// The AI's report stands until it reports again (one truth, 22 Dec 2026): the steered turn's end acts on it, counting its
// progress as reported, and the step's next turn reads the steer.
test("a turn the person steered after its report goes on with that report, its next turn reading the steer, and Senior's change to a building plan takes the steer too", async (t) => {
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
    assert.equal(planRunState(record), "working", record?.waiting?.message);
    assert.equal(f.sends.length, sent + 1, "the step goes on with a turn of its own");
    assert.match(f.sends.at(-1).input.message, STEERED(steer.messageId, steer.message));
    return stalled;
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
  assert.equal(f.state().stalledTurns, 0, "its report said it made progress");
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
  const stalled = await steered(g);
  // Senior's saved change hands the implementation back, Junior's in Auto, with the steer.
  assert.deepEqual(fields(g.state(), ["stage", "resolvedMode", "resumeImplementation"]), { stage: "implementation", resolvedMode: "junior", resumeImplementation: undefined });
  assert.equal(g.sends.at(-1).input.displayMessage, "Continue implementation.");
  assert.equal(g.state().stalledTurns, stalled + 1, "its report said it made no progress");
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
  // Implement plan turned the plan on: the person's message is its next turn, answered first, never joined to nothing.
  assert.match(f.sends.at(-1).input.message, new RegExp(`${literal(PERSONS_MESSAGE_FIRST)}\n\nIs it running\\?`, "u"));
  assert.deepEqual([await runState(f.context), f.state().messageId, f.state().planInvolved], ["working", "m-2", true]);
});

// Senior's change to a building plan works the plan (worksPlan: it is Building): its question stops the plan, which never reads
// Building with nothing to build it (10 Dec 2026); the person's reply, then Retry, carries the plan on (11 Dec 2026).
test("Senior's question while it changes a building plan leaves the plan waiting: the person's reply carries it on", async (t) => {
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
  assert.equal((await waitingOf(f.context))?.kind, "question", "the plan waits for the answer, never Building with nothing running");
  const sent = f.sends.length;
  await f.service.send("session-1", message("answer-1", "Yes"), f.context);
  assert.equal(f.sends.length, sent + 1, "the answer reached the AI");
  assert.match(f.sends.at(-1).input.message, new RegExp(`${literal(PERSONS_MESSAGE_FIRST)}\\n\\nYes\\n\\nContinue implementing the plan`, "u"));
  assert.deepEqual([f.state().messageId, f.state().status, f.state().planInvolved], ["answer-1", "working", true]);
  assert.equal(await runState(f.context), "working", "the answer carries the plan on");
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
  assert.equal(await runState(f.context), "working", "not stopped");
  assert.equal(f.state().messageId, planRequest.messageId, "the plan's own request goes on");
  // Between the plan's turns (the running turn reported, and its end is still to act on it) it starts no turn of its
  // own, which would leave the plan Building with nothing working it.
  await reportOutcome(f, "continue", { involved: true });
  await assert.rejects(f.service.send("session-1", projectMessage("pm-2", "Please run vibe64-helper session update."), f.context),
    (error) => error.code === "vibe64_assistant_routing_project_message_plan_between_turns" && error.delivery === "not-sent");
  assert.equal(await runState(f.context), "working", "not stopped");
  assert.equal(f.state().messageId, planRequest.messageId);
  // The person's message between the plan's turns joins the next one (item 32; until then it stopped the plan).
  await f.service.send("session-1", message("m-3", "What does item 1 change?"), f.context);
  assert.equal(await runState(f.context), "working");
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

test("at a plan waiting for the person, another session's message hears it is a request of its own, and the plan waits on", async (t) => {
  const f = await fixture(t, { mode: "auto" }, { readyPlan: false, checkRunner: hostRunner(PASSED) });
  await implement(f);
  await f.service.stop("session-1", f.context);
  const waiting = await readPlanState(f.context);
  assert.equal(waiting.waiting.kind, "ended");
  f.context.runtime.store.readConversationTail = ROUTER_TAIL;
  await f.service.send("session-1", projectMessage("pm-1", "Please run vibe64-helper session update."), f.context);
  const sent = f.sends.at(-1).input.message;
  assert.match(sent, new RegExp(literal(PROJECT_MESSAGE_NOTE), "u"));
  assert.doesNotMatch(sent, /This chat's plan is waiting for the person|The person's message comes first/u);
  assert.deepEqual(await readPlanState(f.context), waiting, "the plan waits on as it was");
  assert.equal(f.state().planInvolved, false);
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

// 21 Dec 2026, mobilynet: the final check couldn't run (no test machine could take it) and Vibe64's turn explaining it
// stayed open, polling. The bar read "Waiting for you" with no Retry, and a typed "retry" only steered that turn. Every
// stop shows its reason and Retry, and plan state has one truth (the owner): while that turn runs it is the state, and
// Retry waits for it; once it ends the plan needs the person, and Retry (Resume of the waiting plan) runs the check again.
test("a final check that couldn't run offers Retry: held while the explaining turn runs, then it runs the check again", async (t) => {
  const runner = hostRunner({ refusal: { reason: "no test machine can take it", part: "unit tests", runId: "c-9" } }, PASSED);
  const f = await checked(t, runner);
  const waiting = await waitingOf(f.context);
  assert.equal(waiting.kind, "check-not-run");
  // The session as it reads: its engine's turn (agentSession.turn) says whether the AI works, never the request's state.
  let turn = { active: true, id: f.state().turnId };
  const session = () => ({ status: "active", planWaiting: waiting, agentSession: { turn },
    metadata: { assistant_routing_request: JSON.stringify({ schemaVersion: 8, delivery: "accepted", stage: f.state().stage, status: f.state().status }) } });
  const retry = (messageId) => f.service.send("session-1", { messageId, message: "Resume", planAction: "resume", submissionKind: "send" }, f.context);
  assert.equal(f.state().status, "working", "the turn explaining why it couldn't run");
  f.turnRuns();
  assert.deepEqual(sessionWaitsForPerson(session()), { needsPerson: false, waitsFor: "" }, "a running turn is work, not the person's");
  await assert.rejects(retry("retry-1"), (error) => {
    assert.deepEqual([error.code, error.delivery], ["vibe64_assistant_routing_plan_resume_turn_active", "not-sent"]);
    return true;
  });
  assert.equal(runner.calls.whole, 1);
  f.turnIdle();
  turn = { active: false };
  await f.service.afterTurn("session-1", end(f.state()), f.context);
  assert.deepEqual(sessionWaitsForPerson(session()), { needsPerson: true, waitsFor: "Waiting for you: the final check couldn't run" });
  const answer = await retry("retry-2");
  assert.equal(answer.verification, "running");
  await f.service.close();
  assert.equal(runner.calls.whole, 2, "Retry ran the final check again");
  assert.equal(await readWorkPlan(f.context), null, "its pass makes the plan Done");
});
