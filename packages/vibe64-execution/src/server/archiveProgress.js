// Archives are stopped only when they hang, never for their size (15 Dec 2026: a 9.6 GB project's deletion was cut
// off after a fixed two minutes of tar on every try). A pack runs while the archive it writes keeps growing
// (runWhileGrowing); any archive command also keeps an overall bound worked out from the bytes it handles
// (archiveLimitMs), which only catches a run that never ends.
import { lstat, readdir, stat } from "node:fs/promises";
import path from "node:path";

const MIB = 1024 * 1024;
/** How long an archive may stop growing before its pack counts as hung. */
const ARCHIVE_STALL_MS = 5 * 60_000;
/** How often a pack's archive is looked at. */
const ARCHIVE_WATCH_EVERY_MS = 5_000;

/**
 * The overall bound of an archive command over `bytes`: ten minutes plus one second per MiB (at least 1 MiB/s). A
 * hang catcher, never a size limit.
 * @param {number} bytes
 */
function archiveLimitMs(bytes = 0) {
  return 10 * 60_000 + Math.ceil(Math.max(0, Number(bytes) || 0) / MIB) * 1_000;
}

/**
 * The bytes of the regular files below `root` (itself counted when it is a file), leaving out each path relative to
 * `root` that matches one of `exclude` (tar's own exclude patterns, `*` matching one path segment) and everything below
 * it. Symbolic links count their own size and are never followed. What is gone or can't be read when measured counts
 * nothing: the bytes only set a bound, and tar refuses what it can't pack in its own words.
 * @param {string} root
 * @param {{ exclude?: string[] }} [options]
 */
async function archiveBytes(root, { exclude = [] } = {}) {
  const excluded = (relative) => relative && exclude.some((pattern) => path.matchesGlob(relative, pattern));
  const unmeasurable = (error) => {
    if (["EACCES", "ENOENT", "ENOTDIR", "EPERM"].includes(error?.code)) return null;
    throw error;
  };
  const walk = async (absolute, relative) => {
    if (excluded(relative)) return 0;
    const info = await lstat(absolute).catch(unmeasurable);
    if (!info?.isDirectory()) return info?.isFile() || info?.isSymbolicLink() ? info.size : 0;
    let total = 0;
    for (const entry of await readdir(absolute).catch(unmeasurable) ?? []) {
      total += await walk(path.join(absolute, entry), relative ? `${relative}/${entry}` : entry);
    }
    return total;
  };
  return walk(root, "");
}

/** The size of `file`, 0 while it doesn't exist yet. */
async function sizeOf(file) {
  try {
    return (await stat(file)).size;
  } catch (error) {
    if (error?.code === "ENOENT") return 0;
    throw error;
  }
}

/**
 * Runs `run(signal)`, a command writing the archive at `watch`, and stops it (the signal aborts) once the archive
 * hasn't grown for `stallMs`: the answer is then a refusal coded `vibe64_archive_stalled`. Otherwise it answers what
 * `run` answered. The caller passes the signal on to the command, with `timeout: archiveLimitMs(bytes)`.
 * @template T
 * @param {(signal: AbortSignal) => Promise<T>} run
 * @param {{ watch: string, stallMs?: number, everyMs?: number,
 *   timers?: { now: () => number, setInterval: typeof setInterval, clearInterval: typeof clearInterval } }} options
 * @returns {Promise<T>}
 */
async function runWhileGrowing(run, {
  watch,
  stallMs = ARCHIVE_STALL_MS,
  everyMs = ARCHIVE_WATCH_EVERY_MS,
  timers = { now: Date.now, setInterval, clearInterval }
}) {
  const controller = new AbortController();
  let size = 0;
  let grewAt = timers.now();
  let stalled = false;
  let looking = false;
  const timer = timers.setInterval(async () => {
    if (looking || stalled) return;
    looking = true;
    try {
      const now = await sizeOf(watch).catch(() => size);
      if (now > size) {
        size = now;
        grewAt = timers.now();
      } else if (timers.now() - grewAt >= stallMs) {
        stalled = true;
        controller.abort();
      }
    } finally {
      looking = false;
    }
  }, everyMs);
  try {
    const result = await run(controller.signal);
    if (!stalled) return result;
    // The archive is written to a temporary file that is published only once complete, so a stall removes nothing.
    // Its path goes in the cause, which the logs keep and a response never carries (a response carries the details).
    const minutes = Math.round(stallMs / 60_000);
    const error = new Error(`Packing the archive stopped growing for ${minutes} minutes, so it was cancelled and nothing was removed. `
      + "Try again, or ask the workspace owner to check the disk.", { cause: new Error(`${watch}: no growth for ${minutes} minutes`) });
    error.code = "vibe64_archive_stalled";
    error.result = result;
    throw error;
  } finally {
    timers.clearInterval(timer);
  }
}

export { ARCHIVE_STALL_MS, ARCHIVE_WATCH_EVERY_MS, archiveBytes, archiveLimitMs, runWhileGrowing };
