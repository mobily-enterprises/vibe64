// A learner's attempt after its reservation: preparing its exercise and the preparation barrier, ending it, Learn
// mode, and the practice session and progress it leaves.

import assert from "node:assert/strict";
import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import { execFile, execFileSync } from "node:child_process";
import fs from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { tryAcquireExclusiveFileLock } from "@jskit-ai/kernel/server/support";
import {
  createInstalledTrainingContent,
  createInstalledTrainingContentWithDrafts
} from "../../packages/vibe64-training/src/server/installedContent.js";
import { createTrainingLearnerState } from "../../packages/vibe64-training/src/server/learnerState.js";
import { silentLogger } from "@jskit-ai/kernel/server/runtime/logger";
import { projectServiceCollaborators } from "./vibe64TestHelpers.js";
import { failCleanupAfterRename, fixture, isolatedEnv, recoveryProcedure, refusedInSetup, treeState } from "./vibe64TrainingLearnerStateTestHelpers.js";

// A preparation waits five seconds for another to finish before it refuses; the tests that expect that refusal wait
// this long instead.
const SHORT_PREPARATION_WAIT_MS = 200;

// The version 2 marker and session the preparation owner gives an attempt's
// practice project (training-<attemptId>; the marker field keeps its name).
async function practiceScope(f, actor, attemptId) {
  const attempt = (await f.state.readState({ actor })).progress.attempts.find(value => value.attemptId === attemptId);
  if (!attempt) throw Object.assign(new Error("This learner has no matching saved attempt."), { code: "VIBE64_TRAINING_ATTEMPT_MISSING" });
  return { projectSlug: attempt.projectSlug, initialSessionId: `training-${attemptId}`, training: { schemaVersion: 2,
    learnerKey: Buffer.from(String(actor.uid ?? actor.username)).toString("base64url"), practiceId: attemptId, pin: attempt.pin,
    exercise: { kind: "bundled", sourcePath: "training/exercises/app" } } };
}

test("preparation explicitly preserves untouched reserved records and saves one exact initial session before effects", async t => {
  const f = await fixture(t);
  const reserved = await f.reserve();
  const original = await treeState(f.systemRoot);
  assert.deepEqual((await f.state.readState({ actor: f.actor })).active.preparation, { phase: "reserved" });
  assert.deepEqual(await treeState(f.systemRoot), original);
  const input = { actor: f.actor, attemptId: reserved.attempt.attemptId, expectedRevision: 1 };
  const prepared = await f.state.beginPreparation(input);
  assert.equal(prepared.revision, 2);
  assert.equal(prepared.replayed, false);
  assert.deepEqual(prepared.attempt.preparation, { phase: "preparing", initialSessionId: `training-${reserved.attempt.attemptId}` });
  assert.deepEqual(prepared.active.preparation, prepared.attempt.preparation);
  assert.deepEqual({ ...prepared.attempt, preparation: reserved.attempt.preparation }, reserved.attempt);
  const fresh = createTrainingLearnerState({ logger: silentLogger, systemRoot: f.systemRoot });
  assert.deepEqual((await fresh.resumeAttempt({ actor: f.actor, attemptId: reserved.attempt.attemptId })).attempt, prepared.attempt);
  const beforeReplay = await treeState(f.systemRoot);
  assert.deepEqual(await fresh.beginPreparation(input), { ...prepared, replayed: true });
  assert.deepEqual(await treeState(f.systemRoot), beforeReplay);
  assert.deepEqual((await fs.readdir(f.systemRoot)).sort(), ["editor-private", "training"]);
  assert.deepEqual((await fs.readdir(path.join(f.systemRoot, "training"))).sort(), [".install-locks", "content"]);
  // The learner's records are in the editor's private state, which no session reads or writes.
  assert.deepEqual(await fs.readdir(path.join(f.systemRoot, "editor-private", "training")), ["learners"]);
});

test("preparation records bounded failures and observed readiness without changing retry identity or overriding newer observations", async t => {
  const f = await fixture(t);
  const reservation = await f.reserve();
  const attemptId = reservation.attempt.attemptId;
  const initialSessionId = `training-${attemptId}`;
  const input = { actor: f.actor, attemptId, initialSessionId, expectedRevision: 1 };
  await assert.rejects(() => f.state.recordPreparationReady(input), error => error.code === "VIBE64_TRAINING_PREPARATION_CONFLICT");
  const begun = await f.state.beginPreparation(input);
  const failedInput = { ...input, expectedRevision: begun.revision, stage: "setup", code: "fixture_setup_failed", message: "Setup failed. Retry the existing session." };
  const failed = await f.state.recordPreparationFailure(failedInput);
  assert.equal(failed.revision, 3);
  assert.deepEqual(failed.attempt.preparation, { phase: "preparing", initialSessionId, failure: { stage: failedInput.stage, code: failedInput.code, message: failedInput.message } });
  const failureTree = await treeState(f.systemRoot);
  assert.deepEqual(await f.state.recordPreparationFailure(failedInput), { ...failed, replayed: true });
  assert.deepEqual(await f.state.beginPreparation(input), { ...failed, replayed: true });
  assert.deepEqual(await treeState(f.systemRoot), failureTree);
  await assert.rejects(() => f.state.recordPreparationReady({ ...input, expectedRevision: 2 }), error => error.code === "VIBE64_TRAINING_STATE_REVISION_CONFLICT");
  const readyInput = { ...input, expectedRevision: 3 };
  const ready = await f.state.recordPreparationReady(readyInput);
  assert.equal(ready.revision, 4);
  assert.equal(ready.attempt.preparation.phase, "ready");
  assert.equal(ready.attempt.preparation.initialSessionId, initialSessionId);
  assert.equal(new Date(ready.attempt.preparation.observedAt).toISOString(), ready.attempt.preparation.observedAt);
  assert.equal(Object.hasOwn(ready.attempt.preparation, "failure"), false);
  const readyTree = await treeState(f.systemRoot);
  assert.deepEqual(await f.state.recordPreparationReady(readyInput), { ...ready, replayed: true });
  assert.deepEqual(await f.state.beginPreparation(input), { ...ready, replayed: true });
  assert.deepEqual(await treeState(f.systemRoot), readyTree);
  const unavailable = await f.state.recordPreparationFailure({ ...failedInput, expectedRevision: 4, stage: "project", code: "fixture_project_missing", message: "The associated project is missing. Ask the owner to inspect it." });
  assert.equal(unavailable.revision, 5);
  assert.equal(unavailable.attempt.preparation.phase, "preparing");
  assert.equal(Object.hasOwn(unavailable.attempt.preparation, "observedAt"), false);
  const beforeLate = await treeState(f.systemRoot);
  await assert.rejects(() => f.state.recordPreparationReady(readyInput), error => error.code === "VIBE64_TRAINING_STATE_REVISION_CONFLICT");
  await assert.rejects(() => f.state.recordPreparationFailure(failedInput), error => error.code === "VIBE64_TRAINING_STATE_REVISION_CONFLICT");
  assert.deepEqual(await treeState(f.systemRoot), beforeLate);
});

test("preparation rejects wrong actor, attempt, session, revision and unsafe failure reports before writes", async t => {
  const f = await fixture(t);
  const reserved = await f.reserve();
  const input = { actor: f.actor, attemptId: reserved.attempt.attemptId, expectedRevision: 1 };
  const initialSessionId = `training-${input.attemptId}`;
  const before = await treeState(f.systemRoot);
  const noIdentity = /Learning state requires a valid identity from the admitted authenticated caller/u;
  const unsaved = /Update preparation for the saved attempt with its current state revision/u;
  const missing = { code: "VIBE64_TRAINING_ATTEMPT_MISSING" };
  for (const [extra, expected] of [[{ actor: {} }, noIdentity], [{ actor: { uid: 7 } }, missing], [{ attemptId: randomUUID() }, missing],
    [{ attemptId: "../session" }, unsaved], [{ expectedRevision: -1 }, unsaved], [{ expectedRevision: 0 }, { code: "VIBE64_TRAINING_STATE_REVISION_CONFLICT" }]]) {
    await assert.rejects(() => f.state.beginPreparation({ ...input, ...extra }), expected, JSON.stringify(extra));
    assert.deepEqual(await treeState(f.systemRoot), before);
  }
  await f.state.beginPreparation(input);
  const preparingTree = await treeState(f.systemRoot);
  for (const session of [undefined, "../session", `training-${randomUUID()}`, `${initialSessionId} `]) {
    await assert.rejects(() => f.state.recordPreparationReady({ ...input, expectedRevision: 2, initialSessionId: session }),
      /Observe preparation for the exact server-reserved initial session/u, String(session));
    assert.deepEqual(await treeState(f.systemRoot), preparingTree);
  }
  const failure = { ...input, initialSessionId, expectedRevision: 2, stage: "setup", code: "setup_failed", message: "Retry setup." };
  const schema = /Schema validation failed/u;
  const unsafe = /Preparation failure must contain a bounded code and a single-line recovery message/u;
  for (const [extra, expected] of [[{ stage: "grading" }, schema], [{ code: "../secret" }, unsafe], [{ code: "x".repeat(65) }, schema],
    [{ message: "x".repeat(513) }, schema], [{ message: " two spaces " }, unsafe], [{ message: "Raw output\nMore output" }, unsafe]]) {
    await assert.rejects(() => f.state.recordPreparationFailure({ ...failure, ...extra }), expected, JSON.stringify(extra));
    assert.deepEqual(await treeState(f.systemRoot), preparingTree);
  }
  const snapshot = path.join(f.systemRoot, "training/content", f.pin.topic.topicId, f.pin.topic.commit);
  await fs.rename(snapshot, `${snapshot}.missing`);
  try {
    const missingTree = await treeState(f.systemRoot);
    await assert.rejects(() => f.state.beginPreparation(input), /Pinned teaching content .* is missing/u);
    await assert.rejects(() => f.state.recordPreparationReady({ ...input, expectedRevision: 2, initialSessionId }), /Pinned teaching content .* is missing/u);
    assert.deepEqual(await treeState(f.systemRoot), missingTree);
  } finally {
    await fs.rename(`${snapshot}.missing`, snapshot);
  }
});

