// 20261224-pass-ledgers: a running pass moves once from its deep-run plan to its ledger (oldLedgerFiles below). Until 24 Dec
// 2026 a pass's plan listed its files itself: a `Deep run:` line naming the run's request, and parts, checklist items
// with a `Files:` line, which a gate rechecked at every plan command (80 s and more on 23 Dec). Now the plan holds only
// the work and a ledger beside it lists the files (the owner's design, 24 Dec 2026). The sessions in a pass then kept
// the reading by hand, in their source's `.git/genesis/passes/ledger/`, in one of two layouts:
// - the status layout, a Data pass of 5,726 files: `<pass>.tsv` (`# path\tstatus\ttime\tagent`, status read or unread),
//   `<pass>.leftout.tsv` (`path\treason`) and `<pass>.json` (`{ pass, start, base }`);
// - the state layout, a Review and a Test pass of 6,123 and 6,090 files: `<pass>.tsv`
//   (`path\tstate\ttime\tagent_or_reason`, state read, unread or left-out), with the start in `<pass>.start`.
// Each active session's (and routed conversation's) current plan with a `Deep run:` line gets its pass's ledger, and
// the plan loses that line and its Files: lines: a part that only read is dropped, one with other work stays a plain
// item, and Progress is kept. The ledger lists the files the hand ledger lists, its reads as ticks and its left-out
// files left out; without one, the deep run's own inventory (its deep-run.json), unticked: the reads its agents made
// since it started are in read coverage, which `vibe64-helper pass tick` (all unread files) asks. Either way a listed
// file the source no longer has is left out as deleted, so it never holds the pass open, and a file to read of a part the
// person accepted as it was (deep-run.json's `accepted`) is left out with their reason. The upgrade calls no Genesis:
// the standalone upgrade command is bundled without it (stateUpgrades.unit.test.js's packaged CLI), and both lists are
// what the run itself already read. A closing or archived session's plan never runs again, so it is left as it is. The
// plan no longer has a `Deep run:` line once moved, so a second run changes nothing. The ledger it writes is in the
// format Vibe64's own pass ledgers had from 24 to 26 Dec 2026, before Genesis took over a pass's state: this published
// upgrade keeps that format's writing to itself, frozen, and no runtime code reads it.
import { lstat, readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { listProjectRuntimeRoots } from "@local/vibe64-core/server/projectState";
import { sessionSourcePath } from "@local/vibe64-core/server/sessionSourcePath";
import { sha256Hex } from "@local/vibe64-core/server/sha256Hex";
import { publishStateUpgradeFiles, readUpgradeFile } from "@local/vibe64-core/server/stateUpgradeFiles";
import { createVibe64SessionStore } from "@local/vibe64-runtime/server/sessionStore";
import { isValidVibe64SessionId } from "@local/vibe64-runtime/server/sessionRecordRules";
import { isRecord } from "@jskit-ai/kernel/shared/support/normalize";
import { PLAN_LIMIT } from "./assistantWorkPlanFiles.js";
import { ledgerRangesText } from "./passLedgerReads.js";
import { sourceGit } from "./readCoverage/sourceGit.js";

// Frozen for this published upgrade: each pass's id, title and whole-app request as Genesis 1.10.66 words them
// (genesis-compiler src/index/passes.js), from which a `Deep run:` request names its pass.
const PASS_RUNS = Object.freeze([
  ["deslop", "Deslop", "Deslop the whole app."],
  ["ui-pass", "UI pass", "UI pass the whole app."],
  ["identity-pass", "Visual identity", "Give the whole app its visual identity."],
  ["quality-pass", "Quality pass", "Quality pass the whole app."],
  ["data-pass", "Data pass", "Data pass the whole app."],
  ["security-pass", "Security pass", "Security pass the whole app."],
  ["ux-pass", "User experience pass", "User experience pass the whole app."],
  ["speed-pass", "Speed pass", "Speed pass the whole app."],
  ["review", "Review", "Review the whole app."],
  ["test-pass", "Test pass", "Test pass the whole app."],
  ["ui-masterclass-pass", "UI masterclass pass", "UI masterclass pass the whole app."]
]);
const SINCE_REQUEST = /: the changes since commit ([0-9a-f]{7,64}), judged against the whole app\.?$/u;
// A deep run's plan as the gate read it (deepRunParts.js, 23 Dec 2026): its first `Deep run:` line, and items with an
// indented `Files:` line. A part whose lines say only what it read (Files:, and its Checked: or State:) did no other work.
const DEEP_RUN_LINE = /^\s*Deep run:\s*(.+?)\s*$/u;
const ITEM_LINE = /^\s*(?:[-*+]|\d+[.)]) \[[ xX~]\] /u;
const FILES_LINE = /^\s+Files:\s*(.*)$/u;
const READING_LINE = /^\s+(?:Files|Checked|State):/u;
const FENCE_LINE = /^\s*(?:```|~~~)/u;
const REVISION = /^[a-f0-9]{64}$/u;
// A plan's pair record (current.json) is small; a hand ledger of 6,123 files is about 600 KB.
const RECORD_LIMIT = 1024 * 1024;
const HAND_LEDGER_LIMIT = 64 * 1024 * 1024;
// A temporary chat's folder name, as assistantWorkPlan.js's workPlanPath accepts it.
const CONVERSATION_ID = /^[a-zA-Z0-9_-]{1,128}$/u;
// The old ledger's folder beside the plan and its three files, the record last: a folder with it held a whole ledger.
const PASSES = "passes";
const LEDGER_FILES = Object.freeze(["ledger.tsv", "ticks.tsv", "pass.json"]);
const OLD_ESCAPES = Object.freeze({ "\\": "\\\\", "\t": "\\t", "\n": "\\n", "\r": "\\r" });
// A since run's inventory entry (deepRunInventory.js's rangeEntry): `path:start-end`.
const RANGE_ENTRY = /^(.+):(\d+)-(\d+)$/u;
// The reason a listed file the source no longer has is left out: the old ledger's rule key, settled without the person.
const DELETED = "deleted";
// Files whose existence is checked at once.
const LSTAT_BATCH = 64;
// A part's identity in deep-run.json's `accepted` entries (deepRunCoverage.js's acceptanceKey): the files it covered.
const acceptanceKey = (files) => sha256Hex("vibe64-deep-run-part-v1\0" + files.join("\n"));
// The reason a part the person accepted as it was gives its files to read.
const ACCEPTED = "accepted as it was";

/** The refusal for a plan file this upgrade can't read: it names the file and never guesses. */
const unreadable = (filePath, why) => new Error(`The plan file ${filePath} is unreadable (${why}). Inspect it before upgrading.`);

/** A run's request as one run reads it, whichever Genesis worded it (deepRunSources.js's sameRun, 21 Dec 2026). */
const sameRun = (request) => String(request).trim().toLowerCase().replace(/ deeply(?=[.:])/gu, "").replace(/ since base commit /gu, " since commit ");

/**
 * The pass a `Deep run:` request runs, and the commit a run since one counts from (null for the whole app); null for a
 * request that is no pass's run.
 * @param {string} request
 * @returns {{ pass: string, since: string | null } | null}
 */
function deepRunPass(request) {
  const asked = sameRun(request);
  for (const [pass, title, whole] of PASS_RUNS) {
    if (asked === sameRun(whole)) return { pass, since: null };
    const since = asked.startsWith(`${title.toLowerCase()}: `) && SINCE_REQUEST.exec(asked);
    if (since) return { pass, since: since[1] };
  }
  return null;
}

/**
 * A deep run's plan without its `Deep run:` line and its parts' Files: lines: a part that only read is dropped, one with
 * other work (a finding, a fix, a nested item) stays a plain item. Fenced code is left as it is. Null for a plan with
 * no `Deep run:` line.
 * @param {string} text the plan document
 * @returns {{ request: string, text: string, dropped: number, kept: number, items: number,
 *   parts: Array<{ title: string, names: string[] }> } | null} items: the checklist items left; parts: each part's title
 *   and the names its Files: lines give, as deepRunParts.js read them
 */
function planWithoutFileLists(text) {
  const lines = String(text).split("\n");
  // Each line's item: the innermost checklist item it is indented under, -1 for none.
  const owner = new Array(lines.length).fill(-1);
  const items = [];
  let open = [];
  let fenced = false;
  let requestAt = -1;
  lines.forEach((line, index) => {
    if (fenced || FENCE_LINE.test(line)) {
      if (FENCE_LINE.test(line)) fenced = !fenced;
      owner[index] = open.at(-1)?.index ?? -1;
      return;
    }
    if (!line.trim()) {
      open = [];
      return;
    }
    const indent = line.length - line.trimStart().length;
    while (open.length && open.at(-1).indent >= indent) open.pop();
    owner[index] = open.at(-1)?.index ?? -1;
    if (ITEM_LINE.test(line)) {
      items.push(index);
      open.push({ index, indent });
    } else if (requestAt < 0 && DEEP_RUN_LINE.test(line)) {
      requestAt = index;
    }
  });
  if (requestAt < 0) return null;
  const isItem = new Set(items);
  const owned = new Map(items.map((index) => [index, []]));
  owner.forEach((item, index) => owned.get(item)?.push(index));
  const removed = new Set([requestAt]);
  // The line freed between two blank lines goes with one of them.
  if (requestAt > 0 && requestAt + 1 < lines.length && !lines[requestAt - 1].trim() && !lines[requestAt + 1].trim()) {
    removed.add(requestAt + 1);
  }
  let dropped = 0;
  let kept = 0;
  const parts = [];
  for (const item of items) {
    const own = owned.get(item);
    const files = own.filter((index) => !isItem.has(index) && FILES_LINE.test(lines[index]));
    if (!files.length) continue;
    parts.push({
      title: lines[item].replace(ITEM_LINE, "").trim(),
      names: files.flatMap((index) => [...FILES_LINE.exec(lines[index])[1].matchAll(/`([^`]+)`/gu)].map(([, name]) => name.trim().replace(/^\.\//u, "")))
    });
    if (own.every((index) => !isItem.has(index) && READING_LINE.test(lines[index]))) {
      for (const index of [item, ...own]) removed.add(index);
      dropped += 1;
    } else {
      for (const index of files) removed.add(index);
      kept += 1;
    }
  }
  return {
    request: DEEP_RUN_LINE.exec(lines[requestAt])[1],
    text: lines.filter((_, index) => !removed.has(index)).join("\n"),
    dropped,
    kept,
    items: items.filter((index) => !removed.has(index)).length,
    parts
  };
}

