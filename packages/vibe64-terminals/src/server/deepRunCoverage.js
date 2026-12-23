// A deep run's proof that its parts were read in full, kept beside its plan as `deep-run.json`: the run's request and
// scope, its inventory as it was when the plan was made, the window its reads count from (a read-coverage marker taken
// then), and the parts the person accepted as they are. Which files were read in full is read coverage's to say
// (readCoverage/readCoverage.js), from what the session's agents and the run's helper agents (those whose brief carries
// its `Deep run:` line) actually received, judged against the working tree as it is now, so a file changed since its
// read is read again, unless the session's own changes, committed or not, up to the plan's Review and Deslop snapshot
// made every change since (the owner, 23 Dec 2026: a pass's own reviewed fixes never un-read the parts they fix; Review
// and Deslop judges them through their diffs). The gate keeps its own rules: a part is ticked (`[~]` or `[x]`) only
// while every one of its files is read in full, and only the person accepts a part as it is, with a reason the plan
// shows. A run since a commit keeps
// its changed ranges where they were when it started, as its plan names them, and follows each to where the lines are
// now through Git's diff from the commit it started at (`startCommit`), so the run's own fixes never move a range away.
// A file new since that commit (an uncommitted file Genesis lists whole, `path:1-N`) has no old side to follow: as
// Genesis lists it again at check time, it is the whole file at its length now, read in full.
//
// A record from release 26 has no window: its reads count from when it started. A record written now still carries the
// marker's cursors where release 26 reads its own (`reads`), with no reads of its own (`observations`), so release 26
// reads it as a run starting at that marker; a later release drops them.
import { parseNumberedQuestionPrompt } from "@jskit-ai/assistant-core/shared/conversation";
import { lstat, readFile, rm } from "node:fs/promises";
import path from "node:path";
import { writeFileAtomic } from "@local/vibe64-core/server/atomicFile";
import { sha256Hex } from "@local/vibe64-core/server/sha256Hex";
import { planError } from "./assistantWorkPlanFiles.js";
import { assignPartFiles, parseDeepRunPlan, partKey } from "./deepRunParts.js";
import { deepRunInventory, parseRangeEntry, projectSourceFile } from "./deepRunInventory.js";
import { createReadCoverage, markerCursors } from "./readCoverage/readCoverage.js";
import { sourceGit } from "./readCoverage/sourceGit.js";

const RECORD_NAME = "deep-run.json";
// How many files a refusal names before it says how many more.
const NAMED_FILES = 12;

const recordPath = (directory) => path.join(directory, RECORD_NAME);

async function readRecord(directory) {
  const text = await readFile(recordPath(directory), "utf8").catch((error) => error?.code === "ENOENT" ? null : Promise.reject(error));
  if (text === null) return null;
  const record = JSON.parse(text);
  // Version 1 names whole files only; version 2 also holds a run since a commit's changed ranges and its fallback.
  if (![1, 2].includes(record?.schemaVersion) || !Array.isArray(record.inventory)) {
    throw planError("The deep run's record is invalid. Inspect it before continuing.", "vibe64_deep_run_record_invalid");
  }
  return record;
}

function writeRecord(directory, record) {
  return writeFileAtomic(recordPath(directory), JSON.stringify(record) + "\n", { fileMode: 0o600 });
}

function removeRecord(directory) {
  return rm(recordPath(directory), { force: true });
}

// A list of files a person can read: the first ones, then how many more.
function named(files) {
  const shown = files.slice(0, NAMED_FILES).map((file) => `\`${file}\``).join(", ");
  return files.length > NAMED_FILES ? `${shown} and ${files.length - NAMED_FILES} more` : shown;
}

/** A part's identity for an acceptance: the files it covers. */
const acceptanceKey = (files) => sha256Hex("vibe64-deep-run-part-v1\0" + files.join("\n"));

/**
 * The read coverage a run asks: the session's, or for a caller that names no session one kept beside the plan.
 * @param {DeepRunSources} sources
 * @param {string} directory the plan's folder
 */
function runCoverage(sources, directory) {
  return sources.coverage || createReadCoverage({
    sourceRoot: sources.sourceRoot,
    transcripts: sources.transcripts,
    stateDirectory: path.join(directory, "read-coverage"),
    // Beside a plan there is no session timeline: a run's window is its marker, never a turn.
    resolveTurn: async () => null,
    git: sources.git
  });
}

