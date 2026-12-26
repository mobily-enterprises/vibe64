import { constants } from "node:fs";
import { lstat, mkdir, open, readdir, readlink, realpath, rename, rmdir, stat, unlink } from "node:fs/promises";
import path from "node:path";
import process from "node:process";

import { writeFileAtomic } from "@local/vibe64-atomic-file";
import { AppError } from "@jskit-ai/kernel/server/runtime/errors";

// Files below a folder a session can change: its source, its connected copies,
// its chat attachments, its drop zones, its artifacts, what its commands leave
// for the editor. The editor (which can read what the session cannot) opens,
// reads, lists, copies and serves them through this module, which owns one
// rule (the checkpoint child, which loads no package, opens its one file, the
// Git index, with O_NOFOLLOW itself: gitTurnCheckpoint.js):
//
// - The root must itself be a real folder, not a link; the folders above it are
//   the editor's own and are taken as named.
// - Below the root a link is followed only while where it leads stays below
//   the root (links: "inside", the default). A link that leads outside is
//   refused with vibe64_path_outside_root, naming the path, and nothing outside
//   the root is opened, even for a moment. Readers that have always refused
//   every link (the source editor, Files, attachments) pass links: "none" and
//   get vibe64_path_link instead.
//
// The editor's writes there (a file written, a folder made, an entry removed
// or renamed) take the same rule for every folder they pass, and never follow
// the last name: a file is written beside a link and renamed over it, a link
// is removed or renamed itself, and a folder removed with its contents is
// emptied through folders held open, so a folder swapped for a link meanwhile
// loses the link, never what it leads to. A path a session's own record names
// (a backup, a copy's place, a build folder) goes through these too, so one
// that climbs out of the root or leads out through a link is refused.
//
// On Linux each name is opened through the folder already held open
// (/proc/self/fd/<n>/<name>, without following a link), so a folder swapped for
// a link after it was checked cannot redirect what is opened. Elsewhere, where
// that is not available, the opened file must be the one its resolved path
// names below the root; that check is not proof against a swap racing it.

/**
 * The path from root to candidate, both resolved, when candidate is root or
 * inside it; null otherwise.
 */
function relativePathInside(rootPath = "", candidatePath = "") {
  const relative = path.relative(path.resolve(rootPath), path.resolve(candidatePath));
  return relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative) ? null : relative;
}

/**
 * A refusal the person sees: its own code and status, and the values its sentence names.
 */
function vibe64Error(message, code, { status = 400, ...fields } = {}) {
  return new AppError(status, message, { ...fields, code });
}

// Linux's own limit on links followed in one lookup.
const MAX_LINKS = 40;
const FOLDER_FLAGS = constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW;
// Never through a link, and never waiting on a FIFO.
const FILE_FLAGS = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
// Adds to a file that is there, never creating one, never through a link.
const APPEND_FLAGS = constants.O_WRONLY | constants.O_APPEND | constants.O_NOFOLLOW | constants.O_NONBLOCK;

/** @typedef {"inside" | "none"} BeneathLinks */
/**
 * @typedef {object} BeneathOptions
 * @property {BeneathLinks} [links] follow links that stay below the root ("inside", the default) or none
 * @property {string} [area] how a refusal names the root to the person, for example "the session source"
 * @property {string} [platform] the platform whose way of opening is used (tests)
 */

function fdPath(handle) {
  return `/proc/self/fd/${handle.fd}`;
}

function relativeNames(value = "") {
  return String(value).split(/[/\\]/u).filter((name) => name && name !== ".");
}

function shownPath(relativePath = "") {
  return relativeNames(relativePath).join("/") || ".";
}

function areaOf(options = {}) {
  return String(options.area || "").trim() || "its folder";
}

function outsideError(relativePath, options) {
  const shown = shownPath(relativePath);
  const area = areaOf(options);
  return vibe64Error(
    `“${shown}” is a link to a place outside ${area}, and Vibe64 does not follow links out of ${area}.`,
    "vibe64_path_outside_root",
    { status: 403, details: { path: shown }, params: { path: shown, area } }
  );
}

