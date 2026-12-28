import { PLAN_NO_FULL_TEST_SUITE } from "./assistantWholeChecks.js";

/**
 * How a chat's work finishes. A plan's steps are Implementation, Review and Deslop, and Completed. Its implementing turn
 * reports the plan finished once every item is proven (- [x]: its recorded check passed, or its Checked line says how it
 * was proven by hand), and the server refuses that report while an item is open or not yet proven; that report, and
 * nothing else, starts the one step Vibe64 runs by itself: one Senior turn that reviews and deslops the plan's changes
 * (since the session's after-plan base), verifies every item and completes the plan. Then
 * Vibe64 runs the plan's final check once (the whole-project checks, every part, stopping early only once 20 tests
 * have failed), on the host's check runner or in one AI turn; when it passes Vibe64 archives the plan and saves the
 * work when Automatically save changes is on, and when it fails it sends one fix by itself and runs the check again;
 * failing again, the plan stays on and waits for the person, whose next message is one more fix and check. No
 * other pass, check or review ever starts at a turn's end: the passes run when the person starts them.
 */

// The two passes a plan's Review and Deslop runs over the plan's changes, by Genesis id, in the order it runs them.
const PLAN_REVIEW_PASSES = Object.freeze(["review", "deslop"]);
// Their titles as Genesis gives them, for messages written without its listing.
const PLAN_REVIEW_PASS_TITLES = Object.freeze({ review: "Review", deslop: "Deslop" });
// A chat's Chat settings: Automatically save changes, Work in parallel, and Run full test suite after plan, each on
// unless the chat turned it off.
const ASSISTANT_FINISHING_DEFAULTS = Object.freeze({
  autoSave: true,
  workInParallel: true,
  fullTestSuite: true
});
// Temporary chats, Fix it with AI and lessons never save automatically; they have no Work in parallel or Run full test
// suite after plan switch, so theirs stay on.
const ASSISTANT_NO_FINISHING = Object.freeze({
  autoSave: false,
  workInParallel: true,
  fullTestSuite: true
});
const AUTO_SAVE_SETTING = "Automatically save changes";
const WORK_IN_PARALLEL_SETTING = "Work in parallel";
const FULL_TEST_SUITE_SETTING = "Run full test suite after plan";
// What keeps split work as good as work done in turn: the Work in parallel line and every plan step
// (PLAN_ITEMS_TOGETHER) say it in these words.
const PARALLEL_WORK_SHARED_STATE = "Pieces that share files, a database or test database, or a Preview or browser "
  + "target, or that need another piece's result, still run one after another, or each in its own worktree where the "
  + "source allows.";
// A helper's brief carries the session guidance's rule for checks while a test machine takes the workspace's checks
// (owner, 22 Dec 2026: a pass's helpers ran test files on the workspace's own machine while its test machine idled):
// the guidance has the paragraph only then (vibe64-genesis' TEST_MACHINE_CHECKS_INSTRUCTION), so these lines, the same
// on every host, name it by its opening words.
const PARALLEL_WORK_CHECKS = "Where your session guidance has its \"Checks on test machines:\" paragraph, put that "
  + "paragraph in each helper's brief.";
// Helpers run inside the turn that started them: a turn that ends while one still runs ends its request, and the
// helper's work no longer belongs to it (11 Dec 2026, whs2: the turn building Plan B ended to wait for its helper on
// steps 1 and 2, which ended the request; a restart then stopped the helper).
const PARALLEL_WORK_WITHIN_TURN = "Wait for every helper inside this turn: end your turn only once each one you "
  + "started has finished and you have checked its work, since work still running when your turn ends is no longer "
  + "this request's.";
// The line every request of a chat with Work in parallel on ends with, whatever it asks: split everything first, one
// helper or subagent per piece, and nothing given up for it.
// A wait names what it waits for and until when, and never waits on a notification from something this turn did not
// start (23 Dec 2026: a turn waited silently on a helper it never started).
// How many helpers run at once: all of them, or, where the host knows its machine's limit (`helpersAtOnce`, a host's
// from its task and CPU limits), up to that many, the rest as earlier ones finish.
const parallelWorkUpTo = (atOnce) => `up to ${atOnce} at once (this machine's limit), the rest as earlier ones finish`;
const workInParallelLine = (atOnce) => "Work in parallel without compromising quality. Before starting, split "
  + "everything there is to do into its smallest independent pieces: reading and research by area, each part of the "
  + "change, each test file or suite, each review lens, each proof. Give each piece its own helper or subagent, as many "
  + `as there are pieces, ${atOnce}; you only split, join and check. ${PARALLEL_WORK_CHECKS} `
  + "Never wait on a notification from something you haven't started; when you wait, say for what and until when. "
  + `${PARALLEL_WORK_SHARED_STATE} Every required check still runs, and each test keeps its own data. Read and check `
  + "each helper's work before it counts. "
  + PARALLEL_WORK_WITHIN_TURN;