// deepRunParts.js's matching (23 Dec 2026), frozen for this published upgrade: a glob matches a name with a leading dot
// as Git's pathspecs do, and of a path, a glob (the deeper its literal folder, then the more literal characters) and a
// folder (the deeper), the most specific name gets a file; a tie gives it to no part.
const isGlob = (name) => /[*?]/u.test(name);
const LEADING_DOT = /(^|\/)\./gu;
const globMatches = (file, glob) => {
  if (path.posix.matchesGlob(file, glob)) return true;
  const plain = (name) => name.replace(LEADING_DOT, "$1\uE000");
  return plain(file) !== file && path.posix.matchesGlob(plain(file), plain(glob));
};
const compareRank = (a, b) => {
  for (let index = 0; index < Math.max(a.length, b.length); index += 1) {
    if ((a[index] ?? 0) !== (b[index] ?? 0)) return (a[index] ?? 0) - (b[index] ?? 0);
  }
  return 0;
};

/**
 * Each part's files, sorted, as the gate gave them to it: inventory entries, and for a run since a commit the exact names
 * outside them, which the gate admitted only as the project's source.
 * @param {Array<{ title: string, names: string[] }>} parts
 * @param {string[]} inventory
 * @param {boolean} since
 * @returns {Map<object, string[]>}
 */
