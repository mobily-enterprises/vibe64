import { rename, rm } from "node:fs/promises";
import path from "node:path";

import { pathExists, vibe64Error } from "@local/vibe64-core/server/core";
import { logOperationalEvent } from "@local/vibe64-core/server/logging";
import { sessionConnectedCopies } from "@local/vibe64-core/server/projectRepository";
import { sessionSourcePath } from "@local/vibe64-core/server/sessionSourcePath";

import { assertRenewalId as assertSessionRenewalId } from "./sessionRenewalIds.js";
import {
  inspectWorktreeDirty,
  isExactGitWorktree,
  metadataValue,
  readWorktreeGitFact,
  RECOVERY_BRANCH_BUNDLE_ARTIFACT,
  recoveryWorktreePath,
  removeEmptySessionSourceFolder,
  removeSessionOwnedWorktreeDirectory,
  renewalSourceDeletionPath,
  renewalSourceStagePath,
  requireWorktreeGitFact,
  sameResolvedPath,
  sessionOwnsWorktreePath,
  writeMetadataValues
} from "./sessionWorktreeGit.js";
import {
  recoveryDetailsFromSession,
  saveConnectedCopiesRecovery,
  saveSessionSourceRecovery,
  validateRecoveryBundle
} from "./sessionSourceRecovery.js";
import { recordSessionTempLeftover, removeSessionThrowawayFiles } from "./sessionTempFolder.js";
import { toText } from "@jskit-ai/kernel/shared/support/normalize";
import { removeTree } from "@local/vibe64-execution/server/removeTree";

/** @typedef {import("./types.js").Vibe64SessionStore} Vibe64SessionStore */

/**
 * The folder of a session's connected copies, beside its source.
 * @param {string} sourcePath
 */
function connectedCopiesRoot(sourcePath = "") {
  return sourcePath ? path.join(path.dirname(path.resolve(sourcePath)), "connected") : "";
}

/**
 * Where renewal stages the connected copies with the source, until the successor exists.
 * @param {object} session
 * @param {string} renewalId
 */
function connectedCopiesStagePath(session, renewalId) {
  return `${connectedCopiesRoot(sessionSourcePath(session))}.renewal-${assertSessionRenewalId(renewalId)}`;
}

/**
 * Renewal needs every connected copy saved, like the source: the successor copies them again from
 * their mains. Their recovery, and their checkpoints in Project Backups, are kept first.
 * @param {{ session: object, store: Vibe64SessionStore }} request
 */
async function prepareRenewalConnectedCopies({ session, store }) {
  for (const copy of sessionConnectedCopies(session)) {
    if (await pathExists(copy.path) && await inspectWorktreeDirty(copy.path)) {
      throw vibe64Error(
        `Renewal requires a clean, saved session source. Connected repository ${copy.name} has unsaved work.`,
        "vibe64_session_renewal_source_dirty"
      );
    }
  }
  return saveConnectedCopiesRecovery({ session, store });
}

/**
 * Renewal's proof, as it stages the connected copies and again before it removes them, that each copy still found
 * below `root` is the clean one, at the commit, that its saved recovery holds: work written since would be deleted
 * with no recovery.
 * @param {object} session
 * @param {string} root the copies' folder, active or staged
 */
async function assertConnectedCopiesMatchRecovery(session, root) {
  if (!await pathExists(root)) return;
  let recovered = {};
  try {
    recovered = JSON.parse(metadataValue(session, "connected_copies_recovery") || "{}");
  } catch { /* No readable recovery holds any copy: each found below is refused. */ }
  for (const copy of sessionConnectedCopies(session)) {
    const copyPath = path.join(root, copy.name);
    if (!await pathExists(copyPath)) continue;
    if (await inspectWorktreeDirty(copyPath)) {
      throw vibe64Error(
        `Renewal requires the exact clean connected repositories used for its recovery proof. Connected repository ${copy.name} has unsaved work.`,
        "vibe64_session_renewal_source_proof_dirty"
      );
    }
    const head = await requireWorktreeGitFact(copyPath, ["rev-parse", "--verify", "HEAD"], "commit");
    if (!head || head !== toText(recovered[copy.name]?.head)) {
      throw vibe64Error(
        `Renewal requires the connected repositories its recovery holds. Connected repository ${copy.name} changed since its recovery was saved.`,
        "vibe64_session_renewal_recovery_commit_mismatch"
      );
    }
  }
}

