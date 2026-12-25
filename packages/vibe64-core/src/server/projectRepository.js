import { readFile } from "node:fs/promises";
import path from "node:path";
import { writeFileAtomic } from "./atomicFile.js";
import { isPlainObject } from "./core.js";
import {
  PROJECT_CANONICAL_REPOSITORY_DIR,
  PROJECT_GITHUB_MIRROR_DIR,
  resolveProjectCanonicalRepositoryPath,
  resolveProjectGithubMirrorPath
} from "./projectState.js";
import { trustedProjectRoot } from "./trustedSessionRecords.js";
import { toText } from "@jskit-ai/kernel/shared/support/normalize";

const PROJECT_REPOSITORY_MODE_GITHUB = "github";
const PROJECT_REPOSITORY_MODE_MANAGED_GIT = "managed_git";
const PROJECT_REPOSITORY_MODE_LOCAL_SOURCE = "local_source";
const PROJECT_REPOSITORY_LOCAL_SOURCE_BRANCH = "main";

// Whether a project's Save must open a pull request is the owner's choice, which the publication gate trusts. It is kept
// in the project's private folder in the editor's private state (trustedSessionRecords.js's trustedProjectRoot), which
// every session, agent and Preview has hidden though each runs as the editor's own account, at
// editor-private/projects/<key>/settings/repository-workflow.json. Until 24 Dec 2026 it was below the state root, at
// projects/<key>/settings/repository-workflow.json, where any session's AI could turn the requirement off;
// 20261224-repository-workflow-private moves it, and a file left or planted in the old place is never read. A runtime
// root with no private state (not below a state root's projects folder: a test's) keeps it in its own settings/.
const REPOSITORY_WORKFLOW_FILE = path.join("settings", "repository-workflow.json");

/** Where a project's pull-request workflow is kept, for its runtime root. @param {string} projectRuntimeRoot */
function repositoryWorkflowPath(projectRuntimeRoot) {
  return path.join(trustedProjectRoot(projectRuntimeRoot) || projectRuntimeRoot, REPOSITORY_WORKFLOW_FILE);
}

async function readProjectRepositoryWorkflow(projectRuntimeRoot) {
  if (!path.isAbsolute(projectRuntimeRoot || "")) throw new Error("Repository workflow requires a project runtime root.");
  try {
    const settings = JSON.parse(await readFile(repositoryWorkflowPath(projectRuntimeRoot), "utf8"));
    if (Object.keys(settings).length !== 1 || typeof settings.requirePullRequest !== "boolean") {
      throw new Error("Repository workflow settings are invalid.");
    }
    return settings;
  } catch (error) {
    if (error.code === "ENOENT") return { requirePullRequest: false };
    throw error;
  }
}

async function saveProjectRepositoryWorkflow(projectRuntimeRoot, requirePullRequest) {
  if (!path.isAbsolute(projectRuntimeRoot || "") || typeof requirePullRequest !== "boolean") {
    throw new Error("Choose whether to require pull requests.");
  }
  await writeFileAtomic(
    repositoryWorkflowPath(projectRuntimeRoot),
    JSON.stringify({ requirePullRequest }) + "\n",
    { directoryMode: 0o700, fileMode: 0o600 }
  );
  return { requirePullRequest };
}

function normalizeRepositoryMode(value = "") {
  const mode = toText(value).toLowerCase().replace(/[-\s]+/gu, "_");
  if (
    mode === PROJECT_REPOSITORY_MODE_GITHUB ||
    mode === PROJECT_REPOSITORY_MODE_MANAGED_GIT ||
    mode === PROJECT_REPOSITORY_MODE_LOCAL_SOURCE
  ) {
    return mode;
  }
  return "";
}

function projectRepositoryStorageRole({
  mode = "",
  projectRuntimeRoot = ""
} = {}) {
  const repositoryMode = normalizeRepositoryMode(mode);
  if (repositoryMode === PROJECT_REPOSITORY_MODE_MANAGED_GIT) {
    return {
      directory: PROJECT_CANONICAL_REPOSITORY_DIR,
      durable: true,
      inactivePath: resolveProjectGithubMirrorPath({
        projectRuntimeRoot
      }),
      inactivePathField: "githubMirrorPath",
      label: "Canonical repository",
      path: resolveProjectCanonicalRepositoryPath({
        projectRuntimeRoot
      }),
      pathField: "canonicalRepositoryPath"
    };
  }
  if (repositoryMode === PROJECT_REPOSITORY_MODE_GITHUB) {
    return {
      directory: PROJECT_GITHUB_MIRROR_DIR,
      durable: false,
      inactivePath: resolveProjectCanonicalRepositoryPath({
        projectRuntimeRoot
      }),
      inactivePathField: "canonicalRepositoryPath",
      label: "GitHub mirror",
      path: resolveProjectGithubMirrorPath({
        projectRuntimeRoot
      }),
      pathField: "githubMirrorPath"
    };
  }
  return null;
}

