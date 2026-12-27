import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { __testables, readWorkPlan, readWorkPlanPage, planProgressUpgradeChanges } from "../../packages/vibe64-terminals/src/server/assistantWorkPlan.js";
import { validateConversationOutputSchema } from "@jskit-ai/assistant-core/server/conversation";
import { createAssistantRouting } from "../../packages/vibe64-terminals/src/server/assistantRouting.js";
import { createWritesWhileAssistantWorks } from "../../packages/vibe64-terminals/src/server/writesWhileAssistantWorks.js";
import { createAssistantRoutingStore } from "@local/vibe64-core/server/assistantRoutingStore";
import { createSessionAgentManager } from "../../packages/vibe64-terminals/src/server/agent/sessionAgentManager.js";
import { VIBE64_AGENT_HELPER_WORKLOAD_LIMITS, defineVibe64AgentExecutionProfileRequest } from "@local/vibe64-runtime/shared";
import { recommendedRoutingAssignments } from "@local/vibe64-runtime/shared/assistantRoutingAssignments";
import { sessionAgentManagerDefaults } from "./sessionAgentManagerDefaults.js";
import { silentLogger } from "@jskit-ai/kernel/server/runtime/logger";
import { flushSessionTimeline } from "@local/vibe64-core/server/sessionTimeline";
import { ASSISTANT_FINISHING_DEFAULTS } from "@local/vibe64-runtime/shared/assistantFinishing";
import { GENESIS_MASTER_PASS, GENESIS_PASSES } from "./genesisPasses.js";
import { createFakeGenesisPassRun } from "../server/fakeGenesisPassRun.js";
import { createAgentSessionCommandService } from "../../packages/vibe64-terminals/src/server/agentSessionCommand.js";
import { timelineTrigger } from "../../packages/vibe64-terminals/src/server/sessionTurnTimeline.js";

const { workPlanPath } = __testables;
const run = promisify(execFile);

async function publishPlanFixture(context, text) {
  const root = path.dirname(workPlanPath(context));
  for (const { name, text: contents } of planProgressUpgradeChanges([{ name: "current.md", text }])) {
    const filename = path.join(root, name);
    if (contents === null) await rm(filename, { force: true });
    else {
      await mkdir(path.dirname(filename), { recursive: true, mode: 0o700 });
      await writeFile(filename, contents, { mode: 0o600 });
    }
  }
}

function planDocument(status = "active") {
  return `# Required-field validation
Status: ${status}

` + [
    ["Outcome and scope", "Validate the required name in the existing form only."],
    ["Findings", "The agreed required-field rule is missing from src/form.js and tests/form.test.js."],
    ["Proposed changes", "Reject a blank name before submitting; keep other validation unchanged."],
    ["Decisions", "Use the existing form error presentation; no unresolved decisions."],
    ["Implementation steps", "1. Add the name check. 2. Add empty and populated form cases."],
    ["Verification", "Run the form tests and verify submission is prevented only for empty names."],
    ["Progress and blockers", "Implementation has not started."]
  ].map(([heading, body]) => `## ${heading}
${body}
`).join("\n") + "\n## Checklist\n- [x] Required-name validation\n";
}

// A managed session source, as Vibe64 clones one: a Git repository at
// sessions/active/<id>/source with one commit, the canonical history the
// session last saw. Returns its metadata and a way to commit work in it.
async function managedSource(root, sessionId) {
  const source = path.join(root, "sessions", "active", sessionId, "source");
  await mkdir(source, { recursive: true });
  const git = async (...args) => (await run("git", args, { cwd: source })).stdout.trim();
  await git("init", "--quiet", "--initial-branch=main");
  await git("config", "user.name", "Vibe64 Test");
  await git("config", "user.email", "vibe64@example.test");
  await writeFile(path.join(source, "form.js"), "export const form = {};\n");
  await git("add", "-A");
  await git("commit", "--quiet", "-m", "The canonical history");
  const canonical = await git("rev-parse", "HEAD");
  let changes = 0;
  return {
    source,
    canonical,
    metadata: { source_path: source, source_path_authority: "managed_session_source", source_kind: "session_clone", canonical_commit: canonical },
    // One commit of the session's own work; returns its id.
    async commit(message = "") {
      changes += 1;
      await writeFile(path.join(source, "form.js"), `export const form = { change: ${changes} };\n`);
      await git("commit", "--quiet", "-am", message || `Change ${changes}`);
      return git("rev-parse", "HEAD");
    },
    head: () => git("rev-parse", "HEAD")
  };
}

