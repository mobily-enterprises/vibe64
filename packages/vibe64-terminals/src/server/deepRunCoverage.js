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
import { COMMIT_ID } from "@local/vibe64-core/server/savedVersions";
import { sha256Hex } from "@local/vibe64-core/server/sha256Hex";
import { planError } from "./assistantWorkPlanFiles.js";
import { assignPartFiles, isGlob, parseDeepRunPlan, partKey } from "./deepRunParts.js";
import { deepRunInventory, parseRangeEntry, projectSourceFile } from "./deepRunInventory.js";
import { createReadCoverage, markerCursors } from "./readCoverage/readCoverage.js";
import { sourceGit } from "./readCoverage/sourceGit.js";
import { NO_STAGES } from "./planCommandStages.js";

const RECORD_NAME = "deep-run.json";
// A blob id of no file: the side of a raw diff a file was not on.
const ZERO_BLOB = "0".repeat(40);
// The code of a refusal whose snapshot of the session's working tree could not be taken (ownChangesOf), or whose own
// changes Git could not list (ownChangesUnavailable): the counts' problem, never counts without them.
const SNAPSHOT_UNAVAILABLE = "vibe64_deep_run_snapshot_unavailable";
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

/** The entries that tie for files, each pair once: “`a` in “Part 1”, `b` in “Part 2””. */
function tiedEntries(ties) {
  const pairs = [...new Set(ties.map(({ entries }) => entries.map(({ name, title }) => `\`${name}\` in “${title}”`).join(", ")))];
  return pairs.length > NAMED_FILES ? `${pairs.slice(0, NAMED_FILES).join("; ")} and ${pairs.length - NAMED_FILES} more` : pairs.join("; ");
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

// Why a catch-up's Master pass run log vouches for nothing: no pass of it settled through the run's commit.
const NOT_SETTLED = "no pass of its Master pass's run log settled through it";

/**
 * Whether the running request's Master pass has this run's own pass settled through the run's commit, as Genesis's run
 * status says: its catch-up run since that commit is one the request asked for, though the request names no commit
 * (Genesis 1.10.65). Only this request's own log entry vouches, its request one of the running request's texts exactly,
 * or that text's last paragraph after a host's framing (never merely inside one), and only for the pass the run's request
 * names ("Security pass: the changes since …"): another pass's seen-through commit, or a missing or unreadable log,
 * vouches for nothing. Returns "" when it vouches, else why not, for the refusal: an entry for another request is no
 * entry for this one.
 * @param {{ request: string, scope: { commit: string } }} plan
 * @param {DeepRunSources} sources
 * @returns {Promise<string>}
 */
async function caughtUpFrom(plan, sources) {
  if (!sources.runLog) return NOT_SETTLED;
  const run = await sources.runLog().catch(() => null);
  const request = String(run?.request || "").trim();
  // Each text whole, or its last paragraph after a host's framing, as Genesis reads a request.
  const asked = (sources.requestTexts || [sources.requestText]).map((text) => String(text || "").trim())
    .flatMap((text) => [text, text.split(/\n[ \t]*\n/u).at(-1).trim()]);
  if (!run || run.state === "none" || !request) return NOT_SETTLED;
  if (!asked.includes(request)) return "the Master pass's run log has no entry for this request";
  const title = plan.request.slice(0, Math.max(0, plan.request.search(/(?:\s+deeply)?: the changes since /iu))).trim().toLowerCase();
  const pass = (run.passes || []).find((entry) => title && String(entry?.title || "").toLowerCase() === title);
  const seen = String(pass?.seenThrough?.id || "").toLowerCase();
  const commit = plan.scope.commit;
  return seen.length >= 7 && (seen.startsWith(commit) || commit.startsWith(seen)) ? "" : NOT_SETTLED;
}

/**
 * The record for a deep run starting now: its inventory, and a read-coverage marker its reads count from.
 * @param {{ request: string, scope: object }} plan
 * @param {DeepRunSources} sources
 * @param {{ mark: () => Promise<string> }} coverage
 */
async function startRecord(plan, sources, coverage) {
  if (plan.scope.kind === "since") {
    const asked = (sources.requestText || "").toLowerCase();
    const unvouched = asked.includes(plan.scope.commit.slice(0, 7)) ? "" : await caughtUpFrom(plan, sources);
    if (unvouched) {
      throw planError(
        `This deep run covers only the changes since commit ${plan.scope.commit}, but the person's request does not name ` +
          `that commit, and ${unvouched}. A deep run's scope is the one the person asked for: run the whole app, or the request ` +
          "they sent for that commit (Passes sends it). Nothing changed.",
        "vibe64_deep_run_scope_unasked"
      );
    }
  }
  const startedAt = new Date().toISOString();
  const marker = await coverage.mark();
  // Where the session's own changes start for the whole run: the canonical commit as it starts, so a Save, which moves
  // it, never starts them again (ownChangeVersions).
  const ownChangesFrom = String(sources.ownChangesStart ? await sources.ownChangesStart() : "");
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
    ...(COMMIT_ID.test(ownChangesFrom) ? { ownChangesFrom } : {}),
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
    const folders = plan.parts.flatMap((part) => part.names).filter((name) => name.endsWith("/") || isGlob(name));
    if (folders.length) {
      throw planError(
        `This deep run reads the changes since commit ${record.scope.commit}: its parts name each changed range as ` +
          "`path:start-end`, as Genesis's `inspect changes` lists it, never a folder or glob: " +
          `${named([...new Set(folders)])}. Nothing changed.`,
        "vibe64_deep_run_inventory_mismatch",
        { folders: folders.length }
      );
    }
  }
  if (record.scope.kind === "since") {
    const names = plan.parts.flatMap((part) => part.names)
      .filter((name) => !name.endsWith("/") && !isGlob(name) && !record.inventory.includes(name));
    // A whole file, or a range of one, outside the changes: extra reading beside them, of the project's own source.
    for (const name of new Set(names)) outside.set(name, await projectSourceFile(sources.sourceRoot, parseRangeEntry(name)?.path ?? name));
  }
  const assigned = assignPartFiles(plan.parts, record.inventory, { allowed: (name) => outside.get(name) === true });
  const problems = [
    assigned.missing.length && `no part names ${assigned.missing.length} inventory file(s): ${named(assigned.missing)}`,
    assigned.invented.length && `${assigned.invented.length} name(s) are no inventory file or folder: ${named(assigned.invented)}`,
    assigned.doubled.length && `two parts name ${assigned.doubled.length} file(s) equally: ${named(assigned.doubled)} (${tiedEntries(assigned.ties)})`,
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
        "Give each part an indented `Files:` line of backticked names: name folders (`dir/`) and globs (`dir/**/*.test.js`) " +
        "rather than every file; list a file alone only to split it out of its folder. A file belongs to its most specific " +
        "name: a path, then a glob (the deeper its literal folder, then the more literal characters), then a folder (the " +
        "deeper). Nothing changed."),
      "vibe64_deep_run_inventory_mismatch",
      { missing: assigned.missing.length, invented: assigned.invented.length, doubled: assigned.doubled.length }
    );
  }
  return assigned.files;
}

const HUNK = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/gmu;