function projectRequiresGithubConnection(project = {}) {
  const repositoryMode = normalizeRepositoryMode(project.repositoryMode || project.repository?.mode);
  if (repositoryMode) {
    return repositoryMode === PROJECT_REPOSITORY_MODE_GITHUB;
  }
  return Boolean(project.githubRepository || project.repository?.github);
}

function normalizeProjectGithubRepository(value = {}) {
  const input = isPlainObject(value) ? value : {};
  const fullName = toText(input.fullName);
  const owner = toText(input.owner);
  const name = toText(input.name);
  if (!fullName && (!owner || !name)) {
    return null;
  }
  const normalizedFullName = fullName || `${owner}/${name}`;
  return {
    canPush: input.canPush === true,
    cloneUrl: toText(input.cloneUrl),
    fullName: normalizedFullName,
    isPrivate: input.isPrivate === true,
    name: name || normalizedFullName.split("/").pop() || "",
    owner: owner || normalizedFullName.split("/")[0] || "",
    url: toText(input.url),
    viewerPermission: toText(input.viewerPermission).toUpperCase(),
    visibility: toText(input.visibility).toLowerCase()
  };
}

function normalizeProjectRepository(value = {}, options = {}) {
  const {
    fallbackDefaultBranch = "",
    fallbackMode = ""
  } = options;
  const input = isPlainObject(value) ? value : {};
  const repositoryGithub = normalizeProjectGithubRepository(input.github);
  const github = repositoryGithub;
  const mode = normalizeRepositoryMode(input.mode) ||
    (github ? PROJECT_REPOSITORY_MODE_GITHUB : normalizeRepositoryMode(fallbackMode));
  if (!mode) {
    return null;
  }

  const defaultBranch = toText(
    input.defaultBranch ||
    fallbackDefaultBranch ||
    (mode === PROJECT_REPOSITORY_MODE_LOCAL_SOURCE ? PROJECT_REPOSITORY_LOCAL_SOURCE_BRANCH : "")
  );
  if (mode === PROJECT_REPOSITORY_MODE_GITHUB) {
    if (!github) {
      return null;
    }
    return {
      mode,
      defaultBranch,
      github
    };
  }

  return {
    mode,
    defaultBranch
  };
}

function projectRepositoryView(metadata = {}, options = {}) {
  const {
    fallbackMode = ""
  } = options;
  const input = isPlainObject(metadata) ? metadata : {};
  const repository = normalizeProjectRepository(input.repository, {
    fallbackMode
  });
  const repositoryMode = repository?.mode || "";
  const githubRepository = repositoryMode === PROJECT_REPOSITORY_MODE_GITHUB
    ? {
        ...normalizeProjectGithubRepository(repository.github),
        defaultBranch: repository.defaultBranch
      }
    : null;
  return {
    ...(repository ? { repository } : {}),
    ...(repositoryMode ? { repositoryMode } : {}),
    ...(githubRepository ? { githubRepository } : {})
  };
}

function projectRepositoryMetadataFromInput(input = {}, options = {}) {
  const {
    defaultBranch = "",
    defaultMode = ""
  } = options;
  const source = isPlainObject(input) ? input : {};
  if (
    Object.hasOwn(source.repository?.github || {}, "defaultBranch") ||
    Object.hasOwn(source.repository?.github || {}, "source")
  ) {
    throw projectRepositoryMetadataError(
      "vibe64_project_metadata_field_unsupported",
      "GitHub project metadata must not duplicate the repository branch or store creation provenance."
    );
  }
  const repository = normalizeProjectRepository(source.repository, {
    fallbackDefaultBranch: defaultBranch,
    fallbackMode: defaultMode
  });
  if (!repository) {
    throw projectRepositoryMetadataError(
      "vibe64_project_repository_missing",
      "Vibe64 projects must have repository metadata."
    );
  }
  if (!repository.defaultBranch) {
    throw projectRepositoryMetadataError(
      "vibe64_project_repository_default_branch_missing",
      "Vibe64 project repositories must have an explicit default branch."
    );
  }
  return {
    repository
  };
}

function projectRepositoryMetadataError(code = "", message = "") {
  const error = new Error(message);
  error.code = code;
  return error;
}

const CONNECTED_COPY_KEYS = Object.freeze(["repository", "branch", "path", "baseCommit", "canonicalCommit"]);
const GIT_OBJECT_ID = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u;

