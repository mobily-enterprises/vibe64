// Update: check, checkpoint, prepare, regenerate and apply a session update from its canonical branch. Inspecting
// and recovering a failed update are in sessionWorkUpdateRecovery.js.
import crypto from "node:crypto";
import { PROJECT_REPOSITORY_MODE_LOCAL_SOURCE } from "@local/vibe64-core/server/projectRepository";
import { repositoryUpdateRelationship, repositoryUpdateStrategy } from "@local/vibe64-core/shared";
import { runVibe64Command } from "./managedCommandRunner.js";
import { createGitTurnCheckpoint, writeGitWorktreeTree } from "@local/vibe64-execution/server/gitTurnCheckpoint";
import { executionCleanupRequired } from "@local/vibe64-execution/server/result";
import { incomingFileCount, incomingVersionsBetween } from "./sessionNewerSaved.js";
import {
  assertBranch,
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
  mergeTrees,
  optionalGitOutput,
  normalizedDerivedArtifactPaths,
  regenerateDerivedArtifactTree,
  rememberCanonicalCommit,
  repositoryContext,
  runSessionWorkOperation,
  SAVE_TIMEOUT_MS,
  savedHistoryRewritten,
  saveError,
  saveRef,
  scopedSessionWorkCommand,
  sessionWorkComparison,
  treeWithDerivedArtifactsFromCommit
} from "./sessionWorkGit.js";
import {
  readAuthorityBranchHeads,
  readCanonical
} from "./sessionWorkAuthority.js";
import { normalizeText } from "@jskit-ai/kernel/shared/support/normalize";
import { doNothing } from "@local/vibe64-core/shared/doNothing";
import { keptSessionCommits } from "./sessionPassRecords.js";
import {
  sessionWorktreeTree,
  switchSessionWorktree,
  undoSessionUpdate,
  updateHeadMovedError,
  updateWorktreeChangedError,
  WORKTREE_WRITTEN_CODE
} from "./sessionWorktreeSwitch.js";

const UPDATE_CANCELLED_CODE = "vibe64_session_update_cancelled";

/**
 * Cancel stops Update until it starts changing the session's files: what ran before only read the
 * session and wrote Git objects, so a cancelled Update leaves the session as it was.
 * @param {AbortSignal | null} signal
 */
function throwIfUpdateCancelled(signal) {
  if (signal?.aborted) throw saveError("Update was cancelled before it changed this session.", UPDATE_CANCELLED_CODE);
}

function normalizedConflictRecovery(value = {}) {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return null;
  }
  const conflictPaths = Array.isArray(value.conflictPaths)
    ? [...new Set(value.conflictPaths.map(String).filter(Boolean))]
        .sort((left, right) => left.localeCompare(right))
    : [];
  const recovery = {
    baseCommit: normalizeText(value.baseCommit),
    canonicalCommit: normalizeText(value.canonicalCommit),
    checkpointTree: normalizeText(value.checkpointTree),
    conflictPaths,
    conflictTree: normalizeText(value.conflictTree),
    reviewId: normalizeText(value.reviewId),
    oldHead: normalizeText(value.oldHead),
    oldIndexTree: normalizeText(value.oldIndexTree)
  };
  if (Object.values(recovery).some((entry) => Array.isArray(entry) ? entry.length === 0 : !entry)) return null;
  // A bring-in's conflict names the branch it brought in, so its review brings in that branch again.
  const fromBranch = normalizeText(value.fromBranch);
  return fromBranch ? { ...recovery, fromBranch } : recovery;
}

/**
 * What a conflict asks of the person. `repositoryName` names the connected repository whose copy
 * conflicts; without it the conflict is in the session's own repository.
 * @param {string[]} conflictPaths
 * @param {string} [repositoryName]
 */
function conflictMessage(conflictPaths = [], repositoryName = "") {
  const count = conflictPaths.length;
  const files = conflictPaths.slice(0, 3).join(", ");
  const suffix = count > 3 ? ` and ${count - 3} more` : "";
  const where = repositoryName ? ` in connected repository ${repositoryName}` : "";
  return `${count} ${count === 1 ? "file" : "files"}${where} ${count === 1 ? "needs" : "need"} review before this session can update: ${files}${suffix}. Resolve ${count === 1 ? "it" : "them"} manually or with AI, then use Review resolved conflicts to apply Update. Fix it with AI can help with the repair.`;
}

function conflictRecoveryError(recovery) {
  return saveError(
    conflictMessage(recovery.conflictPaths),
    "vibe64_session_update_conflict",
    {
      conflictPaths: recovery.conflictPaths,
      conflictRecovery: recovery
    }
  );
}

