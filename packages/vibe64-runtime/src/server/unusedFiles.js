import { lstat, readdir, rmdir, stat, unlink } from "node:fs/promises";
import path from "node:path";
import { removeTree } from "@local/vibe64-execution/server/removeTree";

// What has gone unused for a day goes: one rule for a session's temporary folder (sessionTempFolder.js) and for the
// caches a host shares between its sessions, whatever stack filled them. A regular file is unused when both its
// modification and its access time are older than that (Linux's relatime still moves atime forward once a day on a
// read) and no process of this account holds it open or works in it. A top-level entry of a folder that holds a
// program (an executable file) anywhere inside is one installation, such as a downloaded browser: some of its files are
// never read even while it is used every day, so it is used while anything in it was, and goes whole or not at all.
// Only this account's own files go; links and special files are never followed, another filesystem mounted below is
// never entered, and the folders named are kept themselves.
// npm's cache (`_cacache`) finds content through its index: an index entry whose content went makes npm fail ("Invalid
// response body while trying to fetch ...: ENOENT", a test machine, 19 Dec 2026), so once any content file goes, the
// cache's whole index goes too, and npm takes each lookup as a miss (it still finds content by its integrity).

const UNUSED_FILE_IDLE_MS = 86_400_000;
const NPM_CACHE_CONTENT = `${path.sep}_cacache${path.sep}content-v2${path.sep}`;

/** A race lost to the folder's own users (the entry went, or was filled again): a skip, not a failure. */
function raced(error) {
  if (["ENOENT", "ENOTDIR", "ENOTEMPTY", "EEXIST"].includes(error?.code)) return null;
  throw error;
}

/** The process's own uid, which a session's temporary folder must have, and whose files go. */
function processUid() {
  // readable-check: allow method-probe - platform object: process.getuid() exists only on POSIX
  return typeof process.getuid === "function" ? process.getuid() : null;
}

/**
 * The files and folders this account's processes hold open, or work in, as `dev:ino` (each `/proc/<pid>/fd/*` and
 * `/proc/<pid>/cwd` this account may read, followed with stat). Empty where there is no /proc: there, and for a file
 * opened after this look, the atime rule alone keeps what is in use.
 * @param {AbortSignal} [signal]
 */
async function filesHeldOpen(signal) {
  const held = new Set();
  const pids = await readdir("/proc").catch(() => []);
  for (const pid of pids) {
    if (!/^\d+$/u.test(pid)) continue;
    signal?.throwIfAborted();
    const links = await readdir(`/proc/${pid}/fd`).then((fds) => fds.map((fd) => `/proc/${pid}/fd/${fd}`), () => []);
    for (const link of [...links, `/proc/${pid}/cwd`]) {
      const info = await stat(link).catch(() => null);
      if (info) held.add(`${info.dev}:${info.ino}`);
    }
  }
  return held;
}

/**
 * The entry at `file` as `{ file, info, kind }`: `file` a regular file, `folder` one this account owns on the same
 * filesystem (entered), `link` a link (never followed), and `other` what is not to be touched (another account's,
 * another filesystem's, a socket, a device), never entered; null when it went meanwhile.
 */
async function entryAt(file, device, owned) {
  const info = await lstat(file).catch(raced);
  if (!info) return null;
  if (info.isSymbolicLink()) return { file, info, kind: "link" };
  if (!owned(info) || info.dev !== device || !(info.isFile() || info.isDirectory())) return { file, info, kind: "other" };
  return { file, info, kind: info.isDirectory() ? "folder" : "file" };
}

/** Everything below `folder` (entryAt), children before their folder. */
async function entriesBelow(folder, device, owned, signal) {
  const found = [];
  for (const name of await readdir(folder).catch(raced) || []) {
    signal?.throwIfAborted();
    const entry = await entryAt(path.join(folder, name), device, owned);
    if (!entry) continue;
    if (entry.kind === "folder") found.push(...await entriesBelow(entry.file, device, owned, signal));
    found.push(entry);
  }
  return found;
}

/**
 * Removes from each folder in `folders` (kept itself) what went unused for `maxIdleMs` (a day), as the file's opening
 * comment says. Then each folder below that holds nothing more and was last changed (before this pass) longer ago
 * goes too. An entry that went or changed meanwhile is skipped; a folder that can't be read is an issue naming it.
 * @param {string[]} folders
 * @param {{ now?: () => number, maxIdleMs?: number, dryRun?: boolean, signal?: AbortSignal, held?: Set<string> }} [options]
 * @returns {Promise<{ reclaimedBytes: number, removed: number, retained: number, eligibleBytes: number,
 *   eligibleCount: number, issues: Array<{ code: string, path?: string }> }>}
 */