/**
 * Each repository whose turn checkpoints could not go to Project Backups, and why: the source as
 * "source", a connected copy by its name.
 * @param {{ checkpointBackupError?: string }} source
 * @param {Record<string, { checkpointBackupError?: string }>} connected
 */
function checkpointBackupFailures(source = {}, connected = {}) {
  return [["source", source], ...Object.entries(connected)]
    .filter(([, details]) => toText(details?.checkpointBackupError))
    .map(([repository, details]) => ({ repository, error: toText(details.checkpointBackupError) }));
}

/**
 * A turn checkpoint backup that failed never fails archive or renewal; each is logged here and
 * recorded in the session's recovery.
 * @param {import("@jskit-ai/kernel/server/types").RuntimeLogger | null} logger
 * @param {string} sessionId
 * @param {Array<{ repository: string, error: string }>} [failures]
 */
function logCheckpointBackupFailures(logger, sessionId, failures = []) {
  if (!logger) return;
  for (const { repository, error } of failures) {
    logOperationalEvent(logger, "warn", {
      component: "vibe64.session_archive",
      error,
      event: "vibe64.session_archive.checkpoint_backup_failed",
      repository,
      sessionId
    }, "The session's turn checkpoints were not backed up; it went on without them.");
  }
}

/**
 * Throwaway files archive or renewal left (removeSessionThrowawayFiles) are logged, for the host's
 * temporary-folder cleanup that removes them and whoever looks into it.
 * @param {import("@jskit-ai/kernel/server/types").RuntimeLogger | null} logger
 * @param {string} sessionId
 * @param {{ path: string, error: string, code: string } | null} leftover
 */
function logSessionTempLeftover(logger, sessionId, leftover) {
  if (!logger || !leftover) return;
  logOperationalEvent(logger, "warn", {
    component: "vibe64.session_archive",
    error: leftover.error,
    event: "vibe64.session_archive.temporary_files_left",
    path: leftover.path,
    sessionId
  }, "The session's temporary files could not all be removed; it went on, and the host's temporary-folder cleanup removes them.");
}

/**
 * Moves the connected copies folder, when it exists, from one place to another that must not exist.
 */
async function moveConnectedCopies(from, to) {
  if (!from || !await pathExists(from)) return false;
  if (await pathExists(to)) {
    throw vibe64Error(
      `Connected repositories exist in both active and staged locations: ${to}`,
      "vibe64_session_renewal_connected_stage_conflict"
    );
  }
  await rename(from, to);
  return true;
}

/**
 * Renewal's proof that the staged source is the saved one its recovery describes. The turn
 * checkpoints are not part of it: the successor starts from main without them, and their Project
 * Backups file, or the reason there is none, is recorded beside this recovery.
 */
async function validateCleanRenewalRecovery({
  details = {},
  session = {},
  sourcePath = "",
  worktreePath = ""
} = {}) {
  if (
    details.recoverySaved !== true ||
    !sameResolvedPath(details.recoverySourcePath, sourcePath) ||
    details.dirty === true ||
    details.patchArtifact ||
    details.untrackedArtifact ||
    Number(details.untrackedCount || 0) !== 0
  ) {
    throw vibe64Error(
      "A renewal source stage requires complete clean-worktree recovery evidence.",
      "vibe64_session_renewal_recovery_evidence_incomplete"
    );
  }
  const head = await requireWorktreeGitFact(worktreePath, ["rev-parse", "--verify", "HEAD"], "commit");
  if (!details.head || head !== details.head) {
    throw vibe64Error(
      "The renewal recovery commit does not match the staged worktree.",
      "vibe64_session_renewal_recovery_commit_mismatch"
    );
  }
  const branch = await requireWorktreeGitFact(worktreePath, ["branch", "--show-current"], "branch");
  if (details.branch && branch !== details.branch) {
    throw vibe64Error(
      "The renewal recovery branch does not match the staged worktree.",
      "vibe64_session_renewal_recovery_branch_mismatch"
    );
  }
  await validateRecoveryBundle({
    artifact: details.branchBundleArtifact,
    expectedArtifact: RECOVERY_BRANCH_BUNDLE_ARTIFACT,
    session,
    worktreePath
  });
}