async function resolvedConflictTree(runCommand, context, {
  currentRecovery,
  previousRecovery,
  reviewedConflictId,
  project
}) {
  const previous = reviewedConflictId ? normalizedConflictRecovery(previousRecovery) : null;
  if (!previous) {
    throw conflictRecoveryError(currentRecovery);
  }
  const originalConflictPaths = new Set(previous.conflictPaths);
  const stable = [
    "baseCommit",
    "canonicalCommit",
    "oldHead",
    "oldIndexTree"
  ].every((key) => previous[key] === currentRecovery[key]) &&
    currentRecovery.conflictPaths.every((entry) => originalConflictPaths.has(entry));
  if (!stable || reviewedConflictId !== previous.reviewId) {
    throw conflictRecoveryError(currentRecovery);
  }
  return conflictWorktreeTree(runCommand, context, { ...currentRecovery, project });
}

/**
 * A session saving to another branch than the project's: how many commits of the project's branch its HEAD lacks, which
 * bringing that branch in merges. Null for a session saving to the project's branch, or a project whose branch Git
 * cannot read (none such, or the repository out of reach).
 * @param {Function} runCommand
 * @param {object} context
 * @param {string} savedBranch the branch the session saves to
 * @param {string} sessionHead
 * @param {string} operationId
 * @param {{ commandOptions?: object, project?: object }} options
 */
async function mainBranchBehind(runCommand, context, savedBranch, sessionHead, operationId, options) {
  const main = context.projectBranch;
  if (context.mode === PROJECT_REPOSITORY_MODE_LOCAL_SOURCE || !main || main === savedBranch) return null;
  let mainCommit;
  try {
    mainCommit = await readBranchCommit(runCommand, context, main, operationId, options);
  } catch (error) {
    // The count is extra to the update check: a branch Git cannot read, missing or unreachable, leaves it out.
    if (["vibe64_session_bring_in_branch_missing", "vibe64_session_bring_in_branch_unreadable"].includes(error?.code)) return null;
    throw error;
  }
  const behind = Number(await gitOutput(runCommand, context, ["rev-list", "--count", `${sessionHead}..${mainCommit}`], options));
  return { branch: main, behind: Number.isSafeInteger(behind) && behind > 0 ? behind : 0 };
}

const HISTORY_REVIEW_PATHS = 100;

/**
 * The files a history-rewrite review lists: the first 100, with how many files there are in all, so the review can
 * say how many it does not list.
 * @param {string[]} paths
 */
function historyReviewPaths(paths = []) {
  return { changedPathCount: paths.length, changedPaths: paths.slice(0, HISTORY_REVIEW_PATHS) };
}

async function checkSessionUpdatesDirect({
  commandOptions = {},
  operationId = crypto.randomUUID(),
  project = {},
  runCommand = runVibe64Command,
  session = {}
} = {}) {
  const context = repositoryContext(session, project);
  runCommand = scopedSessionWorkCommand(runCommand, context, project, {
    label: "Checking repository for updates",
    operationId
  });
  await assertBranch(runCommand, context, { commandOptions, project });
  const canonical = await readCanonical(runCommand, context, operationId, { commandOptions, project });
  const canonicalCommit = canonical.commit;
  const [sessionHead, worktreeTree] = await Promise.all([
    gitOutput(runCommand, context, ["rev-parse", "--verify", "HEAD^{commit}"], {
      commandOptions,
      project
    }),
    writeGitWorktreeTree({
      baseCommit: "HEAD",
      project: commandProject(context, project),
      runCommand,
      worktreePath: context.worktreePath
    })
  ]);
  const historyRewritten = await savedHistoryRewritten(runCommand, context, canonicalCommit, sessionHead, {
    commandOptions,
    project
  });
  if (historyRewritten && context.mode !== PROJECT_REPOSITORY_MODE_LOCAL_SOURCE) {
    throw saveError(
      "The saved project history no longer descends from this session's starting version.",
      "vibe64_session_update_history_diverged"
    );
  }
  const historyReview = historyRewritten ? {
    baseCommit: context.baseCommit,
    canonicalCommit,
    sessionHead,
    worktreeTree,
    ...historyReviewPaths(await changedPathsBetween(
      runCommand,
      context,
      context.baseCommit,
      worktreeTree,
      { commandOptions, project }
    ))
  } : null;
  const [{ ahead, behind }, canonicalTree] = await Promise.all([
    countAheadBehind(runCommand, context, canonicalCommit, sessionHead, { commandOptions, project }),
    commitTree(runCommand, context, canonicalCommit, { commandOptions, project })
  ]);
  // The saved version is in the session exactly when the session lacks none of its commits.
  const canonicalInSession = behind === 0;
  const relationship = repositoryUpdateRelationship(ahead, behind);
  // The newer saved versions and how many files they change, for the message a session behind main is given.
  const [incoming, fileCount] = behind > 0
    ? await Promise.all([
      incomingVersionsBetween(runCommand, context, sessionHead, canonicalCommit, { commandOptions, project }),
      historyRewritten ? null : incomingFileCount(runCommand, context, sessionHead, canonicalCommit, { commandOptions, project })
    ])
    : [{ incomingVersions: [], incomingVersionsTruncated: false }, null];
  const mainBehind = await mainBranchBehind(runCommand, context, canonical.canonicalBranch || context.branch, sessionHead, operationId, {
    commandOptions,
    project
  });
  return {
    ahead,
    baseCommit: context.baseCommit,
    behind,
    branch: canonical.canonicalBranch || context.branch,
    canonicalCommit,
    canonicalSource: {
      authority: context.mode,
      commit: canonicalCommit,
      ref: `refs/heads/${canonical.canonicalBranch || context.branch}`,
      ...(context.mode === PROJECT_REPOSITORY_MODE_LOCAL_SOURCE
        ? {}
        : { repository: context.remoteUrl })
    },
    ...incoming,
    ...(fileCount === null ? {} : { incomingFileCount: fileCount }),
    ...(mainBehind ? { mainBehind } : {}),
    ok: true,
    operationId,
    reconciled: !historyRewritten && canonicalInSession,
    ...(historyReview ? { historyReview } : {}),
    repositoryMode: context.mode,
    relationship,
    sessionCurrent: canonicalInSession,
    sessionHead,
    sessionMatchesCanonical: worktreeTree === canonicalTree,
    updateAvailable: historyRewritten || !canonicalInSession,
    updateStrategy: repositoryUpdateStrategy(relationship)
  };
}