function partFiles(parts, inventory, since) {
  const inInventory = new Set(inventory);
  const claims = new Map();
  const claim = (file, part, rank) => {
    const best = claims.get(file);
    const order = best ? compareRank(rank, best.rank) : 1;
    if (order > 0) claims.set(file, { part, rank, tied: false });
    else if (order === 0 && best.part !== part) best.tied = true;
  };
  for (const part of parts) {
    for (const name of part.names) {
      if (isGlob(name)) {
        const segments = name.split("/");
        const depth = segments.findIndex(isGlob);
        const prefix = segments.slice(0, depth).map((segment) => `${segment}/`).join("");
        const rank = [2, depth, name.replace(/[*?]/gu, "").length];
        for (const file of inventory) if (file.startsWith(prefix) && globMatches(file, name)) claim(file, part, rank);
      } else if (name.endsWith("/")) {
        for (const file of inventory) if (file.startsWith(name)) claim(file, part, [1, name.length]);
      } else if (inInventory.has(name) || since) {
        claim(name, part, [3]);
      }
    }
  }
  const files = new Map(parts.map((part) => [part, []]));
  for (const [file, { part, tied }] of claims) if (!tied) files.get(part).push(file);
  for (const list of files.values()) list.sort();
  return files;
}

/**
 * The files the person accepted as they were, each with the ledger's reason: a part of the plan whose title and files
 * match an `accepted` entry gives each file all of whose inventory entries it holds. An entry no part matches (the
 * plan's parts changed after it) is named in a warning, and its files stay to read.
 * @param {{ parts: Array<{ title: string, names: string[] }> }} moved
 * @param {object | undefined} record deep-run.json's
 * @param {boolean} since
 * @param {(message: string) => void} warn
 * @returns {Map<string, string>}
 */