const WORK_IN_PARALLEL_LINE = workInParallelLine("all at once");

/**
 * A new turn's prompt, ending with the Work in parallel line when its request carries the chat's choice
 * (`input.workInParallel`, which routing sets on every request it dispatches). Each engine adds it once, to the prompt
 * it sends, after Genesis renders its own: Genesis finds a pass's run by the request's last paragraph, so the line
 * never goes inside the request. A slash command goes as typed, and a steer joins a turn that keeps what it started
 * with, so neither gets it. With the host's helper limit (`input.helpersAtOnce`, which routing sets when the host
 * gives one), the line asks for up to that many helpers at once.
 * @param {string} prompt
 * @param {{ workInParallel?: boolean, helpersAtOnce?: number }} input
 */
function withParallelWork(prompt, input) {
  if (input?.workInParallel !== true || String(prompt).startsWith("/")) return prompt;
  const line = input.helpersAtOnce ? workInParallelLine(parallelWorkUpTo(input.helpersAtOnce)) : WORK_IN_PARALLEL_LINE;
  return `${prompt}\n\n${line}`;
}

// Genesis's recommendations for a pass that runs only when a person names it: "on-request" (the Visual identity and
// the UI masterclass pass), and "first-version", which a Genesis up to 1.10.41 gives the Visual identity (once a first
// working version exists) and later Genesis folds into "on-request".
const ONLY_WHEN_NAMED = Object.freeze(["on-request", "first-version"]);

/**
 * Whether Genesis runs a pass only when a person names it: Vibe64 never suggests it and Several passes, every pass and
 * the Master pass leave it out, so it runs from its own row or when a message names it, over the whole app unless the
 * message says otherwise.
 * @param {{ recommend?: { when?: string } }} pass a pass in Genesis's list
 */
const passRunsOnlyWhenNamed = (pass) => ONLY_WHEN_NAMED.includes(pass?.recommend?.when);
/** The Passes list's id for the full test suite's reminder, beside Genesis's passes: the server's and the page's one name. */
const FULL_TEST_SUITE_ID = "full-test-suite";

/** The notice Save's automatic start writes. */
function assistantAutoSaveNotice(key) {
  return { messageId: `assistant-finishing:autoSave:${key}`, text: `Save started automatically (Chat settings: ${AUTO_SAVE_SETTING})` };
}

/**
 * What an implementation turn tells its agent when the work goes on after it: a turn of any level working while a plan
 * is active may be executing it, and its finished plan goes on to the plan's Review and Deslop, so its final reply
 * reports instead of inviting the person to try or publish unfinished work. Every other workflow turn ends normally.
 * @param {object} request the workflow request being delivered
 * @returns {string} the line, or "" when this turn ends normally
 */
function assistantContinuationInstruction(request) {
  const executingPlan = request?.stage === "implementation" &&
    (request.planInvolved === true || request.workPlan?.status === "active");
  if (!executingPlan) return "";
  // A turn whose last words ask the person waits for their answer, whatever it reports (23 Dec 2026, production: a
  // deep run's question to the person, after which this line had only said the work goes on).
  return "When you report continue or handoff, this piece of work continues automatically after your turn, unless your final reply ends with numbered questions for the person, which wait for their answer: end your final reply with what you changed and what you verified, and don't use it to ask the person to try, publish or deploy the work or to offer next steps.";
}

// Every Save commits the message the session's AI records, so its commit tells what the AI learned.
const SAVE_MESSAGE_INSTRUCTION = " Whenever you finish a piece of work, and before `vibe64-helper session save`, record its commit message with `vibe64-helper session save-message` (the message on stdin) after your last edit, covering all the work since the last Save: the next Save, the person's included, commits it word for word in this session's repository and each connected one only while their files are as they were when you recorded it, and, when none is recorded, it carries the messages of the commits you made yourself. Its subject says what changed; for a fix its body gives `Symptom:` (the exact error text, word for word), `Cause:`, `Class:` (what else could fail the same way, and what was checked) and `Guard:` when a check now catches it.";

