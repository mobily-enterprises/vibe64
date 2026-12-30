// What a composed host builds its checks on (docs/host-check-runner-contract.md): the check runner it provides
// (TERMINALS_CHECK_RUNNER_TOKEN: runNamedFiles and runWhole), and the check policy Vibe64 provides it
// (TERMINALS_CHECK_POLICY_TOKEN), which its own `vibe64-helper check` calls by session id before and after each run: the
// whole Verification is refused while the session's plan is Building (never a plan saved and not started); a check that passed on
// exactly what it checks answers that pass and runs nothing; a check whose last run failed runs only what failed; and
// each run is recorded, with a warning when it took noticeably longer than its command's last pass (the project's check
// records, checkRecords.js, one key for what a check checks). The policy works out the tree itself, from the session's
// source and connected copies, as `vibe64-helper plan check` does, so both agree on "the same tree". A person's whole
// run of one Verification entry is recorded too (recordWholeRun), and once every entry passed on the same tree the
// project's full test suite passed (fullTestSuiteRecord.js), and a pass whose review holds at HEAD is verified
// (verifyOpenPass): the whole Verification runs only when the person asks for it.
//
// A host that gives the policy a check as it asked it (`argv`, its folder `cwd` and checkout `treeRoot`) gets the
// rules for every check it runs, its answers richer (`answer`, `narrow` or `run`, with the check's `key`); one that
// gives only a named check (`check` and `files`) gets that check's passed record, as before.
import { sessionSourcePath } from "@local/vibe64-core/server/sessionSourcePath";
import { commitNamed } from "./afterPlanBase.js";
import { createCheckRecords } from "./checkRecords.js";
import { recordFullTestSuitePass } from "./fullTestSuiteRecord.js";
import { createGenesisPassRun } from "./genesisPassRun.js";
import {
  NO_CHECK_RUNNER, TERMINALS_CHECK_RUNNER_TOKEN, assertCheckRunner, connectedCopiesOf, namedCheckRecord, namedChecksPassed, readStackChecks,
  recordNamedCheck, wholeCheckRefusal
} from "./planItemChecks.js";

const TERMINALS_CHECK_POLICY_TOKEN = "vibe64.terminals.check-policy";

/**
 * The project's check records over the project service: its state root, and each session's Development Env values.
 * @param {{ createRuntimeWithoutSource: () => Promise<{ stateRoot: string }>,
 *   projectInspectionEnvironment: (input: { sessionId: string }) => Promise<Record<string, string>> }} project
 */
function projectCheckRecords(project) {
  return createCheckRecords({
    stateRoot: async () => (await project.createRuntimeWithoutSource()).stateRoot,
    environment: (session) => project.projectInspectionEnvironment({ sessionId: session.sessionId }),
    copiesOf: connectedCopiesOf
  });
}

// A host's check as it asked it: its command with its files, its folder and the checkout it runs from.
const asked = (input) => Array.isArray(input?.argv);
const checkOf = (session, input) => ({
  session,
  argv: input.argv.map(String),
  cwd: input.cwd,
  treeRoot: input.treeRoot || input.cwd,
  ...(input.toolset ? { toolset: String(input.toolset) } : {})
});
// What a run's record keeps from a host's report of it.
const runOf = (input) => ({
  command: input.command,
  counts: input.counts ?? null,
  exit: input.exit,
  runId: input.runId,
  output: input.output,
  durationMs: input.durationMs,
  where: input.where,
  narrowed: input.narrowed ?? null,
  runnerCommand: input.runnerCommand,
  ...(input.entry ? { entry: input.entry } : {}),
  // The failure limit the host ran it with, at which its runner may have stopped (checkRecords.js runs it whole then).
  ...(Number.isSafeInteger(input.failureCap) && input.failureCap > 0 ? { failureCap: input.failureCap } : {})
});

/**
 * The whole Verification the person asked for passed on the session's tree (its run `ref`, the check's id): the
 * session's open pass run whose review holds at HEAD (Genesis 1.12.1's step 4 of 4, Finish) and isn't verified yet is
 * recorded verified, on HEAD and Genesis's tree, so its record shows "(verified at <short>)". Nothing else starts a
 * full run, and a status or step Genesis refuses leaves the pass as it is.
 * @param {object} passRun Genesis's pass runs (genesisPassRun.js)
 * @param {object} context the session's pass context, with its source
 * @param {string} ref the run's id
 */
async function verifyOpenPass(passRun, context, ref) {
  const status = await passRun.status(context, {});
  if (!status?.run || status.step?.n !== 4 || status.verified === true) return;
  const head = await commitNamed(context.sourceRoot, "HEAD");
  await passRun.step(context, { step: "verified", head, tree: status.tree, exit: 0, ref });
}

/**
 * The check policy, keyed by session id. Call it inside the session's project, as a host's vibe64-helper group runs
 * (its `run`): the project's session store opens the session by id there.
 * @param {{ project: { createSessionStore: (options: { sessionId: string }) => Promise<object>,
 *   createRuntimeWithoutSource: () => Promise<{ stateRoot: string }>,
 *   projectInspectionEnvironment?: (input: { sessionId: string }) => Promise<Record<string, string>> },
 *   stack?: (sourceRoot: string) => Promise<{ verification: { label: string, argv: string[] }[] }> }} dependencies stack:
 *   the Stack's checks in the session's source (readStackChecks)
 * @param {object} [dependencies.passRun] Genesis's pass runs (genesisPassRun.js), which a passing whole Verification
 *   verifies (verifyOpenPass)
 */
