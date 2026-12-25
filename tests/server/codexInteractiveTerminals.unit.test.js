import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { closeTerminalSession, startTerminalSession } from "@local/vibe64-execution/server/terminalSessions";
import { sessionClosingMetadata } from "@local/vibe64-runtime/server/sessionLifecycle";
import { createCodexInteractiveTerminals } from "../../packages/vibe64-terminals/src/server/codexInteractiveTerminals.js";
import { codexTerminalNamespace } from "../../packages/vibe64-terminals/src/server/terminalShared.js";

// The Codex visible terminals' own refusals, and the Git actor a person's terminal input records, with the real terminal
// owner over a fake runtime: the OpenCode terminals' twin is in sessionGitCommandActor.unit.test.js.

// A managed session's source folder, as sessionSourcePath accepts it.
const SOURCE = "/work/sessions/active/session-1/source";
const USER_ACCOUNT_MODE = Object.freeze({ VIBE64_GITHUB_ACCOUNT_MODE: "user" });
const GEOFF = Object.freeze({ username: "geoff" });

function managedSession(extra = {}, source = SOURCE) {
  return {
    metadata: {
      source_remote_url: "https://github.com/example/project.git",
      source_kind: "session_clone",
      source_path: source,
      source_path_authority: "managed_session_source",
      ...extra
    },
    sessionId: "session-1",
    sessionRoot: "/state/sessions/session-1"
  };
}

/** The runtime whose one session is `session` (none: a session that is gone), writing into its metadata. */
function runtimeOf(session) {
  return {
    stateRoot: "/state",
    async getSession() { return session; },
    store: {
      async mutateSession(_sessionId, operation) { return operation(); },
      async writeMetadataValue(_sessionId, name, value) { session.metadata[name] = value; },
      async readMetadataValue(_sessionId, name) { return session.metadata[name] || ""; }
    }
  };
}

function terminalsFor({ session = managedSession(), runtimeRoot = "/state", unavailable = [], prepared = { ok: true } } = {}) {
  const runtime = runtimeOf(session);
  const terminals = createCodexInteractiveTerminals({
    env: USER_ACCOUNT_MODE,
    project: {
      currentProjectRuntimeRoot: () => runtimeRoot,
      createRuntimeWithoutSource: async () => ({ ...runtime, stateRoot: runtimeRoot })
    },
    runCommand: async () => { throw new Error("No command runs in a refused start."); },
    runtimeHost: { codexRuntimeForTerminalEnv: () => ({}) },
    sessionRuntimeHost: { createRuntimeForSession: async () => runtime, codexAppServerManagedThreadIdentity: () => ({}),
      codexAppServerRuntimeOptionsForSession: () => ({}) },
    accountPreparation: { codexToolHomeResult: async () => ({ ok: true, toolHomeSource: "" }),
      codexReconnectTerminalFailureForError: async () => null, codexAuthPreflightFailure: async () => null },
    sessionEnvironment: {},
    runOwner: { ensureThreadReady: async () => prepared },
    withThreadReadiness: async () => prepared,
    unavailableWorktree: async (_runtime, _sessionId, failure) => { unavailable.push(failure); return failure; }
  });
  return { terminals, session, unavailable };
}

async function openTerminal(t, sessionId = "session-1") {
  const namespace = codexTerminalNamespace(sessionId);
  const terminal = await startTerminalSession({ command: process.execPath, args: ["-e", "setInterval(() => {}, 1000)"], cwd: os.tmpdir(), namespace });
  t.after(() => closeTerminalSession(terminal.id, { namespace }));
  return terminal;
}

// Typed input is its person's instruction (sessionGitCommandActor.js, terminalInputGitActor): a member's `git push`
// typed into a session another person last spoke to runs as the member, never with the other person's GitHub sign-in.
test("a person's input to a Codex terminal makes them the session's Git actor, replacing one that is recorded", async (t) => {
  const terminal = await openTerminal(t);
  const fresh = terminalsFor();
  const written = await fresh.terminals.writeTerminal("session-1", terminal.id, "git push\r", { trackGitActor: true, vibe64User: GEOFF });
  assert.equal(written.id, terminal.id, "the input reaches the terminal");
  assert.equal(fresh.session.metadata.session_git_command_actor_user_key, "geoff");
  assert.equal(fresh.session.metadata.session_git_command_actor_reason, "codex-terminal-input");

  const acted = terminalsFor({ session: managedSession({ session_git_command_actor_scope: "user", session_git_command_actor_session_id: "session-1",
    session_git_command_actor_source_root: SOURCE, session_git_command_actor_user_key: "kim" }) });
  const typed = await acted.terminals.writeTerminal("session-1", terminal.id, "git push\r", { trackGitActor: true, vibe64User: GEOFF });
  assert.equal(typed.id, terminal.id, "the input reaches the terminal");
  assert.equal(acted.session.metadata.session_git_command_actor_user_key, "geoff", "the typing person replaces the latest turn's actor");
  assert.equal(acted.session.metadata.session_git_command_actor_reason, "codex-terminal-input");
});