function linkError(relativePath, options) {
  const shown = shownPath(relativePath);
  const area = areaOf(options);
  return vibe64Error(
    `“${shown}” is or passes through a link, and Vibe64 does not follow links in ${area}.`,
    "vibe64_path_link",
    { status: 403, details: { path: shown }, params: { path: shown, area } }
  );
}

function rootLinkError(root, options) {
  const area = areaOf(options);
  return vibe64Error(
    `${area.charAt(0).toUpperCase()}${area.slice(1)} is a link, not a folder, and Vibe64 does not follow it.`,
    "vibe64_path_root_link",
    { status: 403, details: { path: root }, params: { area } }
  );
}

const SYSTEM_MESSAGES = Object.freeze({
  EACCES: "permission denied",
  ENOENT: "no such file or directory",
  ENOTDIR: "not a directory"
});

function systemError(code, message, relativePath) {
  return Object.assign(new Error(`${code}: ${message}, '${shownPath(relativePath)}'`), { code });
}

function linuxOpening(options = {}) {
  return (options.platform || process.platform) === "linux";
}

// A folder opened without following a link fails with ENOTDIR (or ELOOP) when
// its name is a link.
function swappedForLink(error) {
  return error?.code === "ENOTDIR" || error?.code === "ELOOP";
}

async function openRoot(root, options) {
  try {
    return await open(root, FOLDER_FLAGS);
  } catch (error) {
    if (swappedForLink(error) && (await lstat(root).catch(() => null))?.isSymbolicLink()) throw rootLinkError(root, options);
    throw error;
  }
}

/**
 * Where an opened root really is, as it is opened: its handle's /proc link,
 * read once, already names its real place (F29, 26 Dec 2026: a realpath of it,
 * which looks up every folder on the way, was a live editor's largest
 * filesystem call after lstat). Taken at the opening, so an absolute link is
 * checked against the root as opened, never against where it is moved to
 * before the link is reached. A folder removed since ("… (deleted)") or out of
 * reach names no real place: realpath answers for it, as it always did.
 */
async function realRootOf(rootHandle) {
  const named = await readlink(fdPath(rootHandle));
  if (path.isAbsolute(named) && !named.endsWith(" (deleted)")) return named;
  return realpath(fdPath(rootHandle));
}

async function closeAll(handles) {
  await Promise.all(handles.map((handle) => handle.close().catch(() => {})));
}

/**
 * Walks `relativePath` from the root through folders held open, following a
 * link only as the rule allows, and stops at the last name, which is no link.
 * Returns the folders it passed, still open (the caller closes them), the last
 * one holding `name`, and what `name` is; `name` is "" when the path names a
 * folder held (the root itself, or one it ends on through ".."). `realRoot` is
 * where the root really was when it was opened (realRootOf).
 */
