import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { helperChildEnv } from "../../packages/vibe64-execution/src/host/commandEnvironment.js";
import {
  editorPrivateStateLines,
  editorPrivateStateRoot,
  editorPrivateStateUnitLines
} from "../../packages/vibe64-execution/src/host/editorPrivateState.js";
import { DAEMON_USERNAME_PREFIX } from "../../packages/vibe64-execution/src/host/hostAccounts.js";
import {
  checkedPrivateBuildFolder,
  privateBuildCwd,
  privateBuildsFolder,
  privateBuildsUnitLines
} from "../../packages/vibe64-execution/src/host/privateBuilds.js";

// The editor's private builds (privateBuilds.js): a build of what the owner approves (a Production's signed release)
// checks out, builds and leaves what it built in a folder of the workspace's private builds, which a build job's unit
// alone sees (its own folder, writable, its TMPDIR there) and every other unit, every session's among them, never sees.
// tests/server/sessionEscapesHost.unit.test.js makes the same attacks on a real systemd.

/** A daemon of this test's own: its home a private folder of this process's account, its private state made. */
function daemon(t) {
  const parent = mkdtempSync(path.join(os.tmpdir(), "private-builds-"));
  t.after(() => rmSync(parent, { force: true, recursive: true }));
  const home = path.join(parent, "home");
  const owner = { home, uid: process.getuid(), username: `${DAEMON_USERNAME_PREFIX}shopwork` };
  mkdirSync(editorPrivateStateRoot(owner), { recursive: true, mode: 0o700 });
  const stateRoot = path.dirname(editorPrivateStateRoot(owner));
  return { owner, parent, stateRoot };
}

/** A build folder the editor makes: the folder and its `tmp`. */
function made(folder) {
  mkdirSync(path.join(folder, "tmp"), { recursive: true, mode: 0o700 });
  return folder;
}

const job = (owner, extra = {}) => ({ kind: "job", settings: {}, stagingAccount: null, targetUser: { username: owner.username }, ...extra });

test("the private builds are in the editor's private state, unless the host's settings name a root of their own", (t) => {
  const { owner, stateRoot } = daemon(t);
  assert.equal(privateBuildsFolder({ stateRoot, username: owner.username, settings: {} }),
    path.join(editorPrivateStateRoot(owner), "builds"));
  // A host whose homes start no programs names a root where they do: the workspace's folder below it.
  assert.equal(privateBuildsFolder({ stateRoot, username: owner.username, settings: { VIBE64_PRIVATE_BUILDS_ROOT: "/srv/builds" } }),
    "/srv/builds/shopwork");
  for (const root of ["relative", "/srv/../etc", "/", "/srv/a b", "/srv/builds/"]) {
    assert.throws(() => privateBuildsFolder({ stateRoot, username: owner.username, settings: { VIBE64_PRIVATE_BUILDS_ROOT: root } }),
      /VIBE64_PRIVATE_BUILDS_ROOT/u, root);
  }
});

test("a build job sees its own build folder of the private state alone, writable; every other unit none of it", (t) => {
  const { owner } = daemon(t);
  const builds = path.join(editorPrivateStateRoot(owner), "builds");
  const folder = made(path.join(builds, "shop.20261201000000-0a1b2c3d"));
  made(path.join(builds, "other.20261201000000-0a1b2c3d"));
  const checked = checkedPrivateBuildFolder(owner, folder, job(owner));
  assert.equal(checked, folder);
  const build = privateBuildsUnitLines(owner, { buildFolder: checked, settings: {} });
  assert.deepEqual(build, { bound: [`BindPaths=${folder}`], lines: [] });
  // Its private state is an empty read-only folder with its build folder bound back, writable: no other build, nothing
  // else of the private state.
  const pinsAndHide = editorPrivateStateLines(owner);
  assert.deepEqual(editorPrivateStateUnitLines(owner, { job: true, bound: build.bound }), [
    ...pinsAndHide.slice(0, -1),
    `TemporaryFileSystem=${editorPrivateStateRoot(owner)}:ro`,
    `BindPaths=${folder}`
  ]);
  // Any other unit, a job of a session's among them, hides the private state whole, the builds with it.
  assert.deepEqual(privateBuildsUnitLines(owner, { settings: {} }), { bound: [], lines: [] });
  assert.deepEqual(editorPrivateStateUnitLines(owner, { job: true }), pinsAndHide);
  assert.deepEqual(editorPrivateStateUnitLines(owner, {}), pinsAndHide);
});