async function checkSessionUpdates({
  commandOptions = {},
  operationId = crypto.randomUUID(),
  project = {},
  runCommand = runVibe64Command,
  runProjectSourceExclusive = async (operation) => operation(),
  session = {}
} = {}) {
  const context = repositoryContext(session, project);
  return runProjectSourceExclusive(() => runSessionWorkOperation({
    commandOptions,
    context,
    label: "Checking repository for updates",
    operation: "check-updates",
    operationId,
    project,
    runCommand
  }), {
    operation: `check-session-updates:${context.sessionId}`
  });
}

// A head read that hangs fails well within the probe's 30 s cadence, so the
// probe reports it and retries inside the product's 60 s limit.
const AUTHORITY_HEAD_READ_TIMEOUT_MS = 20_000;

/**
 * The update probe's read, with one head read per authority repository
 * however many sessions share it, made as the first of those sessions whose
 * recorded Git actor can read it: an in-process ls-refs request to GitHub, or
 * `git ls-remote` for a managed or local authority. Each session gets its
 * canonical branch `head`, or `{ code, error }`. A session absent from
 * the result was not read: its authority has no recorded Git actor yet (a
 * person's first check of the session records one).
 */
async function readSessionAuthorityHeads({
  executionFor,
  project = {},
  sessions = []
} = {}) {
  const results = new Map();
  const authorities = new Map();
  for (const session of sessions) {
    let context;
    try {
      context = repositoryContext(session, project);
    } catch (error) {
      results.set(normalizeText(session.sessionId), { code: normalizeText(error?.code), error: normalizeText(error?.message) });
      continue;
    }
    const members = authorities.get(context.remoteUrl) || [];
    members.push({ context, session });
    authorities.set(context.remoteUrl, members);
  }
  for (const members of authorities.values()) {
    let execution = null;
    let executor = null;
    let refusal = null;
    for (const member of members) {
      const candidate = await executionFor(member.session);
      if (candidate?.ok !== false) {
        execution = candidate;
        executor = member;
        break;
      }
      if (candidate.code !== "vibe64_session_git_command_actor_missing") refusal ||= candidate;
    }
    let failure = refusal && { code: normalizeText(refusal.code), error: normalizeText(refusal.error) };
    if (execution) {
      try {
        const heads = await readAuthorityBranchHeads(
          scopedSessionWorkCommand(execution.runCommand, executor.context, project, {
            label: "Checking repository for updates"
          }),
          executor.context,
          members.map(({ context }) => context.branch),
          { commandOptions: { ...execution.commandOptions, timeout: AUTHORITY_HEAD_READ_TIMEOUT_MS }, project },
          execution.readRemoteHeads
        );
        for (const { context } of members) {
          const head = heads.get(context.branch);
          results.set(context.sessionId, head ? { head } : {
            code: "vibe64_session_update_branch_missing",
            error: `The ${context.branch} branch is no longer in the project's repository.`
          });
        }
        continue;
      } catch (error) {
        failure = {
          code: normalizeText(error?.code) || "vibe64_session_update_check_failed",
          error: normalizeText(error?.message) || "The project's repository could not be checked for updates."
        };
      }
    }
    if (failure) for (const { context } of members) results.set(context.sessionId, failure);
  }
  return results;
}