/** The window a run's reads count from. */
const runWindow = (record) => record.window || { time: record.startedAt };

/**
 * The record for a deep run starting now: its inventory, and a read-coverage marker its reads count from.
 * @param {{ request: string, scope: object }} plan
 * @param {DeepRunSources} sources
 * @param {{ mark: () => Promise<string> }} coverage
 */
async function startRecord(plan, sources, coverage) {
  if (plan.scope.kind === "since") {
    const asked = (sources.requestText || "").toLowerCase();
    if (!asked.includes(plan.scope.commit.slice(0, 7))) {
      throw planError(
        `This deep run covers only the changes since commit ${plan.scope.commit}, but the person's request does not name ` +
          "that commit. A deep run's scope is the one the person asked for: run the whole app, or the request " +
          "they sent for that commit (Passes sends it). Nothing changed.",
        "vibe64_deep_run_scope_unasked"
      );
    }
  }
  const startedAt = new Date().toISOString();
  const marker = await coverage.mark();
  // Where a run since a commit's ranges are: the commit its source is at now (none in a source with no commit yet).
  const startCommit = plan.scope.kind === "since"
    ? (await (sources.git || sourceGit)(sources.sourceRoot, ["rev-parse", "--verify", "--quiet", "HEAD^{commit}"]).catch(() => "")).trim()
    : "";
  return {
    schemaVersion: 2,
    request: plan.request,
    scope: plan.scope,
    startedAt,
    ...(startCommit ? { startCommit } : {}),
    ...await deepRunInventory({
      sourceRoot: sources.sourceRoot,
      connectedRoots: sources.connectedRoots,
      scope: plan.scope,
      git: sources.git,
      leaveOut: sources.leavesOut ? await sources.leavesOut(plan.request, plan.scope) : [],
      changes: sources.changes ? () => sources.changes(plan.request, plan.scope) : undefined
    }),
    window: { marker },
    // For release 26, which reads its own cursors: the run starts at the marker, with no reads of its own.
    reads: { cursors: markerCursors(marker), helpers: {}, pending: {} },
    observations: {},
    accepted: []
  };
}

/** Whether the record's inventory is a run since a commit's changed ranges (not its fallback to the whole app). */
const ranged = (record) => record.scope.kind === "since" && record.inventory.some((entry) => parseRangeEntry(entry));

/** Each part's files, refused unless the parts cover the inventory exactly. */
async function partFiles(plan, record, sources) {
  const outside = new Map();
  if (ranged(record)) {
    const folders = plan.parts.flatMap((part) => part.names).filter((name) => name.endsWith("/"));
    if (folders.length) {
      throw planError(
        `This deep run reads the changes since commit ${record.scope.commit}: its parts name each changed range as ` +
          "`path:start-end`, as Genesis's `inspect changes` lists it, never a folder: " +
          `${named([...new Set(folders)])}. Nothing changed.`,
        "vibe64_deep_run_inventory_mismatch",
        { folders: folders.length }
      );
    }
  }
  if (record.scope.kind === "since") {
    const names = plan.parts.flatMap((part) => part.names).filter((name) => !name.endsWith("/") && !record.inventory.includes(name));
    // A whole file, or a range of one, outside the changes: extra reading beside them, of the project's own source.
    for (const name of new Set(names)) outside.set(name, await projectSourceFile(sources.sourceRoot, parseRangeEntry(name)?.path ?? name));
  }
  const assigned = assignPartFiles(plan.parts, record.inventory, { allowed: (name) => outside.get(name) === true });
  const problems = [
    assigned.missing.length && `no part names ${assigned.missing.length} inventory file(s): ${named(assigned.missing)}`,
    assigned.invented.length && `${assigned.invented.length} name(s) are no inventory file or folder: ${named(assigned.invented)}`,
    assigned.doubled.length && `two parts name ${assigned.doubled.length} file(s) equally: ${named(assigned.doubled)}`,
    assigned.empty.length && `part(s) left with no file: ${assigned.empty.map((title) => `“${title}”`).join(", ")}`
  ].filter(Boolean);
  if (!plan.parts.length) problems.unshift("it has no parts: checklist items with an indented `Files:` line");
  if (problems.length) {
    throw planError(
      (ranged(record)
        ? `This deep run's parts must cover its ${record.inventory.length} changed ranges exactly: ${problems.join("; ")}. ` +
        "Give each part an indented `Files:` line of backticked ranges, `path:start-end` as Genesis's `inspect changes` " +
        "lists them. Nothing changed."
        : `This deep run's parts must cover its inventory of ${record.inventory.length} files exactly: ${problems.join("; ")}. ` +
        "Give each part an indented `Files:` line of backticked paths (a folder ends with `/`; the most specific name " +
        "wins). Nothing changed."),
      "vibe64_deep_run_inventory_mismatch",
      { missing: assigned.missing.length, invented: assigned.invented.length, doubled: assigned.doubled.length }
    );
  }
  return assigned.files;
}