test("interrupted preparation summary publication preserves progress and explicitly reconciles a valid predecessor", async t => {
  const f = await fixture(t);
  const reserved = await f.reserve();
  const input = { actor: f.actor, attemptId: reserved.attempt.attemptId, expectedRevision: 1 };
  const realRename = fs.rename;
  const renameMock = t.mock.method(fs, "rename", async (...args) => {
    if (args[1] === f.paths.active) throw Object.assign(new Error("Fixture preparation summary failure"), { code: "EIO" });
    return realRename(...args);
  });
  syncBuiltinESMExports();
  try {
    await assert.rejects(() => f.state.beginPreparation(input), error => error.code === "VIBE64_TRAINING_ACTIVE_SAVE_UNCONFIRMED" && error.reservationSaved === true && error.attemptId === input.attemptId && error.revision === 2);
  } finally {
    renameMock.mock.restore();
    syncBuiltinESMExports();
  }
  const beforeRead = await treeState(f.systemRoot);
  const state = await f.state.readState({ actor: f.actor });
  assert.equal(state.revision, 2);
  assert.equal(state.activeSummaryCurrent, false);
  assert.equal(state.active.preparation.initialSessionId, `training-${input.attemptId}`);
  assert.deepEqual(await treeState(f.systemRoot), beforeRead);
  const recovered = await f.state.beginPreparation(input);
  assert.equal(recovered.replayed, true);
  assert.equal(recovered.revision, 2);
  assert.deepEqual(JSON.parse(await fs.readFile(f.paths.active, "utf8")), recovered.active);
});

test("preparation progress failures before and after rename retain one identity and truthful unconfirmed status", async t => {
  const f = await fixture(t);
  const reserved = await f.reserve();
  const input = { actor: f.actor, attemptId: reserved.attempt.attemptId, expectedRevision: 1 };
  const realRename = fs.rename;
  const renameMock = t.mock.method(fs, "rename", async (...args) => {
    if (args[1] === f.paths.progress) throw Object.assign(new Error("Fixture preparation progress failure"), { code: "EIO" });
    return realRename(...args);
  });
  syncBuiltinESMExports();
  try {
    await assert.rejects(() => f.state.beginPreparation(input), error => error.code === "VIBE64_TRAINING_PROGRESS_SAVE_UNCONFIRMED" && !error.reservationSaved);
  } finally {
    renameMock.mock.restore();
    syncBuiltinESMExports();
  }
  assert.deepEqual((await f.state.readState({ actor: f.actor })).active.preparation, { phase: "reserved" });
  const cleanupFailure = failCleanupAfterRename(t, f.paths.progress, "Fixture preparation cleanup failure after rename");
  try {
    await assert.rejects(() => f.state.beginPreparation(input), error => error.code === "VIBE64_TRAINING_PROGRESS_SAVE_UNCONFIRMED" && !error.reservationSaved && /may already have succeeded/u.test(error.message));
  } finally {
    cleanupFailure.restore();
  }
  const state = await f.state.readState({ actor: f.actor });
  assert.equal(state.revision, 2);
  assert.equal(state.activeSummaryCurrent, false);
  const retry = await f.state.beginPreparation(input);
  assert.equal(retry.replayed, true);
  assert.equal(retry.attempt.preparation.initialSessionId, `training-${input.attemptId}`);
  assert.equal((await f.state.readState({ actor: f.actor })).activeSummaryCurrent, true);
});

test("preparation refuses malformed records and newer or incompatible summaries without changing files", async t => {
  const f = await fixture(t);
  const reserved = await f.reserve();
  const input = { actor: f.actor, attemptId: reserved.attempt.attemptId, expectedRevision: 1 };
  const reservedProgress = JSON.parse(await fs.readFile(f.paths.progress, "utf8"));
  const initialSessionId = `training-${input.attemptId}`;
  for (const preparation of [
    { phase: "reserved", initialSessionId },
    { phase: "preparing" },
    { phase: "preparing", initialSessionId: `training-${randomUUID()}` },
    { phase: "ready", initialSessionId },
    { phase: "ready", initialSessionId, observedAt: "not-a-date" },
    { phase: "ready", initialSessionId, observedAt: new Date().toISOString(), failure: { stage: "setup", code: "failed", message: "Retry." } },
    { phase: "preparing", initialSessionId, observedAt: new Date().toISOString() }
  ]) {
    await f.write("progress.json", { ...reservedProgress, attempts: [{ ...reservedProgress.attempts[0], preparation }] }, f.paths.root);
    const before = await treeState(f.systemRoot);
    await assert.rejects(() => f.state.readState({ actor: f.actor }), error => error.code === "VIBE64_TRAINING_STATE_INVALID");
    await assert.rejects(() => f.state.beginPreparation(input), error => error.code === "VIBE64_TRAINING_STATE_INVALID");
    assert.deepEqual(await treeState(f.systemRoot), before);
  }
  await f.write("progress.json", reservedProgress, f.paths.root);
  const preparing = await f.state.beginPreparation(input);
  const originalSummary = preparing.active;
  for (const summary of [
    { ...originalSummary, progressRevision: 1, preparation: { phase: "ready", initialSessionId, observedAt: new Date().toISOString() } },
    { ...originalSummary, progressRevision: 1, preparation: { phase: "preparing", initialSessionId, failure: { stage: "setup", code: "failed", message: "Retry." } } },
    { ...originalSummary, progressRevision: 1, preparation: { phase: "preparing", initialSessionId: `training-${randomUUID()}` } },
    { ...originalSummary, progressRevision: 3 },
    { ...originalSummary, preparation: { phase: "reserved" } }
  ]) {
    await f.write("active-lesson.json", summary, f.paths.root);
    const before = await treeState(f.systemRoot);
    await assert.rejects(() => f.state.readState({ actor: f.actor }), error => error.code === "VIBE64_TRAINING_STATE_INVALID");
    await assert.rejects(() => f.state.resumeAttempt({ actor: f.actor, attemptId: input.attemptId }), error => error.code === "VIBE64_TRAINING_STATE_INVALID");
    assert.deepEqual(await treeState(f.systemRoot), before);
  }
  await f.write("active-lesson.json", originalSummary, f.paths.root);
  const ready = await f.state.recordPreparationReady({ ...input, initialSessionId, expectedRevision: 2 });
  await f.write("active-lesson.json", originalSummary, f.paths.root);
  const staleBefore = await treeState(f.systemRoot);
  assert.equal((await f.state.readState({ actor: f.actor })).activeSummaryCurrent, false);
  assert.deepEqual(await treeState(f.systemRoot), staleBefore);
  assert.deepEqual((await f.state.resumeAttempt({ actor: f.actor, attemptId: input.attemptId })).active, ready.active);
  const pending = await f.state.recordPreparationFailure({ ...input, initialSessionId, expectedRevision: 3, stage: "setup", code: "setup_stopped", message: "Setup is unavailable. Retry it." });
  await f.write("active-lesson.json", ready.active, f.paths.root);
  assert.equal((await f.state.readState({ actor: f.actor })).activeSummaryCurrent, false);
  assert.deepEqual((await f.state.resumeAttempt({ actor: f.actor, attemptId: input.attemptId })).active, pending.active);
});

test("preparation uses the persistent cross-process user lock and refuses revision overflow", async t => {
  const f = await fixture(t);
  const reserved = await f.reserve();
  const input = { actor: f.actor, attemptId: reserved.attempt.attemptId, expectedRevision: 1 };
  const inode = (await fs.lstat(f.paths.lock)).ino;
  const release = await tryAcquireExclusiveFileLock(f.paths.lock);
  const before = await treeState(f.systemRoot);
  try {
    const script = 'import { createTrainingLearnerState } from "@local/vibe64-training/server/learner-state";\nimport { silentLogger } from "@jskit-ai/kernel/server/runtime/logger";\nconst state = createTrainingLearnerState({systemRoot:process.env.FIXTURE_SYSTEM_ROOT,logger:silentLogger});\ntry { await state.beginPreparation({actor:{uid:42},attemptId:process.env.FIXTURE_ATTEMPT_ID,expectedRevision:1}); process.exitCode=2; } catch(error) { if(error.code !== "VIBE64_TRAINING_STATE_BUSY" || error.statusCode !== 409) throw error; }\n';
    await promisify(execFile)(process.execPath, ["--input-type=module", "-e", script], { cwd: fileURLToPath(new URL("../../", import.meta.url)), env: isolatedEnv({ HOME: f.root, FIXTURE_SYSTEM_ROOT: f.systemRoot, FIXTURE_ATTEMPT_ID: input.attemptId }) });
    await assert.rejects(() => f.state.beginPreparation(input), error => error.code === "VIBE64_TRAINING_STATE_BUSY");
    assert.deepEqual(await treeState(f.systemRoot), before);
  } finally {
    await release();
  }
  assert.equal((await fs.lstat(f.paths.lock)).ino, inode);
  const progress = JSON.parse(await fs.readFile(f.paths.progress, "utf8"));
  progress.revision = Number.MAX_SAFE_INTEGER;
  await f.write("progress.json", progress, f.paths.root);
  const overflowBefore = await treeState(f.systemRoot);
  // The last revision is a refusal the learner reads (its code, 409 and what was not written), never a hidden 500.
  await assert.rejects(() => f.state.beginPreparation({ ...input, expectedRevision: Number.MAX_SAFE_INTEGER }), {
    code: "VIBE64_TRAINING_STATE_REVISION_LIMIT", statusCode: 409,
    message: "Learning state reached its revision limit. No preparation change was written."
  });
  assert.deepEqual(await treeState(f.systemRoot), overflowBefore);
});

