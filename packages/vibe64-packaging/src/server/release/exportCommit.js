import { lutimes, mkdir, readdir, symlink } from "node:fs/promises";
import path from "node:path";

import { publishError } from "../errors.js";
import { COMMIT_ID, releaseGit } from "../git.js";
import { mkdirBeneath, readdirBeneath, withFolderBeneath, writeFileBeneath } from "@local/vibe64-execution/server/filesBeneath";

// The export folder is often one a session or the project's own code can write (the release's work folder, the
// workspace's temporary folder): every entry is made through the folders held open and never through a link, so a
// folder swapped for one meanwhile is refused, never written through.
const NO_LINKS = Object.freeze({ links: "none", area: "the release's export folder" });
// The most of the commit's file bytes one Git read carries; a larger file is read on its own.
const BATCH_BYTES = 32 * 1024 * 1024;
const TREE_ENTRY = /^(\d{6}) (blob|commit|tree) ([0-9a-f]{40}|[0-9a-f]{64}) +(-|\d+)\t([\s\S]+)$/u;
// What Git itself refuses to check out: a name that leaves the folder, or one that is Git's own.
const REFUSED_NAME = /^(?:|\.|\.\.|\.git)$/iu;

function git(projectRoot, args, options = {}) {
  return releaseGit(projectRoot, args, { code: "VIBE64_PUBLISH_EXPORT_FAILED", ...options });
}

function isExcluded(file, exclude) {
  return exclude.some((entry) => {
    const prefix = String(entry).replace(/^\/+|\/+$/gu, "");
    return file === prefix || file.startsWith(`${prefix}/`);
  });
}

/**
 * The commit's tree, every entry with its mode, kind, object and size, and its path checked as Git checks one before
 * writing it.
 */
async function commitEntries(projectRoot, commit, exclude) {
  const listing = await git(projectRoot, ["ls-tree", "-r", "-z", "-l", "--full-tree", commit], { maxBuffer: 256 * 1024 * 1024 });
  const entries = [];
  for (const record of listing.split("\0")) {
    if (!record) continue;
    const match = TREE_ENTRY.exec(record);
    if (!match) throw publishError("VIBE64_PUBLISH_EXPORT_FAILED", "Git listed the commit's files in a form Vibe64 does not read.");
    const [, mode, kind, object, size, file] = match;
    if (file.split("/").some((name) => REFUSED_NAME.test(name))) {
      throw publishError("VIBE64_PUBLISH_EXPORT_PATH_INVALID", `The commit holds a path Vibe64 does not write: ${JSON.stringify(file)}.`);
    }
    if (!isExcluded(file, exclude)) entries.push({ mode, kind, object, size: size === "-" ? 0 : Number(size), file });
  }
  return entries.sort((left, right) => (left.file < right.file ? -1 : left.file > right.file ? 1 : 0));
}

/** Groups of blobs whose bytes together stay within BATCH_BYTES (a larger one alone). */
function batches(blobs) {
  const groups = [];
  let current = [];
  let bytes = 0;
  for (const blob of blobs) {
    if (current.length && bytes + blob.size > BATCH_BYTES) {
      groups.push(current);
      current = [];
      bytes = 0;
    }
    current.push(blob);
    bytes += blob.size;
  }
  if (current.length) groups.push(current);
  return groups;
}

/** Each blob's bytes, by object, read through one `git cat-file --batch`. */
async function readBlobs(projectRoot, group) {
  const objects = [...new Set(group.map((blob) => blob.object))];
  const total = group.reduce((sum, blob) => sum + blob.size, 0);
  const output = await git(projectRoot, ["cat-file", "--batch"], {
    stdin: `${objects.join("\n")}\n`,
    outputEncoding: "base64",
    maxBuffer: Math.ceil(((total + objects.length * 200) * 4) / 3) + 1024
  });
  const bytes = Buffer.from(output, "base64");
  const contents = new Map();
  let at = 0;
  for (const object of objects) {
    const end = bytes.indexOf(10, at);
    const header = end < 0 ? [] : bytes.subarray(at, end).toString("utf8").split(" ");
    if (header[0] !== object || header[1] !== "blob" || !/^\d+$/u.test(header[2] || "")) {
      throw publishError("VIBE64_PUBLISH_EXPORT_FAILED", `Git did not return the commit's file ${object}.`);
    }
    const size = Number(header[2]);
    contents.set(object, bytes.subarray(end + 1, end + 1 + size));
    at = end + 1 + size + 1;
  }
  return contents;
}

