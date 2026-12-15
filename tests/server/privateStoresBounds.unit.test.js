import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, truncate, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import * as stateUpgrades from "../../packages/vibe64-core/src/server/stateUpgrades.js";

// An upgrade's cost follows what it changes, never what is stored (docs/state-upgrades.md, the size rule). The stores'
// move (20261201) renames: on a workspace with GBs of archives and backups and thousands of files, its check and
// apply read no file's contents, so the bytes they read, their memory and their time stay those of a small one. The
// removal of release 20's old copies (20261202) deletes them unread, from its record. Release 20's copy read every byte
// about seven times, and its removal three: 4 min 42 s and 13 GB of page cache on a hosted workspace. The publishing
// store's move (20261203-publishing-private-store) renames one folder, after an lstat of each entry in it.
const MOVE_ID = "20261201-private-secret-stores";
const REMOVAL_ID = "20261202-former-secret-stores-removed";
const TRANSCRIPTS_ID = "20261203-archived-learn-transcripts";
// The sessions' given values' move follows; sessionSecretsUpgrade.unit.test.js bounds its owner against real session records.
const VALUES_ID = "20261203-session-secret-values";
const PUBLISHING_ID = "20261203-publishing-private-store";
// The session trusted records' move follows; trustedSessionRecords.unit.test.js bounds it against real session records.
const RECORDS_ID = "20261203-trusted-records";
// The plans' Review-only step follows; planReviewOnlyUpgrade.unit.test.js runs its owner against real session records.
const REVIEW_ONLY_ID = "20261205-plan-review-only";
const NEVER_WAIT_ID = "20261211-requests-never-wait";
const PLAN_ON_FLAG_ID = "20261215-plan-on-flag";
const moveSessionSecretValues = async () => {};
const upgradePlanReviewOnly = async () => {};
const upgradeRequestsNeverWait = async () => {};
const upgradePlanOnFlag = async () => {};
const MiB = 1024 * 1024;
const GiB = 1024 * MiB;
// What a run may read at all (its ledger, a bundle's lifecycle journal, release 20's record), and what a large
// workspace may add to it.
const READ_BOUND = 4 * MiB;
const READ_GROWTH = 2 * MiB;
const MEMORY_GROWTH = 96 * MiB;
// A large apply's whole time on a busy test host; release 20's copy of the large state takes minutes.
const LARGE_APPLY_MS = 30_000;

/** The bytes this process has read through read calls so far (rchar) and from the disk (read_bytes). */
function bytesRead() {
  const fields = Object.fromEntries(readFileSync("/proc/self/io", "utf8").trim().split("\n")
    .map(line => line.split(": ")).map(([key, value]) => [key, Number(value)]));
  return { rchar: fields.rchar, disk: fields.read_bytes };
}

async function measured(work) {
  const before = bytesRead();
  const started = performance.now();
  const result = await work();
  const after = bytesRead();
  return { result, ms: performance.now() - started, read: after.rchar - before.rchar, disk: after.disk - before.disk,
    maxRssBytes: process.resourceUsage().maxRSS * 1024 };
}

async function put(root, relative, contents) {
  await mkdir(path.dirname(path.join(root, relative)), { recursive: true });
  await writeFile(path.join(root, relative), contents);
}

/** A file of size bytes that holds no data blocks: GBs cost the test nothing unless the code reads them. */
async function sparse(root, relative, size) {
  await put(root, relative, "");
  await truncate(path.join(root, relative), size);
}

const finished = slug => JSON.stringify({ kind: "vibe64.project-archive-lifecycle", slug,
  steps: { "resources-removed": true, "source-removed": true, "state-removal-started": true, "state-removed": true } });

/**
 * A workspace's stores as release 19 left them: small, or large (GBs of backups and archives, thousands of backup
 * files, hundreds of transcripts and projects, and thousands of files beside them that never move).
 */