/**
 * Applies the prepared update. The session's AI may be working, so the switch changes only the paths Update changes
 * and never overwrites a file written after the checkpoint; files written elsewhere stay as the session's unsaved
 * work. When a file Update changes is written while it runs, Update stops and puts the session back, keeping every
 * file as last written.
 */
async function applySessionUpdate(runCommand, context, {
  canonicalCommit,
  checkpointCommit,
  checkpointTree,
  commandOptions,
  headCommit,
  mergedCommit,
  mergedTree,
  oldHead,
  oldIndexTree,
  project
}) {
  const options = { commandOptions, project };
  const updatedPathStatuses = await changedPathStatusesBetween(runCommand, context, checkpointTree, mergedTree, options);
  let switched = false;
  try {
    await switchSessionWorktree(runCommand, context, checkpointCommit, mergedCommit, options);
    switched = true;
    // HEAD moves to the saved version, or to the last of the session's pass records rebuilt on it (keptPassRecords).
    await git(runCommand, context, ["update-ref", "HEAD", headCommit, oldHead], options);
    await git(runCommand, context, ["read-tree", headCommit], options);
    const updatedTree = await sessionWorktreeTree(runCommand, context, project);
    const written = (await changedPathsBetween(runCommand, context, mergedTree, updatedTree, options))
      .filter((entry) => updatedPathStatuses.has(entry));
    if (written.length) throw updateWorktreeChangedError(written);
    await rememberCanonicalCommit(runCommand, context, canonicalCommit, options);
    // The main chat's AI is told which files changed; a long list is cut, with its full count.
    return {
      currentTree: updatedTree,
      reconciled: true,
      status: "updated",
      updatedPathCount: updatedPathStatuses.size,
      updatedPaths: [...updatedPathStatuses.keys()].sort((left, right) => left.localeCompare(right)).slice(0, 50)
    };
  } catch (error) {
    const { headMoved, undone, written } = await undoSessionUpdate(runCommand, context, {
      canonicalCommit,
      checkpointCommit,
      checkpointTree,
      headCommit,
      mergedTree,
      oldHead,
      oldIndexTree,
      options,
      project,
      switched,
      updatedPathStatuses
    });
    if (headMoved) throw updateHeadMovedError();
    if (!undone || written.length || error?.code === WORKTREE_WRITTEN_CODE) {
      throw updateWorktreeChangedError(written.length ? written : error?.changedPaths || [], { undone });
    }
    throw error;
  }
}

async function captureSessionWorkUpdateCheckpointDirect({
  commandOptions = {},
  operationId,
  project = {},
  runCommand = runVibe64Command,
  session = {}
} = {}) {
  const context = repositoryContext(session, project);
  await assertBranch(runCommand, context, { commandOptions, project });
  const checkpoint = await createGitTurnCheckpoint({
    outerTurnId: `update:${operationId}`,
    outcome: "completed",
    project: commandProject(context, project),
    runCommand,
    sessionId: context.sessionId,
    timestamp: new Date().toISOString(),
    worktreePath: context.worktreePath
  });
  const [oldHead, oldIndexTree] = await Promise.all([
    gitOutput(runCommand, context, ["rev-parse", "HEAD"], { commandOptions, project }),
    gitOutput(runCommand, context, ["write-tree"], { commandOptions, project })
  ]);
  return { checkpointCommit: checkpoint.commit, checkpointTree: checkpoint.tree, oldHead, oldIndexTree };
}

/**
 * Update keeps each pass record's boundary (sessionPassRecords.js): the session's own records since its saved version,
 * oldest first, each rebuilt on the newer saved version as a commit of its own, merged as Update merges the session's
 * work and under the record's own message, so the later Save keeps each pass's work as a commit of its own; a merge
 * commit that brings in a branch the newer saved version lacks is rebuilt with its other parents, so its branch stays
 * merged, while a merge of saved work the newer version already has is left to the work (keptSessionCommits). The first
 * record whose merge conflicts ends them: it, and the work after it, stay the session's uncommitted work, as Update
 * leaves all of it otherwise. Returns the commit the session's HEAD moves to: the last record's, or the saved version.
 */
async function keptPassRecords(runCommand, context, {
  canonicalCommit,
  changeBaseCommit,
  commandOptions,
  derivedArtifactPaths,
  oldHead,
  project
}) {
  const options = { commandOptions, project };
  let headCommit = canonicalCommit;
  for (const record of await keptSessionCommits(runCommand, context, canonicalCommit, oldHead, options)) {
    const merged = await mergeTrees(runCommand, context, {
      baseCommit: changeBaseCommit,
      canonicalCommit,
      checkpointTree: await treeWithDerivedArtifactsFromCommit(runCommand, context, {
        ...options,
        derivedArtifactPaths,
        sourceCommit: canonicalCommit,
        tree: record.tree
      }),
      ...options
    });
    if (merged.conflictPaths.length) break;
    headCommit = await createVirtualCommit(runCommand, context, {
      ...options,
      baseCommit: headCommit,
      extraParents: record.extraParents,
      message: record.message,
      tree: merged.mergedTree
    });
  }
  return headCommit;
}

