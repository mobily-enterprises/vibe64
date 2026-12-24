import assert from "node:assert/strict";
import test from "node:test";

import { runWithProjectRequestContext } from "@local/vibe64-core/server/projectRequestContext";
import { SESSION_UPDATE_TASK_ID } from "@local/vibe64-terminals/server/sessionWorkTasks";
import { createSessionWorkRecovery } from "../../packages/vibe64-sessions/src/server/sessionWorkRecovery.js";
import { trustedAssistantUser } from "../../packages/vibe64-sessions/src/server/trustedAssistantUser.js";

const SESSION = Object.freeze({ sessionId: "session-1", status: "active" });

// One session whose Update record the recovery reads and writes, with what it asked of the terminals and the store.
function recoveryFixture({ updateTask, recoverUpdate = async () => ({}) }) {
  const written = [];
  const metadata = [];
  let prepared = 0;
  const tasks = { [SESSION_UPDATE_TASK_ID]: updateTask };
  const runtime = {
    stateRoot: "/state",
    store: {
      async readBackgroundTask(_sessionId, taskId) { return tasks[taskId] || null; },
      async writeBackgroundTaskEvent(_sessionId, taskId, input) {
        const previous = tasks[taskId] || { events: [], id: taskId };
        if (input.shouldWrite && !input.shouldWrite({ previous })) return previous;
        written.push({ taskId, event: input.event, patch: input.patch });
        tasks[taskId] = { ...previous, ...input.patch, events: [...(previous.events || []), input.event] };
        return tasks[taskId];
      },
      async writeMetadataValue(...entry) { metadata.push(entry); }
    }
  };
  const recovery = createSessionWorkRecovery({
    terminals: { recoverSessionWorkUpdate: recoverUpdate },
    workOperations: { operationId: () => "" },
    workspaceSetup: { async prepareUpdatedWorkspace() { prepared += 1; } }
  });
  return { metadata, prepared: () => prepared, recovery, runtime, tasks, written };
}

test("an interrupted Update whose recovery fails is recorded failed with its code, words and retry flag", async () => {
  const running = { id: SESSION_UPDATE_TASK_ID, operationId: "update-1", stage: "prepared", status: "running" };
  const failure = Object.assign(new Error("The update's checkpoint is gone."), { code: "vibe64_update_checkpoint_missing", retryable: true });
  const fixture = recoveryFixture({ updateTask: running, recoverUpdate: async () => { throw failure; } });

  const recorded = await fixture.recovery.recoverInterruptedUpdate(fixture.runtime, SESSION, running);

  assert.equal(recorded.status, "failed");
  assert.equal(recorded.code, "vibe64_update_checkpoint_missing");
  assert.equal(recorded.error, "The update's checkpoint is gone.");
  assert.equal(recorded.retryable, true);
  assert.deepEqual(fixture.written.map(({ event }) => [event.kind, event.status, event.message]), [
    ["update-recovery-failed", "failed", "The update's checkpoint is gone."]
  ]);
  assert.equal(fixture.prepared(), 0, "a failed recovery prepares no workspace");
  assert.deepEqual(fixture.metadata, []);
  assert.equal(fixture.tasks[SESSION_UPDATE_TASK_ID].status, "failed");
});

test("a failed Update recovery that carries no words is recorded with the generic notice and no retry", async () => {
  const running = { id: SESSION_UPDATE_TASK_ID, operationId: "update-1", status: "running" };
  const fixture = recoveryFixture({ updateTask: running, recoverUpdate: async () => { throw new Error(""); } });

  const recorded = await fixture.recovery.recoverInterruptedUpdate(fixture.runtime, SESSION, running);

  assert.equal(recorded.error, "Interrupted session update needs attention.");
  assert.equal(recorded.retryable, false);
  assert.equal(recorded.code, "");
});

