import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { privateStatePath } from "../../packages/vibe64-core/src/server/privateStores.js";
import { projectCommandRequest } from "../../packages/vibe64-packaging/src/server/projectCommands.js";
import {
  editorPrivateStateLines,
  editorPrivateStateRoot,
  editorPrivateStateUnitLines,
  PUBLISHING_TOOLCHAINS_FOLDER
} from "../../packages/vibe64-execution/src/host/editorPrivateState.js";
import { MANAGED_EXECUTION_KINDS } from "../../packages/vibe64-execution/src/host/executionIdentity.js";
import {
  executionViewLines,
  parseExecutionView,
  sessionReachAnswer
} from "../../packages/vibe64-execution/src/host/executionView.js";
import { UNIT_VIEWS } from "../../packages/vibe64-execution/src/host/executionViewKinds.js";
import { DAEMON_USERNAME_PREFIX, MANAGED_ROOT } from "../../packages/vibe64-execution/src/host/hostAccounts.js";

// The unit lines of an execution whose request names a view (executionView.js): what it sees of the daemon's home,
// the workspace's folders and any further folder the editor hides, and which folders the editor may bind back. The
// real host proof of the same lines is tests/server/sessionEscapesHost.unit.test.js.

const HELPER = new URL("../../packages/vibe64-execution/src/host/execHelper.js", import.meta.url).pathname;
const WORKSPACE = path.join(MANAGED_ROOT, "viewtest");
const DAEMON = `${DAEMON_USERNAME_PREFIX}viewtest`;
const SETTINGS = { VIBE64_MANAGED_SERVICE_FOLDERS: "mariadb postgresql", VIBE64_SESSION_SERVICE_FOLDERS: "sqlite" };

/** A daemon of this test's own: its home a private folder of this process's account. */
function daemon(t) {
  const parent = mkdtempSync(path.join(os.tmpdir(), "execution-view-"));
  t.after(() => rmSync(parent, { force: true, recursive: true }));
  const home = path.join(parent, "home");
  mkdirSync(home, { mode: 0o700 });
  const own = (relative, file = false) => {
    const target = path.join(home, relative);
    mkdirSync(file ? path.dirname(target) : target, { recursive: true, mode: 0o700 });
    if (file) writeFileSync(target, "");
    return target;
  };
  return { home, own, owner: { home, uid: process.getuid(), username: DAEMON }, parent };
}

const view = (fields = {}) => ({ hide: [], read: [], write: [], ...fields });

test("a view is the daemon's own job, Preview, terminal, browser, browser-test wrapper or service, of at most 64 absolute folders in each list", () => {
  const owner = { home: `/home/${DAEMON}`, username: DAEMON };
  const context = { kind: "job", owner, targetUser: owner };
  assert.deepEqual(parseExecutionView({ write: ["/a", "/a"], read: ["/b"] }, context), { hide: [], read: ["/b"], write: ["/a"] });
  for (const kind of ["browser", "control", "preview", "service", "terminal"]) {
    assert.deepEqual(parseExecutionView({ write: ["/a"] }, { ...context, kind }), { hide: [], read: [], write: ["/a"] }, kind);
  }
  const refusals = {
    notAnObject: [["/a"], context],
    unknownField: [{ write: [], bind: [] }, context],
    relative: [{ write: ["a"] }, context],
    unnormalized: [{ write: ["/a/../b"] }, context],
    root: [{ read: ["/"] }, context],
    colon: [{ read: ["/a:b"] }, context],
    tooMany: [{ read: Array.from({ length: 65 }, (_, index) => `/f${index}`) }, context],
    engine: [{}, { ...context, kind: "codex-app-server" }],
    staging: [{}, { ...context, stagingAccount: { username: "s" } }],
    person: [{}, { ...context, targetUser: { username: "someone" } }]
  };
  const refused = Object.entries(refusals).filter(([, [value, given]]) => {
    try {
      parseExecutionView(value, given);
      return false;
    } catch (error) {
      return /rejected an execution's view/u.test(error.message);
    }
  }).map(([name]) => name);
  assert.deepEqual(refused, Object.keys(refusals));
});

