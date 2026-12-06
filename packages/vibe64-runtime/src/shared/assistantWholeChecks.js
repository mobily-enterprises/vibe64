/**
 * A plan's one Verification: the project's whole-project checks (each entry of its Stack's `## Verification`, such as
 * one whole run of the test suite), run once, at the plan's end. No implementing turn runs them, and neither does the
 * plan's Review and Deslop: once every item is built and the implementing turn reports the plan finished, Vibe64 runs
 * them itself before the Review and Deslop (the terminals' planVerification.js), on the host's check runner where the
 * host has one. Without one, one AI turn on Senior runs them (`wholeChecks: { status: "run" }` on the request, which
 * every release reads as an ordinary implementation turn), then the Review and Deslop starts. Nothing asks the person.
 * A request an earlier release left asking the person (`wholeChecks.status` "asked", "declined" or "offered") is read as
 * an ordinary finished request: nothing shows or answers that question any more.
 */

// No step of a plan runs the whole-project checks; Vibe64 runs them once, at the plan's end.
const PLAN_NO_WHOLE_CHECKS = "No step of a plan runs the whole-project checks (such as one whole run of the test suite): not an implementation turn and not the plan's Review and Deslop. Once every item is built and the plan is reported finished, Vibe64 runs the plan's Verification once itself, before the Review and Deslop, so never run or ask about them yourself.";

// How the person reads that turn's step.
const WHOLE_CHECKS_LABEL = "The plan's Verification";

/**
 * What the AI turn that runs the plan's Verification is told: run the project's Verification once, as it is, fix what
 * it finds, and report the results plainly.
 */
const ASSISTANT_WHOLE_CHECKS_INSTRUCTION = [
  "Run each entry of the project's Verification once (the checks its Stack declares there, such as one whole run of the test suite), each through its own command, in this session, never detached to outlive it.",
  "Never run them a second time in this request: after a fix, run the focused tests for what you changed.",
  "Fix what they find: a failing or flaky test is a defect to fix, each fix proven by a test that failed first. Explain every failure; never call one pre-existing or environmental: a missing tool or an environment's refusal is a defect to fix, reported with what is missing.",
  "Preserve unrelated work and staged changes. Do not commit, push or deploy.",
  "This is the plan's Verification. Report the results plainly: what ran and how it went. Don't narrate the process."
].join(" ");

/**
 * How that turn ends and what it reports. It records no pass: Vibe64 records the plan's Review and Deslop itself.
 * @param {{ autoSave: boolean }} options autoSave: the chat's Automatically save changes switch
 */
function assistantWholeChecksInstructions({ autoSave }) {
  return [
    "Use vibe64-helper plan read to obtain workflow.messageId, workflow.turnId, workflow.stage and the plan's revisions, then report one outcome before your final response through vibe64-helper plan outcome with JSON on stdin: {messageId, turnId, stage, decision, explanation, progress, expectedRevision, expectedProgressRevision}.",
    `Record no pass as completed: Vibe64 does that itself. handoff: you fixed what the checks found (files changed); ${autoSave ? "Vibe64 saves the fixes once the plan is finished" : "the person saves the fixes with Save"}. complete: every check passed and you changed no files. Either starts the plan's Review and Deslop. continue: you ran out of room, and your next turn carries on without running the checks again. wait: a check can't run here or a failure needs the person: numbered questions, each with a recommended answer, in your final reply.`,
    "Your final reply records the result: each check you ran, with its command, whether it passed and its counts, then what you fixed and the test that proves each fix."
  ].join(" ");
}

/** Whether a request's turn runs the plan's Verification itself (no host runner runs it). */
const assistantRunsWholeChecks = (request) => request?.wholeChecks?.status === "run";

export {
  ASSISTANT_WHOLE_CHECKS_INSTRUCTION,
  PLAN_NO_WHOLE_CHECKS,
  WHOLE_CHECKS_LABEL,
  assistantRunsWholeChecks,
  assistantWholeChecksInstructions
};
