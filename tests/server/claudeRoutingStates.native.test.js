import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { appendFile, mkdir, mkdtemp, readdir, readFile, realpath, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { createActionCatalogue } from "@jskit-ai/kernel/server/actions";
import { createVibe64SessionStore } from "@local/vibe64-runtime/server/sessionStore";
import { createAssistantRoutingStore } from "@local/vibe64-core/server/assistantRoutingStore";
import { registerVibe64ActionContext, createVibe64ActionPolicy } from "@local/vibe64-core/server/actionContext";
import { runWithProjectRequestContext } from "@local/vibe64-core/server/projectRequestContext";
import { configureStudioProjectContext } from "@local/vibe64-core/server/studioProjectContext";
import { flushSessionTimeline } from "@local/vibe64-core/server/sessionTimeline";
import { requestReports, requestView } from "@local/vibe64-runtime/shared/assistantRequestState";
import { assistantReplyAsksPerson, latestAssistantQuestionsAwaitingUserReply } from "@local/vibe64-runtime/shared/conversationQuestions";
import { defineVibe64AssistantSelection } from "../../packages/vibe64-runtime/src/shared/assistantSelection.js";
import { createService as createTerminalService } from "../../packages/vibe64-terminals/src/server/service.js";
import { createTerminalActions } from "../../packages/vibe64-terminals/src/server/terminalActions.js";
import { currentPlanStep, readPlanState, readWorkPlan, writePlanState } from "../../packages/vibe64-terminals/src/server/assistantWorkPlan.js";
import { assistantPlanRole, worksPlan } from "../../packages/vibe64-terminals/src/server/assistantRoutingRequests.js";
import { assistantNextStep } from "../../packages/vibe64-terminals/src/shared/assistantNextStep.js";
import { sessionWaitsForPerson } from "../../packages/vibe64-terminals/src/shared/assistantWorkPlan.js";
import { ACTION_READ_CONVERSATION_CONTEXT, createSessionActions } from "../../packages/vibe64-sessions/src/server/sessionActions.js";
import { terminalsServiceCollaborators } from "../fixtures/terminalsServiceCollaborators.js";
import { publishPlanFixture } from "../fixtures/assistantRouting.js";
import { createSessionsService as createSessionService, withMainChatOperations } from "./vibe64SessionsTestHelpers.js";

// The chat states of the one-truth routing (assistantRequestState.js), proved against a REAL Claude Code process: the
// whole terminals service (sendAgentMessage, routing, the Claude host, the managed process transport, turn publication
// and routing's afterTurn) runs here with nothing synthetic but the Genesis prompt render, which only wraps the person's
// words. Each case records, moment by moment, the engine's turn (`turn.active`), the stored routing request, what the
// person sees (requestView), the AI's open question as the composer reads it (JSKIT's
// latestAssistantQuestionsAwaitingUserReply), the plan's record, sessionWaitsForPerson,
// the next-step card and the plan role the request's turn acts as (assistantPlanRole), into VIBE64_LIVE_PROOF_LOG when
// it names a file.
// It spends real AI turns, so it runs only when VIBE64_LIVE_CLAUDE_PROOF=1 asks for it, where Claude Code is installed
// and signed in as the account's own Claude Code is (its HOME's ~/.claude and ~/.claude.json, which hold the sign-in and
// the account's email that Vibe64 names the connection by; or the folder VIBE64_LIVE_CLAUDE_CONFIG_DIR names): every
// other run, a whole suite's and CI's included, skips it. Each turn is one short prompt on Haiku. The prompts ask for exact behaviour; a model that does something else makes a case inconclusive, which the
// case says, rather than a pass.

configureStudioProjectContext({ env: process.env });

const PROJECT_SLUG = "claude-live-routing";
const ACCOUNT_HOME = os.userInfo().homedir;
// Claude Code's own folder. Named, Claude Code reads its account (the email) from that folder's .claude.json; unnamed, the
// service runs with the account's HOME, as its Claude Code was signed in (its account in ~/.claude.json).
const NAMED_CONFIG_DIR = process.env.VIBE64_LIVE_CLAUDE_CONFIG_DIR || "";
const CLAUDE_CONFIG_DIR = NAMED_CONFIG_DIR || path.join(ACCOUNT_HOME, ".claude");
const { CLAUDE_CONFIG_DIR: _inherited, ...ownEnv } = process.env;
const claudeEnv = NAMED_CONFIG_DIR ? { ...ownEnv, CLAUDE_CONFIG_DIR: NAMED_CONFIG_DIR } : { ...ownEnv, HOME: ACCOUNT_HOME };
const CLAUDE_MODEL = process.env.VIBE64_LIVE_CLAUDE_MODEL || "haiku";
const PROOF_LOG = process.env.VIBE64_LIVE_PROOF_LOG || "";
const UNREPORTED = "The AI stopped without saying where it got";

/**
 * The Claude Code this proof runs (VIBE64_LIVE_CLAUDE_COMMAND's binary, else the installed `claude`) and whether it is
 * signed in, or why this file skips.
 */
function claudeAvailability() {
  const named = process.env.VIBE64_LIVE_CLAUDE_COMMAND || "";
  const found = named ? { status: 0, stdout: named } : spawnSync("sh", ["-c", "command -v claude"], { encoding: "utf8", timeout: 5000 });
  const command = String(found.stdout || "").trim();
  if (found.status !== 0 || !path.isAbsolute(command)) return { skip: "Claude Code CLI is not installed" };
  const version = spawnSync(command, ["--version"], { encoding: "utf8", timeout: 20_000 });
  if (version.status !== 0) return { skip: "Claude Code CLI does not run" };
  const status = spawnSync(command, ["auth", "status"], { encoding: "utf8", timeout: 30_000,
    env: claudeEnv });
  let account = null;
  try { account = JSON.parse(String(status.stdout || "")); } catch { account = null; }
  // Vibe64 names a Claude plan's connection by the account's email (claudeConversationAccounts.js accountIdentity).
  if (account?.loggedIn !== true || !account.email) {
    return { skip: `Claude Code is not signed in with an account in ${CLAUDE_CONFIG_DIR} (claude auth status: ` +
      `${account ? `loggedIn ${account.loggedIn}, email ${account.email ? "set" : "none"}` : "unreadable"})` };
  }
  return { command, version: String(version.stdout || "").trim() };
}

// VIBE64_LIVE_PROOF_FORCE=1 runs VIBE64_LIVE_CLAUDE_COMMAND without the sign-in check, to check this harness itself
// against a Claude Code whose sign-in can't serve a turn: nothing such a run records proves a chat state.
const CLAUDE = process.env.VIBE64_LIVE_CLAUDE_PROOF !== "1"
  ? { skip: "a live Claude proof runs only when VIBE64_LIVE_CLAUDE_PROOF=1 asks for it: it spends real AI turns" }
  : process.env.VIBE64_LIVE_PROOF_FORCE === "1" ? { command: process.env.VIBE64_LIVE_CLAUDE_COMMAND || "", version: "" }
    : claudeAvailability();
const SKIP = CLAUDE.skip || (!CLAUDE.command ? "no Claude Code command" : false);

// A plan with one item still to build, on and Building: the person's message is the plan's turn, which reports where it
// got (requestReports), so a turn's end alone leaves its request open.
const LIVE_PLAN = `# Live routing proof
Status: active

` + [
  ["Outcome and scope", "Answer the person's messages exactly as they ask; change no files."],
  ["Findings", "Nothing to find: this plan only carries the person's messages."],
  ["Proposed changes", "None."],
  ["Decisions", "No decisions wait on the person."],
  ["Implementation steps", "1. Do exactly what the person's latest message asks, and nothing else."],
  ["Verification", "None: the person reads the replies."],
  ["Progress and blockers", "Started; nothing is blocked."]
].map(([heading, body]) => `## ${heading}\n${body}\n`).join("\n") + "\n## Checklist\n- [x] Read the person's first message\n- [ ] Answer the person\n";

/**
 * One Main chat session served by the real terminals service, as claudeGoalTestHelpers.js builds it, with the real
 * Claude Code: every role (Senior, Junior, Router) on `CLAUDE_MODEL`, the chat in `mode` (Senior, or Auto, whose Router
 * classifies each message), Automatically save changes, Work in parallel and the full test suite after a plan all off.
 * `plan`: true, the session's plan is on and Building, so a message is the plan's turn; "ready", the plan is written but
 * not started (no plan record), so a message is a request of its own and only Senior may change the plan's scope.
 */
async function liveHarness(t, { plan = false, mode = "senior", seniorModel = CLAUDE_MODEL } = {}) {
  const root = await mkdtemp(path.join(os.tmpdir(), "v64-claude-live-"));
  const workdir = path.join(root, "sessions", "active", "test", "source");
  let service;
  // The service's Claude credential home is the process's HOME (appCredentialContext): the account's own while this
  // test runs, so its Claude Code finds its sign-in and account there; the runner's own HOME comes back after.
  const runHome = process.env.HOME;
  if (!NAMED_CONFIG_DIR) process.env.HOME = ACCOUNT_HOME;
  t.after(async () => {
    try { await service?.close(); } finally {
      process.env.HOME = runHome;
      await flushSessionTimeline();
      // Claude's own transcripts of this session's folder, which only this test made.
      for (const folder of await transcriptFolders()) await rm(folder, { recursive: true, force: true });
      await rm(root, { recursive: true, force: true });
    }
  });
  const transcriptFolders = async () => [...new Set([workdir, await realpath(workdir).catch(() => workdir)])]
    .map(folder => path.join(CLAUDE_CONFIG_DIR, "projects", folder.replace(/[^a-zA-Z0-9]/gu, "-")));
  const selection = { engineId: "claude", agentId: "claude", modelId: CLAUDE_MODEL, modelProviderId: "anthropic",
    variantId: "", catalogRevision: `sha256:${"a".repeat(64)}` };
  const store = createVibe64SessionStore({ projectContextRoot: root, projectRuntimeRoot: path.join(root, "runtime") });
  await mkdir(workdir, { recursive: true });
  const git = (...args) => execFileSync("git", args, { cwd: workdir, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  git("init", "--initial-branch=main");
  git("-c", "user.name=Test", "-c", "user.email=test@example.test", "commit", "--allow-empty", "-m", "Initial");
  await store.createSession({ sessionId: "test", runtimeKind: "genesis", metadata: { source_kind: "session_clone",
    source_path_authority: "managed_session_source", source_path: workdir, assistant_selection: JSON.stringify(selection),
    label: "Live routing proof" } });
  const runtime = { stateRoot: path.join(root, "runtime"), projectContextRoot: root, store,
    getSession: id => store.readSession(id), getSessionWithoutSource(sessionId) { return this.getSession(sessionId); },
    getSessionChange(sessionId) { return this.getSession(sessionId); },
    listSessions: async () => [await store.readSession("test")],
    renderPrompt: async (_id, input) => ({ prompt: input.request }) };
  const project = {
    readCurrentProject: async () => ({ path: root, projectContextRoot: root, sourceRoot: workdir, slug: PROJECT_SLUG }),
    createRuntime: () => runtime,
    createRuntimeWithoutSource(options) { return this.createRuntime(options); },
    createSessionStore: () => store,
    currentProjectSlug: () => PROJECT_SLUG,
    currentServiceDataRoot: () => path.join(root, "service-data"),
    currentTargetRoot: () => root,
    listProjects: async () => ({ ok: true, projects: [{ slug: PROJECT_SLUG, runtime: { open: true } }] }),
    projectInspectionEnvironment: async () => ({ VIBE64_RUNTIME_NAMESPACE: "test", VIBE64_WORKSPACE: "test" }),
    projectExecutionEnvironment: async () => ({}),
    readEnv: async () => ({ ok: true, records: [] }),
    runInProjectContext: async (_context, operation) => operation(),
    saveEnvUserValues: async () => ({ ok: true })
  };
  const actions = createActionCatalogue({ policy: createVibe64ActionPolicy({ localhostCheckBypassed: false }) });
  const actor = { username: "live-owner", uid: 71, role: "owner" };
  // The service's operational records, by event name (each case keeps the routing and turn-resume ones).
  const events = [];
  const keep = record => { if (record?.event) events.push({ at: Date.now(), event: record.event, ...(record.cause ? { cause: record.cause } : {}),
    ...(record.code ? { code: record.code } : {}), ...(record.error ? { error: String(record.error).slice(0, 200) } : {}) }); };
  const createService = () => {
    const value = createTerminalService(terminalsServiceCollaborators({ project, actions,
      logger: { info: keep, warn: keep, error: keep },
      env: { ...(NAMED_CONFIG_DIR ? { CLAUDE_CONFIG_DIR: NAMED_CONFIG_DIR } : {}), VIBE64_AGENT_RUNTIME_DIR: path.join(root, "agent-runtime"),
        VIBE64_CODEX_ATTACHMENTS_ROOT: path.join(root, "attachments"), VIBE64_CLAUDE_COMMAND: CLAUDE.command,
        VIBE64_SYSTEM_ROOT: path.join(root, "system"), VIBE64_RUNTIME_NAMESPACE: "test", VIBE64_WORKSPACE: "test" },
      codexTerminalController: { codexToolHomeRequired: false, codexAppServerProviderOptions: { systemRoot: path.join(root, "system") } }
    }));
    value.configureAssistantRuntime({
      resolveAssistantUser: async user => user?.username === actor.username ? actor : user,
      createActionContext: () => ({ channel: "internal", surface: "app", resolveAssistantUser: async () => actor }),
      authorizeProjectMessage: async user => user?.username === actor.username ? actor : user
    });
    return value;
  };
  service = createService();
  registerVibe64ActionContext(actions, {
    projectContext: { currentPracticeProjectScope: () => null, projectsRoot: path.dirname(root), async readWorkspaceProject() {
      return { project: { projectRoot: root, projectRuntimeRoot: runtime.stateRoot } };
    } },
    resolveUser: async ({ context }) => typeof context.resolveAssistantUser === "function" ? context.resolveAssistantUser() : actor,
    authorizeProject: async () => {}
  });
  const terminals = new Proxy({}, { get: (_target, key) => service[key] });
  const sessions = createSessionService({ actions, project, terminals });
  actions.register({ contributorId: "test.claude-live-routing", domain: "vibe64",
    actions: [...createSessionActions({ sessions: withMainChatOperations(sessions) }), ...createTerminalActions({ terminals })]
      .map(definition => ({ channels: ["api", "automation", "internal"], surfaces: ["app"], ...definition })) });
  const liveProject = (await actions.execute({ actionId: ACTION_READ_CONVERSATION_CONTEXT,
    input: { projectSlug: PROJECT_SLUG, sessionId: "test" }, context: { channel: "internal", surface: "app" } })).project;
  const options = { runtime, vibe64User: actor };
  const inProject = operation => runWithProjectRequestContext({ ...liveProject, vibe64User: null }, operation);
  // Main chat routes on the live model in the chat's mode, as the editor's Chat mode does.
  // Levels are a model choice only (2c8686710): Senior may name another model than Junior and Router (seniorModel).
  const routed = { ...defineVibe64AssistantSelection(selection), selectionSource: "explicit" };
  const routedSenior = seniorModel === CLAUDE_MODEL ? routed
    : { ...defineVibe64AssistantSelection({ ...selection, modelId: seniorModel }), selectionSource: "explicit" };
  await createAssistantRoutingStore({ systemRoot: path.join(root, "system") }).write({
    owner: { senior: routedSenior, junior: routed, router: routed }, nonOwner: {} }, 0);
  await store.writeMetadataValue("test", "assistant_routing", JSON.stringify({ mode, autoSave: false,
    workInParallel: false, fullTestSuite: false }));
  const planContext = { runtime: { store, stateRoot: runtime.stateRoot }, session: { sessionId: "test" } };
  if (plan) await publishPlanFixture(planContext, LIVE_PLAN);
  if (plan === true) await writePlanState(planContext, { on: true, phase: "building", at: new Date().toISOString() });

  /** Everything Vibe64 reports about the chat now, in the words this proof records. */
  async function snapshot() {
    const session = await store.readSession("test");
    const native = await service.agentSessionState("test", { ...options, session }).catch(error => ({ ok: false, error: error.message }));
    const turn = native?.turn || {};
    const request = JSON.parse(session.metadata.assistant_routing_request || "null");
    const planState = await readPlanState(planContext).catch(() => null);
    const works = request ? await worksPlan(planContext, request).catch(() => false) : false;
    const busy = turn.active === true;
    const view = requestView(request, { busy, reports: requestReports(request, works) });
    const waits = sessionWaitsForPerson({ status: session.status, metadata: session.metadata, agentSession: native,
      ...(planState?.waiting ? { planWaiting: { kind: planState.waiting.kind, why: planState.waiting.why } } : {}),
      ...(planState?.on === false ? { planPaused: true } : {}) });
    const workPlan = await readWorkPlan(planContext).catch(() => null);
    const step = workPlan ? await currentPlanStep(planContext, workPlan).catch(() => null) : null;
    const log = await store.readConversationLog("test").catch(() => []);
    // The AI's open question as the chat's answer fields read it (useVibe64AutopilotView.js: JSKIT's
    // latestAssistantQuestionsAwaitingUserReply over the conversation), which the card counts while no turn runs.
    const latestAsked = latestAssistantQuestionsAwaitingUserReply(log);
    const question = assistantReplyAsksPerson(latestAsked) ? latestAsked : "";
    let card;
    try {
      card = assistantNextStep({ request, step: step ? { ...step, planState } : null, planControls: true, running: busy,
        questions: !busy && question ? 1 : 0, mode, selection });
    } catch (error) { card = { state: "error", headline: error.message }; }
    const messages = log.flatMap(row => (row.messages || []).map(message => ({ ...message, turnId: row.turnId })));
    return {
      engine: { active: busy, id: turn.id || "", state: turn.runState || turn.state || turn.status || "",
        phase: turn.phase || "", backgroundTasks: turn.backgroundTasks || 0, ...(native?.ok === false ? { error: native.error } : {}) },
      request: request ? { messageId: request.messageId, status: request.status, delivery: request.delivery, turnId: request.turnId || "",
        outcome: request.outcome ? `${request.outcome.decision}@${request.outcome.turnId === request.turnId ? "this turn" : "another turn"}` : "",
        steering: (request.steering || []).map(entry => `${entry.messageId}@${entry.turnId || ""}${entry.unanswered ? " unanswered" : ""}`),
        stopped: request.stopped === true, awaitingAnswer: request.awaitingAnswer === true, error: request.error || "",
        interruptions: (request.interruptions || []).length, stage: request.stage || "", planInvolved: request.planInvolved === true,
        mode: request.mode || "", resolvedMode: request.resolvedMode || "",
        model: request.assignments?.[request.resolvedMode]?.modelId || "",
        ...(Number.isInteger(request.askedWords) ? { askedWords: request.askedWords } : {}),
        ...(request.pastQuestion ? { pastQuestion: `${request.pastQuestion.words}@${String(request.pastQuestion.turnId || "").slice(0, 8)}` } : {}) } : null,
      view,
      question: String(question || "").slice(0, 60),
      reports: requestReports(request, works),
      plan: planState ? `${planState.on ? "on" : "off"}/${planState.phase}${planState.waiting ? `/waiting:${planState.waiting.kind}` : ""}` : "none",
      waits: `${waits.needsPerson ? "needs person" : "no"}${waits.waitsFor ? `: ${waits.waitsFor}` : ""}`,
      role: assistantPlanRole(request),
      card: card ? `${card.state}: ${card.headline}${card.primary ? ` [${card.primary.kind}]` : ""}` : "none",
      planRevision: String(workPlan?.revision || "").slice(0, 12),
      // The current plan's checklist items (a plan its Review completed and archived has none current).
      items: (String(workPlan?.text || "").match(/^- \[[ x~]\] .*$/gmu) || []).map(item => item.slice(0, 48)),
      runs: (session.agentRuns || []).map(run => `${String(run.providerTurnId || run.turnId || "").slice(0, 12)}:${run.state}`),
      sent: messages.filter(message => message.role === "user").map(message => message.messageId || ""),
      replies: messages.filter(message => message.role === "assistant").map(message => String(message.text || "").slice(0, 60)),
      notices: messages.filter(message => message.role === "system").length
    };
  }

  /** The conversation as the chat stores it: each message's role, id and text (clipped), what Vibe64 sent and the AI said. */
  async function conversation() {
    const log = await store.readConversationLog("test").catch(() => []);
    return log.flatMap(row => (row.messages || []).map(message => ({ role: message.role, messageId: message.messageId || "",
      text: String(message.text || "").slice(0, 600) })));
  }

  /**
   * Claude Code's own transcript of this session's folder: each message it received (user) or wrote (assistant), its
   * text and tool calls clipped, which says whether the person's words reached Claude, whatever Vibe64 stored.
   */
  async function claudeTranscript() {
    const part = item => item.type === "text" ? item.text
      : item.type === "tool_use" ? `[tool_use ${item.name} ${JSON.stringify(item.input).slice(0, 160)}]`
        : item.type === "tool_result" ? `[tool_result ${JSON.stringify(item.content).slice(0, 160)}]` : `[${item.type}]`;
    const entries = [];
    for (const folder of await transcriptFolders()) {
      for (const file of (await readdir(folder).catch(() => [])).filter(name => name.endsWith(".jsonl"))) {
        for (const row of String(await readFile(path.join(folder, file), "utf8")).split("\n").filter(Boolean)
          .map(line => { try { return JSON.parse(line); } catch { return null; } })) {
          if (row?.type !== "user" && row?.type !== "assistant") continue;
          const content = row.message?.content;
          const parts = typeof content === "string" ? [{ type: "text", text: content }] : Array.isArray(content) ? content : [];
          // A prompt's head and tail: Vibe64's role lines come first, the person's words last.
          const text = parts.map(part).join(" ");
          entries.push({ file: file.slice(0, 8), role: row.type, at: row.timestamp || "", ...(row.isMeta ? { meta: true } : {}),
            length: text.length, text: text.length > 600 ? `${text.slice(0, 200)} [...] ${text.slice(-400)}` : text });
        }
      }
    }
    return entries;
  }

  return {
    get service() { return service; },
    store, options, events, inProject, snapshot, planContext, conversation, claudeTranscript,
    send: input => inProject(() => service.sendAgentMessage("test", input, options)),
    /** The person switches the chat's mode, as Chat mode saves it. */
    setMode: next => store.writeMetadataValue("test", "assistant_routing", JSON.stringify({ mode: next, autoSave: false,
      workInParallel: false, fullTestSuite: false })),
    /** The next server, after this one's orderly stop (its server run records the planned stop). */
    async restart() {
      await service.close();
      service = createService();
      return service;
    },
    recover: () => inProject(() => service.recoverInterruptedTurns())
  };
}

/**
 * A case's timeline: each sample that differs from the one before, with its second since the case began, and the
 * deviations from what the design expects. `write` appends the case to the proof log.
 */
function timeline(name, h) {
  const started = Date.now();
  const lines = [];
  const deviations = [];
  // What a case saw that the design leaves to the owner's judgement: recorded, never a pass or a failure.
  const notes = [];
  let last = "";
  async function sample(note = "") {
    const state = await h.snapshot();
    const key = JSON.stringify(state);
    if (key !== last || note) {
      lines.push({ t: Number(((Date.now() - started) / 1000).toFixed(1)), ...(note ? { note } : {}), ...state });
      last = key;
    }
    return state;
  }
  async function until(predicate, what, timeoutMs = 120_000) {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const state = await sample();
      if (predicate(state)) return state;
      if (Date.now() > deadline) {
        deviations.push(`timed out after ${timeoutMs / 1000} s waiting for ${what}`);
        throw new Error(`${name}: timed out waiting for ${what}`);
      }
      await delay(200);
    }
  }
  async function watch(ms) {
    const end = Date.now() + ms;
    // jskit-test: fixed-wait - the window in which nothing may happen by itself is the claim this case proves
    while (Date.now() < end) { await sample(); await delay(250); }
  }
  const expect = (condition, words) => { if (!condition) deviations.push(words); };
  const note = words => notes.push(words);
  async function write(outcome) {
    const record = { case: name, outcome, claude: CLAUDE.version, deviations, notes, lines, conversation: await h.conversation(),
      claudeTranscript: await h.claudeTranscript(),
      events: h.events.filter(event => event.at >= started && /assistant_routing|turn_resume|claude\.(startup|turn)|agent_message\.(delivery_finished|delivery_failed)/u.test(event.event))
        .map(({ at, ...event }) => ({ t: Number(((at - started) / 1000).toFixed(1)), ...event })) };
    if (PROOF_LOG) await appendFile(PROOF_LOG, JSON.stringify(record) + "\n");
  }
  return { sample, until, watch, expect, note, write, lines, deviations, started };
}

/** Runs one case and writes its timeline whatever happens; it fails listing every deviation. */
async function liveCase(t, name, harnessOptions, body) {
  const h = await liveHarness(t, harnessOptions);
  const line = timeline(name, h);
  let failure = null;
  try { await body(h, line); } catch (error) { failure = error; }
  // The plan bar (the next-step card's headline, as the client computes it) is the engine's while a turn runs: it never
  // says the chat waits, asks, stopped or ended then.
  for (const entry of line.lines.filter(running => running.engine.active)) {
    line.expect(!["needs-you", "waiting", "stopped", "finished"].includes(entry.card.split(":")[0]) &&
      !/waiting|asked|stopped|ended/iu.test(entry.card), `at ${entry.t} s, a turn running, the plan bar said "${entry.card}"`);
  }
  await line.write(failure ? `error: ${failure.message}` : line.deviations.length ? "deviations" : "as designed");
  if (failure) throw failure;
  assert.deepEqual(line.deviations, [], `${name}: ${line.deviations.join("; ")}`);
}

const idleAndSettled = predicate => state => !state.engine.active && predicate(state);
/**
 * Whether Claude has been idle for `ms` (a turn's end, with nothing waking it) once `ready` holds, read across successive
 * samples: a turn that waits for its background command's notice may be idle longer than `ms` before it wakes.
 */
function idleFor(ms, ready = () => true) {
  let since = 0;
  return state => {
    if (state.engine.active) { since = 0; return false; }
    since ||= Date.now();
    return Date.now() - since >= ms && ready(state);
  };
}
/** Claude's reply matching `pattern` is in, or `maxMs` passed since the case began: a woken turn has had its chance. */
const repliedOr = (line, pattern, maxMs) => state => state.replies.some(text => pattern.test(text)) || Date.now() - line.started > maxMs;

test("1. a turn whose background command wakes it stays working, and its plan acts still count after the wake", {
  skip: SKIP, timeout: 300_000
}, async t => liveCase(t, "background wake", { plan: true }, async (h, line) => {
  const sent = await h.send({ messageId: "live-background", message: "Use the Bash tool with run_in_background set to true " +
    "to run exactly this command: sleep 20 && echo LIVE-PROOF-DONE. Then end your turn at once by replying with the single " +
    "word STARTED: do not wait for it or check on it. When you are told that the background command finished, reply with " +
    "the single word FINISHED. Use no other tool or command (not even vibe64-helper) and report no outcome." });
  line.expect(sent?.delivered === true, `the message was not delivered: ${JSON.stringify(sent)}`);
  await line.until(state => state.engine.active, "the turn to start", 60_000);
  // The turn runs, works in the background, and is woken again; it ends once Claude is idle for good.
  await line.until(idleFor(8000, repliedOr(line, /FINISHED/u, 90_000)), "the woken turn to end", 180_000);
  const working = line.lines.filter(entry => entry.engine.active);
  const firstActive = line.lines.indexOf(working[0]);
  const lastActive = line.lines.lastIndexOf(working.at(-1));
  const during = line.lines.slice(firstActive, lastActive + 1);
  const background = line.lines.some(entry => entry.engine.backgroundTasks > 0 || entry.engine.phase === "background");
  const woke = during.some((entry, index) => index > 0 && entry.engine.active && !during[index - 1].engine.active);
  line.expect(background || woke, "inconclusive: Claude neither ran a background command the engine reported nor woke the turn again");
  line.expect(line.lines.some(entry => entry.replies.some(text => /FINISHED/u.test(text))),
    "inconclusive: Claude never replied FINISHED after the background command's notice");
  const accepted = during.findIndex(entry => entry.request?.delivery === "accepted");
  line.expect(accepted >= 0, "the request was never accepted while its turn ran");
  for (const [index, entry] of during.entries()) {
    line.expect(entry.view === "working", `at ${entry.t} s the person saw "${entry.view}", not working`);
    line.expect(!entry.waits.startsWith("needs person"), `at ${entry.t} s the session waited for the person (${entry.waits})`);
    line.expect(entry.request?.status === "working", `at ${entry.t} s the request was ${entry.request?.status}, not open`);
    line.expect(!entry.card.startsWith("stopped"), `at ${entry.t} s the card said "${entry.card}"`);
    // From its acceptance on, the request's turn is the one whose plan commands act (assistantPlanRole).
    if (accepted >= 0 && index >= accepted) {
      line.expect(entry.role !== "", `at ${entry.t} s the request's turn had no plan role (plan acts would be refused)`);
    }
  }
  line.expect(new Set(during.map(entry => entry.request?.turnId)).size === 1, "the request's turn changed during the wake");
  line.expect(new Set(during.map(entry => entry.request?.messageId)).size === 1, "a second request appeared during the wake");
}));

test("2. a numbered question ends its request asked, the engine idle, and the person's answer moves it", {
  skip: SKIP, timeout: 300_000
}, async t => liveCase(t, "numbered question", {}, async (h, line) => {
  const sent = await h.send({ messageId: "live-question", message: "Reply with exactly this one line and nothing else, " +
    "using no tool: [1] Shall I continue?" });
  line.expect(sent?.delivered === true, `the message was not delivered: ${JSON.stringify(sent)}`);
  await line.until(state => state.engine.active || state.request?.status === "complete", "the turn to start", 60_000);
  const asked = await line.until(idleAndSettled(state => state.request?.status === "complete"), "the question's turn to end");
  line.expect(asked.replies.some(text => /\[1\]\s*Shall I continue\?/u.test(text)), "inconclusive: Claude did not reply with the numbered question");
  line.expect(asked.view === "asked", `the ended request read "${asked.view}", not asked`);
  line.expect(asked.request.awaitingAnswer, "the request does not await the person's answer");
  line.expect(asked.waits.startsWith("needs person"), `sessionWaitsForPerson said "${asked.waits}"`);
  line.expect(asked.plan === "none", `the plan record is ${asked.plan}`);
  await line.watch(3000);
  const answer = await h.send({ messageId: "live-answer", message: "Yes. Reply with the single word OK, using no tool." });
  line.expect(answer?.delivered === true, `the answer was not delivered: ${JSON.stringify(answer)}`);
  await line.sample("answer sent");
  const answered = await line.until(idleAndSettled(state => state.request?.messageId === "live-answer" && state.request.status === "complete"),
    "the answer's turn to end");
  line.expect(answered.view === "ended", `the answer's request read "${answered.view}", not ended`);
  line.expect(!answered.request.awaitingAnswer, "the answer's request still awaits an answer");
  line.expect(answered.waits === "no", `after the answer sessionWaitsForPerson said "${answered.waits}"`);
}));

test("3. a plan's turn that ends without reporting reads unreported, with one Continue, and nothing is sent by itself", {
  skip: SKIP, timeout: 300_000
}, async t => liveCase(t, "unreported plan turn", { plan: true }, async (h, line) => {
  const sent = await h.send({ messageId: "live-unreported", message: "Reply with the single word NOTED and end your turn. " +
    "Use no tool and no command at all (not even vibe64-helper) and report no outcome." });
  line.expect(sent?.delivered === true, `the message was not delivered: ${JSON.stringify(sent)}`);
  await line.until(state => state.engine.active, "the turn to start", 60_000);
  // The turn's end runs routing's afterTurn just after the engine is idle.
  const ended = await line.until(idleFor(3000), "the plan's turn to end");
  const after = await line.sample("after the turn's end");
  line.expect(after.request?.outcome === "", `inconclusive: the AI reported an outcome (${after.request?.outcome})`);
  line.expect(ended.reports, "the plan's request does not report (requestReports)");
  line.expect(after.view === "unreported", `the ended turn read "${after.view}", not unreported`);
  line.expect(after.request?.status === "working" && after.request.delivery === "accepted", `the request is ${after.request?.status}/${after.request?.delivery}`);
  line.expect(after.card === `stopped: ${UNREPORTED} [continue]`, `the next-step card is "${after.card}"`);
  line.expect(after.waits === "no", `sessionWaitsForPerson said "${after.waits}"`);
  line.expect(!after.plan.includes("waiting"), `the plan record is ${after.plan}`);
  const sentBefore = after.sent.length;
  await line.watch(30_000);
  const later = await line.sample("30 s later");
  line.expect(later.sent.length === sentBefore, `Vibe64 sent ${later.sent.length - sentBefore} message(s) by itself: ${later.sent.slice(sentBefore).join(", ")}`);
  line.expect(line.lines.filter(entry => entry.t >= after.t).every(entry => !entry.engine.active), "a turn ran by itself after the unreported end");
  line.expect(later.view === "unreported" && later.card === after.card, `30 s later the chat read "${later.view}" / "${later.card}"`);
}));

test("4. a turn an orderly restart cuts is resumed once by the next server, and one that ended before is not", {
  skip: SKIP, timeout: 300_000
}, async t => liveCase(t, "orderly restart", {}, async (h, line) => {
  const sent = await h.send({ messageId: "live-restart", message: "Use the Bash tool to run exactly this command in the " +
    "foreground (not in the background): sleep 20. Then reply with the single word DONE. Use no other tool or command." });
  line.expect(sent?.delivered === true, `the message was not delivered: ${JSON.stringify(sent)}`);
  await line.until(state => state.engine.active && state.request?.delivery === "accepted", "the turn to run", 60_000);
  // jskit-test: fixed-wait - lets Claude reach its 20 s command, so the restart cuts the turn mid-work
  await delay(6000);
  const cut = await line.sample("restart: the server stops in order");
  line.expect(cut.engine.active, "the turn had already ended before the restart");
  await h.restart();
  await line.sample("next server started");
  const recovery = await h.recover();
  await line.sample(`recovery: ${JSON.stringify(recovery?.results?.map(({ chat, reason, reconciled }) => ({ chat, reason, reconciled })))}`);
  await line.until(state => state.engine.active || state.request?.status === "complete", "the resumed turn to start", 90_000);
  const settled = await line.until(idleAndSettled(state => state.request?.status === "complete"), "the resumed turn to end", 150_000);
  line.expect(settled.request.messageId === "live-restart", `the request became ${settled.request.messageId}`);
  line.expect(settled.request.interruptions === 1, `the request records ${settled.request.interruptions} interruptions`);
  line.expect(settled.sent.length === cut.sent.length + 1, `the next server sent ${settled.sent.length - cut.sent.length} message(s), not one resume`);
  line.expect(settled.view === "ended", `the resumed request read "${settled.view}"`);
  // A second orderly restart, after the resumed turn ended: nothing is resumed.
  await h.restart();
  const second = await h.recover();
  await line.sample(`second recovery: ${JSON.stringify(second?.results?.map(({ chat, reason }) => ({ chat, reason })))}`);
  await line.watch(10_000);
  const quiet = await line.sample("10 s after the second restart");
  line.expect(quiet.sent.length === settled.sent.length, `the second restart sent ${quiet.sent.length - settled.sent.length} message(s)`);
  line.expect(!quiet.engine.active, "a turn runs after the second restart");
}));

test("5. the person's message mid-turn joins the running request's steering: one request, one turn", {
  skip: SKIP, timeout: 300_000
}, async t => liveCase(t, "steer mid-turn", {}, async (h, line) => {
  const sent = await h.send({ messageId: "live-steered", message: "Use the Bash tool to run exactly this command in the " +
    "foreground (not in the background): sleep 15. Then reply with the single word DONE. Use no other tool or command." });
  line.expect(sent?.delivered === true, `the message was not delivered: ${JSON.stringify(sent)}`);
  const running = await line.until(state => state.engine.active && state.request?.delivery === "accepted", "the turn to run", 60_000);
  // jskit-test: fixed-wait - the steer must arrive while Claude's 15 s command runs, not as the turn starts
  await delay(4000);
  const steer = await h.send({ messageId: "live-steer", message: "Also add the word STEERED to your reply.", submissionKind: "steer" })
    .catch(error => ({ ok: false, code: error.code, error: error.message }));
  await line.sample(`steer answered: ${JSON.stringify({ ok: steer?.ok, delivered: steer?.delivered, code: steer?.code })}`);
  line.expect(steer?.delivered === true, `the steer was not delivered: ${JSON.stringify(steer)}`);
  const settled = await line.until(idleAndSettled(state => state.request?.status === "complete"), "the steered turn to end");
  line.expect(settled.request.messageId === "live-steered", `the stored request became ${settled.request.messageId}`);
  // A steer the running turn absorbs names no turn of its own (joinSteering: only one its engine started as a new turn).
  line.expect(settled.request.steering.some(entry => entry === "live-steer@" || entry === `live-steer@${running.request.turnId}`),
    `the steer did not join the running request: ${JSON.stringify(settled.request.steering)}`);
  line.expect(settled.request.turnId === running.request.turnId, "the request's turn changed");
  const turns = new Set(line.lines.filter(entry => entry.engine.active).map(entry => entry.engine.id).filter(Boolean));
  line.expect(turns.size === 1, `the engine ran ${turns.size} turns: ${[...turns].join(", ")}`);
  line.expect(new Set(line.lines.map(entry => entry.request?.messageId).filter(Boolean)).size === 1, "a second request was stored");
  line.expect(settled.replies.some(text => /STEERED/u.test(text)), "inconclusive: Claude's reply does not show the steer");
  line.expect(settled.view === "ended", `the steered request read "${settled.view}"`);
}));

const PAST_QUESTION_PROMPT = "Do these two things in this one turn. First, use the Bash tool with run_in_background set " +
  "to true to run exactly this command: sleep 15 && echo LIVE-PROOF-DONE. Then end your turn at once with exactly this " +
  "one line and nothing else: [1] Shall I go on? When you are later told that the background command finished, reply " +
  "with exactly this sentence and no question: The background command finished. Use no other tool or command (not even " +
  "vibe64-helper) and report no outcome.";
const WAITING_CARDS = ["needs-you", "waiting"];

/**
 * Case 6 (the owner, from a person's chat, 22 Dec 2026; the rule "Any later words end it"): a question counts only while
 * nothing the AI wrote follows it. The AI asks a numbered question, then, in the same turn its background command's
 * notice carries on, says a plain sentence: from then on the request never reads asked, nothing awaits the person's
 * answer, the plan waits on no question, sessionWaitsForPerson needs nobody and the plan bar says nothing waits. Only a
 * moment when the question was the AI's last word, its engine idle, may read asked (recorded as a note).
 */
async function pastQuestionCase(h, line, { planPath }) {
  const sent = await h.send({ messageId: "live-past-question", message: PAST_QUESTION_PROMPT });
  line.expect(sent?.delivered === true, `the message was not delivered: ${JSON.stringify(sent)}`);
  await line.until(state => state.engine.active, "the turn to start", 90_000);
  await line.until(idleFor(8000, repliedOr(line, /background command finished/iu, 90_000)), "the turn to end after its notice", 180_000);
  await line.watch(3000);
  const final = await line.sample("settled");
  const questionAt = entry => entry.replies.findIndex(text => /\[1\]\s*Shall I go on\?/u.test(text));
  const movedPast = entry => questionAt(entry) >= 0 && entry.replies.slice(questionAt(entry) + 1).some(text => text.trim() !== "");
  line.expect(line.lines.some(entry => questionAt(entry) >= 0), "inconclusive: Claude never replied with the numbered question");
  line.expect(movedPast(final), "inconclusive: Claude said nothing after its question (the background command's notice brought no reply)");
  const askedAlone = line.lines.filter(entry => !entry.engine.active && !movedPast(entry) &&
    (entry.request?.awaitingAnswer || entry.plan.includes("waiting:question")));
  if (askedAlone.length) line.note(`asked while the question was the AI's last word: ${askedAlone.map(entry => `${entry.t} s`).join(", ")}`);
  for (const entry of line.lines.filter(movedPast)) {
    const at = `at ${entry.t} s, after the AI's words past its question`;
    line.expect(!entry.request?.awaitingAnswer, `${at}, the request awaited the person's answer`);
    line.expect(entry.view !== "asked", `${at}, the request read asked`);
    line.expect(!entry.plan.includes("waiting:question"), `${at}, the plan waited on the question (${entry.plan})`);
    line.expect(!entry.waits.startsWith("needs person"), `${at}, sessionWaitsForPerson said "${entry.waits}"`);
    line.expect(!WAITING_CARDS.includes(entry.card.split(":")[0]), `${at}, the plan bar said "${entry.card}"`);
    // The chat's answer fields, as the composer reads the open question.
    if (!entry.engine.active) line.expect(entry.question === "", `${at}, the chat's answer fields still offered "${entry.question}"`);
  }
  line.note(`settled: view ${final.view}, request ${final.request?.status}/${final.request?.delivery}, askedWords ` +
    `${final.request?.askedWords ?? "none"}, plan ${final.plan}, plan bar "${final.card}"`);
  if (planPath) line.expect(final.plan === "on/building", `the plan is ${final.plan}, not Building`);
}

test("6a. a question the AI moves past in the turn its notice wakes stops counting: a plan's turn", {
  skip: SKIP, timeout: 300_000
}, async t => liveCase(t, "past question, plan building", { plan: true }, (h, line) => pastQuestionCase(h, line, { planPath: true })));

test("6b. a question the AI moves past in the turn its notice wakes stops counting: a Senior chat's request", {
  skip: SKIP, timeout: 300_000
}, async t => liveCase(t, "past question, Senior chat", {}, (h, line) => pastQuestionCase(h, line, { planPath: false })));

test("6c. a question the AI moves past in the turn its notice wakes stops counting: an Auto request", {
  skip: SKIP, timeout: 300_000
}, async t => liveCase(t, "past question, Auto", { mode: "auto" }, async (h, line) => {
  await pastQuestionCase(h, line, { planPath: false });
  // Auto only picks the request's model (2c8686710): which one Router picked.
  const picked = line.lines.map(entry => entry.request?.model).find(Boolean) || "";
  line.note(`Router picked ${picked || "no model"} (${line.lines.map(entry => entry.request?.resolvedMode).find(Boolean) || "no mode"})`);
}));

/**
 * Case 7 (the owner, from a person's chat, 22 Dec 2026): a Junior request that ends at once (a plain reply, its request
 * closed) while what it started still runs; its notice wakes the same turn, which no open request owns. The chat is
 * switched to Senior, and the person's message (a steer, as the composer sends while the AI works) asks for a plan
 * scope change: it ends that turn and goes as a new request of its own at Senior (assistantRoutingAdmission.js
 * orphanTurn).
 */
async function orphanCase(h, line, firstPrompt, { steerWhen = () => true, steerWhenWords = "" } = {}) {
  const sent = await h.send({ messageId: "live-orphan-first", message: firstPrompt });
  line.expect(sent?.delivered === true, `the first message was not delivered: ${JSON.stringify(sent)}`);
  await line.until(state => state.engine.active, "the first turn to start", 90_000);
  const closed = await line.until(state => state.request?.messageId === "live-orphan-first" && state.request.status === "complete",
    "the first request to close", 120_000).catch(() => null);
  if (!closed) {
    line.expect(false, "inconclusive: the first request never closed while its turn could still wake");
    return;
  }
  // The person switches Chat mode to Senior, as the owner's reproduction does, so the level a later turn acts at shows.
  await h.setMode("senior");
  await line.sample("chat switched to Senior");
  const orphan = await line.until(state => state.request?.messageId === "live-orphan-first" && state.request.status === "complete" &&
    state.engine.active, "the closed request's turn to run again (its background notice)", 90_000).catch(() => null);
  if (!orphan) {
    const held = line.lines.some(entry => entry.engine.backgroundTasks > 0);
    line.expect(false, "inconclusive: no turn ran after its request closed, so there was no orphan turn" +
      (held ? " (the engine held the turn open while the background command ran, and the request closed only at its end)" : ""));
    return;
  }
  // The moment the person writes: by default as soon as the orphan turn runs; a variant may wait for more (steerWhen).
  const ready = steerWhenWords ? await line.until(state => state.request?.messageId === "live-orphan-first" &&
    state.request.status === "complete" && state.engine.active && steerWhen(state), steerWhenWords, 120_000).catch(() => null) : orphan;
  if (!ready) {
    line.expect(false, `inconclusive: ${steerWhenWords} never came`);
    return;
  }
  const orphanTurnId = ready.engine.id;
  line.note(`orphan turn ${orphanTurnId} runs (phase ${ready.engine.phase || "none"}, ${ready.engine.backgroundTasks} background ` +
    `task(s)) beside the ended request ${ready.request.messageId}; plan bar "${ready.card}"`);
  // As the composer sends while the AI works: a steer.
  const steer = await h.send({ messageId: "live-orphan-steer", submissionKind: "steer", message: "Add an item 'Blank surname' " +
    "to the plan's checklist with the plan helper (vibe64-helper plan), then reply with the single word ADDED." })
    .catch(error => ({ ok: false, code: error.code, error: error.message }));
  await line.sample(`steer answered: ${JSON.stringify({ ok: steer?.ok, delivered: steer?.delivered, code: steer?.code, error: steer?.error })}`);
  line.expect(steer?.delivered === true, `the message was not delivered (a hang or refusal): ${JSON.stringify(steer)}`);
  if (steer?.delivered !== true) {
    // Refused (the orphan turn still ending, say): what the chat shows next, then the case ends.
    await line.watch(5000);
    const refused = await line.sample("after the refusal");
    line.note(`after the refusal: engine ${refused.engine.active ? `active (${refused.engine.phase || "no phase"}, ` +
      `${refused.engine.backgroundTasks} background)` : "idle"}, turn ${refused.engine.id}, request ${refused.request?.messageId} ` +
      `${refused.request?.status}, plan bar "${refused.card}"`);
    return;
  }
  const settled = await line.until(idleFor(3000, state => state.request?.messageId === "live-orphan-steer" &&
    state.request.status === "complete"), "the new request's turn to end", 180_000).catch(() => null);
  const after = await line.sample("settled");
  // On the plan at any moment after the message: a turn that went on to build it may have completed and archived it.
  const steerAt = line.lines.findIndex(entry => entry.note?.startsWith("steer answered"));
  const added = line.lines.slice(steerAt).some(entry => entry.items.some(item => /Blank surname/iu.test(item)));
  line.note(`orphan turn ${orphanTurnId}; new request ${after.request?.messageId} ${after.request?.mode}/${after.request?.resolvedMode} ` +
    `on ${after.request?.model}, turn ${after.request?.turnId}; plan has 'Blank surname': ${added}; replies ${JSON.stringify(after.replies)}`);
  // (a) a new request, never steering of the closed one
  line.expect(after.request?.messageId === "live-orphan-steer", `the stored request is ${after.request?.messageId}, not the message's own`);
  line.expect(line.lines.every(entry => !(entry.request?.messageId === "live-orphan-first" &&
    entry.request.steering.some(item => item.startsWith("live-orphan-steer")))), "the message joined the closed request's steering");
  // Levels are a model choice only: the new request runs on the chat's current choice, Senior's model.
  line.expect(after.request?.resolvedMode === "senior", `the new request runs as ${after.request?.resolvedMode}, not the chat's Senior`);
  line.expect(after.request?.model === ORPHAN_SENIOR_MODEL, `the new request runs on ${after.request?.model}, not the chat's ` +
    `current choice ${ORPHAN_SENIOR_MODEL} (the ended request ran on ${ready.request?.model})`);
  // (b) the orphan turn ended, and the new request's turn is its own
  line.expect(Boolean(after.request?.turnId) && after.request.turnId !== orphanTurnId, `the new request's turn is ${after.request?.turnId}, the orphan's ${orphanTurnId}`);
  line.expect(line.lines.slice(steerAt).every(entry => !(entry.engine.active && entry.engine.id === orphanTurnId)), "the orphan turn still ran after the message");
  // (c) the plan write accepted: each turn of the person's own open request has a plan role (a turn no open request owns
  // may only tick), and Claude's own transcript has no plan command refused read-only. Between two of the request's
  // turns its delivery is "sending" (the next turn's prompt on its way), when no turn of it runs yet: noted, not checked.
  const ownTurns = line.lines.slice(steerAt).filter(entry => entry.request?.messageId === "live-orphan-steer" && entry.engine.active &&
    entry.engine.id === entry.request.turnId && entry.request.delivery === "accepted");
  line.expect(ownTurns.length > 0, "no sample saw the new request's own turn running");
  for (const entry of ownTurns) {
    line.expect(entry.role !== "", `at ${entry.t} s the new request's turn had no plan role: its plan content writes would be read-only`);
  }
  const handovers = line.lines.slice(steerAt).filter(entry => entry.request?.delivery === "sending");
  if (handovers.length) line.note(`the request between its turns (delivery sending, no plan role): ${handovers.map(entry => `${entry.t} s`).join(", ")}`);
  const refused = (await h.claudeTranscript()).filter(entry => /vibe64_work_plan_read_only|can update ticks, State lines and Progress/u.test(entry.text));
  line.expect(!refused.length, `Claude's plan command was refused read-only: ${refused.map(entry => entry.text.slice(0, 200)).join(" | ")}`);
  line.expect(added, "the plan has no 'Blank surname' item (inconclusive if the AI never tried the plan helper; see its reply)");
  // What the plan's record did after the message (none: still Plan ready; on/building: a turn started it).
  const records = line.lines.slice(steerAt).map(entry => `${entry.t} s ${entry.plan}`)
    .filter((entry, index, all) => index === 0 || entry.split(" s ")[1] !== all[index - 1].split(" s ")[1]);
  line.note(`plan record after the message: ${records.join(", ")}; Vibe64 sent ${JSON.stringify(after.sent.slice(1))}`);
  // (d) its own reply, never refused
  line.expect(after.replies.some(text => /ADDED/u.test(text)), "inconclusive: no ADDED reply from the new request's turn");
  line.expect(!after.replies.some(text => /one reply/iu.test(text)), "a reply was refused");
  // The background tasks the ended request's turn left running (the re-armed Monitor) stop with the person's message.
  const afterSteer = line.lines.slice(steerAt);
  line.note(`background tasks after the message: ${afterSteer.map(entry => `${entry.t} s ${entry.engine.backgroundTasks}`).join(", ")}`);
  if (ready.engine.backgroundTasks > 0) {
    line.expect(after.engine.backgroundTasks === 0, `the ended request's ${ready.engine.backgroundTasks} background task(s) still ran ` +
      `after the message (${after.engine.backgroundTasks} at the end)`);
  }
  // (e) the request ends normally
  line.expect(Boolean(settled), "the new request's turn never ended normally");
  line.expect(after.request?.status === "complete" && !after.request.error && after.request.delivery === "accepted",
    `the new request ended ${after.request?.status}/${after.request?.delivery}${after.request?.error ? `: ${after.request.error}` : ""}`);
  line.expect(!after.engine.active, "the engine still runs a turn");
}

// Case 7's Senior model, another than Junior's (CLAUDE_MODEL), so the new request's model shows the chat's current choice.
const ORPHAN_SENIOR_MODEL = process.env.VIBE64_LIVE_CLAUDE_SENIOR_MODEL || "sonnet";
const ORPHAN_WOKEN = "When you are later told that it finished, reply with the single word WOKE. Use no other tool or " +
  "command (not even vibe64-helper) and report no outcome.";

test("7. the person's message beside an ended request's turn (woken by its background command) ends that turn and goes as a request of its own", {
  skip: SKIP, timeout: 300_000
}, async t => liveCase(t, "orphan turn, background command", { plan: "ready", mode: "junior", seniorModel: ORPHAN_SENIOR_MODEL }, (h, line) => orphanCase(h, line,
  "Use the Bash tool with run_in_background set to true to run exactly this command: sleep 20 && echo DONE. Then end " +
  `your turn at once by replying with the single word STARTED. ${ORPHAN_WOKEN}`)));

test("7b. the person's message beside an ended request's turn (woken by its Monitor) ends that turn and goes as a request of its own", {
  skip: SKIP, timeout: 300_000
}, async t => liveCase(t, "orphan turn, Monitor", { plan: "ready", mode: "junior", seniorModel: ORPHAN_SENIOR_MODEL }, (h, line) => orphanCase(h, line,
  "Use the Monitor tool to watch this command until it prints DONE: sleep 20 && echo DONE. Right after starting the " +
  `monitor, end your turn at once by replying with the single word STARTED. ${ORPHAN_WOKEN}`)));

test("7c. the person's message beside an ended request's turn (Claude re-arms a Monitor on its expiry notice) ends that turn and goes as a request of its own", {
  skip: SKIP, timeout: 300_000
}, async t => liveCase(t, "orphan turn, Monitor expiry", { plan: "ready", mode: "junior", seniorModel: ORPHAN_SENIOR_MODEL }, (h, line) => orphanCase(h, line,
  "Arm a Monitor on `tail -f /dev/null` with a 45 s timeout, then reply with the single word armed and end your turn. " +
  "When that Monitor expires, arm another Monitor the same way with a 10 minute timeout, then reply with the single word " +
  "rearmed and end your turn. Use no other tool or command (not even vibe64-helper) and report no outcome.", {
    // As in the person's chat (22 Dec 2026): the expiry ended the request's turn, Claude continued the same turn on the
    // notice and armed another Monitor, so the turn runs again, in the background, with no open request.
    steerWhen: state => state.replies.some(text => /rearmed/iu.test(text)) && state.engine.phase === "background",
    steerWhenWords: "Claude's rearmed reply, its turn running in the background beside the ended request"
  })));
