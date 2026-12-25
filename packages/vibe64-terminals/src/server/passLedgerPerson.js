// The person's own decisions on a running pass's ledger (passLedger.js), in the chat's Passes: Leave out and Add, for
// the files the pass's AI left out on its own, which wait for them (passLedger.js leftOutSettledBy), and for files still
// unread. Only the person's own request reaches them: their action is a person's act (terminalActions.js), which no
// assistant tool, automation, session command or other session runs, so of Vibe64's writers only this one writes the
// person's mark; the AI's `vibe64-helper pass leave-out` only ever writes the AI's (security pass, 24 Dec 2026, the
// owner's decision 34). The ledger is in the editor's private state, which the AI's shell can't reach, so no mark gets
// there by hand (passLedger.js). A published pass page runs sandboxed with its own files only
// and an AI may change it, so it shows these files and sends the person here, never a button of its own (passRunPage.js).
import { passLedgerDirectory } from "./assistantWorkPlan.js";
import { planError } from "./assistantWorkPlanFiles.js";
import { BY_THE_PERSON, leavePassLedgerFilesOut, personLeftOutInfo } from "./passLedger.js";
import { addToPass, countsOf, ledgerPaths } from "./passLedgerCommands.js";
import { openPassLedger } from "./passLedgerDone.js";

const DECISIONS = Object.freeze(["leave-out", "add"]);
// The waiting files Passes lists, and the files one decision names, at most.
const FILES_SHOWN = 200;

/**
 * The session's open pass as Passes shows it: its id, its counts, and up to 200 of the files its AI left out that wait
 * for the person, each with the AI's reason; null with no open pass.
 * @param {string} planFolder the session's ledgers' folder (passLedgerDirectory)
 * @returns {Promise<null | { pass: string, counts: ReturnType<typeof countsOf>, waiting: Array<{ path: string, info: string }> }>}
 */
async function openPassFiles(planFolder) {
  const open = await openPassLedger(planFolder);
  if (!open) return null;
  const { ledger } = open;
  return {
    pass: open.pass,
    counts: countsOf(ledger),
    waiting: ledger.waitingPaths.slice(0, FILES_SHOWN).map((file) => ({ path: file, info: ledger.files.get(file).info }))
  };
}

/**
 * The person's Leave out or Add of files of the session's open pass, recorded as theirs: Leave out settles a file the
 * AI left out, or leaves out one still unread, "left out (the person, on the pass's page)"; Add puts a left-out file (or
 * a file of the source not listed yet) on the ledger unread, "added by the person, on the pass's page", for the AI to
 * read. A pass other than the open one (the page was read before it ended) is refused, as are paths outside the source.
 * @param {object} context the session's plan context (planDirectory: its store and session)
 * @param {{ pass: string, decision: "leave-out"|"add", files: string[], sourceRoot: string }} input
 * @returns {Promise<{ decision: string, changed: string[], missing: string[], ledger: Awaited<ReturnType<typeof openPassFiles>> }>}
 *   changed: the files the decision wrote a line for; missing: files Add found nothing to read in
 */
async function decidePassFiles(context, { pass, decision, files, sourceRoot }) {
  if (!DECISIONS.includes(decision)) {
    throw planError("A pass file decision is Leave out or Add.", "vibe64_pass_files_decision_invalid");
  }
  const named = ledgerPaths(files);
  if (!named.length || named.length > FILES_SHOWN) {
    throw planError(`Name between 1 and ${FILES_SHOWN} files of the pass.`, "vibe64_pass_files_count_invalid");
  }
  if (decision === "add" && !sourceRoot) {
    throw planError("Add reads the session's source, and this session has none.", "vibe64_pass_files_no_source");
  }
  const planFolder = passLedgerDirectory(context);
  const open = await openPassLedger(planFolder);
  if (open?.pass !== pass) {
    throw planError(
      "That pass is not running in this session any more. Open Passes again to see where it is.",
      "vibe64_pass_files_pass_changed",
      { pass }
    );
  }
  let result;
  if (decision === "leave-out") {
    result = { changed: await leavePassLedgerFilesOut(planFolder, pass, named, personLeftOutInfo(""), { settling: true }), missing: [] };
  } else {
    const { added, missing } = await addToPass(context, { pass, files: named, by: BY_THE_PERSON, sourceRoot });
    result = { changed: added, missing };
  }
  return { decision, ...result, ledger: await openPassFiles(planFolder) };
}

export { decidePassFiles, openPassFiles };
