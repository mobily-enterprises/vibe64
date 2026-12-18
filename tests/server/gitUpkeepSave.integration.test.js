import assert from "node:assert/strict";
import { access, writeFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { git } from "./connectedCopiesTestHelpers.js";
import { MANY_PACKS, addPacks, packCount } from "./gitPackTestHelpers.js";
import { runVibe64AgentWriteExclusive } from "../../packages/vibe64-runtime/src/server/agentWriteLock.js";
import { PERSON, bounded, twoSessions } from "./agentSessionSaveFixture.js";

// Git 2.54's automatic maintenance, started detached after a commit and ended with the command that started it, left
// objects/pack/multi-pack-index.lock behind, and every later run wrote a whole pack it could not then delete: a
// workspace's repository reached 216 packs. After each Save Vibe64 keeps the session's repositories up itself: the lock
// no process holds goes, and maintenance runs in the foreground.
test("a Save clears a dead maintenance run's lock in the session's source and packs what grew, losing nothing", async (t) => {
  const p = await twoSessions(t);
  const { alpha } = p.sessions;
  const tip = await addPacks(alpha.sourcePath);
  await git(alpha.sourcePath, ["multi-pack-index", "write"]);
  const gitDir = path.join(alpha.sourcePath, ".git");
  const lock = path.join(gitDir, "objects", "pack", "multi-pack-index.lock");
  await writeFile(lock, "");
  assert.ok(await packCount(gitDir) >= MANY_PACKS);
  await writeFile(path.join(alpha.sourcePath, "shared.txt"), "saved over many packs\n");

  const saved = await bounded(p.work.saveToCurrentDestination("alpha", { vibe64User: PERSON }), "alpha's Save");

  assert.equal(saved.ok, true, saved.error);
  // The Save answered first; its upkeep is the editor's own tracked work after it.
  await Promise.allSettled(p.state.shutdownWork);
  assert.equal(await p.canonicalFile("shared.txt"), "saved over many packs");
  await assert.rejects(access(lock), { code: "ENOENT" });
  assert.ok(await packCount(gitDir) <= 2, `packs left: ${await packCount(gitDir)}`);
  await git(alpha.sourcePath, ["fsck", "--no-progress", "--no-dangling"]);
  assert.equal(await git(alpha.sourcePath, ["rev-list", "--count", tip]), String(MANY_PACKS));
  // The canonical repository and its backups, which the Save pushed to, start no maintenance of their own either.
  assert.equal(await p.canonicalGit(["config", "--local", "maintenance.auto"]), "false");
});

// A session nobody saves or updates for days still gathers packs and leftovers; a host's hourly pass keeps its
// repositories up too, but only while the session is idle: no agent run, and no Save, Update or other repository
// write holding its agent-write lock.
test("an idle session's repositories are kept up on request; a session at work is left alone", async (t) => {
  const p = await twoSessions(t);
  const { alpha } = p.sessions;
  const tip = await addPacks(alpha.sourcePath);
  await git(alpha.sourcePath, ["multi-pack-index", "write"]);
  const gitDir = path.join(alpha.sourcePath, ".git");
  const lock = path.join(gitDir, "objects", "pack", "multi-pack-index.lock");
  await writeFile(lock, "");
  const upkeep = () => bounded(p.terminals.upkeepIdleSessionRepositories("alpha", { runtime: p.runtime }), "alpha's upkeep");
  const busy = { status: "busy", repositories: [] };

  alpha.agentRuns = [{ active: true }];
  assert.deepEqual(await upkeep(), busy, "an agent run is at work");
  alpha.agentRuns = [];
  let enter, release;
  const entered = new Promise(resolve => { enter = resolve; });
  const held = new Promise(resolve => { release = resolve; });
  const write = runVibe64AgentWriteExclusive(p.runtime, "alpha", async () => { enter(); await held; }, { operation: "session-save" });
  await entered;
  try {
    assert.deepEqual(await upkeep(), busy, "a Save holds the session's repository");
  } finally {
    release();
    await write;
  }
  await access(lock);
  assert.ok(await packCount(gitDir) >= MANY_PACKS);

  const ran = await upkeep();
  assert.equal(ran.status, "ran");
  const source = ran.repositories.find(repository => repository.repositoryPath === alpha.sourcePath);
  assert.equal(source.maintenance, "ran", source.error?.message);
  assert.deepEqual(source.cleanup.leftovers, []);
  await assert.rejects(access(lock), { code: "ENOENT" });
  assert.ok(await packCount(gitDir) <= 2, `packs left: ${await packCount(gitDir)}`);
  assert.equal(await git(alpha.sourcePath, ["rev-list", "--count", tip]), String(MANY_PACKS));
});
