// Save: inspect session work and changes, then checkpoint, prepare, publish,
// reconcile and recover a Save to the canonical branch.
import crypto from "node:crypto";
import { PROJECT_REPOSITORY_MODE_GITHUB } from "@local/vibe64-core/server/projectRepository";
import { runVibe64Command } from "./managedCommandRunner.js";
import { isFallbackGitIdentityEmail } from "@local/vibe64-execution/server/gitIdentityEnv";
import { createGitTurnCheckpoint } from "@local/vibe64-execution/server/gitTurnCheckpoint";
import {
  assertBranch,
  changedPathsBetween,
  commandProject,
  commitIsAncestor,
  commitTree,
  deleteOperationRef,
  derivedArtifactsKeptProgress,
  git,
  gitOutput,
  normalizedDerivedArtifactPaths,
  preparedSaveRef,
  regenerateDerivedArtifactTree,
  repositoryContext,
  runSessionWorkOperation,
  savedHistoryRewritten,
  saveError,
  scopedSessionWorkCommand,
  sessionWorkComparison,
  treeWithDerivedArtifactsFromCommit
} from "./sessionWorkGit.js";
import { readCanonical } from "./sessionWorkAuthority.js";
import { newerSavedRefusal, readNewerSaved } from "./sessionNewerSaved.js";
import {
  inspectSessionChangeDiff,
  inspectSessionChangeDiffDirect,
  inspectSessionChanges,
  inspectSessionChangesDirect,
  inspectSessionWork,
  inspectSessionWorkDirect
} from "./sessionWorkInspection.js";
import {
  createSaveCommit,
  publishSaveCommit,
  reconcileSession,
  refreshVerifiedGithubMirror,
  retryableMirrorMaintenance
} from "./sessionWorkPublication.js";
import { recoverSessionWorkSave } from "./sessionWorkSaveRecovery.js";
import { normalizeText } from "@jskit-ai/kernel/shared/support/normalize";
import { doNothing } from "@local/vibe64-core/shared/doNothing";

async function prepareSessionPullRequestBranch({
  project,
  session,
  commandOptions = {},
  runCommand = runVibe64Command
}) {
  const context = repositoryContext(session, project);
  const ref = `refs/heads/${context.branch}`;
  const options = { commandOptions, project };
  const existing = await gitOutput(runCommand, context, ["ls-remote", "--heads", context.remoteUrl, ref], options);
  if (!existing) {
    // An empty lease creates only an absent ref, including for locally committed baselines.
    await git(runCommand, context, ["push", `--force-with-lease=${ref}:`, context.remoteUrl, `${context.baseCommit}:${ref}`], options);
  }
  await git(runCommand, context, ["remote", "set-url", "origin", context.remoteUrl], options);
}

async function rememberPreparedSaveCommit(runCommand, context, operationId, commit, options = {}) {
  const ref = preparedSaveRef(context, operationId);
  await git(runCommand, context, ["update-ref", ref, commit], options);
  return ref;
}

async function captureSessionWorkSaveCheckpoint(runCommand, context, options = {}) {
  const {
    commandOptions = {},
    operationId,
    project = {}
  } = options;
  await assertBranch(runCommand, context, { commandOptions, project });
  const checkpoint = await createGitTurnCheckpoint({
    outerTurnId: `save:${operationId}`,
    outcome: "completed",
    project: commandProject(context, project),
    runCommand,
    sessionId: context.sessionId,
    timestamp: new Date().toISOString(),
    worktreePath: context.worktreePath
  });
  const sessionHead = await gitOutput(runCommand, context, ["rev-parse", "--verify", "HEAD^{commit}"], {
    commandOptions,
    project
  });
  return {
    baseCommit: context.baseCommit,
    branch: context.branch,
    checkpointCommit: checkpoint.commit,
    checkpointTree: checkpoint.tree,
    mode: context.mode,
    operationId,
    sessionHead
  };
}

/**
 * The checkpoint Save would commit for the session's work as it is now, captured as Save captures it: a recorded
 * commit message keeps its tree, so Save uses the message only for that work.
 */
async function captureSessionWorkSaveCheckpointDirect({
  commandOptions = {},
  operationId = crypto.randomUUID(),
  project = {},
  runCommand = runVibe64Command,
  session = {}
} = {}) {
  const context = repositoryContext(session, project);
  return captureSessionWorkSaveCheckpoint(scopedSessionWorkCommand(runCommand, context, project, {
    label: "Capturing work for Save",
    operationId
  }), context, { commandOptions, operationId, project });
}