async function prepareSessionWorkUpdateDirect({
  checkpoint = {},
  commandOptions = {},
  conflictRecovery = null,
  derivedArtifactPaths = [],
  historyReview = null,
  operationId,
  project = {},
  reviewedConflictId = "",
  runCommand = runVibe64Command,
  session = {}
} = {}) {
  const context = repositoryContext(session, project);
  const { checkpointCommit, checkpointTree, oldHead, oldIndexTree } = checkpoint;
  const { commit: canonicalCommit } = await readCanonical(runCommand, context, operationId, { commandOptions, project });
  const historyRewritten = await savedHistoryRewritten(runCommand, context, canonicalCommit, oldHead, {
    commandOptions,
    project
  });
  if (historyRewritten || historyReview) {
    if (context.mode !== PROJECT_REPOSITORY_MODE_LOCAL_SOURCE) {
      throw saveError(
        "The saved project history no longer descends from this session's starting version.",
        "vibe64_session_update_history_diverged"
      );
    }
    const expected = { baseCommit: context.baseCommit, canonicalCommit, sessionHead: oldHead, worktreeTree: checkpointTree };
    const reviewedRepair = reviewedConflictId && conflictRecovery?.reviewId === reviewedConflictId &&
      conflictRecovery.baseCommit === context.baseCommit && conflictRecovery.canonicalCommit === canonicalCommit &&
      conflictRecovery.oldHead === oldHead && conflictRecovery.oldIndexTree === oldIndexTree;
    if (!reviewedRepair && (!historyReview || Object.entries(expected).some(([key, value]) => historyReview[key] !== value))) {
      throw saveError(
        "The project history was rewritten. Open Repository, check for updates, then review and reconcile this session.",
        "vibe64_session_history_review_required"
      );
    }
  }
  const comparison = await sessionWorkComparison(runCommand, context, {
    baseCommit: context.baseCommit,
    canonicalCommit,
    sessionHead: oldHead,
    worktreeTree: checkpointTree,
    reconcileHistory: historyRewritten
  }, { commandOptions, project });
  const derivedPathSet = new Set(normalizedDerivedArtifactPaths(derivedArtifactPaths));
  const authoredChangedPaths = comparison.changedPaths
    .filter((filePath) => !derivedPathSet.has(filePath));
  const canonicalInSession = await commitIsAncestor(
    runCommand,
    context,
    canonicalCommit,
    oldHead,
    { commandOptions, project }
  );
  if (canonicalInSession && !historyRewritten) {
    return {
      baseCommit: context.baseCommit,
      canonicalCommit,
      canonicalTree: comparison.canonicalTree,
      changeBaseCommit: comparison.changeBaseCommit,
      checkpointCommit,
      checkpointTree,
      currentTree: checkpointTree,
      ok: true,
      operationId,
      mode: context.mode,
      reconciled: true,
      repositoryMode: context.mode,
      sessionCurrent: canonicalInSession,
      sessionMatchesCanonical: comparison.sessionMatchesCanonical,
      status: "already_current"
    };
  }

  let mergedSourceTree = comparison.canonicalTree;
  if (authoredChangedPaths.length) {
    const checkpointTreeForMerge = await treeWithDerivedArtifactsFromCommit(runCommand, context, {
      commandOptions,
      derivedArtifactPaths,
      project,
      sourceCommit: canonicalCommit,
      tree: checkpointTree
    });
    const mergeResult = await mergeTrees(runCommand, context, {
      baseCommit: comparison.changeBaseCommit,
      explicitBase: historyRewritten,
      canonicalCommit,
      checkpointTree: checkpointTreeForMerge,
      commandOptions,
      project
    });
    const currentRecovery = mergeResult.conflictPaths.length > 0
      ? {
          baseCommit: comparison.changeBaseCommit,
          canonicalCommit,
          checkpointTree,
          conflictPaths: mergeResult.conflictPaths,
          conflictTree: mergeResult.conflictTree,
          oldHead,
          oldIndexTree,
          reviewId: crypto.randomUUID()
        }
      : null;
    mergedSourceTree = currentRecovery
      ? await resolvedConflictTree(runCommand, context, {
        currentRecovery,
        previousRecovery: conflictRecovery,
        reviewedConflictId,
        project
      })
      : mergeResult.mergedTree;
  }
  const headCommit = authoredChangedPaths.length && !historyRewritten ? await keptPassRecords(runCommand, context, {
    canonicalCommit,
    changeBaseCommit: comparison.changeBaseCommit,
    commandOptions,
    derivedArtifactPaths,
    oldHead,
    project
  }) : canonicalCommit;
  return {
    ...checkpoint,
    baseCommit: context.baseCommit,
    canonicalCommit,
    canonicalTree: comparison.canonicalTree,
    changeBaseCommit: comparison.changeBaseCommit,
    headCommit,
    mergedSourceTree,
    mode: context.mode,
    operationId,
    repositoryMode: context.mode,
    sessionCurrent: true,
    ...(!authoredChangedPaths.length ? { sessionMatchesCanonical: true } : {}),
    status: "prepared"
  };
}

