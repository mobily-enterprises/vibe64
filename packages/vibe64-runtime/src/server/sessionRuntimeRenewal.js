import path from "node:path";

import { pathExists, vibe64Error } from "@local/vibe64-core/server/core";
import { logOperationalEvent } from "@local/vibe64-core/server/logging";
import {
  managedSessionSourcePath,
  sessionSourcePath
} from "@local/vibe64-core/server/sessionSourcePath";
import { toText } from "@jskit-ai/kernel/shared/support/normalize";

import { GENESIS_SESSION_KIND, assertSupportedSession } from "./sessionRuntimeChecks.js";
import { VIBE64_SESSION_STATUS } from "./sessionStore.js";
import {
  commitRenewalSessionSourceStage,
  logCheckpointBackupFailures,
  logSessionTempLeftover,
  prepareRenewalSessionSource,
  restoreRenewalSessionSourceStage,
  stagePreparedRenewalSessionSource
} from "./sessionWorktreeArchive.js";
import { removeTree } from "@local/vibe64-execution/server/removeTree";
import { removeSessionThrowawayFiles } from "./sessionTempFolder.js";

// The session runtime's renewal steps: creating or discarding the pending successor, and moving the predecessor's
// source through its renewal stages. Vibe64SessionRuntime exposes each as a method.

/** @typedef {import("./runtime.js").Vibe64SessionRuntime} Vibe64SessionRuntime */

/**
 * @typedef {object} RenewalSessionRequest
 * @property {string} [actorDisplayName]
 * @property {string} [actorId]
 * @property {string} [confirmedAt]
 * @property {object} [metadata]
 * @property {string} [renewalId]
 * @property {string} [renewedFrom]
 * @property {string} [sessionId]
 * @property {object} [sourceContext] what createSessionSource receives besides the session
 * @property {string} [startedAt]
 */

/**
 * Refuses a successor's creation or discard without the sessions' source root: its managed source would have no path,
 * and the folder removed with it would be the working directory.
 * @param {Vibe64SessionRuntime} runtime
 */
function assertRenewalSourceRoot(runtime) {
  if (!runtime.projectSessionSourceRoot) {
    throw vibe64Error(
      "Renewal session creation and discard require projectSessionSourceRoot.",
      "vibe64_session_renewal_source_root_required"
    );
  }
}

/**
 * A successor that never goes live ends here: its session folder and source, and its throwaway files and given values
 * (removeSessionThrowawayFiles), which what ran for it while it was pending (its source creation, setup or handover
 * turn) may have made. What is left of those never stops it, as with archive.
 * @param {Vibe64SessionRuntime} runtime
 * @param {string} sessionId
 * @param {string} sourcePath the successor's managed source
 */
async function removeSuccessorFiles(runtime, sessionId, sourcePath) {
  await removeTree(path.dirname(sourcePath));
  logSessionTempLeftover(runtime.logger, sessionId, await removeSessionThrowawayFiles(sourcePath));
}

/**
 * A pending successor session for a renewal, with its own private source clone. A failed clone removes both.
 * @param {Vibe64SessionRuntime} runtime
 * @param {RenewalSessionRequest} request
 */