async function prepareSessionWorkSaveMessageDirect({
  commandOptions = {},
  derivedArtifactPaths = [],
  limit = 40,
  operationId = crypto.randomUUID(),
  project = {},
  runCommand = runVibe64Command,
  session = {}
} = {}) {
  const context = repositoryContext(session, project);
  runCommand = scopedSessionWorkCommand(runCommand, context, project, {
    label: "Capturing work for Save",
    operationId
  });
  const checkpoint = await captureSessionWorkSaveCheckpoint(runCommand, context, {
    commandOptions,
    operationId,
    project
  });
  const changes = await inspectSessionChangesDirect({
    commandOptions,
    derivedArtifactPaths,
    includeInitialDiff: false,
    limit,
    project,
    runCommand,
    session,
    worktreeTree: checkpoint.checkpointTree
  });
  if (!changes.totalCount) {
    throw saveError(
      "This session has no work to save.",
      "vibe64_session_save_no_changes"
    );
  }
  return {
    changes,
    checkpoint
  };
}

async function assertSessionWorkSaveCheckpoint(runCommand, context, checkpoint, options = {}) {
  const {
    commandOptions = {},
    operationId,
    project = {}
  } = options;
  const checkpointCommit = normalizeText(checkpoint?.checkpointCommit);
  const checkpointTree = normalizeText(checkpoint?.checkpointTree);
  if (
    !checkpointCommit ||
    !checkpointTree ||
    normalizeText(checkpoint?.operationId) !== normalizeText(operationId) ||
    normalizeText(checkpoint?.baseCommit) !== context.baseCommit ||
    normalizeText(checkpoint?.branch) !== context.branch ||
    normalizeText(checkpoint?.mode) !== context.mode
  ) {
    throw saveError(
      "Save cannot verify the captured worktree. Capture and name the work again.",
      "vibe64_session_save_checkpoint_invalid"
    );
  }
  const recordedTree = await commitTree(runCommand, context, checkpointCommit, {
    commandOptions,
    project
  });
  if (recordedTree !== checkpointTree) {
    throw saveError(
      "Save cannot verify the captured worktree. Capture and name the work again.",
      "vibe64_session_save_checkpoint_invalid"
    );
  }
  const checkpointSessionHead = normalizeText(checkpoint?.sessionHead);
  const currentSessionHead = checkpointSessionHead
    ? await gitOutput(runCommand, context, ["rev-parse", "--verify", "HEAD^{commit}"], {
      commandOptions,
      project
    })
    : "";
  if (checkpointSessionHead && currentSessionHead !== checkpointSessionHead) {
    throw saveError(
      "The session history changed while Vibe64 was naming this work. Save was not started; try again.",
      "vibe64_session_save_message_stale"
    );
  }
  return checkpoint;
}

// The subject Genesis gives the commit that records a pass finished (its `passes done --commit`), which Vibe64 asks
// for when it archives the pass's completed plan (serviceSessionWork.js's finishArchivedPlan).
const PASS_FINISHED_SUBJECT = "Pass finished: ";

/**
 * The commits Save makes on the saved branch, oldest first, each a tree and its message. Save folds the session's work
 * into one commit, unless the session's own commits since the saved version include pass records (Genesis's "Pass
 * finished: …" commits): then each record ends a commit of its own, its tree with the saved version's derived
 * artifacts, under the record's own message, so the pass's work, and only it, comes before the saved commit that
 * carries its record, where Genesis marks the pass. The work after the last record is the last commit, with this
 * Save's message; a record with no work after it takes the regenerated tree itself.
 */