async function prepareRenewalSessionSource({
  renewalId = "",
  session = {},
  store
} = {}) {
  const sourcePath = sessionSourcePath(session);
  const stagePath = renewalSourceStagePath(session, renewalId);
  const [sourceExists, stageExists] = await Promise.all([
    pathExists(sourcePath),
    pathExists(stagePath)
  ]);
  if (sourceExists && stageExists) {
    throw vibe64Error(
      `Renewal source exists in both active and staged locations: ${toText(session.sessionId)}`,
      "vibe64_session_renewal_source_stage_conflict",
      { params: { sessionId: toText(session.sessionId) } }
    );
  }
  if (!sourceExists) {
    throw vibe64Error(
      stageExists
        ? `Renewal source was staged before its durable commit: ${toText(session.sessionId)}`
        : `Renewal source is missing from its active location: ${toText(session.sessionId)}`,
      stageExists
        ? "vibe64_session_renewal_source_prematurely_staged"
        : "vibe64_session_renewal_source_missing"
    );
  }
  if (!sessionOwnsWorktreePath(session, sourcePath) || !await isExactGitWorktree(sourcePath)) {
    throw vibe64Error(
      `Renewal requires the exact session-owned Git worktree: ${sourcePath}`,
      "vibe64_session_renewal_source_not_worktree"
    );
  }
  if (await inspectWorktreeDirty(sourcePath)) {
    throw vibe64Error(
      "Renewal requires a clean, saved session source.",
      "vibe64_session_renewal_source_dirty"
    );
  }
  const existingDetails = recoveryDetailsFromSession(session);
  const [currentHead, currentBranch] = await Promise.all([
    readWorktreeGitFact(sourcePath, ["rev-parse", "--verify", "HEAD"]),
    readWorktreeGitFact(sourcePath, ["branch", "--show-current"])
  ]);
  const connected = await prepareRenewalConnectedCopies({ session, store });
  if (
    existingDetails.recoverySaved === true &&
    sameResolvedPath(existingDetails.recoverySourcePath, sourcePath) &&
    existingDetails.head === currentHead &&
    (!existingDetails.branch || existingDetails.branch === currentBranch)
  ) {
    await validateCleanRenewalRecovery({
      details: existingDetails,
      session,
      sourcePath,
      worktreePath: sourcePath
    });
    return {
      changed: false,
      // The source's backup ran, and was logged, when its recovery was saved; the copies' ran again just now.
      checkpointBackupFailures: checkpointBackupFailures({}, connected),
      prepared: true,
      renewalId: assertSessionRenewalId(renewalId),
      sessionId: toText(session.sessionId),
      sourcePath,
      stagePath,
      staged: false
    };
  }
  await rm(path.join(session.artifactsRoot, RECOVERY_BRANCH_BUNDLE_ARTIFACT), {
    force: true
  });
  const details = await saveSessionSourceRecovery({
    session,
    store,
    worktreeIsGitWorktree: true,
    worktreePath: sourcePath
  });
  await validateCleanRenewalRecovery({
    details,
    session,
    sourcePath,
    worktreePath: sourcePath
  });
  if (await inspectWorktreeDirty(sourcePath)) {
    throw vibe64Error(
      "Renewal source changed while its recovery evidence was being prepared.",
      "vibe64_session_renewal_source_changed_during_evidence"
    );
  }
  return {
    changed: true,
    checkpointBackupFailures: checkpointBackupFailures(details, connected),
    prepared: true,
    renewalId: assertSessionRenewalId(renewalId),
    sessionId: toText(session.sessionId),
    sourcePath,
    stagePath,
    staged: false
  };
}

async function stagePreparedRenewalSessionSource({
  renewalId = "",
  session = {}
} = {}) {
  const sourcePath = sessionSourcePath(session);
  const stagePath = renewalSourceStagePath(session, renewalId);
  const [sourceExists, stageExists] = await Promise.all([
    pathExists(sourcePath),
    pathExists(stagePath)
  ]);
  if (sourceExists && stageExists) {
    throw vibe64Error(
      `Renewal source exists in both active and staged locations: ${toText(session.sessionId)}`,
      "vibe64_session_renewal_source_stage_conflict",
      { params: { sessionId: toText(session.sessionId) } }
    );
  }
  if (!sourceExists && !stageExists) {
    throw vibe64Error(
      `Renewal source is missing from both active and staged locations: ${toText(session.sessionId)}`,
      "vibe64_session_renewal_source_missing"
    );
  }
  const currentPath = sourceExists ? sourcePath : stagePath;
  if (!sessionOwnsWorktreePath(session, sourcePath) || !await isExactGitWorktree(currentPath)) {
    throw vibe64Error(
      `Renewal requires the exact session-owned Git worktree: ${currentPath}`,
      "vibe64_session_renewal_source_not_worktree"
    );
  }
  if (await inspectWorktreeDirty(currentPath)) {
    throw vibe64Error(
      "Renewal requires the exact clean source used for its recovery proof.",
      "vibe64_session_renewal_source_proof_dirty"
    );
  }
  await validateCleanRenewalRecovery({
    details: recoveryDetailsFromSession(session),
    session,
    sourcePath,
    worktreePath: currentPath
  });
  await assertConnectedCopiesMatchRecovery(session, connectedCopiesRoot(sourcePath));
  if (sourceExists) {
    if (await inspectWorktreeDirty(sourcePath)) {
      throw vibe64Error(
        "Renewal source changed before its committed stage transition.",
        "vibe64_session_renewal_source_changed_before_stage"
      );
    }
    await rename(sourcePath, stagePath);
  }
  await moveConnectedCopies(connectedCopiesRoot(sourcePath), connectedCopiesStagePath(session, renewalId));
  return {
    changed: sourceExists,
    renewalId: assertSessionRenewalId(renewalId),
    sessionId: toText(session.sessionId),
    sourcePath,
    stagePath,
    staged: true
  };
}