test("input that is not tracked, or is empty, records no Git actor", async (t) => {
  const terminal = await openTerminal(t);
  for (const [data, input] of [["ls\r", { vibe64User: GEOFF }], ["", { trackGitActor: true, vibe64User: GEOFF }]]) {
    const { terminals, session } = terminalsFor();
    assert.equal((await terminals.writeTerminal("session-1", terminal.id, data, input)).id, terminal.id);
    assert.equal(session.metadata.session_git_command_actor_user_key, undefined, JSON.stringify(input));
  }
});

test("a tracked input is refused, and nothing is written, when the session is gone, has no source or no person typed it", async (t) => {
  const terminal = await openTerminal(t);
  const refusals = [
    ["the session is gone", terminalsFor({ session: null }), { vibe64User: GEOFF },
      { code: "vibe64_codex_terminal_session_missing", error: "Vibe64 session is not available for Codex terminal input.", ok: false }],
    ["the session has no source", terminalsFor({ session: { ...managedSession(), metadata: { source_remote_url: "https://github.com/example/project.git" } } }), { vibe64User: GEOFF },
      { code: "vibe64_codex_terminal_source_root_missing", ok: false,
        error: "Vibe64 Codex session source root is not available for GitHub actor tracking." }],
    ["no person typed it", terminalsFor(), {}, { code: "vibe64_session_person_required", ok: false }]
  ];
  for (const [name, { terminals, session }, input, expected] of refusals) {
    const result = await terminals.writeTerminal("session-1", terminal.id, "git push\r", { trackGitActor: true, ...input });
    assert.equal(result.ok, false, name);
    assert.equal(result.code, expected.code, name);
    if (expected.error) assert.equal(result.error, expected.error, name);
    assert.equal(result.id, undefined, `${name}: the terminal got no input`);
    assert.equal(session?.metadata?.session_git_command_actor_user_key, undefined, name);
  }
});

test("a global Codex terminal is refused without a runtime root, and when its folder does not exist", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-codex-global-terminal-"));
  t.after(() => rm(root, { force: true, recursive: true }));
  const none = await terminalsFor({ runtimeRoot: "" }).terminals.startGlobalTerminal();
  assert.deepEqual([none.ok, none.retryable, none.error], [false, false, "Global Codex runtime root is not available."]);
  const missing = path.join(root, "missing-main-repo");
  const gone = await terminalsFor({ runtimeRoot: missing }).terminals.startGlobalTerminal();
  assert.deepEqual([gone.ok, gone.retryable, gone.error], [false, false, `Main repo directory does not exist: ${missing}`]);
});

test("a Codex terminal is refused before it starts when the session has no source, or its clone is closing or gone", async (t) => {
  const noSource = terminalsFor({ session: { ...managedSession(), metadata: { source_remote_url: "https://github.com/example/project.git" } } });
  const refused = await noSource.terminals.startTerminal("session-1");
  assert.deepEqual([refused.ok, refused.retryable, refused.error], [false, false, "Vibe64 Codex execution root is not available."]);
  assert.deepEqual(noSource.unavailable, []);

  // The clone's folder exists: only its closing keeps Codex from starting.
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-codex-terminal-closing-"));
  t.after(() => rm(root, { force: true, recursive: true }));
  const existing = path.join(root, "sessions", "active", "session-1", "source");
  await mkdir(existing, { recursive: true });
  const closing = terminalsFor({ session: managedSession(sessionClosingMetadata("archiving"), existing) });
  const blocked = await closing.terminals.startTerminal("session-1");
  assert.equal(blocked.ok, false);
  assert.deepEqual(closing.unavailable.map((failure) => [failure.code, failure.error, failure.workdir]), [[
    blocked.code, "Session is archiving. Codex cannot start while the worktree is being archived.", existing
  ]]);

  const missing = terminalsFor();
  const gone = await missing.terminals.startTerminal("session-1");
  assert.equal(gone.ok, false);
  assert.deepEqual(missing.unavailable.map((failure) => [failure.error, failure.retryable]), [["This session's source folder is missing. Prepare the workspace or recover this session, then try again.", false]]);

  const notReady = terminalsFor({ prepared: { ok: false, error: "Codex is not ready." } });
  assert.deepEqual(await notReady.terminals.startTerminal("session-1"), { ok: false, error: "Codex is not ready." });
  assert.deepEqual(notReady.unavailable, []);
});
