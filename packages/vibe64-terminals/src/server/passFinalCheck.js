// A pass's final check, the parts that are the pass's own (26 Dec 2026: passes come out of plans): the record a check
// keeps (planOwner, the plan's state as it always was, or passOwner, the pass's check record, passCheckState.js), what
// Genesis must say before a pass is checked, whether its check is a Master pass's checkpoint, the commit and tree its
// `verified` names, and its one automatic fix turn. assistantRoutingPlanChecks.js runs the check itself, for a plan and
// a pass alike.
import { CHECK_ENVIRONMENT_FIRST } from "@local/vibe64-runtime/shared/assistantWholeChecks";
import { sessionSourcePath } from "@local/vibe64-core/server/sessionSourcePath";
import { commitNamed, sourceGit } from "./afterPlanBase.js";
import { readPlanState } from "./assistantWorkPlan.js";
import { createCheckRecords } from "./checkRecords.js";
import { endWithPlan } from "./assistantRoutingRequests.js";
import { readPassCheck } from "./passCheckState.js";
import { PASS_COMMAND, PASS_STEPS, passMarkers } from "./passRequests.js";

// The chat's line as a pass's automatic fix starts.
const PASS_AUTOMATIC_FIX_NOTICE = "The pass's final check failed: Vibe64 has the AI fix it once, then runs the check again.";

/**
 * Whose record a final check keeps (`{ on, phase, part?, waiting?, automaticFix?, at }`): the plan's state, written as
 * it always was, or a pass's check record, which also keeps the run it checks (`passRun`). Each owner reads it, moves it
 * to a phase, makes it wait for the person (aborting a check running now) and writes it whole.
 * @param {import("./types.js").AssistantRoutingRecords} records
 */
function createCheckOwners(records) {
  const planOwner = Object.freeze({
    kind: "plan",
    read: (context) => readPlanState(context),
    recordPhase: (context, phase, fields) => records.recordPhase(context, phase, fields),
    waitForPerson: (context, waiting) => records.waitForPerson(context, waiting),
    record: (context, record) => records.recordPlanState(context, record, { partOnly: false })
  });
  const passOwner = Object.freeze({
    kind: "pass",
    read: (context) => readPassCheck(context),
    /**
     * The pass's check moves to `phase`; its one automatic fix stays recorded while it checks the same run, and a wait
     * goes. `fields.passRun` names the run on the first write.
     */
    async recordPhase(context, phase, { passRun = null, ...fields } = {}) {
      const current = await readPassCheck(context).catch(() => null);
      const run = passRun || current?.passRun;
      const kept = current?.passRun?.runId === run?.runId && current.automaticFix ? { automaticFix: current.automaticFix } : {};
      await records.recordPassCheck(context, { on: true, phase, passRun: run, ...kept, ...fields });
    },
    waitForPerson: (context, waiting) => records.waitPassForPerson(context, waiting),
    record: (context, record) => records.recordPassCheck(context, record)
  });
  /**
   * The owner whose record is there now: a pass's while its check is Checking (a plan may sit paused beside a pass
   * request), else the plan's while it has one, else a pass's, else the plan's. The person's Stop of a check running
   * now, a restart's check run again (checkAgain) and what a check owes at a turn's end (owedAtTurnEnd) all ask it.
   */
  async function ownerNow(context) {
    const pass = await readPassCheck(context).catch(() => null);
    if (pass?.phase === "checking" && !pass.waiting) return passOwner;
    if (await readPlanState(context).catch(() => null)) return planOwner;
    return pass ? passOwner : planOwner;
  }
  /**
   * Leaves whichever check is Checking waiting for the person, aborting it as it runs (the plan's records.waitForPerson,
   * or the pass's): what a restart's reconcile records for a check an earlier editor left running.
   * @returns {Promise<boolean>} whether this recorded it
   */
  async function waitCheckForPerson(context, waiting) {
    return (await ownerNow(context)).waitForPerson(context, waiting);
  }
  return Object.freeze({
    planOwner,
    passOwner,
    ownerNow,
    waitCheckForPerson
  });
}

/**
 * Whether a pass's check is a checkpoint: its run is an item of a queue that verifies at its end (a Master pass), and
 * another item is still queued after it, so the whole Verification runs after the last (Genesis's Master pass rule).
 * @param {{ master?: boolean } | null} passRun the request's run
 * @param {{ queue?: { verify?: string, items?: Array<{ state: string }> } | null }} status Genesis's status of the run
 */
