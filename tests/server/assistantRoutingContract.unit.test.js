import assert from "node:assert/strict";
import test from "node:test";
import { assistantRoutingOutcomeNotice, assistantWorkflowInstructions } from "@local/vibe64-runtime/shared/assistantRouting";
import {
  ASSISTANT_FULL_TEST_SUITE_MESSAGE,
  ASSISTANT_PLAN_CHECK_MESSAGE,
  ASSISTANT_WHOLE_CHECKS_INSTRUCTION,
  assistantWholeChecksInstructions,
  planNoWholeChecks
} from "@local/vibe64-runtime/shared/assistantWholeChecks";
import { CHECK_FAILED_AFTER_FIX, PLAN_WAITING_WHY, planWaitingLine } from "../../packages/vibe64-terminals/src/shared/planState.js";
import { workPlanInstructions } from "../../packages/vibe64-terminals/src/server/assistantWorkPlanInstructions.js";
import {
  PLAN_CHECKING_NOTE,
  PLAN_PAUSED_NOTE,
  PLAN_SAVE_WAITS,
  PLAN_WAITING_NOTE,
  PROJECT_MESSAGE_NOTE
} from "../../packages/vibe64-terminals/src/server/assistantRoutingDelivery.js";
import { FIX_RECHECKS, NEEDS_ANSWER, PAUSED_REPORT, waitingReport } from "../../packages/vibe64-terminals/src/server/assistantRoutingOutcomes.js";
import { AUTOMATIC_FIX_NOTICE, checkStop, reportWords } from "../../packages/vibe64-terminals/src/server/assistantRoutingPlanChecks.js";
import { STOPPED_CHECK, STOPPED_TURN } from "../../packages/vibe64-terminals/src/server/assistantRoutingCancellation.js";
import { fixRequest } from "../../packages/vibe64-terminals/src/server/assistantRoutingAdmission.js";
import { interruptionStop } from "../../packages/vibe64-terminals/src/server/turnInterruptions.js";
import { ASSISTANT_TOOL_DESCRIPTIONS } from "../../packages/vibe64-sessions/src/server/assistantContracts.js";

// Item 10 of "A plan is on until you pause it" (15 Dec 2026): everything the AI (and Colleague) is told about plans says
// the new rules. A plan has no Stopped state, no Retry and no Fix it: where it can't go on by itself it waits for the
// person, still on, and the person's own next message carries it on. "Fix it with AI" is another feature (a chat mode)
// and keeps its name.
const OLD_PLAN_WORDS = /\bRetry\b|Fix it(?! with AI)|press Retry|reply, then|Plan stopped|stopped plan|plan stops/u;
// The rule the outcome contract used to state: any message, also another session's, carried a waiting plan on.
const ANY_MESSAGE = /this chat receives|the person's or another session's|the next message the session receives/u;

const FAILED = {
  kind: "check-failed",
  why: PLAN_WAITING_WHY["check-failed"],
  message: "The plan's final check failed in one part: unit tests (npm test) exited 1.",
  firstLines: ["AssertionError: expected 400, got 200"],
  log: "vibe64-helper check follow c-8"
};
const NOT_RUN = { kind: "check-not-run", why: PLAN_WAITING_WHY["check-not-run"], message: "The plan's final check couldn't run: no test machine." };