test("preparation recovers newer ready progress after the wall clock moves backward and summaries fail", async t => {
  const f = await fixture(t);
  const reserved = await f.reserve();
  const input = { actor: f.actor, attemptId: reserved.attempt.attemptId, expectedRevision: 1 };
  const begun = await f.state.beginPreparation(input);
  const initialSessionId = begun.attempt.preparation.initialSessionId;
  const RealDate = globalThis.Date;
  let observationTime = "2031-10-06T10:00:00.000Z";
  // Simulate only the admitted caller's recorded observation time; this does not
  // establish live application readiness or run any project/session effects.
  globalThis.Date = class extends RealDate {
    constructor(...args) {
      super(...(args.length ? args : [observationTime]));
    }
  };
  let renameMock;
  try {
    const firstReady = await f.state.recordPreparationReady({ ...input, initialSessionId, expectedRevision: 2 });
    assert.equal(firstReady.attempt.preparation.observedAt, observationTime);
    const realRename = fs.rename;
    renameMock = t.mock.method(fs, "rename", async (...args) => {
      if (args[1] === f.paths.active) {
        throw Object.assign(new Error("Fixture summary unavailable through failure and recovery"), { code: "EIO" });
      }
      return realRename(...args);
    });
    syncBuiltinESMExports();
    await assert.rejects(() => f.state.recordPreparationFailure({ ...input, initialSessionId, expectedRevision: 3,
      stage: "setup", code: "setup_stopped", message: "Setup stopped. Retry the existing session." }),
    error => error.code === "VIBE64_TRAINING_ACTIVE_SAVE_UNCONFIRMED" && error.reservationSaved === true && error.revision === 4);
    observationTime = "2030-10-06T10:00:00.000Z";
    await assert.rejects(() => f.state.recordPreparationReady({ ...input, initialSessionId, expectedRevision: 4 }),
      error => error.code === "VIBE64_TRAINING_ACTIVE_SAVE_UNCONFIRMED" && error.reservationSaved === true && error.revision === 5);
    assert.deepEqual(JSON.parse(await fs.readFile(f.paths.active, "utf8")), firstReady.active);
  } finally {
    globalThis.Date = RealDate;
    if (renameMock) {
      renameMock.mock.restore();
      syncBuiltinESMExports();
    }
  }
  const beforeRead = await treeState(f.systemRoot);
  const fresh = createTrainingLearnerState({ logger: silentLogger, systemRoot: f.systemRoot });
  const state = await fresh.readState({ actor: f.actor });
  assert.equal(state.revision, 5);
  assert.equal(state.activeSummaryCurrent, false);
  assert.deepEqual(state.active.preparation, { phase: "ready", initialSessionId, observedAt: "2030-10-06T10:00:00.000Z" });
  assert.deepEqual(await treeState(f.systemRoot), beforeRead);
  const resumed = await fresh.resumeAttempt({ actor: f.actor, attemptId: input.attemptId });
  assert.equal(resumed.revision, 5);
  assert.equal(resumed.attempt.attemptId, input.attemptId);
  assert.equal(resumed.attempt.projectSlug, reserved.attempt.projectSlug);
  assert.deepEqual(resumed.attempt.pin, reserved.attempt.pin);
  assert.deepEqual(resumed.active, state.active);
  assert.deepEqual(JSON.parse(await fs.readFile(f.paths.active, "utf8")), resumed.active);
  assert.equal((await fresh.readState({ actor: f.actor })).activeSummaryCurrent, true);
});

test("preparation recovery rejects impossible one-revision predecessors and accepts actual two-revision transitions", async t => {
  for (const transition of ["reserved-ready", "reserved-failure", "ready-ready"]) {
    const f = await fixture(t);
    const reserved = await f.reserve();
    const input = { actor: f.actor, attemptId: reserved.attempt.attemptId, expectedRevision: 1 };
    const begun = await f.state.beginPreparation(input);
    const initialSessionId = begun.attempt.preparation.initialSessionId;
    let predecessor = reserved.active;
    let current;
    const failureInput = { ...input, initialSessionId, stage: "setup", code: "setup_stopped", message: "Retry the existing session." };
    if (transition === "reserved-failure") {
      current = await f.state.recordPreparationFailure({ ...failureInput, expectedRevision: 2 });
    } else if (transition === "reserved-ready") {
      current = await f.state.recordPreparationReady({ ...input, initialSessionId, expectedRevision: 2 });
    } else {
      const RealDate = globalThis.Date;
      let observationTime = "2031-10-06T10:00:00.000Z";
      // Simulate observation times only, without claiming a live app is ready.
      globalThis.Date = class extends RealDate {
        constructor(...args) {
          super(...(args.length ? args : [observationTime]));
        }
      };
      try {
        const firstReady = await f.state.recordPreparationReady({ ...input, initialSessionId, expectedRevision: 2 });
        predecessor = firstReady.active;
        await f.state.recordPreparationFailure({ ...failureInput, expectedRevision: 3 });
        observationTime = "2030-10-06T10:00:00.000Z";
        current = await f.state.recordPreparationReady({ ...input, initialSessionId, expectedRevision: 4 });
        assert.notEqual(current.active.preparation.observedAt, predecessor.preparation.observedAt);
      } finally {
        globalThis.Date = RealDate;
      }
    }
    assert.equal(current.revision - predecessor.progressRevision, 2, transition);
    await f.write("active-lesson.json", { ...predecessor, progressRevision: current.revision - 1 }, f.paths.root);
    const impossibleBefore = await treeState(f.systemRoot);
    await assert.rejects(() => f.state.readState({ actor: f.actor }),
      error => error.code === "VIBE64_TRAINING_STATE_INVALID", transition);
    await assert.rejects(() => f.state.resumeAttempt({ actor: f.actor, attemptId: input.attemptId }),
      error => error.code === "VIBE64_TRAINING_STATE_INVALID", transition);
    assert.deepEqual(await treeState(f.systemRoot), impossibleBefore, transition);

    await f.write("active-lesson.json", predecessor, f.paths.root);
    const genuineBefore = await treeState(f.systemRoot);
    const recovered = await f.state.readState({ actor: f.actor });
    assert.equal(recovered.activeSummaryCurrent, false, transition);
    assert.equal(recovered.revision, current.revision, transition);
    assert.deepEqual(recovered.active, current.active, transition);
    assert.deepEqual(await treeState(f.systemRoot), genuineBefore, transition);
    const resumed = await f.state.resumeAttempt({ actor: f.actor, attemptId: input.attemptId });
    assert.deepEqual(resumed.active, current.active, transition);
    assert.deepEqual(JSON.parse(await fs.readFile(f.paths.active, "utf8")), current.active, transition);
    assert.equal((await f.state.readState({ actor: f.actor })).activeSummaryCurrent, true, transition);
    if (transition === "ready-ready") {
      const alias = await f.reserve({ requestId: "ready-alias", expectedRevision: current.revision });
      assert.equal(alias.revision - current.revision, 1);
      assert.deepEqual(alias.active.preparation, current.active.preparation);
      await f.write("active-lesson.json", current.active, f.paths.root);
      const aliasBefore = await treeState(f.systemRoot);
      const aliasRead = await f.state.readState({ actor: f.actor });
      assert.equal(aliasRead.activeSummaryCurrent, false);
      assert.deepEqual(aliasRead.active, alias.active);
      assert.deepEqual(await treeState(f.systemRoot), aliasBefore);
      assert.deepEqual((await f.state.resumeAttempt({ actor: f.actor, attemptId: input.attemptId })).active, alias.active);
    }
  }
});

test("preparation exclusion admits only a saved exact actor-owned attempt and pin before creating its lock", async t => {
  const f = await fixture(t);
  let called = false;
  const operation = () => { called = true; };
  const absentBefore = await treeState(f.systemRoot);
  await assert.rejects(() => f.state.runPreparationExclusive({ actor: f.actor, attemptId: randomUUID() }, operation),
    error => error.code === "VIBE64_TRAINING_ATTEMPT_MISSING" && error.statusCode === 404);
  assert.deepEqual(await treeState(f.systemRoot), absentBefore);
  const reserved = await f.reserve();
  const input = { actor: f.actor, attemptId: reserved.attempt.attemptId };
  const before = await treeState(f.systemRoot);
  for (const [change, expected] of [[{ actor: {} }, /Learning state requires a valid identity from the admitted authenticated caller/u],
    [{ actor: { uid: 43 } }, { code: "VIBE64_TRAINING_ATTEMPT_MISSING" }], [{ attemptId: randomUUID() }, { code: "VIBE64_TRAINING_ATTEMPT_MISSING" }],
    [{ attemptId: "../attempt" }, /Run preparation for the saved attempt with an admitted server operation/u]]) {
    await assert.rejects(() => f.state.runPreparationExclusive({ ...input, ...change }, operation), expected, JSON.stringify(change));
    assert.deepEqual(await treeState(f.systemRoot), before);
  }
  await assert.rejects(() => f.state.runPreparationExclusive(input, null), /admitted server operation/u);
  assert.deepEqual(await treeState(f.systemRoot), before);
  assert.equal(called, false);
  await assert.rejects(() => fs.lstat(path.join(f.paths.root, "preparation.lock")), { code: "ENOENT" });
  const snapshot = path.join(f.systemRoot, "training/content", f.pin.topic.topicId, f.pin.topic.commit);
  await fs.rename(snapshot, `${snapshot}-retained`);
  try {
    const missingBefore = await treeState(f.systemRoot);
    await assert.rejects(() => f.state.runPreparationExclusive(input, operation),
      error => error.code === "VIBE64_TRAINING_CONTENT_MISSING");
    assert.deepEqual(await treeState(f.systemRoot), missingBefore);
    assert.equal(called, false);
  } finally {
    await fs.rename(`${snapshot}-retained`, snapshot);
  }
  const exerciseFile = path.join(snapshot, "files/training/exercises/app/server.mjs");
  const savedBytes = await fs.readFile(exerciseFile);
  await fs.writeFile(exerciseFile, "Changed installed exercise bytes");
  try {
    const corruptBefore = await treeState(f.systemRoot);
    await assert.rejects(() => f.state.runPreparationExclusive(input, operation),
      error => error.code === "VIBE64_TRAINING_CONTENT_INVALID");
    assert.deepEqual(await treeState(f.systemRoot), corruptBefore);
    assert.equal(called, false);
  } finally {
    await fs.writeFile(exerciseFile, savedBytes);
  }
});

test("preparation exclusion spans an operation while original typed state writes and read-only projections remain usable", async t => {
  const f = await fixture(t);
  const reserved = await f.reserve();
  const input = { actor: f.actor, attemptId: reserved.attempt.attemptId };
  const entered = Promise.withResolvers();
  const finish = Promise.withResolvers();
  const holder = f.state.runPreparationExclusive(input, async () => {
    const resumed = await f.state.resumeAttempt(input);
    const begun = await f.state.beginPreparation({ ...input, expectedRevision: resumed.revision });
    entered.resolve(begun);
    await finish.promise;
    const failed = await f.state.recordPreparationFailure({ ...input,
      initialSessionId: begun.attempt.preparation.initialSessionId, expectedRevision: begun.revision,
      stage: "setup", code: "observed_failure", message: "Retry the same setup." });
    return f.state.recordPreparationReady({ ...input,
      initialSessionId: begun.attempt.preparation.initialSessionId, expectedRevision: failed.revision });
  });
  let result;
  try {
    const begun = await Promise.race([entered.promise, holder]);
    assert.equal(begun.attempt.preparation.initialSessionId, `training-${input.attemptId}`);
    const beforeRead = await treeState(f.systemRoot);
    assert.deepEqual((await f.state.readState({ actor: f.actor })).active, begun.active);
    assert.deepEqual(await treeState(f.systemRoot), beforeRead);
    assert.deepEqual((await f.state.resumeAttempt(input)).attempt, begun.attempt);
  } finally {
    finish.resolve();
    result = await holder;
  }
  assert.equal(result.revision, 4);
  assert.equal(result.attempt.preparation.phase, "ready");
  assert.equal((await f.state.readState({ actor: f.actor })).activeSummaryCurrent, true);
  assert.deepEqual((await fs.readdir(f.paths.root)).sort(), ["active-lesson.json", "preparation.lock", "progress.json", "state.lock"]);
});