// A host's check runner whose runs all pass.
const PASSING_CHECK_RUNNER = Object.freeze({
  runWhole: async () => ({ command: "npm run verify", counts: { passed: 1, failed: 0 }, exit: 0, runId: "whole-run" }),
  runNamedFiles: async ({ runArgv }) => ({ command: runArgv.join(" "), counts: { passed: 1, failed: 0 }, exit: 0, runId: "named-run" })
});

async function fixture(t, preferences = { mode: "auto" }, {
  resolveAssistantUser = sessionAgentManagerDefaults.resolveAssistantUser,
  beforeExclusive,
  readyPlan = true,
  onPlanCompleted,
  source: withSource = false,
  // Another session source's metadata (one the real Save saves, say) in place of the fixture's own repository.
  sourceMetadata,
  // The Saves and Updates that run while the AI works: the real service's registry, when a test runs the real Save.
  writes = createWritesWhileAssistantWorks(),
  // false: a temporary chat, where Auto and plans are unavailable
  allowAuto = true,
  // The editor process's run (turnInterruptions.js); none by default, as routing has none without a system root.
  serverRun,
  // What a turn ran in the shell (wholeSuiteRuns.js): none by default.
  turnShellRuns,
  // The host's check runner (planItemChecks.js): by default one whose whole Verification passes, so a plan its Review
  // and Deslop completed is done; null for a host with none.
  checkRunner = PASSING_CHECK_RUNNER,
  // The note to the session a queued plan came from (projectPlanQueue.js's noteQueuedPlanToSender): none by default.
  noteQueuedPlanSender,
  // Genesis's pass runs (genesisPassRun.js's adapter): a stand-in (fakeGenesisPassRun.js) knowing Genesis's pass titles
  // and Master pass order, unless a test gives its own; null for a routing with none.
  passRun = createFakeGenesisPassRun({ titles: Object.fromEntries(GENESIS_PASSES.map(({ id, title }) => [id, title])),
    masterOrder: GENESIS_MASTER_PASS.passes }),
  // The session's pass-run pages after a pass run's step (passRunPage.js's passPlanChanged): none by default.
  passRunChanged,
  // How long a pass's stale final check waits for a quiet tree (passCheckWake.js): routing's own unless a test gives its own.
  passStaleTiming,
  // The host's timer for a usage limit's reset (serviceTurnLimitResume.js) and the clock it is read against: none and the
  // real one unless a test gives its own.
  limitResume,
  now
} = {}) {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-routing-lifecycle-"));
  // A routed delivery that fails or is refused records a line on the session's timeline, which appends it inside this
  // folder after the test's work has ended (sessionTimeline.js). Every line is written before the folder goes: a late
  // append would make the timeline's folder again while rm empties it, and rm would fail (ENOTEMPTY).
  t.after(async () => {
    await flushSessionTimeline();
    await rm(root, { force: true, recursive: true });
  });
  const catalog = { engineId: "codex", revision: `sha256:${"a".repeat(64)}`, transportId: "codex_app_server", label: "Codex",
    defaults: { agentId: "codex", modelProviderId: "openai", modelId: "gpt-6-astra", variantId: "high" },
    agents: [{ id: "codex", mode: "primary" }], modelProviders: [
      { id: "openai", label: "Codex (OpenAI)", connected: true, models: ["gpt-6-astra", "gpt-6-sol", "gpt-6-luna"].map((id) => ({
        id, label: id, status: "available", variants: [{ id: "low" }, { id: "high" }]
      })) }, { id: "deepseek", label: "DeepSeek", connected: true, models: [{ id: "deepseek-flash", label: "DeepSeek Flash",
        status: "available", variants: [{ id: "low" }, { id: "high" }] }] }
    ] };
  const assignments = recommendedRoutingAssignments({ catalogs: [catalog] });
  // Preserve the original explicit lifecycle routes independently of recommendation policy.
  assignments.junior = { ...assignments.junior, modelProviderId: "deepseek", modelId: "deepseek-flash", selectionSource: "explicit" };
  assignments.quickHelper = { ...assignments.junior, variantId: "low" };
  // Keep a distinct, explicit classifier so lifecycle checks do not depend on recommendation rankings.
  assignments.router = { ...assignments.router, modelProviderId: "openai", modelId: "gpt-6-luna", selectionSource: "explicit" };
  const configuration = createAssistantRoutingStore({ systemRoot: root });
  await configuration.write({ owner: assignments, nonOwner: {} }, 0);
  const sourceRepository = withSource ? await managedSource(root, "session-1") : null;
  const metadata = { assistant_selection: JSON.stringify(assignments.senior), ...sourceRepository?.metadata, ...sourceMetadata,
    // A saved chat mode carries its save choice; unless a test says otherwise, a new chat's default.
    ...(preferences ? { assistant_routing: JSON.stringify({ ...ASSISTANT_FINISHING_DEFAULTS, ...preferences }) } : {}) };
  const receipts = new Map();
  const notices = new Map();
  // The session's temporary chats and AI tasks, as its store lists them: none unless a test adds one.
  const conversations = [];
  const session = { sessionId: "session-1", metadata };
  const store = {
    mutateSession: async (_id, operation) => operation(),
    paths: () => ({ sessionRoot: path.join(root, "sessions", session.sessionId), conversationsRoot: path.join(root, "sessions", session.sessionId, "conversations") }),
    readMetadataValue: async (_id, name) => metadata[name],
    writeMetadataValue: async (_id, name, value) => { metadata[name] = value; },
    readSession: async () => ({ sessionId: session.sessionId, metadata }),
    listSessionConversations: async () => conversations,
    conversationMessageIdExists: async (_id, messageId) => receipts.has(messageId),
    readConversationTail: async () => [{ user: { text: "Please propose validation." },
      messages: [{ role: "assistant", text: "Add the agreed required-field rule." }, { role: "thinking", text: "PRIVATE THOUGHT" }] }],
    writeConversationUserMessage: async (_id, value) => { receipts.set(value.messageId, value); },
    writeConversationSystemMessage: async (_id, value) => {
      if (notices.has(value.messageId)) return null;
      const turn = { turnId: value.messageId, system: { role: "system", ...value } };
      notices.set(value.messageId, turn);
      return turn;
    }
  };
  const context = { runtime: { store, stateRoot: root }, session, vibe64User: { role: "owner", username: "owner" } };
  if (readyPlan) {
    await mkdir(path.dirname(workPlanPath(context)), { recursive: true });
    await publishPlanFixture(context, planDocument());
  }
  const sends = [];
  const events = [];
  let helperCalls = 0;
  let cleanupCalls = 0;
  const router = {
    respond: async () => ({ ok: true, text: '{"mode":"junior"}' }),
    classifyInputs: []
  };
  const agent = {
    listCapabilities: async () => ({ engines: [catalog] }),
    requireAssistantAccessForSelection: async () => {},
    sessionState: async () => ({ turn: { active: false } }),
    // The running turn's background items (backgroundItems.js) and each stop asked of one, for the tests that give some.
    backgroundItems: [],
    stoppedBackgroundItems: [],
    stopBackgroundTask: async (_sessionId, input) => { agent.stoppedBackgroundItems.push(input.itemId); return { ok: true, stopped: true }; },
    readGoal: async () => ({ goal: null }),
    resolveEphemeralExecutionProfile: async (_scope, input, options) => ({ model: options.assistantSelection.modelId,
      ...defineVibe64AgentExecutionProfileRequest(input), providerId: options.assistantSelection.engineId,
      revision: "test", thinking: "low", limits: VIBE64_AGENT_HELPER_WORKLOAD_LIMITS.request_routing,
      policy: { environmentAccess: false, networkAccess: false, repositoryWrite: false, tools: "none" },
      request: { allowProviderModelFallback: false, reasoning: true, summary: false } }),
    createEphemeralConversation: async () => ({ ok: true, conversationId: "helper-1" }),
    startEphemeralConversationTurn: async (scope, input, options) => {
      validateConversationOutputSchema(input.outputSchema, input.executionProfile.limits);
      helperCalls++;
      assert.equal(input.outputSchema.properties.decision, undefined, "Router only classifies a new request");
      router.classifyInputs.push(input);
      assert.match(input.message, /agreed required-field/);
      assert.doesNotMatch(input.message, /PRIVATE THOUGHT/);
      assert.notEqual(scope.id, session.sessionId);
      assert.equal(options.session, undefined);
      assert.equal(options.runtime, undefined);
      assert.equal(JSON.parse(metadata.assistant_routing_request).helper.conversationId, "helper-1",
        "capture the native helper before submitting any inference");
      return { ok: true, runId: "helper-turn-1" };
    },
    waitForEphemeralConversationTurn: (...args) => router.respond(...args),
    deleteEphemeralConversation: async () => { cleanupCalls++; return { ok: true }; },
    stopEphemeralConversation: async () => ({ ok: true }),
    inspectMessageAdmission: async () => ({ admission: "unknown" })
  };
  const catalogs = [catalog];
  const connections = new Map();
  const manager = createSessionAgentManager({
    ...sessionAgentManagerDefaults,
    resolveAssistantUser,
    providers: ["codex", "opencode", "claude"].map((id) => ({ id, transportId: id === "codex" ? "codex_app_server" : id === "claude" ? "claude_stream_json" : "opencode_server",
      capabilities: async () => catalogs.find((row) => row.engineId === id) })),
    readRoutingConfiguration: () => configuration.read(),
    readAssistantAccess: async ({ engineId, modelProviderId }) => ({ available: true,
      ownerOnly: modelProviderId === "openai", connectionIdentity: `${engineId}:${modelProviderId}:1`,
      ...connections.get(`${engineId}:${modelProviderId}`) })
  });
  agent.resolveAssistantPurpose = (input, options) => manager.resolveAssistantPurpose(input, options);
  let lock = Promise.resolve();
  // Like the agent-write lock, a waiter gives up after `lockWaitMs` unless it already holds the lock.
  let lockWaitMs = Infinity;
  const exclusive = (_id, _options, operation) => {
    let acquired = false;
    let gaveUp = false;
    const next = lock.catch(() => {}).then(() => {
      if (gaveUp) return undefined;
      acquired = true;
      beforeExclusive?.();
      return operation({ ...context, ..._options });
    });
    lock = next;
    if (!Number.isFinite(lockWaitMs)) return next;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (acquired) return;
        gaveUp = true;
        reject(Object.assign(new Error("Another assistant operation is starting."), { code: "vibe64_agent_write_mode_busy" }));
      }, lockWaitMs);
      next.then(resolve, reject).finally(() => clearTimeout(timer));
    });
  };
  let failAdmission = false;
  let rejectedAdmission;
  let rejectedPrompt;
  const interrupts = [];
  const discards = [];
  let dispatchGate = null;
  // Fields the next native dispatch's receipt gains (deliverNextAs).
  let nextDelivery = null;
  // Genesis's pass list for the session's source; a test may change it, count its reads, read what each asked for or
  // make them fail.
  const genesis = { unavailable: null, passes: GENESIS_PASSES, master: GENESIS_MASTER_PASS };
  const passReads = { count: 0, failure: null, options: [] };
  const routingOptions = { systemRoot: root, allowAuto, serverRun, agent, exclusive, logger: silentLogger, onPlanCompleted, prepareSelection: async () => {},
    ...(turnShellRuns ? { turnShellRuns } : {}),
    ...(noteQueuedPlanSender ? { noteQueuedPlanSender } : {}),
    ...(passRun ? { passRun } : {}),
    ...(passRunChanged ? { passRunChanged } : {}),
    ...(passStaleTiming ? { passStaleTiming } : {}),
    ...(limitResume ? { limitResume } : {}),
    ...(now ? { now } : {}),
    checkRunner,
    writesWhileAssistantWorks: writes,
    listPasses: async (options) => {
      passReads.count += 1;
      passReads.options.push(options);
      if (passReads.failure) throw passReads.failure;
      return genesis;
    },
    open: async (_id, options) => ({ ...context, ...options }),
    interrupt: async () => { interrupts.push(Date.now()); return { ok: true, interrupted: true }; },
    discardPending: async (_id, messageId) => { discards.push(messageId); },
    publish: async (_id, value) => { events.push(structuredClone(value)); },
    dispatch: async (_id, input, selected) => {
      if (rejectedAdmission) return rejectedAdmission;
      // The engine took the prompt, then proved it refused it (JSKIT's onPromptRejected): never sent.
      if (rejectedPrompt) {
        await input.onPromptSending?.({ threadId: "native-thread" });
        await input.onPromptRejected?.();
        return rejectedPrompt;
      }
      await manager.requireAssistantAccessForSelection(selected.assistantSelection || JSON.parse(selected.session.metadata.assistant_selection), selected);
      await input.onPromptSending?.({ threadId: "native-thread" });
      if (dispatchGate) { dispatchGate.started.resolve(); await dispatchGate.held.promise; }
      // trigger: what the turn's session timeline line names as having asked for it.
      sends.push({ input, selection: selected.assistantSelection, trigger: timelineTrigger(selected) });
      if (failAdmission) throw new Error("Lost admission response.");
      receipts.set(input.messageId, input);
      const delivered = { ok: true, delivered: true, threadId: "native-thread", turnId: `turn-${sends.length}`, ...nextDelivery };
      nextDelivery = null;
      return delivered;
    } };
  const service = createAssistantRouting(routingOptions);
  return { service, context, metadata, agent, router, sends, events, notices, catalog, catalogs, connections, assignments, configuration,
    interrupts, discards, receipts, genesis, passReads, source: sourceRepository, conversations, passRun,
    // Another operation (such as a sibling chat's slow startup) holds the agent-write lock until released.
    // The next native dispatch waits, inside the write lock, until released.
    holdDispatch() {
      dispatchGate = { started: Promise.withResolvers(), held: Promise.withResolvers() };
      const gate = dispatchGate;
      return { started: gate.started.promise, release: () => { dispatchGate = null; gate.held.resolve(); } };
    },
    // A write that runs while the AI works (Save, Update) holds the lock when `whileAssistantWorks` is set.
    holdLock({ whileAssistantWorks = false } = {}) {
      const held = Promise.withResolvers();
      const started = Promise.withResolvers();
      const hold = () => { started.resolve(); return held.promise; };
      const done = exclusive("session-1", {}, () => whileAssistantWorks ? writes.hold("session-1", hold) : hold());
      // ended: the write let the lock go, whatever its outcome.
      return { started: started.promise, release: () => held.resolve(), ended: done.then(() => {}, () => {}) };
    },
    // A new routing, as the next server makes; `overrides` replace its options (its server run, say).
    restart: (overrides = {}) => createAssistantRouting({ ...routingOptions, ...overrides }),
    root,
    lockWait: (ms) => { lockWaitMs = ms; },
    helperCalls: () => helperCalls, cleanupCalls: () => cleanupCalls,
    rejectAdmission: result => { rejectedAdmission = result; },
    // The next dispatches reach the engine, which refuses each prompt (onPromptRejected) and answers `result`.
    rejectPrompt: result => { rejectedPrompt = result; },
    // The next dispatch's receipt gains `fields`: a steer its engine started as a turn of its own says
    // `deliveryMode: "new_turn"`, as every engine's does.
    deliverNextAs: fields => { nextDelivery = fields; },
    // The AI's engine as Vibe64 reads it: a turn running (the request's, unless named), or idle. Whether the AI works is
    // the engine's, never the request's state (assistantRequestState.js), so a test whose turn runs says so.
    turnRuns: (turnId = JSON.parse(metadata.assistant_routing_request || "null")?.turnId) => {
      agent.sessionState = async () => ({ turn: { active: true, id: turnId } });
    },
    turnIdle: () => { agent.sessionState = async () => ({ turn: { active: false } }); },
    failAdmission: (value = true) => { failAdmission = value; }, state: () => JSON.parse(metadata.assistant_routing_request || "null") };
}
export { fixture, planDocument, publishPlanFixture };

