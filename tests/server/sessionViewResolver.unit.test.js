import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { DAEMON_USERNAME_PREFIX } from "../../packages/vibe64-execution/src/host/hostAccounts.js";
import { ownerCredentialLines } from "../../packages/vibe64-execution/src/host/sessionSecrets.js";
import { checkedSessionView, sessionViewLines } from "../../packages/vibe64-execution/src/host/sessionView.js";
import {
  forgetVibe64Execution,
  installVibe64SessionViewResolver,
  noteVibe64SharedExecution,
  vibe64ExecutionMayActForSession,
  vibe64SessionView
} from "../../packages/vibe64-execution/src/server/managedExecution.js";
import { runWithProjectRequestContext } from "../../packages/vibe64-core/src/server/projectRequestContext.js";
import { sessionTempPath } from "../../packages/vibe64-core/src/server/sessionSourcePath.js";
import { attachmentHostDirectory } from "../../packages/vibe64-terminals/src/server/codexAttachmentFolders.js";
import { commandHostDir } from "../../packages/vibe64-terminals/src/server/codexGitCommandWrappers.js";
import { createSessionViewResolver } from "../../packages/vibe64-terminals/src/server/sessionViewResolver.js";

// The editor's answer to which sessions a unit of a session sees (security pass, item 19), switched on: a unit of person
// B's session reaches none of person A's sessions (folder, controls, uploads, temporary folder, given values), a unit of
// A's other session still reaches A's first (one person's sessions are one another's, the owner's decision of 9 Dec
// 2026), and a session with no created_by record, made before creation recorded it, is placed with the workspace
// owner's but never takes the owner's credentials (security pass G29: a member's renewed session from before renewal
// carried created_by has none either).

const daemon = { username: `${DAEMON_USERNAME_PREFIX}shop`, uid: 1000 };

