// What a composed host builds its checks on (docs/host-check-runner-contract.md): the check runner it provides
// (TERMINALS_CHECK_RUNNER_TOKEN: runNamedFiles and runWhole), and the check policy Vibe64 provides it
// (TERMINALS_CHECK_POLICY_TOKEN), which its own `vibe64-helper check` calls by session id before and after each run: the
// whole Verification is refused while the session's plan is in Implementation or Building, and a named-files check that
// already passed on the session's tree is not run again but its record returned. The policy works out the tree itself,
// from the session's source and connected copies, as `vibe64-helper plan check` does, so both agree on "the same tree".
// A person's whole run of one Verification entry is recorded too (recordWholeRun), and once every entry passed on the
// same tree the project's full test suite passed (fullTestSuiteRecord.js).
import { sessionSourcePath } from "@local/vibe64-core/server/sessionSourcePath";
import { recordFullTestSuitePass } from "./fullTestSuiteRecord.js";
import {
  NO_CHECK_RUNNER, TERMINALS_CHECK_RUNNER_TOKEN, assertCheckRunner, namedCheckRecord, namedChecksPassed, readStackChecks, recordNamedCheck,
  wholeCheckRefusal
} from "./planItemChecks.js";

const TERMINALS_CHECK_POLICY_TOKEN = "vibe64.terminals.check-policy";

/**
 * The check policy, keyed by session id. Call it inside the session's project, as a host's vibe64-helper group runs
 * (its `run`): the project's session store opens the session by id there.
 * @param {{ project: { createSessionStore: (options: { sessionId: string }) => Promise<object>,
 *   createRuntimeWithoutSource: () => Promise<{ stateRoot: string }> },
 *   stack?: (sourceRoot: string) => Promise<{ verification: { label: string, argv: string[] }[] }> }} dependencies stack:
 *   the Stack's checks in the session's source (readStackChecks)
 */
function createCheckPolicy({ project, stack = readStackChecks }) {
  /** The session's plan context and the session with its metadata (its source and connected copies). */
  async function sessionOf(sessionId) {
    const store = await project.createSessionStore({ sessionId });
    const descriptor = await store.readSessionSourceDescriptor(sessionId);
    const session = { ...descriptor, ...await store.readSession(sessionId), id: sessionId, sessionId };
    return { context: { runtime: { store }, session: { sessionId } }, session };
  }

  /**
   * Whether the host's check refuses the whole Verification now: `{ refusal: { reason, fix } }` while the session's
   * plan is in Implementation, or Building once every item is proven (a plan's turns never run it), else null.
   * @param {string} sessionId
   */
  async function checkWholeRefusal(sessionId) {
    const { context } = await sessionOf(sessionId);
    const reason = await wholeCheckRefusal(context);
    return reason ? { refusal: { reason, fix: "run an item's own tests with vibe64-helper plan check --item N" } } : null;
  }

  /**
   * The record of a named-files check that passed on the session's tree as it is now, which the host's check returns
   * instead of running it again; null when none did.
   * @param {string} sessionId
   * @param {{ check: string[], files: string[] }} named the Verification command (or Test files entry) as declared, and the files
   */
  async function passedNamedCheck(sessionId, { check, files }) {
    const { context, session } = await sessionOf(sessionId);
    return namedCheckRecord(context, session, { argv: check, files });
  }

  /**
   * Records a named-files check the host ran, on the session's tree as it is now; answers the record.
   * @param {string} sessionId
   * @param {{ check: string[], files: string[], command: string, counts?: object, exit: number, runId: string }} run
   */
  async function recordNamedRun(sessionId, { check, files, command, counts, exit, runId }) {
    const { context, session } = await sessionOf(sessionId);
    return recordNamedCheck(context, session, { argv: check, files, command, counts, exit, runId });
  }

  /**
   * Records a person's whole run of one Verification entry (a named check of no files), on the session's tree as it is
   * now; once every entry the Stack declares has passed on that tree, the project's full test suite passed. One entry's
   * pass is not the suite's: a whole run is one entry per check (`vibe64-helper check -- <entry>`). Answers the record.
   * @param {string} sessionId
   * @param {{ check: string[], command: string, exit: number, runId: string }} run the entry's argv as declared
   */
  async function recordWholeRun(sessionId, { check, command, exit, runId }) {
    const { context, session } = await sessionOf(sessionId);
    const record = await recordNamedCheck(context, session, { argv: check, files: [], command, exit, runId });
    if (exit !== 0) return record;
    const { verification = [] } = await stack(sessionSourcePath(session));
    if (verification.length > 0 && await namedChecksPassed(context, record.tree, verification.map(({ argv }) => ({ argv, files: [] })))) {
      await recordFullTestSuitePass((await project.createRuntimeWithoutSource()).stateRoot, new Date());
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

export { NO_CHECK_RUNNER, TERMINALS_CHECK_POLICY_TOKEN, TERMINALS_CHECK_RUNNER_TOKEN, assertCheckRunner, createCheckPolicy };