const HUNK = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/gmu;

/**
 * Where a file's lines at the run's start commit are now: Git's diff from that commit to the working tree, as a map of
 * an old line to its line now. A line Git changed maps to the edge of what replaced it, so a range ending in a change
 * takes it whole; null for a file that was not in that commit, whose lines cannot be followed.
 * @returns {Promise<((line: number, edge: "start" | "end") => number) | null>}
 */
async function lineMap(sourceRoot, git, commit, file) {
  const known = await git(sourceRoot, ["cat-file", "-e", `${commit}:${file}`]).then(() => true, () => false);
  if (!known) return null;
  const diff = await git(sourceRoot, ["diff", "--no-color", "--no-ext-diff", "-U0", commit, "--", file]);
  const hunks = [...diff.matchAll(HUNK)].map((match) => ({
    from: Number(match[1]),
    count: match[2] === undefined ? 1 : Number(match[2]),
    to: Number(match[3]),
    added: match[4] === undefined ? 1 : Number(match[4])
  }));
  return (line, edge) => {
    let shift = 0;
    for (const hunk of hunks) {
      // An insertion (count 0) comes after its line; a change covers count lines from its first.
      const last = hunk.count ? hunk.from + hunk.count - 1 : hunk.from;
      if (hunk.count ? last < line : hunk.from < line) {
        shift += hunk.added - hunk.count;
      } else if (hunk.count && hunk.from <= line) {
        if (edge === "start") return hunk.added ? hunk.to : hunk.to + 1;
        return hunk.added ? hunk.to + hunk.added - 1 : hunk.to;
      } else {
        break;
      }
    }
    return line + shift;
  };
}

const COMMIT_ID = /^[a-f0-9]{40,64}$/u;

/**
 * Where the files a run reads were before the session's own changes that the plan's Review and Deslop reviewed
 * (`sources.reviewed`, planReviewedCommits), for each file that is now as it is in that review's snapshot: the commits
 * to judge its reads at, as read coverage's `versions`. A file read in full at one of them, and not as it is now, stays
 * read (partCounts). The session's own changes are the first-parent line from the snapshot back to the canonical
 * history the session last saw: the snapshot's own change is what was uncommitted (a pass whose fixes stay
 * uncommitted), and the commits before it the session's own (a pass that commits them). An Update's commits from main
 * are in the canonical history, and a merge on the line brought another branch in, so a version before one never
 * counts. An edit since the snapshot, committed or not, leaves the file to be read again. Three Git calls in all,
 * whatever the number of files.
 * @param {string[]} paths the run's files
 * @returns {Promise<{ at: string, files: string[] }[]>}
 */
