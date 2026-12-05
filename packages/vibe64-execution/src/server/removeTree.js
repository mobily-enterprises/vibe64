import { chmod, lstat, readdir, rm } from "node:fs/promises";
import path from "node:path";
import process from "node:process";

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
// costs nothing more. A link is never followed, and another account's folder is
// left as it is: its removal still fails, saying so.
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

/**
 * Gives the owner read, write and search permission on `folder` and each folder
 * below it that is this account's, keeping their other bits (setgid, group).
 * @param {string} folder
 * @param {number | null} uid
 */
async function restoreOwnerAccess(folder, uid) {
  const info = await lstat(folder).catch(missingAsNull);
  if (!info?.isDirectory() || (uid !== null && info.uid !== uid)) return;
  if ((info.mode & OWNER_ACCESS) !== OWNER_ACCESS) await chmod(folder, (info.mode & 0o7777) | OWNER_ACCESS);
  const entries = await readdir(folder, { withFileTypes: true }).catch(missingAsNull) || [];
  for (const entry of entries) {
    if (entry.isDirectory()) await restoreOwnerAccess(path.join(folder, entry.name), uid);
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

export { removeTree };
