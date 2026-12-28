// A finished pass's record in a session's history: the commit Genesis makes as a pass run finishes (`pass finish`, since
// passes came out of plans, 26 Dec 2026), whose message ends with Genesis's "Pass finished: …" line. Genesis marks the
// pass at the saved commit that carries its record, so Save and Update keep each record's boundary: the pass's work,
// and only it, comes before the record.
//
// The record names the commit the pass finished at, its done commit (genesis-compiler 1.11.3's `pass finish` writes
// `genesis passes done <pass> --at <HEAD>`): `"commit": "<full id>"` in genesis/passes.json,
// and "at <short id>" in the record commit's message. Save rebuilds the session's commits with new ids, so Save makes
// the record name the saved commit that carries the done tree instead (passRecordIds), and corrects a saved branch
// whose records still name a commit it never had, as Saves before 27 Dec 2026 left them.
import { changedPathsBetween, commitIsAncestor, git, gitOutput, optionalGitOutput, treeWithIndexEntries } from "./sessionWorkGit.js";

// The line Genesis's record commit names the pass with: "Pass finished: <titles> at <commit>".
const PASS_FINISHED_LINE = "Pass finished: ";
// The files a record commit changes, as Save's list of record files: genesis/passes.json, Genesis's record
// (genesis-compiler's PASS_RECORD_PATH), and genesis/passes-added.json, the older record file that Genesis 1.12.1's
// first record in a project converts and removes in the same commit.
const PASS_RECORD_PATHS = Object.freeze(["genesis/passes-added.json", "genesis/passes.json"]);
// A full SHA-1 or SHA-256 commit id, as a record entry's `commit` holds it.
const COMMIT_ID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u;
// The "at <short id>" ending Genesis's line, and Genesis 1.12.1's "(focused tests only)" or "(verified at <short id>)"
// after it, the verified commit being the done commit.
const FINISHED_AT = /^(Pass finished: .+ at )([0-9a-f]{4,64})( \((?:focused tests only|verified at [0-9a-f]{4,64})\))?$/u;

/** A pass record's message in two: what the work is, when the message says (all but its last paragraph), and Genesis's line. */
function passRecordParts(message) {
  const paragraphs = String(message || "").trim().split(/\n[ \t]*\n/u);
  return { description: paragraphs.slice(0, -1).join("\n\n").trim(), line: paragraphs.at(-1).trim() };
}

/** Whether a commit message is a pass record's: its last paragraph is Genesis's "Pass finished: …" line. */
function passRecordMessage(message) {
  return passRecordParts(message).line.startsWith(PASS_FINISHED_LINE);
}

/**
 * The session's own commits since the saved version (`canonicalCommit..head`) that Save and Update keep as commits of
 * their own, oldest first along the first parents: pass records, and merge commits that bring in a branch the saved
 * version lacks (sessionWorkUpdate.js's bring-in), each with its tree, whole message, first parent (`parent`) and the
 * parents after its first (`extraParents`: a merge's other branch; none for a record), read in one Git call. A merge of
 * the saved branch itself into the session, every other parent already in the saved version's history, is not kept:
 * kept, it would put a merge of the saved branch into itself on the saved branch (F83, 27 Dec 2026: Update rebuilt such
 * a merge on the newer saved version, and Save pushed it to the project's main, titled with the merge's message).
 * @returns {Promise<{ commit: string, parent: string, extraParents: string[], passRecord: boolean, tree: string,
 *   message: string }[]>}
 */
async function keptSessionCommits(runCommand, context, canonicalCommit, head, options) {
  const listed = await gitOutput(runCommand, context, [
    "log", "--first-parent", "--reverse", "-z", "--format=%H%n%P%n%T%n%B", `${canonicalCommit}..${head}`
  ], options);
  const kept = [];
  for (const entry of listed.split("\0").filter(Boolean)) {
    const [commit, parents, tree, ...message] = entry.split("\n");
    const [parent = "", ...extraParents] = parents.trim().split(/\s+/u).filter(Boolean);
    const text = message.join("\n").trim();
    const passRecord = extraParents.length === 0 && passRecordMessage(text);
    if (!passRecord && !await bringsIn(runCommand, context, extraParents, canonicalCommit, options)) continue;
    kept.push({ commit: commit.trim(), parent, extraParents, passRecord, tree, message: text });
  }
  return kept;
}

