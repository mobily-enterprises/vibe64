import assert from "node:assert/strict";
import test from "node:test";

import {
  restoreRenewalActorWith,
  restoreStandaloneRenewalActor
} from "../../packages/vibe64-sessions/src/server/sessionRenewalActors.js";
import { createRenewalCompletion } from "../../packages/vibe64-sessions/src/server/sessionRenewalCompletion.js";
import {
  SESSION_RENEWAL_STAGE,
  SESSION_RENEWAL_STATUS,
  createSessionRenewalDraft,
  createSessionRenewalState
} from "../../packages/vibe64-sessions/src/server/sessionRenewalState.js";

const SESSION_ID = "session-old";
const SUCCESSOR_ID = "session-new";
const RENEWAL_ID = "renewal-refusals";

test("the standalone restoration continues a renewal nobody asked for and refuses another person", async () => {
  const input = { operationKey: "renewal:standalone" };
  const state = { renewalId: RENEWAL_ID, sessionId: SESSION_ID, stage: SESSION_RENEWAL_STAGE.OLD_QUIESCING };

  assert.equal(
    await restoreStandaloneRenewalActor(state, input, { persistedActor: { id: "a" }, requestActor: null }),
    input
  );
  await assert.rejects(
    restoreStandaloneRenewalActor(state, input, {
      persistedActor: { id: "a", name: "Ada" },
      requestActor: { id: "b", name: "Bo" }
    }),
    (error) => {
      assert.equal(error.code, "vibe64_session_renewal_actor_resolver_unavailable");
      assert.equal(error.retryable, true);
      assert.match(error.message, /cannot restore the user identity/u);
      return true;
    }
  );
});

test("a host's resolver must return the person the workflow persisted", async () => {
  const persistedActor = { id: "actor-a", name: "Actor A" };
  const state = { renewalId: RENEWAL_ID, sessionId: SESSION_ID, stage: SESSION_RENEWAL_STAGE.OLD_ARCHIVING };
  const seen = [];
  const matching = restoreRenewalActorWith(async (actor, context) => {
    seen.push({ actor, context });
    return { id: "actor-a", name: "Actor A", role: "owner" };
  });

  const restored = await matching(state, { operationKey: "k" }, { persistedActor });
  assert.deepEqual(restored, {
    operationKey: "k",
    vibe64User: { id: "actor-a", name: "Actor A", role: "owner" }
  });
  assert.deepEqual(seen, [{
    actor: persistedActor,
    context: { renewalId: RENEWAL_ID, sessionId: SESSION_ID, stage: SESSION_RENEWAL_STAGE.OLD_ARCHIVING }
  }]);

  const other = restoreRenewalActorWith(async () => ({ id: "actor-b", name: "Actor B" }));
  await assert.rejects(
    other(state, { operationKey: "k" }, { persistedActor }),
    (error) => {
      assert.equal(error.code, "vibe64_session_renewal_actor_mismatch");
      assert.equal(error.retryable, true);
      assert.match(error.message, /does not match the persisted workflow actor/u);
      return true;
    }
  );
});

function completionFixture({ archived = false, archive, restore } = {}) {
  let record = {
    ...createSessionRenewalState({
      actor: { id: "actor-a", name: "Actor A" },
      operationKey: "renewal:refusals",
      renewalId: RENEWAL_ID,
      sessionId: SESSION_ID
    }),
    approved: createSessionRenewalDraft("Carry on from here."),
    stage: SESSION_RENEWAL_STAGE.SUCCESSOR_SETUP,
    status: SESSION_RENEWAL_STATUS.RUNNING,
    successor: { sessionId: SUCCESSOR_ID }
  };
  const calls = { prepare: 0, restore: [] };
  const runtime = {
    store: {
      async prepareRenewalSessionArchive() {
        calls.prepare += 1;
        return archive();
      },
      async readSessionRenewalStateRecord() {
        return JSON.stringify(record);
      },
      async readStatusForRenewal() {
        return "active";
      },
      async restoreRenewalClosingSession(transition) {
        calls.restore.push(transition);
        if (restore) {
          await restore();
        }
      },
      async runSessionRenewalStateExclusive(_sessionId, operation) {
        return operation();
      },
      async writeSessionRenewalStateRecord(_sessionId, state) {
        record = state;
      }
    }
  };
  const completion = createRenewalCompletion({
    predecessorSession: {},
    prepareArchive: async () => ({ ok: true }),
    project: {},
    renewalAccess: {
      async readInternalSession() {
        return { archived, sessionId: SESSION_ID };
      }
    },
    terminals: {}
  });
  return { calls, completion, read: () => record, runtime };
}