function createCheckPolicy({ project, stack = readStackChecks, passRun = createGenesisPassRun() }) {
  const records = projectCheckRecords(project);

  /** The session's plan context and the session with its metadata (its source and connected copies). */
  async function sessionOf(sessionId) {
    const store = await project.createSessionStore({ sessionId });
    const descriptor = await store.readSessionSourceDescriptor(sessionId);
    const session = { ...descriptor, ...await store.readSession(sessionId), id: sessionId, sessionId };
    const { stateRoot } = await project.createRuntimeWithoutSource();
    return { context: { runtime: { store, stateRoot }, session: { sessionId } }, session };
  }

  /**
   * Whether the host's check refuses the whole Verification now: `{ refusal: { reason, fix } }` while the session's
   * plan is Building (a plan's turns never run it; a plan saved and not started, paused or waiting refuses nothing),
   * unless it runs from the plan's starting tree (`treeRoot`, the checkout it runs from), else null.
   * @param {string} sessionId
   * @param {{ treeRoot?: string }} [check]
   */
  async function checkWholeRefusal(sessionId, { treeRoot } = {}) {
    const { context, session } = await sessionOf(sessionId);
    const reason = await wholeCheckRefusal(context, { session, treeRoot });
    return reason ? { refusal: { reason, fix: "run an item's own tests with vibe64-helper plan check --item N" } } : null;
  }

  /**
   * Before a check runs. Given the check as the host asked it (`argv`, `cwd`, `treeRoot`, and for a check that may run
   * only what failed `narrowable`, `command`, `filter` and `files`): `{ answer, key }` with the pass of exactly what it
   * checks, `{ narrow, key }` with the command that runs only what its last run failed and the line that says so, or
   * `{ run: true, key }`. Given only a named check (`check`, `files`): the record of that check passed on the session's
   * tree as it is now, or null.
   * @param {string} sessionId
   * @param {{ check?: string[] | null, files?: string[], argv?: string[], cwd?: string, treeRoot?: string, narrowable?: boolean,
   *   command?: string[], filter?: string[] }} named
   */
  async function passedNamedCheck(sessionId, named) {
    const { context, session } = await sessionOf(sessionId);
    if (!asked(named)) return namedCheckRecord(context, session, { argv: named.check, files: named.files });
    return records.consult({
      ...checkOf(session, named),
      narrowable: Boolean(named.narrowable),
      command: named.command,
      filter: named.filter || [],
      files: named.files || []
    });
  }

  /**
   * Records a check the host ran to its exit, on what it checked as it is now (a pass only when that is still what it
   * was at the `key` the policy answered before it ran); answers the record, with `warning` when it took noticeably
   * longer than its command's last pass. Given only a named check, its record on the session's tree.
   * @param {string} sessionId
   * @param {{ check?: string[] | null, files?: string[], command: string, counts?: object, exit: number, runId: string,
   *   argv?: string[], cwd?: string, treeRoot?: string, key?: string | null, output?: string, durationMs?: number,
   *   where?: string, narrowed?: object | null, runnerCommand?: string[] }} run
   */
  async function recordNamedRun(sessionId, run) {
    const { context, session } = await sessionOf(sessionId);
    if (!asked(run)) {
      const { check, files, command, counts, exit, runId } = run;
      return recordNamedCheck(context, session, { argv: check, files, command, counts, exit, runId });
    }
    return records.record({ ...checkOf(session, run), key: run.key }, runOf(run));
  }

  /** The full test suite passed on the session's tree: its record, and the open pass's verified (verifyOpenPass). */
  async function suitePassed(context, session, ref) {
    await recordFullTestSuitePass(context.runtime.stateRoot, new Date());
    await verifyOpenPass(passRun, { ...context, sourceRoot: sessionSourcePath(session) }, ref).catch(() => null);
  }

  /**
   * Records a person's whole run of one Verification entry (a named check of no files), on the session's tree as it is
   * now; once every entry the Stack declares has passed on that tree, the project's full test suite passed. One entry's
   * pass is not the suite's: a whole run is one entry per check (`vibe64-helper check -- <entry>`). Answers the record.
   * @param {string} sessionId
   * @param {{ check: string[], command: string, exit: number, runId: string, argv?: string[], cwd?: string,
   *   treeRoot?: string, key?: string | null, output?: string, durationMs?: number, where?: string }} run the entry's
   *   argv as declared (`check`), and how the host asked it
   */
  async function recordWholeRun(sessionId, run) {
    const { context, session } = await sessionOf(sessionId);
    const { verification = [] } = run.exit === 0 ? await stack(sessionSourcePath(session)) : {};
    const entries = verification.map(({ argv }) => argv);
    if (!asked(run)) {
      const entry = { argv: run.check, files: [], command: run.command, exit: run.exit, runId: run.runId };
      const record = await recordNamedCheck(context, session, entry);
      if (entries.length > 0 && await namedChecksPassed(context, record.tree, entries.map((argv) => ({ argv, files: [] })))) {
        await suitePassed(context, session, run.runId);
      }
      return record;
    }
    const check = checkOf(session, run);
    const record = await records.record({ ...check, key: run.key }, runOf({ ...run, entry: run.check }));
    const { tree, values } = await records.inputsOf(check);
    if (record.key && entries.length > 0 && await records.entriesPassed(tree, values, entries, check.toolset)) {
      await suitePassed(context, session, run.runId);
    }
    return record;
  }

  return Object.freeze({
    wholeCheckRefusal: checkWholeRefusal,
    namedCheckRecord: passedNamedCheck,
    recordNamedCheck: recordNamedRun,
    recordWholeRun
  });
}

export {
  NO_CHECK_RUNNER, TERMINALS_CHECK_POLICY_TOKEN, TERMINALS_CHECK_RUNNER_TOKEN, assertCheckRunner, createCheckPolicy, projectCheckRecords
};