/** Writes one entry of the commit below `root`, through no link. */
async function writeEntry(root, entry, content) {
  const parent = path.posix.dirname(entry.file) === "." ? "" : path.posix.dirname(entry.file);
  const name = path.posix.basename(entry.file);
  if (parent) await mkdirBeneath(root, parent, { ...NO_LINKS, recursive: true });
  if (entry.kind === "commit") {
    // A submodule: an empty folder, as Git's own checkout leaves one it has not checked out.
    await mkdirBeneath(root, entry.file, NO_LINKS);
  } else if (entry.mode === "120000") {
    await withFolderBeneath(root, parent, ({ at }) => symlink(content.toString("utf8"), at(name)), NO_LINKS);
  } else {
    // Git's own modes, which the process's umask narrows as it narrows Git's.
    const createMode = entry.mode === "100755" ? 0o777 : 0o666;
    await writeFileBeneath(root, entry.file, content, { ...NO_LINKS, createDirectory: false, durable: false, createMode });
  }
}

/** Gives every entry below `root` the commit's time, deepest first, never through a link. */
async function setTimesBeneath(root, relative, seconds) {
  await withFolderBeneath(root, relative, async ({ at, handle }) => {
    for (const entry of await readdir(at(), { withFileTypes: true })) {
      if (entry.isDirectory()) await setTimesBeneath(root, relative ? `${relative}/${entry.name}` : entry.name, seconds);
      else await lutimes(at(entry.name), seconds, seconds);
    }
    await handle.utimes(seconds, seconds);
  }, NO_LINKS);
}

/**
 * A release builds from exactly one saved commit, never from a working tree. This writes that commit's files into a
 * fresh folder, each exactly as committed, from Git's own objects: Git only reads the repository (its own index, HEAD
 * and worktree are untouched, and it writes nothing anywhere), and the editor makes every folder, file and link through
 * the folders it holds open, so a folder swapped for a link meanwhile is refused, never written through. Every entry gets
 * the commit's time, so builds that record file times are reproducible.
 *
 * `exclude` names top-level-relative paths (folders or files) left out of the export, such as the project's Genesis
 * and agent files for a package build.
 */
async function exportSavedCommit({ projectRoot, commit, directory, exclude = [] } = {}) {
  if (typeof projectRoot !== "string" || !path.isAbsolute(projectRoot)) {
    throw publishError("VIBE64_PUBLISH_EXPORT_ROOT_INVALID", "The project root must be an absolute path.");
  }
  if (!COMMIT_ID.test(commit || "")) throw publishError("VIBE64_PUBLISH_EXPORT_COMMIT_INVALID", "Export needs a full commit id.");
  if (typeof directory !== "string" || !path.isAbsolute(directory)) {
    throw publishError("VIBE64_PUBLISH_EXPORT_FOLDER_INVALID", "The export folder must be an absolute path.");
  }
  const parent = path.dirname(directory);
  const name = path.basename(directory);
  await mkdir(parent, { recursive: true });
  await mkdirBeneath(parent, name, NO_LINKS).catch((error) => {
    if (error?.code !== "EEXIST") throw error;
  });
  // A folder that is there already must be an empty folder, not a link to one.
  if ((await readdirBeneath(parent, name, NO_LINKS)).length) {
    throw publishError("VIBE64_PUBLISH_EXPORT_FOLDER_NOT_EMPTY", "The export folder must be new or empty.");
  }
  const entries = await commitEntries(projectRoot, commit, exclude);
  const blobs = entries.filter((entry) => entry.kind === "blob");
  for (const entry of entries.filter((one) => one.kind === "commit")) await writeEntry(directory, entry);
  for (const group of batches(blobs)) {
    const contents = await readBlobs(projectRoot, group);
    for (const entry of group) await writeEntry(directory, entry, contents.get(entry.object));
  }
  const commitTime = Number(await git(projectRoot, ["show", "-s", "--format=%ct", commit]));
  await setTimesBeneath(directory, "", commitTime);
  return { directory, commit, commitTime };
}

export { exportSavedCommit };
