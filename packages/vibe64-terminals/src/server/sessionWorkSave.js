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
import { keptSessionCommits, PASS_RECORD_PATHS, passRecordIds, passRecordParts } from "./sessionPassRecords.js";
import { normalizeText } from "@jskit-ai/kernel/shared/support/normalize";
import { doNothing } from "@local/vibe64-core/shared/doNothing";

// The most of the session's own commit messages Save's message keeps whole. Save's request to its child process
// carries it, and that request is held to 1 MiB (sessionWorkOperations.js), which about 1,500 long messages fill.
const OWN_MESSAGES_WHOLE_BYTES = 256 * 1024;

/**
 * The session's own commit messages as Save's commit message carries them, oldest first: whole while they fit
 * OWN_MESSAGES_WHOLE_BYTES, otherwise each commit's subject, as many as fit, then how many more commits there are.
 * @param {string[]} messages each commit's whole message, trimmed, oldest first
 */
function sessionOwnMessages(messages) {
  const whole = messages.join("\n\n");
  if (Buffer.byteLength(whole) <= OWN_MESSAGES_WHOLE_BYTES) return whole;
  const subjects = [];
  let bytes = 0;
  for (const message of messages) {
    const subject = message.split("\n", 1)[0];
    // Room is kept for the last line, which names the commits left out.
    if (bytes + Buffer.byteLength(subject) + 1 > OWN_MESSAGES_WHOLE_BYTES - 64) break;
    subjects.push(subject);
    bytes += Buffer.byteLength(subject) + 1;
  }
  const more = messages.length - subjects.length;
  return [...subjects, ...(more ? [`...and ${more} more commit${more === 1 ? "" : "s"}`] : [])].join("\n");
}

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
    derivedArtifactPaths = [],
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
  // Issue #322, 16 Dec 2026: the session's own work, as a recorded commit message is kept on: each path it changes
  // from its saved version (`base_commit`), with both sides' blobs and modes, Genesis's derived files aside, hashed.
  // The checkpoint tree was the key, and the Update Save runs first when behind changed it with other sessions' work,
  // so the message was dropped though the session's work was as recorded; Update moves the base with it, not this.
  const work = await gitOutput(runCommand, context, [
    "diff-tree", "-r", "-z", "--no-commit-id", context.baseCommit, checkpoint.tree, "--", ".",
    ...normalizedDerivedArtifactPaths(derivedArtifactPaths).map(filePath => `:(exclude,literal)${filePath}`)
  ], { commandOptions, project });
  return {
    baseCommit: context.baseCommit,
    branch: context.branch,
    checkpointCommit: checkpoint.commit,
    checkpointTree: checkpoint.tree,
    mode: context.mode,
    operationId,
    sessionHead,
    sessionWork: crypto.createHash("sha256").update(work).digest("hex")
  };
}

/**
 * The checkpoint Save would commit for the session's work as it is now, captured as Save captures it: a recorded
 * commit message keeps its `sessionWork`, so Save uses the message only for that work.
 */