/**
 * What every workflow turn tells its agent about saving: with the chat's
 * Automatically save changes on, Vibe64 saves the finished work after its last
 * turn, and the agent saves each finished, checked stage before then itself, so
 * the project's other sessions can update onto it; with it off, the person saves.
 * Either way, the agent records the commit message Save uses.
 * @param {boolean} autoSave
 */
function assistantSaveInstruction(autoSave) {
  return (autoSave
    ? "Vibe64 saves this work automatically once it is finished, after the plan's Review and Deslop. Before then, save each finished and checked stage of a plan, or a finished piece of work, yourself with `vibe64-helper session save`, never mid-edit, running `vibe64-helper session update` first when session status says this session is behind; once it has saved, tell the other sessions you are working with, so they update before building on the old code. After your complete reply, say what you saved or that the work will be saved automatically, as a note that never replaces the reply, since the person reads only your final response; never ask the person to press Save."
    : "This chat's settings turn automatic save off: the person saves finished work with the Save button, and `vibe64-helper session save` refuses in this chat.") +
    SAVE_MESSAGE_INSTRUCTION;
}

/**
 * How a workflow turn's instructions end: whether the piece of work continues
 * after this turn, then what happens with saving. Other turns add nothing.
 * @param {object} request the request being delivered
 * @param {boolean} autoSave the chat's Automatically save changes switch
 */
function assistantWorkflowEnding(request, autoSave) {
  if (!request?.workflow) return "";
  return [assistantContinuationInstruction(request), assistantSaveInstruction(autoSave)].filter(Boolean).map(line => `\n${line}`).join("");
}

// How a plan is split and worked, item by item: the plan guidance, and every turn that implements or continues a plan,
// reads it. The Work in parallel line says how any work splits; this adds the plan's items.
const PLAN_ITEMS_TOGETHER = "Split the plan finely: its items are small and name their real dependencies, so as many "
  + "as possible are ready together. Work every ready item at the same time, each with its own helper or subagent, and "
  + `inside each item split again into subagents. ${PARALLEL_WORK_CHECKS} ${PARALLEL_WORK_SHARED_STATE} `
  + PARALLEL_WORK_WITHIN_TURN;

// What a plan may leave undone: only what this session can't do. Every implementing role and every step reads it.
const PLAN_LEFTOVERS_RULE = "What this session can fix is fixed before the plan completes, whether or not it is in this step's scope: development data and files you created, small defects you found (a barely visible focus ring), a step that fails (a compose that fails while Preview runs). A failing or flaky test is a defect to fix until it passes every run, never a Leftover. The plan's one Leftovers list in Progress holds only what needs the person (a choice, a real device, an account, a click) or what this session can't reach (another repository, a setting only the owner can change), each with its reason; a choice becomes a numbered question with a recommended answer. Never offer to make a plan for what is left.";

// What the person reads once the plan's Review and Deslop is Done: one message for the whole plan, after what it fixed.
const PLAN_CLOSING_REST = "the choices made for the person; and the Leftovers from Progress, each with its reason. It asks no question about them: a choice among them is a numbered question with a recommended answer, and the step ends Needs you instead.";
const PLAN_CLOSING_MESSAGE = `what the review fixed and proved, and what Deslop simplified, from Progress; ${PLAN_CLOSING_REST}`;

// The line the plan's Review and Deslop writes in Progress, under ## Item coverage, for each item; Vibe64 refuses to
// complete a plan while an item has none (22 Dec 2026, whs2: items were ticked proven while parts of them were unmet).
const PLAN_ITEM_COVERAGE = "- N: <each part of the item's wording> → <the test and assertion, or the by-hand proof, that checks it>";

// How the plan's Review and Deslop ends.
const PLAN_STEP_ENDINGS = "Never end with partial, for later, not run here or worth knowing: when you run out of room, report continue and carry on in your next turn; a check that can't run here is made to run or becomes a question (for example: these browser tests run only in CI; accept CI as their proof?); a broken setup is a blocker question. Explain every failure; never call one pre-existing or environmental: a missing tool or an environment's refusal is a defect to fix, reported with what is missing. Never detach a check to outlive the session. An answer becomes a rule written into Plan or Progress, never a footnote. " + PLAN_LEFTOVERS_RULE + " When Progress records that the person said to pick your recommendation, pick it for every question, record each choice in Progress with the time, and never wait.";

