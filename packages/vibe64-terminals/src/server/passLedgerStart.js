// A pass's first run: its ledger (passLedger.js) lists every file Git shows in the session's source, tracked and
// untracked but not ignored, and leaves out, each with its reason, what is not source an agent reads line by line, so
// the AI tells the person at once what it leaves out and starts (the owner's design, 24 Dec 2026). Connected copies are
// out of scope, as the owner accepted in a Review pass of 6,123 files ledgered by hand (23 Dec 2026). The reasons are
// the ones that pass left out by hand (links, deleted files, lockfiles, binaries, empty files) and the rules the deep
// run's inventory had (passLedgerRules.js: Genesis's own files, files `.gitattributes` marks generated or vendored, and
// what the pass itself leaves out: Review's declared test files).
// A next run, once Genesis records the pass finished at a commit (sessionPassRecords.js), lists only what changed since
// that commit: one Genesis diff (`inspect changes --since`), each changed file with its changed lines and their context,
// a file new since then whole, files deleted since dropped, and the same reasons leaving files out (the owner's design,
// 24 Dec 2026). When the changes reach Genesis's share of the source, the run reads the whole app, as Genesis's does.
// The pass's done commit decides which run it is, never the request's wording: a catch-up is the same as running the
// Master pass again, where each pass reads only the diff from its own done commit, so a pass done before runs since it
// alone or in a Master pass, and only a pass never done reads every file (the owner's correction, 24 Dec 2026; before,
// a whole-app request gave a first run even after the pass was recorded).
// The cost is a handful of Git calls for the whole source and, for each file no name rule leaves out, one lstat and one
// read of at most its first 8 KiB, never a Git call per file.
import { constants } from "node:fs";
import { lstat, open } from "node:fs/promises";
import path from "node:path";
import { listGenesisPasses, listGenesisProjectChanges } from "@local/vibe64-genesis/server";
import { sessionSourcePath } from "@local/vibe64-core/server/sessionSourcePath";
import { planDirectory } from "./assistantWorkPlan.js";
import { planError } from "./assistantWorkPlanFiles.js";
import { createPassLedger } from "./passLedger.js";
import { clearEndedPassLedger } from "./passLedgerDone.js";
import { ledgerRangesText } from "./passLedgerReads.js";
import { LOCKFILES, generatedOrVendoredFiles, genesisFile, nulList, passLeavesOut } from "./passLedgerRules.js";
import { listSessionPasses } from "./planPasses.js";
import { sourceGit } from "./readCoverage/sourceGit.js";

