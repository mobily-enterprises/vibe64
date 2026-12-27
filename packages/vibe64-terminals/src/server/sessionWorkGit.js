// Session repository context, the managed Git command bridge, operation refs
// and the tree helpers shared by Save and Update.
import crypto from "node:crypto";
import { mkdtemp, readdir } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  PROJECT_REPOSITORY_MODE_GITHUB,
  PROJECT_REPOSITORY_MODE_LOCAL_SOURCE,
  PROJECT_REPOSITORY_MODE_MANAGED_GIT,
  normalizeRepositoryMode,
  sessionRepositoryProject
} from "@local/vibe64-core/server/projectRepository";
import { checkpointRefs, writeGitWorktreeTree } from "@local/vibe64-execution/server/gitTurnCheckpoint";
import { vibe64Host } from "@local/vibe64-execution/server/hostProfile";
import { parseGitNameStatusZ } from "./gitRecords.js";
import {
  commandProject,
  git,
  gitOutput,
  optionalGitOutput,
  output,
  SAVE_TIMEOUT_MS,
  saveCommand,
  saveError,
  scopedSessionWorkCommand
} from "./sessionWorkCommands.js";
import { normalizeText } from "@jskit-ai/kernel/shared/support/normalize";
import { removeTree } from "@local/vibe64-execution/server/removeTree";

const SESSION_WORK_OPERATION_COMMAND_PATH = fileURLToPath(new URL(
  "./sessionWorkOperationCommand.js",
  import.meta.url
));

const DERIVED_WORKTREE_PREFIX = ".vibe64-derived-worktree-";
// A full SHA-1 or SHA-256 Git object id.
const GIT_OBJECT_ID = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u;
// Review diffs are bounded before they cross into the browser.
const MAX_REVIEW_DIFF_CHARACTERS = 100_000;

function isGitObjectId(value = "") {
  return GIT_OBJECT_ID.test(String(value ?? ""));
}

function boundedReviewDiff(content = "") {
  return { content: content.slice(0, MAX_REVIEW_DIFF_CHARACTERS), truncated: content.length > MAX_REVIEW_DIFF_CHARACTERS };
}

function normalizedDerivedArtifactPaths(paths = []) {
  return [...new Set((Array.isArray(paths) ? paths : [])
    .map(normalizeText)
    .filter(Boolean))]
    .sort((left, right) => left.localeCompare(right));
}

function metadata(session = {}) {
  return session.metadata && typeof session.metadata === "object"
    ? session.metadata
    : {};
}

function repositoryContext(session = {}, project = {}) {
  const sessionMetadata = metadata(session);
  // The project's own branch, which a session saving to another branch (not a pull request's) can be behind.
  const projectBranch = sessionMetadata.github_pull_request
    ? ""
    : normalizeText(project.repository?.projectBranch || project.repository?.defaultBranch);
  project = sessionRepositoryProject(project, session);
  const mode = normalizeRepositoryMode(project.repositoryMode || project.repository?.mode);
  const branch = normalizeText(project.repository?.defaultBranch);
  if (mode === PROJECT_REPOSITORY_MODE_LOCAL_SOURCE && sessionMetadata.local_source_branch &&
      normalizeText(sessionMetadata.local_source_branch) !== branch) {
    throw saveError(
      `This session belongs to ${normalizeText(sessionMetadata.local_source_branch)}. Switch the project folder back to that branch before saving or updating it.`,
      "vibe64_session_local_branch_changed"
    );
  }
  const worktreePath = normalizeText(session.sourcePath || sessionMetadata.source_path);
  const sessionId = normalizeText(session.sessionId);
  const baseCommit = normalizeText(sessionMetadata.base_commit);
  const lastCanonicalCommit = normalizeText(sessionMetadata.canonical_commit) || baseCommit;
  const standaloneSourceRoot = mode === PROJECT_REPOSITORY_MODE_LOCAL_SOURCE
    ? normalizeText(project.sourceRoot)
    : "";
  if (
    !mode ||
    !branch ||
    !worktreePath ||
    !sessionId ||
    !baseCommit ||
    (mode === PROJECT_REPOSITORY_MODE_LOCAL_SOURCE && !standaloneSourceRoot)
  ) {
    const missing = [
      [mode, "repository mode"],
      [branch, "branch"],
      [worktreePath, "session source"],
      [sessionId, "session id"],
      [baseCommit, "starting version (base commit)"],
      [mode !== PROJECT_REPOSITORY_MODE_LOCAL_SOURCE || standaloneSourceRoot, "project folder"]
    ].filter(([value]) => !value).map(([, name]) => name);
    throw saveError(
      `This session's record is incomplete (missing: ${missing.join(", ")}), so its work cannot be read. Recover or recreate the session.`,
      "vibe64_session_save_context_incomplete",
      { missing }
    );
  }
  const remoteUrl = mode === PROJECT_REPOSITORY_MODE_GITHUB
    ? normalizeText(project.githubRepository?.cloneUrl || project.repository?.github?.cloneUrl)
    : mode === PROJECT_REPOSITORY_MODE_MANAGED_GIT
      ? normalizeText(project.canonicalRepositoryPath)
      : standaloneSourceRoot;
  if (!remoteUrl) {
    throw saveError(
      "Session Save cannot find the canonical repository authority.",
      "vibe64_session_save_authority_missing"
    );
  }
  return Object.freeze({
    baseCommit,
    branch,
    lastCanonicalCommit,
    mode,
    projectBranch,
    githubMirrorPath: normalizeText(project.githubMirrorPath),
    repositoryFullName: normalizeText(project.githubRepository?.fullName || project.repository?.github?.fullName),
    githubMirrorOptional: Boolean(sessionMetadata.github_pull_request) || project.githubMirrorOptional === true,
    remoteUrl,
    sessionId,
    standaloneSourceRoot,
    worktreePath
  });
}