// How many paths one Git call names (lineMaps, uncommittedChanges), within any system's argument limit.
const PATHS_PER_CALL = 500;
// A name Git quotes in a diff's header even with core.quotePath off: such a file is diffed on its own (lineMaps).
const QUOTED_NAME = /["\\\u0000-\u001f\u007f]/u;

/** A diff's hunks as lineMaps follows them. */
const hunksOf = (diff) => [...diff.matchAll(HUNK)].map((match) => ({
  from: Number(match[1]),
  count: match[2] === undefined ? 1 : Number(match[2]),
  to: Number(match[3]),
  added: match[4] === undefined ? 1 : Number(match[4])
}));

/** An old line's place now, through a file's hunks. */
const followHunks = (hunks) => (line, edge) => {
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

/**
 * Where each file's lines at the run's start commit are now: Git's diff from that commit to the working tree, as a map
 * of an old line to its line now. A line Git changed maps to the edge of what replaced it, so a range ending in a change
 * takes it whole; null for a file that was not in that commit, whose lines cannot be followed. One listing of the commit
 * and one diff per PATHS_PER_CALL files, never two Git calls a file (23 Dec 2026: a 152-part run since a commit over
 * 5,673 files spent 84 s counting, two Git processes for each changed file it worked out again).
 * @returns {Promise<Map<string, ((line: number, edge: "start" | "end") => number) | null>>}
 */
async function lineMaps(sourceRoot, git, commit, files) {
  const maps = new Map();
  if (!files.length) return maps;
  // What the commit holds, its folders too, as `cat-file -e <commit>:<path>` finds them.
  const listed = await git(sourceRoot, ["ls-tree", "-r", "-t", "-z", "--name-only", commit]).catch(() => null);
  if (listed === null) throw Object.assign(new Error(`git ls-tree failed for ${commit}`), { code: "vibe64_source_git_failed" });
  const known = new Set(listed.split("\0"));
  const followed = [];
  for (const file of files) {
    if (known.has(file)) followed.push(file);
    else maps.set(file, null);
  }
  const plain = followed.filter((file) => !QUOTED_NAME.test(file));
  for (let start = 0; start < plain.length; start += PATHS_PER_CALL) {
    const chunk = plain.slice(start, start + PATHS_PER_CALL);
    const diff = await git(sourceRoot, ["--literal-pathspecs", "-c", "core.quotePath=false", "diff", "--no-color", "--no-ext-diff",
      "--no-renames", "-U0", commit, "--", ...chunk]);
    const asked = new Set(chunk);
    // Each file's part of the diff, after its header `diff --git a/<path> b/<path>` (one name twice, without renames).
    for (const block of diff.split(/^diff --git /mu).slice(1)) {
      const header = block.slice(0, block.indexOf("\n"));
      const name = header.slice(2, 2 + (header.length - 5) / 2);
      if (asked.has(name)) maps.set(name, followHunks(hunksOf(block)));
    }
    for (const file of chunk) if (!maps.has(file)) maps.set(file, followHunks([]));
  }
  // A name Git would quote: its own diff, as before.
  for (const file of followed.filter((name) => QUOTED_NAME.test(name))) {
    maps.set(file, followHunks(hunksOf(await git(sourceRoot, ["diff", "--no-color", "--no-ext-diff", "-U0", commit, "--", file]))));
  }
  return maps;
}

/**
 * The commits from outside on the session's line since its own changes started (`from`): those the canonical history
 * the session last saw (`canonical`) holds since then that are no Save of the session's own (`sources.savedCommits`,
 * Save's record of the commits it made), which an Update brought in from main. None when its own changes start at the
 * canonical history; one Git call otherwise.
 */
async function outsideCommits(sources, git, from, canonical) {
  if (from === canonical) return new Set();
  const listed = await ownChangesGit(git(sources.sourceRoot, ["rev-list", canonical, `^${from}`, "--"]), "the session's source");
  const saved = new Set(sources.savedCommits ? await sources.savedCommits() : []);
  return new Set(listed.split("\n").map((line) => line.trim()).filter((id) => id && !saved.has(id)));
}

/**
 * The session's own changes as a source gives them (planOwnChanges, retakePlanReviewCommit), whose snapshot of the working
 * tree may fail to be written (the checkpoint disk budget refuses the session's large untracked files, say): refused
 * then with the reason, never judged against HEAD without a word. The plan view shows it as the deep run's problem.
 * @param {() => Promise<{ commit: string, canonical: string }>} take
 */
async function ownChangesOf(take) {
  try {
    return await take();
  } catch (error) {
    throw planError(
      "Vibe64 could not take its snapshot of the session's working tree, which judges reads through the session's own " +
        `changes, so it can't count the deep run's reads now: ${String(error?.message || error)} Nothing changed.`,
      SNAPSHOT_UNAVAILABLE
    );
  }
}

/**
 * A Git call of the session's own changes (ownChangeVersions), whose failure is refused with Git's own words, as a
 * snapshot that could not be taken is (ownChangesOf). 23 Dec 2026, the Review reread of d9ca5695/39777aed: a failure
 * was taken for "no own changes", so every file the session edited after reading it in full counted as unread, with no
 * word (the source's Git asked about a connected copy's files refused them as outside its repository).
 * @param {Promise<string>} call
 * @param {string} where the repository, as the person reads it
 */
function ownChangesGit(call, where) {
  return call.catch((error) => {
    throw planError(
      `Vibe64 could not read the session's own changes in ${where} from Git, which judges reads through them, so it ` +
        `can't count the deep run's reads now: ${String(error?.message || error)} Nothing changed.`,
      SNAPSHOT_UNAVAILABLE
    );
  });
}

/** Whether a path of the source is a file now (not a folder, a link or gone). */
const isFileNow = (root, name) => lstat(path.join(root, name)).then((info) => info.isFile(), () => false);

/**
 * A repository's working tree's own change over HEAD (the source's, or a connected copy's: repositoryVersions) for the
 * files asked (`paths`, named in it), as the raw diff of a snapshot commit of the
 * working tree on HEAD would give it (workingTreeSnapshot: HEAD's files as they are now, and each untracked file Git
 * does not ignore), without writing one: each such file now a file whose content differs from HEAD's, with its blob in
 * HEAD (zeros for one HEAD lacks) and its blob now, and every asked file's blob now (`now`). Git calls: HEAD's listing,
 * one hash of the asked files that are there, and one listing of the untracked ones per PATHS_PER_CALL, whatever the
 * working tree's size (23 Dec 2026: a snapshot of a working tree with ~1,300 changed files took 6 to 9 s at every plan
 * command, `git add -A` hashing each of them again; the asked parts' files are hashed instead).
 * @returns {Promise<{ changes: { name: string, before: string, after: string }[], now: Map<string, string> }>}
 */
async function uncommittedChanges(sourceRoot, git, head, paths) {
  const present = [];
  await Promise.all(paths.map(async (name) => {
    if (await isFileNow(sourceRoot, name)) present.push(name);
  }));
  if (!present.length) return { changes: [], now: new Map() };
  // `<mode> <type> <blob>\t<path>` for each of HEAD's files.
  const listed = await git(sourceRoot, ["ls-tree", "-r", "-z", "--full-tree", head]);
  const inHead = new Map();
  for (const entry of listed.split("\0")) {
    const tab = entry.indexOf("\t");
    if (tab < 0) continue;
    const [, type, blob] = entry.slice(0, tab).split(" ");
    if (type === "blob") inHead.set(entry.slice(tab + 1), blob);
  }
  const untracked = present.filter((name) => !inHead.has(name));
  const addable = new Set();
  for (let start = 0; start < untracked.length; start += PATHS_PER_CALL) {
    const listedOthers = await git(sourceRoot, ["--literal-pathspecs", "-c", "core.quotePath=false", "ls-files", "-z", "--others",
      "--exclude-standard", "--", ...untracked.slice(start, start + PATHS_PER_CALL)]);
    for (const name of listedOthers.split("\0")) if (name) addable.add(name);
  }
  const hashed = present.filter((name) => inHead.has(name) || addable.has(name)).sort();
  if (!hashed.length) return { changes: [], now: new Map() };
  const blobs = (await git(sourceRoot, ["hash-object", "--stdin-paths"], { input: hashed.join("\n") + "\n" })).trim().split("\n");
  const now = new Map(hashed.map((name, index) => [name, blobs[index]]));
  const changes = hashed.map((name) => ({ name, before: inHead.get(name) || ZERO_BLOB, after: now.get(name) }))
    .filter((change) => change.before !== change.after);
  return { changes, now };
}

/**
 * The run's files by the repository that holds them: the source's own (`prefix` ""), then each connected copy's, named
 * in the copy (`names`) and from the source's root as the run names them (`../connected/<name>/<file>`, deepRunInventory).
 * A name of no repository is in none: Git is never asked about a file outside the repository it runs in.
 * @returns {{ root: string, prefix: string, names: string[] }[]}
 */
function repositoryFiles(sources, paths) {
  const copies = (sources.connectedRoots || []).map((root) => ({
    root,
    prefix: path.relative(sources.sourceRoot, root).split(path.sep).join("/"),
    names: []
  }));
  const own = { root: sources.sourceRoot, prefix: "", names: [] };
  for (const name of paths) {
    if (!name.startsWith("../")) {
      own.names.push(name);
      continue;
    }
    const copy = copies.find((entry) => name.startsWith(`${entry.prefix}/`));
    if (copy) copy.names.push(name.slice(copy.prefix.length + 1));
  }
  return [own, ...copies];
}

/**
 * Where the files a run reads were before the session's own changes up to their snapshot (`sources.reviewed`,
 * planOwnChanges: the plan's Review and Deslop's, or before it one of the working tree now), for each file that is now as
 * it is in that snapshot: the commits to judge its reads at, as read coverage's `versions`. A file read in full at one
 * of them, and not as it is now, stays read (partCounts); a file the session made is judged at every version
 * (`at: null`), a full read of any counting. The session's own changes are the first-parent line from the snapshot back
 * to the canonical commit as the run started (its record's `ownChangesFrom`; the canonical history the session last saw for a record
 * from before it): the snapshot's own change is what was uncommitted (a pass whose fixes stay uncommitted), and the
 * commits before it the session's own (a pass that commits them, and the commits its Saves made). An Update's commits
 * from main (outsideCommits), and a merge on the line, which brought another branch in, are from outside, so a version of
 * a file before one that changed it never counts (once they are on the line, a file none of them changed is the
 * session's own at every version: an Update leaves the versions before it off the line). An edit since the snapshot,
 * committed or not, leaves the file to be read again. Before a
 * Review and Deslop the snapshot is the working tree itself over HEAD (`own.working`, planOwnChanges): its own change is
 * read for the asked files only (uncommittedChanges), as the snapshot's commit would have it. Three Git calls in all
 * (five with the working tree's), one more once a Save or Update moved the canonical history, whatever the number of
 * files. `own`: the
 * session's own changes already taken (as the plan's Review and Deslop completes it, its snapshot taken again by
 * `sources.reviewedNow`, so the review's own edits count); without it, `sources.reviewed`'s.
 *
 * A connected copy's files are judged in the copy's own repository (repositoryFiles), each version naming it (`root`,
 * as the run names its files): while the source's own changes are its working tree (`own.working`), so are the copy's,
 * through the commits from its canonical commit (`sources.connectedOwnChangesFrom`; its HEAD without one) to its HEAD,
 * and its working tree over that HEAD. The plan's Review and Deslop snapshot holds the source only, so once it is taken
 * a copy's file the session changed is read again. A Git failure is refused (ownChangesGit), never taken for no own
 * changes (23 Dec 2026: the source's Git was asked about the copies' files, refused them, and every own edit counted as
 * unread, in the source as in the copies).
 * @param {string[]} paths the run's files
 * @param {{ ownChangesFrom?: string }} record the run's record
 * @param {{ own?: { commit: string, canonical: string } | null }} [options]
 * @returns {Promise<{ at: string | null, root?: string, files: string[] }[]>}
 */
async function ownChangeVersions(paths, sources, record, { own: given = null } = {}) {
  const own = given || (sources?.reviewed ? await ownChangesOf(sources.reviewed) : null);
  const { commit: reviewed = "", canonical = "" } = own || {};
  if (!COMMIT_ID.test(reviewed) || !COMMIT_ID.test(canonical)) return [];
  const git = sources.git || sourceGit;
  const [source, ...copies] = repositoryFiles(sources, paths);
  const from = COMMIT_ID.test(String(record?.ownChangesFrom || "")) ? record.ownChangesFrom : canonical;
  const versions = source.names.length
    ? await repositoryVersions(git, source.root, "the session's source", source.names,
      { reviewed, from, outside: await outsideCommits(sources, git, from, canonical), working: Boolean(own.working) })
    : [];
  const judged = copies.filter((copy) => copy.names.length);
  if (!own.working || !judged.length) return versions;
  const starts = sources.connectedOwnChangesFrom ? await sources.connectedOwnChangesFrom() : {};
  for (const copy of judged) {
    const where = `the connected copy \`${copy.prefix}\``;
    const head = (await ownChangesGit(git(copy.root, ["rev-parse", "--verify", "HEAD^{commit}"]), where)).trim();
    const start = COMMIT_ID.test(String(starts?.[copy.root] || "")) ? starts[copy.root] : head;
    // Every commit on the copy's line since its canonical commit is the session's own (Save records only the source's;
    // an Update moves the canonical commit past main's), but a merge.
    const found = await repositoryVersions(git, copy.root, where, copy.names, { reviewed: head, from: start, outside: new Set(), working: true });
    for (const version of found) {
      const files = version.files.map((name) => `${copy.prefix}/${name}`);
      versions.push(version.at === null ? { at: null, files } : { at: version.at, root: copy.prefix, files });
    }
  }
  return versions;
}

/**
 * One repository's part of ownChangeVersions, its files named in it: the versions its own changes, from `from` to
 * `reviewed` (commits from `outside` or a merge excepted) and its working tree's over `reviewed` when `working`, left
 * each file at before them.
 * @param {(root: string, args: string[], options?: object) => Promise<string>} git
 * @param {string} root
 * @param {string} where the repository, as the person reads it
 * @param {string[]} paths its files
 * @param {{ reviewed: string, from: string, outside: Set<string>, working: boolean }} line
 * @returns {Promise<{ at: string | null, files: string[] }[]>}
 */
async function repositoryVersions(git, root, where, paths, { reviewed, from, outside, working }) {
  const wanted = new Set(paths);
  // Each commit on the line, oldest first, with each of the run's files it changed against its first parent: Git's raw
  // diff lines, `:<mode> <mode> <blob before> <blob after> <status>\t<path>`.
  const log = await ownChangesGit(git(root, ["-c", "core.quotePath=false", "log", "--first-parent",
    "--diff-merges=first-parent", "--raw", "--no-abbrev", "--no-renames", "--reverse", "--format=%x01%H %P", reviewed, `^${from}`, "--"]), where);
  const changes = new Map();
  let commit = null;
  for (const line of log.split("\n")) {
    if (line.startsWith("\u0001")) {
      const [id, ...parents] = line.slice(1).trim().split(" ");
      commit = { parent: parents[0] || "", outside: parents.length > 1 || outside.has(id) };
    } else if (commit && line.startsWith(":") && line.includes("\t")) {
      const name = line.slice(line.indexOf("\t") + 1);
      const [, , before, after] = line.slice(1, line.indexOf("\t")).split(" ");
      if (wanted.has(name)) changes.set(name, [...changes.get(name) || [], { ...commit, before, after }]);
    }
  }
  // The working tree's own change over HEAD (planOwnChanges before a Review and Deslop: `working`), as the snapshot's
  // commit would give it, last; what each changed file is now, in one call: a file gone now (deleted) has nothing to read.
  const uncommitted = working ? await ownChangesGit(uncommittedChanges(root, git, reviewed, paths), where) : null;
  for (const change of uncommitted?.changes || []) {
    changes.set(change.name, [...changes.get(change.name) || [], { parent: reviewed, outside: false, before: change.before, after: change.after }]);
  }
  const present = [];
  for (const name of changes.keys()) {
    if (uncommitted ? uncommitted.now.has(name) : await isFileNow(root, name)) present.push(name);
  }
  if (!present.length) return [];
  const now = uncommitted
    ? present.map((name) => uncommitted.now.get(name))
    : (await ownChangesGit(git(root, ["hash-object", "--stdin-paths"], { input: present.join("\n") + "\n" }), where)).trim().split("\n");
  // The commits each file was as before an own change, after the line's last change from outside. A file the line
  // added with no change from outside (the session made it, untracked or committed since its own changes started) is
  // the session's own at every version: a read of it in full at any of them counts, whatever its line count now, but a
  // read that saw it empty only while it is empty now (read coverage's `at: null`, anyVersionCoverage). So is, once
  // commits from outside are on the line, a file none of them changed: an Update rebuilds the session's line on main's
  // commits, its own commits since its saved version now uncommitted, and the versions the run's reads saw are on the
  // line no more. A commit from outside cuts the versions of the files it changed only, from the same log, with no Git
  // call more. 24 Dec 2026, a pass session's Part 87 tick after hot patch 7 ("86 of 3945 file(s) not read in full"):
  // after an Update onto main, files main never changed, read in full and then edited in the session's own commits,
  // counted as unread.
  const versions = new Map();
  const ownFiles = [];
  present.forEach((name, index) => {
    const list = changes.get(name);
    if (list.at(-1).after !== now[index]) return;
    if (!list.some((entry) => entry.outside) && (outside.size || /^0+$/u.test(list[0].before))) {
      ownFiles.push(name);
      return;
    }
    for (const change of list.slice(list.findLastIndex((entry) => entry.outside) + 1)) {
      if (!change.parent || /^0+$/u.test(change.before)) continue;
      versions.set(change.parent, [...versions.get(change.parent) || [], name]);
    }
  });
  return [...[...versions].map(([at, files]) => ({ at, files })), ...ownFiles.length ? [{ at: null, files: ownFiles }] : []];
}

/**
 * Each part's counts, as the plan shows them, and the read coverage they come from: a file counts once read in full,
 * as it is in the working tree, by the session's agent or a helper whose brief carries the run's request, since the
 * run started, or as it was before the session's own reviewed changes changed it (ownChangeVersions); a
 * file no longer in the working tree (the run deleted it) needs no read.
 */
async function partCounts(plan, files, record, coverage, sources, { own = null } = {}) {
  const all = [...new Set(plan.parts.flatMap((part) => files.get(part)))];
  const paths = [...new Set(all.map((entry) => parseRangeEntry(entry)?.path ?? entry))];
  // One read coverage query: the files as they are now, and where the session's own reviewed changes left them before.
  const versions = await ownChangeVersions(paths, sources, record, { own });
  const covered = await coverage.read({ files: paths, since: runWindow(record), agents: { briefIncludes: record.request }, versions });
  const kept = new Set((covered.versions || []).flatMap((version) => version.files)
    .filter((file) => file.status === "full").map((file) => file.path));
  // A file kept read counts as read in full now: each of its lines, each of its ranges.
  const byPath = new Map(covered.files.map((file) => [file.path,
    kept.has(file.path) ? { ...file, status: "full", linesRead: [[1, file.lines]] } : file]));
  // The run's changed ranges, followed from where they were at its start to where they are now.
  const maps = new Map();
  if (record.startCommit && sources) {
    const asked = new Set(paths);
    const changed = [...new Set(record.inventory.map((entry) => parseRangeEntry(entry)?.path).filter((file) => file && asked.has(file)))];
    const followed = await lineMaps(sources.sourceRoot, sources.git || sourceGit, record.startCommit,
      changed.filter((file) => byPath.get(file)?.exists));
    for (const [file, map] of followed) maps.set(file, map);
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
    // A range whose lines the run deleted has nothing left to read. A file no read reached has no line count: its range
    // is cut at nothing, so it needs a read.
    const end = Math.min(map ? map(range.end, "end") : range.end, file.lines ?? Infinity);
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

// The shape of the counts a record keeps (`counts.v`), by file since 23 Dec 2026. Counts an earlier release kept, under
// its key, are only shown while every part is worked out again (deepRunStatus's `early`), never judged by.
const COUNTS_VERSION = 2;

/** The files the parts name, as paths (a range's file): what their counts read in the working tree. */
const partPaths = (plan, files) =>
  [...new Set(plan.parts.flatMap((part) => files.get(part)).map((entry) => parseRangeEntry(entry)?.path ?? entry))];

/** A file's stat as an edit, a replacement or a removal moves it: "gone" for none. */
async function statLine(root, name) {
  const info = await lstat(path.join(root, name), { bigint: true }).catch(() => null);
  return info ? `${info.size}:${info.mtimeNs}:${info.ctimeNs}:${info.ino}:${info.mode}` : "gone";
}

/**
 * What a deep run's kept counts are worked out from, read with no file hashed, no coverage index parsed and one Git
 * call: the source's HEAD (`head`); each of the run's files' stat (`files`, which an edit, a new file or a removal
 * moves); the session's own changes as its record names them (`own`: what they are judged through, `reviewKey`, the
 * plan's Review and Deslop snapshot and the canonical history; where they start, the run's `ownChangesFrom`; and the
 * commits Save recorded as the session's, `savedCommits`); and where the coverage's reads stand (`generation`: one stat
 * a transcript). null where it can't be known: a caller whose own changes have no key, a coverage with no generation.
 * 23 Dec 2026: the key was a `git status` of the whole source, which hashes each changed file again (2.5 to 5 s with
 * ~1,300 changed files), and moved at any edit anywhere, so every part was worked out again.
 * @param {DeepRunSources} sources
 * @param {{ generation?: Function }} coverage
 * @param {object} record the run's record
 * @param {string[]} paths the run's files (partPaths)
 * @returns {Promise<{ head: string, own: { key: string, from: string, saved: string[] }, connected: Record<string, string>,
 *   generation: string, files: Record<string, string> } | null>}
 */
async function sourceState(sources, coverage, record, paths) {
  if ((sources.reviewed && !sources.reviewKey) || !coverage.generation) return null;
  const git = sources.git || sourceGit;
  const head = (await git(sources.sourceRoot, ["rev-parse", "--verify", "--quiet", "HEAD^{commit}"]).catch(() => "")).trim();
  const saved = sources.savedCommits ? [...await sources.savedCommits()].sort() : [];
  const own = { key: String(sources.reviewKey ? await sources.reviewKey() : ""), from: String(record.ownChangesFrom || ""), saved };
  const stats = await Promise.all(paths.map((name) => statLine(sources.sourceRoot, name)));
  const generation = sha256Hex(await coverage.generation());
  const connected = await connectedState(sources, git, paths);
  return { head, own, connected, generation, files: Object.fromEntries(paths.map((name, index) => [name, stats[index]])) };
}

/**
 * Each connected copy the run's files are in, by its name from the source's root (`../connected/<name>`): its HEAD and
 * where its own changes start, which a commit or a Save in the copy moves with no stat of its files moved
 * (ownChangeVersions judges a copy's files through them). One Git call a copy that holds some of them.
 * @returns {Promise<Record<string, string>>}
 */
async function connectedState(sources, git, paths) {
  const copies = repositoryFiles(sources, paths).slice(1).filter((copy) => copy.names.length);
  if (!copies.length) return {};
  const starts = sources.connectedOwnChangesFrom ? await sources.connectedOwnChangesFrom() : {};
  const state = {};
  for (const copy of copies) {
    // A HEAD Git can't name is a state no count was kept for; judging the copy's own changes says why (ownChangesGit).
    const head = (await git(copy.root, ["rev-parse", "--verify", "--quiet", "HEAD^{commit}"]).catch(() => "")).trim();
    state[copy.prefix] = `${head}\0${String(starts?.[copy.root] || "")}`;
  }
  return state;
}

/** The connected copies whose state (connectedState) is not as the kept counts' (an earlier count kept none). */
const copiesMoved = (before, now) => [...new Set([...Object.keys(before || {}), ...Object.keys(now || {})])]
  .filter((prefix) => before?.[prefix] !== now?.[prefix]);

/** Whether two own changes (sourceState's `own`) are the same. */
const sameOwn = (a, b) => a?.key === b?.key && a?.from === b?.from && JSON.stringify(a?.saved) === JSON.stringify(b?.saved);

/** Whether nothing a record's kept counts were worked out from moved: every part's counts hold as they are. */
function holdsWhole(counts, state) {
  const names = Object.keys(state.files);
  return counts?.v === COUNTS_VERSION && counts.head === state.head && sameOwn(counts.own, state.own) &&
    !copiesMoved(counts.connected, state.connected).length && counts.generation === state.generation &&
    Object.keys(counts.files || {}).length === names.length &&
    names.every((name) => counts.files[name] === state.files[name]) && !counts.parts?.some((part) => part.stale);
}

/** The NUL-separated names a Git command lists, or null when it fails. */
const listedNames = (git, root, args) => git(root, args).then((out) => out.split("\0").filter(Boolean), () => null);

/**
 * The files whose counts a move of HEAD (`from` to `to`) can change, or null when that can't be told. A file the commits
 * between changed is one, unless HEAD only went forward through commits of the session's own that changed it once, to
 * what the working tree still holds: the counts judge such a file as they did before the commit, the same change now
 * committed rather than not (ownChangeVersions: the commit's parent, as the working tree's change had HEAD). A merge's
 * files, a file changed twice, one still changed after the commit, and every file when HEAD went anywhere but forward
 * are worked out again. 23 Dec 2026, hot patch 3 under a Master pass's load: a commit of the working tree's ~1,300
 * changes listed files in every part, and plan reads counted every part again, 78 s.
 * @param {(root: string, args: string[]) => Promise<string>} git
 * @param {string} root
 * @param {Set<string>} paths the run's files
 * @returns {Promise<Set<string> | null>}
 */
async function filesHeadMoved(git, root, from, to, paths) {
  const forward = await git(root, ["merge-base", "--is-ancestor", from, to]).then(() => true, () => false);
  if (!forward) {
    const changed = await listedNames(git, root, ["-c", "core.quotePath=false", "diff", "--name-only", "-z", "--no-renames", from, to, "--"]);
    return changed && new Set(changed.filter((name) => paths.has(name)));
  }
  // Each commit HEAD went forward through, with each file it changed against its first parent.
  const log = await git(root, ["-c", "core.quotePath=false", "log", "--first-parent", "--diff-merges=first-parent", "--raw",
    "--no-abbrev", "--no-renames", "--format=%x01%P", to, `^${from}`, "--"]).catch(() => null);
  if (log === null) return null;
  const changes = new Map();
  let merge = false;
  for (const line of log.split("\n")) {
    if (line.startsWith("\u0001")) merge = line.slice(1).trim().split(" ").length > 1;
    else if (line.startsWith(":") && line.includes("\t")) {
      const name = line.slice(line.indexOf("\t") + 1);
      if (paths.has(name)) changes.set(name, merge ? Infinity : (changes.get(name) || 0) + 1);
    }
  }
  const moved = new Set(changes.keys());
  const once = [...moved].filter((name) => changes.get(name) === 1);
  // Which of them the working tree still changes from the new HEAD: after a commit Git's index has their stat, so this
  // hashes none of them again.
  const still = new Set();
  for (let start = 0; start < once.length; start += PATHS_PER_CALL) {
    const listed = await listedNames(git, root, ["--literal-pathspecs", "-c", "core.quotePath=false", "diff", "--name-only", "-z",
      "--no-renames", to, "--", ...once.slice(start, start + PATHS_PER_CALL)]);
    if (listed === null) return moved;
    for (const name of listed) still.add(name);
  }
  for (const name of once) if (!still.has(name)) moved.delete(name);
  return moved;
}

/**
 * The files whose counts a move of the session's own changes can change (sourceState's `own`), or null when every file's
 * can. A Save or an Update moves the canonical history (reviewKey's second field, afterPlanBase's planReviewKey), and a
 * Save records commits as the session's: a commit's files move only where that turns it from the session's own to from
 * outside or back (outsideCommits: on the canonical history since the run started and no Save of the session's), so a
 * Save of the session's own commits moves none. A new Review and Deslop snapshot, or the run's own changes starting
 * elsewhere, is null.
 */
async function filesOwnMoved(git, root, before, now) {
  if (typeof before?.key !== "string" || before.from !== now.from) return null;
  const [review, canonical] = before.key.split("\0");
  const [reviewNow, canonicalNow] = now.key.split("\0");
  if (review !== reviewNow) return null;
  const savedBefore = new Set(Array.isArray(before.saved) ? before.saved : []);
  const savedNow = new Set(now.saved);
  const moved = new Set();
  // The commits whose side the canonical history's move already judged.
  const judged = new Set();
  // Each listed commit's files, where `turned(id)` says its side changed.
  const touched = async (args, turned) => {
    const log = await git(root, ["-c", "core.quotePath=false", "log", "--format=%x01%H", "--name-only", "--no-renames",
      "--diff-merges=first-parent", ...args, "--"]).catch(() => null);
    if (log === null) return false;
    let counts = false;
    for (const line of log.split("\n")) {
      if (line.startsWith("\u0001")) {
        const id = line.slice(1).trim();
        judged.add(id);
        counts = turned(id);
      }
      else if (counts && line) moved.add(line);
    }
    return true;
  };
  if (canonical !== canonicalNow) {
    if (!COMMIT_ID.test(String(canonical)) || !COMMIT_ID.test(String(canonicalNow))) return null;
    // Now on the canonical history: from outside unless saved. No longer on it: the session's own again.
    if (!await touched([canonicalNow, `^${canonical}`], (id) => !savedNow.has(id))) return null;
    if (!await touched([canonical, `^${canonicalNow}`], (id) => !savedBefore.has(id))) return null;
  }
  const turned = [...[...savedNow].filter((id) => !savedBefore.has(id)), ...[...savedBefore].filter((id) => !savedNow.has(id))]
    .filter((id) => COMMIT_ID.test(id) && !judged.has(id));
  if (turned.length && !await touched(["--no-walk", ...turned], () => true)) return null;
  return moved;
}

/**
 * The parts whose kept counts still hold, by their files (acceptanceKey), and the reads (a readsStamp) they hold for. A
 * part is worked out again only when one of its files moved: its stat changed (an edit, a new file, a removal), a move
 * of HEAD since the counts can change it (filesHeadMoved), a Save or an Update changed which commits are the session's
 * own for it (filesOwnMoved), or reads came in for it (readsSince); or when the record keeps its counts as stale (a
 * tick moved past them without working them out). Every part is, with the reads taken before its counts are worked out
 * (so the reads they keep for are never later than those they saw), only when no kept count can hold (`again`, its
 * reason): a new Review and Deslop snapshot (`own`), counts of an earlier release (`version`), or reads since that
 * can't be told (`reads`: the index dropped its oldest, a brief from the read log or an engine Vibe64 can't measure
 * changed). 23 Dec 2026: a Master pass of 150 parts over a working tree with ~1,300 changed files worked every part out
 * again at each plan read and tick, any edit anywhere moving the key, 6 to 13 s of counts each.
 * @param {{ parts: object[] }} plan
 * @param {Map<object, string[]>} files each part's files (partFiles)
 * @param {object} record the run's record
 * @param {Awaited<ReturnType<typeof sourceState>>} state
 * @param {{ readsSince?: Function, readsStamp?: Function }} coverage
 * @param {DeepRunSources} sources
 * @returns {Promise<{ kept: Map<string, object>, reads: string | null, again?: string, moved: number }>}
 */
async function keptParts(plan, files, record, state, coverage, sources) {
  if (!state) return { kept: new Map(), reads: null, moved: 0 };
  const counts = record.counts;
  const git = sources.git || sourceGit;
  const again = async (why) => ({ kept: new Map(), reads: coverage.readsStamp ? await coverage.readsStamp() : null, again: why, moved: 0 });
  if (counts?.v !== COUNTS_VERSION || !Array.isArray(counts.parts) || !counts.reads) return again("version");
  const moved = new Set(Object.keys(state.files).filter((name) => counts.files?.[name] !== state.files[name]));
  if (!sameOwn(counts.own, state.own)) {
    const own = await filesOwnMoved(git, sources.sourceRoot, counts.own, state.own);
    if (!own) return again("own");
    for (const name of own) moved.add(name);
  }
  // A connected copy whose HEAD or own changes' start moved: each of its files is worked out again.
  for (const prefix of copiesMoved(counts.connected, state.connected)) {
    for (const name of Object.keys(state.files)) if (name.startsWith(`${prefix}/`)) moved.add(name);
  }
  if (counts.head !== state.head) {
    if (!COMMIT_ID.test(String(counts.head || "")) || !COMMIT_ID.test(state.head)) return again("head");
    const changed = await filesHeadMoved(git, sources.sourceRoot, counts.head, state.head, new Set(Object.keys(state.files)));
    if (changed === null) return again("head");
    for (const name of changed) moved.add(name);
  }
  let reads = counts.reads;
  if (counts.generation !== state.generation) {
    const since = coverage.readsSince ? await coverage.readsSince(counts.reads) : null;
    if (!since) return again("reads");
    for (const name of since.files) moved.add(name);
    reads = since.reads;
  }
  const all = new Map(counts.parts.map((part) => [part.key, part]));
  const kept = new Map();
  for (const part of plan.parts) {
    const list = files.get(part);
    const key = acceptanceKey(list);
    if (all.has(key) && !all.get(key).stale && !list.some((entry) => moved.has(parseRangeEntry(entry)?.path ?? entry))) {
      kept.set(key, all.get(key));
    }
  }
  return { kept, reads, moved: moved.size };
}

/** A kept part's counts, under the part as the plan names it now, with the person's acceptance as the record has it. */
const keptAs = (part, counted, record) => ({
  ...counted,
  item: part.item,
  title: part.title,
  mark: part.mark,
  accepted: record.accepted.find((entry) => entry.key === counted.key) || null
});

/**
 * The asked parts' counts (partCounts), judged through the session's own changes `own` where given (the snapshot taken
 * again as the plan's Review and Deslop completes it), else through `sources.reviewed`'s (ownChangesOf).
 */
async function askedCounts(plan, asked, files, record, coverage, sources, own, stages) {
  if (!asked.length) return { parts: [], covered: null };
  const judged = own ?? (sources.reviewed ? await stages.time("snapshot", () => ownChangesOf(sources.reviewed)) : null);
  return stages.time("counts", () => partCounts({ ...plan, parts: asked }, files, record, coverage, sources, { own: judged }));
}

/** The plan's identity for its kept counts: its text, which says its parts and their marks. */
const planKey = (text) => sha256Hex("vibe64-deep-run-plan-v1\0" + text);

/** A part's counts as the plan view and the record keep them: the first 50 files without a read. */
const keptPart = (part) => ({ ...part, missingFiles: part.missingFiles.slice(0, 50) });

/** The counts a record keeps, with the state they were worked out against (sourceState) and the reads they saw. */
const keptCounts = (text, state, reads, unmeasured, parts) => ({ v: COUNTS_VERSION, plan: planKey(text), head: state.head,
  own: state.own, connected: state.connected, generation: state.generation, reads, files: state.files, unmeasured, parts: parts.map(keptPart) });

/**
 * The counts a record last kept, for every part of the plan as it names them now (keptAs), while they are worked out
 * again: null unless each part has some.
 */
function lastCounts(plan, files, record) {
  const all = new Map((Array.isArray(record.counts?.parts) ? record.counts.parts : []).map((part) => [part.key, part]));
  const parts = plan.parts.map((part) => all.get(acceptanceKey(files.get(part))));
  return parts.length && parts.every(Boolean)
    ? { unmeasured: record.counts.unmeasured || [], parts: plan.parts.map((part, index) => keptPart(keptAs(part, parts[index], record))) }
    : null;
}

/** Why Vibe64 has no reads to go on, when it has none: an engine it cannot measure, or no transcript found. */
function unmeasuredReason(covered) {
  if (covered.unmeasured?.length) {
    return ` Vibe64 cannot measure what ${covered.unmeasured.join(" and ")} reads, so it cannot prove any read in this conversation.`;
  }
  return covered.transcripts.main + covered.transcripts.helpers ? "" : " Vibe64 found no transcript of this conversation to measure.";
}

// When a file read in full needs reading again, as the refusal of a tick and the plan command's help both say it
// (agentPlanCommand.js): the session's own changes keep it read (ownChangeVersions), changes from outside don't.
const OWN_CHANGES_RULE = "A file read in full stays read through the session's own changes, committed or not. It needs a " +
  "new read only after a change from outside (main's commits an Update or Save brought in, a merge) or an edit made after " +
  "Vibe64's last snapshot.";

// How the AI asks the person to accept a part as it is (unreadRefusal), and how Vibe64 finds that question again.
const ACCEPT_QUESTION_FORM = "`[1] Accept “<the part's title>” as it is? <why it can't be read in full>`";
const ACCEPT_QUESTION = /^Accept\s+[“"]([^”"]+)[”"]\s+as it is\?\s*(.*)$/iu;
// Any question asking to accept parts as they are, titled as these forms ask or not (“Accept Part 2: client as it is?”):
// isAcceptQuestion, the one test of an accept question, the person's acts' (personActs.js) included.
const ANY_ACCEPT_QUESTION = /^Accept\b.*?\bas\s+(?:it\s+is|they\s+are)\?/iu;
// Several parts in one question: “Accept these parts as they are? “A”, “B” and “C” <why>”.
const ACCEPT_LIST_FORM = "`[1] Accept these parts as they are? “<a part's title>”, “<another's>” <why they can't be read in full>`";
const ACCEPT_LIST_QUESTION = /^Accept these parts as they are\?\s*(.*)$/iu;
// One listed title, after the list's start or a comma or "and".
const LISTED_TITLE = /^\s*(?:,\s*)?(?:and\s+)?[“"]([^”"]+)[”"]/iu;
// The person's own words naming parts: “accept “A” and “B” as they are”, then their reason.
const OWN_WORDS = /^accept\s+([“"].*?[”"])\s+as\s+(?:it\s+is|they\s+are)\b[\s,.:;!\u2013\u2014-]*(.*)$/isu;
// Own words meant so, whether or not they name parts as OWN_WORDS reads them: “accept Part 1 as it is”.
const OWN_WORDS_MEANT = /^accept\b.*?\bas\s+(?:it\s+is|they\s+are)\b/isu;
// The person's yes: their answer starts with yes or accept; anything after it is their reason.
const YES = /^(?:yes|accept(?:ed)?(?: it)?(?: as it is)?)\b/iu;
const ACCEPT_ANSWER = new RegExp(`${YES.source}[\\s,.:;!\\u2013\\u2014-]*(.*)$`, "iu");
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
      `last (Read, or cat, nl -ba or sed -n ranges that join up); grep, rg, head and searches never count. ${OWN_CHANGES_RULE} ` +
      "A part too big to read is split into smaller parts, never searched. Only " +
      `the person can accept a part as it is: ask them in your reply, as a numbered question, ${ACCEPT_QUESTION_FORM}, ` +
      `or for several parts at once ${ACCEPT_LIST_FORM}; ` +
      "their own answer decides, and Vibe64 records their yes as the part's acceptance. Nothing changed.",
    "vibe64_deep_run_unread",
    { parts: parts.map((part) => ({ title: part.title, missing: part.missingFiles.slice(0, 50) })) }
  );
}

/**
 * @typedef {object} DeepRunSources
 * @property {string} sourceRoot the session's source
 * @property {string[]} connectedRoots its connected copies
 * @property {() => Record<string, string> | Promise<Record<string, string>>} [connectedOwnChangesFrom] each connected
 *   copy's canonical commit, by its root, where the session's own changes in it start (ownChangeVersions); without it,
 *   or for a copy it names none, a copy's own changes are its working tree's over its HEAD
 * @property {() => Promise<{ main: string[], helpers: string[], unmeasured?: string[] }>} transcripts the session
 *   agent's transcripts, its helper agents', and the engines in use whose reads Vibe64 cannot measure
 * @property {string} [requestText] what the person asked for in the running request
 * @property {string[]} [requestTexts] the running request's texts one by one (its message, as shown and as sent, and each
 *   steering), which a Master pass's run log entry must equal one of; requestText alone when not given
 * @property {(request: string, scope: object) => Promise<string[]>} [leavesOut] the files the run's pass leaves out of its
 *   inventory (deepRunSources' deepRunLeavesOut: a Review run's declared test files)
 * @property {(request: string, scope: object) => Promise<object>} [changes] a run since a commit's changed ranges, as
 *   Genesis lists them (deepRunSources' deepRunChanges)
 * @property {() => Promise<{ commit: string, canonical: string, working?: true }>} [reviewed]
 *   the snapshot of the session's own changes (the plan's Review and Deslop's, or before it HEAD with the working tree
 *   as it is now, `working`), and the canonical history the session last saw: the session's own changes run between
 *   them (afterPlanBase's planOwnChanges, asked once per check)
 * @property {() => string | Promise<string>} [ownChangesStart] the canonical commit the session's record names now,
 *   where a deep run starting now has the session's own changes start (its record's `ownChangesFrom`)
 * @property {() => Promise<string[]>} [savedCommits] the commits Save recorded as the session's own (vibe64-core's
 *   sessionSavedCommits): on the canonical history since the run started, every other commit is from outside
 * @property {() => Promise<{ state: string, request?: string, passes?: { seenThrough?: { id: string } | null }[] }>} [runLog]
 *   Genesis's Master pass run status (deepRunSources'), asked only for a run since a commit the request does not name
 * @property {() => Promise<{ commit: string, canonical: string }>} [reviewedNow] as `reviewed`, with the plan's Review
 *   and Deslop snapshot taken again now, recording nothing (afterPlanBase's retakePlanReviewCommit): asked as that review
 *   completes the plan
 * @property {(commit: string) => Promise<void>} [keepReviewed] records `reviewedNow`'s snapshot as the review's marker
 *   once the complete it was taken for is accepted (afterPlanBase's keepPlanReviewCommit)
 * @property {() => string | Promise<string>} [reviewKey] what `reviewed` judges through, as the session's record names
 *   it with no Git call (afterPlanBase's planReviewKey): with it, a caller that gives `reviewed` has its counts kept
 *   (sourceState); without it, they are worked out at every read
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
 *   sources: () => Promise<DeepRunSources>, stages?: typeof NO_STAGES }} change sources: read only for a deep run's
 *   plan; stages: the plan command's
 * @returns {Promise<object | null>}
 */
async function gateDeepRunChange({ operation, current, nextText, directory, sources: loadSources, stages = NO_STAGES }) {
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
  const sources = await stages.time("deepRunSources", loadSources);
  const coverage = runCoverage(sources, directory);
  let record = operation === "new" ? null : await readRecord(directory);
  if (record && record.request !== next.request) record = null;
  record ||= await startRecord(next, sources, coverage);
  const files = await partFiles(next, record, sources);
  // The marks before this change, by part: a part the change makes, or reshapes, starts unticked.
  const marks = new Map((before?.parts || []).map((part) => [partKey(part), part.mark]));
  const risesNow = (part) => part.mark > (marks.get(partKey(part)) ?? 0);
  // Completing the plan judges every part afresh. A new plan or a change works out the parts it ticks, and any part
  // whose counts the record does not keep for its files and their reads as they are now (keptParts), and keeps them all
  // for the plan as changed.
  const state = operation === "complete" ? null
    : await stages.time("deepRunKey", () => sourceState(sources, coverage, record, partPaths(next, files)));
  const held = state ? await stages.time("coverageIndex", () => keptParts(next, files, record, state, coverage, sources)) : { kept: new Map(), reads: null };
  const { kept } = held;
  // A tick judges the parts it raises, and works out a part with no counts kept at all (a new run's first counts); a
  // part whose kept counts moved is left to the next view, kept as stale (23 Dec 2026, hot patch 3 under a Master pass's
  // load: a tick worked out every part the helpers' edits, reads and commits had moved).
  const keptBefore = new Map((Array.isArray(record.counts?.parts) ? record.counts.parts : []).map((part) => [part.key, part]));
  const asked = next.parts.filter((part) => operation === "complete" || risesNow(part) ||
    !kept.has(acceptanceKey(files.get(part))) && !keptBefore.has(acceptanceKey(files.get(part))));
  stages.note?.("deepRunCounts", countsNote(held, asked, next.parts.length));
  // Completing it as its Review and Deslop does: the snapshot taken again, so the review's own edits count.
  const retaken = operation === "complete" && asked.length > 0 && sources.reviewedNow ? await ownChangesOf(sources.reviewedNow) : null;
  const { parts: worked, covered } = await askedCounts(next, asked, files, record, coverage, sources, retaken, stages);
  const byPart = new Map(asked.map((part, index) => [part, worked[index]]));
  const counts = next.parts.map((part) => {
    const key = acceptanceKey(files.get(part));
    return byPart.get(part) || keptAs(part, kept.get(key) || { ...keptBefore.get(key), stale: true }, record);
  });
  const rising = counts.filter((part, index) => risesNow(next.parts[index]));
  const refused = (operation === "complete" ? counts : rising).filter((part) => part.missing && !part.accepted);
  if (refused.length) throw unreadRefusal(refused, covered);
  // The complete is accepted: the snapshot it was judged against is the review's marker now. A refused one changed nothing.
  if (retaken?.commit && sources.keepReviewed) await sources.keepReviewed(retaken.commit);
  if (state) record.counts = keptCounts(nextText, state, held.reads, covered?.unmeasured ?? record.counts?.unmeasured ?? [], counts);
  return record;
}

/**
 * What a command's count works out, for its slow log line (planCommandStages.js `note`): the parts it asks and of how
 * many, the files that moved since the kept counts, and why every part is worked out again, where it is (keptParts).
 */
const countsNote = (held, asked, of) => ({ parts: asked.length, of, moved: held.moved ?? 0, ...(held.again ? { again: held.again } : {}) });

// How long a view waits for a count before it answers with the last counts kept, refreshing: a plan command over 2 s is
// a slow one (agentSessionCommand.js loggedPlanCommand).
const REFRESHING_AFTER_MS = 2_000;

/**
 * A count (`count`, timed as one `counts` stage), or, once it took `afterMs` (REFRESHING_AFTER_MS), `answer()` and then
 * the count, untimed: what it does after the answer is no longer the command's.
 * @template T
 * @param {() => Promise<T>} count
 * @param {typeof NO_STAGES} stages
 * @param {() => void} answer
 * @returns {Promise<T>}
 */
async function countOrAnswer(count, stages, answer, afterMs = REFRESHING_AFTER_MS) {
  const counting = count();
  const late = Symbol("the count took longer");
  let timer;
  const waited = new Promise((resolve) => {
    timer = setTimeout(() => resolve(late), afterMs);
  });
  const first = await stages.time("counts", () => Promise.race([counting, waited])).finally(() => clearTimeout(timer));
  if (first !== late) return first;
  answer();
  return counting;
}

/**
 * The deep run's counts for the plan view and the agent's read, after reading the transcripts; null for a plan that is
 * no deep run. Counts are kept in the record with what they were worked out from (sourceState, and the plan's text):
 * while nothing of it moved they are returned with no coverage query, and otherwise only the parts whose files moved
 * are worked out again (keptParts); the record is written only when it changed. A caller that gives `early` has it
 * called, once any count took REFRESHING_AFTER_MS and the record keeps counts for every part, with those counts, marked
 * `refreshing`, while the count goes on: no reader waits on it (23 Dec 2026: after an editor restart, a 152-part run's
 * first plan read counted for 94 s, and the reads that joined it waited 40 to 55 s; under a Master pass's load, after
 * hot patch 3, a count of the parts a commit and reads moved took 78 s, and joined reads waited 25 to 70 s).
 * @param {{ text: string }} current
 * @param {string} directory
 * @param {() => Promise<DeepRunSources>} loadSources
 * @param {{ save?: Function, stages?: typeof NO_STAGES, early?: (status: object) => void, refreshAfterMs?: number }}
 *   [options] early: given the last counts once, as the answer to show now; the count's own stages are no longer timed
 *   after it. refreshAfterMs: how long a count runs before that (REFRESHING_AFTER_MS)
 */
async function deepRunStatus(current, directory, loadSources, { save = (write) => write(), stages = NO_STAGES, early = null,
  refreshAfterMs = REFRESHING_AFTER_MS } = {}) {
  const plan = parseDeepRunPlan(current.text);
  if (!plan.request || !plan.scope) return null;
  const sources = await stages.time("deepRunSources", loadSources);
  const coverage = runCoverage(sources, directory);
  const loaded = await readRecord(directory);
  // The record as it was read: a caller that saves later writes only over this one (save's second argument).
  const onDisk = loaded && JSON.stringify(loaded);
  let record = loaded && loaded.request === plan.request ? loaded : null;
  const stored = record && JSON.stringify(record);
  if (!record) {
    try {
      record = await startRecord(plan, sources, coverage);
    } catch (error) {
      return { request: plan.request, problem: error.message };
    }
  }
  const saveChanged = () => JSON.stringify(record) === stored ? null : save(() => writeRecord(directory, record), onDisk);
  const status = (counts, extra = {}) => ({
    request: plan.request,
    scope: record.scope,
    startedAt: record.startedAt,
    inventory: record.inventory.length,
    unmeasured: counts.unmeasured,
    parts: counts.parts,
    ...extra
  });
  // Nothing moved since the counts kept for this plan text: they are the answer, read without the parts' files.
  const kept = record.counts?.v === COUNTS_VERSION && record.counts.plan === planKey(current.text) ? record.counts : null;
  let state = kept ? await stages.time("deepRunKey", () => sourceState(sources, coverage, record, Object.keys(kept.files || {}))) : null;
  if (kept && state && holdsWhole(kept, state)) {
    const parts = kept.parts.map((part) => ({ ...part, accepted: record.accepted.find((entry) => entry.key === part.key) || null }));
    return status({ unmeasured: kept.unmeasured || [], parts });
  }
  let files;
  try {
    files = await partFiles(plan, record, sources);
  } catch (error) {
    await saveChanged();
    return { request: plan.request, scope: record.scope, inventory: record.inventory.length, problem: error.message, parts: [] };
  }
  const paths = partPaths(plan, files);
  if (!state || Object.keys(state.files).length !== paths.length || paths.some((name) => !(name in state.files))) {
    state = await stages.time("deepRunKey", () => sourceState(sources, coverage, record, paths));
  }
  // Only the parts whose kept counts no longer hold are worked out again (keptParts).
  const held = await stages.time("coverageIndex", () => keptParts(plan, files, record, state, coverage, sources));
  const asked = plan.parts.filter((part) => !held.kept.has(acceptanceKey(files.get(part))));
  stages.note?.("deepRunCounts", countsNote(held, asked, plan.parts.length));
  // Any count that takes REFRESHING_AFTER_MS answers with the last counts while it goes on, whatever moved its parts
  // (23 Dec 2026, hot patch 3 under a Master pass's load: a count of the parts a commit and the helpers' reads moved
  // took 78 s, and the plan reads that joined it waited 25 to 70 s, as only a count of every part answered early).
  const last = early && asked.length ? lastCounts(plan, files, record) : null;
  let worked;
  try {
    worked = last ? await countOrAnswer(() => askedCounts(plan, asked, files, record, coverage, sources, null, NO_STAGES), stages,
      () => early(status(last, { refreshing: true })), refreshAfterMs)
      : await askedCounts(plan, asked, files, record, coverage, sources, null, stages);
  } catch (error) {
    if (error?.code !== SNAPSHOT_UNAVAILABLE) throw error;
    // The counts are unavailable, saying why; the rest of the plan view stands.
    await saveChanged();
    return { request: plan.request, scope: record.scope, inventory: record.inventory.length, problem: error.message, parts: [] };
  }
  const byPart = new Map(asked.map((part, index) => [part, worked.parts[index]]));
  const parts = plan.parts.map((part) => byPart.get(part) || keptAs(part, held.kept.get(acceptanceKey(files.get(part))), record));
  const counts = { unmeasured: worked.covered?.unmeasured ?? record.counts?.unmeasured ?? [], parts: parts.map(keptPart) };
  if (state) record.counts = keptCounts(current.text, state, held.reads, counts.unmeasured, parts);
  await saveChanged();
  return status(counts);
}

/** Whether a numbered question's label asks to accept parts as they are, in an accept question's form or not. */
const isAcceptQuestion = (label) => ANY_ACCEPT_QUESTION.test(String(label || "").trim());

/** Whether an answer to one question says yes: it starts with yes or accept, whatever follows. */
const saysYes = (answer) => YES.test(String(answer || ""));

/**
 * Each numbered question's answer, by its number: the person's `[N] …` lines, or, where the AI asked one question, the
 * whole answer.
 * @param {{ number: number | string }[]} questions
 * @param {string} answer
 * @returns {Map<number, string>}
 */
function numberedAnswers(questions, answer) {
  const answers = new Map(String(answer || "").split(/\r?\n/u).map((line) => ANSWER_LINE.exec(line)).filter(Boolean)
    .map(([, number, value]) => [Number(number), value.trim()]));
  if (!answers.size && questions.length === 1) answers.set(Number(questions[0].number), String(answer || "").trim());
  return answers;
}

/** Whether a message may answer yes to an accept question at all, read before anything else is (partsAcceptedByAnswer). */
const answerMayAccept = (answer) => String(answer || "").split(/\r?\n/u)
  .some((line) => ACCEPT_ANSWER.test(line.replace(ANSWER_LINE, "$2").trim()));

/** The titles a text lists first (“A”, “B” and “C”), and its words after them. */
function listedTitles(text) {
  const titles = [];
  let rest = String(text || "");
  for (let found = LISTED_TITLE.exec(rest); found; found = LISTED_TITLE.exec(rest)) {
    titles.push(found[1].trim());
    rest = rest.slice(found[0].length);
  }
  return { titles, rest: rest.replace(/^[\s,.:;!–—-]+/u, "").trim() };
}

/**
 * The parts the person's own message names to accept, with no question before it (“accept “A” and “B” as they are”,
 * then their reason), or null for a message that names none.
 * @param {string} answer
 */
function partsNamedInWords(answer) {
  const named = OWN_WORDS.exec(String(answer || "").trim());
  const listed = named && listedTitles(named[1]);
  if (!listed?.titles.length || listed.rest) return null;
  return { titles: listed.titles, reason: named[2].trim() || "Accepted as it is in the person's own words." };
}

/** Whether the AI's open question set asks to accept a part (isAcceptQuestion). */
const asksToAccept = (asking) => (parseNumberedQuestionPrompt(asking || "").questions || [])
  .some((question) => isAcceptQuestion(question.label));

/**
 * Whether the person's message is one that accepts parts, or means to: it names parts, or words that mean to
 * (OWN_WORDS_MEANT), or answers an accept question.
 */
const answerAcceptsParts = (asking, answer) => OWN_WORDS_MEANT.test(String(answer || "").trim()) ||
  (asksToAccept(asking) && answerMayAccept(answer));

/** The titles one accept question asks about, and the AI's why: one part's title, or a list's. */
function askedTitles(label) {
  const one = ACCEPT_QUESTION.exec(label);
  if (one) return { titles: [one[1].trim()], why: one[2].trim() };
  const list = ACCEPT_LIST_QUESTION.exec(label);
  if (!list) return null;
  const { titles, rest } = listedTitles(list[1]);
  return titles.length ? { titles, why: rest } : null;
}

/**
 * A part's title as the person reads it, for matching the AI's question or the person's words to the plan: its quotes,
 * apostrophes, code spans, emphasis and spacing aside (23 Dec 2026, production: a person's yes to an accept question
 * accepted nothing; a title compared as typed also fails where the AI writes ’ and the plan ', or drops its `code` span).
 * @param {string} title
 */
const titleAsRead = (title) => String(title || "").replace(/[`*]/gu, "").replace(/[‘’ʼ′]/gu, "'").replace(/[“”″]/gu, "\"")
  .replace(/\s+/gu, " ").trim().toLowerCase();

/**
 * What the person's own message accepts as it is, and why it accepted nothing it meant to: their answer to the AI's
 * open numbered question (the owner, 22 Dec 2026: no button in the plan view; the person's answer is the acceptance),
 * each question asked in ACCEPT_QUESTION_FORM or ACCEPT_LIST_FORM about parts of the plan by their titles, answered
 * `[N] Yes …` or `[N] Accept …`, or, where the AI asked that one question, the whole answer so; or their own message
 * naming parts (partsNamedInWords), question or not. Their reason is their words after the yes, else the AI's why. A no,
 * no answer, or a message that is no acceptance accepts nothing and says nothing; a yes to an accept question naming parts
 * by title, or, while a deep run is the plan, a yes to one naming none (isAcceptQuestion) or own words meaning to accept
 * (OWN_WORDS_MEANT), that accepted no part says why.
 * @param {string} asking the AI's question the chat's answer fields offer (latestAssistantQuestionsAwaitingUserReply)
 * @param {string} answer the person's own message
 * @param {string | null} planText the current active plan, whose parts the question names; null without one
 * @returns {{ accepted: { item: number, reason: string }[], unmatched: string[], why: string }}
 */
function acceptanceByAnswer(asking, answer, planText) {
  const asked = [];
  const own = partsNamedInWords(answer);
  const questions = own ? [] : parseNumberedQuestionPrompt(asking || "").questions || [];
  const answers = numberedAnswers(questions, answer);
  if (own) asked.push(...own.titles.map((title) => ({ title, reason: own.reason })));
  // A yes to an accept question that names no part by title: either form without its quotes. Outside a deep run such a
  // question (“Accept the new artwork as it is?”) is about anything else, and its yes says nothing here.
  const deepRun = Boolean(planText && parseDeepRunPlan(planText).request);
  let untitled = false;
  for (const question of questions) {
    const titles = askedTitles(String(question.label || "").trim());
    const yes = ACCEPT_ANSWER.exec(answers.get(Number(question.number)) || "");
    if (!yes) continue;
    if (!titles) {
      untitled ||= deepRun && isAcceptQuestion(question.label);
      continue;
    }
    const reason = (yes[1].trim() || titles.why || "Accepted as it is in answer to the AI's question.").slice(0, 500);
    asked.push(...titles.titles.map((title) => ({ title, reason })));
  }
  const nothing = { accepted: [], unmatched: [] };
  if (!asked.length) {
    const unnumbered = !own && !answers.size && questions.length > 1 && asksToAccept(asking) && ACCEPT_ANSWER.test(String(answer || "").trim());
    const unnumberedWhy = `the AI asked ${questions.length} questions and your answer numbers none of them: answer each as \`[N] Yes\``;
    // Own words outside a deep run may be about anything else: they say nothing there.
    const ownMeant = !own && OWN_WORDS_MEANT.test(String(answer || "").trim()) && deepRun;
    const why = unnumbered ? unnumberedWhy : untitled ? "the question named no part by title"
      : ownMeant ? "your words named no part: name each part by its title in quotes, as `Accept “<the part's title>” as it is`" : "";
    return { ...nothing, why };
  }
  if (!planText) return { ...nothing, why: "there is no active plan" };
  const plan = parseDeepRunPlan(planText);
  if (!plan.request) return { ...nothing, why: "the current plan is no deep run" };
  const accepted = [];
  const unmatched = [];
  for (const { title, reason } of asked) {
    const part = plan.parts.find((entry) => titleAsRead(entry.title) === titleAsRead(title));
    if (!part) unmatched.push(title);
    else if (!accepted.some((entry) => entry.item === part.item)) accepted.push({ item: part.item, reason: reason.slice(0, 500) });
  }
  const titled = [...new Set(unmatched)].map((title) => `“${title}”`).join(", ");
  return { accepted, unmatched: [...new Set(unmatched)], why: accepted.length ? "" : `no part of the plan is titled ${titled}` };
}

/**
 * The parts the person accepts as they are by their own message (acceptanceByAnswer): each part's item and reason.
 * @param {string} asking
 * @param {string} answer
 * @param {string} planText
 * @returns {{ item: number, reason: string }[]}
 */
const partsAcceptedByAnswer = (asking, answer, planText) => acceptanceByAnswer(asking, answer, planText).accepted;

/** Titles as a person reads them: “A”, “B” and “C”. */
function titleList(titles) {
  const quoted = titles.map((title) => `“${title}”`);
  return quoted.length > 1 ? `${quoted.slice(0, -1).join(", ")} and ${quoted.at(-1)}` : quoted.join("");
}

/**
 * The person's acceptance of parts as they are: one read coverage query over only those parts' files, each kept in
 * the record, keyed by the files the part covers, so a part reshaped later is judged again. A part with nothing unread
 * needs no acceptance, and is refused by name; the others are accepted, and when every one is refused, nothing is. The
 * record's kept counts (deepRunStatus) stay as they are: an acceptance changes no count, and the plan view takes each
 * part's acceptance from the record, so it needs no new query. Returns each accepted part's counts, and the refused
 * parts' notice.
 * @param {{ text: string }} current
 * @param {string} directory
 * @param {{ parts: { item: number, reason: string }[], by: string }} acceptance
 * @param {() => Promise<DeepRunSources>} loadSources
 * @returns {Promise<{ accepted: object[], refused: string }>}
 */
async function acceptDeepRunParts(current, directory, { parts: asked, by }, loadSources) {
  const plan = parseDeepRunPlan(current.text);
  if (!plan.request || !plan.scope) throw planError("The current plan is no deep run.", "vibe64_deep_run_missing");
  const sources = await loadSources();
  const coverage = runCoverage(sources, directory);
  let record = await readRecord(directory);
  if (!record || record.request !== plan.request) record = await startRecord(plan, sources, coverage);
  const files = await partFiles(plan, record, sources);
  const chosen = asked.map(({ item, reason }) => {
    const part = plan.parts.find((entry) => entry.item === item);
    if (!part) throw planError("That checklist item is not one of the deep run's parts.", "vibe64_deep_run_part_missing");
    return { part, reason };
  });
  const { parts: counted } = await partCounts({ ...plan, parts: chosen.map(({ part }) => part) }, files, record, coverage, sources);
  const read = counted.filter((counts) => !counts.missing);
  const refused = read.length ? `${read.map((counts) => `“${counts.title}” was not accepted: every one of its ${counts.files} ` +
    `${counts.ranges ? "range(s) is read with every line" : "file(s) is read in full"}`).join("; ")}, so it needs no acceptance: tick it.` : "";
  if (read.length === counted.length) throw planError(refused, "vibe64_deep_run_part_read");
  const at = new Date().toISOString();
  const accepted = counted.flatMap((counts, index) => counts.missing
    ? [{ ...counts, accepted: { key: counts.key, title: counts.title, reason: chosen[index].reason, by, at } }] : []);
  const keys = new Set(accepted.map((counts) => counts.key));
  record.accepted = [...record.accepted.filter((entry) => !keys.has(entry.key)), ...accepted.map((counts) => counts.accepted)];
  await writeRecord(directory, record);
  return { accepted: accepted.map((counts) => ({ ...counts, accepted: { reason: counts.accepted.reason, by, at } })), refused };
}

export {
  OWN_CHANGES_RULE,
  acceptDeepRunParts,
  acceptanceByAnswer,
  answerAcceptsParts,
  answerMayAccept,
  deepRunStatus,
  gateDeepRunChange,
  isAcceptQuestion,
  numberedAnswers,
  partsAcceptedByAnswer,
  readRecord,
  titleList,
  removeRecord,
  saysYes,
  writeRecord
};
