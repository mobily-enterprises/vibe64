// A plan item's own check, which only Vibe64 runs: `vibe64-helper plan check --item N` runs exactly the test files the
// item's Tests line names, once, on the session's tree, each file with the runner the Stack's `## Test files` maps it to
// (testFileRuns), on the host's check runner. Only that run's record makes the item "Built, tests pass"; an agent's word
// never does. A file no pattern matches, or a host with no check runner, leaves the item Built with the reason and the
// fix. A check that passed on the same
// tree is never run again: its record comes back. A pass stays the item's proof after later changes (staleItems). The
// run passes when it exits 0.
//
// The host runs the checks (its `vibe64-helper check` machinery, on a test machine or where the session is); Vibe64
// supplies the host's check with what it must refuse: the whole Verification while a plan is Building
// (wholeCheckRefusal), and a named-files check that already passed on the same tree (namedCheckRecord).
import { readFile } from "node:fs/promises";
import path from "node:path";
import { inspectGenesisVerification, inspectVibe64TestFiles, testFileRuns } from "@local/vibe64-genesis/server";
import { vibe64Error } from "@local/vibe64-core/server/core";
import { sessionConnectedCopies } from "@local/vibe64-core/server/projectRepository";
import { sessionSourcePath } from "@local/vibe64-core/server/sessionSourcePath";
import { MANUAL_PROOF_FORM, workPlanItems } from "../shared/assistantWorkPlan.js";
import { planRunState } from "../shared/planState.js";
import { currentItemChecks, readItemChecks, readPlanState, readWorkPlan, writeItemCheck } from "./assistantWorkPlan.js";
import { commitNamed, planStartCommit, sourceGit } from "./afterPlanBase.js";
import { createCheckRecords, treeIdentityOf } from "./checkRecords.js";

/** @typedef {import("./types.js").CheckRunner} CheckRunner */

// A composed host registers how it runs checks through this token: { runNamedFiles, runWhole }, each answering
// { command, counts, exit, runId }, or { refusal: { reason, fix } } when it runs nothing, and `runsBrowserChecks()`
// answering whether it runs browser checks now. Without one Vibe64 runs no check, and an item stays Built.
const TERMINALS_CHECK_RUNNER_TOKEN = "vibe64.terminals.check-runner";
const NO_CHECK_RUNNER = null;

/**
 * Checks a host's check runner when it is received.
 * @param {unknown} runner
 */
function assertCheckRunner(runner) {
  if (runner === null || runner === undefined) return;
  // readable-check: allow method-probe - input validation: a host's check runner is checked when it is received
  if (typeof runner?.runNamedFiles !== "function" || typeof runner?.runWhole !== "function") {
    throw new TypeError("A host's check runner needs runNamedFiles and runWhole.");
  }
  // readable-check: allow method-probe - input validation: an optional runsBrowserChecks is a method, not a value
  if (runner.runsBrowserChecks !== undefined && typeof runner.runsBrowserChecks !== "function") {
    throw new TypeError("A host's check runner's runsBrowserChecks is a method answering a promise of true or false.");
  }
}

/**
 * Whether the host's runner runs browser checks now, as its runsBrowserChecks() answers within `ms`: false without the
 * method, or when it throws, rejects or answers later (a machines' listing that hangs costs one bounded wait).
 * @param {CheckRunner | null} runner
 * @param {number} ms
 */
