// Core's state upgrade publisher: an apply's backups, its manifest and each file it publishes reach the disk before it
// goes on, so a power cut after any step leaves what the step wrote, whole.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { publishStateUpgradeFiles, stateUpgradeRunBackupRoots } from "@local/vibe64-core/server/stateUpgradeFiles";
import { assertDurablyReplaced, traceDurableWrites } from "./durableWriteTrace.js";

// An upgrade that prepares again from what the state holds keeps each run's backups in a folder of its own. A rerun of
// an apply the ledger records begun resumes in the folder that apply marked with its begun time, keeping the copies it
// made, rather than copying everything again into a new retry-N folder each time it stops; a folder without that mark
// (a run before begun entries, which a rolled-back release may have made stale since) is kept, and a new one taken.
test("a rerun of a begun apply resumes in the backup folder it marked, and a folder without its mark gets a new one", async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-run-backups-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const backupRoot = path.join(root, "state/upgrades/backups/20261130-chat-history-revisions");
  const roots = (begunAt, apply) => stateUpgradeRunBackupRoots(backupRoot, { begunAt, apply });
  // The first apply's check, before anything is begun, then its apply, which marks its folder before its first copy.
  assert.deepEqual(await roots(null, false), { current: backupRoot, earlier: [], resumed: false });
  assert.deepEqual(await roots("2026-12-01T10:00:00.000Z", true), { current: backupRoot, earlier: [], resumed: false });
  await writeFile(path.join(backupRoot, "copied-before-it-stopped"), "copy");
  // The rerun of that begun apply, its check and its apply: the same folder, its copies kept.
  for (const apply of [false, true]) {
    assert.deepEqual(await roots("2026-12-01T10:00:00.000Z", apply), { current: backupRoot, earlier: [], resumed: true });
  }
  assert.deepEqual((await readdir(backupRoot)).filter(name => name.startsWith("retry-")), []);
  // Another begun apply: a new folder, the earlier one kept as it is.
  const retry = path.join(backupRoot, "retry-2");
  assert.deepEqual(await roots("2026-12-02T10:00:00.000Z", true), { current: retry, earlier: [backupRoot], resumed: false });
  assert.deepEqual(await roots("2026-12-02T10:00:00.000Z", false), { current: retry, earlier: [backupRoot], resumed: true });
  assert.equal(await readFile(path.join(backupRoot, "copied-before-it-stopped"), "utf8"), "copy");
  // A folder an earlier release's run left, with no mark: a new folder.
  const unmarked = path.join(root, "state/upgrades/backups/20261124-chat-transcript-log");
  await mkdir(path.join(unmarked, "before"), { recursive: true });
  assert.deepEqual(await stateUpgradeRunBackupRoots(unmarked, { begunAt: "2026-12-01T10:00:00.000Z", apply: false }),
    { current: path.join(unmarked, "retry-2"), earlier: [unmarked], resumed: false });
});

test("an apply syncs each backup, its manifest and each published file before its rename, and their folders after", async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-upgrade-files-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const systemRoot = path.join(root, "state");
  const record = path.join(systemRoot, "projects/demo/records/one.txt");
  await mkdir(path.dirname(record), { recursive: true });
  await writeFile(record, "old\n");
  const backupRoot = path.join(systemRoot, "upgrades/backups/example");
  const relative = path.relative(systemRoot, record);
  const events = await traceDurableWrites(t);
  await publishStateUpgradeFiles({ systemRoot, apply: true, backupRoot, report() {},
    async prepareUpdates() { return [{ filePath: record, original: "old\n", contents: "new\n" }]; } });
  assert.equal(await readFile(record, "utf8"), "new\n");
  const copies = [path.join(backupRoot, "before", relative), path.join(backupRoot, "after", relative)];
  for (const file of [...copies, path.join(backupRoot, "manifest.json"), record]) assertDurablyReplaced(events, file);
  // Each folder made for a backup is an entry of its parent, synced too.
  const synced = new Set(events.filter((event) => event.op === "fsync").map((event) => event.path));
  for (const copy of copies) {
    for (let folder = path.dirname(copy); folder !== systemRoot; folder = path.dirname(folder)) {
      assert.ok(synced.has(path.dirname(folder)), `${folder}'s entry in its parent was not synced`);
    }
  }
});