const passCheckpoint = (passRun, status) => Boolean(passRun?.master) && status?.queue?.verify === "end" &&
  (Array.isArray(status.queue.items) ? status.queue.items : []).some((item) => item.state === "queued");

/**
 * The session source's HEAD and its tree, as Genesis's `verified` names them: the commit, and Git's id of its tree
 * ("" when either can't be read).
 * @param {object} session
 * @returns {Promise<{ head: string, tree: string }>}
 */
async function sourceHeadTree(session) {
  const root = sessionSourcePath(session);
  if (!root) return { head: "", tree: "" };
  const head = await commitNamed(root, "HEAD");
  const tree = head ? await sourceGit(root, ["rev-parse", "--verify", "--quiet", `${head}^{tree}`]) : null;
  return { head, tree: tree?.ok ? tree.stdout.trim() : "" };
}

/**
 * The tracked files the session source holds uncommitted changes to, as Genesis reads its clean tree (`git status
 * --porcelain --untracked-files=no`), each named by its path; [] when it is clean or can't be read (Genesis's own
 * clean-tree refusal still holds then).
 * @param {object} session
 * @returns {Promise<string[]>}
 */
async function uncommittedTracked(session) {
  const root = sessionSourcePath(session);
  if (!root) return [];
  const status = await sourceGit(root, ["status", "--porcelain", "--untracked-files=no"]);
  if (!status?.ok) return [];
  return status.stdout.split("\n").filter((line) => line.trim()).map((line) => line.slice(3));
}

/**
 * Why a pass can't go on to its next step while the session source holds uncommitted changes to tracked files, or "":
 * Genesis's `finish` refuses a tree that isn't clean (clean-tree), and its Review and Deslop and final check would only
 * run again once they were committed (26 Dec 2026). Its last sentence ends with the way it goes on, the caller's.
 * @param {string[]} paths uncommittedTracked's answer
 */
function uncommittedRefusal(paths) {
  if (!paths.length) return "";
  const named = `${paths.slice(0, 10).join(", ")}${paths.length > 10 ? `, and ${paths.length - 10} more` : ""}`;
  return `The session source holds uncommitted changes to ${paths.length === 1 ? "a tracked file" : `${paths.length} tracked files`}: ` +
    `${named}. Genesis finishes a pass only on a clean tree, so commit each change that belongs to the pass, or drop it ` +
    "(git restore <file>)";
}

/**
 * What a pass's check needs before it runs, or why it can't: a host check runner and Genesis's pass runs, the run
 * reviewed at HEAD (Genesis derives `reviewed` on read, so it counts only at its commit), a clean tree and HEAD. Answers the check's
 * facts (`checkpoint`, `quick`: the host's quick check runs it, `head`, Genesis's `tree` hash), or `{ refusal }`, the words
 * the pass waits with.
 * @param {{ checkRunner: import("./types.js").CheckRunner | null, genesisPass: object }} hosts Genesis's pass runs, or
 *   NO_PASS_RUNS, which refuses its status
 * @param {object} context the session's
 * @param {{ pass: string, master?: boolean }} passRun the run the check is for
 * @returns {Promise<{ checkpoint: boolean, quick: boolean, head: string, tree: string } | { refusal: string }>}
 */
async function passCheckNeeds({ checkRunner, genesisPass }, context, passRun) {
  let status;
  try {
    status = await genesisPass.status(context, { pass: passRun.pass });
  } catch (error) {
    return { refusal: `The pass's final check couldn't start: Genesis's status of the pass couldn't be read: ${error.message}` };
  }
  if (!passMarkers(status).has("reviewed")) {
    const step = Number.isSafeInteger(status?.step?.n) ? `, at step ${status.step.n} of ${PASS_STEPS}` : "";
    const refusal = `The pass's final check needs its Review and Deslop at the current commit first: Genesis has the pass${step} ` +
      `(${PASS_COMMAND} status).`;
    return { refusal };
  }
  const uncommitted = uncommittedRefusal(await uncommittedTracked(context.session));
  if (uncommitted) return { refusal: `The pass's final check couldn't start: ${uncommitted}.` };
  const { head } = await sourceHeadTree(context.session);
  if (!head) return { refusal: "The pass's final check couldn't start: the session source's current commit couldn't be read." };
  const checkpoint = passCheckpoint(passRun, status);
  // Genesis's own hash of the tree the check runs on (its status's `tree`, its codebase hash), which `verified` names
  // and `finish` compares with the tree as it is then.
  const tree = typeof status?.tree === "string" ? status.tree : "";
  const runStartedAt = typeof status?.run?.startedAt === "string" ? status.run.startedAt : "";
  // readable-check: allow method-probe - optional operation: a host's runner may offer a quick check (hostChecks.js)
  const quick = checkpoint && Boolean(checkRunner) && typeof checkRunner.runQuickCheck === "function";
  return { checkpoint, quick, head, tree, runStartedAt };
}