async function runsBrowserChecksNow(runner, ms) {
  // readable-check: allow method-probe - optional operation: a host's runner may run browser checks
  if (typeof runner?.runsBrowserChecks !== "function") return false;
  let timer;
  const late = new Promise((resolve) => {
    timer = setTimeout(resolve, ms, false);
  });
  try {
    return (await Promise.race([Promise.resolve().then(() => runner.runsBrowserChecks()), late])) === true;
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

const checkError = (message, code) => vibe64Error(message, code);

/** package.json's scripts in `folder`, none without one. */
const scriptsIn = (folder) => readFile(path.join(folder, "package.json"), "utf8").then((text) => JSON.parse(text).scripts || {}).catch(() => ({}));

/**
 * The Stack's checks: its Verification commands, its `## Test files` entries and package.json's scripts.
 * @param {string} sourceRoot
 */
async function readStackChecks(sourceRoot) {
  const [verification, testFiles, scripts] = await Promise.all([
    inspectGenesisVerification({ projectRoot: sourceRoot }).then((inspection) => inspection.commands),
    inspectVibe64TestFiles({ projectRoot: sourceRoot }).then((inspection) => inspection.entries),
    scriptsIn(sourceRoot)
  ]);
  return { verification, testFiles, scripts };
}

/**
 * The session's connected copies; null when their records can't be read (Save and Update report those), so nothing that
 * reads them is keyed as though the session had none.
 */
function connectedCopiesOf(session) {
  try {
    return sessionConnectedCopies(session);
  } catch {
    return null;
  }
}

/**
 * The session's tree as one id, the tree's part of a check's key (checkRecords.js): its source's and each connected
 * copy's content and installed dependencies. Null when one can't be read.
 */
async function treeIdentity(session) {
  return treeIdentityOf({ root: sessionSourcePath(session), copies: connectedCopiesOf(session) });
}

/** Sums the runs' numeric counts by name; null when none counted. */
function countsOf(ran) {
  const counted = ran.map((run) => run.counts).filter((counts) => counts && typeof counts === "object");
  if (counted.length === 0) return null;
  const sum = {};
  for (const counts of counted) {
    for (const [name, value] of Object.entries(counts)) if (Number.isFinite(value)) sum[name] = (sum[name] ?? 0) + value;
  }
  return sum;
}

/**
 * Runs each group of files with its runner, one after another (`runs`, testFileRuns'): one group's answer as the host gave
 * it, a refusal as soon as one is refused; several are one: their labels and commands, the first exit that isn't 0 (null
 * for a run that answered none, which fails), their counts and their run ids.
 * @param {CheckRunner} runner
 * @param {object} session
 * @param {{ label: string, files: string[] }[]} runs
 * @param {string} cwd
 */
async function runNamed(runner, session, runs, cwd) {
  const ran = [];
  for (const { label, files } of runs) {
    const answer = await runner.runNamedFiles({ session, label, files, cwd });
    if (answer?.refusal) return answer;
    ran.push({ ...answer, label, files });
  }
  if (ran.length === 1) return ran[0];
  const failing = ran.find((run) => run.exit !== 0);
  return {
    label: ran.map((run) => run.label).join(", "),
    command: ran.map((run) => run.command).join("; "),
    counts: countsOf(ran),
    exit: failing ? failing.exit ?? null : 0,
    runId: ran.map((run) => run.runId).join(" ")
  };
}

/**
 * What makes item `number`'s check the same check (planCheckRuns.js joins only such a check): the session's tree, and
 * the active plan's item's title and test files. "" when the plan has no such item.
 * @param {object} context the plan's context
 * @param {{ sessionId: string, metadata?: Record<string, string> }} session
 * @param {number} number
 */
async function itemCheckIdentity(context, session, number) {
  const plan = await readWorkPlan(context).catch(() => null);
  const entry = plan?.status === "active" ? workPlanItems(plan.text).items[Number(number) - 1] : null;
  return entry ? JSON.stringify([await treeIdentity(session), entry.title, entry.tests?.files || []]) : "";
}

/**
 * Checks item `number` of the active plan: runs its named test files once on the session's tree and records the run.
 * Checks of different items of one session run at once (planCheckRuns.js keys them by session and item).
 * @param {object} context the plan's context
 * @param {{ sessionId: string, metadata?: Record<string, string> }} session the session, with its metadata
 * @param {number} number the item, numbered from 1
 * @param {{ runner?: CheckRunner | null, stack?: (sourceRoot: string) => Promise<object>, now?: () => Date }} [options]
 */
async function checkPlanItem(context, session, number, { runner = NO_CHECK_RUNNER, stack = readStackChecks, now = () => new Date() } = {}) {
  const plan = await readWorkPlan(context);
  if (plan?.status !== "active") throw checkError("There is no active plan to check an item of.", "vibe64_plan_check_plan_inactive");
  const entry = workPlanItems(plan.text).items[Number(number) - 1];
  if (!Number.isSafeInteger(number) || !entry) throw checkError(`The plan has no item ${number}: name an item by its number (1 for the first).`, "vibe64_plan_check_item_missing");
  const tests = entry.tests;
  if (tests?.refactor) {
    return {
      item: number,
      refactor: true,
      message: `Item ${number} changes no behaviour (Tests: refactor): it names no tests of its own and needs no run; the plan's whole ` +
        `Verification at its end proves it. No item check covers it, so full-tick it with a line under it saying how you proved it: "  ${MANUAL_PROOF_FORM}".`
    };
  }
  if (!tests?.files.length) {
    throw checkError(`Item ${number} names no tests: Senior writes an indented Tests line under it (Tests: \`file\`, or Tests: refactor).`, "vibe64_plan_check_tests_missing");
  }
  const files = tests.files;
  const sourceRoot = sessionSourcePath(session);
  const record = { item: number, title: entry.title, files, at: now().toISOString() };
  const save = async (fields) => {
    const saved = { ...record, ...fields };
    await writeItemCheck(context, saved);
    return { item: number, check: saved };
  };
  let declared;
  try {
    declared = await stack(sourceRoot);
  } catch (error) {
    return save({ passed: false, reason: `The Stack's checks can't be read: ${error?.message || error}`, fix: "make genesis/stack.md read again (genesis check)" });
  }
  const { runs, refusal } = testFileRuns(declared.testFiles, files, { scripts: declared.scripts });
  if (refusal) return save({ passed: false, ...refusal });
  if (!runner) {
    return save({ passed: false, reason: "This host runs no checks for Vibe64, so no recorded run can prove the item.", fix: "a host that runs checks (vibe64-helper check) records them" });
  }
  const tree = await treeIdentity(session);
  const earlier = (await readItemChecks(context)).find((check) => check.item === number && check.title === entry.title &&
    JSON.stringify(check.files) === JSON.stringify(files) && check.passed === true);
  if (earlier && Boolean(tree) && earlier.tree === tree) return { item: number, check: earlier, already: true };
  let run;
  try {
    run = await runNamed(runner, session, runs, sourceRoot);
  } catch (error) {
    return save({ passed: false, tree, reason: `Its run on the session's tree could not be made: ${error?.message || error}`, fix: "run the item's check again" });
  }
  if (run?.refusal) return save({ passed: false, tree, ...run.refusal });
  const { label, command, exit, runId } = run;
  const ran = { label, command, counts: run.counts ?? null, exit, runId, tree };
  if (run.exit !== 0) return save({ passed: false, ...ran, reason: `Its tests fail: ${run.command} exited ${run.exit}.`, fix: "" });
  return save({ passed: true, ...ran });
}

/**
 * The plan's full-ticked items that name test files and that nothing proves: `failed`, its last check failed;
 * `unchecked`, no record of the item as it is now worded (its title or Tests line changed since). A recorded pass stays
 * the item's proof after later changes, and a Checked line by hand is the item's proof whatever its records say (the
 * owner's decision, 24 Dec 2026: no separate plan check per item is demanded again before handoff). Items proven
 * another way never count: `Tests: refactor`.
 * @param {object} context the plan's context
 * @param {{ text: string }} plan
 * @returns {Promise<{ failed: number[], unchecked: number[] }>}
 */
async function staleItems(context, plan) {
  const records = new Map(currentItemChecks(plan.text, await readItemChecks(context)).map((record) => [record.item, record]));
  const found = { failed: [], unchecked: [] };
  for (const entry of workPlanItems(plan.text).items) {
    if (!entry.checked || entry.tests?.refactor || !entry.tests?.files.length || entry.byHand) continue;
    const record = records.get(entry.item);
    if (!record) found.unchecked.push(entry.item);
    else if (record.passed !== true) found.failed.push(entry.item);
  }
  return found;
}

// How refuseStaleChecks names each kind of item that nothing proves, one item or several.
const NOT_PROVEN_NOW = Object.freeze({
  failed: ["failed its last check", "failed their last check"],
  unchecked: ["has no recorded check of its title and Tests line as they are now", "have no recorded check of their titles and Tests lines as they are now"]
});

/**
 * Refuses a report that the plan is finished, or its completion, while a ticked item has neither a passed check nor a
 * Checked line by hand (staleItems), naming those items and why.
 * @param {object} context the plan's context
 * @param {{ text: string }} plan
 */
async function refuseStaleChecks(context, plan) {
  const found = await staleItems(context, plan);
  const named = Object.entries(NOT_PROVEN_NOW).filter(([kind]) => found[kind].length > 0).map(([kind, [one, several]], index) => {
    const items = found[kind];
    return `${index === 0 ? "Item" : "item"}${items.length === 1 ? "" : "s"} ${items.join(", ")} ${items.length === 1 ? one : several}`;
  });
  if (named.length) {
    const { failed, unchecked } = found;
    throw vibe64Error(
      `${named.join("; ")}: run vibe64-helper plan check --item N for each, or, where no automated check can cover it, ` +
        "write its Checked line by hand saying how it was proven, then report again.",
      "vibe64_work_plan_checks_stale",
      { status: 409, params: { items: [...failed, ...unchecked].sort((a, b) => a - b), failed, unchecked } }
    );
  }
}

/**
 * Whether the checkout at `treeRoot` is the plan's starting tree: the commit its changes start from (planStartCommit),
 * with nothing changed or added.
 */
async function startingTree(session, treeRoot) {
  const start = await planStartCommit(session);
  if (!start || await commitNamed(treeRoot, "HEAD") !== start) return false;
  const status = await sourceGit(treeRoot, ["status", "--porcelain"]);
  return status.ok && status.stdout.trim() === "";
}

/**
 * Why the host's check refuses the whole Verification now: a plan's turns never run it while the plan is Building (its
 * record working: its items, its Review and Deslop, or a fix after its final check failed), except on the plan's
 * starting tree (12 Dec 2026): a checkout of the commit its changes start from with nothing changed, the code before
 * the plan, which any plan may measure once, its record answering any run after (a test pass's measurement before its
 * work; its final check is the one after). A plan saved but not started, paused, waiting for the person or in its final
 * check has no turns running: direct work beside it runs its Verification parts (W34, 29 Dec 2026: a saved plan's open
 * items refused a bug fix's lint). Null when it may run.
 * @param {object} context the plan's context
 * @param {{ session?: { sessionId: string, metadata?: Record<string, string> }, treeRoot?: string }} [check] the session
 *   and the checkout the check runs from
 */
async function wholeCheckRefusal(context, { session, treeRoot } = {}) {
  const plan = await readWorkPlan(context).catch(() => null);
  if (plan?.status !== "active") return null;
  if (planRunState(await readPlanState(context).catch(() => null)) !== "working") return null;
  if (session && treeRoot && await startingTree(session, treeRoot)) return null;
  const start = session ? await planStartCommit(session) : "";
  return "A plan's turns never run the whole Verification: run an item's own tests with vibe64-helper plan check --item N."
    + (start ? ` Only the code before the plan's changes runs whole: from a worktree of ${start}, its starting commit, with nothing changed.` : "");
}

/**
 * The project's check records as a plan's own calls reach them: over the project's state root in the context, with no
 * Development Env (its named checks keyed as they always were: their command, files and tree).
 */
function recordsOf(context) {
  return createCheckRecords({
    stateRoot: async () => context.runtime.stateRoot,
    environment: async () => ({}),
    copiesOf: connectedCopiesOf
  });
}
// A named check as its runner was asked it, its files in one order.
const namedArgv = ({ argv, files }) => (files.length > 0 ? [...argv, "--", ...[...files].sort()] : argv);

/**
 * The passed record of a named-files check on the session's tree as it is now, which the host's check returns rather
 * than running it again; null when none passed on this tree.
 * @param {object} context
 * @param {{ sessionId: string, metadata?: Record<string, string> }} session
 * @param {{ argv: string[], files: string[] }} check
 */
async function namedCheckRecord(context, session, check) {
  const records = recordsOf(context);
  const source = sessionSourcePath(session);
  return records.passOf((await records.inputsOf({ session, argv: namedArgv(check), cwd: source, treeRoot: source })).key);
}

/**
 * Whether each of `checks` (a check of the named files, or of none for a whole entry) has a passing record on `tree`.
 * @param {object} context
 * @param {string} tree the session's tree (treeIdentity)
 * @param {{ argv: string[], files: string[] }[]} checks
 */
async function namedChecksPassed(context, tree, checks) {
  return recordsOf(context).entriesPassed(tree, {}, checks.map(namedArgv));
}

/**
 * Records a named-files check the host ran, on the session's tree as it is now: a host that gives only the named check
 * reports it without the key it was asked under, so its record is of the tree as it is when reported, as it always was.
 * @param {object} context
 * @param {{ sessionId: string, metadata?: Record<string, string> }} session
 * @param {{ argv: string[], files: string[], command: string, counts?: object, exit: number, runId: string }} check
 */
async function recordNamedCheck(context, session, check) {
  const source = sessionSourcePath(session);
  const records = recordsOf(context);
  const named = { session, argv: namedArgv(check), cwd: source, treeRoot: source };
  const run = { command: check.command, counts: check.counts ?? null, exit: check.exit, runId: check.runId };
  return records.record({ ...named, key: (await records.inputsOf(named)).key }, run);
}

export {
  NO_CHECK_RUNNER, TERMINALS_CHECK_RUNNER_TOKEN, assertCheckRunner, checkPlanItem, connectedCopiesOf, itemCheckIdentity, namedCheckRecord,
  namedChecksPassed, readStackChecks, recordNamedCheck, refuseStaleChecks, runsBrowserChecksNow, staleItems, treeIdentity,
  wholeCheckRefusal
};
