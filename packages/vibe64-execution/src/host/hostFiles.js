// Files and folders the helper opens as root: never through a link, and only where their owner and mode are
// as expected.

import {
  closeSync,
  constants as fsConstants,
  fchmodSync,
  fchownSync,
  fstatSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  opendirSync,
  openSync,
  readlinkSync,
  readSync,
  realpathSync,
  statSync
} from "node:fs";
import path from "node:path";
import process from "node:process";

const DIRECTORY_NO_FOLLOW = fsConstants.O_RDONLY | fsConstants.O_DIRECTORY | fsConstants.O_NOFOLLOW;
const NEW_FILE_NO_FOLLOW = fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_NOFOLLOW;
// Never through a link, and never waiting on a FIFO.
const FILE_NO_FOLLOW = fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK;

// Opens a directory without following a link, only when it is `uid`'s own and
// writable by no one else.
function openRootOwnedDirectory(directoryPath = "", uid = 0) {
  const descriptor = openSync(directoryPath, DIRECTORY_NO_FOLLOW);
  try {
    const stats = fstatSync(descriptor);
    if (!stats.isDirectory() || stats.uid !== uid || (stats.mode & 0o022) !== 0) {
      throw new Error(`Vibe64 refused ${directoryPath}: it is not a directory only root can change `
        + `(it must be a real folder owned by user ${uid} that group and others cannot write to).`);
    }
  } catch (error) {
    closeSync(descriptor);
    throw error;
  }
  return descriptor;
}

// A path through a directory root already holds open: whatever later replaces
// that directory's path, the name is looked up in the directory root opened.
function openedPath(directory, name = "") {
  return path.join(`/proc/self/fd/${directory}`, name);
}

// Makes a directory's entries durable: a file root renamed into it stays so
// after a power cut. The file's own data is synced before its rename.
function fsyncDirectory(directoryPath = "") {
  const descriptor = openSync(directoryPath, DIRECTORY_NO_FOLLOW);
  try {
    fsyncSync(descriptor);
  } finally {
    closeSync(descriptor);
  }
}

// Makes a directory unless its name is already taken; true when it made one.
function makeDirectory(directoryPath = "", mode = 0o777) {
  try {
    mkdirSync(directoryPath, { mode });
    return true;
  } catch (error) {
    if (error?.code !== "EEXIST") throw error;
    return false;
  }
}

function directoryEntryName(name = "") {
  const entry = String(name);
  if (!entry || entry === "." || entry === ".." || /[/\0]/u.test(entry)) {
    throw new Error("Vibe64 exec helper rejected an unsafe file name.");
  }
  return entry;
}

// Opens `directory`, whose path only root can rearrange, and then each of
// `parts` below it without following a link. The directory returned is the one
// reached through real directories, whatever replaces their paths afterwards.
function openDirectoryBelow(directory = "", parts = []) {
  let descriptor = openSync(directory, fsConstants.O_RDONLY | fsConstants.O_DIRECTORY);
  try {
    for (const part of parts) {
      const next = openSync(openedPath(descriptor, directoryEntryName(part)), DIRECTORY_NO_FOLLOW);
      closeSync(descriptor);
      descriptor = next;
    }
  } catch (error) {
    closeSync(descriptor);
    throw error;
  }
  return descriptor;
}

// A file named in a refusal, as its folder's path and its name: the folder is whatever the open descriptor now is
// (never its content), or the bare name when the system cannot say.
function describeOpened(directory, name = "") {
  try {
    return path.join(readlinkSync(`/proc/self/fd/${directory}`), name);
  } catch {
    return name;
  }
}

// Reads one regular file of `uid` from a directory root holds open: never
// through a link, never waiting on a FIFO, never more than maxBytes, and never
// repeating what it read in an error.
function readOwnedFile(directory, name = "", { maxBytes = 0, othersMayWrite = true, uid = -1 } = {}) {
  const descriptor = openSync(openedPath(directory, directoryEntryName(name)), FILE_NO_FOLLOW);
  try {
    const stats = fstatSync(descriptor);
    if (!stats.isFile() || stats.uid !== uid || (!othersMayWrite && (stats.mode & 0o022) !== 0)) {
      throw Object.assign(new Error(`Vibe64 exec helper refused a file that is not its owner's regular file: ${describeOpened(directory, name)} `
        + `(it must be a regular file owned by user ${uid}${othersMayWrite ? "" : " that group and others cannot write to"}).`), {
        code: "EVIBE64UNSAFEFILE"
      });
    }
    const buffer = Buffer.alloc(maxBytes + 1);
    let length = 0;
    while (length < buffer.length) {
      const read = readSync(descriptor, buffer, length, buffer.length - length, null);
      if (read === 0) break;
      length += read;
    }
    if (length > maxBytes) {
      throw Object.assign(new Error(`Vibe64 exec helper refused a file that is too large: ${describeOpened(directory, name)} (at most ${maxBytes} bytes).`),
        { code: "EVIBE64UNSAFEFILE" });
    }
    return buffer.toString("utf8", 0, length);
  } finally {
    closeSync(descriptor);
  }
}