async function locateBeneath(root, relativePath, options) {
  const links = options.links === "none" ? "none" : "inside";
  if (path.isAbsolute(String(relativePath || ""))) {
    throw vibe64Error("A path below a folder must be relative to it.", "vibe64_invalid_path_beneath");
  }
  const rootPath = path.resolve(root);
  const rootHandle = await openRoot(rootPath, options);
  const chain = [rootHandle];
  try {
    const realRoot = await realRootOf(rootHandle);
    let pending = relativeNames(relativePath);
    let followed = 0;
    const follow = () => {
      if (++followed > MAX_LINKS) throw systemError("ELOOP", "too many symbolic links encountered", relativePath);
    };
    while (pending.length) {
      const [name, ...rest] = pending;
      pending = rest;
      if (name === "..") {
        if (chain.length === 1) throw outsideError(relativePath, options);
        await chain.pop().close();
        continue;
      }
      const at = path.join(fdPath(chain.at(-1)), name);
      const entry = await lstat(at).catch((error) => {
        // The error names the path asked for, not the open folder it was looked up in.
        throw error?.code ? systemError(error.code, SYSTEM_MESSAGES[error.code] || "cannot look it up", relativePath) : error;
      });
      if (entry.isSymbolicLink()) {
        if (links === "none") throw linkError(relativePath, options);
        follow();
        const target = await readlink(at);
        if (path.isAbsolute(target)) {
          const inside = relativePathInside(realRoot, target) ?? relativePathInside(rootPath, target);
          if (inside === null) throw outsideError(relativePath, options);
          await closeAll(chain.splice(1));
          pending = [...relativeNames(inside), ...pending];
        } else {
          pending = [...relativeNames(target), ...pending];
        }
        continue;
      }
      if (!pending.length) return { chain, realRoot, folder: chain.at(-1), name, entry };
      if (!entry.isDirectory()) throw systemError("ENOTDIR", "not a directory", relativePath);
      const folder = await open(at, FOLDER_FLAGS).catch((error) => {
        // Swapped for a link or a file after the check: look at the name again.
        if (swappedForLink(error)) return null;
        throw error;
      });
      if (folder) {
        chain.push(folder);
      } else {
        follow();
        pending = [name, ...pending];
      }
    }
    // The path ended on a folder already held (the root, or one reached by "..", or by a link to "." or ".."), which
    // it names itself.
    return { chain, realRoot, folder: chain.at(-1), name: "", entry: await chain.at(-1).stat() };
  } catch (error) {
    await closeAll(chain);
    throw error;
  }
}

// How often an entry swapped for a link between its check and its opening is
// looked up again before the opening is refused as changed.
const SWAP_RETRIES = 3;

function changedError() {
  return vibe64Error("The file changed while it was being opened. Try again.", "vibe64_path_changed", { status: 409 });
}

/**
 * Locates `relativePath` and opens its last name through its open folder with
 * `openLast(at, located)`, looking again when that name was swapped for a link
 * meanwhile (ELOOP). Closes the folders it passed; returns what `openLast` gave.
 */
async function openLocated(root, relativePath, options, openLast) {
  for (let attempt = 0; attempt <= SWAP_RETRIES; attempt += 1) {
    const located = await locateBeneath(root, relativePath, options);
    try {
      return await openLast(located.name ? path.join(fdPath(located.folder), located.name) : "", located);
    } catch (error) {
      if (error?.code !== "ELOOP") throw error;
    } finally {
      await closeAll(located.chain);
    }
  }
  throw changedError();
}

/**
 * Where no folder can be held open: the path resolved now must stay below the
 * root (with links: "none", pass through no link), and the opened entry must be
 * the one that path names.
 */
async function openBeneathByPath(root, relativePath, options, flags) {
  const rootPath = path.resolve(root);
  const rootEntry = await lstat(rootPath);
  if (rootEntry.isSymbolicLink()) throw rootLinkError(rootPath, options);
  const realRoot = await realpath(rootPath);
  const candidate = path.resolve(rootPath, ...relativeNames(relativePath));
  if (relativePathInside(rootPath, candidate) === null) throw outsideError(relativePath, options);
  if (options.links === "none") {
    let current = rootPath;
    for (const name of path.relative(rootPath, candidate).split(path.sep).filter(Boolean)) {
      current = path.join(current, name);
      if ((await lstat(current)).isSymbolicLink()) throw linkError(relativePath, options);
    }
  }
  const resolved = await realpath(candidate);
  if (relativePathInside(realRoot, resolved) === null) throw outsideError(relativePath, options);
  const handle = await open(resolved, flags);
  try {
    const [opened, named] = await Promise.all([handle.stat({ bigint: true }), stat(resolved, { bigint: true })]);
    if (opened.dev !== named.dev || opened.ino !== named.ino) throw changedError();
  } catch (error) {
    await handle.close();
    throw error;
  }
  return { handle, realPath: resolved };
}

/**
 * Opens the file at `relativePath` below `root` for reading (or, with append,
 * for adding to its end; it must be there), by the rule above. The caller
 * closes the handle. `realPath` is where it was opened, below the root.
 * @param {string} root
 * @param {string} relativePath
 * @param {BeneathOptions & { append?: boolean }} [options]
 * @returns {Promise<{ handle: import("node:fs/promises").FileHandle, realPath: string }>}
 */