function sessionWorkOperationProject(context, project = {}) {
  const projectSlug = normalizeText(project.slug || project.projectSlug);
  return {
    ...(context.mode === PROJECT_REPOSITORY_MODE_GITHUB
      ? {
          githubMirrorPath: context.githubMirrorPath,
          githubMirrorOptional: context.githubMirrorOptional,
          githubRepository: { cloneUrl: context.remoteUrl, fullName: context.repositoryFullName }
        }
      : {}),
    ...(context.mode === PROJECT_REPOSITORY_MODE_MANAGED_GIT
      ? { canonicalRepositoryPath: context.remoteUrl }
      : {}),
    ...(context.mode === PROJECT_REPOSITORY_MODE_LOCAL_SOURCE
      ? { sourceRoot: context.standaloneSourceRoot }
      : {}),
    ownerUserKey: normalizeText(project.ownerUserKey || project.githubRepository?.owner),
    projectSlug,
    repository: {
      defaultBranch: context.branch,
      ...(context.projectBranch && context.projectBranch !== context.branch ? { projectBranch: context.projectBranch } : {}),
      mode: context.mode,
      ...(context.mode === PROJECT_REPOSITORY_MODE_GITHUB
        ? { github: { cloneUrl: context.remoteUrl, fullName: context.repositoryFullName } }
        : {})
    },
    repositoryMode: context.mode,
    slug: projectSlug
  };
}

function sessionWorkOperationSession(context) {
  return {
    metadata: {
      base_branch: context.branch,
      base_commit: context.baseCommit,
      canonical_commit: context.lastCanonicalCommit,
      source_path: context.worktreePath,
      source_remote_url: context.remoteUrl
    },
    sessionId: context.sessionId,
    sourcePath: context.worktreePath
  };
}