async function expireUnusedFiles(folders, { now = Date.now, maxIdleMs = UNUSED_FILE_IDLE_MS, dryRun = false, signal, held } = {}) {
  const result = { reclaimedBytes: 0, removed: 0, retained: 0, eligibleBytes: 0, eligibleCount: 0, issues: [] };
  if (!folders.length) return result;
  const uid = processUid();
  const owned = (info) => uid === null || info.uid === uid;
  const cutoff = now() - maxIdleMs;
  const holding = held || await filesHeldOpen(signal);
  const inUse = (info) => holding.has(`${info.dev}:${info.ino}`);
  const bytesOf = (info) => info.blocks * 512;
  // A file with other names frees nothing until its last one goes.
  const freedBy = (info) => (info.nlink === 1 ? bytesOf(info) : 0);
  // npm caches that lost content: their index goes once the pass is done.
  const npmCachesLosingContent = new Set();

  // Removes `entry` unless dryRun, counting it: whether it went.
  async function take(entry, bytes) {
    result.eligibleBytes += bytes;
    result.eligibleCount++;
    if (dryRun) return true;
    const gone = await (entry.kind === "folder" ? rmdir(entry.file) : unlink(entry.file)).then(() => true, raced);
    if (gone) {
      result.reclaimedBytes += bytes;
      result.removed++;
      const content = entry.file.indexOf(NPM_CACHE_CONTENT);
      if (content >= 0) npmCachesLosingContent.add(path.join(entry.file.slice(0, content), "_cacache"));
    }
    return Boolean(gone);
  }

  // One installation: removed whole once nothing in it was used, or kept whole.
  async function expireInstallation(top, below) {
    const entries = [...below, top];
    const used = entries.some(({ info, kind }) =>
      kind === "other" || inUse(info) || info.mtimeMs >= cutoff || (kind === "file" && info.atimeMs >= cutoff));
    if (used) {
      result.retained += entries.filter(({ kind }) => kind === "file").length;
      return;
    }
    for (const entry of entries) {
      signal?.throwIfAborted();
      if (!await take(entry, entry.kind === "file" ? freedBy(entry.info) : bytesOf(entry.info)) && !dryRun) return;
    }
  }

  // Each file on its own; then each folder left with nothing in it.
  async function expireEach(entries) {
    const keptBelow = new Set();
    const keep = (file) => {
      for (let at = path.dirname(file); !keptBelow.has(at) && at !== path.dirname(at); at = path.dirname(at)) keptBelow.add(at);
    };
    for (const entry of entries) {
      signal?.throwIfAborted();
      const { file, info, kind } = entry;
      if (kind === "link" || kind === "other") {
        keep(file);
      } else if (kind === "folder") {
        // The folder's mtime as it was before this pass emptied it; its atime moves with every listing, this one's too.
        if (keptBelow.has(file) || info.mtimeMs >= cutoff || inUse(info) || !await take(entry, bytesOf(info))) keep(file);
      } else if (info.mtimeMs >= cutoff || info.atimeMs >= cutoff || inUse(info)) {
        result.retained++;
        keep(file);
      } else if (!await take(entry, freedBy(info)) && !dryRun) {
        keep(file);
      }
    }
  }

  for (const folder of folders) {
    signal?.throwIfAborted();
    try {
      const info = await lstat(folder).catch(raced);
      if (!info || !info.isDirectory()) continue;
      for (const name of await readdir(folder).catch(raced) || []) {
        signal?.throwIfAborted();
        const entry = await entryAt(path.join(folder, name), info.dev, owned);
        if (!entry) continue;
        // A top-level entry and what is below it, judged together when it holds a program.
        const below = entry.kind === "folder" ? await entriesBelow(entry.file, info.dev, owned, signal) : [];
        const program = below.some(({ info: found, kind }) => kind === "file" && (found.mode & 0o111) !== 0);
        await (program ? expireInstallation(entry, below) : expireEach([...below, entry]));
      }
    } catch (error) {
      signal?.throwIfAborted();
      result.issues.push({ code: error?.code || "unused_file_expiry_deferred", path: folder });
    }
  }
  for (const cache of npmCachesLosingContent) {
    await removeTree(path.join(cache, "index-v5"))
      .catch(() => result.issues.push({ code: "npm_cache_index_kept", path: cache }));
  }
  return result;
}

export { UNUSED_FILE_IDLE_MS, expireUnusedFiles, filesHeldOpen, processUid };