async function openFileBeneath(root, relativePath, options = {}) {
  return openFileLocated(root, relativePath, options, true);
}

/** openFileBeneath, with its realPath looked up only when `withRealPath`: a read or an append needs none. */
async function openFileLocated(root, relativePath, options, withRealPath) {
  const flags = options.append === true ? APPEND_FLAGS : FILE_FLAGS;
  if (!linuxOpening(options)) return openBeneathByPath(root, relativePath, options, flags);
  let realPath = "";
  const handle = await openLocated(root, relativePath, options, async (at, located) => {
    if (!at) throw systemError("EISDIR", "illegal operation on a directory", relativePath);
    const opened = await open(at, flags);
    if (!withRealPath) return opened;
    // Its place is its held folder's and its name: the file's own /proc link names a file renamed over since it was
    // opened "(deleted)", which resolves nowhere.
    try {
      realPath = path.join(await realpath(fdPath(located.folder)), located.name);
    } catch (error) {
      await opened.close();
      throw error;
    }
    return opened;
  });
  return { handle, realPath };
}

/**
 * Holds the folder at `relativePath` below `root` open while `perform` runs.
 * `at(name)` names an entry of that folder through the open folder on Linux,
 * so a folder swapped for a link meanwhile cannot redirect it; `realPath` is
 * the folder's place below the root.
 * @template T
 * @param {string} root
 * @param {string} relativePath
 * @param {(folder: { at: (name?: string) => string, handle: import("node:fs/promises").FileHandle, realPath: string }) => Promise<T>} perform
 * @param {BeneathOptions} [options]
 * @returns {Promise<T>}
 */
async function withFolderBeneath(root, relativePath, perform, options = {}) {
  let handle;
  let base;
  let realPath;
  if (linuxOpening(options)) {
    handle = await openLocated(root, relativePath, options, async (at, located) => {
      if (at) {
        if (!located.entry.isDirectory()) throw systemError("ENOTDIR", "not a directory", relativePath);
        return open(at, FOLDER_FLAGS).catch((error) => {
          // Swapped for a link after the check: look again (openLocated retries ELOOP).
          throw swappedForLink(error) ? systemError("ELOOP", "changed while it was opened", relativePath) : error;
        });
      }
      // A folder the walk holds (the root, or one it ended on): keep its handle open past the walk.
      located.chain.splice(located.chain.indexOf(located.folder), 1);
      return located.folder;
    });
    base = fdPath(handle);
    realPath = await realpath(base).catch(async (error) => {
      await handle.close();
      throw error;
    });
  } else {
    ({ handle, realPath } = await openBeneathByPath(root, relativePath, options, FOLDER_FLAGS));
    base = realPath;
  }
  try {
    if (!(await handle.stat()).isDirectory()) throw systemError("ENOTDIR", "not a directory", relativePath);
    return await perform({ at: (name = "") => path.join(base, name), handle, realPath });
  } finally {
    await handle.close();
  }
}

/**
 * The open file's bytes, read to at most one byte past `maxBytes`: the session can write the file, and one grown after
 * its size was taken is refused, never read whole (24 Dec 2026, security pass: a read to its end took whatever the
 * file held by then). Its buffer starts at the size the file had and grows only as the file does, so a small file read
 * under a large limit takes memory for what it holds, never for the limit.
 * @param {import("node:fs/promises").FileHandle} handle
 * @param {number} maxBytes
 * @param {number} size the file's size when it was opened
 * @param {string} relativePath
 */
async function readAtMost(handle, maxBytes, size, relativePath) {
  const limit = maxBytes + 1;
  let buffer = Buffer.allocUnsafe(Math.min(limit, size + 1));
  let total = 0;
  for (let read = 1; read; total += read) {
    if (total === buffer.length) {
      if (buffer.length === limit) break;
      const grown = Buffer.allocUnsafe(Math.min(limit, buffer.length * 2));
      buffer.copy(grown, 0, 0, total);
      buffer = grown;
    }
    ({ bytesRead: read } = await handle.read(buffer, total, buffer.length - total, total));
  }
  if (total > maxBytes) throw Object.assign(systemError("EFBIG", "file too large", relativePath), { size: total });
  return buffer.subarray(0, total);
}