async function runSessionWorkOperation({
  additionalAllowedRoots = [],
  commandOptions = {},
  context,
  input = {},
  label,
  operation,
  operationId = crypto.randomUUID(),
  project = {},
  runCommand,
  timeout = SAVE_TIMEOUT_MS
}) {
  const scopedRunCommand = scopedSessionWorkCommand(runCommand, context, project, {
    label,
    operationId
  });
  const result = await saveCommand(
    scopedRunCommand,
    context,
    "node",
    [SESSION_WORK_OPERATION_COMMAND_PATH],
    {
      additionalAllowedRoots: [path.dirname(SESSION_WORK_OPERATION_COMMAND_PATH), ...additionalAllowedRoots],
      commandOptions: {
        ...commandOptions,
        timeout,
        runtimes: [
          "node26",
          "git",
          ...(commandOptions.gitTransport === "github-https" ? ["gh"] : [])
        ]
      },
      input: JSON.stringify({
        // The child process starts without this process's host profile.
        hostProfile: vibe64Host(),
        input: {
          ...input,
          operationId,
          project: sessionWorkOperationProject(context, project),
          session: sessionWorkOperationSession(context)
        },
        operation,
        // A stage Cancel can stop stops its own Git commands when it is stopped.
        stoppable: Boolean(commandOptions.signal)
      }),
      project
    }
  );
  const serialized = String(result?.stdout || result?.output || "").trim();
  let response = null;
  try {
    response = JSON.parse(serialized);
  } catch {
    // The managed command result below carries the useful execution failure.
  }
  if (response?.ok === true) {
    return response.value;
  }
  if (response?.error) {
    const { code, details, message, messageCode, messageParams, status } = response.error;
    throw saveError(message, code || "vibe64_session_work_operation_failed", details, {
      ...(messageCode ? { messageCode, messageParams } : {}),
      status: Number(status) || 500
    });
  }
  throw saveError(
    normalizeText(result?.stderr || result?.error || result?.output) || "Session repository inspection failed.",
    normalizeText(result?.code) || "vibe64_session_work_operation_failed",
    {},
    { status: 500 }
  );
}

/** Each path that differs between two trees, with Git's status letter (A, M, D or T) from `baseCommit` to `tree`. */
async function changedPathStatusesBetween(runCommand, context, baseCommit, tree, options = {}) {
  const result = await git(runCommand, context, [
    "diff-tree",
    "--no-commit-id",
    "--name-status",
    "-r",
    "-z",
    baseCommit,
    tree
  ], options);
  return parseGitNameStatusZ(result.stdout || result.output);
}

async function changedPathsBetween(runCommand, context, baseCommit, tree, options = {}) {
  return [...(await changedPathStatusesBetween(runCommand, context, baseCommit, tree, options)).keys()]
    .sort((left, right) => left.localeCompare(right));
}

/**
 * How many commits the session has that the saved version lacks (`ahead`) and the saved version has that the session
 * lacks (`behind`), from one `rev-list --left-right --count`: its left side is the saved version's.
 */
async function countAheadBehind(runCommand, context, canonicalCommit, sessionHead, options = {}) {
  const args = ["rev-list", "--left-right", "--count", `${canonicalCommit}...${sessionHead}`];
  const [behind, ahead] = (await gitOutput(runCommand, context, args, options)).split(/\s+/u).map(Number);
  const count = (value) => Number.isSafeInteger(value) && value >= 0 ? value : 0;
  return { ahead: count(ahead), behind: count(behind) };
}

async function commitTree(runCommand, context, commit, options = {}) {
  return gitOutput(runCommand, context, [
    "rev-parse",
    "--verify",
    `${commit}^{tree}`
  ], options);
}

async function commitIsAncestor(runCommand, context, ancestor, descendant, options = {}) {
  if (ancestor === descendant) {
    return true;
  }
  const result = await git(runCommand, context, [
    "merge-base",
    "--is-ancestor",
    ancestor,
    descendant
  ], {
    ...options,
    required: false
  });
  return result?.ok === true;
}

/**
 * A session that rewrote and published the saved history itself (HEAD contains
 * the new saved tip and no longer contains its old base) has nothing to replay.
 */
async function savedHistoryRewritten(runCommand, context, canonicalCommit, sessionHead, options = {}) {
  if (await commitIsAncestor(runCommand, context, context.baseCommit, canonicalCommit, options)) {
    return false;
  }
  const [canonicalInSession, baseInSession] = await Promise.all([
    commitIsAncestor(runCommand, context, canonicalCommit, sessionHead, options),
    commitIsAncestor(runCommand, context, context.baseCommit, sessionHead, options)
  ]);
  return !canonicalInSession || baseInSession;
}

async function observedCanonicalCommit(runCommand, context, options = {}) {
  const [stable, recorded, base] = await Promise.all([
    optionalGitOutput(runCommand, context, [
      "rev-parse",
      "--verify",
      `${canonicalRef(context)}^{commit}`
    ], options),
    context.lastCanonicalCommit
      ? await optionalGitOutput(runCommand, context, [
        "rev-parse",
        "--verify",
        `${context.lastCanonicalCommit}^{commit}`
      ], options)
      : "",
    gitOutput(runCommand, context, [
      "rev-parse",
      "--verify",
      `${context.baseCommit}^{commit}`
    ], options)
  ]);
  let observed = stable || recorded || base;
  for (const candidate of [recorded, base].filter(Boolean)) {
    if (candidate === observed) {
      continue;
    }
    if (await commitIsAncestor(runCommand, context, observed, candidate, options)) {
      observed = candidate;
    }
  }
  return observed;
}

