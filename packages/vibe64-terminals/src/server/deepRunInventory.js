// A deep run's inventory: every file its scope covers, recorded when its plan is made. The whole app is the files Git
// shows in the session's source and in each connected copy (tracked, and untracked but not ignored), named from the
// source's root (`../connected/<name>/<file>` for a copy), as Genesis sizes a deep run: without Genesis's own files,
// lockfiles, links and binary files, which are not source an agent reads line by line, nor the files the project marks
// generated or vendored in its `.gitattributes` (generatedOrVendoredFiles). A run since a commit covers the
// changed lines with their context, as Genesis lists them: one `path:start-end` entry for each range; when Genesis says
// the changes reach its share of the source (`fallback`), the run covers the whole app instead.
import { lstat, readFile } from "node:fs/promises";
import path from "node:path";
import { sourceGit } from "./readCoverage/sourceGit.js";

const READ_BATCH = 32;
// Written by package managers, never the project's own source (Genesis's list).
const LOCKFILES = new Set([
  "Cargo.lock", "Gemfile.lock", "Package.resolved", "Pipfile.lock", "Podfile.lock", "bun.lock", "bun.lockb",
  "composer.lock", "go.sum", "gradle.lockfile", "mix.lock", "npm-shrinkwrap.json", "package-lock.json",
  "packages.lock.json", "pnpm-lock.yaml", "poetry.lock", "pubspec.lock", "uv.lock", "yarn.lock"
]);

/** Whether a file is Genesis's own (its project files and installed skills), not the project's source. @param {string} file */
function genesisFile(file) {
  if (file === ".agents/skills" || file.startsWith(".agents/skills/")) return true;
  return [".codex", ".genesis", "genesis"].includes(file.split("/", 1)[0]);
}

// Genesis's own files and package managers' lockfiles are not the project's source.
function sourcePath(file) {
  return !genesisFile(file) && !LOCKFILES.has(path.posix.basename(file));
}

/** Whether a file is source an agent reads line by line: a regular text file. @param {string} full */
async function textFile(full) {
  const info = await lstat(full).catch((error) => ["ENOENT", "ENOTDIR"].includes(error?.code) ? null : Promise.reject(error));
  return Boolean(info?.isFile()) && !(await readFile(full)).includes(0);
}

async function keepText(root, prefix, files) {
  const kept = [];
  for (let index = 0; index < files.length; index += READ_BATCH) {
    const batch = files.slice(index, index + READ_BATCH);
    const text = await Promise.all(batch.map((file) => textFile(path.join(root, file))));
    batch.forEach((file, at) => {
      if (text[at]) kept.push(prefix ? path.posix.join(prefix, file) : file);
    });
  }
  return kept;
}

const nulList = (stdout) => stdout.split("\0").filter(Boolean);

// Paths for one `git check-attr` call: a few hundred kilobytes of arguments at most, well within the system's limit.
const ATTRIBUTE_BATCH = 2000;
/**
 * The files of `files` the project marks generated or vendored, as GitHub reads its `.gitattributes`: linguist's own
 * `linguist-generated` and `linguist-vendored` attributes (`settled.js linguist-generated`), either one set or given any
 * value but `false`, as linguist's generated? and vendored? read them. `-linguist-generated`, `linguist-vendored=false`
 * and no mark leave a file in: Vibe64 never guesses from a file's size, lines or folder (22 Dec 2026). One
 * `git check-attr` call asks both attributes of them all, a batch at a time.
 * @param {string} root @param {string[]} files named from root @param {(root: string, args: string[]) => Promise<string>} git
 */
async function generatedOrVendoredFiles(root, files, git) {
  const marked = new Set();
  for (let index = 0; index < files.length; index += ATTRIBUTE_BATCH) {
    const batch = files.slice(index, index + ATTRIBUTE_BATCH);
    // `-z` answers path, attribute and value for each file and attribute, every one ended by NUL.
    const answer = (await git(root, ["check-attr", "-z", "linguist-generated", "linguist-vendored", "--", ...batch])).split("\0");
    for (let at = 0; at + 2 < answer.length; at += 3) {
      if (!["unspecified", "unset", "false"].includes(answer[at + 2])) marked.add(answer[at]);
    }
  }
  return marked;
}