async function saveSegments(runCommand, context, {
  canonicalCommit,
  checkpointTree,
  commandOptions,
  derivedArtifactPaths,
  mergedTree,
  message,
  project,
  sessionHead
}) {
  const options = { commandOptions, project };
  const listed = await gitOutput(runCommand, context, [
    "log", "--first-parent", "--reverse", "--format=%H %T %s", `${canonicalCommit}..${sessionHead}`
  ], options);
  const segments = [];
  let recordTree = "";
  for (const line of listed.split("\n")) {
    const [commit, tree, ...subject] = line.split(" ");
    if (!subject.join(" ").startsWith(PASS_FINISHED_SUBJECT) ||
        !await commitIsAncestor(runCommand, context, canonicalCommit, commit, options)) continue;
    recordTree = tree;
    segments.push({
      message: await gitOutput(runCommand, context, ["log", "-1", "--format=%B", commit], options),
      tree: await treeWithDerivedArtifactsFromCommit(runCommand, context, {
        commandOptions,
        derivedArtifactPaths,
        project,
        sourceCommit: canonicalCommit,
        tree
      })
    });
  }
  const derived = new Set(normalizedDerivedArtifactPaths(derivedArtifactPaths));
  const workAfter = !recordTree || (await changedPathsBetween(runCommand, context, recordTree, checkpointTree, options))
    .some((filePath) => !derived.has(filePath));
  if (workAfter) segments.push({ message, tree: mergedTree });
  else segments.at(-1).tree = mergedTree;
  return segments;
}

async function prepareSessionWorkSave(runCommand, context, options = {}) {
  const {
    checkpoint = {},
    commandOptions = {},
    derivedArtifactPaths = [],
    message = "",
    operationId,
    project = {},
    refreshDerivedArtifacts
  } = options;
  const checkpointTree = normalizeText(checkpoint.checkpointTree);
  const [canonical, sessionHead] = await Promise.all([
    readCanonical(runCommand, context, operationId, { commandOptions, project }),
    gitOutput(runCommand, context, ["rev-parse", "--verify", "HEAD^{commit}"], {
      commandOptions,
      project
    })
  ]);
  const canonicalCommit = canonical.commit;
  if (await savedHistoryRewritten(runCommand, context, canonicalCommit, sessionHead, { commandOptions, project })) {
    throw saveError(
      "Canonical history no longer descends from this session's saved base.",
      "vibe64_session_save_history_diverged"
    );
  }
  const canonicalInSession = await commitIsAncestor(
    runCommand,
    context,
    canonicalCommit,
    sessionHead,
    { commandOptions, project }
  );
  if (canonicalCommit !== context.baseCommit && !canonicalInSession) {
    throw newerSavedRefusal(
      await readNewerSaved(runCommand, context, sessionHead, canonicalCommit, { commandOptions, project }),
      { canonicalCommit, reconciledCommit: context.baseCommit },
      { messageCode: "vibe64_session_save_branch_changed" }
    );
  }
  const comparison = await sessionWorkComparison(runCommand, context, {
    baseCommit: context.baseCommit,
    canonicalCommit,
    sessionHead,
    worktreeTree: checkpointTree
  }, { commandOptions, project });
  const derivedPathSet = new Set(normalizedDerivedArtifactPaths(derivedArtifactPaths));
  const changedPaths = comparison.changedPaths.filter((filePath) => !derivedPathSet.has(filePath));
  if (!changedPaths.length) {
    throw saveError(
      "This session has no work to save.",
      "vibe64_session_save_no_changes"
    );
  }
  const sourceTree = await treeWithDerivedArtifactsFromCommit(runCommand, context, {
    commandOptions,
    derivedArtifactPaths,
    project,
    sourceCommit: canonicalCommit,
    tree: checkpointTree
  });
  const { derivedArtifactsKept, tree: mergedTree } = await regenerateDerivedArtifactTree(runCommand, context, {
    baseCommit: canonicalCommit,
    commandOptions,
    derivedArtifactPaths,
    project,
    refreshDerivedArtifacts,
    tree: sourceTree
  });
  const savedCommits = [];
  for (const segment of await saveSegments(runCommand, context, {
    canonicalCommit,
    checkpointTree,
    commandOptions,
    derivedArtifactPaths,
    mergedTree,
    message,
    project,
    sessionHead
  })) {
    savedCommits.push(await createSaveCommit(runCommand, context, {
      commandOptions,
      mergedTree: segment.tree,
      message: segment.message,
      parentCommit: savedCommits.at(-1) || canonicalCommit,
      project
    }));
  }
  const saveCommit = savedCommits.at(-1);
  const preparedRef = await rememberPreparedSaveCommit(
    runCommand,
    context,
    operationId,
    saveCommit,
    { commandOptions, project }
  );
  // The commit carries the identity the command env resolved; say so when it
  // was the stand-in, so the person can give Git their own name.
  const authorEmail = await gitOutput(runCommand, context, ["show", "-s", "--format=%ae", saveCommit], {
    commandOptions,
    project
  });
  return {
    canonicalCommit,
    changeBaseCommit: comparison.changeBaseCommit,
    changedPaths,
    ...(derivedArtifactsKept ? { derivedArtifactsKept } : {}),
    mergedTree,
    preparedRef,
    saveCommit,
    savedCommits,
    standInIdentity: isFallbackGitIdentityEmail(authorEmail)
  };
}

