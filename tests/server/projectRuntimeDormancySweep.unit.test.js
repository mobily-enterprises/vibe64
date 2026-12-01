import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createActionCatalogue } from "@jskit-ai/kernel/server/actions";
import { createVibe64ActionPolicy } from "@local/vibe64-core/server/actionContext";
import { readProjectRuntimeOpenState } from "@local/vibe64-core/server/projectRuntimeOpenState";
import { VIBE64_SERVICE_DATA_ROOT_ENV } from "@local/vibe64-core/server/studioRoots";
import { installVibe64ManagedExecutionProvider } from "../../packages/vibe64-execution/src/server/managedExecution.js";
import { Vibe64TerminalsFeature } from "../../packages/vibe64-terminals/src/server/Vibe64TerminalsFeature.js";
import { Vibe64SessionRuntime } from "../../packages/vibe64-runtime/src/server/runtime.js";
import process from "node:process";
import { configureStudioProjectContext } from "@local/vibe64-core/server/studioProjectContext";
import { createSessionsService } from "./vibe64SessionsTestHelpers.js";

// The server configures the Studio project context before any feature reads it.
configureStudioProjectContext({ env: process.env });

const claudeSelection = JSON.stringify({ engineId: "claude", agentId: "claude", modelId: "sonnet", modelProviderId: "anthropic",
  variantId: "high", catalogRevision: `sha256:${"a".repeat(64)}` });

// One open-able project with one active session, its terminals feature
// started; onCreateRuntime runs on every project runtime lookup, and onPublish
// on each event the feature publishes and each warning it logs ({ warn }),
// which the event's publication awaits. Cleanup runs in reverse, so the
// feature shuts down before its files are removed.
async function startDormancyFixture(t, { onCreateRuntime = () => {}, onPublish = () => {} } = {}) {
  const cleanups = [];
  t.after(async () => {
    for (const cleanup of cleanups.reverse()) await cleanup();
  });
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-dormancy-exp-"));
  cleanups.push(() => rm(root, { force: true, recursive: true }));
  const runtimeRoot = path.join(root, "runtime"), targetRoot = path.join(root, "project");
  await mkdir(targetRoot, { recursive: true });
  const commands = [];
  cleanups.push(installVibe64ManagedExecutionProvider({
    async stopExecution() { return { ok: true }; },
    async runCommand(request) {
      commands.push({ label: request.execution?.label || "", command: request.command, args: request.args });
      return { ok: false, code: "test_no_commands", error: "no commands in this experiment" };
    }
  }));
  let runtime = null;
  const project = {
    createSessionStore() { return {}; },
    async createRuntime() {
      await onCreateRuntime();
      runtime ||= new Vibe64SessionRuntime({
        projectContextRoot: targetRoot,
        projectRuntimeRoot: runtimeRoot,
        promptEnvironment: process.env,
        inspectSourceByDefault: false
      });
      return runtime;
    },
    createRuntimeWithoutSource(options) { return this.createRuntime(options); },
    currentProjectRuntimeRoot() { return runtimeRoot; }, currentTargetRoot() { return targetRoot; },
    async listPracticeProjectSlugs() { return []; },
    async listProjects() { return { ok: true, projects: [{ slug: "inspector", runtime: { open: true } }] }; },
    async readCurrentProject() { return { slug: "inspector" }; },
    async readEnv() { return { env: { records: [] }, ok: true }; },
    runInProjectContext(_slug, operation) { return operation(); },
    async saveEnvUserValues() { return { ok: true }; }
  };
  const created = await project.createRuntime();
  const session = await created.store.createSession({ sessionId: "2026-10-24_02-33-27", runtimeKind: "genesis",
    metadata: { assistant_selection: claudeSelection } });
  const sourcePath = path.join(root, "session-sources", "sessions", "active", session.sessionId, "source");
  await mkdir(sourcePath, { recursive: true });
  await created.store.writeMetadataValue(session.sessionId, "source_path", sourcePath);
  await created.store.writeMetadataValue(session.sessionId, "source_path_authority", "managed_session_source");
  await created.store.writeMetadataValue(session.sessionId, "source_kind", "session_clone");
  await created.store.writeStatus(session.sessionId, "active");
  const published = [];
  const feature = Vibe64TerminalsFeature;
  const dependencies = {
    actionCatalogue: createActionCatalogue({ policy: createVibe64ActionPolicy({ localhostCheckBypassed: false }) }), env: { [VIBE64_SERVICE_DATA_ROOT_ENV]: path.join(root, "services") },
    events: { async publish(event) { published.push(event); await onPublish(event); return event; } },
    fastify: { addHook() {}, get() {} }, http: { router: { register() {} } },
    logger: { error() {}, info() {}, warn(...args) { published.push({ warn: args }); onPublish({ warn: args }); } },
    project, uploads: { readSingleMultipartFile() {} }
  };
  const outputs = await feature.setup(dependencies, { profile: "test" });
  cleanups.push(() => feature.shutdown(dependencies, { outputs, profile: "test" }));
  return { commands, created, outputs, published, runtimeRoot, session };
}

