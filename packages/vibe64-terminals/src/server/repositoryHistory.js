import path from "node:path";

import { vibe64Error } from "@local/vibe64-core/server/core";
import {
  PROJECT_REPOSITORY_MODE_GITHUB,
  PROJECT_REPOSITORY_MODE_LOCAL_SOURCE,
  PROJECT_REPOSITORY_MODE_MANAGED_GIT,
  sessionRepositoryProject,
  normalizeRepositoryMode
} from "@local/vibe64-core/server/projectRepository";
import {
  sessionSourcePath
} from "@local/vibe64-core/server/sessionSourcePath";
import { runVibe64Command } from "@local/vibe64-execution/server";
import {
  DEFAULT_CHANGE_DIFF_LINE_LIMIT,
  DEFAULT_CHANGE_FILE_LIMIT,
  GIT_HISTORY_RECORD_FORMAT,
  MAX_CHANGE_FILE_LIMIT,
  boundedDiff,
  boundedInteger,
  changedFileNames,
  exactFileDiffPathspecs,
  pageLineStatArgs,
  pageRecords,
  parseGitHistoryRecords,
  safeChangePath,
  withLineStats
} from "./gitRecords.js";
import { normalizeText } from "@jskit-ai/kernel/shared/support/normalize";

const DEFAULT_HISTORY_LIMIT = 30;
const MAX_HISTORY_LIMIT = 50;
const HISTORY_TIMEOUT_MS = 30_000;

/**
 * A version history refusal or Git failure; the session result envelope answers each with its message and code.
 */
function repositoryError(message, code = "vibe64_repository_history_failed") {
  return vibe64Error(message, code);
}

function commitObjectId(value = "", errorCode = "vibe64_repository_history_commit_invalid") {
  const commit = normalizeText(value);
  if (!/^[a-f0-9]{40,64}$/u.test(commit)) {
    throw repositoryError("Choose a version from this project history.", errorCode);
  }
  return commit;
}

function repositoryReadContext(project = {}, session = null) {
  project = sessionRepositoryProject(project, session);
  const mode = normalizeRepositoryMode(project.repositoryMode || project.repository?.mode);
  const branch = normalizeText(
    project.repository?.defaultBranch ||
    session?.metadata?.source_default_branch ||
    session?.metadata?.base_branch
  );
  const sessionSourceRoot = session ? sessionSourcePath(session) : "";
  if (!mode || !branch) {
    throw repositoryError(
      "Version history requires a repository mode and default branch.",
      "vibe64_repository_history_context_incomplete"
    );
  }
  if (session && !sessionSourceRoot) {
    throw repositoryError(
      "Create the session source before opening its version history.",
      "vibe64_repository_history_session_source_missing"
    );
  }
  if (sessionSourceRoot) {
    // A session clone keeps no local copy of the branch it cloned; its history
    // is pinned to the commit the session recorded.
    const snapshotRef = normalizeText(session?.metadata?.canonical_commit) || normalizeText(session?.metadata?.base_commit);
    if (!snapshotRef) {
      throw repositoryError(
        "This session has no recorded source version to read its history from.",
        "vibe64_repository_history_session_version_missing"
      );
    }
    return {
      argsPrefix: [],
      branch,
      cwd: sessionSourceRoot,
      executionRoot: sessionSourceRoot,
      mode,
      sessionId: normalizeText(session.sessionId),
      snapshotRef
    };
  }
  if (mode === PROJECT_REPOSITORY_MODE_GITHUB || mode === PROJECT_REPOSITORY_MODE_MANAGED_GIT) {
    const repositoryPath = mode === PROJECT_REPOSITORY_MODE_GITHUB
      ? normalizeText(project.githubMirrorPath)
      : normalizeText(project.canonicalRepositoryPath);
    if (!repositoryPath) {
      throw repositoryError(
        "The project repository cache is not available yet.",
        "vibe64_repository_history_cache_missing"
      );
    }
    const repositoryStorageRoot = path.dirname(repositoryPath);
    return {
      argsPrefix: ["--git-dir", repositoryPath],
      branch,
      cwd: repositoryStorageRoot,
      executionRoot: repositoryStorageRoot,
      mode,
      repositoryPath,
      sessionId: "",
      snapshotRef: `refs/heads/${branch}`
    };
  }
  if (mode === PROJECT_REPOSITORY_MODE_LOCAL_SOURCE) {
    const standaloneSourceRoot = normalizeText(project.sourceRoot);
    if (!standaloneSourceRoot) {
      throw repositoryError(
        "Standalone version history requires the explicitly selected local source folder.",
        "vibe64_repository_history_local_source_missing"
      );
    }
    return {
      argsPrefix: [],
      branch,
      cwd: standaloneSourceRoot,
      executionRoot: standaloneSourceRoot,
      mode,
      sessionId: "",
      snapshotRef: `refs/heads/${branch}`
    };
  }
  throw repositoryError("This repository mode has no history reader.", "vibe64_repository_history_mode_invalid");
}

