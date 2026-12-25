// Core's state upgrade publisher: an apply's backups, its manifest and each file it publishes reach the disk before it
// goes on, so a power cut after any step leaves what the step wrote, whole.
import assert from "node:assert/strict";
import { lstat, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createStateUpgradePlan, publishStateUpgradeFiles, stateUpgradeRunBackupRoots } from "@local/vibe64-core/server/stateUpgradeFiles";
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

// Security pass, 24 Dec 2026 (D13): an upgrade staged what it prepares in a folder in the temporary folder, which every
// session's commands write as the editor's own user, so a session could replace a staged file before the apply copied
// it into the state; a 0700 folder or an owner check cannot keep out the same user. It now stages below the editor's
// private state, which every session has hidden: a temporary folder a session made unusable (here a file) is never used.
test("an upgrade stages what it prepares below the editor's private state, never in the temporary folder", async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-upgrade-staging-"));
  const before = process.env.TMPDIR;
  t.after(async () => {
    if (before === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = before;
    await rm(root, { recursive: true, force: true });
  });
  const systemRoot = path.join(root, "state");
  const input = path.join(systemRoot, "records");
  const record = path.join(input, "one.txt");
  await mkdir(input, { recursive: true });
  await writeFile(record, "old\n");
  process.env.TMPDIR = path.join(root, "planted-tmp");
  await writeFile(process.env.TMPDIR, "planted by a session\n");
  const privateRoot = path.join(systemRoot, "editor-private");
  const roots = [];
  const plan = createStateUpgradePlan();
  const publish = (apply) => publishStateUpgradeFiles({ systemRoot, apply, backupRoot: path.join(systemRoot, "upgrades/backups/example"),
    plan, inputs: async () => [input], report() {},
    async prepareUpdates(temporaryRoot) {
      roots.push(temporaryRoot);
      const replacementPath = path.join(temporaryRoot, "one.txt");
      await writeFile(replacementPath, "new\n", { mode: 0o600 });
      return [{ filePath: record, original: "old\n", replacementPath }];
    } });
  // The check keeps its staged preparation for the apply, which publishes it.
  await publish(false);
  assert.equal(roots.length, 1);
  assert.equal(path.dirname(roots[0]), privateRoot, roots[0]);
  assert.equal((await lstat(privateRoot)).mode & 0o777, 0o700, "a private state made for the staging is 0700");
  await publish(true);
  assert.equal(roots.length, 1, "the apply published what its check staged");
  assert.equal(await readFile(record, "utf8"), "new\n");
  // The staging folder is removed, and the private state made for it with it.
  await assert.rejects(lstat(privateRoot), { code: "ENOENT" });
  // A private state already there keeps everything else it holds.
  await writeFile(record, "old\n");
  await rm(path.join(systemRoot, "upgrades"), { recursive: true });
  await mkdir(path.join(privateRoot, "kept"), { recursive: true, mode: 0o700 });
  await publishStateUpgradeFiles({ systemRoot, apply: true, backupRoot: path.join(systemRoot, "upgrades/backups/example"), report() {},
    async prepareUpdates(temporaryRoot) {
      roots.push(temporaryRoot);
      return [{ filePath: record, original: "old\n", contents: "new\n" }];
    } });
  assert.equal(path.dirname(roots[1]), privateRoot, roots[1]);
  assert.deepEqual(await readdir(privateRoot), ["kept"]);
});

// Security pass, 24 Dec 2026 (G27): D13's staging below the private state took the root an upgrade publishes into as its
// state root, so the provider credentials' clearing, which publishes below the filesystem's root, staged in
// /editor-private, and every check made the private state, and a missing state root, that it then left behind.
test("a check makes nothing in its state, and staging needs a state root, never the filesystem's root", async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-upgrade-staging-root-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  let checks = 0;
  const check = (systemRoot, options = {}) => publishStateUpgradeFiles({ systemRoot, apply: false,
    backupRoot: path.join(systemRoot, "editor-private/upgrades/backups", `check-${checks += 1}`), report() {}, prepareUpdates: async () => [], ...options });
  // A state root that does not exist stays so.
  const missing = path.join(root, "missing", "state");
  let scratch = null;
  await check(missing, { async prepareUpdates(temporaryRoot) {
    scratch = temporaryRoot;
    return [];
  } });
  await assert.rejects(lstat(path.join(root, "missing")), { code: "ENOENT" });
  assert.equal(path.dirname(scratch), path.join(missing, "editor-private"));
  // One without private state keeps none.
  const systemRoot = path.join(root, "state");
  await mkdir(path.join(systemRoot, "records"), { recursive: true });
  await check(systemRoot);
  assert.deepEqual(await readdir(systemRoot), ["records"]);
  assert.equal(checks, 2);
  // The filesystem's root is no state root: refused before anything is prepared or written.
  let prepared = false;
  await assert.rejects(publishStateUpgradeFiles({ systemRoot: path.parse(root).root, apply: true, backupRoot: path.join(root, "backups/none"),
    report() {}, async prepareUpdates() {
      prepared = true;
      return [];
    } }), /was given no state root/u);
  assert.equal(prepared, false);
  // An upgrade that publishes outside its state stages in its own state.
  const outside = path.join(root, "outside.txt");
  await writeFile(outside, "old\n");
  const roots = [];
  await publishStateUpgradeFiles({ systemRoot: path.parse(root).root, stateRoot: systemRoot, apply: true,
    backupRoot: path.join(systemRoot, "editor-private/upgrades/backups/example"), report() {},
    async prepareUpdates(temporaryRoot) {
      roots.push(temporaryRoot);
      return [{ filePath: outside, original: "old\n", contents: "new\n" }];
    } });
  assert.equal(path.dirname(roots[0]), path.join(systemRoot, "editor-private"));
  assert.equal(await readFile(outside, "utf8"), "new\n");
});
