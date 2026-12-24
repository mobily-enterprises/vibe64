// A pass is done when every line of its ledger (passLedger.js) is ticked or left out and its fixes are done (the
// owner's design, 24 Dec 2026): its plan's `complete` is refused while a line is unread, and the completed plan's
// archive ends the ledger, so Vibe64 has Genesis record that pass (`passes done <pass> --commit`) once, and no later
// plan of the session counts or records it again. The plan holds no file lists, so the ledger beside it is what makes
// a plan a pass's: the session's pass started last, while no completed plan has ended it, is open, and its plan is the
// first plan made current after it started (the pass's AI starts the ledger before anything else), followed by its
// title. Until a plan is made current, whatever plan is current is the pass's. A pass plan archived before it
// completes leaves its ledger open for the plan of the same title that goes on with the pass, and any other plan, made
// while the pass is set aside, completes and records nothing (24 Dec 2026: an abandoned pass refused every later plan).
import { readFile } from "node:fs/promises";
import path from "node:path";
import { writeFileAtomic } from "@local/vibe64-core/server/atomicFile";
import { planError } from "./assistantWorkPlanFiles.js";
import { currentPass, passLedgerFolder, readPassLedger, removePassLedger } from "./passLedger.js";

const ENDED = "ended.json";
const PLAN = "plan.json";
const UNREAD_NAMED = 20;

/** A record kept in a pass's ledger folder, or null while there is none. */
async function readRecord(planFolder, pass, name) {
  try {
    return JSON.parse(await readFile(path.join(passLedgerFolder(planFolder, pass), name), "utf8"));
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
}

const writeRecord = (planFolder, pass, name, record) =>
  writeFileAtomic(path.join(passLedgerFolder(planFolder, pass), name), JSON.stringify({ schemaVersion: 1, ...record }) + "\n", { fileMode: 0o600 });

/** The plan that ended a pass's ledger (its archive's identity), or null while none has. */
async function endedBy(planFolder, pass) {
  const record = await readRecord(planFolder, pass, ENDED);
  return typeof record?.plan === "string" && record.plan ? record.plan : null;
}

/** The title of the plan an open ledger is its pass's, or "" while no plan was made current since it started. */
async function boundTitle(planFolder, pass) {
  const record = await readRecord(planFolder, pass, PLAN);
  return typeof record?.title === "string" ? record.title : "";
}

/**
 * The session's open pass: the pass started last, while no completed plan has ended it, whose plan the plan titled
 * `title` is (any plan while none was made current since it started); null for a session with no open pass, or a plan
 * that is not its pass's, which completes as plans always did.
 * @param {string} planFolder the session's (or conversation's) plan folder
 * @param {string | null} [title] the plan's title; null for the open pass whatever the plan
 * @returns {Promise<{ pass: string, ledger: import("./types.js").PassLedger } | null>}
 */
async function openPassLedger(planFolder, title = null) {
  const pass = await currentPass(planFolder);
  if (!pass || await endedBy(planFolder, pass)) return null;
  if (title !== null && ![title, ""].includes(await boundTitle(planFolder, pass))) return null;
  const ledger = await readPassLedger(planFolder, pass);
  return ledger ? { pass, ledger } : null;
}

/**
 * Keeps the open pass bound to its plan as a plan changes: the first plan made current since it started (a new or
 * reopened plan) becomes its plan, and a write that changes that plan's title takes the title with it.
 * @param {string} planFolder
 * @param {{ operation: string, from: string, to: string }} change the plan operation, and the plan's title before
 *   (none for a new plan) and after it
 */
async function followPassPlan(planFolder, { operation, from, to }) {
  const pass = await currentPass(planFolder);
  if (!pass || await endedBy(planFolder, pass)) return;
  const bound = await boundTitle(planFolder, pass);
  const follows = bound ? operation === "write" && bound === from && to !== from : ["new", "reopen"].includes(operation);
  if (follows) await writeRecord(planFolder, pass, PLAN, { title: to });
}

/**
 * Takes away a pass's ledger its plan ended, so the pass run again in the session (the person's next run, alone or in
 * a Master pass run again) starts a new one; an open ledger stays, with its ticks.
 * @param {string} planFolder
 * @param {string} pass
 */
async function clearEndedPassLedger(planFolder, pass) {
  if (await endedBy(planFolder, pass)) await removePassLedger(planFolder, pass);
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
 * pass, or a plan that is not its pass's.
 * @param {string} planFolder
 * @param {string} title the completing plan's title
 */
async function refuseUnreadPassLedger(planFolder, title) {
  const open = await openPassLedger(planFolder, title);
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
 * archive's identity is kept with it, so archiving the same plan again answers the same pass, and any other plan none,
 * as a plan that is not the pass's.
 * @param {string} planFolder
 * @param {string} planId the completed plan's archive identity
 * @param {string} title the completed plan's title
 * @returns {Promise<string | null>} the pass the plan ran, or null for a plan that ran none
 */
async function endPassLedger(planFolder, planId, title) {
  const pass = await currentPass(planFolder);
  if (!pass) return null;
  const ended = await endedBy(planFolder, pass);
  if (ended) return ended === planId ? pass : null;
  if (![title, ""].includes(await boundTitle(planFolder, pass))) return null;
  await writeRecord(planFolder, pass, ENDED, { plan: planId, at: new Date().toISOString() });
  return pass;
}

export { clearEndedPassLedger, endPassLedger, followPassPlan, openPassCounts, refuseUnreadPassLedger };