test("preparation exclusion uses a persistent cross-process lock without serializing different learners", async t => {
  const f = await fixture(t, { preparationBusyWaitMs: SHORT_PREPARATION_WAIT_MS });
  const reserved = await f.reserve();
  const otherActor = { uid: 43 };
  const other = await f.reserve({ actor: otherActor });
  const input = { actor: f.actor, attemptId: reserved.attempt.attemptId };
  const otherInput = { actor: otherActor, attemptId: other.attempt.attemptId };
  const fresh = createTrainingLearnerState({ logger: silentLogger, systemRoot: f.systemRoot, preparationBusyWaitMs: SHORT_PREPARATION_WAIT_MS });
  await f.state.runPreparationExclusive(input, () => null);
  await f.state.runPreparationExclusive(otherInput, () => null);
  const lock = path.join(f.paths.root, "preparation.lock");
  const inode = (await fs.lstat(lock)).ino;
  const entered = Promise.withResolvers();
  const finish = Promise.withResolvers();
  const holder = f.state.runPreparationExclusive(input, async () => {
    entered.resolve();
    await finish.promise;
    return "held result";
  });
  try {
    await Promise.race([entered.promise, holder]);
    const before = await treeState(f.systemRoot);
    const script = 'import { createTrainingLearnerState } from "@local/vibe64-training/server/learner-state";\nimport { silentLogger } from "@jskit-ai/kernel/server/runtime/logger";\nconst state=createTrainingLearnerState({systemRoot:process.env.FIXTURE_SYSTEM_ROOT,logger:silentLogger,preparationBusyWaitMs:Number(process.env.FIXTURE_BUSY_WAIT_MS)});\ntry { await state.runPreparationExclusive({actor:{uid:42},attemptId:process.env.FIXTURE_ATTEMPT_ID},()=>{throw new Error("Competing preparation entered.");}); process.exitCode=2; } catch(error) { if(error.code!=="VIBE64_TRAINING_PREPARATION_BUSY" || error.statusCode!==409) throw error; }\n';
    await promisify(execFile)(process.execPath, ["--input-type=module", "-e", script], {
      cwd: fileURLToPath(new URL("../../", import.meta.url)),
      env: isolatedEnv({ HOME: f.root, FIXTURE_SYSTEM_ROOT: f.systemRoot, FIXTURE_ATTEMPT_ID: input.attemptId, FIXTURE_BUSY_WAIT_MS: String(SHORT_PREPARATION_WAIT_MS) })
    });
    let competingCalled = false;
    await assert.rejects(() => fresh.runPreparationExclusive(input, () => { competingCalled = true; }),
      error => error.code === "VIBE64_TRAINING_PREPARATION_BUSY" && error.statusCode === 409);
    assert.equal(competingCalled, false);
    assert.equal(await fresh.runPreparationExclusive(otherInput, () => "other learner"), "other learner");
    assert.deepEqual(await treeState(f.systemRoot), before);
  } finally {
    finish.resolve();
    assert.equal(await holder, "held result");
  }
  assert.equal(await fresh.runPreparationExclusive(input, () => "retry"), "retry");
  assert.equal((await fs.lstat(lock)).ino, inode);
});

test("preparation exclusion waits for a short holder instead of refusing a concurrent browser receipt", async t => {
  const f = await fixture(t);
  const reserved = await f.reserve();
  const input = { actor: f.actor, attemptId: reserved.attempt.attemptId };
  const entered = Promise.withResolvers();
  const order = [];
  // The receipt's timers are its waits for the barrier's next try, the exclusion's only timer: the first says it met
  // the held barrier and waits instead of refusing.
  const receiptScope = new AsyncLocalStorage();
  const receiptWaits = Promise.withResolvers();
  const realSetTimeout = globalThis.setTimeout;
  t.mock.method(globalThis, "setTimeout", (callback, ms, ...rest) => {
    if (receiptScope.getStore()) receiptWaits.resolve();
    return realSetTimeout(callback, ms, ...rest);
  });
  // A receipt that ends without waiting lets the holder go too, so the test fails on its answer.
  const receiptEnded = Promise.withResolvers();
  // A Preview output start holds the barrier while a presentation ACK arrives, until the receipt has met it.
  const holder = f.state.runPreparationExclusive(input, async () => {
    entered.resolve();
    await Promise.race([receiptWaits.promise, receiptEnded.promise]);
    order.push("holder");
  });
  await entered.promise;
  const started = Date.now();
  const receipt = receiptScope.run(true, () => f.state.runPreparationExclusive(input, () => { order.push("receipt"); return "receipt"; }));
  void receipt.finally(receiptEnded.resolve).catch(() => {});
  assert.equal(await receipt, "receipt");
  await holder;
  assert.deepEqual(order, ["holder", "receipt"]);
  assert.ok(Date.now() - started < 5000);
});

test("preparation exclusion preserves callback results and errors and releases after nested or short-state contention", async t => {
  const f = await fixture(t, { preparationBusyWaitMs: SHORT_PREPARATION_WAIT_MS });
  const reserved = await f.reserve();
  const input = { actor: f.actor, attemptId: reserved.attempt.attemptId };
  const original = await f.state.readState({ actor: f.actor });
  const observedError = new Error("Original owner effect failed.");
  await assert.rejects(() => f.state.runPreparationExclusive(input, () => { throw observedError; }),
    error => error === observedError);
  assert.deepEqual(await f.state.readState({ actor: f.actor }), original);
  const inode = (await fs.lstat(path.join(f.paths.root, "preparation.lock"))).ino;
  const value = { existingOwnerResult: true };
  assert.equal(await f.state.runPreparationExclusive(input, async () => {
    await assert.rejects(() => f.state.runPreparationExclusive(input, () => null),
      error => error.code === "VIBE64_TRAINING_PREPARATION_BUSY" && error.statusCode === 409);
    return value;
  }), value);
  const release = await tryAcquireExclusiveFileLock(f.paths.lock);
  try {
    await assert.rejects(() => f.state.runPreparationExclusive(input, () => f.state.beginPreparation({ ...input, expectedRevision: 1 })),
      error => error.code === "VIBE64_TRAINING_STATE_BUSY" && error.statusCode === 409);
    assert.deepEqual(await f.state.readState({ actor: f.actor }), original);
  } finally {
    await release();
  }
  const begun = await f.state.runPreparationExclusive(input,
    () => f.state.beginPreparation({ ...input, expectedRevision: 1 }));
  assert.equal(begun.attempt.preparation.initialSessionId, `training-${input.attemptId}`);
  assert.equal((await fs.lstat(path.join(f.paths.root, "preparation.lock"))).ino, inode);
});

test("optional preparation lock evidence is validated without read-time creation, alias repair or callback effects", async t => {
  const f = await fixture(t);
  const reserved = await f.reserve();
  const input = { actor: f.actor, attemptId: reserved.attempt.attemptId };
  const lock = path.join(f.paths.root, "preparation.lock");
  const before = await treeState(f.systemRoot);
  await f.state.readState({ actor: f.actor });
  assert.deepEqual(await treeState(f.systemRoot), before);
  await assert.rejects(() => fs.lstat(lock), { code: "ENOENT" });
  await f.state.runPreparationExclusive(input, () => null);
  for (const kind of ["symlink", "directory", "hardlink", "data"]) {
    const retained = `${lock}-retained`;
    if (kind === "symlink" || kind === "directory") {
      await fs.rename(lock, retained);
      if (kind === "symlink") await fs.symlink(path.basename(retained), lock);
      else await fs.mkdir(lock);
    } else if (kind === "hardlink") {
      await fs.link(lock, retained);
    } else {
      await fs.writeFile(lock, "Unexplained preparation lock evidence");
    }
    try {
      const invalidBefore = await treeState(f.systemRoot);
      let called = false;
      await assert.rejects(() => f.state.readState({ actor: f.actor }), error => error.code === "VIBE64_TRAINING_STATE_INVALID");
      await assert.rejects(() => f.state.runPreparationExclusive(input, () => { called = true; }),
        error => error.code === "VIBE64_TRAINING_STATE_INVALID");
      assert.equal(called, false);
      assert.deepEqual(await treeState(f.systemRoot), invalidBefore);
    } finally {
      if (kind === "symlink" || kind === "directory") {
        await fs.rm(lock, { recursive: true });
        await fs.rename(retained, lock);
      } else if (kind === "hardlink") {
        await fs.rm(retained);
      } else {
        await fs.writeFile(lock, "");
      }
    }
  }
  const retryBefore = await treeState(f.systemRoot);
  await f.state.runPreparationExclusive(input, () => null);
  assert.deepEqual(await treeState(f.systemRoot), retryBefore);
});

test("documented stopped-writer procedure detects real preparation lock contention between state writes", async t => {
  const f = await fixture(t);
  const reserved = await f.reserve();
  const input = { actor: f.actor, attemptId: reserved.attempt.attemptId };
  await f.state.runPreparationExclusive(input, () => null);
  const procedure = await recoveryProcedure(f);
  const checkpoint = await procedure.copy();
  const entered = Promise.withResolvers();
  const finish = Promise.withResolvers();
  const holder = f.state.runPreparationExclusive(input, async () => {
    entered.resolve();
    await finish.promise;
  });
  try {
    await Promise.race([entered.promise, holder]);
    const before = await treeState(f.systemRoot);
    const backupsBefore = await treeState(procedure.backupRoot);
    await assert.rejects(() => procedure.copy(), refusedInSetup);
    await assert.rejects(() => procedure.restore(checkpoint), refusedInSetup);
    assert.deepEqual(await treeState(f.systemRoot), before);
    assert.deepEqual(await treeState(procedure.backupRoot), backupsBefore);
  } finally {
    finish.resolve();
    await holder;
  }
  const result = await procedure.run([procedure.setup, procedure.stage, procedure.validate], { checkpoint });
  assert.match(result.stdout, /Reservation records and installed pins validated/u);
});