async function sessionWorkComparison(runCommand, context, {
  baseCommit,
  canonicalCommit,
  sessionHead,
  worktreeTree,
  reconcileHistory = false
}, options = {}) {
  const [baseTree, canonicalTree] = await Promise.all([
    commitTree(runCommand, context, baseCommit, options),
    commitTree(runCommand, context, canonicalCommit, options)
  ]);
  if (worktreeTree === canonicalTree) {
    return {
      baseTree,
      canonicalTree,
      changeBaseCommit: canonicalCommit,
      changeBaseTree: canonicalTree,
      changedPaths: [],
      sessionMatchesCanonical: true
    };
  }
  const changeBaseCommit = reconcileHistory ? baseCommit : await gitOutput(runCommand, context, [
    "merge-base",
    canonicalCommit,
    sessionHead
  ], options);
  const changeBaseTree = changeBaseCommit === canonicalCommit
    ? canonicalTree
    : await commitTree(runCommand, context, changeBaseCommit, options);
  const changedPaths = worktreeTree === changeBaseTree
    ? []
    : await changedPathsBetween(
      runCommand,
      context,
      changeBaseCommit,
      worktreeTree,
      options
    );
  return {
    baseTree,
    canonicalTree,
    changeBaseCommit,
    changeBaseTree,
    changedPaths,
    sessionMatchesCanonical: worktreeTree === canonicalTree
  };
}

async function assertBranch(runCommand, context, options) {
  await git(runCommand, context, ["check-ref-format", "--branch", context.branch], options);
}

function saveRef(context, operationId, label) {
  const digest = crypto.createHash("sha256")
    .update(`${context.sessionId}\0${operationId}`)
    .digest("hex")
    .slice(0, 32);
  return `refs/vibe64/save/${digest}/${label}`;
}

function preparedSaveRef(context, operationId) {
  return saveRef(context, operationId, "prepared");
}

function saveCheckpointRef(context, operationId) {
  return checkpointRefs({
    outerTurnId: `save:${operationId}`,
    sessionId: context.sessionId
  }).turnRef;
}

function canonicalRef(context) {
  const digest = crypto.createHash("sha256")
    .update(context.branch)
    .digest("hex")
    .slice(0, 32);
  return `refs/vibe64/canonical/${digest}`;
}

async function deleteOperationRef(runCommand, context, ref, options = {}) {
  if (!normalizeText(ref)) {
    return;
  }
  await git(runCommand, context, ["update-ref", "-d", ref], {
    ...options,
    required: false
  });
}

async function rememberCanonicalCommit(runCommand, context, commit, options = {}) {
  const verified = await gitOutput(runCommand, context, [
    "rev-parse",
    "--verify",
    `${commit}^{commit}`
  ], options);
  await git(runCommand, context, [
    "update-ref",
    canonicalRef(context),
    verified
  ], options);
  return verified;
}

async function mergeTrees(runCommand, context, {
  baseCommit,
  canonicalCommit,
  checkpointTree,
  commandOptions,
  project,
  virtualCommit = "",
  explicitBase = false
}) {
  const mergeInputCommit = virtualCommit || await createVirtualCommit(runCommand, context, {
    baseCommit,
    commandOptions,
    message: "Vibe64 session rebase input",
    project,
    tree: checkpointTree
  });
  const merged = await git(runCommand, context, [
    "merge-tree",
    "--write-tree",
    ...(explicitBase ? [`--merge-base=${baseCommit}`] : []),
    "--messages",
    "--name-only",
    "-z",
    canonicalCommit,
    mergeInputCommit
  ], {
    commandOptions,
    project,
    required: false
  });
  const tokens = String(merged?.stdout || merged?.output || "").split("\0");
  const mergedTree = normalizeText(tokens.shift());
  if (!isGitObjectId(mergedTree)) {
    throw saveError(
      merged?.ok === true
        ? "Git did not produce a valid rebased tree."
        : "Vibe64 could not prepare the conflicting files for review.",
      "vibe64_session_update_merge_invalid"
    );
  }
  if (merged?.ok !== true) {
    const conflictPaths = [];
    while (tokens.length > 0) {
      const value = tokens.shift();
      if (!value) {
        break;
      }
      conflictPaths.push(value);
    }
    if (!conflictPaths.length) {
      throw saveError(
        "Vibe64 could not identify which files conflict with the latest saved version.",
        "vibe64_session_update_merge_invalid"
      );
    }
    return {
      conflictPaths: [...new Set(conflictPaths)].sort((left, right) => left.localeCompare(right)),
      conflictTree: mergedTree,
      mergedTree: "",
      virtualCommit: mergeInputCommit
    };
  }
  return {
    conflictPaths: [],
    conflictTree: "",
    mergedTree,
    virtualCommit: mergeInputCommit
  };
}