function acceptedFiles(moved, record, since, warn) {
  const accepted = Array.isArray(record?.accepted) ? record.accepted.filter(isRecord) : [];
  if (!accepted.length || !Array.isArray(record.inventory)) return new Map();
  const inventory = record.inventory.filter((entry) => typeof entry === "string" && !entry.startsWith("../"));
  const byKey = new Map([...partFiles(moved.parts, inventory, since)].map(([part, files]) => [`${part.title}\0${acceptanceKey(files)}`, files]));
  const entryOf = new Map();
  const unmatched = [];
  for (const entry of accepted) {
    const files = byKey.get(`${String(entry.title || "").trim()}\0${entry.key}`);
    if (!files) {
      unmatched.push(`“${entry.title}”`);
      continue;
    }
    const why = `${ACCEPTED}: ${String(entry.reason || "").trim() || "no reason given"} (${String(entry.by || "").trim() || "the person"})`;
    for (const file of files) entryOf.set(file, why);
  }
  if (unmatched.length) warn(`the part(s) accepted as they were ${unmatched.join(", ")} match no part of its plan now, so their files stay to read`);
  const reasons = new Map();
  const open = new Set();
  for (const entry of inventory) {
    const file = RANGE_ENTRY.exec(entry)?.[1] ?? entry;
    if (entryOf.has(entry) && !open.has(file)) {
      reasons.set(file, entryOf.get(entry));
    } else {
      open.add(file);
      reasons.delete(file);
    }
  }
  return reasons;
}

/** A valid ISO time as given, or "". */
const validTime = (value) => typeof value === "string" && Number.isFinite(Date.parse(value)) ? value.trim() : "";

/**
 * What a session kept by hand for a pass, in either layout above: each listed file, unread or left out with its reason
 * (a file read by hand stays listed, unread, with its tick), the reads, the start and the base. Lines in neither layout
 * are counted in `skipped` and otherwise ignored.
 * @param {{ tsv: string, leftOut?: string | null, record?: string | null, start?: string | null }} files their texts
 * @returns {{ listed: Map<string, string>, ticks: Map<string, { at: string, agent: string }>, skipped: number,
 *   start: string, base: string }} listed: each path's left-out reason, or "" for a file to read
 */