async function publishPreparedSessionWorkSave(runCommand, context, options = {}) {
  const {
    commandOptions = {},
    onPublicationAttempt,
    prepared = {},
    project = {}
  } = options;
  return publishSaveCommit(
    runCommand,
    context,
    {
      canonicalCommit: normalizeText(prepared.canonicalCommit),
      saveCommit: normalizeText(prepared.saveCommit)
    },
    { commandOptions, onPublicationAttempt, project }
  );
}

function completedSessionWorkSave(context, checkpoint, prepared, verifiedCommit, finalized) {
  return {
    baseCommit: context.baseCommit,
    cacheMaintenance: finalized.cacheMaintenance,
    canonicalCommit: prepared.canonicalCommit,
    changeBaseCommit: prepared.changeBaseCommit,
    changedPaths: prepared.changedPaths,
    checkpointCommit: checkpoint.checkpointCommit,
    ...(prepared.derivedArtifactsKept ? { derivedArtifactsKept: prepared.derivedArtifactsKept } : {}),
    checkpointTree: checkpoint.checkpointTree,
    mergedTree: prepared.mergedTree,
    mode: context.mode,
    ok: true,
    operationId: checkpoint.operationId,
    preparedRef: prepared.preparedRef,
    saveCommit: prepared.saveCommit,
    savedCommits: prepared.savedCommits,
    sessionHead: checkpoint.sessionHead,
    standInIdentity: prepared.standInIdentity === true,
    status: finalized.status,
    verifiedCommit,
    ...finalized
  };
}

function deferredCacheMaintenance(context, verifiedCommit) {
  if (context.mode !== PROJECT_REPOSITORY_MODE_GITHUB) {
    return {
      attempted: false,
      kind: "none",
      retryable: false,
      status: "not_applicable"
    };
  }
  return {
    attempted: false,
    branch: context.branch,
    kind: "github_mirror",
    retryable: false,
    status: "deferred",
    verifiedCommit
  };
}

function failedCacheMaintenance(context, verifiedCommit, error) {
  return retryableMirrorMaintenance(
    context,
    verifiedCommit,
    normalizeText(error?.code) || "vibe64_session_save_github_mirror_refresh_failed",
    "refresh_interrupted",
    false
  );
}

async function refreshSessionWorkSaveCacheDirect({
  commandOptions = {},
  operationId = "",
  project = {},
  runCommand = runVibe64Command,
  session = {},
  verifiedCommit = ""
} = {}) {
  const context = repositoryContext(session, project);
  runCommand = scopedSessionWorkCommand(runCommand, context, project, {
    label: "Maintaining saved repository cache",
    operationId
  });
  return refreshVerifiedGithubMirror(
    runCommand,
    context,
    normalizeText(verifiedCommit),
    { commandOptions, project }
  );
}

async function deletePreparedSaveRef(runCommand, context, operationId, options = {}) {
  if (normalizeText(operationId)) {
    await deleteOperationRef(
      runCommand,
      context,
      preparedSaveRef(context, operationId),
      options
    );
  }
}

/**
 * Called once the caller has durably recorded a completed or recovered Save.
 * Its prepared ref is then no longer recovery evidence. Left behind, it would
 * pin its commit.
 */
async function retireSessionWorkSave({
  commandOptions = {},
  operationId = "",
  project = {},
  runCommand = runVibe64Command,
  session = {}
} = {}) {
  const context = repositoryContext(session, project);
  runCommand = scopedSessionWorkCommand(runCommand, context, project, {
    label: "Retiring a recorded Save",
    operationId: normalizeText(operationId) || crypto.randomUUID()
  });
  await deletePreparedSaveRef(runCommand, context, operationId, { commandOptions, project });
}