test("explicit end retains the pinned attempt and fresh reserve creates new project/session identities without resurrecting replays", async t => {
  const f = await fixture(t);
  const reserved = await f.reserve();
  const attemptId = reserved.attempt.attemptId;
  const prepared = await f.state.beginPreparation({ actor: f.actor, attemptId, expectedRevision: reserved.revision });
  const previous = await f.state.readState({ actor: f.actor });
  const attempt = previous.progress.attempts[0];
  const input = { actor: f.actor, attemptId, requestId: "end-first", expectedRevision: previous.revision, reason: "archived" };
  const ended = await f.state.runPreparationExclusive(input, () => f.state.endAttempt(input));
  assert.equal(ended.replayed, false);
  assert.equal(ended.active, null);
  assert.deepEqual(ended.attempt, { ...attempt, ended: { requestId: "end-first", revision: previous.revision + 1, reason: "archived" } });
  assert.deepEqual(JSON.parse(await fs.readFile(f.paths.active, "utf8")), {
    schemaVersion: 1, learnerId: "42", progressRevision: ended.revision, attemptId: null
  });
  await assert.rejects(() => fs.lstat(path.join(f.systemRoot, "projects")), { code: "ENOENT" });
  const next = await f.reserve({ requestId: "new-exercise", expectedRevision: ended.revision });
  assert.notEqual(next.attempt.attemptId, attemptId);
  assert.notEqual(next.attempt.projectSlug, attempt.projectSlug);
  const nextPrepared = await f.state.beginPreparation({ actor: f.actor, attemptId: next.attempt.attemptId, expectedRevision: next.revision });
  assert.notEqual(nextPrepared.attempt.preparation.initialSessionId, prepared.attempt.preparation.initialSessionId);
  const current = await f.state.readState({ actor: f.actor });
  assert.deepEqual(current.progress.attempts[0], ended.attempt);
  const before = await treeState(f.systemRoot);
  assert.deepEqual(await f.state.endAttempt({ ...input, expectedRevision: 0 }), {
    revision: current.revision, attempt: ended.attempt, active: current.active, replayed: true
  });
  assert.equal((await f.reserve()).attempt.attemptId, attemptId);
  assert.equal((await f.reserve()).attempt.ended.reason, "archived");
  await assert.rejects(() => f.state.endAttempt({ ...input, reason: "deleted" }), error => error.code === "VIBE64_TRAINING_END_REQUEST_CONFLICT");
  await assert.rejects(() => f.state.endAttempt({ ...input, attemptId: next.attempt.attemptId }), error => error.code === "VIBE64_TRAINING_END_REQUEST_CONFLICT");
  await assert.rejects(() => f.reserve({ requestId: "end-first" }), error => error.code === "VIBE64_TRAINING_REQUEST_ENDED_ATTEMPT");
  for (const operation of [
    () => f.state.resumeAttempt(input),
    () => f.state.beginPreparation({ ...input, expectedRevision: current.revision }),
    () => f.state.runPreparationExclusive(input, () => assert.fail("Ended attempt must not admit project effects."))
  ]) await assert.rejects(operation, error => error.code === "VIBE64_TRAINING_ATTEMPT_MISSING");
  assert.deepEqual(await treeState(f.systemRoot), before);
});

test("Learn mode is a saved per-learner flag and switching it never ends or changes the lesson in progress", async t => {
  const f = await fixture(t);
  const develop = { on: false, currentAttemptId: "", lessonCode: "", lessonTitle: "", lessonStage: "", practiceSlug: "" };
  assert.deepEqual(await f.state.readLearningMode({ actor: f.actor }), develop, "absent means Develop");
  await assert.rejects(() => fs.lstat(f.paths.root), { code: "ENOENT" }, "reading creates nothing");
  assert.deepEqual(await f.state.setLearningMode({ actor: f.actor, on: true }), { ...develop, on: true }, "Learn mode with no lesson is normal");
  assert.deepEqual(JSON.parse(await fs.readFile(f.paths.mode, "utf8")), { schemaVersion: 2, learnerId: "42", on: true });
  assert.equal((await fs.lstat(f.paths.mode)).mode & 0o777, 0o600);
  const first = await f.reserve();
  const attemptId = first.attempt.attemptId;
  assert.deepEqual(await f.state.readLearningMode({ actor: f.actor }),
    { on: true, currentAttemptId: attemptId, lessonCode: "INTRO-01", lessonTitle: "", lessonStage: "", practiceSlug: "" }, "no practice project before preparation");
  const prepared = await f.state.beginPreparation({ actor: f.actor, attemptId, expectedRevision: first.revision });
  const learn = { on: true, currentAttemptId: attemptId, lessonCode: "INTRO-01", lessonTitle: "Try the practice app", lessonStage: "", practiceSlug: first.attempt.projectSlug };
  assert.deepEqual(await f.state.readLearningMode({ actor: f.actor, includeTitle: true }), learn);
  assert.deepEqual(await f.state.activeAttemptForProject({ actor: f.actor, attemptId }), prepared.attempt);
  const progress = await fs.readFile(f.paths.progress);
  assert.deepEqual(await f.state.setLearningMode({ actor: f.actor, on: false }), { ...learn, on: false }, "the paused lesson stays current");
  assert.deepEqual(await fs.readFile(f.paths.progress), progress, "switching to Develop never ends the lesson");
  assert.deepEqual(await f.state.activeAttemptForProject({ actor: f.actor, attemptId }), prepared.attempt);
  assert.deepEqual(await f.state.setLearningMode({ actor: f.actor, on: true }), learn);
  assert.deepEqual(await f.state.readLearningMode({ actor: { uid: 43 } }), develop, "each learner has their own mode");
  for (const on of [undefined, "true", 1]) {
    await assert.rejects(() => f.state.setLearningMode({ actor: f.actor, on }), { code: "VIBE64_TRAINING_MODE_INVALID", statusCode: 400 });
  }
  for (const invalid of [{ schemaVersion: 2, learnerId: "43", on: true }, { schemaVersion: 2, learnerId: "42", on: "yes" },
    { schemaVersion: 2, learnerId: "42", on: true, currentAttemptId: attemptId }, { schemaVersion: 1, learnerId: "42", on: true }]) {
    await f.write("learning-mode.json", invalid, f.paths.root);
    await assert.rejects(() => f.state.readLearningMode({ actor: f.actor }), { code: "VIBE64_TRAINING_MODE_STATE_INVALID" });
  }
  await f.state.setLearningMode({ actor: f.actor, on: true });
  await f.state.endAttempt({ actor: f.actor, attemptId, requestId: "archive-1", expectedRevision: prepared.revision, reason: "archived" });
  assert.deepEqual(await f.state.readLearningMode({ actor: f.actor }), { ...develop, on: true }, "ending the lesson leaves Learn mode on");
  assert.equal(await f.state.activeAttemptForProject({ actor: f.actor, attemptId }), null);
  await assert.rejects(() => f.state.activeAttemptForProject({ actor: f.actor, attemptId: "../attempt" }), /exact attempt/u);
});

test("attempt end refuses malformed, other-actor and stale admissions and composes with the original preparation exclusion", async t => {
  const f = await fixture(t, { preparationBusyWaitMs: SHORT_PREPARATION_WAIT_MS });
  const reserved = await f.reserve();
  const input = { actor: f.actor, attemptId: reserved.attempt.attemptId, requestId: "end-1", expectedRevision: 1, reason: "deleted" };
  const before = await treeState(f.systemRoot);
  await assert.rejects(() => f.state.endAttempt({ ...input, actor: undefined }), /Learning state requires an actor supplied by the admitted authenticated caller/u);
  for (const change of [{ attemptId: "caller" }, { requestId: " " }, { expectedRevision: -1 }, { reason: "delete" },
    { reason: "left" }, { reason: "discard" }, { reason: "restart" }]) {
    await assert.rejects(() => f.state.endAttempt({ ...input, ...change }),
      /End the exact saved attempt with a stable request ID, current revision and an explicit finished, archived or deleted reason/u, JSON.stringify(change));
  }
  await assert.rejects(() => f.state.endAttempt({ ...input, expectedRevision: 0 }), error => error.code === "VIBE64_TRAINING_STATE_REVISION_CONFLICT");
  assert.deepEqual(await treeState(f.systemRoot), before);
  const entered = Promise.withResolvers();
  const finish = Promise.withResolvers();
  const holder = f.state.runPreparationExclusive(input, async () => {
    entered.resolve();
    await finish.promise;
    // This represents the admitted host cut line, not a claim that native
    // Stop/archive/delete ran. It invokes the real typed store under the lock.
    return f.state.endAttempt(input);
  });
  try {
    await Promise.race([entered.promise, holder]);
    await assert.rejects(() => f.state.runPreparationExclusive(input, () => assert.fail("Competing lifecycle entered.")),
      error => error.code === "VIBE64_TRAINING_PREPARATION_BUSY");
    assert.equal((await f.state.readState({ actor: f.actor })).active.attemptId, input.attemptId);
  } finally { finish.resolve(); await holder; }
  assert.equal((await f.state.readState({ actor: f.actor })).active, null);
  const fresh = await f.reserve({ actor: { uid: 43 }, requestId: "other-person", expectedRevision: 0 });
  const otherBefore = await treeState(f.systemRoot);
  await assert.rejects(() => f.state.endAttempt({ ...input, actor: { uid: 43 }, expectedRevision: fresh.revision }),
    error => error.code === "VIBE64_TRAINING_ATTEMPT_MISSING");
  assert.deepEqual(await treeState(f.systemRoot), otherBefore);
});

test("interrupted end and new-start summary publication retain real history and reconcile only on explicit replay", async t => {
  const f = await fixture(t);
  const reserved = await f.reserve();
  const input = { actor: f.actor, attemptId: reserved.attempt.attemptId, requestId: "retire-1", expectedRevision: 1, reason: "deleted" };
  const realRename = fs.rename;
  const mock = t.mock.method(fs, "rename", async (...args) => {
    if (args[1] === f.paths.active) throw Object.assign(new Error("Summary publication interrupted"), { code: "EIO" });
    return realRename(...args);
  });
  syncBuiltinESMExports();
  let next;
  try {
    await assert.rejects(() => f.state.endAttempt(input), error => error.code === "VIBE64_TRAINING_END_SUMMARY_SAVE_UNCONFIRMED" &&
      error.attemptEndSaved === true && error.reservationSaved === false && error.revision === 2);
    const afterEnd = await treeState(f.systemRoot);
    const ended = await f.state.readState({ actor: f.actor });
    assert.equal(ended.active, null);
    assert.equal(ended.activeSummaryCurrent, false);
    assert.equal(ended.progress.attempts[0].ended.requestId, input.requestId);
    assert.deepEqual(await treeState(f.systemRoot), afterEnd);
    await assert.rejects(() => f.reserve({ requestId: "fresh-1", expectedRevision: 2 }), error => {
      next = error.attemptId;
      return error.code === "VIBE64_TRAINING_ACTIVE_SAVE_UNCONFIRMED" && error.reservationSaved === true && error.revision === 3;
    });
    const beforeRead = await treeState(f.systemRoot);
    const read = await f.state.readState({ actor: f.actor });
    assert.equal(read.active.attemptId, next);
    assert.equal(read.progress.attempts.length, 2);
    assert.equal(read.activeSummaryCurrent, false);
    assert.deepEqual(await treeState(f.systemRoot), beforeRead);
  } finally { mock.mock.restore(); syncBuiltinESMExports(); }
  const authorityBytes = await fs.readFile(f.paths.progress, "utf8");
  const replay = await f.state.endAttempt(input);
  assert.equal(replay.replayed, true);
  assert.equal(replay.active.attemptId, next);
  assert.equal((await f.state.readState({ actor: f.actor })).activeSummaryCurrent, true);
  assert.equal(await fs.readFile(f.paths.progress, "utf8"), authorityBytes);
  assert.equal((await f.reserve({ requestId: "fresh-1", expectedRevision: 0 })).attempt.attemptId, next);
});

