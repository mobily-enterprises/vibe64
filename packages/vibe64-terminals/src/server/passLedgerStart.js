// A pass's first run: its ledger (passLedger.js) lists every file Git shows in the session's source, tracked and
// untracked but not ignored, and leaves out, each with its reason, what is not source an agent reads line by line, so
// the AI tells the person at once what it leaves out and starts (the owner's design, 24 Dec 2026). Connected copies are
// out of scope, as the owner accepted in Online's own Review pass (6,123 files, 23 Dec 2026). The reasons are the ones
// that pass left out by hand (links, deleted files, lockfiles, binaries, empty files) and the deep run's
// (deepRunInventory.js: Genesis's own files, files `.gitattributes` marks generated or vendored, and what the pass
// itself leaves out, deepRunSources.js's deepRunLeavesOut: Review's declared test files). Item 10 of the plan removes
// the deep-run gate but keeps those two modules' rules, which this module reuses.
// The cost is a handful of Git calls for the whole source and, for each file no name rule leaves out, one lstat and one
// read of at most its first 8 KiB, never a Git call per file.
import { constants } from "node:fs";
import { lstat, open } from "node:fs/promises";
import path from "node:path";
import { sessionSourcePath } from "@local/vibe64-core/server/sessionSourcePath";
import { planDirectory } from "./assistantWorkPlan.js";
import { planError } from "./assistantWorkPlanFiles.js";
import { LOCKFILES, generatedOrVendoredFiles, genesisFile, nulList } from "./deepRunInventory.js";
import { deepRunLeavesOut } from "./deepRunSources.js";
import { createPassLedger } from "./passLedger.js";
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
  const gone = new Set(nulList(deleted));
  const left = new Set(leaveOut);
  const reasons = new Map();
  for (const file of [...new Set(nulList(listed))].sort()) {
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
  return [...reasons].map(([file, reason]) => reason ? { path: file, state: "left-out", info: reason } : { path: file, state: "unread", info: "" });
}

const plural = (count, [one, many]) => `${count.toLocaleString("en-US")} ${count === 1 ? one : many}`;

/**
 * What the AI tells the person as a first run starts: how many files it reads, and what it leaves out by reason, with a
 * few of each.
 * @param {string} pass
 * @param {number} unread
 * @param {Record<string, string[]>} leftOutFiles every left-out path, by reason
 */
function startText(pass, unread, leftOutFiles) {
  const reasons = Object.keys(REASONS).filter((reason) => leftOutFiles[reason]?.length);
  const leftOut = reasons.reduce((sum, reason) => sum + leftOutFiles[reason].length, 0);
  const head = `Listed ${plural(unread, ["file", "files"])} to read for the ${pass} pass`;
  if (!leftOut) return `${head}; left out none. Reading starts now; name any file to add.`;
  const parts = reasons.map((reason) => {
    const files = leftOutFiles[reason];
    const more = files.length > SPOKEN_EXAMPLES ? ` and ${(files.length - SPOKEN_EXAMPLES).toLocaleString("en-US")} more` : "";
    return `${plural(files.length, REASONS[reason])} (${files.slice(0, SPOKEN_EXAMPLES).join(", ")}${more})`;
  });
  return `${head}; left out ${leftOut.toLocaleString("en-US")}: ${parts.join("; ")}. Reading starts now; name any file to add.`;
}

/**
 * Starts a pass's first run: makes its ledger beside the session's plan, every file of the session's source listed,
 * with HEAD as its base and now as its start (reads from then on tick it), and answers the counts and the words the AI
 * tells the person at once. Nothing waits for the person. A pass that already has a ledger is refused (passLedger.js).
 * @param {object} context the plan's context (its session, store and routed conversation, as planDirectory reads it)
 * @param {{ pass: string, request: string, listPasses?: Function, listTests?: Function }} run the pass's id and the
 *   request it runs; listPasses and listTests are Genesis's listings deepRunLeavesOut reads
 * @returns {Promise<{ pass: string, total: number, unread: number, leftOut: Record<string, number>,
 *   leftOutFiles: Record<string, string[]>, text: string }>}
 */
async function startPassLedger(context, { pass, request, listPasses, listTests }) {
  const start = new Date().toISOString();
  const sourceRoot = sessionSourcePath(context.session);
  if (!sourceRoot) throw planError("A pass reads the session's source, and this session has none.", "vibe64_pass_ledger_no_source");
  const [base, leaveOut] = await Promise.all([
    sourceGit(sourceRoot, ["rev-parse", "--verify", "HEAD^{commit}"]).then((out) => out.trim()),
    deepRunLeavesOut({ session: context.session, request, scope: { kind: "whole" }, listPasses, listTests })
  ]);
  const lines = await firstRunLines({ sourceRoot, leaveOut });
  await createPassLedger(planDirectory(context), { pass, request, run: "first", base, since: null, start }, lines);
  const byReason = {};
  for (const line of lines) if (line.state === "left-out") (byReason[line.info] ||= []).push(line.path);
  const unread = lines.length - Object.values(byReason).reduce((sum, files) => sum + files.length, 0);
  return {
    pass,
    total: lines.length,
    unread,
    leftOut: Object.fromEntries(Object.entries(byReason).map(([reason, files]) => [reason, files.length])),
    leftOutFiles: Object.fromEntries(Object.entries(byReason).map(([reason, files]) => [reason, files.slice(0, EXAMPLES)])),
    text: startText(pass, unread, byReason)
  };
}

export { firstRunLines, startPassLedger };
