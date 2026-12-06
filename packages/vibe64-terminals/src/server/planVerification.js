// A plan's one Verification, at its end: once every item is built and its implementing turn reports the plan
// finished, the host's check runner runs the project's whole Verification once (runWhole), before the plan's Review and
// Deslop, which then sees its results (assistantRoutingOutcomes.js). Each item's result is read from that run by its
// named test files (its Tests line): it failed when any of them failed; when the run failed and its report gives no
// file a result, each item's own tests run once more to say (attributeFailure), and a run that failed while every
// item's tests pass failed outside them, so it is fixed and runs whole again. An item that failed drops back to Built
// with the failure named, and the plan can't complete while one has (assistantWorkPlan.js, complete); after the fix
// only those items' files run again (runNamedFiles), never the whole Verification. A run of items' files the host
// refuses hands the Verification to an AI turn. Without a host runner one AI turn runs the Verification, and each item stays Built
// with the reason.
import { sessionSourcePath } from "@local/vibe64-core/server/sessionSourcePath";
import { workPlanItems } from "../shared/assistantWorkPlan.js";
import { readItemChecks, writeItemCheck } from "./assistantWorkPlan.js";
import { plannedRuns, redFailed, runNamed } from "./planItemChecks.js";

const NO_RUNNER_REASON = "This host runs no checks for Vibe64.";
const sameFiles = (one, other) => JSON.stringify(one || []) === JSON.stringify(other || []);
// Whether a record is of the item as the plan has it now: its number, title and named files.
const sameItem = (record, item, title, files) => record.item === item && record.title === title && sameFiles(record.files, files);

/** What a run says of itself, as the plan keeps it. @param {{ command?: string, counts?: object, exit?: number, runId?: string }} run */
const runFacts = (run) => ({ command: run.command || "", counts: run.counts ?? null, exit: run.exit ?? null, runId: run.runId || "" });

/**
 * Each item's result in the whole Verification, by the files its Tests line names: `files` in the runner's answer maps
 * a file (from the source's root) to "passed" or "failed". Items naming no files (a refactor, or none) have no result
 * of their own: the whole run covers them.
 * @param {string} text the Plan
 * @param {{ exit: number, files?: Record<string, string> }} run
 */
function itemResults(text, run) {
  const reported = run.files && typeof run.files === "object" ? run.files : {};
  const failed = [];
  const passed = [];
  for (const entry of workPlanItems(text).items) {
    const files = entry.tests?.files || [];
    if (!files.length) continue;
    const failing = files.filter((file) => reported[file] === "failed" || (reported[file] === undefined && run.exit !== 0));
    (failing.length ? failed : passed).push({ item: entry.item, title: entry.title, files, failing });
  }
  return { failed, passed };
}

/**
 * Runs again, each through the runner its files take (runNamedFiles), only the items that failed: never the whole
 * Verification. An item whose run passed has passed.
 * @param {import("./types.js").CheckRunner} runner
 * @param {object} session
 * @param {(sourceRoot: string) => Promise<object>} stack
 * @param {{ item: number, title: string, files: string[] }[]} failedItems
 */
async function rerunFailed(runner, session, stack, failedItems) {
  const sourceRoot = sessionSourcePath(session);
  const declared = await stack(sourceRoot);
  const failed = [];
  const passed = [];
  const runs = [];
  for (const entry of failedItems) {
    const { runs: planned, refusal } = plannedRuns(declared, entry.files);
    const answer = planned.length ? await runNamed(runner, session, planned, entry.files, sourceRoot, false) : { refusal };
    runs.push(answer?.refusal ? { refusal: answer.refusal } : runFacts(answer));
    if (!answer?.refusal && answer.exit === 0) passed.push({ ...entry, failing: [] });
    else failed.push({ ...entry, failing: entry.files, run: answer?.refusal ? null : runFacts(answer) });
  }
  return { failed, passed, runs };
}

/**
 * Which items failed in a whole run that failed without saying which files did (no `files`): each item's own tests run
 * once more, as a rerun after a fix does, so only the items whose tests fail are failed. Null when the run passed or
 * said which files failed, or when no item names test files.
 * @param {import("./types.js").CheckRunner} runner
 * @param {object} session
 * @param {(sourceRoot: string) => Promise<object>} stack
 * @param {{ exit: number, files?: Record<string, string> }} run the whole run
 * @param {{ item: number, title: string, files: string[] }[]} items
 */