async function git(context, args, {
  input,
  required = true,
  runCommand = runVibe64Command
} = {}) {
  const roots = [
    context.cwd,
    ...(context.repositoryPath ? [context.repositoryPath, path.dirname(context.repositoryPath)] : [])
  ];
  const result = await runCommand({
    actor: "daemon",
    allowedRoots: roots,
    args: [...context.argsPrefix, ...args],
    command: "git",
    cwd: context.cwd,
    envPolicy: "session",
    gitSafeDirectories: roots,
    input,
    mode: "capture",
    project: {
      projectRoot: context.executionRoot,
      repositoryMode: context.mode,
      sessionId: context.sessionId
    },
    purpose: "source",
    runtimes: ["git"],
    timeout: HISTORY_TIMEOUT_MS
  });
  if (required && result?.ok !== true) {
    throw repositoryError(
      normalizeText(result?.stderr || result?.stdout || result?.output || result?.error) || "Version history Git command failed."
    );
  }
  return result;
}

function output(result = {}) {
  return String(result.stdout || result.output || "");
}

async function gitText(context, args, options = {}) {
  return normalizeText(output(await git(context, args, options)));
}

function encodeCursor(value = {}) {
  return Buffer.from(JSON.stringify(value), "utf8").toString("base64url");
}

/**
 * A page cursor: the pinned version the history is read from (`snapshot`) and the first version of the next page
 * (`next`, the first parent of the last one shown). A page's log starts at `next`, so it costs its own size, never the
 * pages before it.
 */
function decodeCursor(value = "") {
  if (!value) {
    return null;
  }
  try {
    const parsed = JSON.parse(Buffer.from(String(value), "base64url").toString("utf8"));
    const snapshot = normalizeText(parsed?.snapshot);
    const next = normalizeText(parsed?.next);
    if (!/^[a-f0-9]{40,64}$/u.test(snapshot) || !/^[a-f0-9]{40,64}$/u.test(next)) {
      throw new Error("invalid cursor");
    }
    return { next, snapshot };
  } catch {
    throw repositoryError("Version history has an invalid page cursor.", "vibe64_repository_history_cursor_invalid");
  }
}

/**
 * The commit a revision names, or "" when the clone cannot resolve it (a pruned object, a shallow clone, a stale id):
 * the caller refuses with its own plain message, never with Git's stderr.
 */
async function resolveCommit(context, revision, runCommand) {
  const result = await git(context, ["rev-parse", "--verify", `${revision}^{commit}`], { required: false, runCommand });
  return result?.ok === true ? normalizeText(output(result)) : "";
}

async function resolveSnapshot(context, cursor, runCommand) {
  const decoded = decodeCursor(cursor);
  const candidate = decoded?.snapshot || context.snapshotRef;
  const snapshot = await resolveCommit(context, candidate, runCommand);
  if (!/^[a-f0-9]{40,64}$/u.test(snapshot)) {
    throw repositoryError("Version history could not pin a repository version.", "vibe64_repository_history_snapshot_unresolved");
  }
  return { from: decoded?.next || snapshot, snapshot };
}

async function inspectRepositoryHistory({
  cursor = "",
  limit = DEFAULT_HISTORY_LIMIT,
  project = {},
  runCommand = runVibe64Command,
  session = null
} = {}) {
  const context = repositoryReadContext(project, session);
  const pinned = await resolveSnapshot(context, cursor, runCommand);
  const boundedLimit = boundedInteger(limit, DEFAULT_HISTORY_LIMIT, MAX_HISTORY_LIMIT);
  const result = await git(context, [
    "log",
    "--first-parent",
    `--max-count=${boundedLimit + 1}`,
    "-z",
    `--format=${GIT_HISTORY_RECORD_FORMAT}`,
    pinned.from
  ], { runCommand });
  const records = parseGitHistoryRecords(output(result));
  const hasMore = records.length > boundedLimit;
  const versions = records.slice(0, boundedLimit);
  return {
    authorityAsOf: pinned.snapshot,
    hasMore,
    historySnapshotCommit: pinned.snapshot,
    limit: boundedLimit,
    nextCursor: hasMore
      ? encodeCursor({ next: records[boundedLimit].commit, snapshot: pinned.snapshot })
      : "",
    ok: true,
    repositoryMode: context.mode,
    versions
  };
}