function parseHandLedger({ tsv, leftOut = null, record = null, start = null }) {
  const listed = new Map();
  const ticks = new Map();
  let skipped = 0;
  for (const line of tsv.split("\n").map((entry) => entry.replace(/\r$/u, ""))) {
    const [file, state, time = "", last = ""] = line.split("\t");
    if (!line.trim() || line.startsWith("#") || (file === "path" && ["status", "state"].includes(state))) continue;
    if (!file || !["read", "unread", "left-out"].includes(state)) {
      skipped += 1;
      continue;
    }
    listed.set(file, state === "left-out" ? last || "left out by hand" : "");
    if (state === "read") ticks.set(file, { at: time, agent: last });
  }
  for (const line of String(leftOut || "").split("\n")) {
    const [file, reason = ""] = line.replace(/\r$/u, "").split("\t");
    if (file && !line.startsWith("#") && !ticks.has(file)) listed.set(file, reason || "left out by hand");
  }
  let saved = {};
  try {
    saved = record ? JSON.parse(record) : {};
  } catch {
    skipped += 1;
  }
  return {
    listed,
    ticks,
    skipped,
    start: validTime(saved?.start) || validTime(String(start || "").trim()),
    base: typeof saved?.base === "string" && /^[0-9a-f]{7,64}$/u.test(saved.base) ? saved.base : ""
  };
}

/**
 * The files a deep run's inventory (deep-run.json's `inventory`) lists in the session's source, each with the ranges a
 * run since a commit reads (`a-b,c-d`), "" for a whole file; a connected copy's (`../connected/...`) is out of scope.
 * @param {string[]} inventory
 * @returns {Map<string, string>}
 */
function inventoryFiles(inventory) {
  const ranges = new Map();
  for (const entry of inventory.filter((name) => typeof name === "string" && !name.startsWith("../"))) {
    const range = RANGE_ENTRY.exec(entry);
    const file = range ? range[1] : entry;
    if (!ranges.has(file)) ranges.set(file, []);
    if (range) ranges.get(file).push({ start: Number(range[2]), end: Number(range[3]) });
  }
  return new Map([...ranges].map(([file, list]) => [file, ledgerRangesText(list)]));
}

/** Of `files`, those the source no longer has (no entry at all), an lstat each, a batch at a time. */
async function goneFiles(sourceRoot, files) {
  const gone = new Set();
  for (let index = 0; index < files.length; index += LSTAT_BATCH) {
    const batch = files.slice(index, index + LSTAT_BATCH);
    const there = (file) => lstat(path.join(sourceRoot, file))
      .then(() => true, (error) => ["ENOENT", "ENOTDIR"].includes(error.code) ? false : Promise.reject(error));
    const found = await Promise.all(batch.map(there));
    batch.forEach((file, at) => found[at] || gone.add(file));
  }
  return gone;
}

/** A small file's text, or null when it is missing or not a regular file (a session's source is the AI's to write). */
async function readHandFile(filePath, report, label) {
  const info = await lstat(filePath).catch((error) => error.code === "ENOENT" ? null : Promise.reject(error));
  if (!info) return null;
  if (!info.isFile() || info.size > HAND_LEDGER_LIMIT) {
    report("warning", `${label}: ${filePath} is not a regular file under 64 MiB, so it is not read.`);
    return null;
  }
  return readFile(filePath, "utf8");
}

/** The session's hand ledger for a pass, parsed, or null without one. */
async function handLedger(sourceRoot, pass, report, label) {
  const folder = path.join(sourceRoot, ".git", "genesis", "passes", "ledger");
  const tsv = await readHandFile(path.join(folder, `${pass}.tsv`), report, label);
  if (tsv === null) return null;
  const [leftOut, record, start] = await Promise.all(
    [`${pass}.leftout.tsv`, `${pass}.json`, `${pass}.start`].map((name) => readHandFile(path.join(folder, name), report, label))
  );
  const hand = parseHandLedger({ tsv, leftOut, record, start });
  if (hand.skipped) report("warning", `${label}: ${hand.skipped} line(s) of the ${pass} pass's hand ledger are in neither layout; their files stay unread.`);
  return hand;
}