async function attributeFailure(runner, session, stack, run, items) {
  if (run.exit === 0 || (run.files && typeof run.files === "object") || !items?.length) return null;
  return rerunFailed(runner, session, stack, items);
}

/**
 * Records each item's Verification result: an item that failed drops back to Built with the failure named (its earlier
 * check kept beside it); one that passes again gets back what its own check proved.
 */
async function recordResults(context, run, { failed, passed }) {
  const records = await readItemChecks(context);
  const earlier = (entry) => records.find((record) => sameItem(record, entry.item, entry.title, entry.files));
  const at = new Date().toISOString();
  for (const entry of failed) {
    const ran = entry.run || runFacts(run);
    await writeItemCheck(context, {
      ...earlier(entry),
      item: entry.item,
      title: entry.title,
      files: entry.files,
      passed: false,
      verificationFailed: true,
      reason: `${entry.failing.join(", ")} failed in the plan's Verification (${ran.command}, run ${ran.runId}).`,
      fix: "",
      at
    });
  }
  for (const entry of passed) {
    const before = earlier(entry);
    if (!before?.verificationFailed) continue;
    const proven = before.exit === 0 && redFailed(before.red);
    await writeItemCheck(context, { ...before, passed: proven, verificationFailed: false, reason: "", fix: "", at });
  }
}

/** Without a host runner: each item naming tests and no recorded run says why it stays Built. */
async function recordNoRunner(context, text) {
  const records = await readItemChecks(context);
  for (const entry of workPlanItems(text).items) {
    const files = entry.tests?.files || [];
    if (!files.length || records.some((record) => sameItem(record, entry.item, entry.title, files))) continue;
    await writeItemCheck(context, { item: entry.item, title: entry.title, files, passed: false, reason: NO_RUNNER_REASON, fix: "", at: new Date().toISOString() });
  }
}

/** The failed items, as the turn that fixes them reads them. */
function failedItemsText(failed, run) {
  return failed.map((entry) => {
    const ran = entry.run || runFacts(run);
    return `item ${entry.item}, “${entry.title}”: ${entry.failing.join(", ")} failed in ${ran.command} (run ${ran.runId})`;
  }).join("; ");
}

/**
 * What the implementation is told of a failed Verification (`told`) and what the chat notes (`notice`): the failed items,
 * or, when it failed outside every item's own tests, the run itself, which runs whole again after the fix.
 */
function verificationFailedTexts(failed, run, outside) {
  if (outside) {
    return {
      told: `The plan's Verification failed (${run.command}, exit ${run.exit}, run ${run.runId}), though every item's own tests pass: ` +
        "fix what failed and report the plan finished: Vibe64 then runs the whole Verification again.",
      notice: `The plan's Verification failed outside every item's own tests: ${run.command} (run ${run.runId}).`
    };
  }
  return {
    told: `The plan's Verification failed for ${failedItemsText(failed, run)}. Fix them, half-tick each again and report ` +
      "the plan finished: Vibe64 then runs only those items' tests again, never the whole Verification.",
    notice: `The plan's Verification failed: ${failedItemsText(failed, run)}.`
  };
}

/** What the plan's Review and Deslop is told of the Verification it follows. @param {object | undefined} verification */
function verificationLine(verification) {
  if (!verification) return "";
  if (verification.status === "reported") return "The plan's Verification ran once, in its own AI turn: its report is in the conversation above.";
  if (verification.status !== "passed" || !verification.run) return "";
  const { command, exit, runId } = verification.run;
  const rerun = verification.rerun?.length
    ? ` The items that failed in it passed on their own after the fix: ${verification.rerun.map((run) => `${run.command} (run ${run.runId})`).join(", ")}.` : "";
  return `The plan's Verification ran once: ${command}, exit ${exit} (run ${runId}).${rerun} Don't run it again.`;
}

export {
  NO_RUNNER_REASON, attributeFailure, failedItemsText, itemResults, recordNoRunner, recordResults, rerunFailed, runFacts,
  verificationFailedTexts, verificationLine
};