async function assertReachableCommit(context, commit, snapshot, runCommand) {
  commit = commitObjectId(commit);
  snapshot = commitObjectId(snapshot, "vibe64_repository_history_snapshot_invalid");
  const resolved = commit === snapshot
    ? snapshot
    : await resolveCommit(context, commit, runCommand);
  if (resolved !== commit) {
    throw repositoryError("Choose a version from this project history.", "vibe64_repository_history_commit_invalid");
  }
  const reachable = await git(context, ["merge-base", "--is-ancestor", commit, snapshot], {
    required: false,
    runCommand
  });
  if (reachable?.ok !== true) {
    throw repositoryError("That version is not part of the selected project history.", "vibe64_repository_history_commit_unreachable");
  }
  return resolved;
}

async function versionComparison(context, commit, runCommand) {
  const record = await gitText(context, ["rev-list", "--parents", "-n", "1", commit], { runCommand });
  const [, firstParent = ""] = record.split(/\s+/u);
  return firstParent
    ? { args: [firstParent, commit], parent: firstParent }
    : { args: ["--root", commit], parent: "" };
}

async function repositoryVersionFiles({
  commit = "",
  historySnapshotCommit = "",
  limit = DEFAULT_CHANGE_FILE_LIMIT,
  offset = 0,
  project = {},
  runCommand = runVibe64Command,
  session = null
} = {}) {
  const context = repositoryReadContext(project, session);
  const requestedSnapshot = commitObjectId(
    historySnapshotCommit,
    "vibe64_repository_history_snapshot_invalid"
  );
  const snapshot = await resolveCommit(context, requestedSnapshot, runCommand);
  if (!snapshot) {
    throw repositoryError("Choose a version from this project history.", "vibe64_repository_history_snapshot_invalid");
  }
  commit = commitObjectId(commit);
  await assertReachableCommit(context, commit, snapshot, runCommand);
  const comparison = await versionComparison(context, commit, runCommand);
  const statusResult = await git(context, ["diff-tree", "--no-commit-id", "-r", "-M", "--name-status", "-z", ...comparison.args], {
    runCommand
  });
  const { items, ...page } = pageRecords(changedFileNames(output(statusResult)), {
    defaultLimit: DEFAULT_CHANGE_FILE_LIMIT,
    limit,
    maxLimit: MAX_CHANGE_FILE_LIMIT,
    offset
  });
  // Lines are counted for the page's files alone.
  const statResult = items.length ? await git(context, pageLineStatArgs(comparison.args, items), { runCommand }) : null;
  return {
    commit,
    files: withLineStats(items, statResult ? output(statResult) : ""),
    historySnapshotCommit: snapshot,
    ...page,
    ok: true,
    parent: comparison.parent
  };
}

async function repositoryVersionFileDiff({
  commit = "",
  historySnapshotCommit = "",
  lineLimit = DEFAULT_CHANGE_DIFF_LINE_LIMIT,
  path: requestedPath = "",
  project = {},
  runCommand = runVibe64Command,
  session = null
} = {}) {
  const context = repositoryReadContext(project, session);
  const requestedSnapshot = commitObjectId(
    historySnapshotCommit,
    "vibe64_repository_history_snapshot_invalid"
  );
  const snapshot = await resolveCommit(context, requestedSnapshot, runCommand);
  if (!snapshot) {
    throw repositoryError("Choose a version from this project history.", "vibe64_repository_history_snapshot_invalid");
  }
  commit = commitObjectId(commit);
  await assertReachableCommit(context, commit, snapshot, runCommand);
  const comparison = await versionComparison(context, commit, runCommand);
  const filePath = safeChangePath(requestedPath);
  const result = comparison.parent
    ? await git(context, [
      "--no-literal-pathspecs",
      "diff",
      "--no-ext-diff",
      "--find-renames",
      "--unified=3",
      comparison.parent,
      commit,
      "--",
      ...exactFileDiffPathspecs(filePath)
    ], { runCommand })
    : await git(context, [
      "--no-literal-pathspecs",
      "show",
      "--format=",
      "--no-ext-diff",
      "--find-renames",
      "--unified=3",
      commit,
      "--",
      ...exactFileDiffPathspecs(filePath)
    ], { runCommand });
  return {
    commit,
    ...boundedDiff(output(result), lineLimit),
    historySnapshotCommit: snapshot,
    ok: true,
    parent: comparison.parent,
    path: filePath
  };
}

const __testables = Object.freeze({ repositoryReadContext });

export {
  inspectRepositoryHistory,
  repositoryVersionFileDiff,
  repositoryVersionFiles,
  __testables
};