/** A small plan file's text, or null when it is missing; a link or anything but a regular small file refuses. */
async function readPlanRecord(filePath, limit) {
  const info = await lstat(filePath).catch((error) => error.code === "ENOENT" ? null : Promise.reject(error));
  if (!info) return null;
  if (!info.isFile()) throw unreadable(filePath, "not a regular file");
  if (info.size > limit) throw unreadable(filePath, `over ${limit} bytes`);
  return readUpgradeFile(filePath);
}

/**
 * The current plan as the plan store keeps it (assistantWorkPlan.js's readPair): its pair record and its plan
 * document; null without a current plan.
 */
async function currentPlan(plansRoot) {
  const recordPath = path.join(plansRoot, "current.json");
  const recordText = await readPlanRecord(recordPath, RECORD_LIMIT);
  if (recordText === null) return null;
  let record;
  try {
    record = JSON.parse(recordText);
  } catch {
    throw unreadable(recordPath, "not JSON");
  }
  if (!isRecord(record) || record.schemaVersion !== 1 || !REVISION.test(record.planRevision) ||
    !(record.progressRevision === null || REVISION.test(record.progressRevision))) {
    throw unreadable(recordPath, "not a plan's pair record");
  }
  const planPath = path.join(plansRoot, "plan", `${record.planRevision}.md`);
  const text = await readPlanRecord(planPath, PLAN_LIMIT);
  if (text === null || sha256Hex(text) !== record.planRevision) throw unreadable(planPath, "missing or changed since its pair record");
  return { recordPath, recordText, record, text };
}

/** A plan folder's deep-run.json (deepRunCoverage.js until 24 Dec 2026): its text and record, or null. */
async function deepRunRecord(plansRoot) {
  const filePath = path.join(plansRoot, "deep-run.json");
  const text = await readPlanRecord(filePath, PLAN_LIMIT * 64);
  if (text === null) return null;
  try {
    const record = JSON.parse(text);
    return { filePath, text, record: isRecord(record) ? record : {} };
  } catch {
    return { filePath, text, record: {} };
  }
}

/**
 * The old format's three files for one pass (Terminals' passLedger.js until 26 Dec 2026, frozen here for this upgrade):
 * `ledger.tsv` one `path\tstate\tinfo` line per file, `ticks.tsv` one `path\tat\tagent\ttranscript` line per tick of a
 * listed unread file (each once), `pass.json` the run's record; every field escaped (`\\`, `\t`, `\n`, `\r`).
 * @param {{ pass: string, request: string, run: "first"|"since", base: string, since: string|null, start: string }} run
 * @param {Array<{ path: string, state: "unread"|"left-out", info: string }>} listed
 * @param {Array<{ path: string, at: string, agent?: string }>} ticks
 * @returns {{ contents: Record<string, string>, ticked: number }}
 */
function oldLedgerFiles(run, listed, ticks) {
  const lineOf = (fields) => fields.map((value) => String(value ?? "").replace(/[\\\t\n\r]/gu, (character) => OLD_ESCAPES[character])).join("\t") + "\n";
  const unread = new Set(listed.filter((line) => line.state === "unread").map((line) => line.path));
  const tickLines = ticks.filter((tick) => unread.delete(tick.path)).map((tick) => lineOf([tick.path, tick.at, tick.agent || "", ""]));
  const record = { schemaVersion: 1, pass: run.pass, request: String(run.request || ""), run: run.run, base: run.base, since: run.since || null, start: run.start };
  return {
    contents: {
      "ledger.tsv": listed.map((line) => lineOf([line.path, line.state, line.info])).join(""),
      "ticks.tsv": tickLines.join(""),
      "pass.json": JSON.stringify(record) + "\n"
    },
    ticked: tickLines.length
  };
}

