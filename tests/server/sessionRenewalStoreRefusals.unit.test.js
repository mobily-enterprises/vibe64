import assert from "node:assert/strict";
import { access, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";

import { VIBE64_SESSION_STATUS, createVibe64SessionStore } from "@local/vibe64-runtime/server/sessionStore";
import { sessionArchiveMetadataPath } from "@local/vibe64-runtime/server/sessionStoreLayout";
import { Vibe64SessionRuntime } from "@local/vibe64-runtime/server/runtime";
import { projectRuntimeRoot, withTemporaryRoot } from "./vibe64TestHelpers.js";

// The renewal store's refusals: each guard that stops a renewal archiving the wrong predecessor, activating the wrong
// successor or showing a half-renewed session, driven through the store with no Git source.

function createStore(targetRoot, options = {}) {
  return createVibe64SessionStore({
    projectContextRoot: targetRoot,
    projectRuntimeRoot: projectRuntimeRoot(targetRoot),
    projectSessionSourceRoot: targetRoot,
    ...options
  });
}

async function createFixture(store, { renewalId = "renewal-1", sourceSessionId = "source", successorSessionId = "successor" } = {}) {
  await store.createSession({ runtimeKind: "genesis", sessionId: sourceSessionId });
  await store.quiesceSessionForRenewal({ quiescedAt: "2026-08-24T01:00:30.000Z", renewalId, sourceSessionId });
  await store.createRenewalPendingSession({
    actorDisplayName: "Ada",
    actorId: "ada-owner",
    confirmedAt: "2026-08-24T01:01:00.000Z",
    renewalId,
    renewedFrom: sourceSessionId,
    runtimeKind: "genesis",
    sessionId: successorSessionId,
    startedAt: "2026-08-24T01:00:00.000Z"
  });
  return { renewalId, sourceSessionId, successorSessionId };
}

// The actor comes from the editor-private renewal record, which the caller reads and passes (800d6daca).
function handover(fixture) {
  return {
    acknowledgedAt: "2026-08-24T01:03:00.000Z",
    actorDisplayName: "Ada",
    actorId: "ada-owner",
    renewedAt: "2026-08-24T01:04:00.000Z",
    ...fixture
  };
}

async function rejectsWith(promise, code, message) {
  await assert.rejects(promise, (error) => {
    assert.equal(error.code, code);
    if (message) assert.match(error.message, message);
    return true;
  });
}

async function writeStatus(store, sessionId, status) {
  await writeFile(store.paths(sessionId).statusPath, `${status}\n`);
}

test("a plain status write cannot set any renewal status", async () => {
  await withTemporaryRoot(async (targetRoot) => {
    const store = createStore(targetRoot);
    await store.createSession({ runtimeKind: "genesis", sessionId: "plain" });
    for (const status of ["renewal_pending", "renewal_activating", "renewal_quiesced"]) {
      await rejectsWith(store.writeStatus("plain", status), "vibe64_session_renewal_transition_required", new RegExp(status, "u"));
    }
    assert.equal(await store.readStatus("plain"), VIBE64_SESSION_STATUS.ACTIVE);
  });
});

test("a renewal handover refuses a successor that does not belong to the renewal and changes nothing", async () => {
  await withTemporaryRoot(async (targetRoot) => {
    const store = createStore(targetRoot);
    const fixture = await createFixture(store);
    await store.createSession({ runtimeKind: "genesis", sessionId: "stranger" });
    for (const wrong of [{ renewalId: "another-renewal" }, { sourceSessionId: "stranger" }]) {
      await rejectsWith(
        store.transitionRenewalSuccessor(handover({ ...fixture, ...wrong })),
        "vibe64_session_renewal_link_mismatch",
        /does not match renewal/u
      );
    }
    const successor = await store.readSessionForRenewal(fixture.successorSessionId);
    assert.equal(successor.status, VIBE64_SESSION_STATUS.RENEWAL_PENDING);
    assert.equal(successor.metadata.renewal_handover_delivered_at, undefined);
  });
});

test("a renewal handover needs a quiesced predecessor and a pending successor", async () => {
  await withTemporaryRoot(async (targetRoot) => {
    const store = createStore(targetRoot);
    const fixture = await createFixture(store);
    // The predecessor is active again but still names the renewal, as a torn restore would leave it.
    await store.restoreSessionAfterRenewalCancellation(fixture);
    await store.writeMetadataValue(fixture.sourceSessionId, "renewal_quiesced_id", fixture.renewalId);
    await rejectsWith(
      store.transitionRenewalSuccessor(handover(fixture)),
      "vibe64_session_renewal_status_pair_invalid",
      /only a renewal_quiesced session to its renewal_pending successor/u
    );
    assert.equal((await store.readSessionForRenewal(fixture.successorSessionId)).metadata.renewal_handover_delivered_at, undefined);
  });
});

test("cancelling a renewal restores only the predecessor it quiesced", async () => {
  await withTemporaryRoot(async (targetRoot) => {
    const store = createStore(targetRoot);
    const fixture = await createFixture(store);
    await store.createSession({ runtimeKind: "genesis", sessionId: "never-quiesced" });
    await rejectsWith(
      store.restoreSessionAfterRenewalCancellation({ renewalId: fixture.renewalId, sourceSessionId: "never-quiesced" }),
      "vibe64_session_renewal_restore_invalid"
    );
    await rejectsWith(
      store.restoreSessionAfterRenewalCancellation({ renewalId: "another-renewal", sourceSessionId: fixture.sourceSessionId }),
      "vibe64_session_renewal_restore_invalid"
    );
    assert.equal(await store.readStatusForRenewal(fixture.sourceSessionId), VIBE64_SESSION_STATUS.RENEWAL_QUIESCED);
  });
});

test("a renewal successor is activated, rolled back and committed only from the statuses each step owns", async () => {
  await withTemporaryRoot(async (targetRoot) => {
    const store = createStore(targetRoot);
    const fixture = await createFixture(store);
    await store.transitionRenewalSuccessor(handover(fixture));
    await store.prepareRenewalSessionArchive(fixture);

    await writeStatus(store, fixture.successorSessionId, "active");
    await rejectsWith(
      store.activateRenewalSuccessor(fixture),
      "vibe64_session_renewal_activation_status_invalid",
      /activated only while it is renewal_pending/u
    );
    await rejectsWith(
      store.rollbackRenewalSuccessorActivation(fixture),
      "vibe64_session_renewal_rollback_status_invalid",
      /rolled back only while it is renewal_activating/u
    );

    await writeStatus(store, fixture.successorSessionId, VIBE64_SESSION_STATUS.RENEWAL_PENDING);
    await store.activateRenewalSuccessor(fixture);
    await store.finalizeRenewalCurrentSession(fixture);
    await store.commitRenewalArchive(fixture);

    await writeStatus(store, fixture.successorSessionId, VIBE64_SESSION_STATUS.RENEWAL_PENDING);
    await rejectsWith(
      store.commitRenewalSuccessor({ committedAt: "2026-08-24T01:06:00.000Z", ...fixture }),
      "vibe64_session_renewal_commit_not_prepared"
    );
    assert.equal(await store.readStatusForRenewal(fixture.successorSessionId), VIBE64_SESSION_STATUS.RENEWAL_PENDING);

    await writeStatus(store, fixture.successorSessionId, VIBE64_SESSION_STATUS.RENEWAL_ACTIVATING);
    await store.commitRenewalSuccessor({ committedAt: "2026-08-24T01:06:00.000Z", ...fixture });
    assert.equal(await store.readStatus(fixture.successorSessionId), VIBE64_SESSION_STATUS.ACTIVE);
    await store.commitRenewalSuccessor({ committedAt: "2026-08-24T01:06:00.000Z", ...fixture });
    await rejectsWith(
      store.commitRenewalSuccessor({ committedAt: "2026-08-24T01:07:00.000Z", ...fixture }),
      "vibe64_session_renewal_commit_marker_mismatch"
    );
  });
});

test("a renewal archive is prepared, restored and activated only for the renewal and successor it was made for", async () => {
  await withTemporaryRoot(async (targetRoot) => {
    const store = createStore(targetRoot);
    const fixture = await createFixture(store);
    await store.transitionRenewalSuccessor(handover(fixture));
    await store.prepareRenewalSessionArchive(fixture);
    const wrongSuccessor = { ...fixture, successorSessionId: "other-successor" };

    await rejectsWith(
      store.prepareRenewalSessionArchive({ ...fixture, renewalId: "another-renewal" }),
      "vibe64_session_renewal_prepared_archive_mismatch"
    );
    await rejectsWith(store.prepareRenewalSessionArchive(wrongSuccessor), "vibe64_session_renewal_prepared_archive_mismatch");
    await rejectsWith(store.commitRenewalArchive(wrongSuccessor), "vibe64_session_renewal_prepared_archive_mismatch");
    await rejectsWith(store.activateRenewalSuccessor(wrongSuccessor), "vibe64_session_renewal_predecessor_mismatch");
    await rejectsWith(store.restoreRenewalClosingSession(wrongSuccessor), "vibe64_session_renewal_predecessor_mismatch");

    // None of the refusals touched the archive: the real renewal still goes through.
    await store.activateRenewalSuccessor(fixture);
  });
});

test("a renewal archive is refused while a mutation of the predecessor is under way", async () => {
  await withTemporaryRoot(async (targetRoot) => {
    const store = createStore(targetRoot);
    const fixture = await createFixture(store);
    await store.transitionRenewalSuccessor(handover(fixture));
    await store.mutateSessionForRenewal(fixture.sourceSessionId, () => rejectsWith(
      store.prepareRenewalSessionArchive(fixture),
      "vibe64_session_renewal_archive_during_mutation"
    ));
    assert.equal((await store.prepareRenewalSessionArchive(fixture)).sessionId, fixture.sourceSessionId);
  });
});

test("a published predecessor archive is never prepared again, and one with a missing half or another renewal's is refused", async () => {
  await withTemporaryRoot(async (targetRoot) => {
    const store = createStore(targetRoot);
    const fixture = await createFixture(store);
    await store.transitionRenewalSuccessor(handover(fixture));
    await store.prepareRenewalSessionArchive(fixture);
    await store.activateRenewalSuccessor(fixture);
    await store.finalizeRenewalCurrentSession(fixture);
    await store.commitRenewalArchive(fixture);

    await rejectsWith(store.prepareRenewalSessionArchive(fixture), "vibe64_session_renewal_archive_published_early");
    await rejectsWith(
      store.finalizeRenewalArchiveCommit({ ...fixture, successorSessionId: "other-successor" }),
      "vibe64_session_renewal_published_archive_mismatch"
    );
    await rejectsWith(
      store.finalizeRenewalArchiveCommit({ ...fixture, renewalId: "another-renewal" }),
      "vibe64_session_renewal_published_archive_mismatch"
    );

    await rm(sessionArchiveMetadataPath(store.paths(), fixture.sourceSessionId));
    await rejectsWith(store.finalizeRenewalArchiveCommit(fixture), "vibe64_session_renewal_archive_partially_published");
  });
});

test("an archive commit refuses a predecessor that is no longer the quiesced one it prepared", async () => {
  await withTemporaryRoot(async (targetRoot) => {
    const store = createStore(targetRoot);
    const fixture = await createFixture(store);
    await store.transitionRenewalSuccessor(handover(fixture));
    await store.prepareRenewalSessionArchive(fixture);
    await store.activateRenewalSuccessor(fixture);
    await store.finalizeRenewalCurrentSession(fixture);

    await writeStatus(store, fixture.sourceSessionId, "active");
    await rejectsWith(store.commitRenewalArchive(fixture), "vibe64_session_renewal_archive_commit_status_invalid", /committed only while it is renewal_quiesced/u);
    await assert.rejects(access(sessionArchiveMetadataPath(store.paths(), fixture.sourceSessionId)), { code: "ENOENT" });
  });
});

test("an interrupted archive commit is refused when its closing tree is not the one this renewal quiesced", async () => {
  async function interrupted(targetRoot) {
    let interrupt = true;
    const store = createStore(targetRoot, {
      onRenewalArchiveCommitStep({ step }) {
        if (interrupt && step === "closing-renamed") {
          const error = new Error("Interrupted after the closing rename");
          error.code = "simulated_renewal_archive_commit_interruption";
          throw error;
        }
      }
    });
    const fixture = await createFixture(store);
    await store.transitionRenewalSuccessor(handover(fixture));
    await store.prepareRenewalSessionArchive(fixture);
    await store.activateRenewalSuccessor(fixture);
    await store.finalizeRenewalCurrentSession(fixture);
    await assert.rejects(store.commitRenewalArchive(fixture), { code: "simulated_renewal_archive_commit_interruption" });
    interrupt = false;
    const closingRoot = path.join(store.paths(fixture.sourceSessionId).closingSessionsRoot, fixture.sourceSessionId);
    return { closingRoot, fixture, store };
  }

  await withTemporaryRoot(async (targetRoot) => {
    const { closingRoot, fixture, store } = await interrupted(targetRoot);
    await writeFile(path.join(closingRoot, "metadata", "renewal_quiesced_id"), "another-renewal\n");
    await rejectsWith(store.commitRenewalArchive(fixture), "vibe64_session_renewal_closing_owner_invalid");
  });
  await withTemporaryRoot(async (targetRoot) => {
    const { closingRoot, fixture, store } = await interrupted(targetRoot);
    await writeFile(path.join(closingRoot, "status"), "blocked\n");
    await rejectsWith(store.commitRenewalArchive(fixture), "vibe64_session_renewal_closing_status_invalid");
  });
  await withTemporaryRoot(async (targetRoot) => {
    const { closingRoot, fixture, store } = await interrupted(targetRoot);
    await writeFile(path.join(closingRoot, "status"), "archived\n");
    await writeFile(path.join(closingRoot, "metadata", "renewal_id"), `${fixture.renewalId}\n`);
    await writeFile(path.join(closingRoot, "metadata", "renewed_to"), `${fixture.successorSessionId}\n`);
    await writeFile(path.join(closingRoot, "metadata", "renewal_selected_before_archive"), "bogus-session\n");
    await rejectsWith(store.commitRenewalArchive(fixture), "vibe64_session_renewal_archive_marker_invalid");
  });
  await withTemporaryRoot(async (targetRoot) => {
    const { closingRoot, fixture, store } = await interrupted(targetRoot);
    await writeFile(path.join(closingRoot, "status"), "archived\n");
    await writeFile(path.join(closingRoot, "metadata", "renewed_to"), "other-successor\n");
    await rejectsWith(store.commitRenewalArchive(fixture), "vibe64_session_renewal_predecessor_mismatch");
  });
  await withTemporaryRoot(async (targetRoot) => {
    const { fixture, store } = await interrupted(targetRoot);
    const { manifestPath } = store.paths(fixture.sourceSessionId);
    await mkdir(path.dirname(manifestPath), { recursive: true });
    await writeFile(manifestPath, await readFile(path.join(store.paths(fixture.sourceSessionId).closingSessionsRoot, fixture.sourceSessionId, "session.json")));
    await rejectsWith(store.commitRenewalArchive(fixture), "vibe64_session_archive_state_conflict");
  });
});

test("a renewal's source steps run only on the exact quiesced predecessor, and a successor whose source is never attached is removed", async () => {
  await withTemporaryRoot(async (targetRoot) => {
    const store = createStore(targetRoot);
    const runtime = new Vibe64SessionRuntime({
      createSessionSource: async () => {},
      projectContextRoot: targetRoot,
      projectRuntimeRoot: projectRuntimeRoot(targetRoot),
      projectSessionSourceRoot: targetRoot,
      store
    });
    await store.createSession({ runtimeKind: "genesis", sessionId: "active-session" });
    for (const [step, code] of [
      ["prepareSessionSourceForRenewal", "vibe64_session_renewal_source_prepare_not_quiesced"],
      ["stagePreparedSessionSourceForRenewal", "vibe64_session_renewal_source_stage_not_quiesced"],
      ["restoreSessionSourceAfterRenewalFailure", "vibe64_session_renewal_source_restore_status_invalid"]
    ]) {
      await rejectsWith(runtime[step]("active-session", { renewalId: "renewal-1" }), code);
    }

    const fixture = await createFixture(store, { renewalId: "renewal-2", sourceSessionId: "source-2", successorSessionId: "successor-2" });
    for (const step of ["prepareSessionSourceForRenewal", "stagePreparedSessionSourceForRenewal", "restoreSessionSourceAfterRenewalFailure"]) {
      await assert.rejects(runtime[step](fixture.sourceSessionId, { renewalId: "another-renewal" }), (error) => /quiesced|exact/u.test(error.message), step);
    }

    await store.createSession({ runtimeKind: "genesis", sessionId: "source-3" });
    await store.quiesceSessionForRenewal({ renewalId: "renewal-3", sourceSessionId: "source-3" });
    await rejectsWith(
      runtime.createRenewalSession({
        actorDisplayName: "Ada",
        actorId: "ada-owner",
        confirmedAt: "2026-08-24T01:01:00.000Z",
        renewalId: "renewal-3",
        renewedFrom: "source-3",
        sessionId: "never-attached",
        startedAt: "2026-08-24T01:00:00.000Z"
      }),
      "vibe64_session_renewal_source_not_attached"
    );
    await rejectsWith(store.readSessionForRenewal("never-attached"), "vibe64_session_not_found");
  });
});

test("an archived predecessor's source is removed only for the renewal that archived it", async () => {
  await withTemporaryRoot(async (targetRoot) => {
    const store = createStore(targetRoot);
    const runtime = new Vibe64SessionRuntime({
      projectContextRoot: targetRoot,
      projectRuntimeRoot: projectRuntimeRoot(targetRoot),
      projectSessionSourceRoot: targetRoot,
      store
    });
    const fixture = await createFixture(store);
    await store.transitionRenewalSuccessor(handover(fixture));
    await store.prepareRenewalSessionArchive(fixture);
    await store.activateRenewalSuccessor(fixture);
    await store.finalizeRenewalCurrentSession(fixture);
    await store.commitRenewalArchive(fixture);
    await rejectsWith(
      runtime.commitRenewalSessionSourceRemoval(fixture.sourceSessionId, { renewalId: "another-renewal" }),
      "vibe64_session_renewal_archived_predecessor_mismatch"
    );
  });
});