async function createRenewalSession(runtime, {
  actorDisplayName = "",
  actorId = "",
  confirmedAt = "",
  metadata = {},
  renewalId = "",
  renewedFrom = "",
  sessionId = "",
  sourceContext = {},
  startedAt = ""
}) {
  assertRenewalSourceRoot(runtime);
  const predecessor = await runtime.store.readSessionForRenewal(renewedFrom);
  let session = await runtime.store.createRenewalPendingSession({
    actorDisplayName,
    actorId,
    confirmedAt,
    metadata: {
      ...metadata,
      // The successor is the same person's session as its predecessor (its trusted created_by), whose sessions alone
      // its units see (Terminals' sessionViewResolver.js).
      ...(predecessor.metadata?.created_by ? { created_by: predecessor.metadata.created_by } : {}),
      ...(predecessor.metadata?.repository_branch
        ? { repository_branch: predecessor.metadata.repository_branch } : {}),
      ...(predecessor.metadata?.github_pull_request
        ? { github_pull_request: predecessor.metadata.github_pull_request } : {})
    },
    renewalId,
    renewedFrom,
    runtimeKind: GENESIS_SESSION_KIND,
    sessionId,
    startedAt
  });
  const expectedSourcePath = managedSessionSourcePath(
    runtime.projectSessionSourceRoot,
    session.sessionId
  );
  const recordedSourcePath = toText(session.metadata?.source_path);
  if (recordedSourcePath && path.resolve(recordedSourcePath) !== expectedSourcePath) {
    throw vibe64Error(
      "Renewal session source does not match its managed source path.",
      "vibe64_session_renewal_source_path_mismatch"
    );
  }
  try {
    const sourceRoot = sessionSourcePath(session);
    if (sourceRoot && sourceRoot !== expectedSourcePath) {
      throw vibe64Error(
        "Renewal session source does not match its managed source path.",
        "vibe64_session_renewal_source_path_mismatch"
      );
    }
    if (!sourceRoot || !await pathExists(sourceRoot)) {
      if (!runtime.createSessionSource) {
        throw vibe64Error(
          "Renewal session creation requires a createSessionSource callback.",
          "vibe64_session_source_creator_required"
        );
      }
      if (!sourceRoot && await pathExists(expectedSourcePath)) {
        // A crash can leave the exact private successor clone in place before
        // its metadata is attached. It has never been usable or selected, so
        // remove only that managed namespace and materialize it again.
        await removeTree(path.dirname(expectedSourcePath));
      }
      await runtime.store.mutateSessionForRenewal(session.sessionId, () => (
        runtime.createSessionSource({
          ...(sourceContext && typeof sourceContext === "object" ? sourceContext : {}),
          runtime,
          session,
          store: runtime.store
        })
      ));
      session = await runtime.store.readSessionForRenewal(session.sessionId);
    }
    const materializedSourceRoot = sessionSourcePath(session);
    if (
      materializedSourceRoot !== expectedSourcePath ||
      !await pathExists(materializedSourceRoot)
    ) {
      throw vibe64Error(
        "Renewal session source creation completed without attaching a source directory.",
        "vibe64_session_renewal_source_not_attached"
      );
    }
  } catch (error) {
    // What made the successor fail is what the person must read: a cleanup that fails too is logged, never thrown over it.
    try {
      await removeSuccessorFiles(runtime, session.sessionId, expectedSourcePath);
      await runtime.store.removeRenewalPendingSession({
        renewalId,
        sessionId: session.sessionId
      });
    } catch (cleanupError) {
      if (runtime.logger) {
        logOperationalEvent(runtime.logger, "warn", {
          component: "vibe64.session_renewal",
          error: String(cleanupError?.message || cleanupError),
          event: "vibe64.session_renewal.successor_cleanup_failed",
          sessionId: session.sessionId
        }, "A renewal successor that could not be created could not be fully removed either; the creation failure is the one reported.");
      }
    }
    throw error;
  }
  return runtime.sessionViewForRenewal(session);
}

/**
 * @param {Vibe64SessionRuntime} runtime
 * @param {string} sessionId
 * @param {{ renewalId?: string }} options
 */
async function discardRenewalSession(runtime, sessionId, options) {
  const {
    renewalId = ""
  } = options;
  assertRenewalSourceRoot(runtime);
  const session = await runtime.store.readSessionForRenewal(sessionId);
  if (
    session.status !== VIBE64_SESSION_STATUS.RENEWAL_PENDING ||
    toText(session.metadata?.renewal_id) !== toText(renewalId)
  ) {
    throw vibe64Error(
      `Session is not the pending successor for renewal ${toText(renewalId) || "(empty)"}: ${toText(sessionId)}`,
      "vibe64_session_renewal_transition_invalid",
      { params: { renewalId: toText(renewalId), sessionId: toText(sessionId) } }
    );
  }
  const expectedSourcePath = managedSessionSourcePath(
    runtime.projectSessionSourceRoot,
    session.sessionId
  );
  // The recorded path, as creation checks it: Core's sessionSourcePath already ignores one elsewhere, and a successor
  // whose record names another place is left as it is for its owner to see, never discarded around it.
  const recordedSourcePath = toText(session.metadata?.source_path);
  if (recordedSourcePath && path.resolve(recordedSourcePath) !== expectedSourcePath) {
    throw vibe64Error(
      "Renewal session source does not match its managed source path.",
      "vibe64_session_renewal_source_path_mismatch"
    );
  }
  await removeSuccessorFiles(runtime, session.sessionId, expectedSourcePath);
  return runtime.store.removeRenewalPendingSession({
    renewalId,
    sessionId: session.sessionId
  });
}

/**
 * @param {Vibe64SessionRuntime} runtime
 * @param {string} sessionId
 * @param {{ renewalId?: string }} options
 */