// What every plan review reads, checks, keeps ticked, records and asks.
const PLAN_REVIEW_READS = "Read the whole Plan and Progress (vibe64-helper plan read --all and both its files), including the complete technical implementation plan, and follow the rules and choices recorded there.";
const PLAN_REVIEW_VERIFIES = "Verify EVERY checklist item against the code as it is now, not only the open ones: marks and earlier records do not establish completion. Check each against my request, accepted steering and the evidence, inspect the implementation, read the whole diff, tests included, and refuse a weakened assertion, a deleted check or a behaviour fix with no test; fix what you find within the plan's scope, each fix with its test, and run the focused tests for what changed.";
const PLAN_REVIEW_TICKS = "Every item reached this turn proven (- [x]): its recorded check passed, or its Checked line says how it was proven by hand. Keep a full tick only where your review confirms it, and move unsupported or regressed ones back to - [~] or - [ ]; a full tick you give again needs that same proof, which Vibe64 checks.";
const PLAN_REVIEW_COVERAGE = `In Progress, under ## Item coverage, write for every item one line: ${PLAN_ITEM_COVERAGE}. A part no test or proof checks is a defect: fix it (write the test, run the item's check) before completing; Vibe64 refuses to complete the plan while an item has no line.`;
const PLAN_REVIEW_UNPROVABLE = "Each item whose proof can't run in this session (a real phone, a suite only CI runs) ends as Needs you: a numbered question with a recommended answer. A question the implementing turn's last reply asked the person is yours now: settle it from Plan and Progress, or ask it as a Needs you question.";

/**
 * What the plan's Review and Deslop tells its agent: the one Senior turn that follows a plan its implementing turn
 * reported finished. It reviews the plan's changes against Plan, Progress and the code, fixes what is wrong (each fix
 * with its test), deslops the same changes without changing behaviour, verifies every item, each
 * already proven, and completes the plan. Genesis's requests for Review and Deslop over those changes are the message's last
 * paragraphs, where Genesis recognises each run; they never count as those passes, so the turn never takes their PASS
 * RECORD step and nothing records them. With the chat's
 * "Run full test suite after plan" switch off, it hears that the plan is Done once it completes it, and no final check is
 * promised.
 * @param {boolean} fullTestSuite the chat's "Run full test suite after plan" switch
 */
const planReviewInstructions = (fullTestSuite) => [
  "The plan's Review and Deslop: its implementing turn reported every item proven, and this one Senior turn is the plan's last step. It reviews the plan's changes and then deslops them, as Genesis's two requests at the end of this message ask, and completes the plan.",
  PLAN_REVIEW_READS,
  "Review: check the plan's changes against Plan and Progress: that they make sense and do what each item says. " + PLAN_REVIEW_VERIFIES,
  "Deslop: then simplify the same changes without changing what they do (repeated helpers, unclear code, code that ignores the project's patterns), keeping every test's assertions as they are; a real defect you find is a separate fix with its own test.",
  "Run no whole-project checks, such as one whole run of the test suite, even where a pass's guidance asks for one: run the focused tests for what you changed. " +
    (fullTestSuite ? "Vibe64 runs them once after this turn, as the plan's final check, so never run or ask about them yourself"
      : `${PLAN_NO_FULL_TEST_SUITE} Never run or ask about them yourself`) +
    ". This plan's Review and Deslop never count as those passes." +
    " An item that asks for them (\"the whole suite passes\", in a plan made before this rule) is not proven by focused tests, so never tick it on them: rewrite it with the plan helper, as a plan change within the agreed outcome, into what this review can prove (the focused tests for the plan's changes pass), " +
    (fullTestSuite ? "record in Progress that the plan's final check runs the whole suite once after this review, " : "") +
    "and report continue with the returned revisions: your next turn reviews the plan as it now stands and ticks what the evidence proves.",
  PLAN_REVIEW_TICKS + " Record in Progress, under Review and under Deslop, one line each saying what they fixed and proved.",
  PLAN_REVIEW_COVERAGE,
  `End one of three ways. Done: every item is - [x]; fix whatever Progress still holds that this session can fix, complete the plan with the plan helper, and report complete with the returned revisions. Your final reply is then the plan's one closing message: ${PLAN_CLOSING_MESSAGE} Vibe64 then archives the plan and saves the work. Needs you: numbered questions, each with a recommended answer, in your final reply and in Progress; report wait. Rework, or new items the plan gained: move them back to - [ ] or - [~], update the Technical details and Progress, and report handoff; the implementation goes on, and its next finished report starts a fresh Review and Deslop.`,
  PLAN_STEP_ENDINGS,
  PLAN_REVIEW_UNPROVABLE + " Whether to save or run the whole-project checks is never one.",
  "This turn runs Review and Deslop over the plan's changes only: run no other pass. Do not ask for permission merely to verify or complete verified work."
].join(" ");

