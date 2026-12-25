import { pathExists, vibe64Error } from "@local/vibe64-core/server/core";
import { assertRenewalId } from "./sessionRenewalIds.js";
import { clearVibe64CurrentSessionAliasIfMatches } from "./currentSessionAlias.js";
import {
  assertRenewalSuccessorLink,
  assertValidVibe64SessionId,
  sessionIsUnfinishedRenewalRecord,
  VIBE64_SESSION_STATUS
} from "./sessionRecordRules.js";
import { metadataFilePath, removeSessionFile, toDate, writeSessionFile } from "./sessionStoreLayout.js";
import { toText } from "@jskit-ai/kernel/shared/support/normalize";
import { removeTree } from "@local/vibe64-execution/server/removeTree";

/** @typedef {import("./types.js").SessionStoreState} SessionStoreState */
/** @typedef {import("./types.js").SessionStorePaths} SessionStorePaths */
/** @typedef {import("./types.js").SessionStoreLocks} SessionStoreLocks */
/** @typedef {import("./types.js").SessionRecordFiles} SessionRecordFiles */
/** @typedef {import("./types.js").SessionArchiveRecords} SessionArchiveRecords */
/** @typedef {import("./types.js").SessionArchiveAccess} SessionArchiveAccess */
/** @typedef {import("./types.js").SessionRecords} SessionRecords */
/** @typedef {import("./types.js").SessionRenewalArchives} SessionRenewalArchives */

/**
 * A renewal's session status changes: quiesce and restore the source session,
 * then transition, activate, roll back, commit or remove its successor.
 * @param {object} dependencies
 * @param {SessionStoreState} dependencies.state
 * @param {SessionStorePaths} dependencies.storePaths
 * @param {SessionStoreLocks} dependencies.locks
 * @param {SessionRecordFiles} dependencies.recordFiles
 * @param {SessionArchiveRecords} dependencies.archiveRecords
 * @param {SessionArchiveAccess} dependencies.archiveAccess
 * @param {SessionRecords} dependencies.sessionRecords
 * @param {SessionRenewalArchives} dependencies.renewalArchives
 */