async function ownChangeVersions(paths, sources) {
  const { commit: reviewed = "", canonical = "" } = sources?.reviewed || {};
  if (!COMMIT_ID.test(reviewed) || !COMMIT_ID.test(canonical)) return [];
  const git = sources.git || sourceGit;
  const wanted = new Set(paths);
  // Each commit on the line, oldest first, with each of the run's files it changed against its first parent: Git's raw
  // diff lines, `:<mode> <mode> <blob before> <blob after> <status>\t<path>`.
  const log = await git(sources.sourceRoot, ["-c", "core.quotePath=false", "log", "--first-parent", "--diff-merges=first-parent",
    "--raw", "--no-abbrev", "--no-renames", "--reverse", "--format=%x01%H %P", reviewed, `^${canonical}`, "--"]).catch(() => "");
  const changes = new Map();
  let commit = null;
  for (const line of log.split("\n")) {
    if (line.startsWith("\u0001")) {
      const [, ...parents] = line.slice(1).trim().split(" ");
      commit = { parent: parents[0] || "", merge: parents.length > 1 };
    } else if (commit && line.startsWith(":") && line.includes("\t")) {
      const name = line.slice(line.indexOf("\t") + 1);
      const [, , before, after] = line.slice(1, line.indexOf("\t")).split(" ");
      if (wanted.has(name)) changes.set(name, [...changes.get(name) || [], { ...commit, before, after }]);
    }
  }
  // What each changed file is now, in one call: a file gone now (deleted) has nothing to read.
  const present = [];
  for (const name of changes.keys()) {
    if (await lstat(path.join(sources.sourceRoot, name)).then((info) => info.isFile(), () => false)) present.push(name);
  }
  if (!present.length) return [];
  const now = (await git(sources.sourceRoot, ["hash-object", "--stdin-paths"], { input: present.join("\n") + "\n" }).catch(() => ""))
    .trim().split("\n");
  // The commits each file was as before an own change, after the line's last merge that changed it.
  const versions = new Map();
  present.forEach((name, index) => {
    const list = changes.get(name);
    if (list.at(-1).after !== now[index]) return;
    for (const change of list.slice(list.findLastIndex((entry) => entry.merge) + 1)) {
      if (!change.parent || /^0+$/u.test(change.before)) continue;
      versions.set(change.parent, [...versions.get(change.parent) || [], name]);
    }
  });
  return [...versions].map(([at, files]) => ({ at, files }));
}

/**
 * Each part's counts, as the plan shows them, and the read coverage they come from: a file counts once read in full,
 * as it is in the working tree, by the session's agent or a helper whose brief carries the run's request, since the
 * run started, or as it was before the session's own reviewed changes changed it (ownChangeVersions); a
 * file no longer in the working tree (the run deleted it) needs no read.
 */
async function partCounts(plan, files, record, coverage, sources) {
  const all = [...new Set([...files.values()].flat())];
  const paths = [...new Set(all.map((entry) => parseRangeEntry(entry)?.path ?? entry))];
  // One read coverage query: the files as they are now, and where the session's own reviewed changes left them before.
  const versions = await ownChangeVersions(paths, sources);
  const covered = await coverage.read({ files: paths, since: runWindow(record), agents: { briefIncludes: record.request }, versions });
  const kept = new Set((covered.versions || []).flatMap((version) => version.files)
    .filter((file) => file.status === "full").map((file) => file.path));
  // A file kept read counts as read in full now: each of its lines, each of its ranges.
  const byPath = new Map(covered.files.map((file) => [file.path,
    kept.has(file.path) ? { ...file, status: "full", linesRead: [[1, file.lines]] } : file]));
  // The run's changed ranges, followed from where they were at its start to where they are now.
  const maps = new Map();
  if (record.startCommit && sources) {
    const changed = [...new Set(record.inventory.map((entry) => parseRangeEntry(entry)?.path).filter(Boolean))];
    await Promise.all(changed.filter((file) => byPath.get(file)?.exists).map(async (file) => {
      maps.set(file, await lineMap(sources.sourceRoot, sources.git || sourceGit, record.startCommit, file));
    }));
  }
  const inventory = new Set(record.inventory);
  // A file the run deleted has nothing left to read: it is never missing. A range counts once every line of it, as the
  // file is now (a range past its end ends there), was read; a whole file once it was read in full.
  const read = (entry) => {
    const range = parseRangeEntry(entry);
    const file = byPath.get(range ? range.path : entry);
    if (!file?.exists) return true;
    if (!range) return file.status === "full";
    const listed = inventory.has(entry);
    // New since the run started (no old side in its start commit), listed whole: the whole file as it is now.
    if (listed && maps.has(range.path) && maps.get(range.path) === null && range.start === 1) return file.status === "full";
    const map = listed ? maps.get(range.path) : null;
    const from = map ? map(range.start, "start") : range.start;
    // A range whose lines the run deleted has nothing left to read.
    const end = Math.min(map ? map(range.end, "end") : range.end, file.lines);
    return (file.linesRead || []).some(([start, last]) => start <= from && last >= end) || from > end;
  };
  const parts = plan.parts.map((part) => {
    const list = files.get(part);
    const missing = list.filter((entry) => !read(entry));
    const accepted = record.accepted.find((entry) => entry.key === acceptanceKey(list)) || null;
    return {
      item: part.item,
      title: part.title,
      mark: part.mark,
      files: list.length,
      ranges: list.some((entry) => parseRangeEntry(entry) !== null),
      readInFull: list.length - missing.length,
      missing: missing.length,
      missingFiles: missing,
      key: acceptanceKey(list),
      accepted
    };
  });
  return { parts, covered };
}