/** Whether a merge's other parents bring in a commit the saved version's history lacks. */
async function bringsIn(runCommand, context, extraParents, canonicalCommit, options) {
  for (const parent of extraParents) {
    if (!await commitIsAncestor(runCommand, context, parent, canonicalCommit, options)) return true;
  }
  return false;
}

/** The record files in a commit or tree: each one's path, mode, blob and text. */
async function recordFiles(runCommand, context, treeish, options) {
  const listed = await git(runCommand, context, ["ls-tree", "-z", treeish, "--", ...PASS_RECORD_PATHS], options);
  const files = [];
  for (const line of String(listed.stdout || "").split("\0")) {
    const match = /^(\d+) blob ([a-f0-9]{40}|[a-f0-9]{64})\t(.+)$/u.exec(line);
    if (!match) continue;
    const blob = await git(runCommand, context, ["cat-file", "blob", match[2]], options);
    files.push({ mode: match[1], object: match[2], path: match[3], text: String(blob.stdout ?? "") });
  }
  return files;
}

/** A record file's entries, `{ <pass id>: <entry> }`, or none when it is not a JSON object. */
function recordEntries(text) {
  try {
    const entries = JSON.parse(text);
    return entries && typeof entries === "object" && !Array.isArray(entries) ? entries : {};
  } catch {
    return {};
  }
}

/** Each entry of the record files that names a commit by its full id: the pass id and the commit. */
function namedCommits(files) {
  return files.flatMap((file) => Object.entries(recordEntries(file.text))
    .filter(([, entry]) => typeof entry?.commit === "string" && COMMIT_ID.test(entry.commit))
    .map(([pass, entry]) => ({ pass, commit: entry.commit, entry: JSON.stringify(entry), path: file.path })));
}

/**
 * What Save rewrites in the pass records of the commits it makes, so every record names a commit the saved branch
 * has: a map from the commit ids the session's records name to the saved commits that stand for them, which grows as
 * Save makes each commit, and is laid on the record files of every saved commit's tree, and on the "at <short id>" of
 * each record commit's message. Commits the saved branch already has are never rewritten.
 */