test("a viewed unit sees its home and the workspace as empty folders of its own, with only what is named bound back", (t) => {
  const { home, own, owner } = daemon(t);
  own(".cache");
  own(".npm");
  own(".config/mn");
  own(".gitconfig", true);
  const source = own("projects/a/source");
  const helpers = own("helpers");
  const lines = executionViewLines(owner, view({ read: [helpers], write: [source] }), {
    cwd: source,
    gid: 1234,
    settings: { ...SETTINGS, VIBE64_SESSION_HOME_FOLDERS: ".config/mn .config/absent" }
  });
  assert.deepEqual(lines, [
    `TemporaryFileSystem=${home}:mode=0700,uid=${owner.uid},gid=1234`,
    `TemporaryFileSystem=${WORKSPACE}:ro`,
    `TemporaryFileSystem=${WORKSPACE}/tmp:mode=0700,uid=${owner.uid},gid=1234`,
    "PrivateTmp=yes",
    `BindPaths=${home}/.cache`,
    `BindPaths=${home}/.npm`,
    `BindPaths=${home}/.config/mn`,
    `BindPaths=${source}`,
    `BindReadOnlyPaths=${home}/.gitconfig`,
    `BindReadOnlyPaths=${helpers}`
  ]);
});

test("a view binds no link, nothing in or above the editor's private state, and no folder that is not the daemon's", (t) => {
  const { home, own, owner, parent } = daemon(t);
  own(".local/state/vibe64/editor-private");
  const target = own("projects/b");
  symlinkSync(target, path.join(home, "linked"));
  symlinkSync(home, path.join(parent, "home-link"));
  const refusals = {
    link: { write: [path.join(home, "linked")] },
    throughLink: { write: [path.join(home, "linked", "x")] },
    stateRoot: { write: [path.join(home, ".local/state/vibe64")] },
    privateState: { read: [path.join(home, ".local/state/vibe64/editor-private")] },
    workspaceTemp: { write: [`${WORKSPACE}/tmp`] },
    payloads: { read: [`${WORKSPACE}/tmp/managed-execution-payloads/x`] },
    sessionSecrets: { read: [`${WORKSPACE}/tmp/v64-session-secrets`] },
    servicesFolder: { write: [`${WORKSPACE}/services`] },
    workspace: { write: [WORKSPACE] },
    managedService: { write: [`${WORKSPACE}/services/mariadb`] },
    belowManagedService: { read: [`${WORKSPACE}/services/mariadb/data`] },
    wholeUnnamedService: { read: [`${WORKSPACE}/services/voice`] },
    // Every project's databases, as the folder's old layout kept them, directly in sqlite/, though sessions use it.
    wholeSessionService: { write: [`${WORKSPACE}/services/sqlite`] }
  };
  const refused = Object.entries(refusals).filter(([, fields]) => {
    try {
      executionViewLines(owner, view(fields), { gid: 1, settings: SETTINGS });
      return false;
    } catch (error) {
      return /rejected an execution's view/u.test(error.message);
    }
  }).map(([name]) => name);
  assert.deepEqual(refused, Object.keys(refusals));
  // A folder of one session's own resources below a service folder, and one database's own folder, are named; each
  // is missing here, so nothing is bound.
  const allowed = executionViewLines(owner, view({
    read: [`${WORKSPACE}/services/voice/app/development/session-a`],
    write: [`${WORKSPACE}/services/sqlite/shop`]
  }), { gid: 1, settings: SETTINGS });
  assert.equal(allowed.some((line) => line.includes("/services/")), false);
});

test("a view hides a further folder only when it is the daemon's own private folder, apart from its home and workspace", (t) => {
  const { home, owner, parent } = daemon(t);
  const helpers = mkdtempSync(path.join(os.tmpdir(), "execution-view-helpers-"));
  t.after(() => rmSync(helpers, { force: true, recursive: true }));
  const attachments = path.join(helpers, "files", "session-a");
  mkdirSync(attachments, { recursive: true, mode: 0o700 });
  const lines = executionViewLines(owner, view({ hide: [helpers], read: [attachments] }), { gid: 1 });
  assert.ok(lines.includes(`TemporaryFileSystem=${helpers}:ro`), lines.join("\n"));
  assert.ok(lines.includes(`BindReadOnlyPaths=${attachments}`), lines.join("\n"));
  chmodSync(helpers, 0o750);
  const refusals = { groupReadable: helpers, notOwn: "/usr", holdsHome: parent, missing: path.join(helpers, "absent") };
  const refused = Object.entries(refusals).filter(([, folder]) => {
    try {
      executionViewLines(owner, view({ hide: [folder] }), { gid: 1 });
      return false;
    } catch (error) {
      return /rejected an execution's view/u.test(error.message);
    }
  }).map(([name]) => name);
  assert.deepEqual(refused, Object.keys(refusals));
  // A folder in the home is hidden with it already.
  assert.equal(executionViewLines(owner, view({ hide: [path.join(home, "x")] }), { gid: 1 }).filter((line) => line.startsWith("TemporaryFileSystem=")).length, 3);
});

