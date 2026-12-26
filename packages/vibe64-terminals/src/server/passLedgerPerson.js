// The person's own decisions on the session's open pass run, in the chat's Passes: Leave out and Add, for the files
// the pass's AI asked to leave out, which wait for them, and for files still unread, and Abandon, which ends the run
// with nothing recorded (the AI's `vibe64-helper pass abandon` refuses: only the person stops a pass). Genesis keeps the
// run (its ledger, step and findings) in the editor's private state, which the AI's shell can't reach, and Vibe64 reads
// and writes it only through its adapter (genesisPassRun.js): `status` for what Passes shows, `leave-out` and `add` for
// the person's decisions, which go `--by person`, and `abandon` for their Abandon. Only the person's own request reaches
// them: their action is a person's act (terminalActions.js), which no assistant tool, automation, session command or
// other session runs, so of Vibe64's writers only this one says `by: "person"` or abandons a run; the AI's
// `vibe64-helper pass leave-out` only ever writes a leave-out that waits (security pass, 24 Dec 2026, the owner's
// decision 34). A published pass page runs sandboxed with its own files only and an AI may change it, so it shows how
// many files wait and sends the person here, never a button of its own (passRunPage.js).
import { planError } from "./assistantWorkPlanFiles.js";
import { ledgerPaths } from "./passLedgerCommands.js";

const DECISIONS = Object.freeze(["leave-out", "add"]);
// Who Genesis records the person's decisions as. Nothing but this module sends it (passLedgerPersonDecisions.unit.test.js).
const BY_THE_PERSON = "person";
// The reasons Genesis keeps with the person's Leave out and Abandon.
const PERSON_LEAVE_OUT_REASON = "left out by the person, on the Passes page";
const PERSON_ABANDON_REASON = "abandoned by the person, on the Passes page";
// The waiting files Passes lists, and the files one decision names, at most.
const FILES_SHOWN = 200;

const count = (value) => (Number.isSafeInteger(value) && value >= 0 ? value : 0);

/**
 * The session's open pass run as Passes shows it, from Genesis's status: its pass id and title, its step (N of 6), its
 * ledger's counts, its findings' counts, and up to 200 of the files waiting for the person, each with the reason given
 * for leaving it out; null with no open run, or a session without a source (Genesis runs the pass in the source).
 * @param {{ status: Function }} passRun the session's pass runs (genesisPassRun.js)
 * @param {{ runtime: object, session: object, sourceRoot: string }} context the session's pass context
 * @returns {Promise<null | {
 *   pass: string, title: string, step: { n: number, of: number, name: string },
 *   counts: { total: number, ticked: number, leftOut: number, waiting: number, unread: number },
 *   findings: { total: number, open: number, proven: number, dismissed: number },
 *   waiting: Array<{ path: string, reason: string }>
 * }>}
 */
async function openPassFiles(passRun, context) {
  if (!context.sourceRoot) return null;
  const status = await passRun.status(context, {});
  if (!status?.run) return null;
  const { run, step, ledger = {} } = status;
  const waiting = Array.isArray(ledger.waiting) ? ledger.waiting : [];
  const findings = Array.isArray(status.findings) ? status.findings : [];
  const inState = (state) => findings.filter((finding) => finding?.state === state).length;
  return {
    pass: run.pass,
    title: run.title || run.pass,
    step: { n: count(step?.n), of: count(step?.of), name: String(step?.name || "") },
    counts: {
      total: count(ledger.total),
      ticked: count(ledger.ticked),
      leftOut: Array.isArray(ledger.leftOut) ? ledger.leftOut.length : 0,
      waiting: waiting.length,
      unread: count(ledger.unreadCount)
    },
    findings: { total: findings.length, open: inState("open"), proven: inState("proven"), dismissed: inState("dismissed") },
    waiting: waiting.slice(0, FILES_SHOWN).map((file) => ({ path: String(file.path), reason: String(file.reason || "") }))
  };
}

/**
 * The person's Leave out or Add of files of the session's open pass run, recorded by Genesis as theirs (`by: "person"`):
 * Leave out settles a file waiting for them, or leaves out one still unread; Add puts a waiting file (or a file of the
 * source not listed yet) on the ledger unread, for the AI to read. A pass other than the open one (Passes was read
 * before it ended) is refused, as are paths outside the source; Genesis's own refusals (a path it can't list) come back
 * as they are.
 * @param {{ status: Function, leaveOut: Function, add: Function }} passRun the session's pass runs (genesisPassRun.js)
 * @param {{ runtime: object, session: object, sourceRoot: string }} context the session's pass context
 * @param {{ pass: string, decision: "leave-out"|"add", files: string[] }} input
 * @returns {Promise<{ decision: string, changed: string[], ledger: Awaited<ReturnType<typeof openPassFiles>> }>}
 *   changed: the files the decision changed on the ledger
 */
async function decidePassFiles(passRun, context, { pass, decision, files }) {
  if (!DECISIONS.includes(decision)) {
    throw planError("A pass file decision is Leave out or Add.", "vibe64_pass_files_decision_invalid");
  }
  const named = ledgerPaths(files);
  if (!named.length || named.length > FILES_SHOWN) {
    throw planError(`Name between 1 and ${FILES_SHOWN} files of the pass.`, "vibe64_pass_files_count_invalid");
  }
  if (!context.sourceRoot) {
    throw planError("A pass runs in the session's source, and this session has none.", "vibe64_pass_files_no_source");
  }
  const status = await passRun.status(context, {});
  if (status?.run?.pass !== pass) {
    throw planError(
      "That pass is not running in this session any more. Open Passes again to see where it is.",
      "vibe64_pass_files_pass_changed",
      { pass }
    );
  }
  const changed = decision === "leave-out"
    ? (await passRun.leaveOut(context, { files: named, reason: PERSON_LEAVE_OUT_REASON, by: BY_THE_PERSON }))?.leftOut
    : (await passRun.add(context, { files: named, by: BY_THE_PERSON }))?.added;
  return { decision, changed: Array.isArray(changed) ? changed : [], ledger: await openPassFiles(passRun, context) };
}

/**
 * The person's Abandon of the session's open pass run: Genesis moves the run to its done runs with the reason and records
 * no pass (a Master pass's queue stops at it until its next pass starts). Genesis's abandon takes no `--by`, so the
 * reason says it was the person's. A pass other than the open one (Passes was read before it ended) is refused.
 * @param {{ status: Function, abandon: Function }} passRun the session's pass runs (genesisPassRun.js)
 * @param {{ runtime: object, session: object, sourceRoot: string }} context the session's pass context
 * @param {{ pass: string }} input
 * @returns {Promise<{ abandoned: string, ledger: Awaited<ReturnType<typeof openPassFiles>> }>} abandoned: the pass whose
 *   run ended
 */
async function abandonPassRun(passRun, context, { pass }) {
  if (!context.sourceRoot) {
    throw planError("A pass runs in the session's source, and this session has none.", "vibe64_pass_files_no_source");
  }
  const status = await passRun.status(context, {});
  if (!status?.run || status.run.pass !== pass) {
    throw planError(
      "That pass is not running in this session any more. Open Passes again to see where it is.",
      "vibe64_pass_files_pass_changed",
      { pass }
    );
  }
  await passRun.abandon(context, { pass, reason: PERSON_ABANDON_REASON });
  return { abandoned: pass, ledger: await openPassFiles(passRun, context) };
}

export { abandonPassRun, decidePassFiles, openPassFiles };
