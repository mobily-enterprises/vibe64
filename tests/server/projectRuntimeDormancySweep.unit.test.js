import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { configureIsolatedStudioProjectContext } from "./isolatedStudioContext.js";
import { createActionCatalogue } from "@jskit-ai/kernel/server/actions";
import { createVibe64ActionPolicy } from "@local/vibe64-core/server/actionContext";
import { HELD_ANSWER_MS } from "@local/vibe64-core/server/heldWork";
import { readProjectRuntimeOpenState } from "@local/vibe64-core/server/projectRuntimeOpenState";
import { VIBE64_SERVICE_DATA_ROOT_ENV } from "@local/vibe64-core/server/studioRoots";
import { installVibe64ManagedExecutionProvider } from "../../packages/vibe64-execution/src/server/managedExecution.js";
import { Vibe64TerminalsFeature } from "../../packages/vibe64-terminals/src/server/Vibe64TerminalsFeature.js";
import { writePlanState } from "../../packages/vibe64-terminals/src/server/assistantWorkPlan.js";
import { writePassCheck } from "../../packages/vibe64-terminals/src/server/passCheckState.js";
import { createServiceProjectRuntime } from "../../packages/vibe64-terminals/src/server/serviceProjectRuntime.js";
import { Vibe64SessionRuntime } from "../../packages/vibe64-runtime/src/server/runtime.js";
import { createSessionsService } from "./vibe64SessionsTestHelpers.js";

// The server configures the Studio project context before any feature reads it.
await configureIsolatedStudioProjectContext();

// How long an open that waits for the Close would wait: the held-answer test's bound, well above HELD_ANSWER_MS.
const WAITED_MS = 6_000;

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
        promptEnvironment: {},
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

// A plan's final check (the full test suite) runs with no AI turn, and the session reads as busy while it does: idle
// cleanup leaves its project open. Once the check has ended and the plan waits for the person, the project closes as
// before.
test("idle cleanup leaves a project open while a session's plan check runs, and closes it once the plan waits for the person", async (t) => {
  const { created, outputs, session } = await startDormancyFixture(t);
  await outputs.terminals.openProjectRuntime();
  const context = { runtime: { store: created.store }, session: { sessionId: session.sessionId } };
  await writePlanState(context, { on: true, phase: "checking", at: "2026-12-08T08:10:00.000Z" });
  const later = Date.now() + 31 * 60 * 1000;
  const checking = await outputs.terminals.closeDormantProjectRuntimes({ nowMs: later });
  assert.deepEqual(checking.results.map((result) => [result.reason, result.dormant, result.skipped]),
    [["plan-check-running", false, true]]);
  await writePlanState(context, {
    on: true, phase: "checking", at: "2026-12-08T08:20:00.000Z", waiting: { kind: "check-failed", why: "the final check failed" }
  });
  const waiting = await outputs.terminals.closeDormantProjectRuntimes({ nowMs: later });
  assert.deepEqual(waiting.results.map((result) => [result.reason, result.dormant, result.ok]), [["idle-timeout", true, true]]);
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
  // The open's end, as the editor logs it: its timing line, once the work both requests share has ended.
  const openEnded = Promise.withResolvers();
  let holdClose = false;
  let holdReopen = false;
  const { outputs, published, runtimeRoot } = await startDormancyFixture(t, {
    async onCreateRuntime() {
      if (!holdClose) return;
      holdClose = false;
      entered.resolve();
      await release.promise;
    },
    async onPublish(event) {
      if (event.warn?.[0]?.event === "vibe64.project_runtime_open.timing") openEnded.resolve(event.warn[0]);
      if (holdReopen && event.realtime?.payload?.action === "runtime-opened") await repeatAnswered.promise;
    }
  });
  const openLines = (name) => published.map((entry) => entry.warn?.[0]).filter((line) => line?.event === name);
  await outputs.terminals.openProjectRuntime();
  published.length = 0;
  holdClose = true;
  holdReopen = true;
  const idle = outputs.terminals.closeDormantProjectRuntimes({ nowMs: Date.now() + 31 * 60 * 1000 });
  try {
    await entered.promise;
    // The editor's answer timer (HELD_ANSWER_MS), armed as the request arrives, expires before this one on the same
    // event loop, and the held answer follows it without a timer of its own; only an open that waits for the Close,
    // which this test holds, reaches WAITED_MS. That is far above the answer window, so a busy host's late timer does not
    // fail the test, and below the test's own 10 s.
    const timer = Promise.withResolvers();
    const timeout = setTimeout(() => timer.resolve("waited"), WAITED_MS);
    const held = await Promise.race([outputs.terminals.openProjectRuntimeForPage({ reason: "project-open" }), timer.promise])
      .finally(() => clearTimeout(timeout));
    assert.deepEqual(held, { ok: true, opening: true, waitingFor: "project-close" }, "The open waited for the Close");
    const repeat = outputs.terminals.openProjectRuntimeForPage({ reason: "project-open" });
    release.resolve();
    // The repeat joins the open the first request started, still going on after the Close: it answers held as well.
    assert.deepEqual(await repeat, { ok: true, opening: true, waitingFor: "project-close" }, "The repeat joined the held open");
    repeatAnswered.resolve();
    const timing = await openEnded.promise;
    assert.deepEqual([timing.held, timing.outcome], [true, "finished"], JSON.stringify(timing));
    // On the editor's own clock: one held answer for the work both requests share, at its answer window.
    const answers = openLines("vibe64.project_runtime_open.held");
    assert.equal(answers.length, 1, `one open, which the repeat joined: ${JSON.stringify(answers)}`);
    assert.equal(answers[0].waitingFor, "project-close");
    assert.ok(answers[0].elapsedMs >= HELD_ANSWER_MS && answers[0].elapsedMs < WAITED_MS, JSON.stringify(answers[0]));
    assert.equal(openLines("vibe64.project_runtime_open.timing").length, 1);
    assert.deepEqual(published.map((event) => event.realtime?.payload?.action).filter(Boolean), ["runtime-closed", "runtime-opened"]);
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
    ["runtime-opened"], "the read stopped nothing, so it announced no Close");
});