const exists = (filePath) => lstat(filePath).then(() => true, (error) => error.code === "ENOENT" ? false : Promise.reject(error));

/**
 * One plan folder's changes when its current plan is an active deep run's: the pass's ledger (oldLedgerFiles), the
 * plan without its file lists as a new document with its pair record naming it (Progress kept), and deep-run.json
 * removed. Nothing for any other plan; a deep run this upgrade can't move (no pass it knows, no source, no file list or
 * start, a ledger already there, no item left) is left as it is, saying why.
 * @param {{ plansRoot: string, source: () => Promise<string>, label: string, report: Function }}
 *   folder source: the session's source, "" for none, read only for a deep run's plan
 * @returns {Promise<Array<{ filePath: string, original: string | null, contents: string | null }>>}
 */
async function planFolderChanges({ plansRoot, source, label, report }) {
  const current = await currentPlan(plansRoot);
  if (!current || !/^Status: active\r?$/mu.test(current.text)) return [];
  const moved = planWithoutFileLists(current.text);
  if (!moved) return [];
  const leave = (why) => {
    report("warning", `${label}: its deep run (${moved.request}) stays as it is: ${why}.`);
    return [];
  };
  const run = deepRunPass(moved.request);
  if (!run) return leave("its request is no pass's run Vibe64 knows");
  const sourceRoot = await source();
  if (!sourceRoot) return leave("the session has no source");
  if (!moved.items) return leave("every item of its plan is a part that only read, so no plan would be left");
  const ledgerFolder = path.join(plansRoot, PASSES, run.pass);
  if (await exists(path.join(ledgerFolder, "pass.json"))) return leave(`the ${run.pass} pass already has a ledger`);
  const [hand, deepRun] = await Promise.all([handLedger(sourceRoot, run.pass, report, label), deepRunRecord(plansRoot)]);
  const inventory = Array.isArray(deepRun?.record.inventory) ? inventoryFiles(deepRun.record.inventory) : null;
  if (!hand && !inventory) return leave("it has neither a hand ledger nor its deep-run.json's inventory");
  const start = hand?.start || validTime(deepRun?.record.startedAt);
  if (!start) return leave("neither its hand ledger nor its deep-run.json says when it started");
  const base = hand?.base || [deepRun?.record.startCommit, deepRun?.record.ownChangesFrom].find((commit) => /^[0-9a-f]{40,64}$/u.test(commit || "")) ||
    (await sourceGit(sourceRoot, ["rev-parse", "--verify", "HEAD^{commit}"])).trim();
  // The hand ledger's files, each left out with its reason or to read; else the inventory's, each to read (whole, or at
  // its ranges). A file to read that is gone is left out as deleted, one the person accepted as it was with their
  // reason; a ticked one stays ticked.
  const files = hand ? new Map([...hand.listed].map(([file, reason]) => [file, { reason, info: "" }]))
    : new Map([...inventory].map(([file, ranges]) => [file, { reason: "", info: ranges }]));
  const toRead = [...files].filter(([file, { reason }]) => !reason && !hand?.ticks.has(file)).map(([file]) => file);
  const gone = await goneFiles(sourceRoot, toRead);
  const accepted = acceptedFiles(moved, deepRun?.record, Boolean(run.since), (message) => report("warning", `${label}: ${message}.`));
  const listed = [...files.keys()].sort().map((file) => {
    const { reason, info } = files.get(file);
    const toLeave = reason || (gone.has(file) ? DELETED : !hand?.ticks.has(file) && accepted.get(file));
    if (toLeave) return { path: file, state: "left-out", info: toLeave };
    return { path: file, state: "unread", info };
  });
  const record = { pass: run.pass, request: moved.request, run: run.since ? "since" : "first", base, since: run.since, start };
  const handTicks = [...hand?.ticks || []].map(([file, tick]) => ({ path: file, at: validTime(tick.at) || start, agent: tick.agent }));
  const { contents, ticked } = oldLedgerFiles(record, listed, handTicks);
  const ledger = LEDGER_FILES.map((name) => ({ filePath: path.join(ledgerFolder, name), original: null, contents: contents[name] }));
  const planRevision = sha256Hex(moved.text);
  const planPath = path.join(plansRoot, "plan", `${planRevision}.md`);
  const planOriginal = await readPlanRecord(planPath, PLAN_LIMIT);
  const leftOut = listed.filter((line) => line.state === "left-out").length;
  const reads = hand ? `${ticked} read by its hand ledger` : `from its deep run's inventory, none ticked yet (pass tick counts its reads since ${start})`;
  report("info", `${label}: the ${run.pass} pass moves to its ledger: ${listed.length - leftOut} file(s) to read, ${reads}, ` +
    `${leftOut} left out; its plan drops ${moved.dropped} part(s) that only read and the Files: lines of ${moved.kept} more.`);
  return [
    { filePath: planPath, original: planOriginal, contents: moved.text },
    // The record last: a ledger folder with it holds a whole ledger.
    ...ledger,
    {
      filePath: current.recordPath,
      original: current.recordText,
      contents: JSON.stringify({ schemaVersion: 1, planRevision, progressRevision: current.record.progressRevision }) + "\n"
    },
    ...deepRun ? [{ filePath: deepRun.filePath, original: deepRun.text, contents: null }] : []
  ];
}