test("a Save supersedes only an Update failure that is newer than it, or one known to be older", async () => {
  const failedUpdate = (updatedAt) => ({ id: SESSION_UPDATE_TASK_ID, operationId: "update-1", status: "failed", code: "conflict", error: "Conflict.", updatedAt });
  const save = (updatedAt, extra = {}) => ({ reconciled: true, saveCommit: "saved-commit", updatedAt, ...extra });
  const resolve = async (task, saveResult, options) => {
    const fixture = recoveryFixture({ updateTask: task });
    const result = await fixture.recovery.resolveSupersededUpdateFailure(fixture.runtime, "session-1", saveResult, options);
    return { fixture, result };
  };

  // A Save that is older than, or as old as, the failure leaves the failure for the person to see.
  for (const saveAt of ["2026-03-01T10:00:00.000Z", "2026-03-01T09:59:59.000Z"]) {
    const { fixture, result } = await resolve(failedUpdate("2026-03-01T10:00:00.000Z"), save(saveAt));
    assert.equal(result.status, "failed", saveAt);
    assert.deepEqual(fixture.written, [], saveAt);
  }
  // Times that cannot be compared never clear a failure.
  for (const [saveAt, updateAt] of [["", "2026-03-01T10:00:00.000Z"], ["2026-03-01T10:00:00.000Z", "not a time"]]) {
    const { fixture, result } = await resolve(failedUpdate(updateAt), save(saveAt));
    assert.equal(result.status, "failed", `${saveAt}/${updateAt}`);
    assert.deepEqual(fixture.written, []);
  }
  // A Save that completed after the failure resolves it and records which commit did.
  const newer = await resolve(failedUpdate("2026-03-01T10:00:00.000Z"), save("2026-03-01T10:00:01.000Z"));
  assert.equal(newer.result.status, "ready");
  assert.equal(newer.result.resolvedBySaveCommit, "saved-commit");
  assert.equal(newer.result.code, "");
  assert.equal(newer.result.error, "");
  assert.deepEqual(newer.fixture.written.map(({ event }) => event.kind), ["update-superseded-by-save"]);
  // The caller that already knows the failure is older does not compare times.
  const known = await resolve(failedUpdate("2026-03-01T10:00:00.000Z"), save("2026-03-01T09:00:00.000Z"), { knownNewer: true });
  assert.equal(known.result.status, "ready");
  assert.deepEqual(known.fixture.written.map(({ event }) => event.kind), ["update-superseded-by-save"]);
});

test("a Save that did not reconcile, or an Update that did not fail, supersedes nothing", async () => {
  const failed = { id: SESSION_UPDATE_TASK_ID, operationId: "update-1", status: "failed", updatedAt: "2026-03-01T10:00:00.000Z" };
  const unreconciled = recoveryFixture({ updateTask: failed });
  assert.equal(
    await unreconciled.recovery.resolveSupersededUpdateFailure(unreconciled.runtime, "session-1", { reconciled: false, updatedAt: "2026-03-01T11:00:00.000Z" }, { knownNewer: true }),
    null
  );
  assert.deepEqual(unreconciled.written, []);

  const ready = { id: SESSION_UPDATE_TASK_ID, operationId: "update-1", status: "ready" };
  const fine = recoveryFixture({ updateTask: ready });
  assert.equal(await fine.recovery.resolveSupersededUpdateFailure(fine.runtime, "session-1", { reconciled: true, updatedAt: "2026-03-01T11:00:00.000Z" }), ready);
  assert.deepEqual(fine.written, []);
});

test("an assistant operation acts for the signed-in person, and for the caller's named person only without a request", async () => {
  const signedIn = { username: "signed-in", role: "member" };
  const named = { username: "named", role: "owner" };

  await runWithProjectRequestContext({ slug: "one", vibe64User: signedIn }, async () => {
    assert.equal(trustedAssistantUser({ vibe64User: named }), signedIn);
    assert.equal(trustedAssistantUser({}), signedIn);
  });
  assert.equal(trustedAssistantUser({ vibe64User: named }), named);
  assert.equal(trustedAssistantUser({}), null);
  // A request with no signed-in person lets an internal caller's named person act.
  await runWithProjectRequestContext({ slug: "one" }, async () => {
    assert.equal(trustedAssistantUser({ vibe64User: named }), named);
  });
});