/**
 * Reads the regular file at `relativePath` below `root`, by the rule above.
 * Refuses one larger than `maxBytes` (when given), reading no more than one byte past it.
 * @param {string} root
 * @param {string} relativePath
 * @param {BeneathOptions & { encoding?: BufferEncoding, maxBytes?: number }} [options]
 */
async function readFileBeneath(root, relativePath, options = {}) {
  const { handle } = await openFileLocated(root, relativePath, options, false);
  try {
    const entry = await handle.stat();
    if (!entry.isFile()) throw systemError("EISDIR", "not a regular file", relativePath);
    if (Number.isFinite(options.maxBytes)) {
      if (entry.size > options.maxBytes) {
        throw Object.assign(systemError("EFBIG", "file too large", relativePath), { size: entry.size });
      }
      const bytes = await readAtMost(handle, options.maxBytes, entry.size, relativePath);
      return options.encoding ? bytes.toString(options.encoding) : bytes;
    }
    return options.encoding ? handle.readFile(options.encoding) : handle.readFile();
  } finally {
    await handle.close();
  }
}

/**
 * Adds `data` to the end of the regular file at `relativePath` below `root`,
 * by the rule above; never creates it.
 * @param {string} root
 * @param {string} relativePath
 * @param {string | Uint8Array} data
 * @param {BeneathOptions} [options]
 */
async function appendFileBeneath(root, relativePath, data, options = {}) {
  const { handle } = await openFileLocated(root, relativePath, { ...options, append: true }, false);
  try {
    if (!(await handle.stat()).isFile()) throw systemError("EISDIR", "not a regular file", relativePath);
    await handle.appendFile(data);
  } finally {
    await handle.close();
  }
}

/**
 * Lists the folder at `relativePath` below `root`, by the rule above. With
 * withFileTypes, each entry says what it is itself: a link stays a link.
 * @param {string} root
 * @param {string} relativePath
 * @param {BeneathOptions & { withFileTypes?: boolean }} [options]
 */
async function readdirBeneath(root, relativePath, options = {}) {
  return withFolderBeneath(root, relativePath, ({ at }) => readdir(at(), {
    withFileTypes: options.withFileTypes === true
  }), options);
}

/**
 * What the entry at `relativePath` below `root` is, by the rule above: the
 * entry a link inside the root leads to, never one outside. With bigint, its
 * numbers are bigints (and its times have nanoseconds), as fs.stat's.
 * @param {string} root
 * @param {string} relativePath
 * @param {BeneathOptions & { bigint?: boolean }} [options]
 */
async function statBeneath(root, relativePath, options = {}) {
  const bigint = options.bigint === true;
  if (!linuxOpening(options)) {
    const { handle } = await openBeneathByPath(root, relativePath, options, constants.O_RDONLY | constants.O_NONBLOCK);
    try {
      return await handle.stat({ bigint });
    } finally {
      await handle.close();
    }
  }
  const located = await locateBeneath(root, relativePath, options);
  try {
    if (!bigint) return located.entry;
    return located.name
      ? await lstat(path.join(fdPath(located.folder), located.name), { bigint })
      : await located.folder.stat({ bigint });
  } finally {
    await closeAll(located.chain);
  }
}

/**
 * Where `relativePath` below `root` really is, by the rule above, for handing
 * to something that opens it by path itself (a command running as the
 * session, which cannot reach more than the session can).
 * @param {string} root
 * @param {string} relativePath
 * @param {BeneathOptions} [options]
 */
async function realPathBeneath(root, relativePath, options = {}) {
  if (!linuxOpening(options)) {
    const { handle, realPath } = await openBeneathByPath(root, relativePath, options, constants.O_RDONLY | constants.O_NONBLOCK);
    await handle.close();
    return realPath;
  }
  return openLocated(root, relativePath, options, async (at, located) => {
    if (!at) return located.folder === located.chain[0] ? located.realRoot : realpath(fdPath(located.folder));
    const resolved = await realpath(at);
    // A link swapped in after the check is looked at again.
    if (relativePathInside(located.realRoot, resolved) === null) throw systemError("ELOOP", "changed", relativePath);
    return resolved;
  });
}

