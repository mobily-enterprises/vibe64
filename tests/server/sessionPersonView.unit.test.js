import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, symlink } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { DAEMON_USERNAME_PREFIX, MANAGED_ROOT } from "../../packages/vibe64-execution/src/host/hostAccounts.js";
import { managedExecutionPayloadFolderLines } from "../../packages/vibe64-execution/src/host/helperPayload.js";
import { ownerCredentialLines } from "../../packages/vibe64-execution/src/host/sessionSecrets.js";
import { checkedSessionView, sessionViewLines } from "../../packages/vibe64-execution/src/host/sessionView.js";
import {
  installVibe64SessionViewResolver,
  noteVibe64SessionExecution,
  noteVibe64SharedExecution,
  forgetVibe64Execution,
  vibe64ExecutionMayActForSession,
  vibe64SessionView
} from "../../packages/vibe64-execution/src/server/managedExecution.js";

// Every session of a workspace runs as its daemon, so only a unit's view keeps one person's sessions from another's
// (security pass, item 19): a unit of person B's session sees none of person A's sessions (their folders, controls,
// given values and temporary folders), and a unit of A's other session still sees A's first one, as one person's
// sessions are one another's (the owner's decision of 9 Dec 2026).

const owner = { username: `${DAEMON_USERNAME_PREFIX}shop`, uid: 1000 };

async function workspace(t) {
  const managedRoot = await mkdtemp(path.join(os.tmpdir(), "session-view-"));
  t.after(() => rm(managedRoot, { force: true, recursive: true }));
  const root = path.join(managedRoot, "shop");
  const helpersRoot = path.join(managedRoot, "helpers");
  const sessionFolder = (project, id) => path.join(root, "projects", project, "sessions", "active", id);
  const helper = (group, key) => path.join(helpersRoot, "shop", group, key);
  const temp = (key) => path.join(root, "tmp", `v64s-${key}`);
  const folders = [
    sessionFolder("shop", "a1"), sessionFolder("shop", "a2"), sessionFolder("blog", "b1"), sessionFolder("shop", "b2"),
    helper("codex-git-command", "aaaa0001aaaa0001"), helper("codex-git-command", "aaaa0002aaaa0002"),
    helper("codex-git-command", "bbbb0001bbbb0001"), helper("files", "bbbb00000001"), helper("files", "aaaa00000001"),
    temp("a00000000001"), temp("a00000000002"), temp("b00000000001"),
    path.join(root, "tmp", "v64-session-secrets", "v64s-a00000000001"),
    path.join(root, "tmp", "v64-session-secrets", "v64s-b00000000001")
  ];
  for (const folder of folders) await mkdir(path.join(folder, "controls"), { recursive: true });
  const settings = { VIBE64_SESSION_HELPERS_ROOT: helpersRoot };
  const a1 = { folder: sessionFolder("shop", "a1"), helpers: [helper("codex-git-command", "aaaa0001aaaa0001"), helper("files", "aaaa00000001")], temp: temp("a00000000001") };
  const a2 = { folder: sessionFolder("shop", "a2"), helpers: [helper("codex-git-command", "aaaa0002aaaa0002")], temp: temp("a00000000002") };
  const b1 = { folder: sessionFolder("blog", "b1"), helpers: [helper("codex-git-command", "bbbb0001bbbb0001"), helper("files", "bbbb00000001")], temp: temp("b00000000001") };
  const b2 = { folder: sessionFolder("shop", "b2"), helpers: [] };
  return { a1, a2, b1, b2, helper, helpersRoot, managedRoot, root, sessionFolder, settings, temp };
}

function linesFor(place, sessions, sessionTemp = "") {
  const view = checkedSessionView({ ownerSession: false, sessions }, owner, { settings: place.settings, managedRoot: place.managedRoot });
  return sessionViewLines(owner, view, { settings: place.settings, sessionTemp, managedRoot: place.managedRoot });
}

// Each line's kind and the path it mounts on.
function mounts(lines) {
  return lines.map((line) => /^(BindPaths|TemporaryFileSystem|InaccessiblePaths)=-?(\/[^:]*)(?::ro)?$/u.exec(line))
    .filter(Boolean).map(([, kind, target]) => ({ kind, target }));
}

// What a unit with these lines can reach of `folder`: systemd mounts each path below those above it, so the deepest line
// at or above it decides: a bind shows it, an empty folder hides what is below it, a hidden path hides itself too.
function reaches(lines, folder) {
  const deciding = mounts(lines).filter(({ kind, target }) => folder.startsWith(`${target}/`) ||
    (folder === target && kind !== "TemporaryFileSystem")).sort((a, b) => b.target.length - a.target.length)[0];
  return !deciding || deciding.kind === "BindPaths";
}