/**
 * The newest commit of `branch` in the session's repository, fetched into an operation ref that is removed after:
 * never the session's saved branch, whose remembered commit stays as it was.
 */
async function readBranchCommit(runCommand, context, branch, operationId, options) {
  await git(runCommand, context, ["remote", "set-url", "origin", context.remoteUrl], options);
  const operationRef = saveRef(context, operationId, "bring-in");
  try {
    const fetched = await git(runCommand, context, ["fetch", "--no-tags", "origin", `+refs/heads/${branch}:${operationRef}`], {
      ...options,
      required: false
    });
    if (fetched?.ok !== true) {
      const gitSaid = String(fetched?.stderr || fetched?.error || "").trim();
      if (!gitSaid || /couldn't find remote ref/iu.test(gitSaid)) {
        throw saveError(
          `Vibe64 couldn't read branch ${branch} from the project's repository: check its name in the Branches list.`,
          "vibe64_session_bring_in_branch_missing",
          { branch }
        );
      }
      // Git reached no such branch for another reason (the network, the sign-in, a locked repository): say what it said.
      throw saveError(
        `Vibe64 couldn't read branch ${branch} from the project's repository: ${gitSaid.split("\n")[0].replace(/\.$/u, "")}. Check the connection and try again.`,
        "vibe64_session_bring_in_branch_unreadable",
        { branch }
      );
    }
    return await gitOutput(runCommand, context, ["rev-parse", "--verify", `${operationRef}^{commit}`], options);
  } finally {
    await deleteOperationRef(runCommand, context, operationRef, options);
  }
}

/** Refuses a branch a session cannot bring in: none, its own saved branch, or a name Git refuses. */
async function assertBringInBranch(runCommand, context, branch, options) {
  if (context.mode === PROJECT_REPOSITORY_MODE_LOCAL_SOURCE) {
    throw saveError("A session on a local folder has no other branches to bring in.", "vibe64_session_bring_in_unavailable");
  }
  if (branch && branch === context.branch) {
    throw saveError(
      `This session saves to ${branch} already: Update session brings in its newer work.`,
      "vibe64_session_bring_in_branch_invalid",
      { branch }
    );
  }
  const valid = branch && !branch.startsWith("-") &&
    (await git(runCommand, context, ["check-ref-format", "--branch", branch], { ...options, required: false }))?.ok === true;
  if (!valid) {
    throw saveError(`${JSON.stringify(branch)} is not a branch name.`, "vibe64_session_bring_in_branch_invalid", { branch });
  }
}

/**
 * Bring in a branch: the `fromBranch` stage Update runs in place of `update-prepare`. The session's saved commit (it
 * must hold its own branch's newest saved work, and no unsaved changes) is merged with the branch's newest commit into
 * a merge commit with both parents, which becomes the session's HEAD through Update's own later stages (the files it
 * changes switched, Preview restarted); Save then keeps it on the session's branch as a merge (sessionWorkSave.js).
 * The merge takes the session's committed files, so a conflict is Update's own: its files are listed with a review id,
 * and the run with that id takes the person's resolved files for exactly those paths, the only ones that may differ
 * from the session's commit then, while the merge still conflicts there. The session's saved commit, and what Vibe64
 * remembers of it, stay as they were.
 */
