import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmod, link, lstat, mkdir, mkdtemp, readdir, readFile, realpath, rm, stat, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import upgrade from "../../packages/vibe64-core/src/server/stateUpgrades/20261203-publishing-private-store.js";
import { movePublishingStore } from "../../packages/vibe64-core/src/server/privateStores.js";
import { configureStudioProjectContext } from "../../packages/vibe64-core/src/server/studioProjectContext.js";
import { publishingRoots } from "../../packages/vibe64-publishing/src/server/service.js";
import { onAnotherMount } from "./mountStubs.js";

// Publishing kept the person's publishing store below the state root (<state root>/publishing): keys/keys.age, the npm,
// PyPI and GitHub tokens and Android signing keys sealed with the person's passphrase, beside its keys-index.json, and
// licences.json. Every session, agent and Preview reads the state root as the editor's own account, so any of them could
// copy the keys file and guess the passphrase offline. The store now lives in the editor's private state
// (editor-private/publishing), which every one of them has hidden; 20261203-publishing-private-store renames it there
// whole, never copying or reading it.
const STORE = {
  "keys/keys.age": "age-encryption.org/v1 fixture-only sealed bytes",
  "keys/keys-index.json": JSON.stringify({ contract: "vibe64.publishing-keys-index.v1", entries: [{ id: "account:npm-shop" }] }),
  "licences.json": JSON.stringify({ contract: "vibe64.publishing-licences.v1", accepted: [] })
};

async function exists(file) {
  return lstat(file).then(() => true, error => {
    if (error.code === "ENOENT") return false;
    throw error;
  });
}

async function fixture(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-publishing-store-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const systemRoot = path.join(root, "state");
  const statePath = relative => path.join(systemRoot, "publishing", relative);
  const privatePath = relative => path.join(systemRoot, "editor-private", "publishing", relative);
  // The store as an earlier release left it, with modes looser than the editor's, which the move tightens.
  const store = async () => {
    for (const [relative, contents] of Object.entries(STORE)) {
      await mkdir(path.dirname(statePath(relative)), { recursive: true });
      await writeFile(statePath(relative), contents, { mode: 0o644 });
      await chmod(statePath(relative), 0o644);
    }
    for (const folder of ["", "keys"]) await chmod(statePath(folder), 0o755);
  };
  const messages = [];
  const report = (level, message) => messages.push(`${level}: ${message}`);
  const run = apply => upgrade.run({ systemRoot, apply, report,
    backupRoot: path.join(systemRoot, "editor-private/upgrades/backups", upgrade.id) });
  return { root, systemRoot, statePath, privatePath, store, messages, report, run };
}

async function inodes(f, place) {
  return Object.fromEntries(await Promise.all(Object.keys(STORE).map(async relative => [relative, (await lstat(place(relative))).ino])));
}

async function assertMoved(f, before) {
  assert.equal(await exists(path.join(f.systemRoot, "publishing")), false, "nothing is left below the state root");
  for (const [relative, contents] of Object.entries(STORE)) {
    assert.equal(await readFile(f.privatePath(relative), "utf8"), contents, relative);
    assert.equal((await stat(f.privatePath(relative))).mode & 0o777, 0o600, relative);
  }
  for (const folder of ["", "keys"]) assert.equal((await stat(f.privatePath(folder))).mode & 0o777, 0o700, folder || "publishing");
  assert.deepEqual(await inodes(f, f.privatePath), before, "renamed, never copied");
}

test("the publishing store's default place is the editor's private state; VIBE64_PUBLISHING_HOME still names another", async t => {
  const f = await fixture(t);
  // The server configures the Studio project context, whose state root publishing reads, before any feature starts.
  configureStudioProjectContext({ env: {}, home: f.root, explicitSystemRoot: f.systemRoot,
    explicitProjectsRoot: path.join(f.root, "projects"), explicitManagedSourceRoot: path.join(f.root, "sources") });
  assert.equal(publishingRoots({}).personalRoot, path.join(f.systemRoot, "editor-private", "publishing"));
  const elsewhere = path.join(f.root, "my-publishing");
  assert.equal(publishingRoots({ VIBE64_PUBLISHING_HOME: elsewhere }).personalRoot, elsewhere);
});

test("the check moves nothing; the apply renames the whole store into the private state, each folder 0700 and file 0600", async t => {
  const f = await fixture(t);
  assert.equal(upgrade.id, "20261203-publishing-private-store");
  await f.store();
  const before = await inodes(f, f.statePath);
  // An unreadable keys file still moves: the move never reads one.
  await chmod(f.statePath("keys/keys.age"), 0o000);

  await f.run(false);
  assert.ok(f.messages.includes("info: The publishing store (2 folder(s), 3 file(s)) to move into the editor's private state by rename."),
    f.messages.join("\n"));
  assert.deepEqual(await inodes(f, f.statePath), before, "the check moves nothing");
  assert.equal((await stat(f.statePath("keys"))).mode & 0o777, 0o755, "the check changes nothing");
  assert.equal(await exists(path.join(f.systemRoot, "editor-private")), false, "the check makes nothing");

  await f.run(true);
  await assertMoved(f, before);
  assert.ok(f.messages.includes("info: Moved the publishing store into the editor's private state by rename; nothing was copied."),
    f.messages.join("\n"));
  assert.ok(!f.messages.join("\n").includes("fixture-only"), "no value is ever reported");

  // A run again finds nothing left to move, and leaves the moved store as it is.
  f.messages.length = 0;
  await f.run(true);
  assert.deepEqual(f.messages, ["info: No publishing store below the state root; nothing moves."]);
  await assertMoved(f, before);
});

