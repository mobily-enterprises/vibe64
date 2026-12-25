import assert from "node:assert/strict";
import { access, writeFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { commandRunner, git } from "./connectedCopiesTestHelpers.js";
import { MANY_PACKS, addPacks, packCount } from "./gitPackTestHelpers.js";
import { runVibe64AgentWriteExclusive } from "../../packages/vibe64-runtime/src/server/agentWriteLock.js";
import { PERSON, bounded, twoSessions } from "./agentSessionSaveFixture.js";

// Git 2.54's automatic maintenance, started detached after a commit and ended with the command that started it, left
// objects/pack/multi-pack-index.lock behind, and every later run wrote a whole pack it could not then delete: a
// workspace's repository reached 216 packs. After each Save Vibe64 keeps the session's repositories up itself: the lock
// no process holds goes, and maintenance runs in the foreground. A Git command still running in the source keeps the
// upkeep from clearing that lock, so it starts only once the Save's own last Git command there (retiring its prepared
// ref, after the Save is recorded) has ended.
test("a Save clears a dead maintenance run's lock in the session's source and packs what grew, losing nothing", async (t) => {
  const commands = [];
  const recordingRunner = async (request) => {
    const command = { args: request.args || [], started: performance.now() };
    commands.push(command);
    try {
      return await commandRunner(request);
    } finally {
      command.ended = performance.now();
    }
  };
  const p = await twoSessions(t, { sessionWorkSaveContext: async () => ({ commandOptions: {}, runCommand: recordingRunner }) });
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
  const retired = commands.find(({ args }) => args.includes("update-ref") && args.includes("-d"));
  const upkeepStarted = commands.find(({ args }) => args.includes("--git-common-dir"));
  assert.ok(retired && upkeepStarted, "the Save retired its prepared ref and its upkeep ran");
  assert.ok(upkeepStarted.started >= retired.ended, "the upkeep starts after the Save's last Git command ended");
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

// Vibe64 records whose GitHub sign-in a session's commands use when someone sends it a message; a session nobody has
// messaged yet has none, and the hourly pass showed it as "could not check these files safely"
// (vibe64_session_git_command_actor_missing). Upkeep's Git is local and needs no one's sign-in.
test("an idle session nobody has messaged yet is kept up too: upkeep needs no person's GitHub sign-in", async (t) => {
  const p = await twoSessions(t, {
    sessionWorkSaveContext: async () => ({ code: "vibe64_session_git_command_actor_missing", error: "No one has sent this session a message yet.", ok: false })
  });
  const { alpha } = p.sessions;
  await addPacks(alpha.sourcePath);
  const ran = await bounded(p.terminals.upkeepIdleSessionRepositories("alpha", { runtime: p.runtime }), "alpha's upkeep");
  assert.equal(ran.status, "ran");
  const source = ran.repositories.find(repository => repository.repositoryPath === alpha.sourcePath);
  assert.equal(source?.maintenance, "ran", source?.error?.message);
  assert.ok(await packCount(path.join(alpha.sourcePath, ".git")) <= 2, "its packs were merged");
});
