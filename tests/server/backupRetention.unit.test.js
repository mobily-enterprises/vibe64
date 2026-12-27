import assert from "node:assert/strict";
import fsPromises, { mkdtemp, mkdir, readFile, readdir, rename, rm, symlink, utimes, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { maintainProjectBackups, withProjectBackupsLock } from "../../packages/vibe64-runtime/src/server/projectBackups.js";
import { maintainStateUpgradeBackups } from "../../packages/vibe64-core/src/server/stateUpgrades.js";

async function fixture(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), "backup-retention-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

test("project retention previews without mutation, expires old files, and retains fresh writes and links", async (t) => {
  const stateRoot = await fixture(t);
  const root = path.join(stateRoot, "backups");
  await mkdir(path.join(root, "nested"), { recursive: true });
  await writeFile(path.join(root, "nested/old.txt"), "old backup");
  await writeFile(path.join(root, "recent.txt"), "recent backup");
  await writeFile(path.join(stateRoot, "outside.txt"), "protected");
  await symlink(path.join(stateRoot, "outside.txt"), path.join(root, "link"));
  const now = Date.now() + 15 * 86400000;
  await utimes(path.join(root, "recent.txt"), now / 1000, now / 1000);
  const dry = await maintainProjectBackups({ stateRoot, now, dryRun: true });
  assert.ok(dry.eligibleBytes > 0);
  assert.equal(dry.reclaimedBytes, 0);
  assert.equal(await readFile(path.join(root, "nested/old.txt"), "utf8"), "old backup");
  await assert.rejects(readdir(path.join(stateRoot, "locks")), { code: "ENOENT" });
  await withProjectBackupsLock(stateRoot, async () => {
    await assert.rejects(maintainProjectBackups({ stateRoot, now }), { code: "project_backups_busy" });
  });
  const applied = await maintainProjectBackups({ stateRoot, now });
  assert.equal(applied.reclaimedBytes, dry.eligibleBytes);
  assert.deepEqual(await readdir(path.join(root, "nested")), []);
  assert.equal(await readFile(path.join(root, "recent.txt"), "utf8"), "recent backup");
  assert.equal(await readFile(path.join(stateRoot, "outside.txt"), "utf8"), "protected");
  assert.equal(applied.issues[0].code, "project_backups_entry_unverified");
});

test("copied old timestamps get a fresh retention window and symlink roots are refused", async (t) => {
  const stateRoot = await fixture(t);
  const root = path.join(stateRoot, "backups");
  await mkdir(root);
  await writeFile(path.join(root, "copy.txt"), "old source, new backup");
  await utimes(path.join(root, "copy.txt"), 1, 1);
  assert.equal((await maintainProjectBackups({ stateRoot })).reclaimedBytes, 0);
  await rm(root, { recursive: true });
  await symlink(stateRoot, root);
  assert.equal((await maintainProjectBackups({ stateRoot })).issues[0].code, "project_backups_path_unverified");
});

test("project retention removes an expired file through its held folder, never through a link swapped in for the folder after its last check", async (t) => {
  const stateRoot = await fixture(t);
  const root = path.join(stateRoot, "backups");
  await mkdir(path.join(root, "nested"), { recursive: true });
  await writeFile(path.join(root, "nested/old.txt"), "old backup");
  // A file of the editor's own, of the same name, in a folder the agent can name.
  await mkdir(path.join(stateRoot, "victim"));
  await writeFile(path.join(stateRoot, "victim/old.txt"), "protected");
  const realLstat = fsPromises.lstat;
  let looks = 0;
  // The agent swaps the folder for a link to the editor's folder just after retention's last look at the file,
  // before it is removed: the window a removal by path leaves open.
  fsPromises.lstat = async (target, ...rest) => {
    const info = await realLstat(target, ...rest);
    if (path.basename(String(target)) === "old.txt" && ++looks === 2) {
      await rename(path.join(root, "nested"), path.join(root, "moved"));
      await symlink(path.join(stateRoot, "victim"), path.join(root, "nested"));
    }
    return info;
  };
  syncBuiltinESMExports();
  let applied;
  try {
    applied = await maintainProjectBackups({ stateRoot, now: Date.now() + 15 * 86400000 });
  } finally {
    fsPromises.lstat = realLstat;
    syncBuiltinESMExports();
  }
  assert.equal(looks, 2, "the file was looked at, then rechecked, before its removal");
  assert.equal(await readFile(path.join(stateRoot, "victim/old.txt"), "utf8"), "protected", "nothing the link leads to is removed");
  assert.deepEqual(await readdir(path.join(root, "moved")), [], "the expired file itself is removed, in the folder that was held");
  assert.ok(applied.reclaimedBytes > 0);
});

test("project retention past its scan limit keeps what it removed, says it stopped early, and the next run goes on", async (t) => {
  const stateRoot = await fixture(t);
  const root = path.join(stateRoot, "backups");
  await mkdir(path.join(root, "nested"), { recursive: true });
  for (let index = 0; index < 12; index += 1) {
    await writeFile(path.join(root, index % 2 ? "nested" : "", `old-${index}.txt`), "old backup");
  }
  const now = Date.now() + 15 * 86400000;
  const first = await maintainProjectBackups({ stateRoot, now, scanLimit: 5 });
  assert.equal(first.status, "partial");
  assert.deepEqual(first.issues.map(({ code }) => code), ["project_backups_scan_limit"]);
  assert.ok(first.reclaimedBytes > 0, "what the run removed before its limit is reported");
  let runs = 1;
  while ((await maintainProjectBackups({ stateRoot, now, scanLimit: 5 })).status === "partial") {
    runs += 1;
    assert.ok(runs < 10, "each run goes on past what the last one removed");
  }
  assert.deepEqual(await readdir(path.join(root, "nested")), []);
  assert.deepEqual((await readdir(root)).sort(), ["nested"]);
});

// Each run started again at the top, and only got further because the expired files it removed stopped counting: with
// as many kept files as its limit before an expired one, every run stopped at the same place and never reached it.
test("project retention goes on where the last run stopped, past files it keeps, and reaches an expired file behind them", async (t) => {
  const stateRoot = await fixture(t);
  const root = path.join(stateRoot, "backups");
  const now = Date.now() + 15 * 86400000;
  await mkdir(path.join(root, "a"), { recursive: true });
  await mkdir(path.join(root, "b"));
  for (const name of ["one", "two", "three"]) {
    await writeFile(path.join(root, "a", name), "fresh backup");
    await utimes(path.join(root, "a", name), now / 1000, now / 1000);
  }
  await writeFile(path.join(root, "b", "old"), "old backup");
  const statuses = [];
  for (let run = 0; run < 4 && statuses.at(-1) !== "success"; run += 1) {
    statuses.push((await maintainProjectBackups({ stateRoot, now, scanLimit: 3 })).status);
  }
  assert.deepEqual(await readdir(path.join(root, "b")), [], "the expired file behind the kept ones is removed");
  assert.deepEqual((await readdir(path.join(root, "a"))).sort(), ["one", "three", "two"], "the fresh files stay");
  assert.equal(statuses.at(-1), "success", `a run reaches the end: ${statuses}`);
  // Having reached the end, the next run starts at the top again.
  assert.equal((await maintainProjectBackups({ stateRoot, now, scanLimit: 3 })).status, "partial");
});

test("project retention reports unverified entries once, with their count, however many there are", async (t) => {
  const issuesFor = async (links) => {
    const stateRoot = await fixture(t);
    const root = path.join(stateRoot, "backups");
    await mkdir(root);
    for (let index = 0; index < links; index += 1) await symlink(stateRoot, path.join(root, `link-${index}`));
    return (await maintainProjectBackups({ stateRoot })).issues;
  };
  const few = await issuesFor(2);
  const many = await issuesFor(40);
  assert.equal(few.length, 1);
  assert.equal(many.length, few.length, "the issues do not grow with the entries");
  assert.deepEqual(many, [{ code: "project_backups_entry_unverified", count: 40 }]);
});

test("upgrade retention requires a valid completion ledger, age and an idle upgrade lock", async (t) => {
  const systemRoot = await fixture(t);
  // The ledger, the lock and the backups are all in the editor's private state.
  const ledgerRoot = path.join(systemRoot, "editor-private/upgrades");
  const root = ledgerRoot;
  await mkdir(ledgerRoot, { recursive: true });
  const id = "20260923-codex-login-id";
  for (const name of [id, "20260923-routing-v2", "manual-recovery"]) {
    await mkdir(path.join(root, "backups", name), { recursive: true });
    await writeFile(path.join(root, "backups", name, "copy.json"), "sensitive recovery bytes");
  }
  const ledger = JSON.stringify({ version: 1, applied: [{ id, completedAt: new Date().toISOString() }] });
  await writeFile(path.join(ledgerRoot, "applied.json"), ledger);
  assert.equal((await maintainStateUpgradeBackups({ systemRoot })).reclaimedBytes, 0);
  const now = Date.now() + 15 * 86400000;
  const dry = await maintainStateUpgradeBackups({ systemRoot, now, dryRun: true });
  assert.ok(dry.eligibleBytes > 0);
  assert.equal((await readdir(path.join(root, "backups"))).length, 3);
  await writeFile(path.join(ledgerRoot, "apply.lock"), "running");
  assert.equal((await maintainStateUpgradeBackups({ systemRoot, now })).status, "busy");
  assert.equal((await maintainStateUpgradeBackups({ systemRoot, now, dryRun: true })).status, "busy");
  await rm(path.join(ledgerRoot, "apply.lock"));
  const applied = await maintainStateUpgradeBackups({ systemRoot, now });
  assert.equal(applied.reclaimedBytes, dry.eligibleBytes);
  assert.deepEqual((await readdir(path.join(root, "backups"))).sort(), ["20260923-routing-v2", "manual-recovery"]);
  assert.equal(await readFile(path.join(ledgerRoot, "applied.json"), "utf8"), ledger);
  await writeFile(path.join(ledgerRoot, "applied.json"), "invalid");
  await assert.rejects(maintainStateUpgradeBackups({ systemRoot, now }), /not valid JSON/);
  await assert.rejects(readFile(path.join(ledgerRoot, "apply.lock")), { code: "ENOENT" });
});
