import crypto from "node:crypto";
import { constants } from "node:fs";
import { link, lstat, mkdir, open, readdir, realpath, rename, rm } from "node:fs/promises";
import path from "node:path";
import { isMissingPathError } from "@local/vibe64-core/server/core";
import { runVibe64Command } from "@local/vibe64-execution/server";
import { rmBeneath } from "@local/vibe64-execution/server/filesBeneath";
import { vibe64SharedModes } from "@local/vibe64-execution/server/hostProfile";
import { openedFileWithin } from "@local/vibe64-terminals/server/openedFileWithin";
import { absoluteSourceEditorPath, sourceEditorError, sourceEditorPathStats } from "./sourceFiles.js";
import { changedError, existsError, joinRelative, pathExists, sameEntry } from "./fileAreaItems.js";
import { SOURCE_EDITOR_FILES } from "./sourceEditorPaths.js";

// Files areas' folders and incoming: a folder is held open while an item is
// named through it, and every incoming item is staged, then published.
// Incoming files and folders are written into the area's incoming folder and
// published by link or rename, so readers never see a partial item. Other
// areas stage in INCOMING_FOLDER at their root, which Files hides and refuses
// as a name; Repo stages in REPO_INCOMING_FOLDER inside its Git directory, which
// `git status` and a Save never see. A server stopped mid-write leaves its
// item there; the area's next write removes it after INCOMING_STALE_DAYS.
const INCOMING_FOLDER = ".vibe64-incoming";
const REPO_INCOMING_FOLDER = "vibe64-file-incoming";
const INCOMING_STALE_DAYS = 7;

/**
 * When putting an item back fails, the error says which item it is and who can recover it. The person cannot reach the
 * incoming folder from Files, so they are not told to move anything: the kept place is for the workspace owner or Colleague,
 * and stays in the error's details.
 * @param {{ incoming: string }} context
 * @param {string} keptAt where the item is kept
 * @param {string} [original] the item's own name, as the person knew it
 */
function keptError(context, keptAt, original = "") {
  const where = `${context.incoming}/${path.basename(keptAt)}`;
  const item = original ? `“${original}”` : "An item";
  return sourceEditorError(
    `This could not finish, and ${item} could not be put back. Files has kept it aside for ${INCOMING_STALE_DAYS} days. Ask the workspace owner or Colleague to restore it before then.`,
    "vibe64_files_item_kept",
    { path: where, ...(original ? { name: original } : {}) },
    500
  );
}

/**
 * Holds the folder at `folderPath` open while `perform` runs, if it is still
 * the folder `stats` describes. On Linux, at(name) names an item through the
 * open folder, so a folder swapped for a link cannot redirect what is done to
 * that item; elsewhere it is the path.
 */
async function withOpenFolder(folderPath, stats, perform) {
  const handle = await open(folderPath, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW).catch((error) => {
    throw ["ELOOP", "ENOTDIR"].includes(error.code) ? changedError() : error;
  });
  try {
    if (!sameEntry(await handle.stat(), stats)) throw changedError();
    const base = process.platform === "linux" ? `/proc/self/fd/${handle.fd}` : folderPath;
    return await perform({ at: (name = "") => path.join(base, name), handle });
  } finally {
    await handle.close();
  }
}

/**
 * Holds a folder of the area open (see withOpenFolder) once its real location
 * is exactly `relativePath` under the area's real root. check() repeats that
 * just before publishing.
 */
async function withAreaFolder(context, relativePath, perform) {
  const stats = await sourceEditorPathStats(context.sourceRoot, relativePath);
  if (!stats.isDirectory()) throw sourceEditorError("Choose a folder.", "vibe64_invalid_source_editor_folder");
  const absolutePath = absoluteSourceEditorPath(context.sourceRoot, relativePath);
  const expected = path.resolve(await realpath(context.sourceRoot), relativePath);
  return withOpenFolder(absolutePath, stats, async ({ at, handle }) => {
    const folder = {
      at,
      async check() {
        if (!await openedFileWithin(handle, absolutePath, (opened) => opened === expected)) throw changedError();
      }
    };
    await folder.check();
    return perform(folder);
  });
}

/**
 * The area's incoming folder, created when missing and held open like any
 * other folder, so a link swapped into its path cannot divert a staged item.
 */
async function withIncoming(context, perform) {
  const absolutePath = absoluteSourceEditorPath(context.sourceRoot, context.incoming);
  await mkdir(absolutePath, { mode: vibe64SharedModes().directory }).catch((error) => {
    if (error.code !== "EEXIST") throw error;
  });
  if (!(await lstat(absolutePath)).isDirectory()) {
    throw sourceEditorError(
      `Files keeps unfinished items in “${context.incoming}”, which is not a folder here. Move that item away, then try again.`,
      "vibe64_files_incoming_unavailable",
      { path: context.incoming },
      409
    );
  }
  return withAreaFolder(context, context.incoming, perform);
}