async function captureSessionWorkSaveCheckpointDirect({
  commandOptions = {},
  derivedArtifactPaths = [],
  operationId = crypto.randomUUID(),
  project = {},
  runCommand = runVibe64Command,
  session = {}
} = {}) {
  const context = repositoryContext(session, project);
  return captureSessionWorkSaveCheckpoint(scopedSessionWorkCommand(runCommand, context, project, {
    label: "Capturing work for Save",
    operationId
  }), context, { commandOptions, derivedArtifactPaths, operationId, project });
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
    derivedArtifactPaths,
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
  // The messages of the session's own commits since its saved version, oldest first and whole up to a bound
  // (sessionOwnMessages): with no recorded message, Save's commit carries them (until 16 Dec 2026 it named the work
  // from its files and dropped them all).
  const log = await gitOutput(runCommand, context, [
    "log", "--reverse", "--no-merges", "--format=%B%x1e", `${checkpoint.baseCommit}..${checkpoint.sessionHead}`
  ], { commandOptions, project });
  const ownMessages = sessionOwnMessages(log.split("\x1e").map(message => message.trim()).filter(Boolean));
  return {
    changes,
    checkpoint,
    ownMessages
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

/**
 * Makes the commits Save puts on the saved branch, oldest first, and returns them. Save folds the session's work into
 * one commit, unless the session's own commits since the saved version include pass records (sessionPassRecords.js):
 * then the work before each record is a commit of its own, the pass's done tree, under what the record says the work
 * is or the session's own messages for it, and the record follows as a commit of its own under its own message, so
 * the pass's work, and only it, comes before the record. The record names, in its files and in its message's
 * "at <short id>", the saved commit that holds the done tree: that work commit, or, when no work came before the
 * record in this Save, the saved commit before it (passRecordIds). A merge commit the session holds that brings in a
 * branch the saved version lacks is kept the same way, with its other parents, so the saved branch's history has the
 * merge; a merge of the saved branch itself is ordinary work (keptSessionCommits). The work after
 * the last kept commit is the last commit, with this Save's message; a kept commit with no work after it takes the
 * regenerated tree itself. A record that does not descend from the saved version (one a merge brought in) ends
 * nothing: its tree would undo the saved version's work. When the saved version's own records name a commit it never
 * had, a commit correcting them comes first. Every tree is a tree the derived artifacts of the saved version hold.
 */
async function createSavedCommits(runCommand, context, {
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
  const savedCommits = [];
  const commit = async ({ extraParents = [], text, tree }) => {
    savedCommits.push(await createSaveCommit(runCommand, context, {
      commandOptions,
      extraParents,
      mergedTree: tree,
      message: text,
      parentCommit: savedCommits.at(-1) || canonicalCommit,
      project
    }));
    return savedCommits.at(-1);
  };
  const withSavedArtifacts = (tree) => treeWithDerivedArtifactsFromCommit(runCommand, context, {
    commandOptions,
    derivedArtifactPaths,
    project,
    sourceCommit: canonicalCommit,
    tree
  });
  const recordIds = passRecordIds(runCommand, context, { canonicalCommit, commandOptions, project });
  const correction = await recordIds.correction();
  if (correction) await commit({ text: correction.message, tree: correction.tree });
  const kept = [];
  for (const record of await keptSessionCommits(runCommand, context, canonicalCommit, sessionHead, options)) {
    if (await commitIsAncestor(runCommand, context, canonicalCommit, record.commit, options)) kept.push(record);
  }
  const derived = new Set(normalizedDerivedArtifactPaths(derivedArtifactPaths));
  const workAfter = !kept.length || (await changedPathsBetween(runCommand, context, kept.at(-1).tree, checkpointTree, options))
    .some((filePath) => !derived.has(filePath));
  let boundary = canonicalCommit;
  for (const [index, record] of kept.entries()) {
    const tree = !workAfter && index === kept.length - 1 ? mergedTree : await withSavedArtifacts(record.tree);
    if (!record.passRecord) {
      await commit({ extraParents: record.extraParents, text: record.message, tree: await recordIds.rewriteTree(tree) });
    } else {
      const previous = savedCommits.at(-1) || canonicalCommit;
      // The done tree: the record's own tree with the record files as they were before it.
      const doneTree = await recordIds.rewriteTree(await treeWithDerivedArtifactsFromCommit(runCommand, context, {
        commandOptions,
        derivedArtifactPaths: PASS_RECORD_PATHS,
        project,
        sourceCommit: record.parent,
        tree: await withSavedArtifacts(record.tree)
      }));
      const work = doneTree !== await commitTree(runCommand, context, previous, options);
      const { description, line } = passRecordParts(record.message);
      const workMessage = async () => description
        || await ownMessagesBetween(runCommand, context, boundary, record.parent, options) || message;
      const done = work ? await commit({ text: await workMessage(), tree: doneTree }) : previous;
      await recordIds.settle(record, { done, previous });
      await commit({
        text: await recordIds.rewriteMessage(work && description ? line : record.message, done),
        tree: await recordIds.rewriteTree(tree)
      });
    }
    recordIds.saved(record.commit, savedCommits.at(-1));
    boundary = record.commit;
  }
  if (workAfter) await commit({ text: message, tree: await recordIds.rewriteTree(mergedTree) });
  return savedCommits;
}

/** The session's own commit messages from `from` (left out) to `to`, merges aside, as Save's message carries them. */
async function ownMessagesBetween(runCommand, context, from, to, options) {
  if (from === to) return "";
  const log = await gitOutput(runCommand, context, ["log", "--reverse", "--no-merges", "--format=%B%x1e", `${from}..${to}`], options);
  return sessionOwnMessages(log.split("\x1e").map((text) => text.trim()).filter(Boolean));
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
  const savedCommits = await createSavedCommits(runCommand, context, {
    canonicalCommit,
    checkpointTree,
    commandOptions,
    derivedArtifactPaths,
    mergedTree,
    message,
    project,
    sessionHead
  });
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
 * `captureSessionWorkSaveCheckpointDirect` in the session work child, as Save runs its Git work: its `sessionWork`.
 */
async function captureSessionWorkSaveWork({
  commandOptions = {},
  derivedArtifactPaths = [],
  operationId = crypto.randomUUID(),
  project = {},
  runCommand = runVibe64Command,
  session = {}
} = {}) {
  const checkpoint = await runSessionWorkOperation({
    commandOptions,
    context: repositoryContext(session, project),
    input: { derivedArtifactPaths },
    label: "Capturing work for Save",
    operation: "save-checkpoint",
    operationId,
    project,
    runCommand
  });
  return checkpoint.sessionWork;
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
  captureSessionWorkSaveWork,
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
  saveSessionWorkDirect,
  sessionOwnMessages
};
