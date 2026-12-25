import { lstat, readdir } from "node:fs/promises";
import path from "node:path";
import process from "node:process";

import { normalizeTargetRoot } from "./core.js";
import { trustedProjectRecordRoot } from "./trustedSessionRecords.js";
import {
  PROJECT_SLUG_MAX_LENGTH,
  PROJECT_SLUG_PATTERN
} from "../shared/projectSlug.js";
import { toText } from "@jskit-ai/kernel/shared/support/normalize";

function normalizeProjectSlug(value = "") {
  const slug = String(value || "").trim();
  if (!PROJECT_SLUG_PATTERN.test(slug)) {
    const error = new Error(
      "Project slug must start with a lowercase letter or number and contain only lowercase letters, numbers, underscores, or dashes."
    );
    error.code = "vibe64_invalid_project_slug";
    throw error;
  }
  if (slug.length > PROJECT_SLUG_MAX_LENGTH) {
    const error = new Error(`Project slug must be ${PROJECT_SLUG_MAX_LENGTH} characters or fewer.`);
    error.code = "vibe64_invalid_project_slug";
    throw error;
  }
  return slug;
}

const EXTERNAL_PROJECT_LOCAL_ROOTS_DIR = "projects";

/**
 * Offline maintenance inventories runtime state, including closed/deleting and
 * standalone projects, without creating directories or recovering project state.
 * A link among them is refused, for a person to inspect before an upgrade; with
 * `links: "skip"` it is left out, never followed: the session view reads this at
 * every execution's start, and a link a session planted there (the folder is the
 * daemon's, which every session runs as) must stop no one's executions.
 * @param {string} systemRoot
 * @param {{ links?: "refuse" | "skip" }} [options]
 */
async function listProjectRuntimeRoots(systemRoot, { links = "refuse" } = {}) {
  if (!path.isAbsolute(systemRoot || "") || path.resolve(systemRoot) === path.parse(systemRoot).root) {
    throw new Error("Project state inventory requires an absolute, non-root system directory.");
  }
  const root = path.join(systemRoot, EXTERNAL_PROJECT_LOCAL_ROOTS_DIR);
  let entries;
  try {
    if (!(await lstat(root)).isDirectory()) throw new Error("Project state inventory requires a regular projects directory.");
    entries = await readdir(root, { withFileTypes: true });
  } catch (error) {
    if (error.code === "ENOENT") return [];
    throw error;
  }
  if (links !== "skip" && entries.some((entry) => entry.isSymbolicLink())) {
    throw new Error("Project state inventory contains a symbolic link. Inspect it before upgrading.");
  }
  return entries.filter((entry) => entry.isDirectory()).map((entry) => path.join(root, entry.name)).sort();
}

const PROJECT_STATE_SLUG_PATTERN = /^[a-z0-9][a-z0-9_-]*$/u;
const PROJECT_RECORD_FILE = "project.json";
const PROJECT_SESSIONS_DIR = "sessions";
const PROJECT_STAGING_DIR = "staging";
const PROJECT_CANONICAL_REPOSITORY_DIR = "canonical-repository";
const PROJECT_GITHUB_MIRROR_DIR = "github-mirror";
const PROJECT_REPOSITORY_DIR = "repository.git";
const PROJECT_RUNTIME_DIR = "runtime";
const PROJECT_RUNTIME_CONFIG_DIR = "runtime-config";

function normalizeProjectStateSlug(value = "") {
  const slug = toText(value);
  if (!PROJECT_STATE_SLUG_PATTERN.test(slug)) {
    const error = new Error(`Invalid Vibe64 project state slug: ${slug || "(empty)"}`);
    error.code = "vibe64_invalid_project_state_slug";
    throw error;
  }
  return slug;
}

function resolveSourceConfigRoot({
  sourceRoot = process.cwd()
} = {}) {
  return normalizeTargetRoot(sourceRoot);
}

function resolveProjectRuntimeRoot({
  projectRuntimeRoot = ""
} = {}) {
  const normalizedProjectRuntimeRoot = toText(projectRuntimeRoot);
  if (!normalizedProjectRuntimeRoot || !path.isAbsolute(normalizedProjectRuntimeRoot)) {
    const error = new Error("Project state requires an absolute project runtime root.");
    error.code = "vibe64_project_runtime_root_invalid";
    throw error;
  }
  return normalizeTargetRoot(normalizedProjectRuntimeRoot);
}

