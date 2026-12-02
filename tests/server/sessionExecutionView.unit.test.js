import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";

import { runWithProjectRequestContext } from "../../packages/vibe64-core/src/server/projectRequestContext.js";
import { editorHiddenRoots } from "../../packages/vibe64-execution/src/server/editorHiddenRoots.js";
import { installVibe64ManagedExecutionProvider } from "../../packages/vibe64-execution/src/server/managedExecution.js";
import { normalizeVibe64CommandRequest } from "../../packages/vibe64-execution/src/server/request.js";
import { runVibe64Command } from "../../packages/vibe64-execution/src/server/runVibe64Command.js";
import { managedResourceFolders } from "../../packages/vibe64-project/src/server/projectSessionEnvironment.js";
import { attachmentHostDirectory } from "../../packages/vibe64-terminals/src/server/codexAttachmentFolders.js";
import { sessionExecutionView } from "../../packages/vibe64-terminals/src/server/sessionExecutionView.js";
import { unixCommandSocketPath } from "../../packages/vibe64-terminals/src/server/unixJsonCommand.js";
import * as launchStart from "../../packages/vibe64-terminals/src/server/outputTargetLaunchStart.js";
import { commandHostDir } from "../../packages/vibe64-terminals/src/server/codexGitCommandWrappers.js";

// A session's execution names its view (sessionExecutionView.js), which the exec helper turns into the unit's own
// folders: its session's and its project's folders, and nothing else of the daemon's state.

test("a session's view hides the session helpers' and agents' runtime folders and names only its own folders back", async () => {
  const helpers = "/state/session-helpers";
  const env = { VIBE64_AGENT_RUNTIME_DIR: "/state/agents", VIBE64_CODEX_ATTACHMENTS_ROOT: helpers };
  // As the AI command computes it, in its session's project's context, which keys its attachments.
  await runWithProjectRequestContext({ slug: "shop", targetRoot: "/projects/shop" }, () => {
    const attachments = (sessionId) => attachmentHostDirectory("/projects/shop", sessionId, "", { env });
    const view = sessionExecutionView({
      attachmentRoots: ["/projects/shop/sessions/a/source", "/projects/shop", ""],
      env,
      read: [path.join(helpers, "codex-git-command", "a"), "relative"],
      resourceFolders: { read: ["/services/voice/app/development/a"], write: ["/services/sqlite/shop"] },
      sessionId: "a",
      write: ["/projects/shop/sessions/a/source", "/projects/shop/sessions/a/source/"]
    });
    assert.deepEqual(view, {
      hide: [helpers, "/state/agents"],
      read: [path.join(helpers, "codex-git-command", "a"), attachments("a"), "/services/voice/app/development/a"],
      write: ["/projects/shop/sessions/a/source", "/services/sqlite/shop"]
    });
    // The attachment folder is that session's alone.
    assert.ok(attachments("a").startsWith(path.join(helpers, "files") + path.sep));
    assert.notEqual(attachments("b"), attachments("a"));
  });
  // A host that names no agents' runtime folder hides only the session helpers' folder; one that names no session
  // helpers' folder keeps it in the daemon's state folder, hidden with its home, and names no attachments.
  assert.deepEqual(sessionExecutionView({ env: { VIBE64_CODEX_ATTACHMENTS_ROOT: helpers }, sessionId: "a" }).hide, [helpers]);
  assert.deepEqual(sessionExecutionView({ attachmentRoots: ["/projects/shop"], env: {}, sessionId: "a" }),
    { hide: [], read: [], write: [] });
});