/** Every text the AI or Colleague reads about a plan, by name. */
function planTexts() {
  const texts = {};
  for (const mode of ["auto", "senior", "junior"]) {
    for (const stage of ["planning", "implementation", "review"]) {
      for (const fullTestSuite of [true, false]) {
        texts[`outcome contract (${mode}, ${stage}, full suite ${fullTestSuite})`] =
          assistantWorkflowInstructions({ mode, stage, workflow: true, resumeImplementation: true, reviewsPlan: true }, { fullTestSuite });
      }
    }
  }
  for (const role of ["senior", "junior"]) {
    for (const fullTestSuite of [true, false]) {
      texts[`work-plan instructions (${role}, full suite ${fullTestSuite})`] = workPlanInstructions(role, { autoOutcome: true, auto: true, fullTestSuite });
    }
  }
  Object.assign(texts, {
    "wait notice": assistantRoutingOutcomeNotice({
      messageId: "m-1", mode: "auto", stage: "implementation", outcome: { decision: "wait", turnId: "t-1", waitsFor: "a release", explanation: "It waits." }
    }).text,
    "whole checks instruction": ASSISTANT_WHOLE_CHECKS_INSTRUCTION,
    "whole checks outcome": assistantWholeChecksInstructions(),
    "plan check message": ASSISTANT_PLAN_CHECK_MESSAGE,
    "full test suite message": ASSISTANT_FULL_TEST_SUITE_MESSAGE,
    "no whole checks (on)": planNoWholeChecks(true),
    "no whole checks (off)": planNoWholeChecks(false),
    "paused note": PLAN_PAUSED_NOTE,
    "save note": PLAN_SAVE_WAITS,
    "waiting note": PLAN_WAITING_NOTE,
    "checking note": PLAN_CHECKING_NOTE,
    "another session's note": PROJECT_MESSAGE_NOTE,
    "needs answer": NEEDS_ANSWER,
    "automatic fix's rule": FIX_RECHECKS,
    "paused report": PAUSED_REPORT,
    "waiting report": waitingReport({ why: PLAN_WAITING_WHY.question }, "10:00"),
    "automatic fix notice": AUTOMATIC_FIX_NOTICE,
    "stopped turn": STOPPED_TURN.message,
    "stopped check": STOPPED_CHECK.message,
    "check stopped": checkStop({ refusal: { reason: "stopped" } }).message,
    "after-fix line": planWaitingLine({ kind: "check-failed", why: CHECK_FAILED_AFTER_FIX }),
    "automatic fix request": fixRequest(FAILED, "auto", { revision: "r-1" }, true).message,
    "person's fix request": fixRequest(FAILED, "senior", { revision: "r-1" }, true, { message: "Why?" }).message,
    "report of a failure": reportWords(FAILED, false).message,
    "report of a failure after the fix": reportWords(FAILED, true).message,
    "report of a check that couldn't run": reportWords(NOT_RUN, false).message,
    "inspect session tool": ASSISTANT_TOOL_DESCRIPTIONS.inspectSession,
    "send message tool": ASSISTANT_TOOL_DESCRIPTIONS.sendAgentMessage
  });
  for (const why of Object.values(PLAN_WAITING_WHY)) texts[`waiting line: ${why}`] = planWaitingLine({ kind: "question", why });
  for (const cause of ["crash", "engine", "connection", "overloaded", "failed", "sign-in", "usage-limit"]) {
    texts[`interruption: ${cause}`] = interruptionStop({ cause }).error;
  }
  return texts;
}

test("no plan text the AI or Colleague reads names Retry, Fix it or \"reply, then press Retry\"", () => {
  for (const [name, text] of Object.entries(planTexts())) {
    assert.equal(typeof text, "string", name);
    assert.ok(text.length > 0, name);
    assert.doesNotMatch(text, OLD_PLAN_WORDS, name);
    assert.doesNotMatch(text, ANY_MESSAGE, name);
  }
});

test("both copies of the outcome contract keep wait's waitsFor and say the person's next message carries a waiting plan on", () => {
  for (const mode of ["auto", "senior"]) {
    const contract = assistantWorkflowInstructions({ mode, stage: "implementation" });
    assert.match(contract, /gives waitsFor, one line in your own words naming what it waits for, which the person reads as "Waiting for: <waitsFor>"/u, mode);
    assert.match(contract, /a plan that waits shows Waiting for you, still on, and the person's next message carries it on\./u, mode);
  }
});

test("every note on a waiting plan says the person's next message carries it on, and a paused plan only their Resume", () => {
  assert.match(ASSISTANT_WHOLE_CHECKS_INSTRUCTION,
    /A failure gets one automatic fix and this check once more; failing again, the plan waits for the person, whose next message carries it on\./u);
  for (const role of ["senior", "junior"]) {
    assert.match(workPlanInstructions(role, { fullTestSuite: true }),
      /when it fails Vibe64 sends one fix by itself and runs the check again; failing again, or unable to run, the plan stays on and waits for the person with what failed, and the person's next message carries it on \(one more fix and check\)\./u, role);
  }
  assert.match(PLAN_WAITING_NOTE, /only their own next message carries it on/u);
  assert.match(waitingReport({ why: PLAN_WAITING_WHY.ended }), /only their own next message carries it on/u);
  // A code change during the final check leaves it to the person's next message, never Resume (which only a paused
  // plan needs).
  assert.match(PLAN_CHECKING_NOTE, /the plan waits for the person, still on, and the person's next message runs it on the new code\./u);
  assert.doesNotMatch(PLAN_CHECKING_NOTE, /Resume/u);
  assert.match(STOPPED_TURN.message, /your next message carries the plan on/u);
  assert.match(NEEDS_ANSWER, /your reply in chat carries the plan on/u);
  assert.match(PLAN_PAUSED_NOTE, /paused by the person/u);
  assert.match(PAUSED_REPORT, /only the person's Resume carries it on/u);
  assert.match(ASSISTANT_TOOL_DESCRIPTIONS.inspectSession, /the person's own next message carries it on, never Colleague's or another session's/u);
  assert.match(ASSISTANT_TOOL_DESCRIPTIONS.inspectSession, /planPaused is true while the person has paused the plan/u);
  assert.match(ASSISTANT_TOOL_DESCRIPTIONS.sendAgentMessage, /the person's own next message carries it on/u);
  assert.match(ASSISTANT_TOOL_DESCRIPTIONS.sendAgentMessage, /you neither pause nor resume a plan/u);
  assert.doesNotMatch(ASSISTANT_TOOL_DESCRIPTIONS.sendAgentMessage, /passAction=(continue|fix)/u);
});
