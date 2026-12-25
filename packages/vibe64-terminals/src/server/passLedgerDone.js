// A pass is done when every line of its ledger (passLedger.js) is ticked or settled left out and its fixes are done (the
// owner's design, 24 Dec 2026): its plan's `complete` is refused while a line is unread, or left out by the AI alone and
// waiting for the person's Leave out or Add on the pass's page (passLedgerPerson.js; a declared rule's leave-out needs
// no one, so a pass never stalls overnight on them: the owner's decision 34, 24 Dec 2026), and the completed plan's
// archive ends the ledger, so Vibe64 has Genesis record that pass (`passes done <pass> --commit`) once, and no later
// plan of the session counts or records it again. The plan holds no file lists, so the ledger beside it is what makes
// a plan a pass's: the session's pass started last, while no completed plan has ended it, is open, and its plan is the
// first plan made current after it started (the pass's AI starts the ledger before anything else), followed by its
// title. Until a plan is made current, whatever plan is current is the pass's. A pass plan archived before it
// completes leaves its ledger open for the plan of the same title that goes on with the pass, and any other plan, made
// while the pass is set aside, completes and records nothing (24 Dec 2026: an abandoned pass refused every later plan).
import { lstat, readFile } from "node:fs/promises";
import path from "node:path";
import { writeFileAtomic } from "@local/vibe64-core/server/atomicFile";
import { planError } from "./assistantWorkPlanFiles.js";
import { currentPass, leavePassLedgerFilesOut, passLedgerFolder, readPassLedger, removePassLedger } from "./passLedger.js";

const ENDED = "ended.json";
const PLAN = "plan.json";
const UNREAD_NAMED = 20;
const files = (count) => `${count} file${count === 1 ? "" : "s"}`;
const LSTAT_BATCH = 32;
// The reason a line is left out once its file is gone from the source, the word a pass's start gives a deleted file.
const DELETED = "deleted";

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
 * @returns {Promise<{ id: string, read: number, unread: number, leftOut: number, waiting: number } | null>}
 */
async function openPassCounts(planFolder) {
  const open = await openPassLedger(planFolder);
  if (!open) return null;
  const { read, unread, leftOut, waiting } = open.ledger;
  return { id: open.pass, read, unread, leftOut, waiting };
}

/** Up to 20 of a ledger's paths, and how many more there are. @param {string[]} all */
function named(all) {
  const paths = all.slice(0, UNREAD_NAMED);
  return { paths, text: `${paths.join(", ")}${all.length > paths.length ? `, and ${all.length - paths.length} more` : ""}` };
}

/**
 * Leaves out, as deleted, each of a pass's unread lines (of `files`, or every unread one) whose file is no longer in the
 * session's source: the session's own change took it out after the ledger listed it, so no agent can read it, and it
 * never counts as unread (PR-98VF80KQ, 25 Dec 2026: a Review pass's plan could not complete while files its Deslop had
 * deleted stayed unread). One lstat a line, asked only about unread lines; one append for those gone. Answers their
 * paths. Nothing without a source root.
 * @param {string} planFolder
 * @param {string} pass
 * @param {import("./types.js").PassLedger} ledger the ledger as last read
 * @param {string | null | undefined} sourceRoot the session's source
 * @param {string[]} [files] the lines to look at; every unread one by default
 * @returns {Promise<string[]>}
 */
async function leaveOutDeletedFiles(planFolder, pass, ledger, sourceRoot, files = ledger.unreadPaths) {
  if (!sourceRoot) return [];
  const unread = files.filter((file) => {
    const entry = ledger.files.get(file);
    return entry?.state === "unread" && !entry.tick;
  });
  const gone = [];
  for (let index = 0; index < unread.length; index += LSTAT_BATCH) {
    const batch = unread.slice(index, index + LSTAT_BATCH);
    const there = (file) => lstat(path.join(sourceRoot, file))
      .then(() => true, (error) => ["ENOENT", "ENOTDIR"].includes(error?.code) ? false : Promise.reject(error));
    const found = await Promise.all(batch.map(there));
    gone.push(...batch.filter((_, at) => !found[at]));
  }
  return gone.length ? leavePassLedgerFilesOut(planFolder, pass, gone, DELETED) : [];
}

/**
 * Refuses to complete the plan of a pass whose ledger has an unread line, naming up to 20 of them and the count, and
 * saying how to go on: tick each once read, or leave one out and have the person decide; then, with none unread, one
 * whose AI left files out that wait for the person, naming them and saying the person decides each in the chat's
 * Passes. A line whose file the session's change deleted is left out first (leaveOutDeletedFiles), by the declared
 * `deleted` rule, so it is never unread and waits for no one. Nothing for a session with no open pass, or a plan that
 * is not its pass's.
 * @param {string} planFolder
 * @param {string} title the completing plan's title
 * @param {string} [sourceRoot] the session's source, looked at only while a line is unread
 */
async function refuseUnreadPassLedger(planFolder, title, sourceRoot) {
  let open = await openPassLedger(planFolder, title);
  if (open?.ledger.unread && (await leaveOutDeletedFiles(planFolder, open.pass, open.ledger, sourceRoot)).length) {
    open = await openPassLedger(planFolder, title);
  }
  if (!open?.ledger.unread && !open?.ledger.waiting) return;
  const { pass, ledger: { unread, unreadPaths, waiting, waitingPaths } } = open;
  if (unread) {
    const { paths, text } = named(unreadPaths);
    throw planError(
      `The ${pass} pass has ${unread} unread file${unread === 1 ? "" : "s"} on its ledger, so its plan can't complete yet: ` +
        `${text}. Have each read in full, then tick it with vibe64-helper pass tick <file>...; or leave a file out with ` +
        "vibe64-helper pass leave-out --reason <why> <file>..., which waits for the person: only their Leave out in the " +
        "chat's Passes settles it.",
      "vibe64_work_plan_pass_unread",
      { pass, unread, paths }
    );
  }
  const { paths, text } = named(waitingPaths);
  throw planError(
    `The ${pass} pass has ${files(waiting)} the AI left out that wait for the person, so its plan can't complete yet: ` +
      `${text}. Only the person leaves a file out of a pass: tell them, and they Leave out or Add each in the chat's ` +
      "Passes; or put one back with vibe64-helper pass add <file>... and have it read.",
    "vibe64_work_plan_pass_waiting",
    { pass, waiting, paths }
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

export {
  clearEndedPassLedger,
  endPassLedger,
  followPassPlan,
  leaveOutDeletedFiles,
  openPassCounts,
  openPassLedger,
  refuseUnreadPassLedger
};