// A session's controls (Git, its session command, Preview, Env, database, Pages) listen on sockets in a folder of its own
// below the editor's TMPDIR, a managed host's workspace temporary folder, which every viewed unit sees empty: a view
// that names the session's control folder (its wrappers' folder) names that socket folder back, read-only, since a
// client connects to a socket it cannot write, or writable for the one unit that listens there itself (its Preview's
// browser worker). An output target's launch names it as an agent's command does.
test("a session's view names its own session's control sockets' folder, read-only, or writable for a unit that listens there", () => {
  const helpers = "/state/session-helpers";
  const env = { TMPDIR: "/workspace/tmp", VIBE64_CODEX_ATTACHMENTS_ROOT: helpers };
  const controls = (session) => path.join(helpers, "codex-git-command", session);
  const sockets = (session) => path.dirname(unixCommandSocketPath(path.join(controls(session), "git-command.sock"), { env }));
  assert.equal(path.dirname(sockets("a")), "/workspace/tmp");
  assert.notEqual(sockets("a"), sockets("b"));
  assert.deepEqual(sessionExecutionView({ controlFolder: controls("a"), env, sessionId: "a" }),
    { hide: [helpers], read: [sockets("a")], write: [] });
  assert.deepEqual(sessionExecutionView({ controlFolder: controls("a"), env, sessionId: "a", sockets: "write" }),
    { hide: [helpers], read: [], write: [sockets("a")] });
  assert.throws(() => sessionExecutionView({ controlFolder: controls("a"), env, sessionId: "a", sockets: "all" }), TypeError);
  // A launch's session control folder is its agent's (commandHostDir, by its project runtime's state root).
  assert.equal(typeof launchStart.launchView, "function", "an output target's launch names its view through launchView");
  const agentControls = commandHostDir({ env, sessionId: "a", stateRoot: "/state" });
  const agentSockets = path.dirname(unixCommandSocketPath(path.join(agentControls, "git-command.sock"), { env }));
  assert.deepEqual(launchStart.launchView({
    context: { runtime: { stateRoot: "/state" } },
    env,
    resources: { resourceFolders: { read: [], write: ["/services/sqlite/shop"] } },
    roots: ["/projects/shop/sessions/a/source"],
    sessionId: "a",
    usageLaunch: { recordingDirectory: "/state/recordings/a" }
  }), {
    hide: [helpers],
    read: [agentSockets],
    write: ["/projects/shop/sessions/a/source", "/state/recordings/a", "/services/sqlite/shop"]
  });
});

test("only the editor's own account's commands name a view, as lists of absolute folders", () => {
  const request = (fields) => normalizeVibe64CommandRequest({ args: ["-s"], command: "bash", mode: "capture", ...fields },
    { editorEnv: {} });
  assert.deepEqual(request({ actor: "app", view: { write: ["/a/b/", "/a/b"], read: ["/c/../d"] } }).view,
    { hide: [], read: ["/d"], write: ["/a/b"] });
  assert.deepEqual(request({ view: { hide: ["/h"] } }).view, { hide: ["/h"], read: [], write: [] });
  for (const fields of [
    { view: ["/a"] },
    { view: { bind: ["/a"] } },
    { view: { write: "/a" } },
    { view: { read: ["a"] } },
    { view: { read: ["/a\n/b"] } },
    { view: { read: [7] } },
    { actor: "owner-user", view: { write: ["/a"] } },
    { actor: "app", envPolicy: "staging", stagingAccount: "v64s_0123456789ab", view: { write: ["/a"] } }
  ]) {
    assert.throws(() => request(fields), { code: "vibe64_command_view_invalid" }, JSON.stringify(fields));
  }
});

test("a session's managed resources' folders are those of the host's own file values, a database's writable", () => {
  assert.deepEqual(managedResourceFolders({
    platformEnvironment: {
      DATABASE_FILE: "/services/sqlite/shop/shop.sqlite",
      SPEECH_TOKEN_FILE: "/services/voice/app/development/a/speech.token",
      SPEECH_URL: "wss://speech.example/listen",
      DATABASE_COPY: "/services/sqlite/shop/copy.sqlite",
      UNNORMALIZED: "/services/../etc/x",
      ROOT: "/"
    },
    platformEnvironmentSources: {
      DATABASE_FILE: "vibe64-host:managed-resource:sqlite:main",
      DATABASE_COPY: "vibe64-host:managed-resource:sqlite:copy",
      SPEECH_TOKEN_FILE: "vibe64-host:managed-resource:voice:speech",
      SPEECH_URL: "vibe64-host:managed-resource:voice:speech"
    }
  }), { read: ["/services/voice/app/development/a"], write: ["/services/sqlite/shop"] });
  // A person's or a session's own value is never in the host's platform environment.
  assert.deepEqual(managedResourceFolders({}), { read: [], write: [] });
});

