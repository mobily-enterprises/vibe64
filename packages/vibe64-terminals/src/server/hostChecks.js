// What a composed host builds its checks on (docs/host-check-runner-contract.md): the check runner it provides
// (TERMINALS_CHECK_RUNNER_TOKEN: runNamedFiles and runWhole), and the check policy Vibe64 provides it
// (TERMINALS_CHECK_POLICY_TOKEN), which its own `vibe64-helper check` calls by session id before and after each run: the
// whole Verification is refused while the session's plan is in Implementation, and a named-files check that already
// passed on the session's tree is not run again but its record returned. The policy works out the tree itself, from the
// session's source and connected copies, as `vibe64-helper plan check` does, so both agree on "the same tree".
import { NO_CHECK_RUNNER, TERMINALS_CHECK_RUNNER_TOKEN, assertCheckRunner, namedCheckRecord, recordNamedCheck, wholeCheckRefusal } from "./planItemChecks.js";

const TERMINALS_CHECK_POLICY_TOKEN = "vibe64.terminals.check-policy";

/**
 * The check policy, keyed by session id. Call it inside the session's project, as a host's vibe64-helper group runs
 * (its `run`): the project's session store opens the session by id there.
 * @param {{ project: { createSessionStore: (options: { sessionId: string }) => Promise<object> } }} dependencies
 */
function createCheckPolicy({ project }) {
  /** The session's plan context and the session with its metadata (its source and connected copies). */
  async function sessionOf(sessionId) {
    const store = await project.createSessionStore({ sessionId });
    const descriptor = await store.readSessionSourceDescriptor(sessionId);
    const session = { ...descriptor, ...await store.readSession(sessionId), id: sessionId, sessionId };
    return { context: { runtime: { store }, session: { sessionId } }, session };
  }

  /**
   * Whether the host's check refuses the whole Verification now: `{ refusal: { reason, fix } }` while the session's
   * plan is in Implementation (it runs once, at the plan's end), else null.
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

  return Object.freeze({
    wholeCheckRefusal: checkWholeRefusal,
    namedCheckRecord: passedNamedCheck,
    recordNamedCheck: recordNamedRun
  });
}

export { NO_CHECK_RUNNER, TERMINALS_CHECK_POLICY_TOKEN, TERMINALS_CHECK_RUNNER_TOKEN, assertCheckRunner, createCheckPolicy };