async function restoreRenewalSessionSourceStage({
  renewalId = "",
  session = {}
} = {}) {
  const sourcePath = sessionSourcePath(session);
  const stagePath = renewalSourceStagePath(session, renewalId);
  const [sourceExists, stageExists] = await Promise.all([
    pathExists(sourcePath),
    pathExists(stagePath)
  ]);
  if (sourceExists && stageExists) {
    throw vibe64Error(
      `Renewal source exists in both active and staged locations: ${toText(session.sessionId)}`,
      "vibe64_session_renewal_source_stage_conflict",
      { params: { sessionId: toText(session.sessionId) } }
    );
  }
  if (!sourceExists && !stageExists) {
    throw vibe64Error(
      `Renewal source is missing from both active and staged locations: ${toText(session.sessionId)}`,
      "vibe64_session_renewal_source_missing"
    );
  }
  const currentPath = stageExists ? stagePath : sourcePath;
  if (!await isExactGitWorktree(currentPath) || await inspectWorktreeDirty(currentPath)) {
    throw vibe64Error(
      `Renewal source stage is no longer the exact clean session Git worktree: ${currentPath}`,
      "vibe64_session_renewal_stage_not_clean_worktree"
    );
  }
  await validateCleanRenewalRecovery({
    details: recoveryDetailsFromSession(session),
    session,
    sourcePath,
    worktreePath: currentPath
  });
  if (stageExists) {
    await rename(stagePath, sourcePath);
  }
  await moveConnectedCopies(connectedCopiesStagePath(session, renewalId), connectedCopiesRoot(sourcePath));
  if (!await isExactGitWorktree(sourcePath)) {
    throw vibe64Error(
      `Restored renewal source is not the exact session Git worktree: ${sourcePath}`,
      "vibe64_session_renewal_restored_source_invalid"
    );
  }
  return {
    changed: stageExists,
    renewalId: assertSessionRenewalId(renewalId),
    restored: true,
    sessionId: toText(session.sessionId),
    sourcePath,
    stagePath
  };
}

async function commitRenewalSessionSourceStage({
  renewalId = "",
  session = {}
} = {}) {
  if (
    session.archived !== true ||
    toText(session.archiveStatus || session.status) !== "archived" ||
    !toText(session.archivePath) ||
    !toText(session.artifactsRoot)
  ) {
    throw vibe64Error(
      `Renewal source removal requires the published predecessor archive: ${toText(session.sessionId)}`,
      "vibe64_session_renewal_source_archive_unpublished",
      { params: { sessionId: toText(session.sessionId) } }
    );
  }
  const sourcePath = sessionSourcePath(session);
  const stagePath = renewalSourceStagePath(session, renewalId);
  const deletionPath = renewalSourceDeletionPath(session, renewalId);
  if (await pathExists(sourcePath)) {
    throw vibe64Error(
      `Refusing to remove a renewal stage while the active source still exists: ${sourcePath}`,
      "vibe64_session_renewal_source_not_staged"
    );
  }
  const [stageExists, deletionExists] = await Promise.all([
    pathExists(stagePath),
    pathExists(deletionPath)
  ]);
  if (stageExists && deletionExists) {
    throw vibe64Error(
      `Renewal source exists in both staged and deleting locations: ${toText(session.sessionId)}`,
      "vibe64_session_renewal_source_deletion_conflict",
      { params: { sessionId: toText(session.sessionId) } }
    );
  }
  if (stageExists) {
    if (!await isExactGitWorktree(stagePath) || await inspectWorktreeDirty(stagePath)) {
      throw vibe64Error(
        `Refusing to remove an invalid renewal source stage: ${stagePath}`,
        "vibe64_session_renewal_stage_invalid"
      );
    }
    await validateCleanRenewalRecovery({
      details: recoveryDetailsFromSession(session),
      session,
      sourcePath,
      worktreePath: stagePath
    });
    // Proven with the source, before anything goes: a retry after this point may find the copies half removed.
    await assertConnectedCopiesMatchRecovery(session, connectedCopiesStagePath(session, renewalId));
    await rename(stagePath, deletionPath);
  }
  if (stageExists || deletionExists) {
    await removeTree(deletionPath, { maxRetries: 20, retryDelay: 100 });
  }
  // The copies' recovery evidence, proven above, is in the published archive; the successor copies them again.
  await removeTree(connectedCopiesStagePath(session, renewalId), { maxRetries: 20, retryDelay: 100 });
  // The predecessor's throwaway files end with it; the successor has its own. What is left there never stops renewal.
  const temporaryLeftover = await removeSessionThrowawayFiles(sourcePath);
  await removeEmptySessionSourceFolder(sourcePath);
  return {
    changed: stageExists || deletionExists,
    deletionPath,
    removed: true,
    renewalId: assertSessionRenewalId(renewalId),
    sessionId: toText(session.sessionId),
    sourcePath,
    stagePath,
    temporaryLeftover
  };
}

