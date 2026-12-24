import assert from "node:assert/strict";
import { chmod, lstat, mkdir, mkdtemp, rm, symlink } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { ensureStagingWorkspaceArea } from "../../packages/vibe64-execution/src/host/stagingAccounts.js";
import { ensureSessionSecretsFolders } from "../../packages/vibe64-execution/src/host/sessionSecrets.js";
import { ensureManagedServicesFolder } from "../../packages/vibe64-execution/src/host/workspaceHiddenFolders.js";
import { DAEMON_USERNAME_PREFIX } from "../../packages/vibe64-execution/src/host/hostAccounts.js";

// The folders root makes before it starts a unit, in a temporary folder with the test's own account standing for
// root (the managed root, below which only that account changes anything) and for the workspace daemon.
const UID = process.getuid();
const GID = process.getgid();
const OWNER = { uid: UID, username: `${DAEMON_USERNAME_PREFIX}shop` };
// Another account's, as the folders' owner: the folders below are the test's own, so each is refused as not that one's.
const OTHER_OWNER = { uid: UID + 1, username: `${DAEMON_USERNAME_PREFIX}shop` };
const SESSION_TEMP = "/anywhere/tmp/v64s-0123456789ab";

async function managedRoot(t, { workspace = "shop" } = {}) {
  const root = await mkdtemp(path.join(os.tmpdir(), "v64-host-folders-"));
  t.after(() => rm(root, { force: true, recursive: true }));
  await chmod(root, 0o755);
  if (workspace) await mkdir(path.join(root, workspace), { mode: 0o700 });
  return root;
}

async function shape(folder) {
  const stats = await lstat(folder);
  return { gid: stats.gid, ino: stats.ino, mode: stats.mode & 0o7777, uid: stats.uid };
}

test("the services folder and the folders sessions use are made the daemon's own, 0700, in the services folder's group", async (t) => {
  const root = await managedRoot(t);
  const options = { managedRoot: root, parentUid: UID };
  ensureManagedServicesFolder(OWNER, GID, ["opencode", "database"], options);
  const services = path.join(root, "shop", "services");
  const made = {
    database: await shape(path.join(services, "database")),
    opencode: await shape(path.join(services, "opencode")),
    services: await shape(services)
  };
  for (const folder of Object.values(made)) {
    assert.deepEqual({ gid: folder.gid, mode: folder.mode, uid: folder.uid }, { gid: GID, mode: 0o700, uid: UID });
  }
  // A second call changes nothing.
  ensureManagedServicesFolder(OWNER, GID, ["opencode", "database"], options);
  assert.deepEqual({
    database: await shape(path.join(services, "database")),
    opencode: await shape(path.join(services, "opencode")),
    services: await shape(services)
  }, made);
});