/**
 * Makes `entry` (a path through a folder root holds open) as root's own 0700 folder, gives it its owner and mode, and
 * returns it opened without following a link. Root makes each folder and hands it over before it makes anything in
 * it, so a run cut off in between leaves root's own empty 0700 folder, which no one else can make: that one is handed
 * over now. One that already holds something is handed over only below a folder only root can change, where nothing
 * but root's own unfinished folder can be (an older helper made folders in one it kept as root's); below one another
 * owner can change, it could be another folder of root's moved onto the path, and is never given away. One already
 * there otherwise is returned as it is, for the caller to check; `handedOver` says whether this call gave it its
 * owner.
 * @param {string} entry
 * @param {{ gid: number, mode: number, uid: number }} owner
 */
function openHandedOverDirectory(entry, { gid, mode, uid }) {
  makeDirectory(entry, 0o700);
  const descriptor = openSync(entry, DIRECTORY_NO_FOLLOW);
  try {
    const stats = fstatSync(descriptor);
    // A setgid parent's bit is inherited; mkdir gives nothing else beyond 0700.
    const handedOver = stats.uid === process.geteuid() && (stats.mode & 0o5777) === 0o700 &&
      (onlyRootChanges(statSync(path.dirname(entry))) || directoryEmpty(descriptor));
    if (handedOver) {
      fchownSync(descriptor, uid, gid);
      fchmodSync(descriptor, mode);
    }
    return { descriptor, handedOver };
  } catch (error) {
    closeSync(descriptor);
    throw error;
  }
}

// Whether only root can add, rename or remove a folder's entries: it is root's, and writable by no one else.
function onlyRootChanges(stats) {
  return stats.uid === process.geteuid() && (stats.mode & 0o022) === 0;
}

// Whether the folder root holds open has no entry, read through that descriptor and no further than its first.
function directoryEmpty(descriptor) {
  const directory = opendirSync(openedPath(descriptor));
  try {
    return directory.readSync() === null;
  } finally {
    directory.closeSync();
  }
}

// Makes each of `parts` below `root` a folder of `uid` where it is missing (group `gid`, mode `modes[i]`), never
// through a link, and refuses one that is anything else, or a `root` that is not `uid`'s folder below a parent only
// `parentUid` (root) can change. A unit hides a folder there only while it exists, and pins the folders above it
// only while each is a real folder whose path no one but root can move.
function ensureOwnedFolders(root = "", parts = [], { gid, modes = [], parentUid = 0, uid }) {
  const parent = lstatSync(path.dirname(root));
  if (!parent.isDirectory() || parent.uid !== parentUid || (parent.mode & 0o022) !== 0) {
    throw new Error(`Vibe64 exec helper needs ${path.dirname(root)} to be a folder only root can change.`);
  }
  let descriptor = openSync(root, DIRECTORY_NO_FOLLOW);
  try {
    let folder = root;
    for (const [index, part] of ["", ...parts].entries()) {
      if (part) {
        folder = path.join(folder, part);
        const entry = openedPath(descriptor, directoryEntryName(part));
        const next = openHandedOverDirectory(entry, { gid, mode: modes[index - 1], uid }).descriptor;
        closeSync(descriptor);
        descriptor = next;
      }
      if (fstatSync(descriptor).uid !== uid) {
        throw new Error(`Vibe64 exec helper refused ${folder}: it is not the workspace daemon's folder.`);
      }
    }
  } finally {
    closeSync(descriptor);
  }
}

function relativePathParts(parentPath = "", childPath = "") {
  const parent = String(parentPath || "").trim();
  const child = String(childPath || "").trim();
  if (!parent || !child) {
    return [];
  }
  const relative = path.relative(path.resolve(parent), path.resolve(child));
  if (!relative || relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    return [];
  }
  return relative.split(path.sep).filter(Boolean);
}

function canonicalPath(candidatePath, { allowMissingLeaf = false } = {}) {
  const resolved = path.resolve(candidatePath);
  if (allowMissingLeaf) {
    try {
      lstatSync(resolved);
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
      return path.join(realpathSync(path.dirname(resolved)), path.basename(resolved));
    }
  }
  return realpathSync(resolved);
}

export {
  canonicalPath,
  DIRECTORY_NO_FOLLOW,
  directoryEntryName,
  ensureOwnedFolders,
  fsyncDirectory,
  makeDirectory,
  NEW_FILE_NO_FOLLOW,
  openDirectoryBelow,
  openedPath,
  openHandedOverDirectory,
  openRootOwnedDirectory,
  readOwnedFile,
  relativePathParts
};