// Every unit of the daemon's of these kinds ran a project's code with the daemon's folders in reach when its request
// named no view: a caller that forgot its view showed it every session's and project's folders and the state root.
test("a daemon's job, Preview, browser, browser-test wrapper or service unit whose request names no view sees none of the daemon's folders", (t) => {
  const named = { home: `/home/${DAEMON}`, username: DAEMON };
  const unnamed = (kind, fields = {}) => parseExecutionView(undefined, { kind, owner: named, targetUser: named, ...fields });
  const empty = { hide: [], read: [], unnamed: true, write: [] };
  assert.deepEqual(Object.fromEntries([...MANAGED_EXECUTION_KINDS].sort().map((kind) => [kind, unnamed(kind)])), {
    assistant: null,
    browser: empty,
    control: empty,
    job: empty,
    preview: empty,
    service: empty,
    terminal: null
  });
  // A person's units and a Staging account's are outside views.
  assert.equal(unnamed("job", { targetUser: { username: "someone" } }), null);
  assert.equal(unnamed("job", { stagingAccount: { username: "s" } }), null);
  // It starts outside the daemon's folders with nothing of theirs bound back but the fixed list, and in them not at
  // all, its refusal naming the fix.
  const { home, own, owner } = daemon(t);
  const source = own("projects/a/source");
  own(".npm");
  const view = parseExecutionView(null, { kind: "job", owner, targetUser: owner });
  const lines = executionViewLines(owner, view, { cwd: "/", gid: 1 });
  assert.deepEqual(lines.filter((line) => line.startsWith("Bind")), [`BindPaths=${home}/.npm`]);
  for (const cwd of [source, home, `${WORKSPACE}/projects`]) {
    assert.throws(() => executionViewLines(owner, view, { cwd, gid: 1 }),
      /its request names no view, so it sees none of the daemon's folders, and its working folder .* its caller names the folders it works in, as its request's view or, through the editor's command gateway, as its allowedRoots/u,
      cwd);
  }
});

test("a viewed unit whose working folder is in none of its folders starts nothing", (t) => {
  const { home, own, owner } = daemon(t);
  const source = own("projects/a/source");
  const lines = (cwd) => executionViewLines(owner, view({ write: [source] }), { cwd, gid: 1 });
  assert.ok(lines(path.join(source, "deeper")).length > 0);
  assert.ok(lines("/").length > 0);
  for (const cwd of [home, path.join(home, "projects/b"), `${WORKSPACE}/projects`]) {
    assert.throws(() => lines(cwd), /working folder .* is in none of the folders it names/u, cwd);
  }
});

// A managed service's operation (its administration over its socket, its archive) works in that service's own folder,
// which its unit gets back by the folder the request names (managedServicesLines) and which no view may name.
test("a viewed unit for a managed service's operation may work in the folder of the service it names, and no other", (t) => {
  const { owner, parent } = daemon(t);
  const archives = path.join(parent, "archives");
  mkdirSync(archives);
  const services = `${WORKSPACE}/services`;
  const lines = (cwd, serviceFolder) =>
    executionViewLines(owner, view({ write: [archives] }), { cwd, gid: 1, serviceFolder, settings: SETTINGS });
  assert.ok(lines(`${services}/postgresql`, "postgresql").length > 0);
  assert.ok(lines(`${services}/postgresql/data`, "postgresql").length > 0);
  for (const [cwd, serviceFolder] of [
    [`${services}/postgresql`, ""],
    [`${services}/postgresql`, "mariadb"],
    [services, "postgresql"],
    [`${services}/postgresql-old`, "postgresql"]
  ]) {
    assert.throws(() => lines(cwd, serviceFolder), /working folder .* is in none of the folders it names/u, `${cwd} ${serviceFolder}`);
  }
});