// G16, 7 Dec 2026: the owner's tab kept bouncing to the project list (projectClosed=shop). Every read of a project that
// idle cleanup had closed (the page's Preview status, the assistant's reads) closed it again and announced
// runtime-closed again, and each announcement sends every tab on the project to the list. A read that finds a closed
// project with nothing running announces nothing.
test("reading a closed project with nothing running announces no Close, however often it is read", async (t) => {
  const { outputs, published, session } = await startDormancyFixture(t);
  await outputs.terminals.openProjectRuntime();
  await outputs.terminals.closeDormantProjectRuntimes({ nowMs: Date.now() + 31 * 60 * 1000 });
  assert.deepEqual(published.map((event) => event.realtime?.payload?.action).filter(Boolean), ["runtime-opened", "runtime-closed"]);
  published.length = 0;
  for (let read = 0; read < 3; read += 1) await outputs.terminals.outputTargetStatus(session.sessionId);
  assert.deepEqual(published.map((event) => event.realtime?.payload?.action).filter(Boolean), []);
});

// Preview's status for a closed project said "project-runtime-marker-missing" whatever closed it, so the page could not
// tell an idle-closed project, which it reopens on return, from one its owner closed.
test("Preview's status for a closed project names why it closed", async (t) => {
  const { outputs, session } = await startDormancyFixture(t);
  const closedReasons = async () => {
    const status = await outputs.terminals.outputTargetStatus(session.sessionId);
    return [status.preview.state, status.preview.message, status.preview.reason, status.reason];
  };
  await outputs.terminals.openProjectRuntime();
  await outputs.terminals.closeDormantProjectRuntimes({ nowMs: Date.now() + 31 * 60 * 1000 });
  assert.deepEqual(await closedReasons(), ["project_closed", "Project is closed.", "idle-timeout", "idle-timeout"]);
  assert.deepEqual(await closedReasons(), ["project_closed", "Project is closed.", "idle-timeout", "idle-timeout"],
    "a later read keeps the recorded reason");
  await outputs.terminals.openProjectRuntime();
  await outputs.terminals.closeProjectRuntime({ reason: "user-close-project" });
  assert.deepEqual(await closedReasons(),
    ["project_closed", "Project is closed.", "user-close-project", "user-close-project"]);
});

// The page reopens a project closed for being idle by itself, so only idle cleanup may record that reason: a Close
// someone asks for (Project actions, the AI's close action) names its own reason, which could be "idle-timeout".
test("a Close someone asks for never records the idle reason, whatever reason it names", async (t) => {
  const { outputs, session } = await startDormancyFixture(t);
  await outputs.terminals.openProjectRuntime();
  const closed = await outputs.terminals.closeProjectRuntime({ reason: "idle-timeout" });
  assert.equal(closed.runtime.closeReason, "project-close");
  const status = await outputs.terminals.outputTargetStatus(session.sessionId);
  assert.deepEqual([status.preview.reason, status.reason], ["project-close", "project-close"]);
});