// The 5-minute dormancy sweep lists each open project's sessions to decide
// whether its runtime is idle. That listing reads session records only, with no
// repository check or work inspection for a session nobody views, and closing
// an idle runtime runs no Git work.
test("the dormancy sweep reads session records only and closes an idle runtime without repository work", async (t) => {
  const { commands, created, outputs, published, session } = await startDormancyFixture(t);
  await outputs.terminals.openProjectRuntime();
  assert.deepEqual((await created.listSessions({ statusGroup: "open" })).map((listed) => [listed.sessionId, listed.sourceReady]),
    [[session.sessionId, true]], "the sweep sees a session with source, as a real workspace does");
  published.length = 0;
  const fresh = await outputs.terminals.closeDormantProjectRuntimes({});
  assert.deepEqual(fresh.results.map((result) => [result.reason, result.dormant]), [["not-dormant", false]]);
  assert.deepEqual(commands, [], "a sweep of an active runtime runs nothing");
  assert.deepEqual(published, []);
  const idle = await outputs.terminals.closeDormantProjectRuntimes({ nowMs: Date.now() + 31 * 60 * 1000 });
  assert.deepEqual(idle.results.map((result) => [result.reason, result.dormant, result.ok]), [["idle-timeout", true, true]]);
  assert.deepEqual(commands, [], "closing an idle runtime checks and inspects nothing");
  assert.deepEqual(published.map((event) => event.realtime?.payload?.action), ["runtime-closed"]);
});

// 2026-11-05: idle cleanup closed a project while its owner was typing a
// message, because typing was not recorded as activity.
test("typing keeps a project open and idle cleanup closes it once typing stops", async (t) => {
  const { outputs, runtimeRoot } = await startDormancyFixture(t);
  await outputs.terminals.openProjectRuntime();
  // The clock moves on instead of the test waiting: the person types 1.2 s after the open.
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  t.mock.timers.tick(1200);
  const noted = await outputs.terminals.noteProjectRuntimeActivity();
  assert.equal(noted.runtime.open, true);
  const typing = await outputs.terminals.closeDormantProjectRuntimes({ idleAfterMs: 1000 });
  assert.deepEqual(typing.results.map((result) => [result.reason, result.dormant]), [["not-dormant", false]],
    "the open was 1.2 s ago but the typing just now");
  // The Close runs on the real clock; the typing is 1.1 s old by its own time.
  t.mock.timers.reset();
  const idle = await outputs.terminals.closeDormantProjectRuntimes({ idleAfterMs: 1000,
    nowMs: Date.parse(noted.runtime.updatedAt) + 1100 });
  assert.deepEqual(idle.results.map((result) => [result.reason, result.dormant, result.ok]), [["idle-timeout", true, true]]);
  const afterClose = await outputs.terminals.noteProjectRuntimeActivity();
  assert.equal(afterClose.runtime.open, false, "typing never reopens a closed project");
  assert.equal((await readProjectRuntimeOpenState({ projectRuntimeRoot: runtimeRoot })).open, false);
});

// An open used to be refused while idle cleanup was closing the project, or
// to land in the middle of the Close and be undone by it.
test("opening a project during idle cleanup waits for its Close and opens the project again", async (t) => {
  let openDuringClose = null;
  let pendingOpen = null;
  const fixture = await startDormancyFixture(t, {
    onCreateRuntime() {
      if (!openDuringClose) return;
      pendingOpen = openDuringClose();
      openDuringClose = null;
    }
  });
  const { outputs, published, runtimeRoot } = fixture;
  await outputs.terminals.openProjectRuntime();
  published.length = 0;
  openDuringClose = () => outputs.terminals.openProjectRuntime({ reason: "project-open" });
  const idle = await outputs.terminals.closeDormantProjectRuntimes({ nowMs: Date.now() + 31 * 60 * 1000 });
  assert.ok(pendingOpen, "the open was requested while idle cleanup ran");
  assert.deepEqual(idle.results.map((result) => [result.reason, result.dormant, result.ok]), [["idle-timeout", true, true]]);
  const reopened = await pendingOpen;
  assert.equal(reopened.ok, true);
  assert.equal(reopened.runtime.open, true);
  assert.equal((await readProjectRuntimeOpenState({ projectRuntimeRoot: runtimeRoot })).open, true);
  assert.deepEqual(published.map((event) => event.realtime?.payload?.action).filter(Boolean),
    ["runtime-closed", "runtime-opened"]);
});