test("a link, a special file, a second name or a taken place anywhere in the store refuses the whole move before anything changes, naming each", async t => {
  const f = await fixture(t);
  await f.store();
  const outside = path.join(f.root, "outside.json");
  await writeFile(outside, "{}");
  await symlink(outside, f.statePath("keys/planted.json"));
  execFileSync("mkfifo", [f.statePath("pipe")]);
  await link(f.statePath("licences.json"), path.join(f.root, "second-name"));
  await mkdir(f.privatePath("keys"), { recursive: true });
  await writeFile(f.privatePath("keys/keys.age"), "taken");
  const before = await inodes(f, f.statePath);
  for (const apply of [false, true]) {
    await assert.rejects(f.run(apply), error => {
      assert.equal(error.code, "vibe64_private_stores_refused");
      for (const named of ["publishing/keys/planted.json: a link", "publishing/pipe: not a plain file or folder",
        "publishing/licences.json: has another name (2 links)",
        "publishing: its place in the editor's private state (editor-private/publishing) is taken"]) {
        assert.ok(error.message.includes(named), `${named}\n${error.message}`);
      }
      return true;
    });
  }
  assert.deepEqual(await inodes(f, f.statePath), before, "nothing moved");
  assert.equal((await stat(f.statePath("keys"))).mode & 0o777, 0o755, "nothing changed");
  assert.equal(await readFile(f.privatePath("keys/keys.age"), "utf8"), "taken");

  // With each removed, the move goes ahead.
  await rm(f.statePath("keys/planted.json"));
  await rm(f.statePath("pipe"));
  await rm(path.join(f.root, "second-name"));
  await rm(path.join(f.systemRoot, "editor-private", "publishing"), { recursive: true });
  await f.run(true);
  await assertMoved(f, before);
});

// A rename cannot cross mounts (EXDEV) even of one filesystem, which st_dev does not tell apart, and a mount inside the
// store would be carried along unmoved: the check refuses either, as another filesystem, before the apply changes a mode.
test("the store, or a folder in it, on another mount of the private state's filesystem (a bind mount) is refused by the check, and nothing changes", async t => {
  for (const mounted of ["", "keys"]) {
    await t.test(mounted || "publishing", async st => {
      const f = await fixture(st);
      await f.store();
      const before = await inodes(f, f.statePath);
      onAnotherMount(st, await realpath(f.statePath(mounted)));
      const named = `${path.join("publishing", mounted)}: on another filesystem than the editor's private state, or another mount of it`;
      for (const apply of [false, true]) {
        await assert.rejects(f.run(apply), error => error.code === "vibe64_private_stores_refused" && error.message.includes(named));
      }
      assert.deepEqual(await inodes(f, f.statePath), before, "nothing moved");
      for (const folder of ["", "keys"]) assert.equal((await stat(f.statePath(folder))).mode & 0o777, 0o755, "no mode changed");
      assert.equal((await stat(f.statePath("licences.json"))).mode & 0o777, 0o644, "no mode changed");
      assert.equal(await exists(path.join(f.systemRoot, "editor-private")), false, "nothing is made");
    });
  }
});

test("a link where the store or the private state should be is refused, never followed", async t => {
  const f = await fixture(t);
  const outside = path.join(f.root, "outside");
  await mkdir(path.join(outside, "keys"), { recursive: true });
  await writeFile(path.join(outside, "keys", "keys.age"), "elsewhere");
  await mkdir(f.systemRoot, { recursive: true });
  await symlink(outside, path.join(f.systemRoot, "publishing"));
  await assert.rejects(f.run(true), error => error.code === "vibe64_private_stores_refused" &&
    error.message.includes("publishing: a link"));
  assert.equal(await readFile(path.join(outside, "keys", "keys.age"), "utf8"), "elsewhere");
  assert.equal(await exists(path.join(f.systemRoot, "editor-private")), false);

  const g = await fixture(t);
  await g.store();
  await mkdir(path.join(g.root, "elsewhere"));
  await symlink(path.join(g.root, "elsewhere"), path.join(g.systemRoot, "editor-private"));
  await assert.rejects(g.run(true), /is not a folder \(a link, or another kind of file\)/u);
  assert.deepEqual(await readdir(path.join(g.root, "elsewhere")), []);
  assert.equal(await readFile(g.statePath("licences.json"), "utf8"), STORE["licences.json"]);
});

test("state without a publishing store has nothing to move, and nothing is made", async t => {
  const f = await fixture(t);
  await mkdir(f.systemRoot, { recursive: true });
  await f.run(true);
  assert.deepEqual(f.messages, ["info: No publishing store below the state root; nothing moves."]);
  assert.deepEqual(await readdir(f.systemRoot), []);
});

test("an apply stopped after any step is finished by the next: the store is whole in one place or the other", async t => {
  const steps = [];
  const probe = await fixture(t);
  await probe.store();
  await movePublishingStore(probe.systemRoot, { report() {}, afterStep: label => steps.push(label) });
  assert.deepEqual(steps, ["move: modes", "move: renamed"]);
  for (const stop of steps) {
    const f = await fixture(t);
    await f.store();
    const before = await inodes(f, f.statePath);
    await assert.rejects(movePublishingStore(f.systemRoot, { report: f.report, afterStep: label => {
      if (label === stop) throw new Error(`stopped after ${label}`);
    } }), new RegExp(`stopped after ${stop}`, "u"));
    const here = await exists(path.join(f.systemRoot, "publishing"));
    const there = await exists(path.join(f.systemRoot, "editor-private", "publishing"));
    assert.notEqual(here, there, `${stop}: the store is in one place`);
    await f.run(true);
    await assertMoved(f, before);
  }
});