const OPENED_AT = "2026-12-01T08:00:00.000Z";
// 31 minutes after everything the project did: idle by time alone.
const IDLE_NOW_MS = Date.parse(OPENED_AT) + 31 * 60 * 1000;

// One open project read through stand-ins for its sessions and what each reads: the rule that keeps a project in use,
// without a server. `session` is the one open session's record; `goal` its goal intent, `starting` whether that goal's
// start is on its way to its AI, and `continuesAt` when a goal waiting at its usage limit continues (null: none is
// scheduled); `colleague`, `temporary`, `aiTask`, `planChecking` and `passChecking` whether a Colleague turn, a
// temporary chat, an AI task, a plan's final check or a pass's is at work.
async function keepAwakeFixture(t, {
  session = {}, goal = null, starting = false, continuesAt = null, colleague = false, temporary = false, aiTask = false,
  planChecking = false, passChecking = false
} = {}) {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-keep-awake-"));
  t.after(() => rm(root, { force: true, recursive: true }));
  const sessionId = "2026-12-01_08-00-00";
  const store = {
    paths: (id) => ({ sessionRoot: path.join(root, id), conversationsRoot: path.join(root, id, "conversations") }),
    async listSessionConversations() { return aiTask ? [{ task: { active: true } }] : []; }
  };
  if (planChecking) await writePlanState({ runtime: { store }, session: { sessionId } }, { on: true, phase: "checking", at: OPENED_AT });
  // A pass's final check runs with no AI turn too (26 Dec 2026: a pass's check sat Checking past a restart).
  if (passChecking) {
    await writePassCheck({ runtime: { store }, session: { sessionId } }, { on: true, phase: "checking", passRun: { pass: "quality" }, at: OPENED_AT });
  }
  const context = { projectContextRoot: path.join(root, "project"), projectRuntimeRoot: path.join(root, "runtime"), projectSlug: "inspector" };
  return createServiceProjectRuntime({
    sessionAccess: {
      projectRuntimeContext: () => context,
      async currentProjectRuntimeOpenState() { return { context, runtime: { open: true, openedAt: OPENED_AT, updatedAt: OPENED_AT } }; },
      async listOpenProjectRuntimeSessions() { return [{ sessionId, updatedAt: OPENED_AT, ...session }]; }
    },
    goals: { readGoalIntent: () => goal, goalStarting: () => starting, goalContinuesAt: () => continuesAt },
    colleagueTurnRunning: async () => colleague,
    sessionAgent: { async hasActiveTemporaryConversation() { return { active: temporary }; } },
    project: {
      async createRuntimeWithoutSource() { return { store }; },
      async listProjects() { return { ok: true, projects: [{ slug: "inspector", runtime: { open: true } }] }; },
      async listPracticeProjectSlugs() { return []; },
      runInProjectContext: (_slug, operation) => operation()
    }
  });
}

const keptBy = async (projectRuntime, nowMs = IDLE_NOW_MS) => {
  const read = await projectRuntime.projectRuntimeKeepAwakeAll({ nowMs });
  const closing = await projectRuntime.closeDormantProjectRuntimes({ nowMs });
  return {
    read: read.projects.map((project) => [project.projectSlug, project.reasons, project.wakeAt]),
    close: closing.results.map((result) => [result.reason, result.dormant, result.skipped])
  };
};

// The idle close and a host's read of whether the workspace is in use share one rule: each thing that keeps a project
// in use keeps it open, and the read names it. A running Colleague turn is no AI turn of a session, so it is its own
// reason (before 21 Dec 2026 idle cleanup closed a project under one).
test("each thing that keeps a project in use keeps it open, and the read names it", async (t) => {
  const run = { active: true, updatedAt: OPENED_AT };
  for (const [reason, options, closeReason, nowMs] of [
    ["goal", { goal: { version: 1, active: true, id: "goal-1" }, starting: true }, "active-goal-intent"],
    ["pin", { session: { pinnedSessionId: "2026-12-01_08-00-00" } }, "pinned-session"],
    ["agent-run", { session: { agentRuns: [run] } }, "active-agent-run"],
    ["recent-activity", {}, "not-dormant", Date.parse(OPENED_AT) + 60 * 1000],
    ["colleague", { colleague: true }, "colleague-turn-running"],
    ["temporary-chat", { temporary: true }, "active-temporary-conversation"],
    ["ai-task", { aiTask: true }, "active-temporary-conversation"],
    ["plan-check", { planChecking: true }, "plan-check-running"],
    ["plan-check", { passChecking: true }, "plan-check-running"]
  ]) {
    assert.deepEqual(await keptBy(await keepAwakeFixture(t, options), nowMs), {
      read: [["inspector", [reason], null]],
      close: [[closeReason, false, true]]
    }, reason);
  }
});

