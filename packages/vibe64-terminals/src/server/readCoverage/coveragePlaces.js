// Where read coverage may look. It runs in the editor, which can read what a session cannot (the editor's private state,
// other sessions' folders), while every name it judges comes from the session: a query's paths and globs, a hook event's
// files and folders, a transcript's tool calls. So each is held to the session's source and its listed connected copies:
// a file is read, and a folder entered or globbed, only when its real path is inside one of them, and a file is read only
// up to FILE_MAX_BYTES. 24 Dec 2026, security pass: `coverage read '../../../<folder>/**'` listed and stat'ed files the
// session's units cannot see, a hook event naming such a file matched guessed content against it, and one naming a
// file of gigabytes made the editor read it whole.
import { constants } from "node:fs";
import { lstat, open, realpath, stat } from "node:fs/promises";
import path from "node:path";
import process from "node:process";

// Far more than any source file an agent reads (a log of 200,000 lines is 4 MB); a larger one counts as unreadable.
const FILE_MAX_BYTES = 16 * 1024 * 1024;
// Never through a link, and never waiting on a FIFO.
const FILE_FLAGS = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
const READ_CHUNK = 64 * 1024;
// A `..` a name holds: a path's part, or one of a glob's brace choices (`{..,src}`).
const CLIMBS = /(?:^|[/{,])\.\.(?:[/},]|$)/u;

/** Whether `file` (a real path) is `root` (a real path) or inside it. */
function isInside(root, file) {
  const relative = path.relative(root, file);
  return relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

// Each folder as named and where it really is; one that is not there is no place.
const realPlaces = async (folders) => (await Promise.all(folders
  .filter((folder) => typeof folder === "string" && path.isAbsolute(folder))
  .map(async (folder) => ({ named: path.resolve(folder), real: await realpath(folder).catch(() => null) }))))
  .filter((place) => place.real);

/**
 * At most `maxBytes` of an open file, from its start, or null when it holds more: never more than one byte past the
 * limit is read, however much the file grows meanwhile.
 * @param {import("node:fs/promises").FileHandle} handle
 * @param {number} maxBytes
 * @param {number} [knownSize] its size, when the caller has just stat'ed it
 */
async function readAtMost(handle, maxBytes, knownSize) {
  const chunks = [];
  let total = 0;
  let size = Math.min(knownSize ?? (await handle.stat()).size, maxBytes) + 1;
  for (;;) {
    const chunk = Buffer.alloc(Math.min(size, maxBytes + 1 - total));
    const { bytesRead } = await handle.read(chunk, 0, chunk.length, total);
    if (!bytesRead) break;
    chunks.push(chunk.subarray(0, bytesRead));
    total += bytesRead;
    if (total > maxBytes) return null;
    size = READ_CHUNK;
  }
  return Buffer.concat(chunks, total);
}

/**
 * The places below `roots`: what read coverage may stat, enter and read there.
 * @param {{ named: string, real: string }[]} roots
 * @param {number} maxBytes
 */
function placesWithin(roots, maxBytes) {
  const holds = (real) => roots.some((root) => isInside(root.real, real));
  // A path that does not even name a place inside is refused before anything is looked up.
  const named = (file) => typeof file === "string" && path.isAbsolute(file) &&
    roots.some((root) => isInside(root.named, path.resolve(file)) || isInside(root.real, path.resolve(file)));
  /** The real path of an absolute path when it is inside, else null. */
  const resolved = async (file) => {
    if (!named(file)) return null;
    const real = await realpath(file).catch(() => null);
    return real && holds(real) ? real : null;
  };
  // A file as read coverage takes one: a regular file itself, never a link, its real path inside.
  const regular = async (file) => named(file) && (await lstat(file).catch(() => null))?.isFile() ? resolved(file) : null;
  return Object.freeze({
    /** Whether an absolute path (a file or a folder) is inside. */
    contains: async (file) => Boolean(await resolved(file)),
    /** Whether an absolute path is a regular file inside, itself no link. */
    isFile: async (file) => Boolean(await regular(file)),
    /** Whether an absolute path is a folder inside. */
    async isFolder(folder) {
      const real = await resolved(folder);
      return Boolean(real && (await stat(real).catch(() => null))?.isDirectory());
    },
    /**
     * A regular file's text when it is inside and holds at most the limit, else null. On Linux the file opened is held
     * to the places again by its descriptor, so a folder swapped for a link after the check leads nowhere outside.
     */
    async text(file) {
      const real = await regular(file);
      if (!real) return null;
      const handle = await open(real, FILE_FLAGS).catch(() => null);
      if (!handle) return null;
      try {
        const opened = await handle.stat();
        if (!opened.isFile()) return null;
        if (process.platform === "linux" && !holds(await realpath(`/proc/self/fd/${handle.fd}`).catch(() => path.sep))) return null;
        return (await readAtMost(handle, maxBytes, opened.size))?.toString("utf8") ?? null;
      } finally {
        await handle.close();
      }
    },
    /** These places and `folders` too, where they are (an engine's own saved outputs). @param {string[]} folders */
    also: async (folders) => placesWithin([...roots, ...await realPlaces(folders)], maxBytes)
  });
}

/**
 * The places of a session's read coverage: its source and its connected copies.
 * @param {string} sourceRoot
 * @param {string[]} [connectedRoots]
 * @param {{ maxBytes?: number }} [options] maxBytes: the largest file read (tests)
 */
async function coveragePlaces(sourceRoot, connectedRoots = [], { maxBytes = FILE_MAX_BYTES } = {}) {
  return placesWithin(await realPlaces([sourceRoot, ...connectedRoots]), maxBytes);
}

/**
 * Where Claude Code keeps a conversation's saved outputs (`<conversation>/tool-results/`), from its transcript or a
 * helper agent's (`<conversation>/subagents/.../agent-<id>.jsonl`).
 * @param {string} transcript
 */
function savedOutputsFolder(transcript) {
  const stem = String(transcript).replace(/\.jsonl$/u, "");
  const helperAt = stem.lastIndexOf(`${path.sep}subagents${path.sep}`);
  return path.join(helperAt >= 0 ? stem.slice(0, helperAt) : stem, "tool-results");
}

export { CLIMBS, FILE_MAX_BYTES, coveragePlaces, readAtMost, savedOutputsFolder };