/** A changed range as an inventory names it. @param {string} file @param {{ start: number, end: number }} range */
const rangeEntry = (file, { start, end }) => `${file}:${start}-${end}`;
const RANGE_ENTRY = /^(.+):(\d+)-(\d+)$/u;

/**
 * A `path:start-end` entry's parts, or null for an entry that names a whole file.
 * @param {string} entry
 * @returns {{ path: string, start: number, end: number } | null}
 */
function parseRangeEntry(entry) {
  const match = RANGE_ENTRY.exec(entry);
  if (!match) return null;
  const [start, end] = [Number(match[2]), Number(match[3])];
  return start >= 1 && end >= start ? { path: match[1], start, end } : null;
}

/**
 * The run's inventory, sorted: for a run since a commit, the changed ranges Genesis lists (`changes`), or the whole
 * app's files when Genesis says the run falls back to it.
 * @param {{ sourceRoot: string, connectedRoots?: string[], scope: { kind: "whole" } | { kind: "since", commit: string },
 *   leaveOut?: string[], changes?: () => Promise<{ files: { path: string, ranges: object[] }[], fallback: boolean,
 *   share: number }>, git?: (root: string, args: string[]) => Promise<string> }} options leaveOut: files the run's pass
 *   leaves out, named as the inventory names them (a Review run's declared test files); changes: Genesis's list of a
 *   since run's changed ranges (deepRunSources' deepRunChanges)
 * @returns {Promise<{ inventory: string[], fallback: boolean, share: number | null }>}
 */
async function deepRunInventory({ sourceRoot, connectedRoots = [], scope, leaveOut = [], changes, git = sourceGit }) {
  const left = new Set(leaveOut);
  if (scope.kind === "since") {
    if (typeof changes !== "function") throw new Error("A deep run since a commit reads Genesis's list of its changed ranges.");
    const listed = await changes();
    if (!listed.fallback) {
      const marked = await generatedOrVendoredFiles(sourceRoot, listed.files.map((file) => file.path), git);
      const inventory = listed.files.filter((file) => !left.has(file.path) && !marked.has(file.path))
        .flatMap((file) => file.ranges.map((range) => rangeEntry(file.path, range)));
      return { inventory, fallback: false, share: listed.share };
    }
    const files = await wholeInventory({ sourceRoot, connectedRoots, git });
    return { inventory: files.filter((file) => !left.has(file)), fallback: true, share: listed.share };
  }
  const files = await wholeInventory({ sourceRoot, connectedRoots, git });
  return { inventory: files.filter((file) => !left.has(file)), fallback: false, share: null };
}

async function wholeInventory({ sourceRoot, connectedRoots, git }) {
  const files = [];
  for (const root of [sourceRoot, ...connectedRoots]) {
    const [listed, deleted] = await Promise.all([
      git(root, ["ls-files", "-z", "--cached", "--others", "--exclude-standard", "--", "."]),
      git(root, ["ls-files", "-z", "--deleted", "--", "."])
    ]);
    const gone = new Set(nulList(deleted));
    const prefix = root === sourceRoot ? "" : path.relative(sourceRoot, root).split(path.sep).join("/");
    const source = [...new Set(nulList(listed))].filter((file) => !gone.has(file) && sourcePath(file));
    const marked = await generatedOrVendoredFiles(root, source, git);
    const kept = await keepText(root, prefix, source.filter((file) => !marked.has(file)));
    for (const file of kept) files.push(file);
  }
  return files.sort();
}

/**
 * Whether a name outside a since-commit run's inventory is still the project's own source: an existing text file
 * Genesis would count, which the run may read beside its changes.
 * @param {string} sourceRoot
 * @param {string} name
 */
async function projectSourceFile(sourceRoot, name) {
  const normalized = path.posix.normalize(name);
  if (normalized.startsWith("../") || path.posix.isAbsolute(normalized) || !sourcePath(normalized)) return false;
  return textFile(path.join(sourceRoot, normalized));
}

export { LOCKFILES, deepRunInventory, generatedOrVendoredFiles, genesisFile, nulList, parseRangeEntry, projectSourceFile };