/** Why Vibe64 has no reads to go on, when it has none: an engine it cannot measure, or no transcript found. */
function unmeasuredReason(covered) {
  if (covered.unmeasured?.length) {
    return ` Vibe64 cannot measure what ${covered.unmeasured.join(" and ")} reads, so it cannot prove any read in this conversation.`;
  }
  return covered.transcripts.main + covered.transcripts.helpers ? "" : " Vibe64 found no transcript of this conversation to measure.";
}

// How the AI asks the person to accept a part as it is (unreadRefusal), and how Vibe64 finds that question again.
const ACCEPT_QUESTION_FORM = "`[1] Accept “<the part's title>” as it is? <why it can't be read in full>`";
const ACCEPT_QUESTION = /^Accept\s+[“"]([^”"]+)[”"]\s+as it is\?\s*(.*)$/iu;
// The person's yes: their answer starts with yes or accept; anything after it is their reason.
const ACCEPT_ANSWER = /^(?:yes|accept(?:ed)?(?: it)?(?: as it is)?)\b[\s,.:;!\u2013\u2014-]*(.*)$/iu;
const ANSWER_LINE = /^\s*\[(\d+)\]\s*(.*)$/u;

/**
 * The refusal for parts ticked while files lack a full read: each part, its files without one, and the way on.
 * @param {object[]} parts partCounts rows
 */
function unreadRefusal(parts, covered) {
  const lines = parts.map((part) => `“${part.title}”: ${part.missing} of ${part.files} ${part.ranges ? "range(s) not read with every line" : "file(s) not read in full"}: ${named(part.missingFiles)}`);
  return planError(
    `A deep run's part is ticked only once every one of its files, or every line of each of its changed ranges ` +
      "(`path:start-end`), is read, which Vibe64 checks from the agents' recorded tool calls. " +
      `${lines.join("; ")}.${unmeasuredReason(covered)} Read each file whole, and each range from its first line to its ` +
      "last (Read, or cat, nl -ba or sed -n ranges that join up); grep, rg, head and searches never count. A file read " +
      "in full stays read while every change since is the session's own, committed or not, up to the plan's Review and " +
      "Deslop snapshot (taken as Vibe64 sends that review): Review and Deslop judges those fixes through their diffs, so " +
      "never read a file again for them. Only a change from outside (main's commits an Update or Save brought in, a " +
      "merge) or an edit made after the snapshot needs a new read. A part too big to read is split into smaller parts, never searched. Only " +
      `the person can accept a part as it is: ask them in your reply, as a numbered question, ${ACCEPT_QUESTION_FORM}; ` +
      "their own answer decides, and Vibe64 records their yes as the part's acceptance. Nothing changed.",
    "vibe64_deep_run_unread",
    { parts: parts.map((part) => ({ title: part.title, missing: part.missingFiles.slice(0, 50) })) }
  );
}

/**
 * @typedef {object} DeepRunSources
 * @property {string} sourceRoot the session's source
 * @property {string[]} connectedRoots its connected copies
 * @property {() => Promise<{ main: string[], helpers: string[], unmeasured?: string[] }>} transcripts the session
 *   agent's transcripts, its helper agents', and the engines in use whose reads Vibe64 cannot measure
 * @property {string} [requestText] what the person asked for in the running request
 * @property {(request: string, scope: object) => Promise<string[]>} [leavesOut] the files the run's pass leaves out of its
 *   inventory (deepRunSources' deepRunLeavesOut: a Review run's declared test files)
 * @property {(request: string, scope: object) => Promise<object>} [changes] a run since a commit's changed ranges, as
 *   Genesis lists them (deepRunSources' deepRunChanges)
 * @property {{ commit: string, canonical: string }} [reviewed] the plan's Review and Deslop snapshot, and the canonical
 *   history the session last saw: the session's own changes run between them (planReviewedCommits)
 * @property {(root: string, args: string[]) => Promise<string>} [git]
 * @property {{ read: Function, mark: Function }} [coverage] the session's read coverage; without it, one kept beside the
 *   plan over `transcripts`
 */

/**
 * The gate on an agent's plan change, under the plan's lock, before it is saved: a plan that reads like a deep run
 * declares it; a deep run's request stays the one it started with, its parts cover its inventory exactly, and a part
 * whose mark rises is refused while any of its files lacks a full read, unless the person accepted it. Completing the
 * plan needs every part read in full or accepted. Returns the record to save with the change, or null.
 * @param {{ operation: string, current: { text: string } | null, nextText: string, directory: string,
 *   sources: () => Promise<DeepRunSources> }} change sources: read only for a deep run's plan
 * @returns {Promise<object | null>}
 */
async function gateDeepRunChange({ operation, current, nextText, directory, sources: loadSources }) {
  const next = parseDeepRunPlan(nextText);
  const before = current ? parseDeepRunPlan(current.text) : null;
  if (!next.request) {
    if (next.deepWording) {
      throw planError(
        "This plan reads like a deep run (it carries the wording of Genesis's deep requests) but has no `Deep run:` line. A deep run's plan " +
          "starts with a line `Deep run: <the run's request, word for word>` and gives each part an indented `Files:` " +
          "line, so Vibe64 can prove each part was read in full. Nothing changed.",
        "vibe64_deep_run_undeclared"
      );
    }
    if (operation === "write" && before?.request) {
      throw planError(`This plan is the deep run “${before.request}”: keep its \`Deep run:\` line. Nothing changed.`, "vibe64_deep_run_request_fixed");
    }
    return null;
  }
  if (!next.scope) {
    throw planError(
      `The \`Deep run:\` line names “${next.request}”, which is not a deep run's request: it is Genesis's request word ` +
        "for word, a pass's request for the whole app (“Review the whole app.”), or “<Pass>: the changes since commit <commit>, judged " +
        "against the whole app.”. Nothing changed.",
      "vibe64_deep_run_request_invalid"
    );
  }
  if (operation === "write" && before?.request && before.request !== next.request) {
    throw planError(
      `This plan is the deep run “${before.request}”, and its request stays. Another run is a new plan. Nothing changed.`,
      "vibe64_deep_run_request_fixed"
    );
  }
  const sources = await loadSources();
  const coverage = runCoverage(sources, directory);
  let record = operation === "new" ? null : await readRecord(directory);
  if (record && record.request !== next.request) record = null;
  record ||= await startRecord(next, sources, coverage);
  const files = await partFiles(next, record, sources);
  const { parts: counts, covered } = await partCounts(next, files, record, coverage, sources);
  // The marks before this change, by part: a part the change makes, or reshapes, starts unticked.
  const marks = new Map((before?.parts || []).map((part) => [partKey(part), part.mark]));
  const rising = counts.filter((part, index) => part.mark > (marks.get(partKey(next.parts[index])) ?? 0));
  const refused = (operation === "complete" ? counts : rising).filter((part) => part.missing && !part.accepted);
  if (refused.length) throw unreadRefusal(refused, covered);
  return record;
}

/**
 * The deep run's counts for the plan view and the agent's read, after reading the transcripts; null for a plan that is
 * no deep run. The record is saved with the reads found.
 * @param {{ text: string }} current
 * @param {string} directory
 * @param {() => Promise<DeepRunSources>} loadSources
 */
async function deepRunStatus(current, directory, loadSources) {
  const plan = parseDeepRunPlan(current.text);
  if (!plan.request || !plan.scope) return null;
  const sources = await loadSources();
  const coverage = runCoverage(sources, directory);
  let record = await readRecord(directory);
  if (record && record.request !== plan.request) record = null;
  if (!record) {
    try {
      record = await startRecord(plan, sources, coverage);
    } catch (error) {
      return { request: plan.request, problem: error.message };
    }
  }
  let files;
  try {
    files = await partFiles(plan, record, sources);
  } catch (error) {
    await writeRecord(directory, record);
    return { request: plan.request, scope: record.scope, inventory: record.inventory.length, problem: error.message, parts: [] };
  }
  await writeRecord(directory, record);
  const { parts, covered } = await partCounts(plan, files, record, coverage, sources);
  return {
    request: plan.request,
    scope: record.scope,
    startedAt: record.startedAt,
    inventory: record.inventory.length,
    unmeasured: covered.unmeasured,
    parts: parts.map((part) => ({ ...part, missingFiles: part.missingFiles.slice(0, 50) }))
  };
}

/** Whether a message may answer yes to an accept question at all, read before anything else is (partsAcceptedByAnswer). */
const answerMayAccept = (answer) => String(answer || "").split(/\r?\n/u)
  .some((line) => ACCEPT_ANSWER.test(line.replace(ANSWER_LINE, "$2").trim()));

/**
 * The parts the person accepts as they are by their own answer to the AI's open numbered question (the owner, 22 Dec
 * 2026: no button in the plan view; the person's answer is the acceptance): each question asked in ACCEPT_QUESTION_FORM
 * about a part of the plan, by its title, answered `[N] Yes …` or `[N] Accept …`, or, where the AI asked that one
 * question, the whole answer so. Their reason is their words after the yes, else the AI's why; a no, no answer, or a
 * title no part has, accepts nothing.
 * @param {string} asking the AI's question the chat's answer fields offer (latestAssistantQuestionsAwaitingUserReply)
 * @param {string} answer the person's own message
 * @param {string} planText the current plan, whose parts the question names
 * @returns {{ item: number, reason: string }[]}
 */
function partsAcceptedByAnswer(asking, answer, planText) {
  const parts = parseDeepRunPlan(planText).parts || [];
  const questions = parseNumberedQuestionPrompt(asking).questions || [];
  const answers = new Map(String(answer || "").split(/\r?\n/u).map((line) => ANSWER_LINE.exec(line)).filter(Boolean)
    .map(([, number, value]) => [Number(number), value.trim()]));
  if (!answers.size && questions.length === 1) answers.set(Number(questions[0].number), String(answer || "").trim());
  return questions.flatMap((question) => {
    const asked = ACCEPT_QUESTION.exec(String(question.label || "").trim());
    const yes = asked && ACCEPT_ANSWER.exec(answers.get(Number(question.number)) || "");
    const part = yes && parts.find((entry) => entry.title === asked[1].trim());
    if (!part) return [];
    const reason = (yes[1].trim() || asked[2].trim() || "Accepted as it is in answer to the AI's question.").slice(0, 500);
    return [{ item: part.item, reason }];
  });
}

/**
 * The person's acceptance of a part as it is: kept in the record, keyed by the files the part covers, so a part
 * reshaped later is judged again. Returns the accepted part's title and counts.
 * @param {{ text: string }} current
 * @param {string} directory
 * @param {{ item: number, reason: string, by: string }} acceptance
 * @param {() => Promise<DeepRunSources>} loadSources
 */
async function acceptDeepRunPart(current, directory, { item, reason, by }, loadSources) {
  const plan = parseDeepRunPlan(current.text);
  if (!plan.request || !plan.scope) throw planError("The current plan is no deep run.", "vibe64_deep_run_missing");
  const sources = await loadSources();
  const coverage = runCoverage(sources, directory);
  let record = await readRecord(directory);
  if (!record || record.request !== plan.request) record = await startRecord(plan, sources, coverage);
  const files = await partFiles(plan, record, sources);
  const part = plan.parts.find((entry) => entry.item === item);
  if (!part) throw planError("That checklist item is not one of the deep run's parts.", "vibe64_deep_run_part_missing");
  const { parts: [counts] } = await partCounts({ ...plan, parts: [part] }, files, record, coverage, sources);
  const at = new Date().toISOString();
  const acceptance = { key: counts.key, title: part.title, reason, by, at };
  record.accepted = [...record.accepted.filter((entry) => entry.key !== counts.key), acceptance];
  await writeRecord(directory, record);
  return { ...counts, accepted: { reason, by, at } };
}

export {
  acceptDeepRunPart, answerMayAccept, deepRunStatus, gateDeepRunChange, partsAcceptedByAnswer, readRecord, removeRecord, writeRecord
};