/**
 * The folder holding the last name of `relativePath`, below the root, and that
 * name. A path naming the root itself, or ending in "..", names no entry that
 * can be written, made, removed or renamed.
 */
function parentAndName(relativePath) {
  if (path.isAbsolute(String(relativePath || ""))) {
    throw vibe64Error("A path below a folder must be relative to it.", "vibe64_invalid_path_beneath");
  }
  const names = relativeNames(relativePath);
  const name = names.at(-1);
  if (!name || name === "..") {
    throw vibe64Error(`“${shownPath(relativePath)}” names no entry below the folder.`, "vibe64_invalid_path_beneath");
  }
  return [names.slice(0, -1).join("/"), name];
}

/**
 * What the entry at `relativePath` below `root` is itself: a link stays a link,
 * never followed. The folders on the way take the rule above.
 * @param {string} root
 * @param {string} relativePath
 * @param {BeneathOptions & { bigint?: boolean }} [options]
 */
async function lstatBeneath(root, relativePath, options = {}) {
  if (!relativeNames(relativePath).length) return statBeneath(root, "", options);
  const [parent, name] = parentAndName(relativePath);
  return withFolderBeneath(root, parent, ({ at }) => lstat(at(name), { bigint: options.bigint === true }), options);
}

/**
 * Makes the folder at `relativePath` below `root` (with recursive, each missing
 * folder on the way, and none when it is there), by the rule above: a folder
 * is made only inside a folder already found below the root, and a path that
 * ends up anywhere but a folder below the root is refused.
 * @param {string} root
 * @param {string} relativePath
 * @param {BeneathOptions & { recursive?: boolean, mode?: number }} [options]
 */
async function mkdirBeneath(root, relativePath, options = {}) {
  const names = relativeNames(relativePath);
  const recursive = options.recursive === true;
  if (!recursive) parentAndName(relativePath);
  for (let index = recursive ? 0 : names.length - 1; index < names.length; index += 1) {
    if (names[index] === "..") continue;
    await withFolderBeneath(root, names.slice(0, index).join("/"), async ({ at }) => {
      await mkdir(at(names[index]), options.mode === undefined ? {} : { mode: options.mode }).catch((error) => {
        if (!recursive || error?.code !== "EEXIST") throw error;
      });
    }, options);
  }
  // What is there now must be a folder below the root (a link to one inside is).
  await withFolderBeneath(root, relativePath, async () => {}, options);
}

/**
 * Writes `content` to the file at `relativePath` below `root` whole, by the
 * rule above: writeFileAtomic's temporary file is made in the folder held
 * open and renamed over the last name, so a link there is replaced, never
 * written through. With createDirectory (the default) the missing folders on
 * the way are made first (mkdirBeneath, with directoryMode). Its other options
 * are writeFileAtomic's; content is anything a FileHandle's writeFile takes,
 * never a function, so the temporary file is written only through the handle
 * that made it.
 * @param {string} root
 * @param {string} relativePath
 * @param {string | Uint8Array | Iterable<any> | AsyncIterable<any>} content
 * @param {BeneathOptions & { createDirectory?: boolean, directoryMode?: number, durable?: boolean,
 *   exclusive?: boolean, fileMode?: number, createMode?: number, removeStale?: boolean,
 *   beforePublish?: (temporaryPath: string) => Promise<boolean | void> | boolean | void }} [options]
 */
async function writeFileBeneath(root, relativePath, content, options = {}) {
  if (typeof content === "function") throw new TypeError("writeFileBeneath writes content, not a function given a path.");
  const { area, createDirectory = true, directoryMode, links, platform, ...atomic } = options;
  const rule = { area, links, platform };
  const [parent, name] = parentAndName(relativePath);
  if (createDirectory && parent) await mkdirBeneath(root, parent, { ...rule, recursive: true, mode: directoryMode });
  return withFolderBeneath(root, parent, ({ at }) => writeFileAtomic(at(name), content, { ...atomic, createDirectory: false }), rule);
}