async function prepareSessionWorkBringInDirect({
  checkpoint = {},
  commandOptions = {},
  conflictRecovery = null,
  derivedArtifactPaths = [],
  fromBranch = "",
  operationId,
  project = {},
  reviewedConflictId = "",
  runCommand = runVibe64Command,
  session = {}
} = {}) {
  const context = repositoryContext(session, project);
  const options = { commandOptions, project };
  const branch = normalizeText(fromBranch);
  await assertBringInBranch(runCommand, context, branch, options);
  const { checkpointTree, oldHead, oldIndexTree } = checkpoint;
  const { commit: canonicalCommit } = await readCanonical(runCommand, context, operationId, options);
  if (!await commitIsAncestor(runCommand, context, canonicalCommit, oldHead, options)) {
    throw saveError(
      `This session doesn't have ${context.branch}'s newest saved work yet: update it from ${context.branch} first, then bring in ${branch}.`,
      "vibe64_session_bring_in_update_first",
      { branch: context.branch }
    );
  }
  const previous = reviewedConflictId ? normalizedConflictRecovery(conflictRecovery) : null;
  // Only the run of that very review, on the same session, takes the person's resolved files.
  const reviewed = previous?.fromBranch === branch && previous.reviewId === reviewedConflictId &&
    previous.oldHead === oldHead && previous.oldIndexTree === oldIndexTree;
  const resolvedPaths = new Set(reviewed ? previous.conflictPaths : []);
  const derived = new Set(normalizedDerivedArtifactPaths(derivedArtifactPaths));
  const changed = (await changedPathsBetween(runCommand, context, oldHead, checkpointTree, options))
    .filter((filePath) => !derived.has(filePath));
  const saveFirst = (paths) => saveError(
    `Save this session's work first, then bring in ${branch}: the merge brings ${branch} into this session's saved work.`,
    "vibe64_session_bring_in_save_first",
    { branch, unsavedPaths: paths.slice(0, 20) }
  );
  const unsaved = changed.filter((filePath) => !resolvedPaths.has(filePath));
  if (unsaved.length) throw saveFirst(unsaved);
  const fromCommit = await readBranchCommit(runCommand, context, branch, operationId, options);
  const broughtIn = { branch, commit: fromCommit };
  if (await commitIsAncestor(runCommand, context, fromCommit, oldHead, options)) {
    return { broughtIn, canonicalCommit, mode: context.mode, ok: true, operationId, repositoryMode: context.mode, status: "already_current" };
  }
  const mergeBase = await optionalGitOutput(runCommand, context, ["merge-base", oldHead, fromCommit], options);
  if (!mergeBase) {
    throw saveError(
      `${branch} shares no history with this session's branch, so it can't be brought in.`,
      "vibe64_session_bring_in_unrelated",
      { branch }
    );
  }
  const merged = await mergeTrees(runCommand, context, {
    ...options,
    baseCommit: mergeBase,
    canonicalCommit: fromCommit,
    // The session's committed files, with the branch's derived artifacts (regenerated after), as Update takes them.
    checkpointTree: await treeWithDerivedArtifactsFromCommit(runCommand, context, {
      ...options,
      derivedArtifactPaths,
      sourceCommit: fromCommit,
      tree: await commitTree(runCommand, context, oldHead, options)
    })
  });
  // The branch moved so that it no longer conflicts: the merge takes the session's committed files, so the person's
  // resolved files, not yet saved, would be switched away.
  if (!merged.conflictPaths.length && changed.length) throw saveFirst(changed);
  const mergedTree = merged.conflictPaths.length
    ? await resolvedConflictTree(runCommand, context, {
      currentRecovery: {
        baseCommit: mergeBase,
        canonicalCommit: fromCommit,
        checkpointTree,
        conflictPaths: merged.conflictPaths,
        conflictTree: merged.conflictTree,
        fromBranch: branch,
        oldHead,
        oldIndexTree,
        reviewId: crypto.randomUUID()
      },
      previousRecovery: previous?.fromBranch === branch ? conflictRecovery : null,
      reviewedConflictId,
      project
    })
    : merged.mergedTree;
  const mergeCommit = await createVirtualCommit(runCommand, context, {
    ...options,
    baseCommit: oldHead,
    extraParents: [fromCommit],
    message: `Merge branch '${branch}' into ${context.branch}`,
    tree: mergedTree
  });
  return {
    ...checkpoint,
    baseCommit: context.baseCommit,
    broughtIn: { ...broughtIn, mergeCommit },
    canonicalCommit,
    canonicalTree: await commitTree(runCommand, context, canonicalCommit, options),
    changeBaseCommit: oldHead,
    headCommit: mergeCommit,
    mergedSourceTree: mergedTree,
    mode: context.mode,
    operationId,
    repositoryMode: context.mode,
    sessionCurrent: true,
    status: "prepared"
  };
}

async function regenerateSessionWorkUpdateDirect({
  commandOptions = {},
  derivedArtifactPaths = [],
  prepared = {},
  project = {},
  refreshDerivedArtifacts,
  runCommand = runVibe64Command,
  session = {}
} = {}) {
  const context = repositoryContext(session, project);
  const { derivedArtifactsKept, tree: mergedTree } = await regenerateDerivedArtifactTree(runCommand, context, {
    baseCommit: prepared.canonicalCommit,
    commandOptions,
    derivedArtifactPaths,
    project,
    refreshDerivedArtifacts,
    tree: prepared.mergedSourceTree
  });
  const mergedCommit = mergedTree === prepared.canonicalTree
    ? prepared.canonicalCommit
    : await createVirtualCommit(runCommand, context, {
      baseCommit: prepared.canonicalCommit,
      commandOptions,
      message: "Vibe64 session update result",
      project,
      tree: mergedTree
    });
  return { ...prepared, ...(derivedArtifactsKept ? { derivedArtifactsKept } : {}), mergedCommit, mergedTree };
}

