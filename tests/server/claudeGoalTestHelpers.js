import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { createActionCatalogue } from "@jskit-ai/kernel/server/actions";
import { AppError } from "@jskit-ai/kernel/server/runtime";
import { createVibe64SessionStore } from "@local/vibe64-runtime/server/sessionStore";
import { createAssistantRoutingStore } from "@local/vibe64-core/server/assistantRoutingStore";
import { registerVibe64ActionContext, createVibe64ActionPolicy } from "@local/vibe64-core/server/actionContext";
import { runWithProjectRequestContext } from "@local/vibe64-core/server/projectRequestContext";
import { configureStudioProjectContext } from "@local/vibe64-core/server/studioProjectContext";
import { defineVibe64AssistantSelection } from "../../packages/vibe64-runtime/src/shared/assistantSelection.js";
import { createService as createTerminalService } from "../../packages/vibe64-terminals/src/server/service.js";
import { createTerminalActions } from "../../packages/vibe64-terminals/src/server/terminalActions.js";
import { ACTION_READ_CONVERSATION_CONTEXT, ACTION_SEND_AGENT_MESSAGE, createSessionActions } from "../../packages/vibe64-sessions/src/server/sessionActions.js";
import { terminalsServiceCollaborators } from "../fixtures/terminalsServiceCollaborators.js";
import { createSessionsService as createSessionService, withMainChatOperations } from "./vibe64SessionsTestHelpers.js";

// The server configures the Studio project context before any feature reads it.
configureStudioProjectContext({ env: process.env });

const PROJECT_SLUG = "claude-goal-restart";

// The goal tests use this harness in four files (claudeGoalRestart, claudeGoalRestartControls,
// claudeGoalUsageLimit and claudeMainApplicationTools), which the suite runs at once within the machine's
// test budget. Their ten tests were one file: one after another they took 50
// to 95 s on a busy test host, past the 60 s file budget, while the file's
// process spent three quarters of that waiting on the processes each terminal
// starts. Run at once inside that file, they slowed every step past the usage
// limit tests' 3 s reset window, so within each file they still run in turn.
// claudeGoalAccountSet, plannedRestartResume (the only user of plannedRestart and noticeFile) and
// turnResumeAfterKill use it too, the last through fixtures/turnResumeServer.mjs, a server process that
// serves the harness's root (root) until the test kills it.

/**
 * One Main chat session served by the real terminals service, manager, Claude
 * owner, managed process transport and session store. Only Claude's inference
 * is synthetic: a /goal command, or a message asking Claude to keep working,
 * keeps its turn working until the process stops, as a goal or a long turn
 * Claude is still working on does; any other message completes. A message
 * naming APP-TOOLS has Claude search the application's actions first (a
 * long turn's once Vibe64 continues it), and with REPORT-CONTINUE it then
 * reports a workflow outcome through the plan helper's socket: continue, or
 * wait when its previous outcome was that continue.
 * @param {{ after: (callback: () => unknown) => void }} t
 * @param {{ root?: string, plannedRestart?: boolean }} [options] root: the folder of a harness another process set
 *   up, which this one serves too (as a server later killed mid-turn); the harness that made it removes it.
 *   plannedRestart: the server reads a host's planned restart notice from `noticeFile`, as a host that gives one.
 */