/**
 * A new, unused name in the incoming folder.
 */
function incomingItem(incoming) {
  return incoming.at(crypto.randomUUID());
}

/**
 * Repo's incoming folder lives in the checkout's own Git directory, on the
 * same filesystem, so a staged item publishes into the worktree by link or
 * rename. A Git directory outside the checkout is refused. Returns its path
 * inside the checkout.
 */
async function repoIncomingFolder(sourceRoot) {
  const result = await runVibe64Command({
    actor: "daemon",
    allowedRoots: [sourceRoot],
    args: ["rev-parse", "--absolute-git-dir"],
    command: "git",
    cwd: sourceRoot,
    gitSafeDirectories: [sourceRoot],
    mode: "capture",
    purpose: "source",
    runtimes: ["git"],
    timeout: 10_000
  });
  const gitDirectory = result.ok === true ? String(result.stdout || "").trim() : "";
  const realRoot = await realpath(sourceRoot);
  const realGitDirectory = gitDirectory ? await realpath(gitDirectory).catch(() => "") : "";
  if (!realGitDirectory.startsWith(`${realRoot}${path.sep}`)) {
    throw sourceEditorError(
      "Repo has no Git folder of its own, so Files cannot write into it.",
      "vibe64_files_repo_git_unavailable",
      {},
      409
    );
  }
  return path.relative(realRoot, path.join(realGitDirectory, REPO_INCOMING_FOLDER));
}

/**
 * Runs under the area's lock. Everything in the incoming folder is Files' own;
 * writing or renaming an item in refreshes its change time, so only items
 * abandoned by a stopped server look old. An item it cannot remove (files
 * another identity keeps in it) stays for the next sweep, and the write that
 * started this one goes on: one leftover never closes the area to writes.
 */
async function removeStaleIncoming(context) {
  const stats = await lstat(absoluteSourceEditorPath(context.sourceRoot, context.incoming)).catch(() => null);
  if (!stats?.isDirectory()) return;
  const cutoff = Date.now() - INCOMING_STALE_DAYS * 24 * 60 * 60 * 1000;
  await withAreaFolder(context, context.incoming, async (incoming) => {
    for (const name of await readdir(incoming.at())) {
      const item = incoming.at(name);
      if ((await lstat(item).catch(() => null))?.ctimeMs < cutoff) await removeIncomingItem(context, name).catch(leaveForSweep);
    }
  });
}

/**
 * Publishes a completely written staged item. Without replace it never
 * overwrites: a file publishes by hard link, which fails on a taken name (a
 * stopped server can leave the staged second link only in the incoming
 * folder, which its sweep removes); a folder publishes by rename into a name
 * checked free. Replacing sets the old item aside in the incoming folder until
 * the new one is in place. Once the item is published it returns: what it could
 * not clear from the incoming folder (the staged link, the replaced item) stays
 * there for the folder's sweep, so a published item is never reported failed.
 */
async function placeIncoming(context, incoming, staged, target, options = {}) {
  const { replace = false, directory = false } = options;
  if (!replace) {
    if (directory) {
      if (await pathExists(target)) throw existsError(path.basename(target));
      await rename(staged, target);
      return;
    }
    try {
      await link(staged, target);
    } catch (error) {
      if (error.code === "EEXIST") throw existsError(path.basename(target));
      throw error;
    }
    await rm(staged, { force: true }).catch(leaveForSweep);
    return;
  }
  const current = await lstat(target).catch((error) => {
    if (isMissingPathError(error)) return null;
    throw error;
  });
  if (!current || (!directory && current.isFile())) {
    await rename(staged, target);
    return;
  }
  const aside = incomingItem(incoming);
  await rename(target, aside);
  try {
    await rename(staged, target);
  } catch (error) {
    await rename(aside, target).catch(() => {
      throw keptError(context, aside, path.basename(target));
    });
    throw error;
  }
  await removeIncomingItem(context, path.basename(aside)).catch(leaveForSweep);
}

/**
 * An incoming item that could not be removed: the incoming folder's sweep
 * (removeStaleIncoming) tries it again at each later write, once it is old.
 */
function leaveForSweep() {}

/**
 * Removes an item of the area's incoming folder, a folder with all it holds: the area's people can change what is in
 * it, so it is emptied through folders held open, never following a link (filesBeneath).
 */
async function removeIncomingItem(context, name) {
  await rmBeneath(context.sourceRoot, joinRelative(context.incoming, name), { ...SOURCE_EDITOR_FILES, recursive: true, force: true });
}

export {
  INCOMING_FOLDER,
  placeIncoming,
  removeStaleIncoming,
  repoIncomingFolder,
  incomingItem,
  leaveForSweep,
  withAreaFolder,
  withOpenFolder,
  withIncoming,
  keptError
};