// What a pass's `verified` says while passes finish on their focused tests (the owner, 28 Dec 2026: "consider the pass
// finished once the focused tests pass"): no whole Verification ran. Genesis 1.11.3 finishes a run only after
// `verified`. This host:focused-tests-only record lasts only until the Genesis 1.12.1 pin, which finishes a pass after its review.
const FOCUSED_ONLY = "focused tests only, no full run";
const FOCUSED_IDS_NAMED = 50;

/**
 * The ref of a focused-only `verified`: FOCUSED_ONLY, then the ids of the checks the session ran since its run started
 * (the project's check records, checkRecords.js, oldest first), or "none recorded".
 * @param {object} context the session's, with its project's state root
 * @param {string} since when the run started (Genesis's status), an ISO time
 */
async function focusedRef(context, since) {
  const records = createCheckRecords({
    stateRoot: async () => context.runtime.stateRoot, environment: async () => ({}), copiesOf: () => null
  });
  const kept = await records.readRecords().catch(() => []);
  const ids = [...new Set(kept.filter((record) => record.sessionId === context.session.sessionId && !record.carried &&
    record.runId && since && String(record.at || "") >= since).map((record) => String(record.runId)))].reverse();
  if (!ids.length) return `${FOCUSED_ONLY}; none recorded`;
  const more = ids.length > FOCUSED_IDS_NAMED ? `, and ${ids.length - FOCUSED_IDS_NAMED} more` : "";
  return `${FOCUSED_ONLY}; checks ${ids.slice(-FOCUSED_IDS_NAMED).join(", ")}${more}`;
}

/**
 * The request as a pass's one automatic fix leaves it before its turn is prepared: the pass's implementation again,
 * driving `passRun`, with no plan and nothing reopened, its check's fields gone. Changes it in place.
 * @param {object} state the request the fix goes on
 * @param {object} passRun the run the check was for
 */
function passFixTurn(state, passRun) {
  endWithPlan(state);
  for (const field of ["planVerification", "wholeChecks", "checkAfterAnswer"]) delete state[field];
  Object.assign(state, {
    passRun,
    planInvolved: false,
    planReview: false,
    workflow: true,
    review: false,
    reviewsPlan: false,
    reason: "implementation",
    workPlan: null,
    resolvedMode: state.mode === "auto" ? "senior" : state.mode
  });
}

/**
 * What a pass's one automatic fix asks: the pass's implementation, told what failed (its message, first error lines
 * and log), to look at the environment first, fix it as the pass's own fixes are recorded, and report complete, after
 * which Vibe64 has the fix proved, the pass's changes reviewed and the check run again; or, where it can't, to say why
 * in its reply.
 * @param {{ message: string, firstLines?: string[], log?: string }} failed why the pass waits (its `waiting`)
 */
function passFixRequest(failed) {
  const lines = failed.firstLines?.length ? `\n\nIts first error lines:\n${failed.firstLines.join("\n")}` : "";
  const log = failed.log ? `\n\nThe full log: ${failed.log}` : "";
  return {
    message: `${failed.message}${lines}${log}\n\n${CHECK_ENVIRONMENT_FIRST}\n\nFix what failed, recording each fix as this pass ` +
      `records its fixes (${PASS_COMMAND} fix add, with its tests), then report complete: Vibe64 has the fix proved, the ` +
      "pass's changes reviewed and the check run again. A failure the machine caused (load, a time limit, a broken " +
      "download, a part cut off) gets no change to the code: change nothing, say why in your reply and report complete. " +
      "Never change how the Stack's Verification is split into parts, or what a part runs, to make the check pass: that " +
      "is the person's decision. If you can't fix it, your reply tells the person in plain words what failed (the part " +
      "and the test files it named), why you think so and what you tried. Anything you need from the person must be a " +
      "numbered question in your reply. This is the pass's one automatic fix: never report wait.",
    displayMessage: "Fix what failed in the pass's final check."
  };
}

export {
  FOCUSED_ONLY, PASS_AUTOMATIC_FIX_NOTICE, createCheckOwners, focusedRef, passCheckNeeds, passCheckpoint, passFixRequest, passFixTurn,
  sourceHeadTree, uncommittedRefusal, uncommittedTracked
};
