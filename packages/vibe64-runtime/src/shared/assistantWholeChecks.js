/**
 * A plan's final check: the project's whole-project checks (each entry of its Stack's `## Verification`, such as one
 * whole run of the test suite), run once, at the plan's end, after its Review and Deslop, so it proves the reviewed
 * code. No implementing turn runs them, and neither does the Review and Deslop: Vibe64 runs them itself (the
 * terminals' assistantRoutingPlanChecks.js), on the host's check runner where the host has one. Without one, one AI
 * turn runs them (`wholeChecks: { status: "run" }` on the request) and reports pass or fail, the same Checking state:
 * it runs them, fixes nothing and reports; a failure gets one automatic fix and the check again, and a second
 * failure leaves the plan on, waiting for the person, the turn's reply its explanation, until the person's next
 * message carries it on (one more fix and check). A request an earlier release left asking the person
 * (`wholeChecks.status` "asked", "declined" or "offered") is read as an ordinary finished request: nothing shows or
 * answers that question any more.
 */

// What the AI's plan texts say in place of the final check when the chat's "Run full test suite after plan" switch is
// off (assistantRoutingPlanChecks.js then finishes the plan without one).
const PLAN_NO_FULL_TEST_SUITE = "This chat runs no full test suite after the plan: once the plan's Review and Deslop completes it, the plan is Done.";

/**
 * No step of a plan runs the whole-project checks; with the switch on, Vibe64 runs them once, at the plan's end.
 * @param {boolean} fullTestSuite the chat's "Run full test suite after plan" switch
 */
function planNoWholeChecks(fullTestSuite = true) {
  return "No step of a plan runs the whole-project checks (such as one whole run of the test suite): not an implementation turn and not the plan's Review and Deslop. " +
    (fullTestSuite
      ? "Once the plan is reported finished and its Review and Deslop has completed it, Vibe64 runs them once itself as the plan's final check, so never run or ask about them yourself."
      : `${PLAN_NO_FULL_TEST_SUITE} Never run or ask about them yourself.`);
}

// How the person reads that turn's step.
const WHOLE_CHECKS_LABEL = "The plan's final check";

// What the AI turn that runs the plan's final check is asked, before its request's own words.
const ASSISTANT_PLAN_CHECK_MESSAGE = "The plan is built and reviewed: run its final check now, once (this host has no check runner).";

/**
 * How every AI turn that deals with failing checks (the report turn, the fix turn, Run the full test suite and the AI-run final
 * check) treats a failure: the environment it ran in first, then the code; environmental only with that evidence.
 */
const CHECK_ENVIRONMENT_FIRST = "Before treating a failing check as a defect in the code, check the environment it ran in: " +
  "the services and database (`vibe64-helper services`, `vibe64-helper session status --json`), the test machine and its log " +
  "(`vibe64-helper check status` / `check follow <id>` where the host has them), the browser runtime, ports and test data. " +
  "Browser tests that fail together usually share an environmental cause. Call a failure environmental only with that " +
  "evidence, and say what it is; with none, treat it as the code's.";

/**
 * What the person's Run the full test suite asks (the terminals' assistantRoutingAdmission.js), a Senior request of its
 * own: their Run is the OK the AI's rules ask for before a whole run. It names no host's commands: the host's guidance
 * says how its checks run.
 */
const ASSISTANT_FULL_TEST_SUITE_MESSAGE = "Run the project's full test suite once on the current code: each entry of its " +
  "Verification once, every entry even after one fails, as this host's guidance says to run checks. " +
  "The person asked for this run: it is their OK for a whole run. " +
  `${CHECK_ENVIRONMENT_FIRST} Fix nothing. Report each part, pass or fail with counts, and each failing part's first error lines.`;

/**
 * What the AI turn that runs the plan's final check is told: run the project's Verification once, every part of it,
 * report every failure (E80, 8 Dec 2026), fix nothing, and report what ran.
 */
const ASSISTANT_WHOLE_CHECKS_INSTRUCTION = [
  "Run each entry of the project's Verification once, in the order its Stack declares them (the checks it declares there, such as one whole run of the test suite), each through its own command, in this session, never detached to outlive it.",
  "Run every entry, even after one fails, and report every failure.",
  "Fix nothing and change no file: this is the plan's final check. A failure gets one automatic fix and this check once more; failing again, the plan waits for the person, whose next message carries it on.",
  "Explain every failure plainly; never call one pre-existing; call one environmental only as the next rule says: a missing tool or an environment's refusal is what failed, reported with what is missing.",
  CHECK_ENVIRONMENT_FIRST,
  "Do not commit, push or deploy."
].join(" ");

/** How that turn ends and what it reports. It records no pass: Vibe64 records the plan's Review and Deslop itself. */
function assistantWholeChecksInstructions() {
  return [
    "Use vibe64-helper plan read to obtain workflow.messageId, workflow.turnId, workflow.stage and the plan's revisions, then report one outcome before your final response through vibe64-helper plan outcome with JSON on stdin: {messageId, turnId, stage, decision, explanation, progress, expectedRevision, expectedProgressRevision}.",
    "complete: every entry passed. wait: an entry failed or couldn't run; the explanation names it, its command and its first error lines, and waitsFor, one line, what the plan now waits for (a fix of that entry, say). Any other report counts as a failure.",
    "Your final reply records the result: each entry you ran, with its command, whether it passed and its counts, and for the one that failed its first error lines.",
    "It also explains, for each that failed or couldn't run, in plain words, what failed (the entry and the test files it named), why you think so, what was tried, and what the person should do if the plan waits for them."
  ].join(" ");
}

/** Whether a request's turn runs the plan's final check itself (no host runner runs it). */
const assistantRunsWholeChecks = (request) => request?.wholeChecks?.status === "run";

export {
  ASSISTANT_FULL_TEST_SUITE_MESSAGE,
  ASSISTANT_PLAN_CHECK_MESSAGE,
  CHECK_ENVIRONMENT_FIRST,
  ASSISTANT_WHOLE_CHECKS_INSTRUCTION,
  PLAN_NO_FULL_TEST_SUITE,
  WHOLE_CHECKS_LABEL,
  assistantRunsWholeChecks,
  assistantWholeChecksInstructions,
  planNoWholeChecks
};
