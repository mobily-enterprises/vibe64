// A plan item's check copies (planItemChecks.js's withPreChangeWorktree makes them): who owns each while its check runs,
// how each is removed, and the sweep that removes those a check left (sweepPlanCheckCopies), one at a time per session.
import { readFile, readdir, rmdir, stat } from "node:fs/promises";
import path from "node:path";
import process from "node:process";
import { execFileCommand } from "@local/vibe64-execution/server/commandSpawner";
import { removeTreeOffThread } from "@local/vibe64-execution/server/removeTree";
import { sessionCheckCopiesPath } from "@local/vibe64-core/server/sessionSourcePath";
import { sourceGit } from "./afterPlanBase.js";

const isFolder = (folder) => stat(folder).then((found) => found.isDirectory(), () => false);

// The copies a plan check makes: `plan-check-<8 hex>` and its `-connected` folder, in the session's check-copies (since
// 8 Dec 2026), or inside the source's .worktrees before then. Only these names are Vibe64's in .worktrees: an agent's
// own worktrees live there too.
const PLAN_CHECK_COPY = /^plan-check-[0-9a-f]{8}(?:-connected)?$/u;
const LEGACY_CHECK_COPIES_FOLDER = ".worktrees";
// The copy folders each session's running item checks own, by the session's source: a sweep never takes one.
// readable-check: allow no-process-state - per-process: the copies this process's running item checks made and own
const ownedCheckCopies = new Map();

/** Records `folder` (and its `-connected` folder) as owned by a running check of the session at `sourceRoot`. */
function ownCheckCopy(sourceRoot, folder) {
  const owned = ownedCheckCopies.get(sourceRoot) || new Set();
  ownedCheckCopies.set(sourceRoot, owned.add(folder));
  return {
    release() {
      owned.delete(folder);
      if (owned.size === 0 && ownedCheckCopies.get(sourceRoot) === owned) ownedCheckCopies.delete(sourceRoot);
    }
  };
}

const isOwned = (sourceRoot, folder) => ownedCheckCopies.get(sourceRoot)?.has(folder.replace(/-connected$/u, "")) === true;

// How long `du` may take over one copy: a copy is one checkout (and its connected copies), a few seconds at most.
const DISK_USAGE_TIMEOUT_MS = 60_000;

/**
 * The bytes a tree takes on disk, each file once, never following a link: one `du -sk`, in its own process through the
 * command spawner, since a walk of every entry in the editor (an lstat and a readdir each) took 3.7% of its main thread
 * (the live profile, 26 Dec 2026). 0 when du can't say; what it read of a tree with an unreadable folder when it can.
 */
async function treeBytes(target) {
  const said = await execFileCommand("du", ["-sk", "--", target], {
    env: { PATH: process.env.PATH || "/usr/bin:/bin", LC_ALL: "C" },
    timeout: DISK_USAGE_TIMEOUT_MS
  }).catch((error) => ({ stdout: String(error?.stdout || "") }));
  const kibibytes = Number(/^(\d+)\s/u.exec(said.stdout)?.[1] || 0);
  return kibibytes * 1024;
}

/** The repository a linked worktree at `folder` belongs to, from its `.git` file; "" when it names none. */
async function worktreeRepository(folder) {
  const pointer = await readFile(path.join(folder, ".git"), "utf8").catch(() => "");
  const gitdir = /^gitdir: (.+)$/mu.exec(pointer)?.[1]?.trim() || "";
  const marker = `${path.sep}.git${path.sep}worktrees${path.sep}`;
  const at = gitdir.lastIndexOf(marker);
  return at > 0 ? gitdir.slice(0, at) : "";
}

/** `git worktree prune` in `repository`, throwing what Git said when it fails. */
async function pruneWorktrees(repository) {
  const pruned = await sourceGit(repository, ["worktree", "prune"]);
  if (!pruned.ok) throw new Error(`git worktree prune failed in ${repository}: ${pruned.stdout}`.trim());
}

