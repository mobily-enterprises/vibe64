// A finished project archive is kept in the editor's private state (privateStores.js), which no session, agent or
// Preview reads: project-archives/<slug>/<bundle> there. A bundle is built where it always was, below the state root's
// project-archives, since its archives are written and listed by commands a host runs in units that have the private
// state hidden; once the project's state is removed its bundle moves into the private state, entry by entry, its
// manifest first and its lifecycle journal last, so a bundle whose journal is still in the old place has not finished
// moving and the next replay finishes it. The project's own private state (its Development Env values), which no such
// command can read, is copied by the editor straight into the private bundle, as private-state/, before the project's
// state is archived, and the bundle keeps it.

import { constants as fsConstants } from "node:fs";
import { copyFile, lstat, mkdir, readdir, readFile, rename, rmdir, unlink } from "node:fs/promises";
import path from "node:path";
import { privateProjectRoot, privateStatePath } from "@local/vibe64-core/server/privateStores";
import { PROJECT_ARCHIVE_LIFECYCLE, PROJECT_ARCHIVE_LIFECYCLE_KIND, PROJECT_ARCHIVE_MANIFEST } from "./projectArchiveBundle.js";

const PROJECT_ARCHIVE_ROOT = "project-archives";
const PRIVATE_STATE_FOLDER = "private-state";

/**
 * Where finished project archives are kept: project-archives in the editor's private state.
 * @param {string} systemRoot
 */
function privateArchiveRoot(systemRoot) {
  return privateStatePath(systemRoot, PROJECT_ARCHIVE_ROOT);
}

/**
 * Whether a bundle's lifecycle journal says its project's state is removed: the bundle is finished.
 * @param {any} lifecycle
 * @param {string} slug
 */
function finishedLifecycle(lifecycle, slug) {
  return lifecycle?.kind === PROJECT_ARCHIVE_LIFECYCLE_KIND && lifecycle.slug === slug &&
    lifecycle.steps?.["resources-removed"] === true && lifecycle.steps?.["source-removed"] === true &&
    lifecycle.steps?.["state-removal-started"] === true;
}

function missing(error) {
  return error?.code === "ENOENT" || error?.code === "ENOTDIR";
}

/** Copies the plain files and folders below source into target, keeping each file there; links are left out. */
async function copyTree(source, target) {
  let entries;
  try {
    entries = await readdir(source, { withFileTypes: true });
  } catch (error) {
    if (missing(error)) return;
    throw error;
  }
  await mkdir(target, { recursive: true, mode: 0o700 });
  for (const entry of entries) {
    const from = path.join(source, entry.name);
    const to = path.join(target, entry.name);
    if (entry.isDirectory()) {
      await copyTree(from, to);
    } else if (entry.isFile()) {
      await copyFile(from, to, fsConstants.COPYFILE_EXCL).catch(error => {
        if (error.code !== "EEXIST") throw error;
      });
    }
  }
}

/**
 * Copies the project's private state (privateProjectRoot) into the private bundle's private-state folder, once: what a
 * retry finds there is kept.
 * @param {{ privateBundlePath: string, projectRuntimeRoot: string }} options
 */
async function keepPrivateProjectState({ privateBundlePath, projectRuntimeRoot }) {
  const source = privateProjectRoot(projectRuntimeRoot);
  await copyTree(source, path.join(privateBundlePath, PRIVATE_STATE_FOLDER, path.basename(source)));
}

async function kindOf(file) {
  try {
    const info = await lstat(file);
    return info.isDirectory() ? "folder" : info.isFile() ? "file" : "other";
  } catch (error) {
    if (missing(error)) return "";
    throw error;
  }
}

async function sameFile(left, right) {
  const [a, b] = await Promise.all([readFile(left), readFile(right)]);
  return a.equals(b);
}

/**
 * Moves each entry below source into target; an entry the target already holds (a retry, or the state upgrade's copy
 * of a bundle that was finished but not moved yet) must be the same file, and the source's is then removed, but the
 * lifecycle journal, the bundle's own record, replaces the target's. Anything else is refused.
 */
async function moveEntries(source, target, order) {
  await mkdir(target, { recursive: true, mode: 0o700 });
  for (const name of (await readdir(source)).sort((a, b) => order(a) - order(b) || a.localeCompare(b))) {
    const from = path.join(source, name);
    const to = path.join(target, name);
    const [fromKind, toKind] = await Promise.all([kindOf(from), kindOf(to)]);
    if (!toKind || (name === PROJECT_ARCHIVE_LIFECYCLE && fromKind === "file" && toKind === "file")) {
      await rename(from, to);
    } else if (fromKind === "folder" && toKind === "folder") {
      await moveEntries(from, to, () => 0);
      await rmdir(from);
    } else if (fromKind === "file" && toKind === "file" && await sameFile(from, to)) {
      await unlink(from);
    } else {
      throw Object.assign(
        new Error(`The private copy of this project archive already holds a different ${name}; inspect both before retrying.`),
        { code: "vibe64_project_archive_private_conflict" }
      );
    }
  }
}

/**
 * Moves a finished bundle from where it was built into the private state, entry by entry: its manifest first, its
 * lifecycle journal last, so the move resumes where it stopped.
 * @param {{ bundlePath: string, privateBundlePath: string }} options
 */
async function moveBundleIntoPrivateState({ bundlePath, privateBundlePath }) {
  if (await kindOf(bundlePath) !== "folder") return;
  await moveEntries(
    bundlePath,
    privateBundlePath,
    name => name === PROJECT_ARCHIVE_MANIFEST ? 0 : name === PROJECT_ARCHIVE_LIFECYCLE ? 2 : 1
  );
  await rmdir(bundlePath);
  await rmdir(path.dirname(bundlePath)).catch(error => {
    if (!["ENOENT", "ENOTEMPTY", "EEXIST"].includes(error.code)) throw error;
  });
}

export { finishedLifecycle, keepPrivateProjectState, moveBundleIntoPrivateState, PROJECT_ARCHIVE_ROOT, privateArchiveRoot };