async function goalHarness(t, { root: sharedRoot = "", plannedRestart = false } = {}) {
  const root = sharedRoot || await mkdtemp(path.join(os.tmpdir(), "v64-claude-goal-restart-"));
  const noticeFile = path.join(root, "planned-restart-notice.json");
  const command = path.join(root, "claude.cjs");
  const tracePath = path.join(root, "claude-trace.jsonl");
  const trace = async () => {
    try {
      const text = await readFile(tracePath, "utf8");
      return text.slice(0, text.lastIndexOf("\n") + 1).split("\n").filter(Boolean).map(JSON.parse);
    } catch (error) { if (error.code === "ENOENT") return []; throw error; }
  };
  let service;
  t.after(async () => {
    try { await service?.close(); }
    finally {
      // A synthetic Claude still running (one a killed server left, say) is stopped by its own pid, as its trace records it.
      for (const { pid } of await trace().catch(() => [])) {
        const cmdline = Number.isInteger(pid) ? await readFile(`/proc/${pid}/cmdline`, "utf8").catch(() => "") : "";
        if (cmdline.split("\0").includes(command)) {
          try { process.kill(pid, "SIGKILL"); } catch { /* It has exited since. */ }
        }
      }
      if (!sharedRoot) await rm(root, { recursive: true, force: true });
    }
  });
  const workdir = path.join(root, "sessions", "active", "test", "source");
  const selection = { engineId: "claude", agentId: "claude", modelId: "sonnet", modelProviderId: "anthropic",
    variantId: "high", catalogRevision: `sha256:${"a".repeat(64)}` };
  const store = createVibe64SessionStore({ projectContextRoot: root, projectRuntimeRoot: path.join(root, "runtime") });
  if (!await stat(workdir).then(() => true, () => false)) {
    await mkdir(workdir, { recursive: true });
    const git = (...args) => execFileSync("git", args, { cwd: workdir, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
    git("init", "--initial-branch=main");
    git("-c", "user.name=Test", "-c", "user.email=test@example.test", "commit", "--allow-empty", "-m", "Initial");
    await store.createSession({ sessionId: "test", runtimeKind: "genesis", metadata: { source_kind: "session_clone",
      source_path_authority: "managed_session_source", source_path: workdir, assistant_selection: JSON.stringify(selection),
      label: "Goal restart" } });
  }
  const runtime = { stateRoot: path.join(root, "runtime"), projectContextRoot: root, store,
    getSession: id => store.readSession(id), getSessionWithoutSource(sessionId) { return this.getSession(sessionId); },
    getSessionChange(sessionId) { return this.getSession(sessionId); },
    listSessions: async () => [await store.readSession("test")],
    renderPrompt: async (_id, input) => ({ prompt: `Context: ${input.request}` }) };
  const project = {
    readCurrentProject: async () => ({ path: root, projectContextRoot: root, sourceRoot: workdir, slug: PROJECT_SLUG }),
    createRuntime: () => runtime,
    createRuntimeWithoutSource(options) { return this.createRuntime(options); },
    createSessionStore: () => store,
    currentServiceDataRoot: () => path.join(root, "service-data"),
    currentTargetRoot: () => root,
    listProjects: async () => ({ ok: true, projects: [{ slug: PROJECT_SLUG, runtime: { open: true } }] }),
    projectInspectionEnvironment: async () => ({ VIBE64_RUNTIME_NAMESPACE: "test", VIBE64_WORKSPACE: "test" }),
    projectExecutionEnvironment: async () => ({}),
    readEnv: async () => ({ ok: true, records: [] }),
    runInProjectContext: async (_context, operation) => operation(),
    saveEnvUserValues: async () => ({ ok: true })
  };
  // While this file exists, the next Claude that starts exits at once, as one can on a loaded server.
  const failStartPath = path.join(root, "fail-next-start");
  // While this file exists, the next goal command meets the AI account's limit it names: Claude's own
  // API-error message ends the turn at the usage limit (with its reset time) or out of credit.
  const limitPath = path.join(root, "next-goal-limit.json");
  // While this file exists, Claude's account status is the one it holds (another account, or signed out).
  const accountPath = path.join(root, "claude-account.json");
  // Written once the harness has read a goal active: a goal Claude compacts later in its turn compacts then, once.
  const goalReadPath = path.join(root, "goal-read");
  // Claude's sign-in, which JSKIT watches (by its metadata) to read the account's status again: a sign-in rewrites
  // it and a sign-out removes it, as Claude Code does. Until it changes, a status read in this process holds.
  const credentialsPath = path.join(root, "config", ".credentials.json");
  // While this file exists, Claude's next request in a goal's turn is refused as signed out though its sign-in stays,
  // as when Claude's own view of it is stale: AI Accounts still shows the account connected.
  const signInRefusalPath = path.join(root, "next-sign-in-refusal");
  await mkdir(path.dirname(credentialsPath), { recursive: true });
  await writeFile(credentialsPath, "{}");
  await writeFile(command, `#!${process.execPath}
const { createInterface } = require('node:readline');
const { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync } = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const args = process.argv.slice(2);
const emit = value => process.stdout.write(JSON.stringify(value) + '\\n');
const trace = value => appendFileSync(${JSON.stringify(tracePath)}, JSON.stringify(value) + '\\n');
trace({ args, pid: process.pid });
if (args[0] === 'auth') {
  emit(existsSync(${JSON.stringify(accountPath)}) ? JSON.parse(readFileSync(${JSON.stringify(accountPath)}, 'utf8'))
    : { loggedIn: true, authMethod: 'claude.ai', email: 'owner@example.test' });
  process.exit(0);
}
if (existsSync(${JSON.stringify(failStartPath)})) {
  rmSync(${JSON.stringify(failStartPath)});
  process.stderr.write('Claude could not start\\n');
  process.exit(1);
}
const flag = args.includes('--resume') ? '--resume' : '--session-id';
const conversationId = args[args.indexOf(flag) + 1];
const directory = path.join(process.env.CLAUDE_CONFIG_DIR, 'projects', process.cwd().replace(/[^a-zA-Z0-9]/gu, '-'));
mkdirSync(directory, { recursive: true });
const record = value => appendFileSync(path.join(directory, conversationId + '.jsonl'), JSON.stringify(value) + '\\n');
// An application tool call, as Claude makes one through its application MCP server.
const applicationTool = (name, id, input) => {
  emit({ type: 'assistant', uuid: id + '-message', message: { content: [{ type: 'tool_use', id, name: 'mcp__application__' + name, input }] } });
  emit({ type: 'control_request', request_id: id, request: { subtype: 'mcp_message', server_name: 'application',
    message: { jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: input, _meta: { 'claudecode/toolUseId': id } } } } });
};
// The plan helper's request (vibe64-helper plan), on the session command socket the turn was given.
const plan = input => new Promise((resolve, reject) => {
  const control = JSON.parse(process.env.VIBE64_SESSION_RENAME_CONTROL || 'null');
  if (!control) throw new Error('Plan controls are unavailable.');
  const body = JSON.stringify({ ...input, token: control.token, sessionId: control.sessionId, generationId: control.generationId });
  const request = http.request({ socketPath: control.socketPath, method: 'POST', path: '/agent-session-command/plan', timeout: 15000,
    headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) } }, response => {
    let data = '';
    response.setEncoding('utf8');
    response.on('data', chunk => { data += chunk; });
    response.on('end', () => { try { resolve(JSON.parse(data)); } catch (error) { reject(error); } });
  });
  request.on('error', reject);
  request.end(body);
});
// The message each application tool call was made for, by its call id.
const toolTurns = new Map();
// A goal's turn at work, until it ends: signed out meanwhile (its sign-in removed), Claude's next request fails.
let signedOutWatch = null;
createInterface({ input: process.stdin }).on('line', async line => {
  const frame = JSON.parse(line);
  trace({ frame });
  if (frame.type === 'control_request') {
    if (frame.request.subtype === 'initialize') emit({ type: 'system', subtype: 'init', capabilities: ['interrupt_send_now_v1'] });
    emit({ type: 'control_response', response: { subtype: 'success', request_id: frame.request_id,
      response: { models: [{ value: 'sonnet', supportedEffortLevels: ['high'] }] } } });
    if (frame.request.subtype === 'interrupt') {
      clearInterval(signedOutWatch);
      emit({ type: 'result', subtype: 'success', terminal_reason: 'aborted_streaming', result: '' });
    }
    return;
  }
  if (frame.type === 'control_response' && toolTurns.has(frame.response?.request_id)) {
    const id = frame.response.request_id;
    const text = toolTurns.get(id);
    toolTurns.delete(id);
    const receipt = { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: id, content: JSON.stringify(frame.response.response) }] } };
    record(receipt);
    emit(receipt);
    let reply = 'Searched the application actions';
    if (text.includes('REPORT-CONTINUE')) {
      const continued = text.includes('Previous outcome: More work remains');
      try {
        const read = await plan({ operation: 'read' });
        const reported = await plan({ operation: 'outcome', ...read.workflow, ...(continued
          ? { decision: 'wait', explanation: 'Waiting for the person to check the report', waitsFor: 'the person to check the report', progress: false }
          : { decision: 'continue', explanation: 'More work remains', progress: true }) });
        if (reported.ok !== true) reply = 'The outcome was refused: ' + JSON.stringify(reported);
      } catch (error) { reply = 'The outcome failed: ' + error.message; }
    }
    emit({ type: 'result', subtype: 'success', result: reply });
    return;
  }
  if (frame.type !== 'user') return;
  const text = frame.message.content;
  if (text.startsWith('/goal ')) {
    emit(frame);
    const condition = text.slice(6);
    const clear = condition === 'clear';
    const marker = { type: 'attachment', uuid: frame.uuid + '-goal', timestamp: new Date().toISOString(), attachment: {
      type: 'goal_status', condition: clear ? 'All checks pass' : condition, sentinel: true, met: clear } };
    record(marker);
    record({ ...frame, parentUuid: marker.uuid });
    if (clear) {
      emit({ type: 'result', subtype: 'success', local_command: 'goal', user_message_uuid: frame.uuid, result: '' });
      return;
    }
    // A goal whose turn ends with a progress report waits between turns, its checker still armed.
    const report = () => {
      const answer = { type: 'assistant', uuid: frame.uuid + '-report', parentUuid: frame.uuid, timestamp: new Date().toISOString(),
        message: { id: frame.uuid + '-report', role: 'assistant', content: [{ type: 'text', text: 'Progress report' }] } };
      record(answer);
      emit(answer);
      emit({ type: 'result', subtype: 'success', result: 'Progress report' });
    };
    if (existsSync(${JSON.stringify(limitPath)})) {
      const { text: limitText, resetsInMs, ...apiError } = JSON.parse(readFileSync(${JSON.stringify(limitPath)}, 'utf8'));
      rmSync(${JSON.stringify(limitPath)});
      const answer = { type: 'assistant', uuid: frame.uuid + '-limit', parentUuid: frame.uuid, timestamp: new Date().toISOString(),
        isApiErrorMessage: true, ...apiError, ...(Number.isFinite(resetsInMs) ? { apiErrorParams: { rate_limit_info: {
          status: 'rejected', rateLimitType: 'five_hour', resetsAt: Math.floor((Date.now() + resetsInMs) / 1000) } } } : {}),
        message: { id: frame.uuid + '-limit', role: 'assistant', model: '<synthetic>', content: [{ type: 'text', text: limitText }] } };
      record(answer);
      emit(answer);
      emit({ type: 'result', subtype: 'success', is_error: true, result: limitText });
      return;
    }
    // Later in a long turn Claude compacts its context, as its history saves it:
    // the boundary, a summary timestamped before it, and the goal re-attached
    // with a sentinel that no /goal command follows. Later is once the harness
    // has read the goal active (goalReadPath), never a fixed wait.
    if (condition.includes('compacted')) {
      const compacting = setInterval(() => {
        if (!existsSync(${JSON.stringify(goalReadPath)})) return;
        clearInterval(compacting);
        rmSync(${JSON.stringify(goalReadPath)});
        const boundary = { type: 'system', subtype: 'compact_boundary', uuid: frame.uuid + '-boundary', parentUuid: null,
          logicalParentUuid: frame.uuid, timestamp: new Date().toISOString(), compactMetadata: { trigger: 'auto' } };
        record(boundary);
        record({ type: 'user', uuid: frame.uuid + '-summary', parentUuid: boundary.uuid, isCompactSummary: true,
          isVisibleInTranscriptOnly: true, timestamp: new Date(Date.now() - 300).toISOString(),
          message: { role: 'user', content: 'This session is being continued from a previous conversation.' } });
        record({ ...marker, uuid: frame.uuid + '-reattached', parentUuid: frame.uuid + '-summary', timestamp: new Date(Date.now() + 50).toISOString() });
        report();
      }, 10);
      return;
    }
    if (condition.startsWith('Between turns')) {
      report();
      return;
    }
    // Signed out while it works, the turn ends with Claude Code's own answer to a request its account refused.
    clearInterval(signedOutWatch);
    signedOutWatch = setInterval(() => {
      if (existsSync(${JSON.stringify(credentialsPath)}) && !existsSync(${JSON.stringify(signInRefusalPath)})) return;
      clearInterval(signedOutWatch);
      rmSync(${JSON.stringify(signInRefusalPath)}, { force: true });
      const text = 'Invalid API key · Please run /login';
      const answer = { type: 'assistant', uuid: frame.uuid + '-signed-out', parentUuid: frame.uuid, timestamp: new Date().toISOString(),
        isApiErrorMessage: true, error: 'authentication_failed',
        message: { id: frame.uuid + '-signed-out', role: 'assistant', model: '<synthetic>', content: [{ type: 'text', text }] } };
      record(answer);
      emit(answer);
      emit({ type: 'result', subtype: 'success', is_error: true, result: text });
    }, 20);
    emit({ type: 'stream_event', event: { type: 'message_start', message: { id: frame.uuid + '-reply' } } });
    emit({ type: 'stream_event', event: { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } } });
    emit({ type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Working on the goal' } } });
    return;
  }
  record(frame);
  emit(frame);
  // The person's "Keep working on …" keeps a turn going; Vibe64's planned restart note, which says "Keep working:", does not.
  if (text.includes('APP-TOOLS') && (!text.includes('Keep working on') || text.includes('Continue the authorised work'))) {
    toolTurns.set(frame.uuid + '-search', text);
    applicationTool('assistant_action_search', frame.uuid + '-search', {});
    return;
  }
  if (text.includes('Keep working on')) {
    emit({ type: 'stream_event', event: { type: 'message_start', message: { id: frame.uuid + '-reply' } } });
    return;
  }
  emit({ type: 'result', subtype: 'success', result: 'Done' });
});
`, { mode: 0o700 });
  const actions = createActionCatalogue({ policy: createVibe64ActionPolicy({ localhostCheckBypassed: false }) });
  const actor = { username: "goal-owner", uid: 71, role: "owner" };
  let accessRevoked = false;
  let senderRemoved = false;
  const warnings = [];
  // The current server's ended Main chat turns, and those whose follow-up work (the goal's continuation or wait,
  // serviceTurnPublication.js) has ended since: the service announces that end with conversationTurns.settled.
  let mainTurns = { ended: 0, followedUp: 0 };
  const createService = () => {
    const turns = mainTurns = { ended: 0, followedUp: 0 };
    const value = createTerminalService(terminalsServiceCollaborators({ project, actions,
      publishSessionChanged: { agentTerminal: async (_sessionId, payload) => {
        if (payload?.reason === "claude-stream-turn-idle") turns.ended += 1;
      } },
      conversationTurns: { admitted: async () => null, starting: async () => null, settled: async (_sessionId, conversationId) => {
        if (!conversationId) turns.followedUp += 1;
      } },
      logger: { info() {}, warn: record => warnings.push(record), error: record => warnings.push(record) },
      env: { CLAUDE_CONFIG_DIR: path.join(root, "config"), VIBE64_AGENT_RUNTIME_DIR: path.join(root, "agent-runtime"),
        VIBE64_CODEX_ATTACHMENTS_ROOT: path.join(root, "attachments"), VIBE64_CLAUDE_COMMAND: command,
        VIBE64_SYSTEM_ROOT: path.join(root, "system"), VIBE64_RUNTIME_NAMESPACE: "test", VIBE64_WORKSPACE: "test",
        ...(plannedRestart ? { VIBE64_PLANNED_RESTART_NOTICE_FILE: noticeFile } : {}) },
      codexTerminalController: { codexToolHomeRequired: false, codexAppServerProviderOptions: { systemRoot: path.join(root, "system") } }
    }));
    value.configureAssistantRuntime({
      resolveAssistantUser: async user => user?.username === actor.username ? actor : user,
      createActionContext: () => ({ channel: "internal", surface: "app", resolveAssistantUser: async () => {
        if (accessRevoked) throw new AppError(403, "The user who requested this AI task no longer has workspace access.", { code: "vibe64_assistant_actor_unavailable" });
        return actor;
      } }),
      authorizeProjectMessage: async user => {
        if (senderRemoved) throw new AppError(403, "goal-owner can no longer use this project.", { code: "vibe64_project_member_missing" });
        return user?.username === actor.username ? actor : user;
      }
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
  actions.register({ contributorId: "test.claude-goal-restart", domain: "vibe64",
    actions: [...createSessionActions({ sessions: withMainChatOperations(sessions) }), ...createTerminalActions({ terminals })]
      .map(definition => ({ channels: ["api", "automation", "internal"], surfaces: ["app"], ...definition })) });
  const goalProject = (await actions.execute({ actionId: ACTION_READ_CONVERSATION_CONTEXT,
    input: { projectSlug: PROJECT_SLUG, sessionId: "test" }, context: { channel: "internal", surface: "app" } })).project;
  const options = { runtime, vibe64User: actor };
  // Each /goal command that starts or continues a goal (not the clear before a Resume).
  const goalCommands = async () => (await trace()).filter(row => row.frame?.type === "user" &&
    /^\/goal (?!clear$)/u.test(row.frame.message.content)).length;
  const intent = async () => JSON.parse((await store.readSession("test")).metadata.assistant_goal_intent || "null");
  const turnActive = async () => (await service.agentSessionState("test", { ...options, session: await store.readSession("test") })).turn?.active === true;
  async function waitFor(condition, message, timeoutMs = 10_000) {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const value = await condition();
      if (value) return value;
      assert.ok(Date.now() < deadline, typeof message === "function" ? await message() : message);
      await new Promise(resolve => setTimeout(resolve, 10));
    }
  }
  /** Main chat routes what it sends as a Senior request, as the editor does for every new session. */
  async function routeAsSenior() {
    const routed = { ...defineVibe64AssistantSelection(selection), selectionSource: "explicit" };
    await createAssistantRoutingStore({ systemRoot: path.join(root, "system") }).write({
      owner: { senior: routed, junior: routed }, nonOwner: {} }, 0);
    await store.writeMetadataValue("test", "assistant_routing", JSON.stringify({ mode: "senior" }));
  }
  return {
    get service() { return service; },
    root,
    noticeFile,
    /** The project service double the server reads, whose operations a test may replace. */
    project,
    routeAsSenior,
    /** The person sends to Main chat from the editor, as its chat does: through the send action, from their own request. */
    sendAsPerson: input => actions.execute({ actionId: ACTION_SEND_AGENT_MESSAGE,
      input: { projectSlug: PROJECT_SLUG, sessionId: "test", ...input },
      context: { channel: "internal", surface: "app", requestMeta: { request: { headers: {} } } } }),
    /** The assistant host no longer resolves the person, as once their account has been disabled. */
    revokeAccess() { accessRevoked = true; },
    /** The project no longer authorizes the person's messages, as once they have been removed from it. */
    removeSender() { senderRemoved = true; },
    options, store, warnings, actor, goalCommands, intent, turnActive, waitFor, trace,
    /** Whether the follow-up work of every Main chat turn the current server saw end has ended too. */
    mainTurnsFollowedUp: () => mainTurns.ended > 0 && mainTurns.followedUp === mainTurns.ended,
    failNextStart: () => writeFile(failStartPath, ""),
    /**
     * Claude's account from now on, as `claude auth status` reports it: another account, or signed out, which ends a
     * goal's turn at work with Claude Code's own refusal.
     */
    async setAccount(account) {
      await writeFile(accountPath, JSON.stringify(account));
      if (account.loggedIn) await writeFile(credentialsPath, JSON.stringify({ signedIn: account.email }));
      else await rm(credentialsPath, { force: true });
    },
    /** Claude refuses its next request in a goal's turn as signed out, while AI Accounts shows the account connected. */
    refuseSignIn: () => writeFile(signInRefusalPath, ""),
    inProject: operation => runWithProjectRequestContext({ ...goalProject, vibe64User: null }, operation),
    /** The next server; `beforeStart` runs once the server before it has stopped (as a host's step between them). */
    async restart({ graceful = true, beforeStart } = {}) {
      if (graceful) await service.close();
      await beforeStart?.();
      service = createService();
      return service;
    },
    /** While no Claude runs: Claude meets the AI account's limit again, as its history saves it. */
    async appendLimit({ text, resetsInMs, ...apiError }) {
      // Main chat's history: the one whose goal turn met the limit.
      const projects = path.join(root, "config", "projects");
      const histories = [];
      for (const directory of await readdir(projects)) {
        for (const name of await readdir(path.join(projects, directory))) {
          const file = path.join(projects, directory, name);
          if (name.endsWith(".jsonl") && (await readFile(file, "utf8")).includes('"isApiErrorMessage":true')) histories.push(file);
        }
      }
      assert.equal(histories.length, 1, JSON.stringify(histories));
      await writeFile(histories[0], JSON.stringify({ type: "assistant", uuid: `limit-${Date.now()}`,
        timestamp: new Date().toISOString(), isApiErrorMessage: true, ...apiError,
        ...(Number.isFinite(resetsInMs) ? { apiErrorParams: { rate_limit_info: { status: "rejected", rateLimitType: "five_hour",
          resetsAt: Math.floor((Date.now() + resetsInMs) / 1000) } } } : {}),
        message: { role: "assistant", model: "<synthetic>", content: [{ type: "text", text }] } }) + "\n", { flag: "a" });
    },
    /**
     * A goal Main chat started, with Claude still working on it, or between turns once its turn finishes, or
     * with its turn ended at once by the AI account's limit (`limit`: the API error Claude saves).
     */
    async startRunningGoal(objective, { finishes = false, limit = null } = {}) {
      if (limit) await writeFile(limitPath, JSON.stringify(limit));
      const sent = await service.sendAgentMessage("test", { message: "Work", messageId: "before-goal" }, options);
      assert.equal(sent.delivered, true, JSON.stringify(sent));
      await waitFor(async () => !await turnActive(), "the first message completes");
      // A routed Senior goal, as Main chat sets one.
      await routeAsSenior();
      const empty = await service.readCanonicalAgentGoal("test", options);
      assert.equal(empty.goal, null);
      // The finished turn's follow-up work can still hold the write briefly.
      const started = await waitFor(async () => {
        const result = await service.updateCanonicalAgentGoal("test", { ...options, action: "set", objective,
          expectedSegmentId: empty.target.segmentId, messageId: "set-goal" });
        return result?.code === "vibe64_agent_write_mode_busy" ? null : result;
      }, "the goal starts once the first turn's follow-up work ends");
      assert.equal(started.status, "accepted", JSON.stringify(started));
      await waitFor(async () => (await intent())?.pending === null, "the goal's attachment is reconciled");
      if (limit) {
        await waitFor(async () => !await turnActive(), "the goal's turn ends at the account's limit");
        const limited = await service.readCanonicalAgentGoal("test", options);
        assert.equal(limited.goal.status, "usageLimited", JSON.stringify(limited));
        return limited;
      }
      const read = await service.readCanonicalAgentGoal("test", options);
      assert.equal(read.goal.status, "active");
      await writeFile(goalReadPath, "");
      if (finishes) await waitFor(async () => !await turnActive(), "the goal's turn ends with its report");
      else assert.equal(await turnActive(), true, "Claude is still working on the goal");
      return read;
    }
  };
}

export { goalHarness };