async function workspace(t, large) {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-private-stores-bounds-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const systemRoot = path.join(root, "state");
  await stateUpgrades.recordStateUpgradeBaseline({ systemRoot, report() {} });
  const ledgerPath = path.join(systemRoot, "editor-private/upgrades/applied.json");
  const ledger = JSON.parse(await readFile(ledgerPath, "utf8"));
  ledger.applied = ledger.applied.slice(0, ledger.applied.findIndex(entry => entry.id === MOVE_ID));
  await writeFile(ledgerPath, JSON.stringify(ledger));
  const scale = large ? { backups: 3000, bigBackups: 4, bundles: 30, transcripts: 200, projects: 60, beside: 5000 }
    : { backups: 3, bigBackups: 1, bundles: 1, transcripts: 1, projects: 1, beside: 3 };
  const files = [];
  await put(systemRoot, "ai-connections/connections.json", "{}");
  await put(systemRoot, "ai-connections/codex/p/connection.json", "{}");
  for (let index = 0; index < scale.backups; index += 1) {
    files.push(`upgrades/backups/2026110${index % 9}-upgrade/f${index}.json`);
    await put(systemRoot, files.at(-1), "{\"backup\":true}");
  }
  for (let index = 0; index < scale.bigBackups; index += 1) {
    files.push(`upgrades/backups/20261110-archived-closing-chats/big${index}.tar`);
    await sparse(systemRoot, files.at(-1), large ? 512 * MiB : MiB);
  }
  for (let index = 0; index < scale.bundles; index += 1) {
    const bundle = `project-archives/p${index}/20261101T10000${index}000Z-p${index}`;
    await put(systemRoot, `${bundle}/manifest.json`, "{}");
    await put(systemRoot, `${bundle}/lifecycle.json`, finished(`p${index}`));
    await sparse(systemRoot, `${bundle}/runtime-state.tgz`, large ? 20 * MiB : MiB);
    files.push(`${bundle}/manifest.json`, `${bundle}/lifecycle.json`, `${bundle}/runtime-state.tgz`);
  }
  for (let index = 0; index < scale.transcripts; index += 1) {
    files.push(`colleague/owner/learn/t${index}.json`);
    await put(systemRoot, files.at(-1), "{}");
  }
  for (let index = 0; index < scale.projects; index += 1) {
    files.push(`projects/k${index}/env/user-values.json`);
    await put(systemRoot, files.at(-1), "{}");
  }
  for (let index = 0; index < scale.beside; index += 1) {
    await put(systemRoot, `projects/k0/sessions/s${index}/record.json`, "{\"stays\":true}");
  }
  return { systemRoot, ledgerPath, files, bytes: large ? (4 * 512 + 30 * 20) * MiB : 0 };
}

/** The same workspace as release 20's copy left it: private copies, its record naming each, its upgrade recorded. */
async function copiedByRelease20(t, large) {
  const w = await workspace(t, large);
  const copied = {};
  for (const relative of w.files) copied[relative] = "0".repeat(64);
  for (const relative of ["ai-connections/connections.json", "ai-connections/codex/p/connection.json"]) copied[relative] = "0".repeat(64);
  await put(w.systemRoot, "editor-private/converted-stores.json", JSON.stringify({ version: 1, copied, allStores: true }));
  const ledger = JSON.parse(await readFile(w.ledgerPath, "utf8"));
  ledger.applied.push({ id: MOVE_ID, completedAt: new Date().toISOString() });
  await writeFile(w.ledgerPath, JSON.stringify(ledger));
  return w;
}

test("the stores' move reads, holds and takes the same on a workspace with GBs of archives and thousands of files as on a small one", async t => {
  const runs = {};
  for (const [name, large] of [["small", false], ["large", true]]) {
    const w = await workspace(t, large);
    const check = await measured(() => stateUpgrades.runStateUpgrades({ systemRoot: w.systemRoot, report() {}, moveSessionSecretValues, upgradePlanReviewOnly, upgradeRequestsNeverWait, upgradePlanOnFlag }));
    const apply = await measured(() => stateUpgrades.runStateUpgrades({ systemRoot: w.systemRoot, apply: true, report() {}, moveSessionSecretValues, upgradePlanReviewOnly, upgradeRequestsNeverWait, upgradePlanOnFlag }));
    assert.deepEqual(apply.result.applied, [MOVE_ID, REMOVAL_ID, TRANSCRIPTS_ID, VALUES_ID, PUBLISHING_ID, RECORDS_ID, REVIEW_ONLY_ID, NEVER_WAIT_ID, PLAN_ON_FLAG_ID]);
    runs[name] = { check, apply, files: w.files.length, bytes: w.bytes };
  }
  const summary = JSON.stringify(Object.fromEntries(Object.entries(runs).map(([name, { check, apply, files, bytes }]) =>
    [name, { files, gib: bytes / GiB, checkRead: check.read, applyRead: apply.read, applyDisk: apply.disk,
      checkMs: Math.round(check.ms), applyMs: Math.round(apply.ms) }])));
  for (const phase of ["check", "apply"]) {
    for (const name of ["small", "large"]) assert.ok(runs[name][phase].read < READ_BOUND, `${name} ${phase}: ${summary}`);
    assert.ok(runs.large[phase].read - runs.small[phase].read < READ_GROWTH, `${phase} read grows: ${summary}`);
  }
  assert.ok(runs.large.apply.maxRssBytes - runs.small.check.maxRssBytes < MEMORY_GROWTH, `memory grows: ${summary}`);
  assert.ok(runs.large.apply.ms < LARGE_APPLY_MS, `large apply time: ${summary}`);
  t.diagnostic(summary);
});

