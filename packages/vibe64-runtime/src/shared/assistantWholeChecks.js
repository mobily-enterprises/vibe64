/**
 * A plan's final check: the project's whole-project checks (each entry of its Stack's `## Verification`, such as one
 * whole run of the test suite), run once, at the plan's end, after its Review and Deslop, so it proves the reviewed
 * code. No implementing turn runs them, and neither does the Review and Deslop: Vibe64 runs them itself (the
 * terminals' assistantRoutingPlanChecks.js), on the host's check runner where the host has one. Without one, one AI
 * turn runs them (`wholeChecks: { status: "run" }` on the request) and reports pass or fail, the same Checking state:
 * it runs them, fixes nothing and reports; a failure stops the plan, and the person's Fix it or Retry goes on. A
 * request an earlier release left asking the person (`wholeChecks.status` "asked", "declined" or "offered") is read as
 * an ordinary finished request: nothing shows or answers that question any more.
 */

// No step of a plan runs the whole-project checks; Vibe64 runs them once, at the plan's end.
const PLAN_NO_WHOLE_CHECKS = "No step of a plan runs the whole-project checks (such as one whole run of the test suite): not an implementation turn and not the plan's Review and Deslop. Once the plan is reported finished and its Review and Deslop has completed it, Vibe64 runs them once itself as the plan's final check, so never run or ask about them yourself.";

// How the person reads that turn's step.
const WHOLE_CHECKS_LABEL = "The plan's final check";

// What the AI turn that runs the plan's final check is asked, before its request's own words.
const ASSISTANT_PLAN_CHECK_MESSAGE = "The plan is built and reviewed: run its final check now, once (this host has no check runner).";

/**
 * What the AI turn that runs the plan's final check is told: run the project's Verification once, every part of it,
 * report every failure (E80, 8 Dec 2026), fix nothing, and report what ran.
 */
const ASSISTANT_WHOLE_CHECKS_INSTRUCTION = [
  "Run each entry of the project's Verification once, in the order its Stack declares them (the checks it declares there, such as one whole run of the test suite), each through its own command, in this session, never detached to outlive it.",
  "Run every entry, even after one fails, and report every failure.",
  "Fix nothing and change no file: this is the plan's final check. A failure stops the plan, and the person chooses to have it fixed.",
  "Explain every failure plainly; never call one pre-existing or environmental: a missing tool or an environment's refusal is what failed, reported with what is missing.",
  "Do not commit, push or deploy."
].join(" ");

/** How that turn ends and what it reports. It records no pass: Vibe64 records the plan's Review and Deslop itself. */
function assistantWholeChecksInstructions() {
  return [
    "Use vibe64-helper plan read to obtain workflow.messageId, workflow.turnId, workflow.stage and the plan's revisions, then report one outcome before your final response through vibe64-helper plan outcome with JSON on stdin: {messageId, turnId, stage, decision, explanation, progress, expectedRevision, expectedProgressRevision}.",
    "complete: every entry passed. wait: an entry failed or couldn't run; the explanation names it, its command and its first error lines. Any other report counts as a failure.",
    "Your final reply records the result: each entry you ran, with its command, whether it passed and its counts, and for the one that failed its first error lines."
  ].join(" ");
}

/** Whether a request's turn runs the plan's final check itself (no host runner runs it). */
const assistantRunsWholeChecks = (request) => request?.wholeChecks?.status === "run";

export {
  ASSISTANT_PLAN_CHECK_MESSAGE,
  ASSISTANT_WHOLE_CHECKS_INSTRUCTION,
  PLAN_NO_WHOLE_CHECKS,
  WHOLE_CHECKS_LABEL,
  assistantRunsWholeChecks,
  assistantWholeChecksInstructions
};