/**
 * Removes a folder's contents and then the folder, through folders held open
 * (on Linux): an entry swapped for a link after it was looked at is removed
 * itself, and nothing it leads to is touched.
 */
async function removeEntryAt(folder, name, linux) {
  const at = path.join(folder, name);
  if (!(await lstat(at)).isDirectory()) return unlink(at);
  const handle = await open(at, FOLDER_FLAGS).catch((error) => {
    if (swappedForLink(error)) return null;
    throw error;
  });
  if (!handle) return unlink(at);
  try {
    // A folder its owner cannot write keeps its entries (removeTree.js): the held folder gets its owner's
    // permission back first, when it is this account's.
    const info = await handle.stat();
    // readable-check: allow method-probe - platform object: process.getuid() exists only on POSIX
    const uid = typeof process.getuid === "function" ? process.getuid() : null;
    if ((info.mode & 0o700) !== 0o700 && (uid === null || info.uid === uid)) await handle.chmod((info.mode & 0o7777) | 0o700);
    const inside = linux ? fdPath(handle) : at;
    for (const entry of await readdir(inside)) await removeEntryAt(inside, entry, linux);
  } finally {
    await handle.close();
  }
  return rmdir(at);
}

/**
 * Removes the entry at `relativePath` below `root`, by the rule above for the
 * folders on the way; the entry itself is never followed: a link is removed,
 * not what it leads to, and a folder (only with recursive) is emptied as
 * removeEntryAt does. With force, an entry or folder that is not there is no
 * error.
 * @param {string} root
 * @param {string} relativePath
 * @param {BeneathOptions & { recursive?: boolean, force?: boolean }} [options]
 */
async function rmBeneath(root, relativePath, options = {}) {
  const [parent, name] = parentAndName(relativePath);
  try {
    await withFolderBeneath(root, parent, async ({ at }) => {
      const entry = await lstat(at(name)).catch((error) => {
        throw error?.code ? systemError(error.code, SYSTEM_MESSAGES[error.code] || "cannot look it up", relativePath) : error;
      });
      if (entry.isDirectory() && options.recursive !== true) {
        throw systemError("EISDIR", "is a directory, and removing it needs recursive", relativePath);
      }
      await removeEntryAt(at(), name, linuxOpening(options));
    }, options);
  } catch (error) {
    if (options.force === true && error?.code === "ENOENT") return;
    throw error;
  }
}

/**
 * Renames the entry at `fromPath` below `root` to `toPath` below `options.toRoot`
 * (`root` when not given), by the rule above for the folders on both ways; the
 * entry is never followed, and neither is a link at `toPath`, which it replaces.
 * @param {string} root
 * @param {string} fromPath
 * @param {string} toPath
 * @param {BeneathOptions & { toRoot?: string }} [options]
 */
async function renameBeneath(root, fromPath, toPath, options = {}) {
  const [fromParent, fromName] = parentAndName(fromPath);
  const [toParent, toName] = parentAndName(toPath);
  await withFolderBeneath(root, fromParent, (from) => withFolderBeneath(
    options.toRoot ?? root,
    toParent,
    (to) => rename(from.at(fromName), to.at(toName)),
    options
  ), options);
}

/**
 * Whether an error is this module's refusal of a link (out of the root, any
 * link where none are followed, or a root that is a link).
 */
function isBeneathRefusal(error) {
  return ["vibe64_path_outside_root", "vibe64_path_link", "vibe64_path_root_link"].includes(error?.code);
}

export {
  appendFileBeneath,
  isBeneathRefusal,
  lstatBeneath,
  mkdirBeneath,
  openFileBeneath,
  readdirBeneath,
  readFileBeneath,
  realPathBeneath,
  renameBeneath,
  rmBeneath,
  statBeneath,
  withFolderBeneath,
  writeFileBeneath
};