function provingArchive() {
  return { index: { metadata: { renewal_id: RENEWAL_ID, renewed_to: SUCCESSOR_ID } } };
}

test("an archive that proves the renewal link moves the renewal to activating the successor", async () => {
  const context = completionFixture({ archive: provingArchive });
  const state = context.read();

  await context.completion.completeRenewalArchive(context.runtime, state);

  assert.equal(context.read().stage, SESSION_RENEWAL_STAGE.SUCCESSOR_ACTIVATING);
  assert.equal(context.read().status, SESSION_RENEWAL_STATUS.RUNNING);
  assert.deepEqual(context.calls.restore, []);
});

test("a failed archive restores the closing session and returns the renewal to archiving", async () => {
  const context = completionFixture({
    archive() {
      throw new Error("disk full");
    }
  });

  await assert.rejects(
    context.completion.completeRenewalArchive(context.runtime, context.read()),
    /disk full/u
  );

  assert.equal(context.calls.restore.length, 1);
  assert.equal(context.calls.restore[0].renewalId, RENEWAL_ID);
  assert.equal(context.calls.restore[0].sourceSessionId, SESSION_ID);
  assert.equal(context.calls.restore[0].successorSessionId, SUCCESSOR_ID);
  assert.equal(context.read().stage, SESSION_RENEWAL_STAGE.OLD_ARCHIVING);
  assert.equal(context.read().status, SESSION_RENEWAL_STATUS.RUNNING);
});

test("a failed archive whose rollback also fails reports both failures", async () => {
  const context = completionFixture({
    archive() {
      throw new Error("disk full");
    },
    restore() {
      throw new Error("lock lost");
    }
  });

  await assert.rejects(
    context.completion.completeRenewalArchive(context.runtime, context.read()),
    (error) => {
      assert.equal(error.code, "vibe64_session_renewal_archive_rollback_failed");
      assert.equal(error.retryable, true);
      assert.deepEqual(error.details, { archiveError: "disk full", rollbackError: "lock lost" });
      return true;
    }
  );

  assert.equal(context.read().stage, SESSION_RENEWAL_STAGE.SUCCESSOR_SETUP);
});

test("an archive that does not prove the renewal link is refused and rolled back", async () => {
  const context = completionFixture({
    archive: () => ({ index: { metadata: { renewal_id: RENEWAL_ID, renewed_to: "someone-else" } } })
  });

  await assert.rejects(
    context.completion.completeRenewalArchive(context.runtime, context.read()),
    (error) => {
      assert.equal(error.code, "vibe64_session_renewal_archive_invalid");
      assert.equal(error.retryable, false);
      return true;
    }
  );

  assert.equal(context.calls.restore.length, 1);
  assert.equal(context.read().stage, SESSION_RENEWAL_STAGE.OLD_ARCHIVING);
});

test("a predecessor archived before the commit marker is refused without touching the archive", async () => {
  const context = completionFixture({ archive: provingArchive, archived: true });

  await assert.rejects(
    context.completion.completeRenewalArchive(context.runtime, context.read()),
    (error) => {
      assert.equal(error.code, "vibe64_session_renewal_archive_before_commit");
      assert.equal(error.retryable, false);
      return true;
    }
  );

  assert.equal(context.calls.prepare, 0);
  assert.deepEqual(context.calls.restore, []);
});