test("end progress failures before and after atomic rename retry the original request without inventing disposal", async t => {
  for (const afterRename of [false, true]) {
    const f = await fixture(t);
    const reserved = await f.reserve();
    const input = { actor: f.actor, attemptId: reserved.attempt.attemptId, requestId: "end-1", expectedRevision: 1, reason: "archived" };
    const realRename = fs.rename;
    const mock = t.mock.method(fs, "rename", async (...args) => {
      if (args[1] === f.paths.progress) {
        if (afterRename) await realRename(...args);
        throw Object.assign(new Error("Unconfirmed progress publication"), { code: "EIO" });
      }
      return realRename(...args);
    });
    syncBuiltinESMExports();
    try {
      await assert.rejects(() => f.state.endAttempt(input), error => error.code === "VIBE64_TRAINING_PROGRESS_SAVE_UNCONFIRMED" &&
        error.attemptEndSaved === undefined && /exact end request/u.test(error.message));
    } finally { mock.mock.restore(); syncBuiltinESMExports(); }
    const saved = await f.state.readState({ actor: f.actor });
    assert.equal(saved.revision, afterRename ? 2 : 1);
    assert.equal(saved.active === null, afterRename);
    const replay = await f.state.endAttempt(input);
    assert.equal(replay.replayed, afterRename);
    assert.equal(replay.revision, 2);
    assert.equal(replay.active, null);
    assert.equal(replay.attempt.attemptId, input.attemptId);
    assert.equal(replay.attempt.ended.requestId, input.requestId);
    await assert.rejects(() => fs.lstat(path.join(f.systemRoot, "projects")), { code: "ENOENT" });
  }
});

// Completion lives in completedLessons and step results with the attempt in
// progress, so a new attempt beyond 32 (or past the byte bound) drops the
// oldest ended attempts and is never refused.
test("a new attempt past the count or byte bound prunes the oldest ended attempts instead of refusing", async t => {
  const f = await fixture(t);
  let state = await f.state.readState({ actor: f.actor });
  for (let index = 0; index < 32; index++) {
    const reserved = await f.reserve({ requestId: `start-${index}`, expectedRevision: state.revision });
    state = await f.state.endAttempt({ actor: f.actor, attemptId: reserved.attempt.attemptId,
      requestId: `end-${index}`, expectedRevision: reserved.revision, reason: "archived" });
  }
  const valid = JSON.parse(await fs.readFile(f.paths.progress, "utf8"));
  assert.equal(valid.attempts.length, 32);
  assert.equal(valid.activeAttemptId, null);
  assert.equal((await f.reserve({ requestId: "start-0", expectedRevision: 0 })).attempt.attemptId, valid.attempts[0].attemptId);
  const pruned = await f.reserve({ requestId: "start-33", expectedRevision: state.revision });
  const kept = JSON.parse(await fs.readFile(f.paths.progress, "utf8"));
  assert.deepEqual(kept.attempts.map(value => value.attemptId), [...valid.attempts.slice(1).map(value => value.attemptId), pruned.attempt.attemptId]);
  await f.write("reader.json", { schemaVersion: 1, learnerId: "42", attemptId: valid.attempts[0].attemptId, stepId: "try-it", scroll: 0 }, f.paths.root);
  assert.equal(await f.state.readReader({ actor: f.actor }), null, "a pruned attempt has no reader position");
  await f.state.endAttempt({ actor: f.actor, attemptId: pruned.attempt.attemptId, requestId: "end-33", expectedRevision: pruned.revision, reason: "deleted" });
  const current = JSON.parse(await fs.readFile(f.paths.progress, "utf8"));
  const ninth = randomUUID();
  const oversized = { ...valid, revision: valid.revision + 2, attempts: [...valid.attempts, {
    ...valid.attempts[0], attemptId: ninth, projectSlug: `training-${ninth.replaceAll("-", "")}`,
    requestIds: ["ninth-reservation"], ended: { requestId: "ninth-end", revision: valid.revision + 2, reason: "deleted" }
  }] };
  await f.write("progress.json", oversized, f.paths.root);
  const invalidBefore = await treeState(f.systemRoot);
  await assert.rejects(() => f.state.readState({ actor: f.actor }), error => error.code === "VIBE64_TRAINING_STATE_INVALID" &&
    /Expected at most 32 items/u.test(JSON.stringify(error.cause?.fieldErrors)));
  assert.deepEqual(await treeState(f.systemRoot), invalidBefore);
  // 26 ended attempts whose retry inventories nearly fill the byte bound: the
  // next reservation prunes by size, not count.
  const limit = 128 * 1024;
  const full = { ...current, attempts: current.attempts.slice(6) };
  const size = () => Buffer.byteLength(`${JSON.stringify(full, null, 2)}\n`);
  for (const [index, attempt] of full.attempts.entries()) {
    for (let retry = 0; attempt.requestIds.length < 64 && size() + 80 < limit - 600; retry++) {
      attempt.requestIds.push(`retry-${index}-${retry}-${"r".repeat(48)}`.slice(0, 64));
    }
  }
  assert.ok(size() > limit - 700 && size() <= limit);
  await f.write("progress.json", full, f.paths.root);
  const roomy = await f.reserve({ requestId: "by-size", expectedRevision: full.revision });
  const trimmed = JSON.parse(await fs.readFile(f.paths.progress, "utf8"));
  assert.deepEqual(trimmed.attempts.map(value => value.attemptId),
    [...full.attempts.slice(1).map(value => value.attemptId), roomy.attempt.attemptId], "only the oldest attempt made room");
  assert.ok(Buffer.byteLength(await fs.readFile(f.paths.progress)) <= limit);
});

test("stale summaries across retirement remain tied to the retained attempt and reject impossible or cross-identity histories without writes", async t => {
  const f = await fixture(t);
  const first = await f.reserve();
  const oldSummary = JSON.parse(await fs.readFile(f.paths.active, "utf8"));
  const ended = await f.state.endAttempt({ actor: f.actor, attemptId: first.attempt.attemptId,
    requestId: "end-1", expectedRevision: first.revision, reason: "archived" });
  const empty = JSON.parse(await fs.readFile(f.paths.active, "utf8"));
  const next = await f.reserve({ requestId: "start-2", expectedRevision: ended.revision });
  const canonical = JSON.parse(await fs.readFile(f.paths.progress, "utf8"));
  for (const summary of [oldSummary, empty]) {
    await f.write("active-lesson.json", summary, f.paths.root);
    const before = await treeState(f.systemRoot);
    const read = await f.state.readState({ actor: f.actor });
    assert.equal(read.active.attemptId, next.attempt.attemptId);
    assert.equal(read.activeSummaryCurrent, false);
    assert.deepEqual(await treeState(f.systemRoot), before);
    assert.equal((await f.state.resumeAttempt({ actor: f.actor, attemptId: next.attempt.attemptId })).active.attemptId, next.attempt.attemptId);
    assert.equal((await f.state.readState({ actor: f.actor })).activeSummaryCurrent, true);
  }
  const current = JSON.parse(await fs.readFile(f.paths.active, "utf8"));
  for (const summary of [
    { ...oldSummary, progressRevision: ended.revision },
    { ...oldSummary, projectSlug: next.attempt.projectSlug },
    { ...empty, progressRevision: 1 },
    { ...empty, learnerId: "43" },
    { ...empty, progressRevision: next.revision + 1 },
    { ...current, progressRevision: ended.revision }
  ]) {
    await f.write("active-lesson.json", summary, f.paths.root);
    const before = await treeState(f.systemRoot);
    for (const operation of [() => f.state.readState({ actor: f.actor }),
      () => f.state.resumeAttempt({ actor: f.actor, attemptId: next.attempt.attemptId }),
      () => f.state.endAttempt({ actor: f.actor, attemptId: first.attempt.attemptId, requestId: "end-1", expectedRevision: 0, reason: "archived" })]) {
      await assert.rejects(operation, error => error.code === "VIBE64_TRAINING_STATE_INVALID");
    }
    assert.deepEqual(await treeState(f.systemRoot), before);
  }
  await f.write("active-lesson.json", current, f.paths.root);
  for (const change of [
    value => { value.attempts[1].requestIds = ["start-1"]; },
    value => { value.attempts[0].ended.revision = value.revision; },
    value => { value.attempts[0].ended.requestId = "start-2"; },
    value => { value.attempts.reverse(); },
    value => { value.activeAttemptId = first.attempt.attemptId; }
  ]) {
    const invalid = structuredClone(canonical);
    change(invalid);
    await f.write("progress.json", invalid, f.paths.root);
    const before = await treeState(f.systemRoot);
    await assert.rejects(() => f.state.readState({ actor: f.actor }), error => error.code === "VIBE64_TRAINING_STATE_INVALID");
    assert.deepEqual(await treeState(f.systemRoot), before);
  }
  await f.write("progress.json", canonical, f.paths.root);
  assert.deepEqual((await f.state.readState({ actor: f.actor })).active, next.active);
});

test("an isolated original store admits drafts only through its configured author-preview content reader", async t => {
  const f = await fixture(t, { published: false });
  const previewRoot = path.join(f.root, "author-preview");
  await fs.mkdir(previewRoot, { mode: 0o700 });
  const content = createInstalledTrainingContentWithDrafts({ systemRoot: f.systemRoot });
  const preview = createTrainingLearnerState({ logger: silentLogger, systemRoot: previewRoot, contentSystemRoot: path.join(f.root, "missing-content"), content });
  const before = await treeState(f.systemRoot);
  await assert.rejects(() => f.reserve(), /draft and cannot be taught/u);
  const reserved = await preview.reserveAttempt({ actor: f.actor, requestId: "author-start", expectedRevision: 0, pin: f.pin });
  assert.equal((await preview.readState({ actor: f.actor })).progress.learnerId, "42");
  assert.deepEqual(reserved.attempt.pin, f.pin);
  assert.equal(reserved.revision, 1);
  const replay = await preview.reserveAttempt({ actor: f.actor, requestId: "author-start", expectedRevision: 0, pin: f.pin });
  assert.equal(replay.replayed, true);
  assert.equal(replay.attempt.attemptId, reserved.attempt.attemptId);
  assert.equal((await preview.readState({ actor: f.actor, includeCompletion: true })).completion.passed, 0);
  assert.equal((await f.state.readState({ actor: f.actor })).active, null);
  assert.equal((await preview.readState({ actor: { uid: 43 } })).active, null);
  await assert.rejects(() => f.reserve(), /draft and cannot be taught/u);
  assert.deepEqual(await treeState(f.systemRoot), before);
  await assert.rejects(() => fs.lstat(path.join(f.systemRoot, "editor-private/training/learners")), { code: "ENOENT" });
});

