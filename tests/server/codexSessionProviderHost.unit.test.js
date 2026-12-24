import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { sessionClosingMetadata } from "@local/vibe64-runtime/server/sessionLifecycle";
import { createCodexSessionProviderHost } from "../../packages/vibe64-terminals/src/server/codexSessionProviderHost.js";
import { codexTerminalNamespace } from "../../packages/vibe64-terminals/src/server/terminalShared.js";

// What a Codex session's provider host refuses before a thread starts, resumes or runs a tool: a closing or archived
// session, tool connections that fail their health check, a learning thread in another session's root, and a renewal
// reservation that is another one's.

/**
 * The host over a session as `session()` reads it, and the preparation `options` build: its parameters and resume.
 * `closures`: the session ids whose native conversation is closing.
 */
async function preparedHost(t, { session = async () => ({ sessionId: "session-1", status: "active", metadata: {} }),
  runtimeFields = {}, closures = [], options = {}, managedEnv = {} } = {}) {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-codex-provider-host-"));
  t.after(() => rm(root, { force: true, recursive: true }));
  const runtime = { getSessionWithoutSource: session, getSessionForRenewalWithoutSource: session, ...runtimeFields };
  const lifecycle = { resources: () => ({}), assertOpen() {}, closing: false,
    sessionClosures: new Set(closures.map((id) => codexTerminalNamespace(id))) };
  const host = createCodexSessionProviderHost({
    runtimeHost: { codexAppServerProviderKey: () => "codex-key", codexAppServerProviderKeyFields: [] },
    sessionRuntimeHost: { createRuntimeForSession: async () => runtime, createStoreForSession: async () => ({}) },
    sessionEnvironment: { codexManagedCommandEnv: async () => managedEnv, vibe64SessionContextInput: () => ({ scope: "session", conversationKind: "main",
      session: { managedGit: false, managedPreview: false, managedEnvironment: false, managedDatabaseRefresh: false } }) },
    providerConnections: {},
    env: { VIBE64_AGENT_RUNTIME_DIR: path.join(root, "agent-runtimes") },
    logger: { info() {}, warn() {}, error() {} },
    runOwner: { runtimeLifecycle: lifecycle, createObservation: () => ({}) }
  });
  const prepared = await host.codexAppServerSessionProviderContext("session-1", options).prepare("codex-key", { workdir: root });
  return { prepared, parameters: prepared.parameters };
}

const closing = { code: "vibe64_assistant_session_closing", message: "The assistant session is closing.", status: 409 };
// A tool connection whose control is named but not complete cannot answer its health check.
const UNHEALTHY_ENV = Object.freeze({ VIBE64_CODEX_GIT_COMMAND_SOCKET: "/fixture/missing.sock" });

test("a thread's environment is refused while its session closes, and a session that closed or was archived since", async (t) => {
  const closingNow = await preparedHost(t, { closures: ["session-1"] });
  await assert.rejects(closingNow.parameters.prepareThreadEnvironment({}), closing);
  await assert.rejects(closingNow.prepared.prepareResumeGuard(), closing);

  const archived = await preparedHost(t, { session: async () => ({ sessionId: "session-1", status: "archived", metadata: {} }) });
  await assert.rejects(archived.parameters.prepareThreadEnvironment(UNHEALTHY_ENV), closing);
  await assert.rejects(archived.prepared.prepareResume("thread-1", { cwd: "/fixture/source" }), closing);

  const closed = await preparedHost(t, { session: async () => ({ sessionId: "session-1", status: "active", metadata: sessionClosingMetadata("closing") }) });
  await assert.rejects(closed.parameters.prepareThreadEnvironment(UNHEALTHY_ENV), closing);
  await assert.rejects(closed.prepared.prepareResume("thread-1", { cwd: "/fixture/source" }), closing);
});

test("a thread's environment whose tool connections do not pass their health checks is refused", async (t) => {
  const unhealthy = await preparedHost(t, { managedEnv: { VIBE64_AGENT_NOTE: "managed" } });
  await assert.rejects(unhealthy.parameters.prepareThreadEnvironment(UNHEALTHY_ENV),
    { message: "The assistant's current tool connections did not pass their health checks." });
  // A healthy environment (no connection to check, or one a scoped helper supplies) is kept as it is.
  const healthy = await preparedHost(t);
  assert.deepEqual(await healthy.parameters.prepareThreadEnvironment({ PATH: "/bin" }), { PATH: "/bin" });
  const scoped = await preparedHost(t, { options: { assistantScope: { id: "helper" } } });
  assert.deepEqual(await scoped.parameters.prepareThreadEnvironment(UNHEALTHY_ENV), UNHEALTHY_ENV, "a scoped helper's environment is its host's");
});

test("a learning thread resumes only in its own native execution root", async (t) => {
  const learning = await preparedHost(t, { runtimeFields: { learningScope: { noExercise: true },
    getNativeExecutionRoot: async () => "/fixture/learning-root" } });
  await assert.rejects(learning.prepared.prepareResume("thread-1", { cwd: "/fixture/another-root" }),
    { message: "The learning thread belongs to a different native execution root." });
  const resumed = await learning.prepared.prepareResume("thread-1", { cwd: "/fixture/learning-root" });
  assert.equal(resumed.workdir, "/fixture/learning-root");
});

test("a renewal's hidden successor is private to its own reservation", async (t) => {
  const pending = { sessionId: "session-1", status: "renewal_pending", metadata: { renewal_id: "renewal-other" } };
  const other = await preparedHost(t, { session: async () => pending, options: { renewalId: "renewal-1" } });
  await assert.rejects(other.prepared.prepareResume("thread-1", { cwd: "/fixture/source" }), (error) => {
    assert.equal(error.code, "vibe64_session_renewal_private");
    assert.equal(error.messageCode, "vibe64_session_renewal_assistant_private");
    assert.equal(error.message, "The assistant belongs to a different renewal reservation.");
    return true;
  });
  const own = await preparedHost(t, { session: async () => ({ ...pending, metadata: { renewal_id: "renewal-1", source_path: "/fixture/source" } }),
    options: { renewalId: "renewal-1" } });
  assert.equal((await own.prepared.prepareResume("thread-1", { cwd: "/fixture/source" })).workdir, "/fixture/source");
});