async function workspace(t) {
  const managedRoot = await mkdtemp(path.join(os.tmpdir(), "session-view-resolver-"));
  t.after(() => rm(managedRoot, { force: true, recursive: true }));
  const root = path.join(managedRoot, "shop");
  const projectsRoot = path.join(root, "projects");
  // The editor's state root is elsewhere than the sources, as on a managed host (the daemon's home).
  const systemRoot = path.join(managedRoot, "state");
  const helpersRoot = path.join(managedRoot, "helpers");
  const env = { VIBE64_CODEX_ATTACHMENTS_ROOT: path.join(helpersRoot, "shop"), VIBE64_WORKSPACE_OWNER: "olivia" };
  const previousTmpdir = process.env.TMPDIR;
  process.env.TMPDIR = path.join(root, "tmp");
  t.after(() => {
    if (previousTmpdir === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = previousTmpdir;
  });
  // A session as the editor keeps it: its source folder, its state folder, and its trusted record of who made it in the
  // editor's private state; `forged` is what a session's own AI may write in its own metadata folder.
  async function session(project, id, { createdBy = "", forged = "" } = {}) {
    await mkdir(path.join(projectsRoot, project, "sessions", "active", id, "source"), { recursive: true });
    const stateFolder = path.join(systemRoot, "projects", project, "sessions", "active", id);
    await mkdir(path.join(stateFolder, "metadata"), { recursive: true });
    if (forged) await writeFile(path.join(stateFolder, "metadata", "created_by"), `${forged}\n`);
    if (createdBy) {
      const records = path.join(systemRoot, "editor-private", "projects", project, "sessions", id);
      await mkdir(records, { recursive: true });
      await writeFile(path.join(records, "created_by"), `${createdBy}\n`);
    }
  }
  await session("shop", "a1", { createdBy: "alice" });
  await session("shop", "a2", { createdBy: "alice" });
  await session("shop", "b1", { createdBy: "bob", forged: "alice" });
  await session("blog", "b2", { createdBy: "bob" });
  await session("shop", "old", {});
  await session("blog", "o1", { createdBy: "olivia" });
  const resolve = createSessionViewResolver({ env, systemRoot, projectsRoot });
  const settings = { VIBE64_SESSION_HELPERS_ROOT: helpersRoot };
  const sessionFolder = (project, id) => path.join(projectsRoot, project, "sessions", "active", id);
  // A session's controls' folder, and its uploads' folder as the upload route, in the session's project, makes it.
  const helpers = async (project, id) => [
    commandHostDir({ env, sessionId: id, stateRoot: path.join(systemRoot, "projects", project) }),
    await runWithProjectRequestContext({ slug: project },
      () => attachmentHostDirectory(path.join(sessionFolder(project, id), "source"), id, "", { env }))
  ];
  // Every session's helper folders and temporary folder, as they are once each session has run.
  const all = [["shop", "a1"], ["shop", "a2"], ["shop", "b1"], ["blog", "b2"], ["shop", "old"], ["blog", "o1"]];
  for (const [project, id] of all) {
    for (const folder of await helpers(project, id)) await mkdir(path.join(folder, "controls"), { recursive: true });
    await mkdir(sessionTempPath(path.join(sessionFolder(project, id), "source")), { recursive: true });
  }
  return { env, helpers, managedRoot, resolve, root, sessionFolder, settings };
}

// What a unit given the view the resolver answers for `session` can reach of `folder` (as in sessionPersonView's test).
async function reachesFrom(place, session) {
  const view = await place.resolve(session);
  const checked = checkedSessionView({ ownerSession: view.ownerSession, sessions: view.sessions }, daemon,
    { settings: place.settings, managedRoot: place.managedRoot });
  const lines = sessionViewLines(daemon, checked, { settings: place.settings, sessionTemp: view.sessions[0].temp, managedRoot: place.managedRoot });
  const mounts = lines.map((line) => /^(BindPaths|TemporaryFileSystem|InaccessiblePaths)=-?(\/[^:]*)(?::ro)?$/u.exec(line))
    .filter(Boolean).map(([, kind, target]) => ({ kind, target }));
  // systemd mounts each path below those above it, so the deepest line at or above `folder` decides: a bind shows it,
  // an empty folder hides what is below it, a hidden path hides itself too.
  return (folder) => {
    const deciding = mounts.filter(({ kind, target }) => folder.startsWith(`${target}/`) ||
      (folder === target && kind !== "TemporaryFileSystem")).sort((a, b) => b.target.length - a.target.length)[0];
    return !deciding || deciding.kind === "BindPaths";
  };
}

function placesOf(place, project, id, view) {
  const entry = view.sessions.find((session) => session.folder === place.sessionFolder(project, id));
  return { entry, secrets: path.join(place.root, "tmp", "v64-session-secrets", path.basename(entry?.temp || "")) };
}

test("with the resolver on, a unit of person B's session can't reach person A's session folder, controls, uploads, temp or secrets", async (t) => {
  const place = await workspace(t);
  const view = await place.resolve({ projectSlug: "shop", sessionId: "b1" });
  assert.equal(view.person, "bob", "the trusted record, never what the session's own folder says");
  assert.equal(view.ownerSession, false);
  assert.deepEqual(view.sessions.map((session) => session.folder),
    [place.sessionFolder("shop", "b1"), place.sessionFolder("blog", "b2")], "its own session first, then its person's others");
  const aView = await place.resolve({ projectSlug: "shop", sessionId: "a1" });
  const a1 = placesOf(place, "shop", "a1", aView);
  const [a1Controls, a1Uploads] = await place.helpers("shop", "a1");
  const reaches = await reachesFrom(place, { projectSlug: "shop", sessionId: "b1" });
  const [b2Controls, b2Uploads] = await place.helpers("blog", "b2");
  assert.deepEqual({
    folderA1: reaches(path.join(place.sessionFolder("shop", "a1"), "source")),
    folderA2: reaches(place.sessionFolder("shop", "a2")),
    controlsA1: reaches(path.join(a1Controls, "controls")),
    uploadsA1: reaches(a1Uploads),
    tempA1: reaches(a1.entry.temp),
    secretsA1: reaches(a1.secrets),
    ownersOld: reaches(place.sessionFolder("shop", "old")),
    ownOtherProject: reaches(path.join(place.sessionFolder("blog", "b2"), "source")),
    ownOtherControls: reaches(path.join(b2Controls, "controls")),
    ownOtherUploads: reaches(b2Uploads)
  }, {
    folderA1: false,
    folderA2: false,
    controlsA1: false,
    uploadsA1: false,
    tempA1: false,
    secretsA1: false,
    ownersOld: false,
    ownOtherProject: true,
    ownOtherControls: true,
    ownOtherUploads: true
  });
});

test("with the resolver on, a unit of person A's other session still reaches A's first one", async (t) => {
  const place = await workspace(t);
  const view = await place.resolve({ projectSlug: "shop", sessionId: "a2" });
  assert.equal(view.person, "alice");
  const a1 = placesOf(place, "shop", "a1", view);
  const [a1Controls, a1Uploads] = await place.helpers("shop", "a1");
  const reaches = await reachesFrom(place, { projectSlug: "shop", sessionId: "a2" });
  assert.equal(reaches(path.join(place.sessionFolder("shop", "a1"), "source")), true);
  assert.equal(reaches(path.join(a1Controls, "controls")), true);
  assert.equal(reaches(a1Uploads), true);
  assert.equal(reaches(a1.entry.temp), true);
  assert.equal(reaches(a1.secrets), true);
  assert.equal(reaches(place.sessionFolder("shop", "b1")), false, "but none of B's");
});

test("a session with no created_by record is placed with the workspace owner's, and only the owner's recorded sessions are owner sessions", async (t) => {
  const place = await workspace(t);
  const old = await place.resolve({ projectSlug: "shop", sessionId: "old" });
  assert.equal(old.person, "olivia");
  assert.equal(old.ownerSession, false, "nothing proves the owner made it");
  assert.equal((await place.resolve({ projectSlug: "blog", sessionId: "o1" })).ownerSession, true);
  assert.deepEqual(old.sessions.map((session) => session.folder), [place.sessionFolder("shop", "old"), place.sessionFolder("blog", "o1")]);
  const reaches = await reachesFrom(place, { projectSlug: "blog", sessionId: "o1" });
  assert.equal(reaches(place.sessionFolder("shop", "old")), true, "the owner's other session reaches it");
  assert.equal((await place.resolve({ projectSlug: "shop", sessionId: "a1" })).ownerSession, false);
  const unowned = createSessionViewResolver({ env: { ...place.env, VIBE64_WORKSPACE_OWNER: "" }, systemRoot: path.join(place.managedRoot, "state"),
    projectsRoot: path.join(place.root, "projects") });
  assert.equal(await unowned({ projectSlug: "shop", sessionId: "old" }), null, "a host naming no owner places it nowhere");
  assert.equal((await unowned({ projectSlug: "blog", sessionId: "o1" })).ownerSession, false, "and has no owner's session");
  assert.equal(await place.resolve({ projectSlug: "shop", sessionId: "missing" }), null, "a session that is not open is placed nowhere");
});

test("installed, the resolver answers each execution's view and a person's engine runtime acts for that person alone", async (t) => {
  const place = await workspace(t);
  const release = installVibe64SessionViewResolver(place.resolve);
  const engine = "d5b0e0b2-0000-4000-8000-0000000000e1";
  t.after(() => {
    release();
    forgetVibe64Execution(engine);
  });
  const view = await vibe64SessionView({ projectSlug: "shop", sessionId: "b1" });
  assert.equal(view.ownerSession, false);
  assert.deepEqual(view.sessions.map((session) => session.folder), [place.sessionFolder("shop", "b1"), place.sessionFolder("blog", "b2")]);
  noteVibe64SharedExecution(engine, { person: "alice" });
  assert.equal(await vibe64ExecutionMayActForSession(engine, "a2", "shop"), true);
  assert.equal(await vibe64ExecutionMayActForSession(engine, "b1", "shop"), false);
});

// The editor's projects state folder is the daemon's, below its state root, and every session runs as the daemon, so a
// session can plant a link there. The view is answered at every execution's start: a planted link is left out, never
// followed, and stops no one's executions (security pass review R3, from R11).
test("a link a session plants among the editor's project state folders is left out and stops no one's view", async (t) => {
  const place = await workspace(t);
  const elsewhere = path.join(place.managedRoot, "elsewhere");
  await mkdir(path.join(elsewhere, "sessions", "active", "x1", "metadata"), { recursive: true });
  await writeFile(path.join(elsewhere, "sessions", "active", "x1", "metadata", "created_by"), "bob\n");
  await symlink(elsewhere, path.join(place.managedRoot, "state", "projects", "planted"));
  const view = await place.resolve({ projectSlug: "shop", sessionId: "b1" });
  assert.equal(view.person, "bob");
  assert.deepEqual(view.sessions.map((session) => session.folder),
    [place.sessionFolder("shop", "b1"), place.sessionFolder("blog", "b2")], "the same view, nothing from the link's place");
  assert.equal((await place.resolve({ projectSlug: "shop", sessionId: "a1" })).person, "alice", "and another person's too");
  assert.equal(await place.resolve({ projectSlug: "planted", sessionId: "x1" }), null, "the link is no project");
});

test("a session with no created_by record gets no owner-credential lines, whatever its own folder says; the owner's recorded session does", async (t) => {
  const place = await workspace(t);
  const owner = { home: `/home/${daemon.username}`, username: daemon.username };
  // A member's renewed session from before renewal carried created_by: no trusted record, and its own folder claiming
  // to be the owner's and renewed from the owner's session.
  const stateFolder = path.join(place.managedRoot, "state", "projects", "shop", "sessions", "active", "renewed");
  await mkdir(path.join(place.sessionFolder("shop", "renewed"), "source"), { recursive: true });
  await mkdir(path.join(stateFolder, "metadata"), { recursive: true });
  await writeFile(path.join(stateFolder, "metadata", "created_by"), "olivia\n");
  await writeFile(path.join(stateFolder, "metadata", "renewed_from"), "o1\n");
  for (const folder of await place.helpers("shop", "renewed")) await mkdir(path.join(folder, "controls"), { recursive: true });
  await mkdir(sessionTempPath(path.join(place.sessionFolder("shop", "renewed"), "source")), { recursive: true });
  for (const id of ["old", "renewed"]) {
    const view = await place.resolve({ projectSlug: "shop", sessionId: id });
    const checked = checkedSessionView({ ownerSession: view.ownerSession, sessions: view.sessions }, daemon,
      { settings: place.settings, managedRoot: place.managedRoot });
    assert.deepEqual(ownerCredentialLines(owner, { ownerSession: checked.ownerSession }), [], id);
  }
  const ownersView = await place.resolve({ projectSlug: "blog", sessionId: "o1" });
  assert.equal(ownerCredentialLines(owner, { ownerSession: ownersView.ownerSession }).length, 1);
});