function conflictWorktreeTree(runCommand, context, { conflictTree, conflictPaths, project }) {
  return writeGitWorktreeTree({
    baseCommit: conflictTree,
    paths: conflictPaths,
    project: commandProject(context, project),
    runCommand,
    worktreePath: context.worktreePath
  });
}

async function createVirtualCommit(runCommand, context, {
  baseCommit,
  commandOptions,
  extraParents = [],
  message,
  project,
  tree
}) {
  return gitOutput(runCommand, context, [
    "commit-tree",
    tree,
    "-p",
    baseCommit,
    // A merge commit's other parents, after its first.
    ...extraParents.flatMap((parent) => ["-p", parent])
  ], {
    commandOptions,
    input: `${normalizeText(message) || "Vibe64 virtual commit"}\n`,
    project
  });
}

/**
 * `tree` with entries laid on it, in `git update-index --index-info` form (`<mode> <object>\t<path>\0` each, mode 0
 * removing the path), through an index of its own, so neither the session's index nor its files change.
 */
async function treeWithIndexEntries(runCommand, context, { commandOptions, indexInfo, project, tree }) {
  const temporaryRoot = await mkdtemp(path.join(path.dirname(context.worktreePath), ".vibe64-derived-index-"));
  const indexFile = path.join(temporaryRoot, "index");
  const options = {
    additionalAllowedRoots: [temporaryRoot],
    commandOptions,
    env: { GIT_INDEX_FILE: indexFile },
    project
  };
  try {
    await git(runCommand, context, ["read-tree", tree], options);
    await git(runCommand, context, ["update-index", "-z", "--index-info"], { ...options, input: indexInfo });
    return await gitOutput(runCommand, context, ["write-tree"], options);
  } finally {
    await removeTree(temporaryRoot);
  }
}

async function treeWithDerivedArtifactsFromCommit(runCommand, context, {
  commandOptions,
  derivedArtifactPaths = [],
  project,
  sourceCommit,
  tree
}) {
  const paths = normalizedDerivedArtifactPaths(derivedArtifactPaths);
  if (!paths.length) {
    return tree;
  }
  // Every path's entry in the source commit in one listing, and every entry laid on the index (or a path the
  // commit lacks removed from it, as mode 0 does) in one update, whatever the number of paths.
  const listed = await git(runCommand, context, ["ls-tree", "-z", sourceCommit, "--", ...paths], {
    commandOptions,
    project
  });
  const entries = new Map();
  for (const record of String(listed.stdout || "").split("\0")) {
    const match = /^(\d+)\s+\S+\s+([a-f0-9]{40}|[a-f0-9]{64})\t([^\0]+)$/u.exec(record);
    if (match) entries.set(match[3], { mode: match[1], object: match[2] });
  }
  const absent = "0".repeat(tree.length);
  return treeWithIndexEntries(runCommand, context, {
    commandOptions,
    indexInfo: paths.map((filePath) => {
      const entry = entries.get(filePath);
      return entry ? `${entry.mode} ${entry.object}\t${filePath}\0` : `0 ${absent}\t${filePath}\0`;
    }).join(""),
    project,
    tree
  });
}

/**
 * Regenerations run one at a time, under the project's source lock, so a temporary checkout already
 * beside the session source was left by one that was stopped part way (Cancel, its time limit or a
 * restart). It is removed, and Git forgets its worktree, before the next regeneration starts.
 */