test("a build job runs in its build folder with its temporary folder there", (t) => {
  const { owner } = daemon(t);
  const folder = made(path.join(editorPrivateStateRoot(owner), "builds", "shop.1"));
  mkdirSync(path.join(folder, "source"));
  assert.equal(privateBuildCwd(path.join(folder, "source"), folder), path.join(folder, "source"));
  assert.equal(privateBuildCwd(folder, folder), folder);
  for (const cwd of ["", "relative", path.dirname(folder), path.join(folder, "..", "other"), "/"]) {
    assert.throws(() => privateBuildCwd(cwd, folder), /working folder is not in its build folder/u, cwd);
  }
  // A link in it that leads out is read through, and refused.
  symlinkSync(path.dirname(folder), path.join(folder, "out"));
  assert.throws(() => privateBuildCwd(path.join(folder, "out"), folder), /working folder is not in its build folder/u);
  // Its TMPDIR is its build folder's, which no session reaches, whatever the caller names; the JVM's follows.
  const env = helperChildEnv({ TMPDIR: "/var/lib/vibe64/shopwork/tmp", JAVA_TOOL_OPTIONS: "-Xmx1g" },
    { home: owner.home, username: owner.username }, owner.username, "vibe64-command", {}, { temporaryFolder: path.join(folder, "tmp") });
  assert.equal(env.TMPDIR, path.join(folder, "tmp"));
  assert.equal(env.JAVA_TOOL_OPTIONS, `-Djava.io.tmpdir=${path.join(folder, "tmp")} -Djna.tmpdir=${path.join(folder, "tmp")} -Xmx1g`);
});

test("only the daemon's own job names a build folder, one plain folder of the private builds with its tmp", (t) => {
  const { owner, parent } = daemon(t);
  const builds = path.join(editorPrivateStateRoot(owner), "builds");
  const folder = made(path.join(builds, "shop.1"));
  const refused = (what, input, unit, pattern) => assert.throws(() => checkedPrivateBuildFolder(owner, input, unit), pattern, what);
  const notOurs = /belongs only to the workspace daemon's own build jobs/u;
  refused("a session's terminal", folder, job(owner, { kind: "terminal" }), notOurs);
  refused("a person's job", folder, job(owner, { targetUser: { username: "member" } }), notOurs);
  refused("a staging account's", folder, job(owner, { stagingAccount: { username: "v64s_x" } }), notOurs);
  const notOne = /not one folder of the workspace's private builds/u;
  for (const elsewhere of [builds, path.join(folder, "tmp"), path.join(parent, "shop.1"), `${builds}/../builds/shop.1`,
    path.join(builds, ".hidden"), "relative/shop.1", 7]) {
    refused(String(elsewhere), elsewhere, job(owner), notOne);
  }
  const notPlain = /is not a plain folder of the workspace daemon's/u;
  refused("one not made", path.join(builds, "shop.2"), job(owner), notPlain);
  mkdirSync(path.join(builds, "shop.3"));
  refused("one without its tmp", path.join(builds, "shop.3"), job(owner), notPlain);
  symlinkSync(path.join(parent, "home"), path.join(builds, "shop.4"));
  refused("a link", path.join(builds, "shop.4"), job(owner), notPlain);
  made(path.join(parent, "elsewhere"));
  mkdirSync(path.join(builds, "shop.5"));
  symlinkSync(path.join(parent, "elsewhere", "tmp"), path.join(builds, "shop.5", "tmp"));
  refused("a tmp that is a link", path.join(builds, "shop.5"), job(owner), notPlain);
  assert.throws(() => checkedPrivateBuildFolder({ ...owner, uid: owner.uid + 1 }, folder, job(owner)), notPlain, "another account's");
});

test("a root of their own the host names is root's alone, hidden from every unit, and a build job sees its own folder there", (t) => {
  const { owner, parent } = daemon(t);
  // On a real host the root and every folder above it are root's (tests/server/sessionEscapesHost.unit.test.js); here
  // a folder above it this test's account could change, so a session could move the workspace's folder out of view.
  const root = path.join(parent, "builds-root");
  mkdirSync(path.join(root, "shopwork"), { recursive: true });
  const settings = { VIBE64_PRIVATE_BUILDS_ROOT: root };
  assert.throws(() => privateBuildsUnitLines(owner, { settings }), /is not a folder only root can change/u);
  assert.throws(() => checkedPrivateBuildFolder(owner, made(path.join(root, "shopwork", "shop.1")), job(owner, { settings })),
    /is not a folder only root can change/u);
  // A root only root can change (here a system folder that holds no workspace's folder): every unit hides the
  // workspace's folder; a build job's unit sees an empty one with its build folder bound back, writable.
  const system = { VIBE64_PRIVATE_BUILDS_ROOT: "/usr" };
  assert.deepEqual(privateBuildsUnitLines(owner, { settings: system }), { bound: [], lines: ["InaccessiblePaths=-/usr/shopwork"] });
  assert.deepEqual(privateBuildsUnitLines(owner, { buildFolder: "/usr/shopwork/shop.1", settings: system }),
    { bound: [], lines: ["TemporaryFileSystem=/usr/shopwork:ro", "BindPaths=/usr/shopwork/shop.1"] });
  // A root the settings name before the host's setup made it, below folders only root can change: only root can make
  // it, so every unit starts as before, the workspace's folder hidden once it is there.
  const later = { VIBE64_PRIVATE_BUILDS_ROOT: path.join("/usr", `no-builds-${process.pid}`, "builds") };
  assert.deepEqual(privateBuildsUnitLines(owner, { settings: later }),
    { bound: [], lines: [`InaccessiblePaths=-${path.join(later.VIBE64_PRIVATE_BUILDS_ROOT, "shopwork")}`] });
});