async function saveSessionWorkDirect({
  checkpoint: suppliedCheckpoint = null,
  commandOptions = {},
  deferCacheMaintenance = false,
  derivedArtifactPaths = [],
  message = "",
  operationId = crypto.randomUUID(),
  project = {},
  refreshDerivedArtifacts,
  runCommand = runVibe64Command,
  runProjectSourceExclusive = async (operation) => operation(),
  onProgress = doNothing,
  session = {}
} = {}) {
  const context = repositoryContext(session, project);
  runCommand = scopedSessionWorkCommand(runCommand, context, project, {
    label: "Saving session work",
    operationId
  });
  await onProgress({
    kind: "lock",
    message: "Waiting for exclusive repository access.",
    stage: "repository-lock"
  });
  return runProjectSourceExclusive(async () => {
    await onProgress({
      baseCommit: context.baseCommit,
      branch: context.branch,
      kind: "checkpoint",
      message: "Capturing the complete session worktree.",
      mode: context.mode,
      operationId,
      stage: "checkpointing"
    });
    let checkpoint;
    if (suppliedCheckpoint) {
      await assertBranch(runCommand, context, { commandOptions, project });
      checkpoint = await assertSessionWorkSaveCheckpoint(runCommand, context, suppliedCheckpoint, {
        commandOptions,
        operationId,
        project
      });
    } else {
      checkpoint = await captureSessionWorkSaveCheckpoint(runCommand, context, {
        commandOptions,
        operationId,
        project
      });
    }
    await onProgress({
      checkpointCommit: checkpoint.checkpointCommit,
      checkpointTree: checkpoint.checkpointTree,
      kind: "checkpoint",
      message: "Session checkpoint captured.",
      sessionHead: checkpoint.sessionHead,
      stage: "checkpointed"
    });
    await onProgress({ kind: "canonical", message: "Reading the current canonical branch.", stage: "canonical-reading" });
    const prepared = await prepareSessionWorkSave(runCommand, context, {
      checkpoint,
      commandOptions,
      derivedArtifactPaths,
      message,
      operationId,
      project,
      refreshDerivedArtifacts
    });
    let publicationAttempted = false;
    let verifiedCommit;
    try {
      await onProgress({
        expectedCanonicalCommit: prepared.canonicalCommit,
        kind: "canonical",
        message: "Canonical branch read.",
        stage: "canonical-read"
      });
      await onProgress({
        expectedCanonicalCommit: prepared.canonicalCommit,
        kind: "publish",
        mergedTree: prepared.mergedTree,
        message: "Save commit prepared.",
        proposedCommit: prepared.saveCommit,
        stage: "prepared"
      });
      await onProgress({ kind: "publish", message: "Pushing the Save commit.", stage: "publishing" });
      verifiedCommit = await publishPreparedSessionWorkSave(runCommand, context, {
        commandOptions,
        onPublicationAttempt() {
          publicationAttempted = true;
        },
        prepared,
        project
      });
    } catch (error) {
      if (!publicationAttempted) {
        // No publication command ran. Retire only this prepared proposal;
        // a later recovery must not read it as a possible publication. The
        // source checkpoint remains.
        await git(runCommand, context, ["update-ref", "-d", prepared.preparedRef, prepared.saveCommit], {
          commandOptions,
          project
        });
      }
      throw error;
    }
    await onProgress({
      kind: "publish",
      message: "Canonical Save commit verified.",
      stage: "published",
      verifiedCommit
    });
    await onProgress({ kind: "reconcile", message: "Reconciling the session onto the saved commit.", stage: "reconciling" });
    const reconciliation = await reconcileSession(runCommand, context, {
      checkpointTree: checkpoint.checkpointTree,
      commandOptions,
      project,
      saveCommit: prepared.saveCommit,
      sessionHead: checkpoint.sessionHead
    });
    const cacheMaintenance = deferCacheMaintenance
      ? deferredCacheMaintenance(context, verifiedCommit)
      : await refreshSessionWorkSaveCacheDirect({
        commandOptions,
        operationId,
        project,
        runCommand,
        session,
        verifiedCommit
      });
    if (cacheMaintenance.retryable === true) {
      await onProgress({
        cacheMaintenance,
        kind: "cache-warning",
        message: cacheMaintenance.message,
        stage: "cache-maintenance-warning"
      });
    }
    // A deferred Save is finished by its caller: the prepared ref stays as
    // recovery evidence until the caller has recorded this result, and then
    // retireSessionWorkSave removes it.
    if (!deferCacheMaintenance) {
      await deletePreparedSaveRef(runCommand, context, operationId, {
        commandOptions,
        project
      });
    }
    return completedSessionWorkSave(
      context,
      checkpoint,
      prepared,
      verifiedCommit,
      { cacheMaintenance, ...reconciliation }
    );
  }, {
    operation: `save-session:${context.sessionId}`
  });
}