test("the services folder is refused as another account's, and a link in its place or below it is never followed", async (t) => {
  const root = await managedRoot(t);
  const options = { managedRoot: root, parentUid: UID };
  assert.throws(() => ensureManagedServicesFolder(OTHER_OWNER, GID, [], options), /is not the workspace daemon's folder/u);
  // A parent the daemon could write is not root's to trust.
  assert.throws(() => ensureManagedServicesFolder(OWNER, GID, [], { managedRoot: root, parentUid: UID + 1 }),
    /only root can change/u);

  const elsewhere = path.join(root, "elsewhere");
  await mkdir(elsewhere, { mode: 0o700 });
  await symlink(elsewhere, path.join(root, "shop", "services"));
  assert.throws(() => ensureManagedServicesFolder(OWNER, GID, [], options), (error) => ["ELOOP", "ENOTDIR"].includes(error.code));
  await rm(path.join(root, "shop", "services"));
  ensureManagedServicesFolder(OWNER, GID, [], options);
  await symlink(elsewhere, path.join(root, "shop", "services", "opencode"));
  assert.throws(() => ensureManagedServicesFolder(OWNER, GID, ["opencode"], options), (error) => ["ELOOP", "ENOTDIR"].includes(error.code));
});

test("a session's secrets folders are the daemon's alone, the temporary folder the shared group's, and a second call changes nothing", async (t) => {
  const root = await managedRoot(t);
  const options = { managedRoot: root, parentUid: UID };
  const tmp = path.join(root, "shop", "tmp");
  const secrets = path.join(tmp, "v64-session-secrets");
  const session = path.join(secrets, "v64s-0123456789ab");

  // For a unit with no session: the temporary folder and the sessions' secrets folder.
  ensureSessionSecretsFolders(OWNER, GID, "", options);
  assert.deepEqual(await shape(tmp).then(({ gid, mode, uid }) => ({ gid, mode, uid })), { gid: GID, mode: 0o2770, uid: UID });
  assert.deepEqual(await shape(secrets).then(({ gid, mode, uid }) => ({ gid, mode, uid })), { gid: GID, mode: 0o700, uid: UID });
  await assert.rejects(lstat(session), { code: "ENOENT" });

  // For a unit of a session: that session's folder too.
  ensureSessionSecretsFolders(OWNER, GID, SESSION_TEMP, options);
  assert.deepEqual(await shape(session).then(({ gid, mode, uid }) => ({ gid, mode, uid })), { gid: GID, mode: 0o700, uid: UID });
  const made = { secrets: await shape(secrets), session: await shape(session), tmp: await shape(tmp) };
  ensureSessionSecretsFolders(OWNER, GID, SESSION_TEMP, options);
  assert.deepEqual({ secrets: await shape(secrets), session: await shape(session), tmp: await shape(tmp) }, made);
});

test("a session's secrets folders are refused for a name that is no session's, for another account's folder and through a link", async (t) => {
  const root = await managedRoot(t);
  const options = { managedRoot: root, parentUid: UID };
  for (const name of ["relative/v64s-0123456789ab", "/anywhere/tmp/not-a-session", "/anywhere/tmp/v64s-ABCDEF012345"]) {
    assert.throws(() => ensureSessionSecretsFolders(OWNER, GID, name, options),
      /A session's secrets folder needs the session's own temporary folder\./u, name);
  }
  assert.throws(() => ensureSessionSecretsFolders(OTHER_OWNER, GID, SESSION_TEMP, options), /is not the workspace daemon's folder/u);

  const elsewhere = path.join(root, "elsewhere");
  await mkdir(elsewhere, { mode: 0o700 });
  await symlink(elsewhere, path.join(root, "shop", "tmp"));
  assert.throws(() => ensureSessionSecretsFolders(OWNER, GID, SESSION_TEMP, options), (error) => ["ELOOP", "ENOTDIR"].includes(error.code));
});

test("the workspace's own folder of the staging area is root's, 0711, made with the area, refused as another's or through a link", async (t) => {
  const top = await managedRoot(t, { workspace: "" });
  const areaRoot = path.join(top, "staging-area");
  const options = { areaGid: GID, areaRoot, areaUid: UID };
  ensureStagingWorkspaceArea(OWNER, options);
  const made = { area: await shape(areaRoot), workspace: await shape(path.join(areaRoot, "shop")) };
  for (const folder of Object.values(made)) {
    assert.deepEqual({ gid: folder.gid, mode: folder.mode, uid: folder.uid }, { gid: GID, mode: 0o711, uid: UID });
  }
  ensureStagingWorkspaceArea(OWNER, options);
  assert.deepEqual({ area: await shape(areaRoot), workspace: await shape(path.join(areaRoot, "shop")) }, made);

  // Another account's folder, and one others can write, are the helper's no more.
  assert.throws(() => ensureStagingWorkspaceArea(OWNER, { ...options, areaUid: UID + 1 }),
    /The staging area's staging-area directory is not the one the helper made\./u);
  await chmod(path.join(areaRoot, "shop"), 0o777);
  assert.throws(() => ensureStagingWorkspaceArea(OWNER, options),
    /The staging area's shop directory is not the one the helper made\./u);

  const linked = path.join(top, "linked-area");
  await mkdir(linked, { mode: 0o711 });
  await symlink(top, path.join(linked, "shop"));
  assert.throws(() => ensureStagingWorkspaceArea(OWNER, { ...options, areaRoot: linked }),
    (error) => ["ELOOP", "ENOTDIR"].includes(error.code));
  // Only a workspace daemon has a folder there.
  assert.throws(() => ensureStagingWorkspaceArea({ username: "someone" }, options), /Only a workspace daemon has staging accounts\./u);
});