function passRecordIds(runCommand, context, { canonicalCommit, commandOptions, project }) {
  const options = { commandOptions, project };
  const ids = new Map();
  const saved = new Map();
  const onSavedBranch = (commit) => {
    if (!saved.has(commit)) saved.set(commit, commitIsAncestor(runCommand, context, commit, canonicalCommit, options));
    return saved.get(commit);
  };
  const short = (commit) => gitOutput(runCommand, context, ["rev-parse", "--short", commit], options);

  /** `tree` with every record file's ids rewritten; `tree` itself when nothing changes. */
  async function rewriteTree(tree) {
    if (!ids.size) return tree;
    const entries = [];
    for (const file of await recordFiles(runCommand, context, tree, options)) {
      let text = file.text;
      for (const [from, to] of ids) text = text.split(`"${from}"`).join(`"${to}"`);
      if (text === file.text) continue;
      const object = await gitOutput(runCommand, context, ["hash-object", "-w", "--stdin", "--no-filters"], { ...options, input: text });
      entries.push(`${file.mode} ${object}\t${file.path}\0`);
    }
    return entries.length ? treeWithIndexEntries(runCommand, context, { ...options, indexInfo: entries.join(""), tree }) : tree;
  }

  /**
   * The saved branch's own records that name a commit it never had (a Save before 27 Dec 2026 rebuilt the done commit
   * its record named), each mapped to the saved commit whose tree is the pass's done tree: the first parent of the
   * saved commit that first carried that id, when the two differ in nothing but the record files; otherwise that
   * commit itself, which carried the pass's work and its record together, so it differs from the done tree only in
   * the record files. The commit that corrects them, on the saved version, or null when every record is sound.
   */
  async function correction() {
    const files = await recordFiles(runCommand, context, canonicalCommit, options);
    const corrected = [];
    for (const named of namedCommits(files)) {
      if (ids.has(named.commit) || await onSavedBranch(named.commit)) continue;
      const carrier = (await gitOutput(runCommand, context, [
        "log", "--reverse", "--format=%H", "--no-textconv", `-S${named.commit}`, canonicalCommit, "--", ...PASS_RECORD_PATHS
      ], options)).split("\n")[0];
      if (!carrier) continue;
      const parent = await optionalGitOutput(runCommand, context, ["rev-parse", "--verify", "--quiet", `${carrier}^1`], options);
      const recordOnly = parent && (await changedPathsBetween(runCommand, context, parent, carrier, options))
        .every((filePath) => PASS_RECORD_PATHS.includes(filePath));
      ids.set(named.commit, recordOnly ? parent : carrier);
    }
    for (const named of namedCommits(files)) {
      if (!ids.has(named.commit)) continue;
      corrected.push(`- ${named.pass}: ${named.commit.slice(0, 12)} is now ${await short(ids.get(named.commit))}`);
    }
    if (!corrected.length) return null;
    return {
      message: [
        "Pass records name commits this branch has",
        "Each of these pass records named the commit its pass finished at in a session, which a Save rebuilt with a new "
          + "id, so this branch never had it. Each now names the commit on this branch that holds that pass's finished work.",
        corrected.join("\n")
      ].join("\n\n"),
      tree: await rewriteTree(await gitOutput(runCommand, context, ["rev-parse", `${canonicalCommit}^{tree}`], options))
    };
  }

  /**
   * Once Save has made the commit that holds a kept record's done tree (`done`: the work commit Save made just before
   * the record, or `previous`, the saved commit before it, when no work came first), the session commits the record
   * names stand for it: its done commit (the record's first parent), and each commit an entry the record adds or
   * changes names that the saved branch lacks; one before the done commit in the session's history stands for
   * `previous` instead, as the work commit holds work after it.
   */
  async function settle(record, { done, previous }) {
    if (!ids.has(record.parent) && !await onSavedBranch(record.parent)) ids.set(record.parent, done);
    const before = new Set(namedCommits(await recordFiles(runCommand, context, record.parent, options))
      .map((named) => `${named.path}\0${named.pass}\0${named.entry}`));
    for (const named of namedCommits(await recordFiles(runCommand, context, record.tree, options))) {
      const unchanged = before.has(`${named.path}\0${named.pass}\0${named.entry}`);
      if (unchanged || ids.has(named.commit) || await onSavedBranch(named.commit)) continue;
      ids.set(named.commit, await commitIsAncestor(runCommand, context, named.commit, record.parent, options) ? previous : done);
    }
  }

  /** A record commit's message with its "at <short id>" naming the commit that stands for the one it named. */
  async function rewriteMessage(message, done) {
    const lines = message.split("\n");
    const match = FINISHED_AT.exec(lines.at(-1));
    if (!match) return message;
    const named = [...ids.keys()].find((commit) => commit.startsWith(match[2]))
      || await optionalGitOutput(runCommand, context, ["rev-parse", "--verify", "--quiet", `${match[2]}^{commit}`], options);
    const target = ids.get(named) || (named && await onSavedBranch(named) ? "" : done);
    if (!target) return message;
    const saved = await short(target);
    lines[lines.length - 1] = `${match[1]}${saved}${(match[3] || "").replace(/verified at [0-9a-f]+/u, `verified at ${saved}`)}`;
    return lines.join("\n");
  }

  return {
    correction,
    rewriteMessage,
    rewriteTree,
    settle,
    /** A kept session commit's saved commit stands for it. */
    saved: (commit, savedCommit) => ids.set(commit, savedCommit)
  };
}

export { keptSessionCommits, passRecordIds, passRecordParts, PASS_RECORD_PATHS };