/** A folder's entries, [] when it is missing; a link where the folder should be, or in it, is skipped, never followed. */
async function folderEntries(root) {
  const info = await lstat(root).catch((error) => error.code === "ENOENT" ? null : Promise.reject(error));
  if (!info?.isDirectory()) return [];
  return (await readdir(root, { withFileTypes: true })).filter((entry) => entry.isDirectory())
    .sort((left, right) => left.name.localeCompare(right.name));
}

/**
 * 20261224: every running deep run moves to its pass's ledger. Each active session's and routed conversation's current
 * plan with a `Deep run:` line gets its ledger beside it and loses its file lists; nothing else changes.
 * @param {object} context the runner's context (systemRoot, apply, backupRoot, report)
 */
async function upgradePassLedgerMove(context) {
  return publishStateUpgradeFiles({
    ...context,
    prepareUpdates: async () => {
      const updates = [];
      for (const projectRuntimeRoot of await listProjectRuntimeRoots(context.systemRoot)) {
        const store = createVibe64SessionStore({ projectContextRoot: projectRuntimeRoot, projectRuntimeRoot });
        const project = path.basename(projectRuntimeRoot);
        for (const session of await folderEntries(store.paths().activeSessionsRoot)) {
          if (!isValidVibe64SessionId(session.name)) continue;
          const sessionRoot = path.join(store.paths().activeSessionsRoot, session.name);
          const chats = [["", path.join(sessionRoot, "plans")]];
          for (const chat of await folderEntries(path.join(sessionRoot, "conversations"))) {
            if (CONVERSATION_ID.test(chat.name)) chats.push([chat.name, path.join(sessionRoot, "conversations", chat.name, "plans")]);
          }
          // The session's source, from its metadata, read once and only for a deep run's plan.
          let sourceRoot = null;
          const source = async () => sourceRoot ??= sessionSourcePath({
            sessionId: session.name,
            sessionRoot,
            metadata: await store.readMetadataValues(session.name, ["source_path", "source", "source_path_authority", "source_kind", "source_removed"])
          });
          for (const [chat, plansRoot] of chats) {
            const label = `${project}/${session.name}${chat ? ` (chat ${chat})` : ""}`;
            updates.push(...await planFolderChanges({ plansRoot, source, label, report: context.report }));
          }
        }
      }
      return updates;
    }
  });
}

const __testables = Object.freeze({ deepRunPass, planWithoutFileLists });

export { upgradePassLedgerMove, __testables };