test("a unit of person B's session can't reach person A's session folder, controls, given values or temporary folder", async (t) => {
  const place = await workspace(t);
  const lines = linesFor(place, [place.b1, place.b2], place.b1.temp);
  const secretsOf = (session) => path.join(place.root, "tmp", "v64-session-secrets", path.basename(session.temp));
  assert.deepEqual({
    folderA1: reaches(lines, path.join(place.a1.folder, "source")),
    folderA2: reaches(lines, place.a2.folder),
    controlsA1: reaches(lines, path.join(place.a1.helpers[0], "controls")),
    uploadsA1: reaches(lines, place.a1.helpers[1]),
    tempA1: reaches(lines, place.a1.temp),
    secretsA1: reaches(lines, secretsOf(place.a1)),
    ownFolder: reaches(lines, path.join(place.b1.folder, "source")),
    ownOtherProjectSession: reaches(lines, place.b2.folder),
    ownControls: reaches(lines, path.join(place.b1.helpers[0], "controls")),
    ownTemp: reaches(lines, place.b1.temp),
    ownSecrets: reaches(lines, secretsOf(place.b1))
  }, {
    folderA1: false,
    folderA2: false,
    controlsA1: false,
    uploadsA1: false,
    tempA1: false,
    secretsA1: false,
    ownFolder: true,
    ownOtherProjectSession: true,
    ownControls: true,
    ownTemp: true,
    ownSecrets: true
  }, lines.join("\n"));
});

test("a unit of person A's other session still reaches A's first session, its controls and its values", async (t) => {
  const place = await workspace(t);
  const lines = linesFor(place, [place.a2, place.a1], place.a2.temp);
  const secretsA1 = path.join(place.root, "tmp", "v64-session-secrets", path.basename(place.a1.temp));
  assert.equal(reaches(lines, path.join(place.a1.folder, "source")), true);
  assert.equal(reaches(lines, path.join(place.a1.helpers[0], "controls")), true);
  assert.equal(reaches(lines, secretsA1), true);
  assert.equal(reaches(lines, place.a1.temp), true);
  assert.equal(reaches(lines, path.join(place.b1.folder, "source")), false, "but no session of B's");
  assert.equal(reaches(lines, place.b1.helpers[0]), false);
});

// The folders above each hidden one, up to the workspace's folder (below root's managed root) or the workspace's folder of
// session helpers (below the host's), are the daemon's, which every session is: a unit of B's that renamed one
// (projects/shop/sessions, tmp) would have its next unit hide a path where nothing is, and read A's sessions, controls
// and given values where the rename put them. Each is pinned, bound onto itself, so rename(2) refuses it in the unit
// (EBUSY), as the editor's private state's folders are.
test("a unit of person B's session can't move a folder above person A's hidden sessions, controls or values", async (t) => {
  const place = await workspace(t);
  // Every unit of the daemon's already pins the workspace's tmp, above the editor's payload folder (helperPayload.js).
  const payloadPins = managedExecutionPayloadFolderLines(owner).filter((line) => line.startsWith("BindPaths=-"))
    .map((line) => line.replace(`=-${path.join(MANAGED_ROOT, "shop")}/`, `=-${place.root}/`));
  assert.deepEqual(payloadPins, [`BindPaths=-${path.join(place.root, "tmp")}`]);
  const lines = [...payloadPins, ...linesFor(place, [place.b1], place.b1.temp)];
  const mountPoints = new Set(mounts(lines).map(({ target }) => target));
  const helpersOfWorkspace = path.join(place.helpersRoot, "shop");
  const movable = new Set();
  for (const { kind, target } of mounts(lines).filter(({ kind }) => kind !== "BindPaths")) {
    const top = target.startsWith(`${helpersOfWorkspace}/`) ? place.helpersRoot : place.root;
    for (let above = path.dirname(target); above !== top && above.startsWith(`${top}/`); above = path.dirname(above)) {
      if (!mountPoints.has(above)) movable.add(`${above} (above ${kind} ${target})`);
    }
  }
  assert.deepEqual([...movable], [], lines.join("\n"));
  assert.equal(reaches(lines, path.join(place.a1.folder, "source")), false, "and pinned folders still hide A's");
  assert.equal(reaches(lines, path.join(place.b1.folder, "source")), true, "and show B's own");
});

test("a unit whose request names no view keeps the workspace's whole view", async (t) => {
  const place = await workspace(t);
  assert.equal(checkedSessionView(undefined, owner, { settings: place.settings, managedRoot: place.managedRoot }), null);
  assert.deepEqual(sessionViewLines(owner, null, { settings: place.settings, managedRoot: place.managedRoot }), []);
});