// The publishing toolchains (Java, the Android SDK) are in the editor's private state, which the editor alone writes; a
// Stage 1 build, a job, runs them (Packaging's buildApk.js hands it JAVA_HOME and ANDROID_HOME there).
test("a job unit sees the publishing toolchains alone of the private state, read-only, and no other unit sees them", (t) => {
  const { home, own, owner } = daemon(t);
  const pinsAndHide = editorPrivateStateLines(owner);
  const lines = (unit) => editorPrivateStateUnitLines(owner, unit);
  own(".local/state/vibe64/editor-private");
  // Before the editor installs any, every unit hides the private state whole.
  assert.deepEqual([lines({ job: true }), lines({ job: true, viewed: true })], [pinsAndHide, []]);
  const toolchains = own(`.local/state/vibe64/editor-private/${PUBLISHING_TOOLCHAINS_FOLDER}`);
  assert.deepEqual(lines({ job: true }), [
    ...pinsAndHide.slice(0, -1),
    `TemporaryFileSystem=${editorPrivateStateRoot(owner)}:ro`,
    `BindReadOnlyPaths=${toolchains}`
  ]);
  assert.deepEqual(lines({ job: true, viewed: true }), [`BindReadOnlyPaths=${toolchains}`]);
  assert.deepEqual([lines({}), lines({ viewed: true })], [pinsAndHide, []]);
  // A link at the toolchains' name starts no job.
  rmSync(toolchains, { recursive: true });
  symlinkSync(home, toolchains);
  assert.throws(() => lines({ job: true }), /refused the publishing toolchains/u);
  // The folder is the one the publishing service installs them in by default, and a Stage 1 build runs as a job.
  assert.equal(privateStatePath(path.join(home, ".local", "state", "vibe64"), "publishing-toolchains"), toolchains);
  assert.equal(projectCommandRequest({ command: "gradle", cwd: "/build", env: { HOME: "/build-home" }, operationId: "publish-build" })
    .execution.kind, "job");
});

test("the host's settings name home folders for sessions only as plain folders of the home", (t) => {
  const { owner } = daemon(t);
  for (const folders of ["../outside", "/etc", ".config/./mn", ".config//mn", "a b/../c"]) {
    assert.throws(() => executionViewLines(owner, view(), { gid: 1, settings: { VIBE64_SESSION_HOME_FOLDERS: folders } }),
      /VIBE64_SESSION_HOME_FOLDERS/u, folders);
  }
});

// session-reach was a constant, "partial: units whose request names a view", which said nothing of which kinds of
// unit kept the daemon's folders, and that a later change could flip to allow-list with no kind's view behind it.
test("the helper answers session-reach from what each kind of unit it starts sees, naming those that see the daemon's folders", () => {
  // Every kind the helper starts is in the table, and each is viewed, not yet, or exempt with its reason.
  assert.deepEqual(Object.keys(UNIT_VIEWS).sort(), [...MANAGED_EXECUTION_KINDS].sort());
  for (const [kind, reach] of Object.entries(UNIT_VIEWS)) {
    assert.match(reach, /^(?:viewed|not yet|exempt: \S.{19,})$/u, kind);
  }
  // A viewed kind's unit that names no view sees none of the daemon's folders; a not-yet kind's keeps them.
  const owner = { home: `/home/${DAEMON}`, username: DAEMON };
  for (const [kind, reach] of Object.entries(UNIT_VIEWS).filter(([, value]) => !value.startsWith("exempt: "))) {
    assert.equal(parseExecutionView(undefined, { kind, owner, targetUser: owner }) !== null, reach === "viewed", kind);
  }
  assert.equal(sessionReachAnswer({ job: "viewed", service: "exempt: a reason of twenty characters" }), "allow-list");
  assert.equal(sessionReachAnswer({ job: "viewed", terminal: "not yet" }),
    "partial: terminal units that name no view keep the daemon's folders");
  assert.equal(sessionReachAnswer({ job: "viewd", preview: "exempt:" }),
    "partial: job and preview units that name no view keep the daemon's folders");
  assert.equal(sessionReachAnswer({ assistant: "not yet", job: "viewed", control: "not yet", terminal: "not yet" }),
    "partial: assistant, control and terminal units that name no view keep the daemon's folders");
  // Today the engines' and terminals' units keep the daemon's home, so the host's rotation of secrets reads it as not yet.
  assert.equal(sessionReachAnswer(), "partial: assistant and terminal units that name no view keep the daemon's folders");
  const answer = spawnSync(process.execPath, [HELPER, "session-reach"], { encoding: "utf8", timeout: 30_000 });
  assert.deepEqual([answer.status, answer.stdout], [0, `${sessionReachAnswer()}\n`]);
  assert.notEqual(spawnSync(process.execPath, [HELPER, "session-reach", "extra"], { encoding: "utf8", timeout: 30_000 }).status, 0);
});
