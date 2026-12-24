import assert from "node:assert/strict";
import { link, lstat, mkdir, mkdtemp, readdir, readFile, realpath, rm, stat, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import upgrade from "../../packages/vibe64-core/src/server/stateUpgrades/20261203-archived-learn-transcripts.js";
import { onAnotherMount } from "./mountStubs.js";

// Each archived lesson's teacher conversation was kept in its practice archive bundle below the state root
// (training/practice-archives/<learnerKey>/<attemptId>/conversation.json), where every session, agent and Preview reads
// as the editor's own account. 20261203-archived-learn-transcripts moves each into the editor's private state, at the
// same path, by rename; the bundle's record and project stay where they are.
const LEARNER = Buffer.from("1001").toString("base64url");
const FIRST = "11111111-1111-4111-8111-111111111111";
const SECOND = "22222222-2222-4222-8222-222222222222";

async function fixture(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-archived-learn-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const systemRoot = path.join(root, "system");
  const bundle = attemptId => path.join(systemRoot, "training/practice-archives", LEARNER, attemptId);
  const moved = attemptId => path.join(systemRoot, "editor-private/training/practice-archives", LEARNER, attemptId, "conversation.json");
  const archive = async (attemptId, { project = true } = {}) => {
    await mkdir(path.join(bundle(attemptId), "project", "kept"), { recursive: true });
    if (!project) await rm(path.join(bundle(attemptId), "project"), { recursive: true });
    await writeFile(path.join(bundle(attemptId), "attempt.json"), JSON.stringify({ attemptId }));
    await writeFile(path.join(bundle(attemptId), "conversation.json"), JSON.stringify({ conversation: attemptId }));
  };
  const messages = [];
  const run = apply => upgrade.run({ systemRoot, apply, report: (level, message) => messages.push(`${level}: ${message}`),
    backupRoot: path.join(systemRoot, "editor-private/upgrades/backups", upgrade.id) });
  return { systemRoot, bundle, moved, archive, messages, run };
}

test("each archived Learn transcript moves into the editor's private state by rename; its bundle's record and project stay", async t => {
  const f = await fixture(t);
  assert.equal(upgrade.id, "20261203-archived-learn-transcripts");
  await f.archive(FIRST);
  await f.archive(SECOND, { project: false });
  const before = await lstat(path.join(f.bundle(FIRST), "conversation.json"));

  await f.run(false);
  assert.ok(f.messages.includes("info: 2 archived Learn transcript(s) to move into the editor's private state by rename."), f.messages.join("\n"));
  assert.equal((await stat(path.join(f.bundle(FIRST), "conversation.json"))).isFile(), true, "the check moves nothing");
  await assert.rejects(stat(f.moved(FIRST)), { code: "ENOENT" });

  await f.run(true);
  for (const attemptId of [FIRST, SECOND]) {
    assert.deepEqual(JSON.parse(await readFile(f.moved(attemptId), "utf8")), { conversation: attemptId });
    await assert.rejects(stat(path.join(f.bundle(attemptId), "conversation.json")), { code: "ENOENT" });
    assert.equal(JSON.parse(await readFile(path.join(f.bundle(attemptId), "attempt.json"), "utf8")).attemptId, attemptId);
    assert.equal((await stat(f.moved(attemptId))).mode & 0o777, 0o600);
    assert.equal((await stat(path.dirname(f.moved(attemptId)))).mode & 0o777, 0o700);
  }
  const after = await lstat(f.moved(FIRST));
  assert.deepEqual([after.dev, after.ino], [before.dev, before.ino], "renamed, never copied");
  assert.deepEqual(await readdir(path.join(f.bundle(FIRST), "project")), ["kept"]);
  assert.ok(f.messages.includes("info: 2 archived Learn transcript(s) moved into the editor's private state by rename; nothing was copied."),
    f.messages.join("\n"));

  // An apply stopped part way, or run again, finds only what is left.
  f.messages.length = 0;
  await f.run(true);
  assert.ok(f.messages.includes("info: 0 archived Learn transcript(s) to move into the editor's private state by rename."), f.messages.join("\n"));
});

test("a link, a second name or a taken place refuses the whole move before anything moves, naming each; a link where a folder should be is never followed", async t => {
  const f = await fixture(t);
  await f.archive(FIRST);
  await f.archive(SECOND);
  const elsewhere = path.join(f.systemRoot, "elsewhere.json");
  await writeFile(elsewhere, "{}");
  const third = "33333333-3333-4333-8333-333333333333";
  await mkdir(f.bundle(third), { recursive: true });
  await symlink(elsewhere, path.join(f.bundle(third), "conversation.json"));
  await link(path.join(f.bundle(SECOND), "conversation.json"), path.join(f.systemRoot, "second-name.json"));
  const fourth = "44444444-4444-4444-8444-444444444444";
  await f.archive(fourth);
  await mkdir(path.dirname(f.moved(fourth)), { recursive: true });
  await writeFile(f.moved(fourth), "taken");
  for (const apply of [false, true]) {
    await assert.rejects(f.run(apply), error => {
      assert.equal(error.code, "vibe64_private_stores_refused");
      for (const named of [`training/practice-archives/${LEARNER}/${third}/conversation.json: a link`,
        `training/practice-archives/${LEARNER}/${SECOND}/conversation.json: has another name (2 links)`,
        `training/practice-archives/${LEARNER}/${fourth}/conversation.json: its place in the editor's private state is taken`]) {
        assert.ok(error.message.includes(named), `${named}\n${error.message}`);
      }
      return true;
    });
  }
  assert.equal((await stat(path.join(f.bundle(FIRST), "conversation.json"))).isFile(), true, "nothing moved");
  assert.equal(await readFile(f.moved(fourth), "utf8"), "taken");

  // A learner's folder that is a link is left where it is, never followed, and named.
  const g = await fixture(t);
  const outside = path.join(g.systemRoot, "outside", FIRST);
  await mkdir(outside, { recursive: true });
  await writeFile(path.join(outside, "conversation.json"), "{}");
  await mkdir(path.join(g.systemRoot, "training/practice-archives"), { recursive: true });
  await symlink(path.join(g.systemRoot, "outside"), path.join(g.systemRoot, "training/practice-archives", LEARNER));
  await g.run(true);
  assert.equal((await stat(path.join(outside, "conversation.json"))).isFile(), true);
  await assert.rejects(stat(g.moved(FIRST)), { code: "ENOENT" });
  assert.ok(g.messages.some(line => line.startsWith(`warning: training/practice-archives/${LEARNER} is a link`)), g.messages.join("\n"));
});

// A rename cannot cross mounts (EXDEV) even of one filesystem, which st_dev does not tell apart: the check refuses a
// transcript on another mount, as on another filesystem, before the apply moves any.
test("a transcript on another mount of the private state's filesystem (a bind mount) is refused by the check, and nothing moves", async t => {
  const f = await fixture(t);
  await f.archive(FIRST);
  await f.archive(SECOND);
  onAnotherMount(t, await realpath(f.bundle(SECOND)));
  for (const apply of [false, true]) {
    await assert.rejects(f.run(apply), error => error.code === "vibe64_private_stores_refused" &&
      error.message.includes(`training/practice-archives/${LEARNER}/${SECOND}/conversation.json: on another filesystem than ` +
        "the editor's private state, or another mount of it"));
  }
  for (const attemptId of [FIRST, SECOND]) {
    assert.equal((await stat(path.join(f.bundle(attemptId), "conversation.json"))).isFile(), true, `${attemptId}: nothing moved`);
  }
  await assert.rejects(stat(path.join(f.systemRoot, "editor-private/training")), { code: "ENOENT" }, "nothing is made");
});

test("state without practice archives has nothing to move", async t => {
  const f = await fixture(t);
  await f.run(true);
  assert.ok(f.messages.includes("info: 0 archived Learn transcript(s) to move into the editor's private state by rename."), f.messages.join("\n"));
  await assert.rejects(stat(path.join(f.systemRoot, "editor-private/training")), { code: "ENOENT" }, "nothing is made");
});