async function prepareSessionWorkSaveMessage({
  commandOptions = {},
  derivedArtifactPaths = [],
  limit = 40,
  operationId = crypto.randomUUID(),
  project = {},
  runCommand = runVibe64Command,
  session = {}
} = {}) {
  const context = repositoryContext(session, project);
  return runSessionWorkOperation({
    commandOptions,
    context,
    input: { derivedArtifactPaths, limit },
    label: "Capturing work for Save",
    operation: "save-message",
    operationId,
    project,
    runCommand
  });
}

/**
 * `captureSessionWorkSaveCheckpointDirect` in the session work child, as Save runs its Git work.
 */
async function captureSessionWorkSaveCheckpointTree({
  commandOptions = {},
  operationId = crypto.randomUUID(),
  project = {},
  runCommand = runVibe64Command,
  session = {}
} = {}) {
  const checkpoint = await runSessionWorkOperation({
    commandOptions,
    context: repositoryContext(session, project),
    label: "Capturing work for Save",
    operation: "save-checkpoint",
    operationId,
    project,
    runCommand
  });
  return checkpoint.checkpointTree;
}

async function saveSessionWork({
  checkpoint = {},
  commandOptions = {},
  derivedArtifactPaths = [],
  message = "",
  onCacheMaintenance = doNothing,
  operationId = crypto.randomUUID(),
  project = {},
  runCommand = runVibe64Command,
  runProjectSourceExclusive = async (operation) => operation(),
  onProgress = doNothing,
  session = {}
} = {}) {
  const context = repositoryContext(session, project);
  const saved = await runProjectSourceExclusive(async () => {
    await onProgress({
      checkpointCommit: normalizeText(checkpoint.checkpointCommit),
      checkpointTree: normalizeText(checkpoint.checkpointTree),
      kind: "publish",
      message: "Sending your changes.",
      operationId,
      sessionHead: normalizeText(checkpoint.sessionHead),
      stage: "publishing"
    });
    return runSessionWorkOperation({
      commandOptions,
      context,
      input: {
        checkpoint,
        derivedArtifactPaths,
        message
      },
      label: "Saving session work",
      operation: "save",
      operationId,
      project,
      runCommand
    });
  }, {
    operation: `save-session:${context.sessionId}`
  });
  if (saved.derivedArtifactsKept) await onProgress(derivedArtifactsKeptProgress(saved.derivedArtifactsKept, "Save"));
  if (context.mode === PROJECT_REPOSITORY_MODE_GITHUB) {
    queueMicrotask(() => {
      void runSessionWorkOperation({
        commandOptions,
        context,
        input: {
          operationId,
          verifiedCommit: saved.verifiedCommit
        },
        label: "Maintaining saved repository cache",
        operation: "save-maintenance",
        operationId,
        project,
        runCommand
      }).then(onCacheMaintenance).catch((error) => (
        onCacheMaintenance(failedCacheMaintenance(context, saved.verifiedCommit, error))
      // The failure already went to onCacheMaintenance, which logs it; this stops a throwing reporter
      // from becoming an unhandled rejection.
      )).catch(() => {});
    });
  }
  return saved;
}

export {
  captureSessionWorkSaveCheckpointDirect,
  captureSessionWorkSaveCheckpointTree,
  inspectSessionChangeDiff,
  inspectSessionChangeDiffDirect,
  inspectSessionChanges,
  inspectSessionChangesDirect,
  inspectSessionWork,
  inspectSessionWorkDirect,
  prepareSessionPullRequestBranch,
  prepareSessionWorkSaveMessage,
  prepareSessionWorkSaveMessageDirect,
  recoverSessionWorkSave,
  refreshSessionWorkSaveCacheDirect,
  retireSessionWorkSave,
  saveSessionWork,
  saveSessionWorkDirect
};
