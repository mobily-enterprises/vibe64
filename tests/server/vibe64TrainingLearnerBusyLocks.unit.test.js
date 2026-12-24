import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { tryAcquireExclusiveFileLock } from "@jskit-ai/kernel/server/support";
import { createLearnerCodeLedgers } from "../../packages/vibe64-training/src/server/learnerCodeLedgers.js";
import { fixture } from "./vibe64TrainingLearnerStateTestHelpers.js";

// A learner's review, code ledger, notes and reader position each have one writer at a time. A second writer is
// refused with a 409 that names what is busy, and writes nothing, while the first one holds the lock.

const refused = code => error => error.code === code && (error.statusCode ?? error.status) === 409;

async function holding(lockPath, run) {
  const release = await tryAcquireExclusiveFileLock(lockPath);
  assert.equal(typeof release, "function", `${lockPath} was free`);
  try {
    return await run();
  } finally {
    await release();
  }
}

test("a second AI review of one learner is refused while one runs, and runs once it ended", async t => {
  const f = await fixture(t);
  await f.reserve();
  let started = 0;
  await f.state.runReviewExclusive({ actor: f.actor }, async () => {
    started += 1;
    await assert.rejects(
      f.state.runReviewExclusive({ actor: f.actor }, async () => { started += 1; }),
      refused("VIBE64_TRAINING_REVIEW_BUSY")
    );
  });
  assert.equal(started, 1, "the refused review never ran");
  await f.state.runReviewExclusive({ actor: f.actor }, async () => { started += 1; });
  assert.equal(started, 2);
});

test("a second save of one attempt's code ledger is refused while another is recorded", async t => {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "vibe64-ledger-lock-")));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const paths = {
    learner: { id: "learner-1" },
    codeLedgers: path.join(root, "code-ledgers"),
    codeLedgerLock: path.join(root, "code-ledger.lock")
  };
  const attemptId = "11111111-1111-4111-8111-111111111111";
  const ledgers = createLearnerCodeLedgers({
    activeAttemptForProject: async () => ({ attemptId, projectSlug: "practice" }),
    createNamespace: async () => {},
    loadState: async () => {},
    userPaths: () => paths
  });
  let ran = 0;
  await ledgers.withLedgerLock(paths, async () => {
    ran += 1;
    await assert.rejects(ledgers.updateCodeLedger({ actor: {}, attemptId }, async () => { ran += 1; }), refused("VIBE64_TRAINING_CODE_LEDGER_BUSY"));
    await assert.rejects(ledgers.withLedgerLock(paths, async () => { ran += 1; }), refused("VIBE64_TRAINING_CODE_LEDGER_BUSY"));
  });
  assert.equal(ran, 1, "the refused saves never ran");
  assert.deepEqual(await ledgers.updateCodeLedger({ actor: {}, attemptId }, async () => ({ value: "saved" })), { ledger: null, value: "saved" });
});

// The notes and reader locks wait two seconds for their holder before they refuse (STEP_LOCK_WAIT_MS).
test("learner notes are refused, nothing saved, while another save holds the notes lock", async t => {
  const f = await fixture(t);
  await f.reserve();
  const request = requestId => f.state.saveTeacherNotes({ actor: f.actor, text: "Summary.", requestId, updatedBy: "colleague" });
  await request("n1");
  await holding(path.join(f.paths.root, "teacher-notes.lock"), async () => {
    await assert.rejects(request("n2"), refused("VIBE64_TRAINING_NOTES_BUSY"));
  });
  const notes = await f.state.readTeacherNotes({ actor: f.actor });
  assert.equal(notes.text, "Summary.");
  assert.equal(JSON.stringify(notes).includes("n2"), false, "the refused request left no record");
  await request("n3");
});

test("the reader position is refused, nothing saved, while another save holds the reader lock", async t => {
  const f = await fixture(t);
  const { attempt } = await f.reserve();
  const save = scroll => f.state.saveReader({ actor: f.actor, attemptId: attempt.attemptId, stepId: "try-it", scroll });
  await save(1);
  await holding(path.join(f.paths.root, "reader.lock"), async () => {
    await assert.rejects(save(2), refused("VIBE64_TRAINING_READER_BUSY"));
  });
  assert.equal((await f.state.readReader({ actor: f.actor })).scroll, 1);
  assert.deepEqual(await save(3), { attemptId: attempt.attemptId, stepId: "try-it", scroll: 3 });
});