function createSessionRenewalTransitions({
  state,
  storePaths,
  locks,
  recordFiles,
  archiveRecords,
  archiveAccess,
  sessionRecords,
  renewalArchives
}) {
  async function quiesceSessionForRenewal({
    quiescedAt = "",
    renewalId = "",
    sourceSessionId = ""
  } = {}) {
    const normalizedRenewalId = assertRenewalId(renewalId);
    const normalizedSourceSessionId = assertValidVibe64SessionId(sourceSessionId);
    const requestedQuiescedAt = quiescedAt
      ? toDate(quiescedAt).toISOString()
      : state.now().toISOString();
    return locks.runRenewalTransitionExclusive(async () => {
      return sessionRecords.mutateSessionForRenewal(normalizedSourceSessionId, async (sourcePaths) => {
        const [status, metadata] = await Promise.all([
          recordFiles.readStatusFromPaths(sourcePaths),
          recordFiles.readMetadataFromPaths(sourcePaths)
        ]);
        const currentQuiescedId = toText(metadata.renewal_quiesced_id);
        if (status === VIBE64_SESSION_STATUS.RENEWAL_QUIESCED) {
          if (currentQuiescedId && currentQuiescedId !== normalizedRenewalId) {
            throw vibe64Error(
              `Session is quiesced for another renewal: ${normalizedSourceSessionId}`,
              "vibe64_session_renewal_conflict",
              { params: { sessionId: normalizedSourceSessionId } }
            );
          }
          const normalizedQuiescedAt = toText(metadata.renewal_quiesced_at) ||
            requestedQuiescedAt;
          await Promise.all([
            writeSessionFile(
              sourcePaths.sessionRoot,
              metadataFilePath(sourcePaths, "renewal_quiesced_at"),
              `${normalizedQuiescedAt}\n`
            ),
            writeSessionFile(
              sourcePaths.sessionRoot,
              metadataFilePath(sourcePaths, "renewal_quiesced_id"),
              `${normalizedRenewalId}\n`
            )
          ]);
          return recordFiles.readSessionFromPaths(sourcePaths);
        }
        const source = await recordFiles.readSessionFromPaths(sourcePaths);
        if (
          status !== VIBE64_SESSION_STATUS.ACTIVE ||
          sessionIsUnfinishedRenewalRecord(source)
        ) {
          throw vibe64Error(
            `A session can only be quiesced for renewal while it is active: ${normalizedSourceSessionId}`,
            "vibe64_session_renewal_source_not_active"
          );
        }

        // Status is the durable write barrier. Once it changes, every ordinary
        // writer and exclusive operation rejects the session, even if this
        // process stops before the provenance files finish writing.
        await writeSessionFile(
          sourcePaths.sessionRoot,
          sourcePaths.statusPath,
          `${VIBE64_SESSION_STATUS.RENEWAL_QUIESCED}\n`
        );
        await state.renewalQuiesceStep({
          renewalId: normalizedRenewalId,
          sessionId: normalizedSourceSessionId,
          step: "status-written"
        });
        await Promise.all([
          removeSessionFile(sourcePaths.sessionRoot, metadataFilePath(sourcePaths, "renewal_restored_at")),
          removeSessionFile(sourcePaths.sessionRoot, metadataFilePath(sourcePaths, "renewal_restored_id")),
          writeSessionFile(
            sourcePaths.sessionRoot,
            metadataFilePath(sourcePaths, "renewal_quiesced_at"),
            `${requestedQuiescedAt}\n`
          ),
          writeSessionFile(
            sourcePaths.sessionRoot,
            metadataFilePath(sourcePaths, "renewal_quiesced_id"),
            `${normalizedRenewalId}\n`
          )
        ]);
        return recordFiles.readSessionFromPaths(sourcePaths);
      });
    });
  }

  async function restoreSessionAfterRenewalCancellation({
    renewalId = "",
    restoredAt = "",
    sourceSessionId = ""
  } = {}) {
    const normalizedRenewalId = assertRenewalId(renewalId);
    const normalizedSourceSessionId = assertValidVibe64SessionId(sourceSessionId);
    const requestedRestoredAt = restoredAt
      ? toDate(restoredAt).toISOString()
      : state.now().toISOString();
    return locks.runRenewalTransitionExclusive(async () => {
      return sessionRecords.mutateSessionForRenewal(normalizedSourceSessionId, async (sourcePaths) => {
        const [status, metadata] = await Promise.all([
          recordFiles.readStatusFromPaths(sourcePaths),
          recordFiles.readMetadataFromPaths(sourcePaths)
        ]);
        const currentQuiescedId = toText(metadata.renewal_quiesced_id);
        const currentRestoredId = toText(metadata.renewal_restored_id);
        if (
          status === VIBE64_SESSION_STATUS.ACTIVE &&
          currentRestoredId === normalizedRenewalId
        ) {
          await Promise.all([
            removeSessionFile(sourcePaths.sessionRoot, metadataFilePath(sourcePaths, "renewal_quiesced_at")),
            removeSessionFile(sourcePaths.sessionRoot, metadataFilePath(sourcePaths, "renewal_quiesced_id"))
          ]);
          return recordFiles.readSessionFromPaths(sourcePaths);
        }
        if (
          status !== VIBE64_SESSION_STATUS.RENEWAL_QUIESCED ||
          currentQuiescedId !== normalizedRenewalId ||
          toText(metadata.renewed_to)
        ) {
          throw vibe64Error(
            `Session cannot be restored from renewal ${normalizedRenewalId}: ${normalizedSourceSessionId}`,
            "vibe64_session_renewal_restore_invalid",
            { params: { renewalId: normalizedRenewalId, sessionId: normalizedSourceSessionId } }
          );
        }
        const normalizedRestoredAt = toText(metadata.renewal_restored_at) ||
          requestedRestoredAt;
        await Promise.all([
          writeSessionFile(
            sourcePaths.sessionRoot,
            metadataFilePath(sourcePaths, "renewal_restored_at"),
            `${normalizedRestoredAt}\n`
          ),
          writeSessionFile(
            sourcePaths.sessionRoot,
            metadataFilePath(sourcePaths, "renewal_restored_id"),
            `${normalizedRenewalId}\n`
          )
        ]);
        await writeSessionFile(sourcePaths.sessionRoot, sourcePaths.statusPath, `${VIBE64_SESSION_STATUS.ACTIVE}\n`);
        await Promise.all([
          removeSessionFile(sourcePaths.sessionRoot, metadataFilePath(sourcePaths, "renewal_quiesced_at")),
          removeSessionFile(sourcePaths.sessionRoot, metadataFilePath(sourcePaths, "renewal_quiesced_id"))
        ]);
        return recordFiles.readSessionFromPaths(sourcePaths);
      });
    });
  }

  async function transitionRenewalSuccessor({
    acknowledgedAt = "",
    actorDisplayName = "",
    actorId = "",
    handoverDeliveredAt = "",
    renewedAt = "",
    renewalId = "",
    sourceSessionId = "",
    successorSessionId = ""
  } = {}) {
    const normalizedRenewalId = assertRenewalId(renewalId);
    const normalizedSourceSessionId = assertValidVibe64SessionId(sourceSessionId);
    const normalizedSuccessorSessionId = assertValidVibe64SessionId(successorSessionId);
    if (normalizedSourceSessionId === normalizedSuccessorSessionId) {
      throw vibe64Error(
        "A renewed session must have a different session id from its predecessor.",
        "vibe64_session_renewal_same_session"
      );
    }
    const acknowledgedTimestamp = toText(acknowledgedAt);
    const deliveredTimestamp = toText(handoverDeliveredAt);
    if (!acknowledgedTimestamp && !deliveredTimestamp) {
      throw vibe64Error(
        "A renewed session cannot become active before its handover reaches the fresh agent thread.",
        "vibe64_session_renewal_handover_required"
      );
    }
    const normalizedAcknowledgedAt = acknowledgedTimestamp
      ? toDate(acknowledgedTimestamp).toISOString()
      : "";
    const normalizedHandoverDeliveredAt = toDate(
      deliveredTimestamp || normalizedAcknowledgedAt
    ).toISOString();
    const normalizedRenewedAt = renewedAt
      ? toDate(renewedAt).toISOString()
      : state.now().toISOString();

    return locks.runRenewalTransitionExclusive(async () => {
      const transition = await sessionRecords.mutateSessionForRenewal(normalizedSourceSessionId, async (sourcePaths) => {
        return sessionRecords.mutateSessionForRenewal(normalizedSuccessorSessionId, async (successorPaths) => {
          const [sourceStatus, sourceMetadata, successorStatus, successorMetadata] = await Promise.all([
            recordFiles.readStatusFromPaths(sourcePaths),
            recordFiles.readMetadataFromPaths(sourcePaths),
            recordFiles.readStatusFromPaths(successorPaths),
            recordFiles.readMetadataFromPaths(successorPaths)
          ]);
          const successorRenewalId = toText(successorMetadata.renewal_id);
          const successorRenewedFrom = toText(successorMetadata.renewed_from);
          const sourceQuiescedId = toText(sourceMetadata.renewal_quiesced_id);
          if (
            successorRenewalId !== normalizedRenewalId ||
            successorRenewedFrom !== normalizedSourceSessionId ||
            sourceQuiescedId !== normalizedRenewalId
          ) {
            throw vibe64Error(
              `Renewal successor does not match renewal ${normalizedRenewalId}: ${normalizedSuccessorSessionId}`,
              "vibe64_session_renewal_link_mismatch",
              { params: { renewalId: normalizedRenewalId, sessionId: normalizedSuccessorSessionId } }
            );
          }
          // The actor comes only from the editor-private renewal record. The
          // successor's renewal_actor_* metadata is session-writable history.
          const transitionActorId = toText(actorId);
          const transitionActorDisplayName = toText(actorDisplayName);
          if (!transitionActorId) {
            throw vibe64Error(
              "A renewed session requires actor attribution from its renewal record.",
              "vibe64_session_renewal_actor_required"
            );
          }
          const validTransition = sourceStatus === VIBE64_SESSION_STATUS.RENEWAL_QUIESCED &&
            successorStatus === VIBE64_SESSION_STATUS.RENEWAL_PENDING;
          if (!validTransition) {
            // Statuses are read from files a session can write: the refusal names the ones it needs, never theirs.
            throw vibe64Error(
              `A renewal transitions only a ${VIBE64_SESSION_STATUS.RENEWAL_QUIESCED} session to its ` +
                `${VIBE64_SESSION_STATUS.RENEWAL_PENDING} successor.`,
              "vibe64_session_renewal_status_pair_invalid",
              {
                params: {
                  expectedSourceStatus: VIBE64_SESSION_STATUS.RENEWAL_QUIESCED,
                  expectedSuccessorStatus: VIBE64_SESSION_STATUS.RENEWAL_PENDING
                }
              }
            );
          }

          const sharedMetadata = {
            ...(normalizedAcknowledgedAt
              ? {
                  renewal_acknowledged_at: toText(
                    successorMetadata.renewal_acknowledged_at
                  ) || normalizedAcknowledgedAt
                }
              : {}),
            renewal_actor_display_name: transitionActorDisplayName,
            renewal_actor_id: transitionActorId,
            renewal_confirmed_at: toText(successorMetadata.renewal_confirmed_at),
            renewal_handover_delivered_at: toText(
              successorMetadata.renewal_handover_delivered_at
            ) || normalizedHandoverDeliveredAt,
            renewal_id: normalizedRenewalId,
            renewal_started_at: toText(successorMetadata.renewal_started_at),
            renewal_successor_created_at: toText(successorMetadata.renewal_successor_created_at),
            renewed_at: toText(
              successorMetadata.renewed_at
            ) || normalizedRenewedAt
          };
          await Promise.all([
            ...Object.entries({
              ...sharedMetadata,
              renewed_from: normalizedSourceSessionId
            }).map(([name, value]) => (
              writeSessionFile(successorPaths.sessionRoot, metadataFilePath(successorPaths, name), `${value}\n`)
            ))
          ]);

          // Pre-commit ownership is private: the ordinary predecessor remains
          // quiesced, visible, and selected until its prepared archive proves
          // the exact successor and the renewal state records the commit.
          return {
            renewalId: normalizedRenewalId,
            sourceSessionId: normalizedSourceSessionId,
            successorSessionId: normalizedSuccessorSessionId
          };
        });
      });

      return transition;
    });
  }

  async function activateRenewalSuccessor({
    preparedAt = "",
    renewalId = "",
    sourceSessionId = "",
    successorSessionId = ""
  } = {}) {
    const normalizedRenewalId = assertRenewalId(renewalId);
    const normalizedSourceSessionId = assertValidVibe64SessionId(sourceSessionId);
    const normalizedSuccessorSessionId = assertValidVibe64SessionId(successorSessionId);
    const requestedPreparedAt = preparedAt
      ? toDate(preparedAt).toISOString()
      : state.now().toISOString();
    await archiveAccess.withPreparedRenewalSession(normalizedSourceSessionId, (preparedSession) => (
      renewalArchives.assertRenewalArchiveOwnership({
        metadata: preparedSession.metadata,
        renewalId: normalizedRenewalId,
        sessionId: normalizedSourceSessionId,
        successorSessionId: normalizedSuccessorSessionId
      })
    ));
    return locks.runRenewalTransitionExclusive(() => (
      sessionRecords.mutateSessionForRenewal(normalizedSuccessorSessionId, async (successorPaths) => {
        const [status, metadata] = await Promise.all([
          recordFiles.readStatusFromPaths(successorPaths),
          recordFiles.readMetadataFromPaths(successorPaths)
        ]);
        assertRenewalSuccessorLink(metadata, {
          renewalId: normalizedRenewalId,
          sourceSessionId: normalizedSourceSessionId,
          successorSessionId: normalizedSuccessorSessionId
        });
        if (status === VIBE64_SESSION_STATUS.RENEWAL_ACTIVATING) {
          if (!toText(metadata.renewal_activation_prepared_at)) {
            throw vibe64Error(
              `Prepared renewal successor has no activation proof: ${normalizedSuccessorSessionId}`,
              "vibe64_session_renewal_activation_proof_missing",
              { params: { sessionId: normalizedSuccessorSessionId } }
            );
          }
          return recordFiles.readSessionFromPaths(successorPaths);
        }
        if (status !== VIBE64_SESSION_STATUS.RENEWAL_PENDING) {
          throw vibe64Error(
            `Renewal successor ${normalizedSuccessorSessionId} is activated only while it is ${VIBE64_SESSION_STATUS.RENEWAL_PENDING}.`,
            "vibe64_session_renewal_activation_status_invalid",
            { params: { expectedStatus: VIBE64_SESSION_STATUS.RENEWAL_PENDING, sessionId: normalizedSuccessorSessionId } }
          );
        }
        const normalizedPreparedAt = toText(metadata.renewal_activation_prepared_at) ||
          requestedPreparedAt;
        await writeSessionFile(
          successorPaths.sessionRoot,
          metadataFilePath(successorPaths, "renewal_activation_prepared_at"),
          `${normalizedPreparedAt}\n`
        );
        await writeSessionFile(
          successorPaths.sessionRoot,
          successorPaths.statusPath,
          `${VIBE64_SESSION_STATUS.RENEWAL_ACTIVATING}\n`
        );
        return recordFiles.readSessionFromPaths(successorPaths);
      })
    ));
  }

  async function rollbackRenewalSuccessorActivation({
    renewalId = "",
    sourceSessionId = "",
    successorSessionId = ""
  } = {}) {
    const normalizedRenewalId = assertRenewalId(renewalId);
    const normalizedSourceSessionId = assertValidVibe64SessionId(sourceSessionId);
    const normalizedSuccessorSessionId = assertValidVibe64SessionId(successorSessionId);
    return locks.runRenewalTransitionExclusive(() => (
      sessionRecords.mutateSessionForRenewal(normalizedSuccessorSessionId, async (successorPaths) => {
        const [status, metadata] = await Promise.all([
          recordFiles.readStatusFromPaths(successorPaths),
          recordFiles.readMetadataFromPaths(successorPaths)
        ]);
        assertRenewalSuccessorLink(metadata, {
          renewalId: normalizedRenewalId,
          sourceSessionId: normalizedSourceSessionId,
          successorSessionId: normalizedSuccessorSessionId
        });
        if (status === VIBE64_SESSION_STATUS.RENEWAL_PENDING) {
          await removeSessionFile(
            successorPaths.sessionRoot,
            metadataFilePath(successorPaths, "renewal_activation_prepared_at")
          );
          return recordFiles.readSessionFromPaths(successorPaths);
        }
        if (status !== VIBE64_SESSION_STATUS.RENEWAL_ACTIVATING) {
          throw vibe64Error(
            `Renewal successor activation ${normalizedSuccessorSessionId} is rolled back only while it is ${VIBE64_SESSION_STATUS.RENEWAL_ACTIVATING}.`,
            "vibe64_session_renewal_rollback_status_invalid",
            { params: { expectedStatus: VIBE64_SESSION_STATUS.RENEWAL_ACTIVATING, sessionId: normalizedSuccessorSessionId } }
          );
        }
        await writeSessionFile(
          successorPaths.sessionRoot,
          successorPaths.statusPath,
          `${VIBE64_SESSION_STATUS.RENEWAL_PENDING}\n`
        );
        await removeSessionFile(
          successorPaths.sessionRoot,
          metadataFilePath(successorPaths, "renewal_activation_prepared_at")
        );
        return recordFiles.readSessionFromPaths(successorPaths);
      })
    ));
  }

  async function commitRenewalSuccessor({
    committedAt = "",
    renewalId = "",
    sourceSessionId = "",
    successorSessionId = ""
  } = {}) {
    const normalizedRenewalId = assertRenewalId(renewalId);
    const normalizedSourceSessionId = assertValidVibe64SessionId(sourceSessionId);
    const normalizedSuccessorSessionId = assertValidVibe64SessionId(successorSessionId);
    const normalizedCommittedAt = toDate(committedAt).toISOString();
    await archiveAccess.withPublishedRenewalSession(normalizedSourceSessionId, (publishedSession) => (
      renewalArchives.assertRenewalArchiveOwnership({
        metadata: publishedSession.metadata,
        renewalId: normalizedRenewalId,
        sessionId: normalizedSourceSessionId,
        successorSessionId: normalizedSuccessorSessionId
      })
    ));
    return locks.runRenewalTransitionExclusive(() => (
      sessionRecords.mutateSessionForRenewal(normalizedSuccessorSessionId, async (successorPaths) => {
        const [status, metadata] = await Promise.all([
          recordFiles.readStatusFromPaths(successorPaths),
          recordFiles.readMetadataFromPaths(successorPaths)
        ]);
        assertRenewalSuccessorLink(metadata, {
          renewalId: normalizedRenewalId,
          sourceSessionId: normalizedSourceSessionId,
          successorSessionId: normalizedSuccessorSessionId
        });
        if (status === VIBE64_SESSION_STATUS.ACTIVE) {
          if (toText(metadata.renewal_activated_at) !== normalizedCommittedAt) {
            throw vibe64Error(
              `Active renewal successor has a different commit marker: ${normalizedSuccessorSessionId}`,
              "vibe64_session_renewal_commit_marker_mismatch",
              { params: { sessionId: normalizedSuccessorSessionId } }
            );
          }
          return recordFiles.readSessionFromPaths(successorPaths);
        }
        if (
          status !== VIBE64_SESSION_STATUS.RENEWAL_ACTIVATING ||
          !toText(metadata.renewal_activation_prepared_at)
        ) {
          throw vibe64Error(
            `Renewal successor is not prepared for commit: ${normalizedSuccessorSessionId}`,
            "vibe64_session_renewal_commit_not_prepared",
            { params: { sessionId: normalizedSuccessorSessionId } }
          );
        }
        await writeSessionFile(
          successorPaths.sessionRoot,
          metadataFilePath(successorPaths, "renewal_activated_at"),
          `${normalizedCommittedAt}\n`
        );
        await writeSessionFile(successorPaths.sessionRoot, successorPaths.statusPath, `${VIBE64_SESSION_STATUS.ACTIVE}\n`);
        return recordFiles.readSessionFromPaths(successorPaths);
      })
    ));
  }

  async function removeRenewalPendingSession({
    renewalId = "",
    sessionId = ""
  } = {}) {
    const normalizedRenewalId = assertRenewalId(renewalId);
    const normalizedSessionId = assertValidVibe64SessionId(sessionId);
    return locks.runRenewalTransitionExclusive(async () => {
      const sessionPaths = storePaths.paths(normalizedSessionId);
      const mutationKey = sessionPaths.sessionRoot;
      return locks.withQueuedSessionLock(mutationKey, sessionPaths, "mutation", {
        timeoutMessage: `Timed out waiting to remove renewal successor: ${normalizedSessionId}`,
        timeoutCode: "vibe64_session_mutation_lock_timeout"
      }, async () => {
        if (!await pathExists(sessionPaths.manifestPath)) {
          if (await archiveRecords.readSessionArchiveRecord(normalizedSessionId)) {
            throw vibe64Error(
              `An archived session cannot be removed as a pending renewal successor: ${normalizedSessionId}`,
              "vibe64_session_renewal_archived_successor_removal",
              { params: { sessionId: normalizedSessionId } }
            );
          }
          return {
            removed: false,
            renewalId: normalizedRenewalId,
            sessionId: normalizedSessionId
          };
        }
        const [status, metadata] = await Promise.all([
          recordFiles.readStatusFromPaths(sessionPaths),
          recordFiles.readMetadataFromPaths(sessionPaths)
        ]);
        if (
          status !== VIBE64_SESSION_STATUS.RENEWAL_PENDING ||
          toText(metadata.renewal_id) !== normalizedRenewalId
        ) {
          throw vibe64Error(
            `Session is not the pending successor for renewal ${normalizedRenewalId}: ${normalizedSessionId}`,
            "vibe64_session_renewal_transition_invalid",
            { params: { renewalId: normalizedRenewalId, sessionId: normalizedSessionId } }
          );
        }
        const rootPaths = storePaths.paths();
        if (rootPaths.currentSessionAliasPath) {
          await clearVibe64CurrentSessionAliasIfMatches({
            aliasPath: rootPaths.currentSessionAliasPath,
            sessionId: normalizedSessionId
          });
        }
        await removeTree(sessionPaths.sessionRoot);
        // Its trusted records, in the editor's private state, go with it.
        if (sessionPaths.trustedRecordsRoot) await removeTree(sessionPaths.trustedRecordsRoot);
        return {
          removed: true,
          renewalId: normalizedRenewalId,
          sessionId: normalizedSessionId
        };
      });
    });
  }

  return Object.freeze({
    activateRenewalSuccessor,
    commitRenewalSuccessor,
    quiesceSessionForRenewal,
    removeRenewalPendingSession,
    restoreSessionAfterRenewalCancellation,
    rollbackRenewalSuccessorActivation,
    transitionRenewalSuccessor
  });
}

export {
  createSessionRenewalTransitions
};