/**
 * The folder a connected repository is copied into: its GitHub repository's
 * name, lowercased. Settings refuse two connected repositories with one name.
 * @param {string} repository owner/name
 */
function connectedRepositoryName(repository = "") {
  return toText(repository).split("/").pop().toLowerCase();
}

/**
 * A session's copy of a connected repository lives beside its source, outside
 * the source's own Git worktree.
 * @param {string} sourcePath the session's source
 * @param {string} name the connected repository's name
 */
function sessionConnectedCopyPath(sourcePath = "", name = "") {
  return path.join(path.dirname(path.resolve(sourcePath)), "connected", name);
}

/**
 * This session's own copies of its connected repositories, in Save order:
 * each `{ name, repository, branch, path, baseCommit, canonicalCommit }`.
 * Invalid records throw rather than hide a copy's work.
 * @param {object} session
 */
function sessionConnectedCopies(session = {}) {
  const serialized = session.metadata?.connected_copies;
  if (!toText(serialized)) return [];
  let value;
  try {
    value = JSON.parse(serialized);
  } catch { /* Reported below: an unreadable record must not hide a copy. */ }
  const invalid = () => projectRepositoryMetadataError(
    "vibe64_connected_copies_invalid",
    "This session's connected repository records are invalid. Preserve its connected folder and inspect them before saving or updating."
  );
  if (!isPlainObject(value)) throw invalid();
  const sourcePath = toText(session.metadata?.source_path);
  return Object.entries(value).map(([name, entry]) => {
    if (!/^[a-z0-9_.-]{1,100}$/u.test(name) || [".", ".."].includes(name) || !isPlainObject(entry) ||
        Object.keys(entry).length !== CONNECTED_COPY_KEYS.length ||
        CONNECTED_COPY_KEYS.some(key => typeof entry[key] !== "string") ||
        !/^[a-z0-9_-]+\/[a-z0-9_.-]+$/u.test(entry.repository) || connectedRepositoryName(entry.repository) !== name ||
        !validRepositoryBranch(entry.branch) || !path.isAbsolute(entry.path) ||
        path.basename(entry.path) !== name || path.basename(path.dirname(entry.path)) !== "connected" ||
        (sourcePath && path.resolve(entry.path) !== sessionConnectedCopyPath(sourcePath, name)) ||
        !GIT_OBJECT_ID.test(entry.baseCommit) || !GIT_OBJECT_ID.test(entry.canonicalCommit)) {
      throw invalid();
    }
    return { name, ...Object.fromEntries(CONNECTED_COPY_KEYS.map(key => [key, entry[key]])) };
  });
}

/**
 * The absolute roots of this session's copies of its connected repositories, the repositories its app is built from
 * beside its source, which Genesis's passes and prompts cover too. Unreadable copy records give none: Save and Update
 * report them, and a pass or prompt still covers the session's own source.
 * @param {object} session
 * @returns {string[]}
 */
function sessionConnectedRoots(session = {}) {
  try {
    return sessionConnectedCopies(session).map((copy) => copy.path);
  } catch (error) {
    if (error?.code === "vibe64_connected_copies_invalid") return [];
    throw error;
  }
}

/**
 * The saved connected_copies text for these copies, validated before it is written.
 * @param {Array<{ name: string, repository: string, branch: string, path: string, baseCommit: string, canonicalCommit: string }>} copies
 */
function serializeSessionConnectedCopies(copies = []) {
  const serialized = JSON.stringify(Object.fromEntries(copies.map(copy => [
    copy.name,
    Object.fromEntries(CONNECTED_COPY_KEYS.map(key => [key, copy[key]]))
  ])));
  sessionConnectedCopies({ metadata: { connected_copies: serialized } });
  return serialized;
}

/**
 * Records new commits for some of a session's copies, `{ [name]: { baseCommit?, canonicalCommit? } }`.
 * It rereads the record under the session's lock, so writers of different copies never drop each other's.
 * @param {{ mutateSession: Function, readMetadataValue: Function, writeMetadataValue: Function }} store
 * @param {string} sessionId
 * @param {Record<string, { baseCommit?: string, canonicalCommit?: string }>} commits
 */
function recordSessionConnectedCopyCommits(store, sessionId, commits = {}) {
  return store.mutateSession(sessionId, async () => {
    const [serialized, sourcePath] = await Promise.all([
      store.readMetadataValue(sessionId, "connected_copies"),
      store.readMetadataValue(sessionId, "source_path")
    ]);
    const copies = sessionConnectedCopies({ metadata: { connected_copies: serialized, source_path: sourcePath } });
    await store.writeMetadataValue(sessionId, "connected_copies", serializeSessionConnectedCopies(copies.map(copy => ({
      ...copy,
      ...Object.fromEntries(["baseCommit", "canonicalCommit"]
        .filter(key => commits[copy.name]?.[key])
        .map(key => [key, commits[copy.name][key]]))
    }))));
  });
}