// A page's open that arrives during idle cleanup waits for its Close (every
// session's processes stopping), which can outlast the hosted edge's minute.
test("a page's open during idle cleanup answers within two seconds while it waits for the Close, and its repeat joins it", async (t) => {
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  // A busy host, as a whole run's other files make it: the reopen after the Close outlasts the repeat's answer window
  // (HELD_ANSWER_MS). Its publication of the reopened runtime waits until the repeat has answered.
  const repeatAnswered = Promise.withResolvers();
  let holdClose = false;
  let holdReopen = false;
  const { outputs, runtimeRoot } = await startDormancyFixture(t, {
    async onCreateRuntime() {
      if (!holdClose) return;
      holdClose = false;
      entered.resolve();
      await release.promise;
    },
    async onPublish(event) {
      if (holdReopen && event.realtime?.payload?.action === "runtime-opened") await repeatAnswered.promise;
    }
  });
  await outputs.terminals.openProjectRuntime();
  holdClose = true;
  holdReopen = true;
  const idle = outputs.terminals.closeDormantProjectRuntimes({ nowMs: Date.now() + 31 * 60 * 1000 });
  try {
    await entered.promise;
    const timer = Promise.withResolvers();
    const timeout = setTimeout(() => timer.resolve("waited"), 2_900);
    const held = await Promise.race([outputs.terminals.openProjectRuntimeForPage({ reason: "project-open" }), timer.promise])
      .finally(() => clearTimeout(timeout));
    assert.deepEqual(held, { ok: true, opening: true, waitingFor: "project-close" }, "The open waited for the Close");
    const repeat = outputs.terminals.openProjectRuntimeForPage({ reason: "project-open" });
    release.resolve();
    const reopened = await repeat;
    repeatAnswered.resolve();
    assert.equal(reopened.ok, true);
    assert.equal(reopened.runtime.open, true);
    assert.deepEqual((await idle).results.map((result) => [result.reason, result.dormant, result.ok]), [["idle-timeout", true, true]]);
    assert.equal((await readProjectRuntimeOpenState({ projectRuntimeRoot: runtimeRoot })).open, true);
  } finally {
    release.resolve();
    repeatAnswered.resolve();
    await idle.catch(() => null);
  }
});

// 2026-11-05: a Main message sent as idle cleanup closed its project never
// reached the assistant, and the person saw no error.
test("a chat message sent during idle cleanup waits for its Close, opens the project again and reaches the assistant", async (t) => {
  let sendDuringClose = null;
  let pendingSend = null;
  const fixture = await startDormancyFixture(t, {
    onCreateRuntime() {
      if (!sendDuringClose) return;
      pendingSend = sendDuringClose();
      sendDuringClose = null;
    }
  });
  const { created, outputs, published, runtimeRoot, session } = fixture;
  const actions = () => published.map((event) => event.realtime?.payload?.action).filter(Boolean);
  const delivered = [];
  const sessions = createSessionsService({
    project: { async createRuntimeWithoutSource() { return created; } },
    terminals: {
      openProjectRuntime: (input) => outputs.terminals.openProjectRuntime(input),
      async sendAgentMessage(sessionId, message) {
        const { open } = await readProjectRuntimeOpenState({ projectRuntimeRoot: runtimeRoot });
        delivered.push({ sessionId, message: message.message, open, published: actions() });
        return { delivered: true, ok: true };
      }
    }
  });
  await outputs.terminals.openProjectRuntime();
  published.length = 0;
  sendDuringClose = () => sessions.sendAgentMessage(session.sessionId, { message: "Make the header blue", messageId: "message:idle" });
  const idle = await outputs.terminals.closeDormantProjectRuntimes({ nowMs: Date.now() + 31 * 60 * 1000 });
  assert.ok(pendingSend, "the message was sent while idle cleanup ran");
  assert.deepEqual(idle.results.map((result) => [result.reason, result.dormant, result.ok]), [["idle-timeout", true, true]]);
  const sent = await pendingSend;
  assert.equal(sent.ok, true);
  assert.equal(sent.messageId, "message:idle");
  assert.deepEqual(delivered, [{ sessionId: session.sessionId, message: "Make the header blue", open: true,
    published: ["runtime-closed", "runtime-opened"] }], "the message reaches the assistant after the Close, in the reopened project");
  assert.equal((await readProjectRuntimeOpenState({ projectRuntimeRoot: runtimeRoot })).open, true);
});

// A read of a closed project (the page's Preview status) closed what it found
// outside the open queue, so an open landing during that Close was refused or
// undone by it.
test("opening a project while a read of the closed project closes it waits for that Close", async (t) => {
  let openDuringClose = null;
  let pendingOpen = null;
  const fixture = await startDormancyFixture(t, {
    onCreateRuntime() {
      if (!openDuringClose) return;
      pendingOpen = openDuringClose();
      openDuringClose = null;
    }
  });
  const { outputs, published, runtimeRoot, session } = fixture;
  await outputs.terminals.openProjectRuntime();
  await outputs.terminals.closeDormantProjectRuntimes({ nowMs: Date.now() + 31 * 60 * 1000 });
  published.length = 0;
  openDuringClose = () => outputs.terminals.openProjectRuntime({ reason: "chat-message" });
  await outputs.terminals.outputTargetStatus(session.sessionId);
  assert.ok(pendingOpen, "the open was requested while the read closed the project");
  const reopened = await pendingOpen;
  assert.equal(reopened.ok, true);
  assert.equal(reopened.runtime.open, true);
  assert.equal((await readProjectRuntimeOpenState({ projectRuntimeRoot: runtimeRoot })).open, true);
  assert.deepEqual(published.map((event) => event.realtime?.payload?.action).filter(Boolean),
    ["runtime-closed", "runtime-opened"]);
});
