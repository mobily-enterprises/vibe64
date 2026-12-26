import { constants } from "node:fs";
import { chmod, lstat, open, readdir, rm } from "node:fs/promises";
import path from "node:path";
import process from "node:process";

import { fileJobPool } from "./fileJobs.js";

// Removing a tree Vibe64 owns: a session's source, its connected copies and
// temporary folder, a renewal stage, a practice or development copy, a build,
// staging or scratch folder, and every other folder a tool may have filled.
// Tools leave folders their owner cannot write (Go's module cache, a test run's
// 0550 fixtures, a 2500 setgid folder), and a folder its owner cannot write
// keeps its entries: a plain recursive rm stops half way with EACCES. Every
// recursive removal goes through removeTree, which, as `go clean -modcache`
// does, gives the owner back read, write and search permission on each such
// folder of this account's and then removes the tree. It does that walk only
// when removal is refused for permission, so a tree with nothing read-only
// costs nothing more. A link is never followed, on Linux not even by a folder
// swapped for one during the walk, and another account's folder is left as it
// is: its removal still fails, saying so.
// (tests/server/removeTree.unit.test.js also refuses a recursive rm anywhere else.)

const PERMISSION_REFUSALS = new Set(["EACCES", "EPERM"]);
const OWNER_ACCESS = 0o700;

/** The process's own uid, or null where there are none (Windows). */
function processUid() {
  // readable-check: allow method-probe - platform object: process.getuid() exists only on POSIX
  return typeof process.getuid === "function" ? process.getuid() : null;
}

/** null for an entry that is gone, as removal treats it. */
function missingAsNull(error) {
  if (error?.code === "ENOENT") return null;
  throw error;
}

// Linux's O_PATH (Node names none): a folder opened for where it is alone, which needs no permission on it, so one no
// one may enter is still held. Opened so, and never through a link, each folder's permission is changed and its entries
// read through what was opened (/proc/self/fd/<n>), and each folder below is opened through it: a folder a session's
// process swaps for a link after it was opened cannot lead the repair to what the link names (filesBeneath.js holds its
// folders the same way).
const O_PATH = 0o10000000;
const HELD_FOLDER_FLAGS = O_PATH | constants.O_DIRECTORY | constants.O_NOFOLLOW;

/** The permission `info` gives, with the owner's read, write and search added, or null when it has them. */
function withOwnerAccess(info) {
  return (info.mode & OWNER_ACCESS) === OWNER_ACCESS ? null : (info.mode & 0o7777) | OWNER_ACCESS;
}

/**
 * Gives the owner read, write and search permission on `folder` and each folder
 * below it that is this account's, keeping their other bits (setgid, group).
 * @param {string} folder
 * @param {number | null} uid
 */
async function restoreOwnerAccess(folder, uid) {
  if (process.platform === "linux") return restoreHeldOwnerAccess(folder, uid);
  // Elsewhere each folder is looked at and changed by its path, which a swap racing it can redirect.
  const info = await lstat(folder).catch(missingAsNull);
  if (!info?.isDirectory() || (uid !== null && info.uid !== uid)) return;
  const mode = withOwnerAccess(info);
  if (mode !== null) await chmod(folder, mode);
  const entries = await readdir(folder, { withFileTypes: true }).catch(missingAsNull) || [];
  for (const entry of entries) {
    if (entry.isDirectory()) await restoreOwnerAccess(path.join(folder, entry.name), uid);
  }
}

/** restoreOwnerAccess on Linux, through folders held open; `folder` may name one through a held folder. */
async function restoreHeldOwnerAccess(folder, uid) {
  const handle = await open(folder, HELD_FOLDER_FLAGS).catch((error) => {
    // Gone, or a link (or no folder) now: nothing of it to open up.
    if (["ENOENT", "ENOTDIR", "ELOOP"].includes(error?.code)) return null;
    throw error;
  });
  if (!handle) return;
  try {
    const info = await handle.stat();
    if (uid !== null && info.uid !== uid) return;
    const held = `/proc/self/fd/${handle.fd}`;
    const mode = withOwnerAccess(info);
    if (mode !== null) await chmod(held, mode);
    const entries = await readdir(held, { withFileTypes: true }).catch(missingAsNull) || [];
    for (const entry of entries) {
      if (entry.isDirectory()) await restoreHeldOwnerAccess(path.join(held, entry.name), uid);
    }
  } finally {
    await handle.close();
  }
}

/**
 * Removes `target` and everything in it (a link is removed, never followed).
 * A missing target is no error unless `force` is false. `maxRetries` and
 * `retryDelay` are rm's own, for a tree something may still be closing.
 * @param {string} target
 * @param {{ force?: boolean, maxRetries?: number, retryDelay?: number }} [options]
 */
async function removeTree(target, options = {}) {
  const removal = { force: true, ...options, recursive: true };
  try {
    await rm(target, removal);
  } catch (error) {
    if (!PERMISSION_REFUSALS.has(error?.code)) throw error;
    await restoreOwnerAccess(path.resolve(target), processUid());
    await rm(target, removal);
  }
}

const FILE_JOBS_WORKER = new URL("./fileJobsWorker.js", import.meta.url);

/**
 * removeTree in a file job worker (fileJobs.js), off the editor's main thread: the same removal, guards and refusals,
 * and the same error when it fails, for a tree large enough that its walk would hold up requests (a check's copy).
 * @param {string} target
 * @param {{ force?: boolean, maxRetries?: number, retryDelay?: number }} [options]
 */
function removeTreeOffThread(target, options = {}) {
  return fileJobPool(FILE_JOBS_WORKER).run("removeTree", [target, options]);
}

export { removeTree, removeTreeOffThread };