/**
 * What a pass run's Review and Deslop tells its agent (passes out of plans, 26 Dec 2026): the one Senior turn Vibe64
 * sends once the run is read and its findings recorded, over the run's own changes (every commit since it started), as
 * Genesis's two requests at the end of the message ask. 28 Dec 2026, the owner: the review reads the whole diff, tests
 * included; a defect it finds is a finding like any other, fixed and recorded with `pass finding`, never checked on its
 * own; a question is answered with the turn's own recommended option, never asked. The turn's end writes the run's
 * `reviewed` step, and Vibe64 has Genesis record the pass and saves the work: a pass has no final check, and the whole
 * Verification runs only when the person asks.
 * @param {string} title the pass's title
 */
const passReviewInstructions = (title) => [
  `${title}'s Review and Deslop: the run read every file on its ledger and recorded each finding, and this one Senior turn reviews the run's own changes, every commit since the run started, and then deslops them, as Genesis's two requests at the end of this message ask.`,
  "Review: read the whole diff, tests included, and check that each change makes sense and does what its finding says; refuse a weakened assertion, a deleted check or a behaviour fix with no test. Each defect you find is a finding like any other: fix it in a commit of its own and record it with vibe64-helper pass finding \"<what and why>\" --commit <sha>, or, left unfixed, with --reason \"<why not>\".",
  "Deslop: then simplify the same changes without changing what they do (repeated helpers, unclear code, code that ignores the project's patterns), keeping every test's assertions as they are; a real defect you find is a finding of its own.",
  "Commit your own changes in small commits and leave none uncommitted; never push or deploy. Run the focused tests of what you changed together, in one check naming every file, never a check per finding and never the whole test suite: a pass has no final check, and the whole Verification runs only when the person asks for it.",
  "Where you would ask the person, take your recommended option, say which in your final reply, and go on. End one of two ways. Done: every finding is recorded (vibe64-helper pass status), your focused tests pass and nothing is uncommitted; report complete, and your final reply says what the review and the deslop fixed. Vibe64 then records the review, has Genesis record the pass and saves the work. Rework: report handoff; the pass's implementation goes on, and its next finished report starts a fresh Review and Deslop.",
  "This turn reviews this run's changes only: run no other pass, and make no plan."
].join(" ");

/**
 * A pass run's Review and Deslop message (passReviewInstructions), with Genesis's requests for the two runs over the
 * run's changes as its last paragraphs.
 * @param {{ title: string, review?: string, deslop?: string }} requests
 */
function assistantPassReviewMessage({ title, review = "", deslop = "" }) {
  return [passReviewInstructions(title), review, deslop].filter(Boolean).join("\n\n");
}

/**
 * The plan's Review and Deslop message, with Genesis's requests for the two runs as its last paragraphs.
 * @param {{ review?: string, deslop?: string, fullTestSuite?: boolean }} requests Genesis's request for each run over the
 *   plan's changes, and the chat's "Run full test suite after plan" switch
 */
function assistantPlanReviewMessage({ review = "", deslop = "", fullTestSuite = true } = {}) {
  return [planReviewInstructions(fullTestSuite), review, deslop].filter(Boolean).join("\n\n");
}

export {
  ASSISTANT_FINISHING_DEFAULTS,
  ASSISTANT_NO_FINISHING,
  AUTO_SAVE_SETTING,
  FULL_TEST_SUITE_ID,
  FULL_TEST_SUITE_SETTING,
  PARALLEL_WORK_CHECKS,
  PLAN_ITEMS_TOGETHER,
  PLAN_ITEM_COVERAGE,
  PLAN_LEFTOVERS_RULE,
  PLAN_REVIEW_PASSES,
  PLAN_REVIEW_PASS_TITLES,
  assistantAutoSaveNotice,
  assistantPassReviewMessage,
  assistantPlanReviewMessage,
  assistantWorkflowEnding,
  passRunsOnlyWhenNamed,
  WORK_IN_PARALLEL_LINE,
  WORK_IN_PARALLEL_SETTING,
  withParallelWork
};
