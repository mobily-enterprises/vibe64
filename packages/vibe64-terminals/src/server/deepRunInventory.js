// A deep run's inventory: every file its scope covers, recorded when its plan is made. The whole app is the files Git
// shows in the session's source and in each connected copy (tracked, and untracked but not ignored), named from the
// source's root (`../connected/<name>/<file>` for a copy), as Genesis sizes a deep run: without Genesis's own files,
// lockfiles, links and binary files, which are not source an agent reads line by line. A run since a commit covers the
// files changed or added since that commit that still exist.
import { lstat, readFile } from "node:fs/promises";
import path from "node:path";
import { runSourceCommand } from "@local/vibe64-runtime/server/sourceCommand";

const GIT_TIMEOUT_MS = 30_000;
const LIST_BUFFER_BYTES = 64 * 1024 * 1024;
const READ_BATCH = 32;
// Written by package managers, never the project's own source (Genesis's list).
const LOCKFILES = new Set([
  "Cargo.lock", "Gemfile.lock", "Package.resolved", "Pipfile.lock", "Podfile.lock", "bun.lock", "bun.lockb",
  "composer.lock", "go.sum", "gradle.lockfile", "mix.lock", "npm-shrinkwrap.json", "package-lock.json",
  "packages.lock.json", "pnpm-lock.yaml", "poetry.lock", "pubspec.lock", "uv.lock", "yarn.lock"
]);

/** Git's output in a repository, or a refusal naming the command. @param {string} root @param {string[]} args */
async function sourceGit(root, args) {
  const result = await runSourceCommand("git", ["--no-optional-locks", "-C", root, ...args], {
    cwd: root, gitSafeDirectories: [root], maxBuffer: LIST_BUFFER_BYTES, runtimes: ["git"], timeout: GIT_TIMEOUT_MS
  });
  if (!result.ok) throw new Error(`git ${args[0]} failed in ${root}: ${result.output}`);
  return result.stdout;
}

// Genesis's own files and package managers' lockfiles are not the project's source.
function sourcePath(file) {
  const first = file.split("/", 1)[0];
  if (file === ".agents/skills" || file.startsWith(".agents/skills/")) return false;
  return ![".codex", ".genesis", "genesis"].includes(first) && !LOCKFILES.has(path.posix.basename(file));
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

/**
 * The run's inventory, sorted.
 * @param {{ sourceRoot: string, connectedRoots?: string[], scope: { kind: "whole" } | { kind: "since", commit: string },
 *   git?: (root: string, args: string[]) => Promise<string> }} options
 * @returns {Promise<string[]>}
 */
async function deepRunInventory({ sourceRoot, connectedRoots = [], scope, git = sourceGit }) {
  if (scope.kind === "since") {
    const changed = nulList(await git(sourceRoot, ["diff", "--name-only", "-z", scope.commit, "--"])).filter(sourcePath);
    return (await keepText(sourceRoot, "", changed)).sort();
  }
  const files = [];
  for (const root of [sourceRoot, ...connectedRoots]) {
    const [listed, deleted] = await Promise.all([
      git(root, ["ls-files", "-z", "--cached", "--others", "--exclude-standard", "--", "."]),
      git(root, ["ls-files", "-z", "--deleted", "--", "."])
    ]);
    const gone = new Set(nulList(deleted));
    const prefix = root === sourceRoot ? "" : path.relative(sourceRoot, root).split(path.sep).join("/");
    files.push(...await keepText(root, prefix, [...new Set(nulList(listed))].filter((file) => !gone.has(file) && sourcePath(file))));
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

export { deepRunInventory, projectSourceFile };
