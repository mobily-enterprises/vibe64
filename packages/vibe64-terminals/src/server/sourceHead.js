// A source's HEAD commit, read from its Git folder's own files where that is plain, so a poll that only asks whether HEAD
// moved starts no Git: every process the editor starts waits for its own turn on a busy host, and the Passes list is
// asked on every open page's idle (26 Dec 2026). Only the plain layout is read: a real `.git` folder in the source, with
// no commondir, a HEAD that names a commit or a ref, and that ref loose or in packed-refs. Anything else (a `.git` file
// or link, a worktree's common folder, refs kept in a reftable, a file that is not a regular one or too long for one) is
// answered by Git itself, as before. Each file is opened without following a link and without waiting on a pipe, since
// the session's AI can write its own source's Git folder.
import { constants } from "node:fs";
import { lstat, open } from "node:fs/promises";
import path from "node:path";

import { sourceGit } from "./readCoverage/sourceGit.js";

const COMMIT = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u;
// A ref's name as Git keeps one below refs/, with no step out of the Git folder.
const REF_NAME = /^refs\/(?:[^/\0\\]+\/)*[^/\0\\]+$/u;
const HEAD_BYTES = 4096;
const PACKED_REFS_BYTES = 64 * 1024 * 1024;
// Git follows a symbolic ref this many times at most; deeper is left to Git.
const REF_DEPTH = 5;
// The last answer read from each source's packed-refs, by its path: the ref asked, its commit and the file's identity
// then (device, inode, size, modified and changed times). Git replaces packed-refs by renaming a new file over it, and
// any write changes its changed time, which no process can set, so an unchanged identity is an unchanged file: a poll
// at an idle source reads a packed-refs of thousands of refs once, not on every poll. The sources most recently asked.
const PACKED_ANSWERS_KEPT = 256;
// readable-check: allow no-process-state - per-process: a cache of a file's contents, checked against the file on every read
const packedAnswers = new Map();

// Thrown for a file that is there but no regular one Vibe64 reads: a link, a pipe, a device, a folder, or too long.
class NotPlain extends Error {
  constructor(file = "") {
    super(`${file || "The file"} is not a regular file Vibe64 reads.`);
    this.code = "vibe64_source_file_not_regular";
  }
}

/**
 * A regular file's text, or null when it is missing; NotPlain (vibe64_source_file_not_regular) for anything else. For
 * any file of a source a poll reads: opened without following a link and without waiting on a pipe, so a pipe, a link
 * to /dev/zero or a file past `limit` costs no thread and no memory.
 * @param {string} file @param {number} limit the most bytes a regular one holds
 * @returns {Promise<string | null>}
 */
async function regularText(file, limit) {
  let handle = null;
  try {
    handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const entry = await handle.stat();
    if (!entry.isFile() || entry.size > limit) throw new NotPlain(file);
    return await handle.readFile("utf8");
  } catch (error) {
    if (error?.code === "ENOENT" || error?.code === "ENOTDIR") return null;
    throw error instanceof NotPlain ? error : new NotPlain(file);
  } finally {
    await handle?.close();
  }
}

/** The commit a ref names in packed-refs, or null. */
function packedRef(text, name) {
  for (const line of text.split("\n")) {
    if (!line || line.startsWith("#") || line.startsWith("^")) continue;
    const [hash, ref] = line.split(" ");
    if (ref === name) return hash;
  }
  return null;
}

/** The commit `name` has in a Git folder's packed-refs ("" when it has none), read again only once the file changed. */
async function packedRefCommit(gitFolder, name) {
  const file = path.join(gitFolder, "packed-refs");
  const entry = await lstat(file, { bigint: true }).catch(() => null);
  const identity = entry?.isFile()
    ? `${entry.dev}:${entry.ino}:${entry.size}:${entry.mtimeNs}:${entry.ctimeNs}`
    : "";
  const kept = identity ? packedAnswers.get(file) : undefined;
  if (kept && kept.identity === identity && kept.name === name) return kept.commit;
  const packed = await regularText(file, PACKED_REFS_BYTES);
  const commit = packed === null ? "" : packedRef(packed, name) || "";
  packedAnswers.delete(file);
  if (identity) {
    // Kept with the identity read before the file was: a file changed meanwhile has another, and is read again.
    packedAnswers.set(file, { identity, name, commit });
    if (packedAnswers.size > PACKED_ANSWERS_KEPT) packedAnswers.delete(packedAnswers.keys().next().value);
  }
  return commit;
}

/** HEAD's commit from the Git folder's files, or NotPlain. @param {string} root */
async function headFromFiles(root) {
  const gitFolder = path.join(root, ".git");
  const folder = await lstat(gitFolder).catch(() => null);
  if (!folder?.isDirectory() || await lstat(path.join(gitFolder, "commondir")).then(() => true, () => false)) throw new NotPlain();
  let value = (await regularText(path.join(gitFolder, "HEAD"), HEAD_BYTES))?.trim() || "";
  for (let depth = 0; depth <= REF_DEPTH; depth += 1) {
    if (COMMIT.test(value)) return value;
    const name = value.startsWith("ref: ") ? value.slice(5).trim() : "";
    if (!REF_NAME.test(name) || name.split("/").some((part) => part === "." || part === "..")) throw new NotPlain();
    // A folder where the ref's file would be (refs/heads/a beside refs/heads/a/b) holds no loose ref; a link is Git's.
    const looseFile = path.join(gitFolder, name);
    const looseFolder = await lstat(looseFile).then((entry) => entry.isDirectory(), () => false);
    const loose = looseFolder ? null : await regularText(looseFile, HEAD_BYTES);
    if (loose !== null) {
      value = loose.trim();
      continue;
    }
    value = await packedRefCommit(gitFolder, name);
    if (!COMMIT.test(value)) throw new NotPlain();
  }
  throw new NotPlain();
}

/**
 * HEAD's commit in a source or connected copy: read from its Git folder's files where plain, else Git's
 * `rev-parse --verify HEAD^{commit}`, which throws (sourceGit) when the source cannot answer.
 * @param {string} root
 * @returns {Promise<string>}
 */
async function sourceHeadCommit(root) {
  try {
    return await headFromFiles(root);
  } catch {
    return (await sourceGit(root, ["rev-parse", "--verify", "HEAD^{commit}"])).trim();
  }
}

export { regularText as regularFileText, sourceHeadCommit };