async function applySessionWorkUpdateDirect({
  commandOptions = {},
  prepared = {},
  project = {},
  runCommand = runVibe64Command,
  session = {}
} = {}) {
  const context = repositoryContext(session, project);
  const reconciliation = await applySessionUpdate(runCommand, context, {
    ...prepared,
    commandOptions,
    project
  });
  return { ...prepared, ok: true, ...reconciliation };
}

/**
 * Update's stages under the project's source lock. `signal` (an AI task's Cancel) stops a reading
 * stage's processes and every later stage; the apply stage, which changes the session's files,
 * always runs to its own end, rolling back what it could not finish.
 */
async function runSessionUpdateStages({
  beforeSourceChange = doNothing,
  derivedArtifactPaths = [],
  onProgress = doNothing,
  operationId = crypto.randomUUID(),
  project = {},
  runProjectSourceExclusive = async (operation) => operation(),
  session = {},
  signal = null,
  ...input
}, runStage) {
  const context = repositoryContext(session, project);
  const run = (operation, values = {}, stageSignal = null) => runStage(operation, {
    ...input,
    derivedArtifactPaths,
    operationId,
    project,
    session,
    signal: stageSignal,
    ...values
  });
  const stage = async (operation, values = {}) => {
    throwIfUpdateCancelled(signal);
    try {
      return await run(operation, values, signal);
    } catch (error) {
      // A stage whose processes could not be stopped keeps that failure: it names what is still running.
      if (signal?.aborted && !executionCleanupRequired(error)) throwIfUpdateCancelled(signal);
      throw error;
    }
  };
  await onProgress({ kind: "lock", message: "Waiting for exclusive repository access.", stage: "repository-lock" });
  return runProjectSourceExclusive(async () => {
    await onProgress({ kind: "checkpoint", message: "Capturing this session's complete worktree.", stage: "checkpointing" });
    const checkpoint = await stage("update-checkpoint");
    await onProgress({ ...checkpoint, kind: "checkpoint", message: "Session checkpoint captured.", stage: "checkpointed" });
    const bringIn = normalizeText(input.fromBranch);
    await onProgress({
      kind: "update",
      message: bringIn ? `Fetching ${bringIn} and merging it into this session.` : "Fetching the latest saved version and merging session changes.",
      stage: "merging"
    });
    let prepared = await stage(bringIn ? "update-bring-in-prepare" : "update-prepare", { checkpoint });
    if (prepared.status === "already_current") return prepared;
    await onProgress({
      kind: "update",
      message: derivedArtifactPaths.length
        ? "Regenerating project diagrams from the merged source."
        : "Preparing the merged session worktree.",
      stage: "regenerating"
    });
    prepared = await stage("update-derived", { prepared });
    if (prepared.derivedArtifactsKept) await onProgress(derivedArtifactsKeptProgress(prepared.derivedArtifactsKept, "update"));
    await onProgress({ ...prepared, kind: "update", message: "A conflict-free session update is ready.", stage: "prepared" });
    throwIfUpdateCancelled(signal);
    await onProgress({ kind: "update", message: "Applying and verifying the session update.", stage: "mutating" });
    await beforeSourceChange();
    return run("update-apply", { prepared });
  }, { operation: `update-session:${context.sessionId}` });
}

async function updateSessionWork(input = {}) {
  const { commandOptions = {}, runCommand = runVibe64Command, ...options } = input;
  return runSessionUpdateStages(options, (operation, values) => {
    const { project, session, operationId, signal, ...stageInput } = values;
    return runSessionWorkOperation({
      commandOptions: signal ? { ...commandOptions, signal } : commandOptions,
      context: repositoryContext(session, project),
      input: stageInput,
      label: "Updating session from repository",
      operation,
      operationId,
      project,
      runCommand,
      timeout: operation === "update-derived" ? 10 * 60_000 : SAVE_TIMEOUT_MS
    });
  });
}

export {
  applySessionWorkUpdateDirect,
  captureSessionWorkUpdateCheckpointDirect,
  checkSessionUpdates,
  checkSessionUpdatesDirect,
  conflictMessage,
  prepareSessionWorkBringInDirect,
  prepareSessionWorkUpdateDirect,
  readBranchCommit,
  historyReviewPaths,
  readSessionAuthorityHeads,
  regenerateSessionWorkUpdateDirect,
  throwIfUpdateCancelled,
  updateSessionWork
};