test("root refuses a view naming anything but this workspace's sessions' own folders", async (t) => {
  const place = await workspace(t);
  const check = (sessions) => checkedSessionView({ sessions }, owner, { settings: place.settings, managedRoot: place.managedRoot });
  assert.throws(() => check([]), /between 1 and/u);
  assert.throws(() => check([{ folder: path.join(place.root, "projects", "shop") }]), /no open session's folder/u);
  assert.throws(() => check([{ folder: path.join(place.root, "services", "sqlite", "x", "y", "z") }]), /no open session's folder/u);
  assert.throws(() => check([{ folder: `${place.a1.folder}/../a2` }]), /normalized/u);
  assert.throws(() => check([{ ...place.a1, helpers: [path.join(place.root, "tmp", "x")] }]), /session helpers/u);
  assert.throws(() => check([{ ...place.a1, temp: path.join(place.root, "tmp", "v64-session-secrets") }]), /temporary folder/u);
  assert.throws(() => checkedSessionView({ sessions: [place.a1] }, owner, { settings: {}, managedRoot: place.managedRoot }),
    /session helpers/u, "a host naming no session helpers' folder accepts no helper folder");
  // A session's folder reached through a link is refused: binding it back would bind back where the link points.
  const linked = place.sessionFolder("shop", "linked");
  await symlink(place.b1.folder, linked);
  assert.throws(() => check([{ folder: linked }]), /not a folder/u);
});

test("an engine runtime serving one person acts for that person's sessions alone, as the host answers who made each", async (t) => {
  const made = new Map([["shop/a1", "alice"], ["shop/a2", "alice"], ["blog/b1", "bob"]]);
  const release = installVibe64SessionViewResolver(async ({ projectSlug, sessionId }) => {
    const person = made.get(`${projectSlug}/${sessionId}`);
    return person ? { person, ownerSession: person === "alice", sessions: [{ folder: `/w/${projectSlug}/${sessionId}` }] } : null;
  });
  const engine = "c7a1e0b2-0000-4000-8000-0000000000e1";
  const own = "c7a1e0b2-0000-4000-8000-0000000000e2";
  t.after(() => {
    release();
    forgetVibe64Execution(engine);
    forgetVibe64Execution(own);
  });
  noteVibe64SharedExecution(engine, { person: "alice" });
  noteVibe64SessionExecution({ id: own, projectSlug: "blog", sessionId: "b1" });
  assert.equal(await vibe64ExecutionMayActForSession(engine, "a1", "shop"), true);
  assert.equal(await vibe64ExecutionMayActForSession(engine, "a2", "shop"), true);
  assert.equal(await vibe64ExecutionMayActForSession(engine, "b1", "blog"), false, "never another person's session");
  assert.equal(await vibe64ExecutionMayActForSession(engine, "unknown", "shop"), false, "nor a session the host cannot place");
  assert.equal(await vibe64ExecutionMayActForSession(own, "b1", "blog"), true);
  assert.equal(await vibe64ExecutionMayActForSession(own, "a1", "shop"), false);
  assert.deepEqual(await vibe64SessionView({ projectSlug: "blog", sessionId: "b1" }),
    { ownerSession: false, sessions: [{ folder: "/w/blog/b1" }] });
  assert.equal(await vibe64SessionView({ projectSlug: "blog" }), null, "an execution of no session names no view");
});

// The owner's credentials (security pass, D4, 004-1/004-2/046-1): mn's keys in the owner's credentials, and the copy of
// the Staging login key and the secret-card answers in the owner's session's own folder of values. A unit of a team
// member's session gets no owner-credentials line and reaches neither the owner session's folder of values nor its
// `staging-ssh/` copy; a unit of the owner's session gets the owner's credentials bound in.
test("a member's unit gets none of the owner's credentials nor the owner's session's key copy and answers; the owner's gets them", async (t) => {
  const place = await workspace(t);
  const ownerSecrets = path.join(place.root, "tmp", "v64-session-secrets", path.basename(place.a1.temp));
  const member = linesFor(place, [place.b1, place.b2], place.b1.temp);
  assert.equal(reaches(member, path.join(ownerSecrets, "staging-ssh", "id_ed25519")), false, member.join("\n"));
  assert.equal(reaches(member, path.join(ownerSecrets, "STRIPE_TEST_KEY")), false);
  const daemon = { ...owner, home: `/home/${owner.username}` };
  assert.deepEqual(ownerCredentialLines(daemon, { ownerSession: checkedSessionView({ ownerSession: false, sessions: [place.b1] }, owner,
    { settings: place.settings, managedRoot: place.managedRoot }).ownerSession }), []);
  const ownerView = checkedSessionView({ ownerSession: true, sessions: [place.a1, place.a2] }, owner, { settings: place.settings, managedRoot: place.managedRoot });
  const ownerLines = ownerCredentialLines(daemon, { ownerSession: ownerView.ownerSession });
  assert.equal(ownerLines.length, 1);
  assert.ok(ownerLines[0].startsWith(`BindPaths=${daemon.home}/.local/state/vibe64/editor-private/owner-credentials:`), ownerLines[0]);
  assert.ok(ownerLines[0].endsWith("/tmp/v64-session-secrets/owner-credentials"), ownerLines[0]);
  assert.equal(reaches(linesFor(place, [place.a1, place.a2], place.a1.temp), path.join(ownerSecrets, "staging-ssh", "id_ed25519")), true,
    "the owner's own session keeps its key copy");
});