/**
 * Where a project's record is kept (project.json: its repository, the GitHub repository whose access decides who may
 * open the project, a practice project's learner, its development database and its deletion), for its runtime root
 * <state root>/projects/<key>: in the project's private folder in the editor's private state,
 * editor-private/projects/<key>/project.json (trustedSessionRecords.js's trustedProjectRecordRoot), which every session,
 * agent and Preview has hidden though each runs as the editor's own account. Until 24 Dec 2026 it was beside the
 * project's runtime state, where any session's AI could point the project at another repository or open it to every
 * member; 20261224-project-records-private moved it, and a record left or planted in the old place is never read. A
 * runtime root with no private state (not below a state root's projects folder: a test's) keeps it beside its runtime
 * state, and so does an upgrade ordered before the record's move.
 */
function resolveProjectRecordPath({
  projectRuntimeRoot = ""
} = {}) {
  const root = resolveProjectRuntimeRoot({
    projectRuntimeRoot
  });
  return path.join(trustedProjectRecordRoot(root) || root, PROJECT_RECORD_FILE);
}

function resolveProjectSessionsRoot({
  projectRuntimeRoot = ""
} = {}) {
  return path.join(resolveProjectRuntimeRoot({
    projectRuntimeRoot
  }), PROJECT_SESSIONS_DIR);
}

function resolveProjectStagingRoot({
  projectRuntimeRoot = ""
} = {}) {
  return path.join(resolveProjectRuntimeRoot({
    projectRuntimeRoot
  }), PROJECT_STAGING_DIR);
}

function resolveProjectRepositoryStoragePath(projectRuntimeRoot = "", storageDirectory = "") {
  const normalizedProjectRuntimeRoot = toText(projectRuntimeRoot);
  if (!normalizedProjectRuntimeRoot || !path.isAbsolute(normalizedProjectRuntimeRoot)) {
    const error = new Error("Repository storage requires an absolute project runtime root.");
    error.code = "vibe64_repository_storage_project_runtime_root_invalid";
    throw error;
  }
  return path.join(resolveProjectRuntimeRoot({
    projectRuntimeRoot: normalizedProjectRuntimeRoot
  }), storageDirectory, PROJECT_REPOSITORY_DIR);
}

function resolveProjectCanonicalRepositoryPath({
  projectRuntimeRoot = ""
} = {}) {
  return resolveProjectRepositoryStoragePath(projectRuntimeRoot, PROJECT_CANONICAL_REPOSITORY_DIR);
}

function resolveProjectGithubMirrorPath({
  projectRuntimeRoot = ""
} = {}) {
  return resolveProjectRepositoryStoragePath(projectRuntimeRoot, PROJECT_GITHUB_MIRROR_DIR);
}

function resolveProjectRuntimeFilesRoot({
  projectRuntimeRoot = ""
} = {}) {
  return path.join(resolveProjectRuntimeRoot({
    projectRuntimeRoot
  }), PROJECT_RUNTIME_DIR);
}

function resolveProjectRuntimeConfigRoot({
  projectRuntimeRoot = ""
} = {}) {
  return path.join(resolveProjectRuntimeRoot({
    projectRuntimeRoot
  }), PROJECT_RUNTIME_CONFIG_DIR);
}

export {
  normalizeProjectSlug,
  EXTERNAL_PROJECT_LOCAL_ROOTS_DIR,
  listProjectRuntimeRoots,
  PROJECT_CANONICAL_REPOSITORY_DIR,
  PROJECT_GITHUB_MIRROR_DIR,
  normalizeProjectStateSlug,
  resolveProjectRecordPath,
  resolveProjectStagingRoot,
  resolveProjectCanonicalRepositoryPath,
  resolveProjectGithubMirrorPath,
  resolveProjectRuntimeConfigRoot,
  resolveProjectRuntimeFilesRoot,
  resolveProjectRuntimeRoot,
  resolveProjectSessionsRoot,
  resolveSourceConfigRoot
};