async function archiveSessionSource({
  reason = "archive",
  session = {},
  store
} = {}) {
  const worktreePath = recoveryWorktreePath(session);
  if (!worktreePath) {
    return {
      ok: true,
      removed: false,
      recoverable: false,
      reason: "worktree_missing"
    };
  }

  const recoveryKind = metadataValue(session, "source_kind") ||
    metadataValue(session, "source_recovery_kind");
  if (recoveryKind !== "session_clone") {
    return {
      ok: true,
      removed: false,
      recoverable: false,
      reason: "not_session_clone"
    };
  }
  const worktreeExists = await pathExists(worktreePath);
  const worktreeIsGitWorktree = worktreeExists
    ? await isExactGitWorktree(worktreePath)
    : false;
  if (worktreeExists && !worktreeIsGitWorktree && !sessionOwnsWorktreePath(session, worktreePath)) {
    throw vibe64Error(
      `Cannot archive session worktree because the path exists but is not the session-owned Git worktree: ${worktreePath}`,
      "vibe64_worktree_archive_path_not_session_owned"
    );
  }
  const sessionId = toText(session.sessionId);
  const recovery = await saveSessionSourceRecovery({
    session,
    store,
    worktreeIsGitWorktree,
    worktreePath
  });
  const connected = await saveConnectedCopiesRecovery({ session, store });

  const ownsWorktree = sessionOwnsWorktreePath(session, worktreePath);
  // Throwaway files are not work: the recovery archive leaves them out. They go first and never stop the archive:
  // what this account cannot remove there is recorded and left to the host's temporary-folder cleanup
  // (removeSessionThrowawayFiles).
  const temporaryLeftover = ownsWorktree ? await removeSessionThrowawayFiles(worktreePath) : null;
  await recordSessionTempLeftover(store, sessionId, temporaryLeftover);
  // Everything else that can fail runs while the source is still there: the connected copies, whose recovery is
  // saved, go before it. A failure up to here leaves the source as it was, and Retry archive goes on from it.
  if (ownsWorktree) await removeTree(connectedCopiesRoot(worktreePath), { maxRetries: 20, retryDelay: 100 });
  const removal = await removeSessionOwnedWorktreeDirectory({
    session,
    worktreePath
  });
  // After the source only bookkeeping is left, which Retry archive finishes without it.
  if (ownsWorktree) await removeEmptySessionSourceFolder(worktreePath).catch(() => false);
  await writeMetadataValues(store, sessionId, {
    source_removed: "yes",
    source_removed_at: new Date().toISOString(),
    source_removed_reason: reason
  });
  return {
    ...removal,
    checkpointBackupFailures: checkpointBackupFailures(recovery, connected),
    dirty: recovery.dirty || Object.values(connected).some(copy => copy.dirty),
    temporaryLeftover,
    worktreePath
  };
}

export {
  archiveSessionSource,
  logCheckpointBackupFailures,
  logSessionTempLeftover,
  commitRenewalSessionSourceStage,
  prepareRenewalSessionSource,
  restoreRenewalSessionSourceStage,
  stagePreparedRenewalSessionSource
};