// Git's own test for a binary file: a NUL byte in its first 8 KiB.
const SNIFF_BYTES = 8 * 1024;
const READ_BATCH = 32;
const EXAMPLES = 20;
const SPOKEN_EXAMPLES = 3;
// Each reason a file is left out, in the order a file is judged, with the words the person reads.
const REASONS = Object.freeze({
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

const lockfile = (file) => {
  const name = path.posix.basename(file);
  return LOCKFILES.has(name) || name.endsWith(".lock");
};

// What a file's start says: empty, binary (a NUL in its first 8 KiB) or text; one read of at most 8 KiB.
async function contentReason(full, size) {
  if (size === 0) return "empty";
  const handle = await open(full, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const bytes = Buffer.alloc(Math.min(size, SNIFF_BYTES));
    const { bytesRead } = await handle.read(bytes, 0, bytes.length, 0);
    if (!bytesRead) return "empty";
    return bytes.subarray(0, bytesRead).includes(0) ? "binary" : "";
  } finally {
    await handle.close();
  }
}

// A listed path's reason from the file itself: gone, a link, not a regular file, empty or binary; "" for text.
async function fileReason(root, file) {
  const full = path.join(root, file);
  const info = await lstat(full).catch((error) => ["ENOENT", "ENOTDIR"].includes(error?.code) ? null : Promise.reject(error));
  if (!info) return "deleted";
  if (info.isSymbolicLink()) return "link";
  if (!info.isFile()) return "not-a-file";
  return contentReason(full, info.size);
}

// Each of `files`' reason to be left out (a key of REASONS), or "" for a file an agent reads, in the order given.
async function leaveOutReasons({ sourceRoot, files, gone = new Set(), leaveOut, git }) {
  const left = new Set(leaveOut);
  const reasons = new Map();
  for (const file of files) {
    reasons.set(file, gone.has(file) ? "deleted" : lockfile(file) ? "lockfile" : genesisFile(file) ? "genesis" : left.has(file) ? "pass" : "");
  }
  const judged = () => [...reasons].filter(([, reason]) => !reason).map(([file]) => file);
  for (const file of await generatedOrVendoredFiles(sourceRoot, judged(), git)) reasons.set(file, "generated");
  const rest = judged();
  for (let index = 0; index < rest.length; index += READ_BATCH) {
    const batch = rest.slice(index, index + READ_BATCH);
    const found = await Promise.all(batch.map((file) => fileReason(sourceRoot, file)));
    batch.forEach((file, at) => reasons.set(file, found[at]));
  }
  return reasons;
}

/**
 * The first run's ledger lines for a source: every file Git shows there (tracked, and untracked but not ignored),
 * sorted, each `unread` or `left-out` with its reason (a key of REASONS).
 * @param {{ sourceRoot: string, leaveOut?: string[], git?: (root: string, args: string[]) => Promise<string> }} options
 *   leaveOut: the files the pass itself leaves out
 * @returns {Promise<Array<{ path: string, state: "unread"|"left-out", info: string }>>}
 */
async function firstRunLines({ sourceRoot, leaveOut = [], git = sourceGit }) {
  const [listed, deleted] = await Promise.all([
    git(sourceRoot, ["ls-files", "-z", "--cached", "--others", "--exclude-standard", "--", "."]),
    git(sourceRoot, ["ls-files", "-z", "--deleted", "--", "."])
  ]);
  const files = [...new Set(nulList(listed))].sort();
  const reasons = await leaveOutReasons({ sourceRoot, files, gone: new Set(nulList(deleted)), leaveOut, git });
  return [...reasons].map(([file, reason]) => reason ? { path: file, state: "left-out", info: reason } : { path: file, state: "unread", info: "" });
}

/**
 * A next run's ledger lines: Genesis's one diff from the commit the pass's last run was recorded at to the source now,
 * sorted, each changed file `unread` with its changed ranges (`a-b,c-d`, the changed lines with their context) and a
 * file new since that commit with none, so it is read whole; left out with a first run's reasons, and files deleted
 * since that commit not listed. When Genesis says the changes reach its share of the source (`fallback`), the run reads
 * the whole app instead: a first run's lines.
 * @param {{ sourceRoot: string, since: string, pass: string, leaveOut?: string[],
 *   listChanges?: typeof listGenesisProjectChanges, git?: (root: string, args: string[]) => Promise<string> }} options
 *   leaveOut: the files the pass itself leaves out
 * @returns {Promise<{ lines: Array<{ path: string, state: "unread"|"left-out", info: string }>, dropped: string[],
 *   fallback: boolean, share: number }>} dropped: the files deleted since the commit
 */
async function sinceRunLines({ sourceRoot, since, pass, leaveOut = [], listChanges = listGenesisProjectChanges, git = sourceGit }) {
  const changes = await listChanges({ projectRoot: sourceRoot, since, pass });
  const answer = { dropped: changes.deleted, fallback: changes.fallback, share: changes.share };
  if (changes.fallback) return { ...answer, lines: await firstRunLines({ sourceRoot, leaveOut, git }) };
  const files = changes.files.map((file) => file.path);
  // The commit's own files, in one listing (of the source's folder, as `ls-files -- .` names them): any other is new.
  const [reasons, existed] = await Promise.all([
    leaveOutReasons({ sourceRoot, files, leaveOut, git }),
    git(sourceRoot, ["ls-tree", "-r", "-z", "--name-only", since]).then((out) => new Set(nulList(out)))
  ]);
  const lines = changes.files.flatMap(({ path: file, ranges }) => {
    const reason = reasons.get(file);
    // A file deleted since Genesis's diff is dropped too: a next run lists no deleted file.
    if (reason === "deleted") return [];
    if (reason) return [{ path: file, state: "left-out", info: reason }];
    return [{ path: file, state: "unread", info: existed.has(file) ? ledgerRangesText(ranges) : "" }];
  });
  return { ...answer, lines };
}

/**
 * A pass's done commit, as Genesis lists the session's passes: the commit of its last completed run, which Genesis names
 * as its `since-last` run's while HEAD's history holds it, whatever the request; `done` says whether the pass ever
 * completed (`lastRun`), so a pass done at a commit Genesis no longer offers a run since is told from one never done.
 * @param {{ passes: { id: string, lastRun?: string | null, runs?: { id?: string, commit?: string }[] }[] }} listing
 * @param {string} pass
 * @returns {{ commit: string | null, done: boolean }}
 */
function doneCommit(listing, pass) {
  const entry = listing.passes.find(({ id }) => id === pass);
  const commit = entry?.runs?.find((run) => run.id === "since-last")?.commit || null;
  return { commit, done: Boolean(commit || entry?.lastRun) };
}

/**
 * The full id of a done commit HEAD's history holds, or null for one it doesn't hold (the history was rewritten since,
 * or the commit is gone), whose run then reads the whole app.
 * @param {string} sourceRoot @param {string} commit
 */
async function inHeadHistory(sourceRoot, commit) {
  try {
    const full = (await sourceGit(sourceRoot, ["rev-parse", "--verify", "--quiet", `${commit}^{commit}`])).trim();
    await sourceGit(sourceRoot, ["merge-base", "--is-ancestor", full, "HEAD"]);
    return full;
  } catch {
    return null;
  }
}

/**
 * Where a run counts from: the commit the caller names (null for the whole app), else the pass's done commit while
 * HEAD's history holds it; `lost` says a pass done before has no done commit HEAD's history holds (the short id of the
 * one it no longer holds, or "" when Genesis names none: a commit gone from it, or a record holding none), so its first
 * run says why it reads every file.
 * @param {string} sourceRoot @param {Promise<object>} listing Genesis's listing of the session's passes
 * @param {string} pass @param {string | null | undefined} since
 * @returns {Promise<{ from: string | null, lost: string | null }>}
 */
async function runFrom(sourceRoot, listing, pass, since) {
  if (since !== undefined) return { from: since, lost: null };
  const { commit, done } = doneCommit(await listing, pass);
  const from = commit && await inHeadHistory(sourceRoot, commit);
  return { from: from || null, lost: done && !from ? (commit || "").slice(0, 12) : null };
}

const plural = (count, [one, many]) => `${count.toLocaleString("en-US")} ${count === 1 ? one : many}`;

// What a run's start says before what it leaves out: how many files it reads, and for a next run since what, how many
// only at their changed lines, and how many deleted files it dropped; for a pass done before with no done commit in
// HEAD's history (`lost`), why it reads the whole app, in the Passes dialog's words when there is no commit to name.
function startHead({ pass, unread, ranged, since, lost, dropped, fallback, share }) {
  const files = plural(unread, ["file", "files"]);
  if (lost !== null) {
    const why = lost ? `the commit it was last done at (${lost}) is not in HEAD's history any more`
      : "Vibe64 can't tell what changed since it last ran";
    return `Listed ${files} to read for the ${pass} pass, the whole app: ${why}`;
  }
  if (!since) return `Listed ${files} to read for the ${pass} pass`;
  const short = since.slice(0, 12);
  if (fallback) {
    return `Listed ${files} to read for the ${pass} pass, the whole app: the changes since ${short} reach ` +
      `${Math.round(share * 100)}% of its source`;
  }
  const lines = ranged ? ` (${ranged.toLocaleString("en-US")} at ${ranged === 1 ? "its" : "their"} changed lines)` : "";
  const gone = dropped ? `; dropped ${plural(dropped, ["deleted file", "deleted files"])}` : "";
  return `Listed ${files} changed since ${short} to read for the ${pass} pass${lines}${gone}`;
}

/**
 * What the AI tells the person as a run starts: how many files it reads, and what it leaves out by reason, with a few
 * of each.
 * @param {string} head what it reads (startHead)
 * @param {Record<string, string[]>} leftOutFiles every left-out path, by reason
 */
function startText(head, leftOutFiles) {
  const reasons = Object.keys(REASONS).filter((reason) => leftOutFiles[reason]?.length);
  const leftOut = reasons.reduce((sum, reason) => sum + leftOutFiles[reason].length, 0);
  if (!leftOut) return `${head}; left out none. Reading starts now; name any file to add.`;
  const parts = reasons.map((reason) => {
    const files = leftOutFiles[reason];
    const more = files.length > SPOKEN_EXAMPLES ? ` and ${(files.length - SPOKEN_EXAMPLES).toLocaleString("en-US")} more` : "";
    return `${plural(files.length, REASONS[reason])} (${files.slice(0, SPOKEN_EXAMPLES).join(", ")}${more})`;
  });
  return `${head}; left out ${leftOut.toLocaleString("en-US")}: ${parts.join("; ")}. Reading starts now; name any file to add.`;
}

/**
 * Starts a pass's run: makes its ledger beside the session's plan, with HEAD as its base and now as its start (reads
 * from then on tick it), and answers the counts and the words the AI tells the person at once. Nothing waits for the
 * person. A pass with a done commit, run alone or in a Master pass and whatever its request says, lists only what
 * changed since that commit (runFrom, sinceRunLines); a pass never done, or done at a commit HEAD's history no longer
 * holds, lists every file of the session's source. A pass whose ledger is still open (no completed plan ended it) is
 * refused (passLedger.js); one its plan ended gets a new ledger in its place.
 * @param {object} context the plan's context (its session, store and routed conversation, as planDirectory reads it)
 * @param {{ pass: string, request: string, since?: string|null, listPasses?: Function, listTests?: Function,
 *   listChanges?: Function }} run the pass's id and the request it runs; since: the commit the run counts from, or null
 *   for the whole app, instead of the pass's done commit; listPasses, listTests and listChanges are Genesis's listings
 * @returns {Promise<{ pass: string, run: "first"|"since", since: string|null, total: number, unread: number,
 *   leftOut: Record<string, number>, leftOutFiles: Record<string, string[]>, dropped: number, fallback: boolean,
 *   text: string }>} dropped: how many files deleted since the commit the ledger leaves off; fallback: whether the
 *   changes since it reached Genesis's share of the source, so the run reads the whole app
 */
async function startPassLedger(context, { pass, request, since, listPasses = listGenesisPasses, listTests, listChanges }) {
  const start = new Date().toISOString();
  const sourceRoot = sessionSourcePath(context.session);
  if (!sourceRoot) throw planError("A pass reads the session's source, and this session has none.", "vibe64_pass_ledger_no_source");
  // One listing of the session's passes says both what the pass leaves out and where its run counts from.
  const listing = listSessionPasses(listPasses, context.session);
  const [base, leaveOut, { from, lost }] = await Promise.all([
    sourceGit(sourceRoot, ["rev-parse", "--verify", "HEAD^{commit}"]).then((out) => out.trim()),
    passLeavesOut({ session: context.session, request, listPasses: () => listing, listTests }),
    runFrom(sourceRoot, listing, pass, since)
  ]);
  const run = from
    ? await sinceRunLines({ sourceRoot, since: from, pass, leaveOut, listChanges })
    : { lines: await firstRunLines({ sourceRoot, leaveOut }), dropped: [], fallback: false, share: 0 };
  const { lines } = run;
  const planFolder = planDirectory(context);
  await clearEndedPassLedger(planFolder, pass);
  await createPassLedger(planFolder, { pass, request, run: from ? "since" : "first", base, since: from || null, start }, lines);
  const byReason = {};
  for (const line of lines) if (line.state === "left-out") (byReason[line.info] ||= []).push(line.path);
  const unread = lines.length - Object.values(byReason).reduce((sum, files) => sum + files.length, 0);
  const ranged = lines.filter((line) => line.state === "unread" && line.info).length;
  const { dropped, fallback, share } = run;
  const head = startHead({ pass, unread, ranged, since: from, lost, dropped: dropped.length, fallback, share });
  return {
    pass,
    run: from ? "since" : "first",
    since: from || null,
    total: lines.length,
    unread,
    leftOut: Object.fromEntries(Object.entries(byReason).map(([reason, files]) => [reason, files.length])),
    leftOutFiles: Object.fromEntries(Object.entries(byReason).map(([reason, files]) => [reason, files.slice(0, EXAMPLES)])),
    dropped: dropped.length,
    fallback,
    text: startText(head, byReason)
  };
}

export { firstRunLines, REASONS as LEFT_OUT_REASONS, sinceRunLines, startPassLedger };
