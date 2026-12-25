// A pass's ledger: the files a pass reads, kept in `passes/<pass>/` of the session's (or conversation's) ledgers' folder
// (assistantWorkPlan.js passLedgerDirectory: with the session's trusted records in the editor's private state, which
// its AI, commands and Preview have hidden), outside the plan, so a tick is one appended line and never a rewrite of
// the plan (the owner's design, 24 Dec 2026: a project's 103 KB plan was rewritten whole on every tick, so plan
// commands took 80 s and more). Three files:
// - `pass.json`: the run, `{ schemaVersion, pass, request, run: "first"|"since", base, since, start }`, written last
//   when the ledger is made, so a folder with it holds a whole ledger.
// - `ledger.tsv`: one line per file, `path\tstate\tinfo`, state `unread` or `left-out`, info a reason, a note
//   (`added by the AI`) or the ranges `a-b,c-d` a run since a commit reads (passLedgerReads.js ledgerLineRanges
//   tells them apart); files added later are appended. A path's latest line is its state.
// A left-out line is settled, and counts as left out, only when a declared rule left it out (its info is one of
//   LEFT_OUT_RULES' keys, as a pass's start writes them: generated files, binaries, Genesis's own files and the rest)
//   or the person did, on the pass's page (its info ends with BY_THE_PERSON's mark, which no AI command can write: the
//   AI's own lines always end with who it was, passLedgerCommands.js). Any other left-out line, the AI's own leave-out
//   (`--person` or not, or one stored before 24 Dec 2026 that said "(the person)"), waits for the person: it keeps the
//   pass from completing until they Leave it out or Add it (security pass, 24 Dec 2026, the owner's decision 34).
//   Only the editor writes the ledger: a mark or a tick the AI appends by hand beside its plan, where the ledgers were
//   until 25 Dec 2026, is never read (20261225-pass-ledgers-private moved them).
// - `ticks.tsv`: one line per tick, `path\tat\tagent\ttranscript`, appended only. A path's first tick wins.
// A pass run again in the session (the person's next run, alone or in a Master pass run again) gets a new ledger once its plan ended
// the last one (passLedgerDone.js): removePassLedger takes the ended one away first.
// Every append is one O_APPEND write of whole lines, so writers in many processes at once (20 helpers ticking) never
// interleave or lose a line. A line cut short by a crash is no line until a newline ends it: a reader folds only whole
// lines, and the next writer starts on a new line, so the cut line never swallows its own; a cut line that is then
// ended has the wrong fields or state and is ignored, unless it was cut inside its last field (a tick's transcript, a
// listing's info), whose earlier fields are whole.
// Fields are escaped (`\\`, `\t`, `\n`, `\r`), so any path Git lists (read it with `-z`) survives a line of its own.
// Readers keep each ledger's folded state in this process and refresh it from the files' sizes: one stat each when
// nothing changed, and only the bytes appended since otherwise, never a re-read per command.
import { constants } from "node:fs";
import { lstat, mkdir, open, readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { writeFileAtomic } from "@local/vibe64-core/server/atomicFile";
import { createKeyedQueue } from "@local/vibe64-core/server/keyedOperations";
import { removeTree } from "@local/vibe64-execution/server/removeTree";
import { planError } from "./assistantWorkPlanFiles.js";

const PASSES = "passes";
const RECORD = "pass.json";
const LEDGER = "ledger.tsv";
const TICKS = "ticks.tsv";
const STATES = Object.freeze(["unread", "left-out"]);
/**
 * The rules a pass's ledger leaves files out by, declared when the pass starts (passLedgerStart.js judges a file in
 * this order), each with the words the person reads; a left-out line whose info is one of these keys is settled
 * without the person, so a pass never stalls overnight on them (the owner's condition, 24 Dec 2026).
 */
const LEFT_OUT_RULES = Object.freeze({
  deleted: ["file deleted in the session", "files deleted in the session"],
  link: ["link", "links"],
  "not-a-file": ["entry that is not a file (a submodule)", "entries that are not files (submodules)"],
  lockfile: ["lockfile", "lockfiles"],
  genesis: ["Genesis file", "Genesis's own files"],
  pass: ["file the pass leaves out", "files the pass leaves out"],
  generated: ["generated or vendored file", "generated or vendored files"],
  empty: ["empty file", "empty files"],
  binary: ["binary file", "binary files"]
});
// Who a decision on the pass's page is recorded as: the person's own, through a person-only action (passLedgerPerson.js).
const BY_THE_PERSON = "the person, on the pass's page";
const PERSON_MARK = ` (${BY_THE_PERSON})`;
const RUNS = Object.freeze(["first", "since"]);
const PASS_ID = /^[a-z0-9][a-z0-9_-]{0,63}$/u;
const APPEND_FLAGS = constants.O_RDWR | constants.O_APPEND | constants.O_NOFOLLOW;
const READ_FLAGS = constants.O_RDONLY | constants.O_NOFOLLOW;
const ESCAPES = Object.freeze({ "\\": "\\\\", "\t": "\\t", "\n": "\\n", "\r": "\\r" });
const UNESCAPES = Object.freeze({ t: "\t", n: "\n", r: "\r" });

// readable-check: allow no-process-state - per-process: each ledger's folded state, refreshed from its files' sizes
const folded = new Map();
// One refresh or append at a time per ledger in this process, so bytes read since a refresh are folded once.
const ledgerQueue = createKeyedQueue();

const escapeField = (value) => String(value ?? "").replace(/[\\\t\n\r]/gu, (character) => ESCAPES[character]);
const unescapeField = (value) => value.replace(/\\(.)/gu, (_, character) => UNESCAPES[character] ?? character);
const lineOf = (fields) => fields.map(escapeField).join("\t") + "\n";

function passId(pass) {
  if (!PASS_ID.test(String(pass))) throw planError("A pass's ledger needs the pass's id, such as review.", "vibe64_pass_ledger_pass_invalid");
  return pass;
}

/**
 * A pass's ledger folder: `<ledgers' folder>/passes/<pass>`.
 * @param {string} planFolder the session's (or conversation's) ledgers' folder (assistantWorkPlan.js passLedgerDirectory)
 * @param {string} pass the pass's id
 */
function passLedgerFolder(planFolder, pass) {
  return path.join(planFolder, PASSES, passId(pass));
}

function listing(entry) {
  const file = String(entry?.path || "");
  const state = entry?.state || "unread";
  if (!file || !STATES.includes(state)) throw planError("A ledger line needs a path and the state unread or left-out.", "vibe64_pass_ledger_line_invalid");
  return { path: file, state, info: String(entry.info || "") };
}

async function refuseLinkedFolder(folder) {
  if (!(await lstat(folder)).isDirectory()) throw planError("A pass's ledger folder must not be a link.", "vibe64_pass_ledger_folder_link");
}

/**
 * Makes a pass's ledger: its files' lines, no ticks, then its record. A pass whose ledger exists is refused, so a
 * running pass never loses its ticks; a next run's ledger replaces it only once its folder is removed.
 * @param {string} planFolder
 * @param {{ pass: string, request: string, run: "first"|"since", base: string, since?: string|null, start: string }} run
 * @param {Array<{ path: string, state?: "unread"|"left-out", info?: string }>} lines
 */
async function createPassLedger(planFolder, run, lines) {
  const folder = passLedgerFolder(planFolder, run?.pass);
  if (!RUNS.includes(run.run) || !run.base || !run.start) {
    throw planError("A pass's ledger needs its run (first or since), its base commit and its start time.", "vibe64_pass_ledger_run_invalid");
  }
  const listed = lines.map(listing);
  await mkdir(folder, { recursive: true, mode: 0o700 });
  await refuseLinkedFolder(folder);
  if (await lstat(path.join(folder, RECORD)).then(() => true, (error) => error.code === "ENOENT" ? false : Promise.reject(error))) {
    throw planError(`The ${run.pass} pass already has a ledger in ${folder}.`, "vibe64_pass_ledger_exists", { path: folder });
  }
  await writeFileAtomic(path.join(folder, LEDGER), listed.map((line) => lineOf([line.path, line.state, line.info])).join(""), { fileMode: 0o600 });
  await writeFileAtomic(path.join(folder, TICKS), "", { fileMode: 0o600 });
  const record = {
    schemaVersion: 1, pass: run.pass, request: String(run.request || ""), run: run.run, base: run.base, since: run.since || null, start: run.start
  };
  await writeFileAtomic(path.join(folder, RECORD), JSON.stringify(record) + "\n", { fileMode: 0o600 });
}

// A ledger's state as folded so far, empty, with where each file's whole lines end.
function emptyState(record, ledgerIdentity, ticksIdentity) {
  return {
    record,
    files: new Map(),
    // Ticks of paths no line lists yet: a tick written after a listing this reader has not yet read counts once it does.
    pending: new Map(),
    counts: { read: 0, unread: 0, leftOut: 0, waiting: 0 },
    // What readers get, made once per change: unchanged files answer the same object.
    view: null,
    ledger: { identity: ledgerIdentity, size: 0, offset: 0 },
    ticks: { identity: ticksIdentity, size: 0, offset: 0 }
  };
}

/**
 * What settled a left-out line: "rule" (a declared rule, LEFT_OUT_RULES), "person" (the person, on the pass's page), or
 * null for one that waits for the person (the AI's own leave-out).
 * @param {string} info the line's info
 * @returns {"rule" | "person" | null}
 */
function leftOutSettledBy(info) {
  if (Object.hasOwn(LEFT_OUT_RULES, info)) return "rule";
  return String(info).endsWith(PERSON_MARK) ? "person" : null;
}

/** The info of a line the person leaves out on the pass's page: their reason, and that it was theirs. @param {string} reason */
const personLeftOutInfo = (reason) => `${String(reason || "").trim() || "left out"}${PERSON_MARK}`;

const countOf = (file) => file.state === "left-out" ? (leftOutSettledBy(file.info) ? "leftOut" : "waiting") : file.tick ? "read" : "unread";

function changeFile(state, file, change) {
  state.counts[countOf(file)] -= 1;
  change();
  state.counts[countOf(file)] += 1;
}

function foldListing(state, fields) {
  if (fields.length !== 3 || !fields[0] || !STATES.includes(fields[1])) return;
  const [file, listedState, info] = fields;
  const known = state.files.get(file);
  if (known) return changeFile(state, known, () => Object.assign(known, { state: listedState, info }));
  const entry = { state: listedState, info, tick: state.pending.get(file) || null };
  state.pending.delete(file);
  state.files.set(file, entry);
  state.counts[countOf(entry)] += 1;
}

function foldTick(state, fields) {
  if (fields.length !== 4 || !fields[0] || !fields[1]) return;
  const [file, at, agent, transcript] = fields;
  const known = state.files.get(file);
  if (!known) {
    if (!state.pending.has(file)) state.pending.set(file, { at, agent, transcript });
    return;
  }
  if (!known.tick) {
    changeFile(state, known, () => {
      known.tick = { at, agent, transcript };
    });
  }
}

// Folds a file's whole lines appended since its last fold; a line with no newline yet waits for one.
async function foldAppended(file, part, fold) {
  const handle = await open(file, READ_FLAGS);
  try {
    const info = await handle.stat();
    if (!info.isFile()) throw planError("A pass's ledger file must be a regular file.", "vibe64_pass_ledger_file_invalid", { path: file });
    const bytes = Buffer.alloc(Math.max(0, info.size - part.offset));
    let length = 0;
    while (length < bytes.length) {
      const { bytesRead } = await handle.read(bytes, length, bytes.length - length, part.offset + length);
      if (!bytesRead) break;
      length += bytesRead;
    }
    const end = bytes.subarray(0, length).lastIndexOf(0x0a) + 1;
    for (const line of bytes.subarray(0, end).toString("utf8").split("\n")) {
      if (line) fold(line.split("\t").map(unescapeField));
    }
    part.offset += end;
    part.size = part.offset + length - end;
  } finally {
    await handle.close();
  }
}

async function fileIdentity(file) {
  const info = await lstat(file);
  return { identity: `${info.dev}:${info.ino}`, size: info.size };
}

async function refresh(folder) {
  await refuseLinkedFolder(folder);
  const [ledger, ticks] = await Promise.all([fileIdentity(path.join(folder, LEDGER)), fileIdentity(path.join(folder, TICKS))]);
  let state = folded.get(folder);
  // A ledger made again (a new file in its place) or cut short is folded from its start.
  if (!state || state.ledger.identity !== ledger.identity || state.ticks.identity !== ticks.identity ||
    ledger.size < state.ledger.size || ticks.size < state.ticks.size) {
    const record = JSON.parse(await readFile(path.join(folder, RECORD), "utf8"));
    state = emptyState(record, ledger.identity, ticks.identity);
    folded.set(folder, state);
  }
  if (ledger.size === state.ledger.size && ticks.size === state.ticks.size) return state;
  // Listings before ticks: a tick is written only after its path's listing.
  await foldAppended(path.join(folder, LEDGER), state.ledger, (fields) => foldListing(state, fields));
  await foldAppended(path.join(folder, TICKS), state.ticks, (fields) => foldTick(state, fields));
  state.view = null;
  return state;
}

function view(state) {
  if (state.view) return state.view;
  // One walk of the files for both lists.
  const paths = { unread: [], waiting: [] };
  for (const [file, entry] of state.files) paths[countOf(entry)]?.push(file);
  state.view = { record: state.record, files: state.files, ...state.counts, unreadPaths: paths.unread, waitingPaths: paths.waiting };
  return state.view;
}

/**
 * A pass's ledger as its files say now: every listed path's latest state and info and its first tick, the counts, and
 * the unread paths and the left-out paths waiting for the person, in listing order; null when the pass has no ledger.
 * `leftOut` counts the settled left-out lines only (leftOutSettledBy), `waiting` the others. The answer is this process's own folded state,
 * the same object while the files are unchanged (one stat each): read it, never change it, and read it again for
 * later counts (its `files` keep following the ledger).
 * @param {string} planFolder
 * @param {string} pass
 * @returns {Promise<null | {
 *   record: { pass: string, request: string, run: string, base: string, since: string|null, start: string },
 *   files: Map<string, { state: "unread"|"left-out", info: string, tick: null | { at: string, agent: string, transcript: string } }>,
 *   read: number, unread: number, leftOut: number, waiting: number, unreadPaths: string[], waitingPaths: string[]
 * }>}
 */
function readPassLedger(planFolder, pass) {
  const folder = passLedgerFolder(planFolder, pass);
  return ledgerQueue.run(folder, async () => {
    try {
      return view(await refresh(folder));
    } catch (error) {
      if (error.code === "ENOENT") return null;
      throw error;
    }
  });
}

// One write of whole lines at the end of a ledger file; a line a crash cut short first gets its newline, so it never
// swallows the lines written after it. The last byte is read without a lock, so while another process's longer append is
// still landing it can look cut: the newline then makes an empty line, which every reader skips (foldAppended).
async function appendLines(file, text) {
  const handle = await open(file, APPEND_FLAGS);
  try {
    const info = await handle.stat();
    if (!info.isFile()) throw planError("A pass's ledger file must be a regular file.", "vibe64_pass_ledger_file_invalid", { path: file });
    const last = Buffer.alloc(1);
    const cut = info.size > 0 && (await handle.read(last, 0, 1, info.size - 1)).bytesRead === 1 && last[0] !== 0x0a;
    const bytes = Buffer.from((cut ? "\n" : "") + text);
    const { bytesWritten } = await handle.write(bytes);
    if (bytesWritten !== bytes.length) throw planError(`Vibe64 could not write the whole of ${file}'s new lines.`, "vibe64_pass_ledger_write_short", { path: file });
  } finally {
    await handle.close();
  }
}

async function appendTo(planFolder, pass, name, lineFields) {
  const folder = passLedgerFolder(planFolder, pass);
  return ledgerQueue.run(folder, async () => {
    let state;
    try {
      state = await refresh(folder);
    } catch (error) {
      if (error.code === "ENOENT") throw planError(`The ${pass} pass has no ledger.`, "vibe64_pass_ledger_missing", { pass });
      throw error;
    }
    const lines = lineFields(state);
    if (lines.length) await appendLines(path.join(folder, name), lines.map(lineOf).join(""));
    return lines;
  });
}

/**
 * Adds files to a pass's ledger, each as one more line (unread unless named left-out), in one append: a file not listed
 * yet, or one listed left out, which the person wants read after all; a path listed unread or read, or named twice, is
 * skipped. Answers the lines it added.
 * @param {string} planFolder
 * @param {string} pass
 * @param {Array<{ path: string, state?: "unread"|"left-out", info?: string }>} lines
 * @returns {Promise<Array<{ path: string, state: string, info: string }>>}
 */
async function addPassLedgerLines(planFolder, pass, lines) {
  const asked = lines.map(listing);
  const added = await appendTo(planFolder, pass, LEDGER, (state) => {
    const seen = new Set();
    const addable = (file) => (state.files.get(file)?.state ?? "left-out") === "left-out" && !seen.has(file) && seen.add(file);
    return asked.filter((line) => addable(line.path)).map((line) => [line.path, line.state, line.info]);
  });
  return added.map(([file, state, info]) => ({ path: file, state, info }));
}

/**
 * Leaves files of a pass's ledger out, each as one more line (left-out, its info the reason), in one append: only
 * listed files still unread (as this process last read the ledger), each once, and with `settling` also files left out
 * that wait for the person, which the person's own decision settles. A file already read stays read: the person leaves
 * out what the pass has yet to read (the owner's design, 24 Dec 2026). Answers the paths it left out.
 * @param {string} planFolder
 * @param {string} pass
 * @param {string[]} files paths from the source's root
 * @param {string} info the reason, and who gave it
 * @param {{ settling?: boolean }} [options] settling: the person's Leave out (passLedgerPerson.js), never the AI's
 * @returns {Promise<string[]>}
 */
async function leavePassLedgerFilesOut(planFolder, pass, files, info, { settling = false } = {}) {
  const leavable = settling ? ["unread", "waiting"] : ["unread"];
  const added = await appendTo(planFolder, pass, LEDGER, (state) => {
    const seen = new Set();
    return files.filter((file) => {
      const entry = state.files.get(file);
      return entry && leavable.includes(countOf(entry)) && !seen.has(file) && seen.add(file);
    }).map((file) => [file, "left-out", info]);
  });
  return added.map(([file]) => file);
}

/**
 * Ticks files of a pass's ledger, in one append of one line each: only unread listed paths not yet ticked (as this
 * process last read the ledger), each once. Two writers ticking one path at once both append; the first line wins.
 * Answers the ticks it appended.
 * @param {string} planFolder
 * @param {string} pass
 * @param {Array<{ path: string, at: string, agent?: string, transcript?: string }>} ticks
 * @returns {Promise<Array<{ path: string, at: string, agent: string, transcript: string }>>}
 */
async function appendPassTicks(planFolder, pass, ticks) {
  for (const tick of ticks) {
    if (!tick?.path || !tick.at) throw planError("A tick needs its file's path and the time it was read.", "vibe64_pass_ledger_tick_invalid");
  }
  const appended = await appendTo(planFolder, pass, TICKS, (state) => {
    const seen = new Set();
    return ticks.filter((tick) => {
      const file = state.files.get(tick.path);
      return file && countOf(file) === "unread" && !seen.has(tick.path) && seen.add(tick.path);
    }).map((tick) => [tick.path, tick.at, tick.agent || "", tick.transcript || ""]);
  });
  return appended.map(([file, at, agent, transcript]) => ({ path: file, at, agent, transcript }));
}

/**
 * Removes a pass's ledger, its files and this process's folded state of it, so the pass can start a new one.
 * @param {string} planFolder
 * @param {string} pass
 */
function removePassLedger(planFolder, pass) {
  const folder = passLedgerFolder(planFolder, pass);
  return ledgerQueue.run(folder, async () => {
    folded.delete(folder);
    await removeTree(folder);
  });
}

/**
 * The records of the passes with a ledger beside the session's plan, the one started last first (by its record's
 * start, then its id).
 * @param {string} planFolder
 * @returns {Promise<Array<{ pass: string, request: string, run: string, base: string, since: string|null, start: string }>>}
 */
async function startedPasses(planFolder) {
  const names = await readdir(path.join(planFolder, PASSES)).catch((error) => error.code === "ENOENT" ? [] : Promise.reject(error));
  const records = await Promise.all(names.filter((name) => PASS_ID.test(name)).map(async (name) => {
    try {
      const record = JSON.parse(await readFile(path.join(planFolder, PASSES, name, RECORD), "utf8"));
      return record?.pass === name ? record : null;
    } catch {
      // A folder whose ledger was never finished (no record) or whose record is unreadable is no started pass.
      return null;
    }
  }));
  return records.filter(Boolean).sort((a, b) => String(b.start).localeCompare(String(a.start)) || b.pass.localeCompare(a.pass));
}

/**
 * The session's current pass: of the passes with a ledger beside its plan, the one started last; null when none has one.
 * @param {string} planFolder
 * @returns {Promise<string|null>}
 */
async function currentPass(planFolder) {
  return (await startedPasses(planFolder))[0]?.pass || null;
}

export {
  BY_THE_PERSON, LEFT_OUT_RULES, addPassLedgerLines, appendPassTicks, createPassLedger, currentPass, leavePassLedgerFilesOut,
  leftOutSettledBy, passLedgerFolder, personLeftOutInfo, readPassLedger, removePassLedger, startedPasses
};
