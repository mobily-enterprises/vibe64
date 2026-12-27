// `vibe64 training prune`: installed topic snapshots nothing pins, and the scratch a crashed install left, are listed,
// and removed only when the operator asks with --remove. A snapshot a catalogue entry or any learner record pins stays,
// as does one installed within the last day, and a record that can't be read removes nothing.
import assert from "node:assert/strict";
import { access, mkdir, mkdtemp, rm, utimes, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { runTrainingCli } from "../../packages/vibe64-training/src/server/cli.js";
import { pruneTrainingStorage } from "../../packages/vibe64-training/src/server/trainingPrune.js";

const DAY = 86_400_000;
// The command itself reads the real clock, so the test ages every folder from it.
const NOW = Date.now();
const commit = index => index.toString(16).padStart(40, "0");
const uuid = index => `00000000-0000-4000-8000-${index.toString(16).padStart(12, "0")}`;
const exists = file => access(file).then(() => true, () => false);

async function aged(target, daysAgo) {
  const at = new Date(NOW - daysAgo * DAY);
  await utimes(target, at, at);
}

/**
 * A system root with `unpinned` old snapshots nobody pins, and one snapshot of each kind that stays: pinned by the
 * catalogue, by a learner's progress, by an active-lesson summary of another learner store below the private state,
 * by a learner record of the layout before it moved, and one nobody pins yet installed an hour ago.
 */
async function systemRoot(t, unpinned) {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-training-prune-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const system = path.join(root, "system");
  const training = path.join(system, "training");
  const snapshot = async (topicId, revision, daysAgo) => {
    const folder = path.join(training, "content", topicId, revision);
    await mkdir(folder, { recursive: true });
    await writeFile(path.join(folder, "pin.json"), "{}\n");
    await aged(folder, daysAgo);
    return folder;
  };
  const record = async (file, value) => {
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, `${JSON.stringify(value)}\n`);
  };
  const pinOf = (topicId, revision) => ({ topic: { schemaVersion: 1, topicId, release: "1.0.0", commit: revision, topicHash: "a".repeat(64) } });
  const kept = {
    catalogue: await snapshot("intro", commit(1), 30),
    learner: await snapshot("intro", commit(2), 30),
    otherStore: await snapshot("data", commit(3), 30),
    oldLayout: await snapshot("data", commit(4), 30),
    recent: await snapshot("data", commit(5), 0.04)
  };
  await record(path.join(training, "catalogue.json"), { schemaVersion: 1, revision: 1, courses: [{ enabled: false,
    lock: { topics: [{ topicId: "intro", commit: commit(1), manifestHash: "b".repeat(64) }] } }] });
  await record(path.join(system, "editor-private", "training", "learners", "a2V5", "progress.json"),
    { attempts: [{ attemptId: "one", pin: pinOf("intro", commit(2)), ended: { reason: "archived" } }] });
  await record(path.join(system, "editor-private", "trials", "training", "learners", "b3du", "active-lesson.json"),
    { attempt: { pin: pinOf("data", commit(3)) } });
  await record(path.join(training, "users", "a2V5", "progress.json"), { attempts: [{ pin: pinOf("data", commit(4)) }] });
  const removable = [];
  for (let index = 0; index < unpinned; index += 1) {
    const folder = await snapshot(index % 2 ? "intro" : "data", commit(100 + index), 10 + index);
    const lock = path.join(training, ".install-locks", `${path.basename(path.dirname(folder))}-${path.basename(folder)}.lock`);
    await mkdir(path.dirname(lock), { recursive: true });
    await writeFile(lock, "");
    removable.push({ folder, lock });
  }
  // Scratch a killed install left two days ago, and an install's stage still young.
  const oldStage = path.join(training, `.install-${uuid(1)}`);
  const youngStage = path.join(training, `.install-${uuid(2)}`);
  const oldSource = path.join(system, "training-sources", `topic-${uuid(3)}`);
  for (const folder of [oldStage, youngStage, oldSource]) await mkdir(folder, { recursive: true });
  await aged(oldStage, 2);
  await aged(youngStage, 0.01);
  await aged(oldSource, 2);
  return { system, kept, removable, oldStage, youngStage, oldSource };
}

for (const unpinned of [2, 60]) {
  test(`prune lists ${unpinned} unpinned snapshots and old scratch, removes them only with --remove, and keeps every pinned one`, async t => {
    const f = await systemRoot(t, unpinned);
    const listed = await pruneTrainingStorage({ systemRoot: f.system, now: NOW });
    assert.equal(listed.removed, false);
    assert.deepEqual(listed.snapshots.map(entry => entry.path).sort(), f.removable.map(entry => entry.folder).sort());
    assert.deepEqual(listed.scratch.sort(), [f.oldStage, f.oldSource].sort());
    assert.equal(listed.kept, 5);
    for (const { folder } of f.removable) assert.equal(await exists(folder), true, "a listing removes nothing");

    const removed = await pruneTrainingStorage({ systemRoot: f.system, remove: true, now: NOW });
    assert.equal(removed.removed, true);
    assert.deepEqual(removed.busy, []);
    for (const { folder, lock } of f.removable) {
      assert.equal(await exists(folder), false, folder);
      assert.equal(await exists(lock), false, lock);
    }
    for (const folder of [f.oldStage, f.oldSource]) assert.equal(await exists(folder), false, folder);
    for (const folder of [...Object.values(f.kept), f.youngStage]) assert.equal(await exists(folder), true, folder);
  });
}

test("a learner record prune can't read removes nothing, and says which", async t => {
  const f = await systemRoot(t, 2);
  const broken = path.join(f.system, "editor-private", "training", "learners", "Y3k", "progress.json");
  await mkdir(path.dirname(broken), { recursive: true });
  await writeFile(broken, "{ not json");
  assert.deepEqual((await pruneTrainingStorage({ systemRoot: f.system, now: NOW })).unreadable.map(entry => entry.path), [broken]);
  await assert.rejects(pruneTrainingStorage({ systemRoot: f.system, remove: true, now: NOW }),
    error => error.message.startsWith("Nothing was removed: 1 learner or catalogue record(s) could not be read") && error.message.includes(broken));
  for (const { folder } of f.removable) assert.equal(await exists(folder), true, folder);
});

test("vibe64 training prune lists by default and refuses anything but --remove", async t => {
  const f = await systemRoot(t, 2);
  const written = [];
  assert.equal(await runTrainingCli(["prune", f.system], { write: text => written.push(text) }), 0);
  const listed = JSON.parse(written[0]);
  assert.deepEqual([listed.ok, listed.removed, listed.snapshots.length], [true, false, 2]);
  for (const { folder } of f.removable) assert.equal(await exists(folder), true, folder);
  await assert.rejects(runTrainingCli(["prune", f.system, "--yes"]), /Usage: vibe64 training prune <system-root> \[--remove\]/u);
});
