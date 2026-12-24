// A pass is done when every line of its ledger (passLedger.js) is ticked or left out and its fixes are done (the
// owner's design, 24 Dec 2026): its plan's `complete` is refused while a line is unread, and the completed plan's
// archive ends the ledger, so Vibe64 has Genesis record that pass (`passes done <pass> --commit`) once, and no later
// plan of the session counts or records it again. The plan holds no file lists, so the ledger beside it is what makes
// a plan a pass's: the session's pass started last, while no completed plan has ended it. A pass plan archived before
// it completes leaves its ledger open for the plan that goes on with the pass.
import { readFile } from "node:fs/promises";
import path from "node:path";
import { writeFileAtomic } from "@local/vibe64-core/server/atomicFile";
import { planError } from "./assistantWorkPlanFiles.js";
import { currentPass, passLedgerFolder, readPassLedger } from "./passLedger.js";

const ENDED = "ended.json";
const UNREAD_NAMED = 20;

/** The plan that ended a pass's ledger (its archive's identity), or null while none has. */
async function endedBy(planFolder, pass) {
  try {
    const record = JSON.parse(await readFile(path.join(passLedgerFolder(planFolder, pass), ENDED), "utf8"));
    return typeof record?.plan === "string" && record.plan ? record.plan : null;
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
}

/**
 * The session's open pass: the pass started last, with its ledger, while no completed plan has ended it; null for a
 * session with no pass, whose plans complete as they always did.
 * @param {string} planFolder the session's (or conversation's) plan folder
 * @returns {Promise<{ pass: string, ledger: import("./types.js").PassLedger } | null>}
 */
async function openPassLedger(planFolder) {
  const pass = await currentPass(planFolder);
  if (!pass || await endedBy(planFolder, pass)) return null;
  const ledger = await readPassLedger(planFolder, pass);
  return ledger ? { pass, ledger } : null;
}

/**
 * The open pass's counts as its ledger has them, for a plan read's first page: no read coverage is asked, so a plan read
 * costs one stat a ledger file however many helpers read (24 Dec 2026: the deep run's counts it replaced were worked out
 * against the working tree and took 80 s and more). Null for a session with no open pass.
 * @param {string} planFolder
 * @returns {Promise<{ id: string, read: number, unread: number, leftOut: number } | null>}
 */
async function openPassCounts(planFolder) {
  const open = await openPassLedger(planFolder);
  return open ? { id: open.pass, read: open.ledger.read, unread: open.ledger.unread, leftOut: open.ledger.leftOut } : null;
}

/**
 * Refuses to complete the plan of a pass whose ledger has an unread line, naming up to 20 of them and the count, and
 * saying how to go on: tick each once read, or leave one out at the person's word. Nothing for a session with no open
 * pass.
 * @param {string} planFolder
 */
async function refuseUnreadPassLedger(planFolder) {
  const open = await openPassLedger(planFolder);
  if (!open?.ledger.unread) return;
  const { pass, ledger: { unread, unreadPaths } } = open;
  const paths = unreadPaths.slice(0, UNREAD_NAMED);
  const more = unread > paths.length ? `, and ${unread - paths.length} more` : "";
  throw planError(
    `The ${pass} pass has ${unread} unread file${unread === 1 ? "" : "s"} on its ledger, so its plan can't complete yet: ` +
      `${paths.join(", ")}${more}. Have each read in full, then tick it with vibe64-helper pass tick <file>...; or, only ` +
      "when the person says so, leave a file out with vibe64-helper pass leave-out --person --reason <why> <file>....",
    "vibe64_work_plan_pass_unread",
    { pass, unread, paths }
  );
}

/**
 * Ends the open pass's ledger as its completed plan is archived, and answers that pass for Genesis to record: the
 * archive's identity is kept with it, so archiving the same plan again answers the same pass, and any other plan none.
 * @param {string} planFolder
 * @param {string} planId the completed plan's archive identity
 * @returns {Promise<string | null>} the pass the plan ran, or null for a plan that ran none
 */
async function endPassLedger(planFolder, planId) {
  const pass = await currentPass(planFolder);
  if (!pass) return null;
  const ended = await endedBy(planFolder, pass);
  if (ended) return ended === planId ? pass : null;
  const record = { schemaVersion: 1, plan: planId, at: new Date().toISOString() };
  await writeFileAtomic(path.join(passLedgerFolder(planFolder, pass), ENDED), JSON.stringify(record) + "\n", { fileMode: 0o600 });
  return pass;
}

export { endPassLedger, openPassCounts, refuseUnreadPassLedger };