function sessionRepositoryProject(project, session) {
  const serialized = session?.metadata?.github_pull_request;
  if (!serialized) {
    const branch = session?.metadata?.repository_branch;
    if (branch && normalizeRepositoryMode(project.repositoryMode || project.repository?.mode) !== PROJECT_REPOSITORY_MODE_LOCAL_SOURCE) {
      if (!validRepositoryBranch(branch)) {
        throw projectRepositoryMetadataError("vibe64_session_branch_invalid", "This session's repository branch is invalid.");
      }
      return { ...project, repository: { ...project.repository, defaultBranch: branch } };
    }
    return project;
  }
  let source;
  try {
    source = JSON.parse(serialized);
  } catch {
    // Invalid authority must never fall back to the project branch.
  }
  const fullName = toText(project.githubRepository?.fullName || project.repository?.github?.fullName);
  if (
    !source || source.baseRepository !== fullName ||
    !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/u.test(source.headRepository || "") ||
    !validRepositoryBranch(source.headBranch) ||
    project.repositoryMode === PROJECT_REPOSITORY_MODE_MANAGED_GIT
  ) {
    throw projectRepositoryMetadataError(
      "vibe64_pull_request_authority_invalid",
      "This session's pull request source is invalid. Its Save destination could not be verified."
    );
  }
  const github = { fullName: source.headRepository, cloneUrl: `https://github.com/${source.headRepository}.git` };
  return {
    ...project,
    // A fork must never reuse or refresh the base repository's mirror.
    githubMirrorPath: source.headRepository === fullName ? project.githubMirrorPath : "",
    githubRepository: github,
    repositoryMode: PROJECT_REPOSITORY_MODE_GITHUB,
    repository: { mode: PROJECT_REPOSITORY_MODE_GITHUB, defaultBranch: source.headBranch, github }
  };
}

function validRepositoryBranch(branch) {
  return typeof branch === "string" && branch.length > 0 && branch.length <= 255 &&
    !["@", "HEAD"].includes(branch) && !branch.startsWith("-") && !branch.endsWith(".") &&
    !/[\s~^:?*[\\]/u.test(branch) && !branch.includes("..") && !branch.includes("@{") &&
    ![...branch].some((char) => char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127) &&
    branch.split("/").every((part) => part && !part.startsWith(".") && !part.endsWith(".lock"));
}

function sessionRepositoryDestination(project = {}, session = {}) {
  const resolved = sessionRepositoryProject(project, session);
  const mode = normalizeRepositoryMode(resolved.repositoryMode || resolved.repository?.mode);
  let repository = resolved.slug || resolved.projectSlug;
  let branch = resolved.repository?.defaultBranch;
  if (mode === PROJECT_REPOSITORY_MODE_GITHUB) {
    repository = resolved.githubRepository?.fullName || resolved.repository?.github?.fullName;
  } else if (mode === PROJECT_REPOSITORY_MODE_LOCAL_SOURCE) {
    repository = resolved.sourceRoot;
    branch = session.metadata?.local_source_branch || branch;
  }
  return {
    sessionId: toText(session.sessionId),
    mode,
    repository: toText(repository),
    branch: toText(branch)
  };
}

function assertSessionRepositoryReview(project, session, review) {
  const destination = sessionRepositoryDestination(project, session);
  if (!review || Object.entries(destination).some(([key, value]) => !value || review[key] !== value)) {
    throw projectRepositoryMetadataError(
      "vibe64_session_repository_review_changed",
      "Review this session's repository and branch again before saving. Its destination is missing or has changed."
    );
  }
  return destination;
}

export {
  readProjectRepositoryWorkflow,
  repositoryWorkflowPath,
  saveProjectRepositoryWorkflow,
  validRepositoryBranch,
  assertSessionRepositoryReview,
  connectedRepositoryName,
  sessionRepositoryDestination,
  PROJECT_REPOSITORY_MODE_GITHUB,
  PROJECT_REPOSITORY_MODE_MANAGED_GIT,
  PROJECT_REPOSITORY_MODE_LOCAL_SOURCE,
  normalizeProjectGithubRepository,
  normalizeRepositoryMode,
  projectRepositoryStorageRole,
  projectRequiresGithubConnection,
  projectRepositoryMetadataFromInput,
  recordSessionConnectedCopyCommits,
  sessionRepositoryProject,
  serializeSessionConnectedCopies,
  sessionConnectedCopies,
  sessionConnectedRoots,
  sessionConnectedCopyPath,
  projectRepositoryView
};
