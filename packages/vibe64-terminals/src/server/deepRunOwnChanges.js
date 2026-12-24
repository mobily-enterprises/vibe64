// A deep run's reads judged through the session's own changes (deepRunCoverage.js): where each file's lines at the
// run's start commit are now (lineMaps), and the versions before the session's own changes, committed or not, at which a
// read in full still counts (ownChangeVersions), each Git call refused with Git's own words rather than taken for no own
// changes. Split out of deepRunCoverage.js (24 Dec 2026) as that file passed its 1,200-line limit.
import { lstat } from "node:fs/promises";
import path from "node:path";
import { COMMIT_ID } from "@local/vibe64-core/server/savedVersions";
import { planError } from "./assistantWorkPlanFiles.js";
import { sourceGit } from "./readCoverage/sourceGit.js";

// A blob id of no file: the side of a raw diff a file was not on.
const ZERO_BLOB = "0".repeat(40);
// The code of a refusal whose snapshot of the session's working tree could not be taken (ownChangesOf), or whose own
// changes Git could not list (ownChangesUnavailable): the counts' problem, never counts without them.
const SNAPSHOT_UNAVAILABLE = "vibe64_deep_run_snapshot_unavailable";

const HUNK = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/gmu;

// How many paths one Git call names (lineMaps, uncommittedChanges), within any system's argument limit.
const PATHS_PER_CALL = 500;
// A name Git quotes in a diff's header even with core.quotePath off (a quote, a backslash or a control character): such
// a file is diffed on its own (lineMaps). Control characters by comparison, as no-control-regex refuses them in a pattern.
const isQuotedName = (name) => /["\\]/u.test(name) || [...name].some((char) => char < " " || char === "\u007f");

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
  const plain = followed.filter((file) => !isQuotedName(file));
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
  for (const file of followed.filter((name) => isQuotedName(name))) {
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
    ? await repositoryVersions(git, source.root, "the session's source", source.names, {
      reviewed,
      from,
      outside: await outsideCommits(sources, git, from, canonical),
      working: Boolean(own.working)
    })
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
    const found = await repositoryVersions(git, copy.root, where, copy.names, {
      reviewed: head,
      from: start,
      outside: new Set(),
      working: true
    });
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
    const own = { parent: reviewed, outside: false, before: change.before, after: change.after };
    changes.set(change.name, [...changes.get(change.name) || [], own]);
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

export {
  PATHS_PER_CALL,
  SNAPSHOT_UNAVAILABLE,
  lineMaps,
  ownChangeVersions,
  ownChangesOf,
  repositoryFiles
};