test("the removal of release 20's old copies reads only its record, however much they hold", async t => {
  const runs = {};
  for (const [name, large] of [["small", false], ["large", true]]) {
    const w = await copiedByRelease20(t, large);
    const apply = await measured(() => stateUpgrades.runStateUpgrades({ systemRoot: w.systemRoot, apply: true, report() {}, moveSessionSecretValues, upgradePlanReviewOnly, upgradeRequestsNeverWait, upgradePlanOnFlag }));
    assert.deepEqual(apply.result.applied, [REMOVAL_ID, TRANSCRIPTS_ID, VALUES_ID, PUBLISHING_ID, RECORDS_ID, REVIEW_ONLY_ID, NEVER_WAIT_ID, PLAN_ON_FLAG_ID]);
    runs[name] = apply;
  }
  const summary = JSON.stringify(Object.fromEntries(Object.entries(runs).map(([name, run]) =>
    [name, { read: run.read, disk: run.disk, ms: Math.round(run.ms) }])));
  for (const name of ["small", "large"]) assert.ok(runs[name].read < READ_BOUND, `${name}: ${summary}`);
  assert.ok(runs.large.read - runs.small.read < READ_GROWTH, `read grows: ${summary}`);
  assert.ok(runs.large.ms < LARGE_APPLY_MS, `large removal time: ${summary}`);
  t.diagnostic(summary);
});

/**
 * A workspace whose ledger waits only for the publishing store's move, small or large: the store as publishing writes it
 * (its keys file, sparse GBs in the large one, its index and the licences), beside thousands of files and GBs of
 * archives that never move.
 */
async function publishingWorkspace(t, large) {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-publishing-store-bounds-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const systemRoot = path.join(root, "state");
  await stateUpgrades.recordStateUpgradeBaseline({ systemRoot, report() {} });
  const ledgerPath = path.join(systemRoot, "editor-private/upgrades/applied.json");
  const ledger = JSON.parse(await readFile(ledgerPath, "utf8"));
  ledger.applied = ledger.applied.slice(0, ledger.applied.findIndex(entry => entry.id === PUBLISHING_ID));
  await writeFile(ledgerPath, JSON.stringify(ledger));
  const scale = large ? { keys: GiB, beside: 5000, archives: 30 } : { keys: 4096, beside: 3, archives: 1 };
  await sparse(systemRoot, "publishing/keys/keys.age", scale.keys);
  await put(systemRoot, "publishing/keys/keys-index.json", JSON.stringify({ contract: "vibe64.publishing-keys-index.v1", entries: [] }));
  await put(systemRoot, "publishing/licences.json", JSON.stringify({ contract: "vibe64.publishing-licences.v1", accepted: [] }));
  for (let index = 0; index < scale.beside; index += 1) {
    await put(systemRoot, `projects/k0/sessions/s${index}/record.json`, "{\"stays\":true}");
  }
  for (let index = 0; index < scale.archives; index += 1) {
    await sparse(systemRoot, `editor-private/project-archives/p${index}/20261101T10000${index}000Z-p${index}/runtime-state.tgz`,
      large ? 64 * MiB : MiB);
  }
  return { systemRoot, bytes: large ? GiB + 30 * 64 * MiB : 0 };
}

test("the publishing store's move reads, holds and takes the same with a GB keys file beside thousands of files as on a small workspace", async t => {
  const runs = {};
  for (const [name, large] of [["small", false], ["large", true]]) {
    const w = await publishingWorkspace(t, large);
    const check = await measured(() => stateUpgrades.runStateUpgrades({ systemRoot: w.systemRoot, report() {}, moveSessionSecretValues, upgradePlanReviewOnly, upgradeRequestsNeverWait, upgradePlanOnFlag }));
    const apply = await measured(() => stateUpgrades.runStateUpgrades({ systemRoot: w.systemRoot, apply: true, report() {}, moveSessionSecretValues, upgradePlanReviewOnly, upgradeRequestsNeverWait, upgradePlanOnFlag }));
    assert.deepEqual(check.result.pending, [PUBLISHING_ID, RECORDS_ID, REVIEW_ONLY_ID, NEVER_WAIT_ID, PLAN_ON_FLAG_ID]);
    assert.deepEqual(apply.result.applied, [PUBLISHING_ID, RECORDS_ID, REVIEW_ONLY_ID, NEVER_WAIT_ID, PLAN_ON_FLAG_ID]);
    runs[name] = { check, apply, bytes: w.bytes };
  }
  const summary = JSON.stringify(Object.fromEntries(Object.entries(runs).map(([name, { check, apply, bytes }]) =>
    [name, { gib: bytes / GiB, checkRead: check.read, applyRead: apply.read, applyDisk: apply.disk,
      checkMs: Math.round(check.ms), applyMs: Math.round(apply.ms) }])));
  for (const phase of ["check", "apply"]) {
    for (const name of ["small", "large"]) assert.ok(runs[name][phase].read < READ_BOUND, `${name} ${phase}: ${summary}`);
    assert.ok(runs.large[phase].read - runs.small[phase].read < READ_GROWTH, `${phase} read grows: ${summary}`);
  }
  assert.ok(runs.large.apply.maxRssBytes - runs.small.check.maxRssBytes < MEMORY_GROWTH, `memory grows: ${summary}`);
  assert.ok(runs.large.apply.ms < LARGE_APPLY_MS, `large apply time: ${summary}`);
  t.diagnostic(summary);
});
