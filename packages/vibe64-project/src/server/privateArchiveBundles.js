// A finished project archive is kept in the editor's private state (privateStores.js), which no session, agent or
// Preview reads: project-archives/<slug>/<bundle> there, which holds finished bundles alone. A bundle is built where it
// always was, below the state root's project-archives, since its archives are written and listed by commands a host
// runs in units that have the private state hidden. The project's own private state (its Development Env values),
// which no such command can read, is copied by the editor, before the project's state is archived, into the bundle's
// private part, which waits in the private state's building area: project-archives-building/<slug>/<bundle>.private-state.
// Once the project's state is removed, the bundle is finished by three renames on the same filesystem, never a copy:
// what was built joins the building area (project-archives-building/<slug>/<bundle>), its private part goes inside it
// (as private-state/), and the finished bundle joins the kept ones. Each rename is whole, so a replay finds the bundle in
// one place and finishes the renames left; a bundle already in the place a rename would take is refused, never merged.

import { constants as fsConstants } from "node:fs";
import { copyFile, lstat, mkdir, readdir, rename, rm, rmdir } from "node:fs/promises";
import path from "node:path";
import { ARCHIVES_BUILDING_FOLDER, privateProjectRoot, privateStatePath } from "@local/vibe64-core/server/privateStores";
import { PROJECT_ARCHIVE_LIFECYCLE_KIND } from "./projectArchiveBundle.js";

const PROJECT_ARCHIVE_ROOT = "project-archives";
const PRIVATE_STATE_FOLDER = "private-state";
const PRIVATE_PART_SUFFIX = `.${PRIVATE_STATE_FOLDER}`;

/**
 * Where finished project archives are kept: project-archives in the editor's private state.
 * @param {string} systemRoot
 */
function privateArchiveRoot(systemRoot) {
  return privateStatePath(systemRoot, PROJECT_ARCHIVE_ROOT);
}

/**
 * Where a bundle's private part waits while the bundle is built, and the finished bundle is assembled:
 * project-archives-building in the editor's private state.
 * @param {string} systemRoot
 */
function buildingArchiveRoot(systemRoot) {
  return privateStatePath(systemRoot, ARCHIVES_BUILDING_FOLDER);
}

/** A bundle's private part beside its place in the building area. */
function privatePartPath(buildingBundlePath) {
  return `${buildingBundlePath}${PRIVATE_PART_SUFFIX}`;
}

/** Whether a folder in the building area is a bundle's private part, not a bundle. */
function isPrivatePart(folder) {
  return folder.endsWith(PRIVATE_PART_SUFFIX);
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

/**
 * Copies the plain files and folders below source into target; links are left out. Each file is copied again over
 * what is there, since a copy an earlier run stopped inside is torn; what is there is removed first, so the copy
 * never writes through a link.
 */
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
      await rm(to, { force: true });
      await copyFile(from, to, fsConstants.COPYFILE_EXCL);
    }
  }
}

/**
 * Copies the project's private state (privateProjectRoot) into the bundle's private part, which waits in the building
 * area beside the bundle's place there. A retry, which runs until state-archived is recorded, copies every file again:
 * the original stays until then, and a file an earlier run stopped inside is never kept torn.
 * @param {{ buildingBundlePath: string, projectRuntimeRoot: string }} options
 */
async function keepPrivateProjectState({ buildingBundlePath, projectRuntimeRoot }) {
  const source = privateProjectRoot(projectRuntimeRoot);
  await copyTree(source, path.join(privatePartPath(buildingBundlePath), path.basename(source)));
}

async function present(file) {
  try {
    await lstat(file);
    return true;
  } catch (error) {
    if (missing(error)) return false;
    throw error;
  }
}

function conflict(name, taken) {
  return Object.assign(
    new Error(`The private state already holds ${taken} for the project archive ${name}; inspect both before retrying.`),
    { code: "vibe64_project_archive_private_conflict" }
  );
}

async function removeEmptyFolder(folder) {
  await rmdir(folder).catch(error => {
    if (!["ENOENT", "ENOTEMPTY", "EEXIST"].includes(error.code)) throw error;
  });
}

/**
 * Finishes a bundle into the private state by three renames (this file's header), each skipped once done, so a replay
 * finishes what an earlier run left: bundlePath (where it was built) into buildingBundlePath, its private part inside
 * it, and that into privateBundlePath. A place a rename would take that is already taken is refused, unchanged.
 * @param {{ bundlePath: string, buildingBundlePath: string, privateBundlePath: string }} options
 */
async function finishBundleIntoPrivateState({ bundlePath, buildingBundlePath, privateBundlePath }) {
  const name = path.basename(privateBundlePath);
  const part = privatePartPath(buildingBundlePath);
  const inside = path.join(buildingBundlePath, PRIVATE_STATE_FOLDER);
  if (await present(bundlePath)) {
    if (await present(buildingBundlePath)) throw conflict(name, "a bundle being finished");
    if (await present(privateBundlePath)) throw conflict(name, "a finished bundle");
    await mkdir(path.dirname(buildingBundlePath), { recursive: true, mode: 0o700 });
    await rename(bundlePath, buildingBundlePath);
    await removeEmptyFolder(path.dirname(bundlePath));
  }
  if (await present(part)) {
    if (await present(inside)) throw conflict(name, "two private parts");
    await rename(part, inside);
  }
  if (await present(buildingBundlePath)) {
    if (await present(privateBundlePath)) throw conflict(name, "a finished bundle");
    await mkdir(path.dirname(privateBundlePath), { recursive: true, mode: 0o700 });
    await rename(buildingBundlePath, privateBundlePath);
    await removeEmptyFolder(path.dirname(buildingBundlePath));
  }
}

export {
  buildingArchiveRoot,
  finishBundleIntoPrivateState,
  finishedLifecycle,
  isPrivatePart,
  keepPrivateProjectState,
  PROJECT_ARCHIVE_ROOT,
  privateArchiveRoot
};