/**
 * The bound plan command, as the session's agent runs it, inside the request's own native turn. `queuePlanInSession`:
 * the host's plan queue into another session of the project, for the tests that give one.
 */
async function planCommands(f, {
  checkRunner, planCheckStack, planCheckAnswerBy, planCheckBrowserChecksMs, queuePlanInSession, publishSessionChanged = async () => {},
  logger = silentLogger, startPlan = (id, input) => f.service.startPlan(id, input, f.context)
} = {}) {
  f.context.runtime.store.readSessionSourceDescriptor = async () => ({ sessionId: "session-1", metadata: f.source?.metadata ||
    { source_kind: "session_clone", source_path_authority: "managed_session_source", source_path: `${f.context.runtime.stateRoot}/sessions/active/session-1/source` } });
  const commands = createAgentSessionCommandService({ logger, publishSessionChanged, project: {
    readCurrentProject: async () => ({ slug: "fixture", projectRoot: f.context.runtime.stateRoot }),
    createSessionStore: async () => f.context.runtime.store,
    runInProjectContext: async (_slug, operation) => operation()
  }, waitForWorkspaceSetup: () => null, reportWorkflowOutcome: (id, input) => f.service.recordOutcome(id, input, f.context),
  startPlan,
  queuePlan: (id, input) => f.service.queuePlan(id, input, f.context),
  ...(queuePlanInSession ? { queuePlanInSession } : {}),
  ...(checkRunner ? { checkRunner } : {}), ...(planCheckStack ? { planCheckStack } : {}), ...(planCheckAnswerBy ? { planCheckAnswerBy } : {}),
  ...(planCheckBrowserChecksMs ? { planCheckBrowserChecksMs } : {}) });
  await commands.bindSession("session-1", { wrapperHostDir: f.context.runtime.stateRoot });
  async function plan(input) {
    const readNative = f.agent.sessionState;
    f.agent.sessionState = async () => ({ turn: { active: true, id: f.state().turnId, backgroundItems: f.agent.backgroundItems } });
    try {
      // As an agent does, a write of the whole Plan or Progress follows a read of every page, whose last gives readThrough.
      const replaces = ["write", "progress-write"].includes(input.operation) && input.readThrough === undefined;
      return await commands.managePlan("session-1", replaces ? { ...input, readThrough: await readThrough() } : input);
    } finally { f.agent.sessionState = readNative; }
  }
  async function readThrough() {
    let page = await readWorkPlanPage(f.context);
    const paired = { expectedRevision: page.revision, expectedProgressRevision: page.progressRevision };
    while (page.hasMore) page = await readWorkPlanPage(f.context, { offset: page.nextOffset, ...paired });
    return page.readThrough;
  }
  const revisions = async () => {
    const current = await readWorkPlan(f.context);
    return { expectedRevision: current?.revision || "", expectedProgressRevision: current?.progressRevision || "" };
  };
  return { plan, revisions };
}
export { planCommands };

// Report through the production workflow owner as an active native agent would. A wait names what it waits for: the
// person's answer, unless the test gives its own waitsFor (or none, to see it refused).
export async function reportOutcome(f, decision, { progress = true, involved = false, explanation = 'Recorded concrete work and checks.', ...extra } = {}) {
  const state = f.state();
  const plan = involved ? await readWorkPlan(f.context) : null;
  const readNative = f.agent.sessionState;
  f.agent.sessionState = async () => ({ turn: { active: true, id: state.turnId, backgroundItems: f.agent.backgroundItems } });
  const waits = decision === 'wait' && !Object.hasOwn(extra, 'waitsFor') ? { waitsFor: 'your answer' } : {};
  try {
    return await f.service.recordOutcome('session-1', { messageId: state.messageId, turnId: state.turnId, stage: state.stage,
      decision, explanation, progress, ...(plan ? { expectedRevision: plan.revision, expectedProgressRevision: plan.progressRevision || '' } : {}),
      ...waits, ...extra }, f.context);
  } finally { f.agent.sessionState = readNative; }
}