// A pin keeps its project open, but what runs under it is still read: a host that lets its machine sleep under a pin
// must still see the AI task at work there.
test("the read names what runs under a pinned session, and the idle close still names the pin", async (t) => {
  const pinned = { pinnedSessionId: "2026-12-01_08-00-00" };
  for (const [reason, options] of [["ai-task", { aiTask: true }], ["temporary-chat", { temporary: true }], ["plan-check", { planChecking: true }]]) {
    assert.deepEqual(await keptBy(await keepAwakeFixture(t, { session: pinned, ...options })), {
      read: [["inspector", ["pin", reason], null]],
      close: [["pinned-session", false, true]]
    }, reason);
  }
});

// A goal waiting at its AI account's usage limit continues by itself at the reset: the read names when, as no reason
// of use, and the idle close still keeps its project open, as it keeps any active goal.
test("a goal waiting at its usage limit gives when it continues and still keeps its project open", async (t) => {
  const continuesAt = IDLE_NOW_MS + 2 * 60 * 60 * 1000;
  const projectRuntime = await keepAwakeFixture(t, { goal: { version: 1, active: true, id: "goal-1" }, continuesAt });
  assert.deepEqual(await keptBy(projectRuntime), {
    read: [["inspector", [], new Date(continuesAt).toISOString()]],
    close: [["active-goal-intent", false, true]]
  });
  const [read] = (await projectRuntime.projectRuntimeKeepAwakeAll({ nowMs: IDLE_NOW_MS })).projects;
  assert.deepEqual([read.activeGoalIntent, read.lastActivityAt], [true, OPENED_AT]);
});

// Only a running goal keeps the workspace in use. One that waits for the person (blocked, out of credit, at its budget,
// or past its retries at the usage limit) has no start on its way and no continuation scheduled: the read names no
// reason and no wake time, and the idle close still keeps its project open, as it keeps any active goal (before 21 Dec
// 2026 the read named it "goal", so a host never let its machine sleep under it).
test("a goal waiting for the person names no reason and no wake time, and still keeps its project open", async (t) => {
  const projectRuntime = await keepAwakeFixture(t, { goal: { version: 1, active: true, id: "goal-1" } });
  assert.deepEqual(await keptBy(projectRuntime), {
    read: [["inspector", [], null]],
    close: [["active-goal-intent", false, true]]
  });
});

// The read of a project nothing keeps in use names nothing, and when it was last used.
test("the read of an idle project names no reason and its last activity", async (t) => {
  const { projects } = await (await keepAwakeFixture(t)).projectRuntimeKeepAwakeAll({ nowMs: IDLE_NOW_MS });
  assert.deepEqual(projects.map((project) => [project.projectSlug, project.reasons, project.lastActivityAt, project.wakeAt]),
    [["inspector", [], OPENED_AT, null]]);
});

// Colleague tells the terminals service whether one of its turns runs for a project; with the real service, idle cleanup
// keeps that project open, and closes it once no turn runs.
test("idle cleanup keeps a project open while Colleague says a turn runs for it", async (t) => {
  const { outputs } = await startDormancyFixture(t);
  await outputs.terminals.openProjectRuntime();
  let running = true;
  outputs.terminals.setColleagueTurnRunning(async () => running);
  const later = Date.now() + 31 * 60 * 1000;
  const working = await outputs.terminals.closeDormantProjectRuntimes({ nowMs: later });
  assert.deepEqual(working.results.map((result) => [result.reason, result.dormant]), [["colleague-turn-running", false]]);
  assert.deepEqual((await outputs.terminals.projectRuntimeKeepAwakeAll({ nowMs: later })).projects.map((project) => project.reasons),
    [["colleague"]]);
  running = false;
  const idle = await outputs.terminals.closeDormantProjectRuntimes({ nowMs: later });
  assert.deepEqual(idle.results.map((result) => [result.reason, result.dormant, result.ok]), [["idle-timeout", true, true]]);
});