test("actual saved exercise caller admits only its same original local Project record inside the owning callback", async t => {
  const f = await fixture(t);
  const [{ createStudioProjectContext }, { createService: createProject }, { currentProjectRequestContext }] = await Promise.all([
    import("../../packages/vibe64-core/src/server/studioProjectContext.js"),
    import("../../packages/vibe64-project/src/server/service.js"),
    import("../../packages/vibe64-core/src/server/projectRequestContext.js")
  ]);
  const projectContext = createStudioProjectContext({ env: isolatedEnv(), explicitTargetRoot: f.sourceRoot, explicitSystemRoot: f.systemRoot,
    explicitManagedSourceRoot: path.join(f.root, "managed-source"), home: f.root, runtimeProfile: { local: true, mode: "local" } });
  const project = createProject({ ...projectServiceCollaborators({ env: isolatedEnv() }), projectContext });
  // Practice projects are ordinary projects: the attempt is read fresh and the
  // original local practice admission owns the callback.
  const practice = async ({ actor, attemptId: id, access = "observe" }, operation) => {
    const saved = await practiceScope(f, actor, id);
    return projectContext.runWithPracticeProjectScope({ actor, training: saved.training, access },
      operation && (() => operation({ projectSlug: saved.projectSlug })));
  };
  const reserved = await f.reserve();
  const attemptId = reserved.attempt.attemptId;
  const scope = await practiceScope(f, f.actor, attemptId);
  const progressBefore = await fs.readFile(f.paths.progress);
  const activeBefore = await fs.readFile(f.paths.active);
  let captured;
  await practice({ actor: f.actor, attemptId, access: "create" }, async target => {
    assert.deepEqual(target, { projectSlug: reserved.attempt.projectSlug });
    await projectContext.createWorkspaceProjectRecord({ slug: target.projectSlug, training: scope.training });
    await project.runInProjectContext(target.projectSlug, async () => {
      const actual = await project.readCurrentProject();
      captured = currentProjectRequestContext();
      assert.equal(actual.slug, target.projectSlug);
      assert.equal(actual.repositoryMode, "managed_git");
      assert.equal(actual.sourceRoot, "");
      const runtime = await project.createRuntimeWithoutSource();
      assert.equal(runtime.projectContextRoot, actual.projectRoot);
      assert.equal(runtime.stateRoot, actual.projectRuntimeRoot);
      assert.equal(runtime.learningScope, null, "real practice Project is never a source-less learning session");
    });
  });
  assert.equal(projectContext.targetRoot, f.sourceRoot);
  assert.deepEqual(await fs.readFile(f.paths.progress), progressBefore);
  assert.deepEqual(await fs.readFile(f.paths.active), activeBefore);
  await assert.rejects(() => projectContext.readWorkspaceProject({ slug: reserved.attempt.projectSlug }), { code: "vibe64_project_catalog_unavailable" });
  await assert.rejects(() => practice({ actor: { uid: 43 }, attemptId }, () => assert.fail()), { code: "VIBE64_TRAINING_ATTEMPT_MISSING" });
  await assert.rejects(() => practice({ actor: f.actor, attemptId }), /owning callback/u);
  const { runWithProjectRequestContext } = await import("../../packages/vibe64-core/src/server/projectRequestContext.js");
  await assert.rejects(() => runWithProjectRequestContext(captured, () => project.readCurrentProject()), { code: "vibe64_practice_scope_expired" });
  await practice({ actor: f.actor, attemptId }, async target => {
    const state = await projectContext.readWorkspaceProjectState({ slug: target.projectSlug });
    assert.deepEqual(state.metadata.training, scope.training);
  });
  // Component record admission is not exercise materialization, session creation,
  // setup success, native teaching or Preview acceptance.
});

test("a practice session is an ordinary local project session that stays the learner's after the lesson ends", async t => {
  const f = await fixture(t);
  const [{ createStudioProjectContext }, { createService: createProject }, { createSessionsService: createSessions },
    { createManagedProjectRepositoryService }, { createSessionSource },
    { assertProjectEffectAdmission, captureProjectRequestContext,
      runWithProjectRequestContext, runWithResolvedProjectRequestContext }] = await Promise.all([
    import("../../packages/vibe64-core/src/server/studioProjectContext.js"),
    import("../../packages/vibe64-project/src/server/service.js"),
    import("./vibe64SessionsTestHelpers.js"),
    import("../../packages/vibe64-project/src/server/managedRepository.js"),
    import("../../packages/vibe64-terminals/src/server/sessionSource.js"),
    import("../../packages/vibe64-core/src/server/projectRequestContext.js")
  ]);
  const core = createStudioProjectContext({ env: isolatedEnv(), explicitTargetRoot: f.sourceRoot, explicitSystemRoot: f.systemRoot,
    explicitManagedSourceRoot: path.join(f.root, "managed-source"), home: f.root, runtimeProfile: { local: true } });
  const project = createProject({ ...projectServiceCollaborators({ env: isolatedEnv() }), projectContext: core });
  const repository = createManagedProjectRepositoryService({ projectContext: core, project });
  const reserved = await f.reserve();
  const attemptId = reserved.attempt.attemptId;
  await f.state.beginPreparation({ actor: f.actor, attemptId, expectedRevision: reserved.revision });
  const saved = await practiceScope(f, f.actor, attemptId);
  const installed = createInstalledTrainingContent({ systemRoot: f.systemRoot });
  const exercise = await installed.readExercise({ ...f.pin.topic, lessonCode: f.pin.lesson.code, lessonHash: f.pin.lesson.hash });
  const selection = { agentId: "build", catalogRevision: `sha256:${"a".repeat(64)}`, engineId: "opencode", modelId: "big-pickle",
    modelProviderId: "opencode", schema: "vibe64.assistant-selection.v1", variantId: "" };
  let setupRuntime;
  const sessions = createSessions({ project, initializeModelRouting: async () => ({ ok: true }),
    terminals: {
      async resolveAssistantPurpose() {
        return { available: true, effectiveSelection: selection, connectionIdentity: "controlled-original-account-seam" };
      },
      async requireAssistantSelectionAccess() {},
      async createSessionSource(input) {
        return project.runProjectSourceExclusive(async () => createSessionSource({ env: isolatedEnv(), ...input,
          project: await project.readCurrentProject() }), { operation: "session-source-create" });
      }
    },
    setupRunner: { isRunning: () => false, wait: () => null,
      start({ runtime }) { setupRuntime = runtime; return { completion: null }; } },
    publishSessionChanged: async () => {}
  });
  let created;
  // Preparation's own path: the learner's private practice scope with create.
  await core.runWithPracticeProjectScope({ actor: f.actor, training: saved.training, access: "create" }, async () => {
    await repository.createManagedGitProject({ slug: saved.projectSlug, training: saved.training }, {
      initializeProject: async ({ projectRoot }) => {
        for (const file of exercise.files) {
          await fs.mkdir(path.dirname(path.join(projectRoot, file.path)), { recursive: true });
          await fs.writeFile(path.join(projectRoot, file.path), file.bytes, { flag: "wx" });
        }
      }
    });
    const proof = await repository.verifyTrainingProjectSource({ slug: saved.projectSlug, training: saved.training }, { files: exercise.files });
    created = await sessions.createSession({ vibe64User: f.actor }, { sessionId: saved.initialSessionId, expectedCommit: proof.commit });
    assert.equal(created.ok, true, created.error);
  });
  assert.notEqual(created.purpose, "learning");
  assert.equal(created.learning, undefined, "no learning_session binding");
  assert.equal(created.sourceReady, true);
  assert.equal(setupRuntime.learningScope, null, "the session runtime is an ordinary project runtime");
  // The ordinary project route admits the learner's own practice slug with write.
  const openProject = (operation, actor = f.actor) => runWithResolvedProjectRequestContext({ projectContext: core,
    request: { params: { slug: saved.projectSlug }, headers: {}, vibe64User: actor } }, operation);
  let retained;
  await openProject(async () => {
    assert.doesNotThrow(assertProjectEffectAdmission);
    const runtime = await project.createRuntimeWithoutSource();
    assert.equal(runtime.learningScope, null);
    const listed = await runtime.store.listSessions();
    assert.deepEqual(listed.map(session => session.sessionId), [created.sessionId], "the ordinary store lists it");
    assert.equal(await runtime.store.readMetadataValue(created.sessionId, "learning_session"), "");
    // The practice clone, like any session source, keeps only its session branch.
    assert.equal(await runtime.store.readMetadataValue(created.sessionId, "source_default_branch_local"), "removed");
    const practiceSource = await runtime.store.readMetadataValue(created.sessionId, "source_path");
    assert.equal(execFileSync("git", ["-C", practiceSource, "for-each-ref", "--format=%(refname)", "refs/heads"],
      { encoding: "utf8" }).trim(), `refs/heads/vibe64/${created.sessionId}`);
    retained = captureProjectRequestContext();
  });
  // Later work captured from that request (agent turns, helpers) keeps write.
  await runWithProjectRequestContext(retained, () => assert.doesNotThrow(assertProjectEffectAdmission));
  const current = await f.state.resumeAttempt({ actor: f.actor, attemptId });
  await f.state.endAttempt({ actor: f.actor, attemptId, expectedRevision: current.revision,
    requestId: "end-ordinary-practice", reason: "archived" });
  await openProject(async () => {
    assert.doesNotThrow(assertProjectEffectAdmission, "the project stays writable after its lesson ends");
    const runtime = await project.createRuntimeWithoutSource();
    assert.equal((await runtime.store.readSession(created.sessionId)).sessionId, created.sessionId);
  });
  // Another person cannot open this learner's practice slug.
  await assert.rejects(openProject(() => assert.fail(), { uid: 43 }), { code: "vibe64_practice_project_deleted" });
});

