// The documented learner-state backup says why it stops: a folder with no training state is "nothing to copy", and an
// unsafe or contended lock is refused with a sentence on stderr naming it, never a silent exit 1.

import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { tryAcquireExclusiveFileLock } from "@jskit-ai/kernel/server/support";
import { fixture, recoveryProcedure } from "./vibe64TrainingLearnerStateTestHelpers.js";

test("documented backup with no training folder at all says there is no learner state to copy", async t => {
  const f = await fixture(t);
  await fs.rm(path.join(f.systemRoot, "training"), { recursive: true, force: true });
  const procedure = await recoveryProcedure(f);
  const result = await procedure.run([procedure.setup, procedure.backup]);
  assert.match(result.stdout, /No learner state to copy; no checkpoint created/u);
  assert.deepEqual(await fs.readdir(procedure.backupRoot), []);
});

test("documented backup names the contended lock, the unsafe lock and the unsafe path it refuses on stderr", async t => {
  const f = await fixture(t);
  await f.reserve();
  const lockPath = path.join(f.paths.root, "state.lock");
  await fs.appendFile(lockPath, "");
  const procedure = await recoveryProcedure(f);
  const release = await tryAcquireExclusiveFileLock(lockPath);
  try {
    await assert.rejects(() => procedure.copy(), error => {
      assert.equal(error.code, 1);
      assert.match(error.stderr, new RegExp(`${lockPath.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&")} is held by a running process`, "u"));
      return true;
    });
  } finally {
    await release();
  }
  await fs.writeFile(lockPath, "not empty");
  await assert.rejects(() => procedure.copy(), error => /is not empty; investigate, do not delete it/u.test(error.stderr));
  await fs.writeFile(lockPath, "");
  await assert.rejects(() => procedure.run([procedure.setup], { backup_root: f.systemRoot }), error => /backup_root must be outside system_root/u.test(error.stderr));
});