async function prepareSessionSourceForRenewal(runtime, sessionId, options) {
  const {
    renewalId = ""
  } = options;
  return runtime.store.mutateSessionForRenewal(sessionId, async () => {
    const session = assertSupportedSession(
      await runtime.store.readSessionForRenewal(sessionId)
    );
    if (
      session.status !== VIBE64_SESSION_STATUS.RENEWAL_QUIESCED ||
      toText(session.metadata?.renewal_quiesced_id) !== toText(renewalId)
    ) {
      throw vibe64Error(
        `Only the exact quiesced session source can be prepared for renewal: ${toText(sessionId)}`,
        "vibe64_session_renewal_source_prepare_not_quiesced",
        { params: { sessionId: toText(sessionId) } }
      );
    }
    const prepared = await prepareRenewalSessionSource({
      renewalId,
      session,
      store: runtime.store
    });
    logCheckpointBackupFailures(runtime.logger, sessionId, prepared.checkpointBackupFailures);
    return prepared;
  });
}

/**
 * @param {Vibe64SessionRuntime} runtime
 * @param {string} sessionId
 * @param {{ renewalId?: string }} options
 */
async function stagePreparedSessionSourceForRenewal(runtime, sessionId, options) {
  const {
    renewalId = ""
  } = options;
  return runtime.store.mutateSessionForRenewal(sessionId, async () => {
    const session = assertSupportedSession(
      await runtime.store.readSessionForRenewal(sessionId)
    );
    if (
      session.status !== VIBE64_SESSION_STATUS.RENEWAL_QUIESCED ||
      toText(session.metadata?.renewal_quiesced_id) !== toText(renewalId)
    ) {
      throw vibe64Error(
        `Only the exact quiesced session source can enter its committed renewal stage: ${toText(sessionId)}`,
        "vibe64_session_renewal_source_stage_not_quiesced",
        { params: { sessionId: toText(sessionId) } }
      );
    }
    return stagePreparedRenewalSessionSource({
      renewalId,
      session
    });
  });
}

/**
 * @param {Vibe64SessionRuntime} runtime
 * @param {string} sessionId
 * @param {{ renewalId?: string }} options
 */
async function restoreSessionSourceAfterRenewalFailure(runtime, sessionId, options) {
  const {
    renewalId = ""
  } = options;
  return runtime.store.mutateSessionForRenewal(sessionId, async () => {
    const session = assertSupportedSession(
      await runtime.store.readSessionForRenewal(sessionId)
    );
    if (
      session.status !== VIBE64_SESSION_STATUS.RENEWAL_QUIESCED ||
      toText(session.metadata?.renewal_quiesced_id) !== toText(renewalId)
    ) {
      throw vibe64Error(
        `Renewal source restoration requires the exact quiesced predecessor: ${toText(sessionId)}`,
        "vibe64_session_renewal_source_restore_status_invalid"
      );
    }
    return restoreRenewalSessionSourceStage({
      renewalId,
      session
    });
  });
}

/**
 * @param {Vibe64SessionRuntime} runtime
 * @param {string} sessionId
 * @param {{ renewalId?: string }} options
 */
async function commitRenewalSessionSourceRemoval(runtime, sessionId, options) {
  const {
    renewalId = ""
  } = options;
  return runtime.store.withPublishedRenewalSession(sessionId, async (publishedSession) => {
    const session = assertSupportedSession(publishedSession);
    if (session.status !== VIBE64_SESSION_STATUS.ARCHIVED) {
      throw vibe64Error(
        `Renewal source removal requires an archived predecessor: ${toText(sessionId)}`,
        "vibe64_session_renewal_source_commit_status_invalid",
        { params: { sessionId: toText(sessionId) } }
      );
    }
    if (
      toText(session.metadata?.renewal_id) !== toText(renewalId) ||
      !toText(session.metadata?.renewed_to)
    ) {
      throw vibe64Error(
        `Archived predecessor does not belong to renewal ${toText(renewalId) || "(empty)"}: ${toText(sessionId)}`,
        "vibe64_session_renewal_archived_predecessor_mismatch",
        { params: { renewalId: toText(renewalId), sessionId: toText(sessionId) } }
      );
    }
    const committed = await commitRenewalSessionSourceStage({
      renewalId,
      session
    });
    logSessionTempLeftover(runtime.logger, toText(sessionId), committed.temporaryLeftover);
    return committed;
  });
}

export {
  commitRenewalSessionSourceRemoval,
  createRenewalSession,
  discardRenewalSession,
  prepareSessionSourceForRenewal,
  restoreSessionSourceAfterRenewalFailure,
  stagePreparedSessionSourceForRenewal
};