test("reading progress verifies only the lesson in progress, never the lessons of past attempts", async t => {
  const f = await fixture(t, { noExercise: true });
  const installed = createInstalledTrainingContent({ systemRoot: f.systemRoot });
  let reads = 0;
  const state = createTrainingLearnerState({ logger: silentLogger, systemRoot: f.systemRoot,
    content: { ...installed, readLesson: input => { reads++; return installed.readLesson(input); } } });
  const readsFor = async operation => { reads = 0; await operation(); return reads; };
  let revision = 0;
  const counts = [];
  for (let index = 1; index <= 6; index++) {
    const { attempt } = await state.reserveAttempt({ actor: f.actor, requestId: `start-${index}`, expectedRevision: revision, pin: f.pin });
    const ended = await state.endAttempt({ actor: f.actor, attemptId: attempt.attemptId, requestId: `leave-${index}`,
      expectedRevision: revision + 1, reason: "archived" });
    revision = ended.revision;
    counts.push(await readsFor(() => state.readState({ actor: f.actor, includeCompletion: true })));
  }
  assert.equal((await state.readState({ actor: f.actor })).progress.attempts.length, 6);
  assert.deepEqual(counts, [0, 0, 0, 0, 0, 0]);
  await state.reserveAttempt({ actor: f.actor, requestId: "start-7", expectedRevision: revision, pin: f.pin });
  assert.equal(await readsFor(() => state.readState({ actor: f.actor, includeCompletion: true })), 1);
  // The one verification still reads the installed bytes: a changed file fails.
  const filesRoot = path.join(f.systemRoot, "training/content", f.pin.topic.topicId, f.pin.topic.commit, "files");
  await fs.appendFile(path.join(filesRoot, "training/outline.md"), "Changed.\n");
  await assert.rejects(() => state.readState({ actor: f.actor, includeCompletion: true }), /invalid|changed/u);
});

// A Vibe64 upgrade can make an installed lesson unteachable (its beat names a
// place this Vibe64 no longer has): readLesson refuses it, while its verified
// identity still reads. This reader stands in for that installed state.
function unteachableReader(systemRoot) {
  const installed = createInstalledTrainingContent({ systemRoot });
  const unteachable = new Set();
  const content = { ...installed, readLesson: input => unteachable.has(input.lessonCode)
    ? Promise.reject(Object.assign(new Error(`Lesson ${input.lessonCode} cannot be taught by this version of Vibe64.`),
      { code: "VIBE64_TRAINING_LESSON_UNUSABLE", statusCode: 422 }))
    : installed.readLesson(input) };
  return { content, unteachable };
}

const passedSelf = (stepId, requestId) => ({ stepId, kind: "self", outcome: "passed", evidence: {}, origin: "learner",
  requestId, recordedAt: new Date().toISOString() });

test("a finished lesson that can no longer be taught never blocks the lesson in progress", async t => {
  const f = await fixture(t, { noExercise: true, secondLesson: true });
  const { content, unteachable } = unteachableReader(f.systemRoot);
  const state = createTrainingLearnerState({ logger: silentLogger, systemRoot: f.systemRoot, content });
  const first = await state.reserveAttempt({ actor: f.actor, requestId: "start-1", expectedRevision: 0, pin: f.pin });
  await state.updateStepProgress({ actor: f.actor, attemptId: first.attempt.attemptId },
    async entry => ({ entry: { ...entry, results: [passedSelf("try-it", "pass-1")] } }));
  const finished = await state.endAttempt({ actor: f.actor, attemptId: first.attempt.attemptId, requestId: "finish-1",
    expectedRevision: first.revision, reason: "finished" });
  unteachable.add("INTRO-01");

  const second = await state.reserveAttempt({ actor: f.actor, requestId: "start-2", expectedRevision: finished.revision, pin: f.secondPin });
  const { attemptId } = second.attempt;
  const read = await state.readState({ actor: f.actor, includeCompletion: true });
  assert.equal(read.completion.lessonCode, "INTRO-02");
  assert.ok(read.lessonCompletions.some(value => value.lessonCode === "INTRO-01" && value.completed), "the old completion still counts");
  assert.equal((await state.resumeAttempt({ actor: f.actor, attemptId })).attempt.attemptId, attemptId);
  assert.equal(await state.runPreparationExclusive({ actor: f.actor, attemptId }, async () => "barrier"), "barrier");
  await state.updateStepProgress({ actor: f.actor, attemptId },
    async entry => ({ entry: { ...entry, results: [passedSelf("read-it", "pass-2")] } }));
  const done = await state.endAttempt({ actor: f.actor, attemptId, requestId: "finish-2", expectedRevision: second.revision, reason: "finished" });
  assert.equal(done.attempt.ended.reason, "finished");
  assert.deepEqual((await state.readState({ actor: f.actor })).progress.completedLessons.map(value => value.code), ["INTRO-01", "INTRO-02"]);
});

test("a lesson in progress that can no longer be taught can still be archived or deleted, but not continued or finished", async t => {
  const f = await fixture(t, { noExercise: true, secondLesson: true });
  const { content, unteachable } = unteachableReader(f.systemRoot);
  const state = createTrainingLearnerState({ logger: silentLogger, systemRoot: f.systemRoot, content });
  let revision = 0;
  for (const [index, reason] of [[1, "archived"], [2, "deleted"]]) {
    unteachable.delete("INTRO-01");
    const reserved = await state.reserveAttempt({ actor: f.actor, requestId: `start-${index}`, expectedRevision: revision, pin: f.pin });
    const { attemptId } = reserved.attempt;
    unteachable.add("INTRO-01");
    await assert.rejects(() => state.resumeAttempt({ actor: f.actor, attemptId }), { code: "VIBE64_TRAINING_LESSON_UNUSABLE" });
    await assert.rejects(() => state.endAttempt({ actor: f.actor, attemptId, requestId: `finish-${index}`,
      expectedRevision: reserved.revision, reason: "finished" }), { code: "VIBE64_TRAINING_LESSON_UNUSABLE" });
    // The close (Archive, Delete, start-with-archive) needs only the lesson's verified identity.
    await assert.rejects(() => state.runPreparationExclusive({ actor: f.actor, attemptId }, async () => {}),
      { code: "VIBE64_TRAINING_LESSON_UNUSABLE" }, "preparing still needs a teachable lesson");
    const record = await state.runClosingExclusive({ actor: f.actor, attemptId },
      () => state.readAttemptRecord({ actor: f.actor, attemptId }));
    assert.equal(record.lessonTitle, "Try the practice app");
    const ended = await state.endAttempt({ actor: f.actor, attemptId, requestId: `close-${index}`, expectedRevision: reserved.revision, reason });
    assert.equal(ended.attempt.ended.reason, reason);
    revision = ended.revision;
  }
  const next = await state.reserveAttempt({ actor: f.actor, requestId: "start-next", expectedRevision: revision, pin: f.secondPin });
  assert.equal(next.attempt.pin.lesson.code, "INTRO-02", "the learner can move on to a lesson this Vibe64 teaches");
});

test("reading progress shows a lesson in progress that can no longer be taught or uses a retired format, with no completion", async t => {
  const f = await fixture(t, { noExercise: true });
  const { content, unteachable } = unteachableReader(f.systemRoot);
  let retired = false;
  const reader = { ...content, readLesson: async input => {
    const lesson = await content.readLesson(input);
    return retired ? { ...lesson, lesson: { ...lesson.lesson, schemaVersion: 1 } } : lesson;
  } };
  const state = createTrainingLearnerState({ logger: silentLogger, systemRoot: f.systemRoot, content: reader });
  const reserved = await state.reserveAttempt({ actor: f.actor, requestId: "start-1", expectedRevision: 0, pin: f.pin });
  const open = { lessonCode: "INTRO-01", lessonHash: f.pin.lesson.hash, required: 0, passed: 0, completed: false, open: true };
  for (const change of [() => unteachable.add("INTRO-01"), () => { unteachable.delete("INTRO-01"); retired = true; }]) {
    change();
    const read = await state.readState({ actor: f.actor, includeCompletion: true });
    assert.equal(read.progress.activeAttemptId, reserved.attempt.attemptId, "the learner still sees the lesson, so they can leave it");
    assert.equal(read.completion, null);
    assert.deepEqual(read.lessonCompletions, [open]);
  }
});

test("Learn mode's lesson title and a reader position read the lesson's identity, never the whole pinned topic", async t => {
  const f = await fixture(t, { noExercise: true });
  const installed = createInstalledTrainingContent({ systemRoot: f.systemRoot });
  let reads = 0;
  const state = createTrainingLearnerState({ logger: silentLogger, systemRoot: f.systemRoot,
    content: { ...installed, readLesson: input => { reads++; return installed.readLesson(input); } } });
  const { attempt } = await state.reserveAttempt({ actor: f.actor, requestId: "start-1", expectedRevision: 0, pin: f.pin });
  reads = 0;
  const mode = await state.readLearningMode({ actor: f.actor, includeTitle: true });
  assert.deepEqual([mode.lessonTitle, mode.lessonStage], ["Try the practice app", ""]);
  assert.deepEqual(await state.saveReader({ actor: f.actor, attemptId: attempt.attemptId, stepId: "try-it", scroll: 0 }),
    { attemptId: attempt.attemptId, stepId: "try-it", scroll: 0 });
  await assert.rejects(state.saveReader({ actor: f.actor, attemptId: attempt.attemptId, stepId: "missing", scroll: 0 }),
    { code: "VIBE64_TRAINING_STEP_MISSING" });
  assert.equal(reads, 0, "no full topic verification");
});

test("completions are bounded at 256: the 257th completed lesson takes the oldest completion's place", async t => {
  const f = await fixture(t, { noExercise: true, secondLesson: true });
  const finish = async (pin, stepId, index, expectedRevision) => {
    const { attempt, revision } = await f.state.reserveAttempt({ actor: f.actor, requestId: `start-${index}`, expectedRevision, pin });
    await f.state.updateStepProgress({ actor: f.actor, attemptId: attempt.attemptId },
      async entry => ({ entry: { ...entry, results: [passedSelf(stepId, `pass-${index}`)] } }));
    return f.state.endAttempt({ actor: f.actor, attemptId: attempt.attemptId, requestId: `finish-${index}`, expectedRevision: revision, reason: "finished" });
  };
  const first = await finish(f.pin, "try-it", 1, 0);
  const progress = JSON.parse(await fs.readFile(f.paths.progress, "utf8"));
  const older = Array.from({ length: 255 }, (_, index) => ({ code: `OLD-${index}`, hash: index.toString(16).padStart(64, "0"),
    completedAt: progress.completedLessons[0].completedAt }));
  progress.completedLessons = [...older, ...progress.completedLessons];
  await fs.writeFile(f.paths.progress, `${JSON.stringify(progress, null, 2)}\n`);
  await finish(f.secondPin, "read-it", 2, first.revision);
  const read = await f.state.readState({ actor: f.actor, includeCompletion: true });
  const codes = read.progress.completedLessons.map(value => value.code);
  assert.equal(codes.length, 256);
  assert.deepEqual([codes[0], ...codes.slice(-2)], ["OLD-1", "INTRO-01", "INTRO-02"], "the oldest completion left");
  assert.equal(read.lessonCompletions.some(value => value.lessonCode === "OLD-0"), false);
});