async function removeStoppedDerivedWorktrees(runCommand, context, options) {
  const parent = path.dirname(context.worktreePath);
  const stopped = (await readdir(parent).catch(() => [])).filter((name) => name.startsWith(DERIVED_WORKTREE_PREFIX));
  if (!stopped.length) return;
  for (const name of stopped) await removeTree(path.join(parent, name));
  await git(runCommand, context, ["worktree", "prune"], { ...options, required: false });
}

/**
 * The progress note of a Save or Update whose derived artifacts Genesis could not regenerate.
 * @param {{ code: string, message: string }} kept
 * @param {string} operation
 */
function derivedArtifactsKeptProgress(kept, operation) {
  return {
    code: kept.code,
    kind: operation === "Save" ? "publish" : "update",
    // Genesis's own error text goes to the log (logDerivedArtifactsKept), not to the person.
    message: `Genesis could not regenerate the project diagrams, so this ${operation} kept the ones it had. If they look out of date, run Prepare workspace or ask Fix it with AI.`,
    stage: "derived-artifacts-kept"
  };
}

/**
 * The tree with Genesis's derived artifacts regenerated from it. Genesis failing to regenerate them
 * never stops the work they derive from: the tree keeps the artifacts it came with, and
 * derivedArtifactsKept says why.
 * @returns {Promise<{ tree: string, derivedArtifactsKept?: { code: string, message: string } }>}
 */
async function regenerateDerivedArtifactTree(runCommand, context, {
  baseCommit,
  commandOptions,
  derivedArtifactPaths = [],
  project,
  refreshDerivedArtifacts,
  tree
}) {
  const paths = normalizedDerivedArtifactPaths(derivedArtifactPaths);
  if (!paths.length) {
    return { tree };
  }
  await removeStoppedDerivedWorktrees(runCommand, context, { commandOptions, project });
  const sourceCommit = await createVirtualCommit(runCommand, context, {
    baseCommit,
    commandOptions,
    message: "Vibe64 derived artifact input",
    project,
    tree
  });
  const temporaryRoot = await mkdtemp(path.join(path.dirname(context.worktreePath), DERIVED_WORKTREE_PREFIX));
  const temporaryWorktree = path.join(temporaryRoot, "source");
  const options = {
    additionalAllowedRoots: [temporaryRoot, temporaryWorktree],
    commandOptions,
    project
  };
  let registered = false;
  try {
    await git(runCommand, context, [
      "worktree",
      "add",
      "--detach",
      temporaryWorktree,
      sourceCommit
    ], options);
    registered = true;
    try {
      await refreshDerivedArtifacts({ projectRoot: temporaryWorktree });
    } catch (error) {
      return {
        derivedArtifactsKept: {
          code: String(error?.code || error?.name || "vibe64_derived_artifacts_unavailable"),
          message: String(error?.message || error)
        },
        tree
      };
    }
    return {
      tree: await writeGitWorktreeTree({
        baseCommit: "HEAD",
        project: commandProject(context, project),
        runCommand,
        worktreePath: temporaryWorktree
      })
    };
  } finally {
    if (registered) {
      await git(runCommand, context, [
        "worktree",
        "remove",
        "--force",
        temporaryWorktree
      ], {
        ...options,
        required: false
      });
    }
    await removeTree(temporaryRoot);
    await git(runCommand, context, ["worktree", "prune"], {
      commandOptions,
      project,
      required: false
    });
  }
}

export {
  assertBranch,
  boundedReviewDiff,
  canonicalRef,
  changedPathStatusesBetween,
  changedPathsBetween,
  commandProject,
  commitIsAncestor,
  commitTree,
  conflictWorktreeTree,
  countAheadBehind,
  createVirtualCommit,
  deleteOperationRef,
  derivedArtifactsKeptProgress,
  git,
  gitOutput,
  isGitObjectId,
  mergeTrees,
  normalizedDerivedArtifactPaths,
  observedCanonicalCommit,
  optionalGitOutput,
  output,
  preparedSaveRef,
  regenerateDerivedArtifactTree,
  rememberCanonicalCommit,
  repositoryContext,
  runSessionWorkOperation,
  SAVE_TIMEOUT_MS,
  saveCheckpointRef,
  saveCommand,
  savedHistoryRewritten,
  saveError,
  saveRef,
  scopedSessionWorkCommand,
  sessionWorkComparison,
  treeWithDerivedArtifactsFromCommit,
  treeWithIndexEntries
};