/**
 * Removes the worktree `folder` of `repository` (`git worktree remove --force`), then whatever is left of it, throwing
 * what each said when the folder can't be removed. A folder that is no registered worktree (`registered: false`, a
 * `-connected` folder holding other repositories' worktrees) is removed as a tree, off the editor's main thread
 * (removeTreeOffThread): a copy's dependencies are thousands of files.
 */
async function removeWorktree(repository, folder, { registered = true } = {}) {
  const removed = registered ? await sourceGit(repository, ["worktree", "remove", "--force", folder]) : { ok: true };
  try {
    await removeTreeOffThread(folder);
  } catch (error) {
    const git = removed.ok ? "" : `git worktree remove failed: ${removed.stdout}`.trim();
    throw new Error([git, `the folder could not be removed: ${error?.message || error}`].filter(Boolean).join("; "));
  }
}

/** The leftover plan-check copies of the session at `sourceRoot`, in its check-copies and its source's .worktrees. */
async function planCheckCopies(sourceRoot) {
  const copies = [];
  for (const folder of [sessionCheckCopiesPath(sourceRoot), path.join(sourceRoot, LEGACY_CHECK_COPIES_FOLDER)]) {
    const entries = await readdir(folder, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      if (entry.isDirectory() && PLAN_CHECK_COPY.test(entry.name)) copies.push(path.join(folder, entry.name));
    }
  }
  return copies;
}

// Each session's running sweep, by its source: a second caller joins it, so each copy is measured and removed once (F57).
// readable-check: allow no-process-state - per-process: the sweeps this process is running, joined while they run
const runningSweeps = new Map();

/**
 * Removes the session's plan-check copies no running check owns (the sweep's work, sweepPlanCheckCopies), pruning
 * the worktrees Git keeps of them in the source and in each repository a connected one was made of.
 * @param {string} sourceRoot
 * @param {{ path: string }[] | null} connectedCopies the session's connected copies, when known
 */
function sweepCheckCopies(sourceRoot, connectedCopies) {
  const key = sourceRoot ? path.resolve(sourceRoot) : "";
  if (!runningSweeps.has(key)) runningSweeps.set(key, sweepOnce(sourceRoot, connectedCopies).finally(() => runningSweeps.delete(key)));
  return runningSweeps.get(key);
}

async function sweepOnce(sourceRoot, connectedCopies) {
  const result = { removed: [], kept: [], errors: [] };
  if (!sourceRoot) return result;
  const repositories = new Set([sourceRoot, ...(connectedCopies || []).map((copy) => copy.path)]);
  for (const folder of await planCheckCopies(sourceRoot)) {
    if (isOwned(sourceRoot, folder)) {
      result.kept.push({ path: folder, reason: "a running item check uses it" });
      continue;
    }
    const connected = folder.endsWith("-connected");
    if (connected) {
      for (const name of await readdir(folder).catch(() => [])) {
        const repository = await worktreeRepository(path.join(folder, name));
        if (repository) repositories.add(repository);
      }
    }
    const bytes = await treeBytes(folder);
    try {
      await removeWorktree(sourceRoot, folder, { registered: !connected });
      result.removed.push({ path: folder, bytes });
    } catch (error) {
      result.errors.push({ path: folder, error: error.message });
    }
  }
  if (result.removed.length) {
    for (const repository of repositories) {
      if (!(await isFolder(repository))) continue;
      await pruneWorktrees(repository).catch((error) => result.errors.push({ path: repository, error: error.message }));
    }
  }
  const copies = sessionCheckCopiesPath(sourceRoot);
  if ((await readdir(copies).catch(() => null))?.length === 0) {
    await rmdir(copies).catch((error) => {
      // Another check may have just made its copy there.
      if (error?.code !== "ENOTEMPTY" && error?.code !== "ENOENT") result.errors.push({ path: copies, error: error.message });
    });
  }
  return result;
}

export { isFolder, ownCheckCopy, pruneWorktrees, removeWorktree, sweepCheckCopies };