// A command of the daemon's whose request named no view ran with every folder of the daemon's in reach: a caller that
// forgot its view (an editor's internal Git command, a project service, a check) showed a project's code every session's
// and project's folders and the state root. And a view built by hand hid neither the session helpers' folder nor the
// agents' runtime folder, which on a managed host lie outside the folders every view hides.
test("a daemon's command of a viewed kind that names no view sees its allowedRoots alone, and every view hides the editor's hidden roots", () => {
  const editorEnv = { VIBE64_AGENT_RUNTIME_DIR: "/state/agents/", VIBE64_CODEX_ATTACHMENTS_ROOT: "/state/helpers" };
  const hide = ["/state/helpers", "/state/agents"];
  const request = (fields) => normalizeVibe64CommandRequest({ command: "git", mode: "capture", ...fields }, { editorEnv }).view;
  const roots = { allowedRoots: ["/projects/shop/source/", "/projects/shop/source", "/projects/shop/output"] };
  const ownRoots = { hide, read: [], write: ["/projects/shop/source", "/projects/shop/output"] };
  const service = { execution: { kind: "service", ownerId: "session-a" }, mode: "detached" };
  assert.deepEqual({
    job: request(roots),
    preview: request({ ...roots, purpose: "preview" }),
    browser: request({ ...roots, execution: { kind: "browser" } }),
    control: request({ ...roots, execution: { kind: "control" } }),
    service: request({ ...roots, ...service }),
    session: request({ ...roots, actor: "app" }),
    noRoots: request({})
  }, {
    job: ownRoots,
    preview: ownRoots,
    browser: ownRoots,
    control: ownRoots,
    service: ownRoots,
    session: ownRoots,
    noRoots: { hide, read: [], write: [] }
  });
  // A terminal's and an engine's units are not viewed yet, and a person's and a Staging account's are outside views.
  assert.deepEqual({
    terminal: request({ ...roots, mode: "pty" }),
    assistant: request({ ...roots, execution: { kind: "assistant" } }),
    person: request({ ...roots, actor: "owner-user" }),
    staging: request({ ...roots, actor: "app", envPolicy: "staging", stagingAccount: "v64s_0123456789ab" })
  }, { terminal: null, assistant: null, person: null, staging: null });
  // A view the caller names keeps its folders, the editor's hidden roots added.
  assert.deepEqual(request({ ...roots, view: { hide: ["/h", "/state/agents"], write: ["/w"] } }),
    { hide: [...hide, "/h"], read: [], write: ["/w"] });
  assert.deepEqual(request({ ...roots, mode: "pty", view: { read: ["/r"] } }), { hide, read: ["/r"], write: [] });
  // The gateway's hidden roots are the session's view's.
  assert.deepEqual(editorHiddenRoots(editorEnv), sessionExecutionView({ env: editorEnv, sessionId: "a" }).hide);
  assert.deepEqual(editorHiddenRoots({ VIBE64_AGENT_RUNTIME_DIR: "relative" }), []);
});

test("the gateway hands a managed host's provider the default view, with the hidden roots the editor's env names", async (t) => {
  const seen = [];
  const release = installVibe64ManagedExecutionProvider({
    async stopExecution() { throw new Error("Unexpected stop"); },
    async runCommand(request, context) {
      seen.push(request.view);
      return context.runLocal();
    }
  });
  const previous = process.env.VIBE64_AGENT_RUNTIME_DIR;
  process.env.VIBE64_AGENT_RUNTIME_DIR = "/state/agents";
  t.after(() => {
    release();
    if (previous === undefined) delete process.env.VIBE64_AGENT_RUNTIME_DIR;
    else process.env.VIBE64_AGENT_RUNTIME_DIR = previous;
  });
  const cwd = process.cwd();
  const result = await runVibe64Command({ allowedRoots: [cwd], args: ["-e", ""], command: process.execPath, cwd, runtimes: [] });
  assert.equal(result.ok, true, result.output);
  assert.deepEqual(seen, [{ hide: editorHiddenRoots(process.env), read: [], write: [cwd] }]);
  assert.ok(seen[0].hide.includes("/state/agents"));
});
