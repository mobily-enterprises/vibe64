import { codexHistoryAdapterFixture } from "../fixtures/codexHistoryAdapterFixture.js";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import os from "node:os";
import path from "node:path";
import test from "../fixtures/codexNativeNetwork.js";

import { silentLogger } from "@jskit-ai/kernel/server/runtime/logger";
import { createService as createAccountsService } from "../../packages/vibe64-accounts/src/server/service.js";
import { createAccountsRuntime } from "../../packages/vibe64-accounts/src/server/accountsRuntime.js";
import { createCodexTerminalController } from "../fixtures/codexMainConversation.js";
import { createCodexAppServerAgentProvider } from "../fixtures/codexAppServerAgentProvider.js";
import { createVibe64SessionStore } from "../../packages/vibe64-runtime/src/server/sessionStore.js";
import { describeProcessGroupMembers, processGroupMembersLeftRunning } from "../fixtures/processGroupMembers.js";

const version = spawnSync("codex", ["--version"], { encoding: "utf8", timeout: 5_000 });

test("native account logout and credential restoration drain old processes and continue one thread", {
  skip: version.status !== 0
    ? "Codex CLI is not installed: no declared run covers this native proof on a test machine (the test machines have no Codex); " +
      "run it where `codex` is installed with `cd public && node tooling/run-server-tests.mjs tests/server/codexAccountHandover.native.test.js`"
    : false,
  timeout: 60_000
}, async (t) => {
  // The Codex runtime's names take the server's own namespace (codexAppServerRuntimeIdentityScope reads process.env),
  // as codexCuratedProviders.native gives it.
  const previousNamespace = process.env.VIBE64_RUNTIME_NAMESPACE;
  process.env.VIBE64_RUNTIME_NAMESPACE = "native-handover";
  t.after(() => { if (previousNamespace === undefined) delete process.env.VIBE64_RUNTIME_NAMESPACE; else process.env.VIBE64_RUNTIME_NAMESPACE = previousNamespace; });
  const root = await mkdtemp(path.join(os.tmpdir(), "v64-auth-"));
  const children = [];
  let api = null, controller = null;
  // Registered before the first step that can fail, so a setup failure still closes what the test started and removes
  // its folder.
  t.after(async () => {
    await controller?.invalidateAppServerRuntimes({ reason: "server-shutdown" });
    for (const child of children) {
      if (child.exitCode === null && child.signalCode === null) {
        try { process.kill(-child.pid, "SIGKILL"); } catch (error) { if (error.code !== "ESRCH") throw error; }
      }
    }
    if (api?.listening) {
      api.closeAllConnections();
      await new Promise((resolve) => api.close(resolve));
    }
    await rm(root, { recursive: true, force: true });
  });
  const toolHome = path.join(root, "home");
  const codexHome = path.join(toolHome, ".codex");
  const systemRoot = path.join(root, "system");
  const source = path.join(root, "managed", "sessions", "active", "session-1", "source");
  await Promise.all([mkdir(codexHome, { recursive: true }), mkdir(source, { recursive: true })]);
  assert.equal(spawnSync("git", ["init", "--quiet", source]).status, 0);
  const credentialPath = path.join(codexHome, "auth.json");
  const nativeEnv = { PATH: process.env.PATH, HOME: toolHome, CODEX_HOME: codexHome, RUST_LOG: "error" };
  // What the accounts service and runtime get as the server's environment: this test's own homes and names, never the shell's.
  const accountsEnv = { ...nativeEnv, VIBE64_AGENT_RUNTIME_DIR: path.join(root, "agents"), VIBE64_RUNTIME_NAMESPACE: "native-handover" };
  const requests = [];
  const credentials = new Map();
  const providers = [];
  let stderr = "";
  api = createServer(async (request, response) => {
    for await (const chunk of request) void chunk;
    if (!request.url.endsWith("/responses")) {
      response.writeHead(404).end();
      return;
    }
    requests.push(request.headers.authorization);
    const id = requests.length;
    const item = {
      id: `message-${id}`, type: "message", role: "assistant", status: "completed",
      content: [{ type: "output_text", text: `HANDOVER_OK_${id}`, annotations: [] }]
    };
    const result = {
      id: `response-${id}`, object: "response", created_at: 1_788_797_000, status: "completed",
      output: [item], usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 }
    };
    response.writeHead(200, { "content-type": "text/event-stream" });
    for (const event of [
      { type: "response.created", response: { ...result, status: "in_progress", output: [] } },
      { type: "response.output_item.added", output_index: 0, item: { ...item, status: "in_progress", content: [] } },
      { type: "response.output_text.delta", item_id: item.id, output_index: 0, content_index: 0, delta: `HANDOVER_OK_${id}` },
      { type: "response.output_item.done", output_index: 0, item },
      { type: "response.completed", response: result }
    ]) response.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
    response.end();
  });
  await new Promise((resolve) => api.listen(0, "127.0.0.1", resolve));
  const adapterOptions = await codexHistoryAdapterFixture(root, `http://127.0.0.1:${api.address().port}`);
  await writeFile(path.join(codexHome, "config.toml"), [
    'model_provider = "handover"',
    'model = "gpt-5.6-luna"',
    'cli_auth_credentials_store = "file"',
    'check_for_update_on_startup = false',
    '[model_providers.handover]',
    'name = "Local handover test"',
    `base_url = "http://127.0.0.1:${api.address().port}/v1"`,
    'wire_api = "responses"',
    'requires_openai_auth = true',
    'supports_websockets = false'
  ].join("\n"));
  const session = {
    sessionId: "session-1", status: "active", sourceReady: true,
    metadata: { source_kind: "session_clone", source_path: source, source_path_authority: "managed_session_source" }
  };
  const store = createVibe64SessionStore({
    projectContextRoot: source,
    projectRuntimeRoot: path.join(root, "project-state")
  });
  await store.createSession({ sessionId: session.sessionId, metadata: session.metadata, runtimeKind: "genesis" });
  const project = {
    createSessionStore: () => store,
    createRuntime: () => ({
      getSession: async () => session,
      getSessionWithoutSource(sessionId) { return this.getSession(sessionId); },
      projectContextRoot: source,
      stateRoot: path.join(root, "project-state")
    }),
    createRuntimeWithoutSource(options) { return this.createRuntime(options); },
    projectInspectionEnvironment: async () => ({}),
    currentTargetRoot: () => source
  };
  // Only the host command transport is replaced: runtime ownership, process
  // identity checks, account transitions and JSON-RPC use production code.
  async function commandRunner(request) {
    const commandEnv = { ...request.baseEnv, ...nativeEnv, NODE_OPTIONS: adapterOptions };
    if (request.mode === "capture") {
      const result = spawnSync("codex", request.args, {
        cwd: request.cwd, env: commandEnv, encoding: "utf8", timeout: 10_000
      });
      return { ok: result.status === 0, exitCode: result.status, output: `${result.stdout || ""}${result.stderr || ""}` };
    }
    const child = spawn(request.command, request.args, {
      cwd: request.cwd, env: commandEnv, detached: true, stdio: ["ignore", "ignore", "pipe"]
    });
    children.push(child);
    child.stderr.on("data", (chunk) => { stderr = (stderr + chunk).slice(-8_000); });
    return { ok: true, pid: child.pid, execution: { id: `native-${child.pid}` } };
  }
  controller = createCodexTerminalController({
    codexToolHomeSource: toolHome,
    codexAppServerProviderOptions: { systemRoot },
    env: { VIBE64_AGENT_RUNTIME_DIR: path.join(root, "agents"), VIBE64_RUNTIME_NAMESPACE: "native-handover" },
    project,
    codexAppServerProviderFactory(options) {
      const provider = createCodexAppServerAgentProvider({ ...options, codexCommand: "codex", commandRunner });
      providers.push(provider);
      return provider;
    }
  });
  const accounts = createAccountsService({
    env: accountsEnv,
    // Each sign-in, logout or key change is logged once it settles (accountChangeLog.js).
    logger: silentLogger,
    publishAccountChanged: async () => null,
    publishAuthSessionChanged: async () => null,
    accountRuntime: createAccountsRuntime({ env: accountsEnv, daemonHome: toolHome, systemRoot }),
    project,
    invalidateAgentRuntimes: (input) => controller.invalidateAppServerRuntimes(input),
    runHostToolCommand: async (args) => {
      const result = spawnSync("codex", args.slice(1), { env: nativeEnv, encoding: "utf8", timeout: 10_000 });
      return { ok: result.status === 0, output: `${result.stdout || ""}${result.stderr || ""}` };
    }
  });
  // Nothing of a stopped process group runs on. Its leader may have exited and still wait for this process, its
  // parent, to reap it on a later turn: a member that has exited holds nothing, as the stop counts it. One still
  // finishing its exit is followed to its end (processGroupMembersLeftRunning says why).
  async function assertDrained(child) {
    const left = await processGroupMembersLeftRunning(child.pid);
    assert.deepEqual(left, [], `process group ${child.pid} has members still running: ${describeProcessGroupMembers(left)}`);
  }
  t.diagnostic(version.stdout.trim());
  let threadId = "";
  let previousSignature = "";
  const submittedTurnIds = [];
  for (const [index, key] of ["fixture-account-a", "fixture-account-b", "fixture-account-a"].entries()) {
    if (index > 0) {
      const loggedOut = await accounts.logout({ accountId: "codex" });
      assert.equal(loggedOut.ok, true, JSON.stringify(loggedOut));
      assert.equal(loggedOut.account.connected, false);
      await assert.rejects(readFile(credentialPath), { code: "ENOENT" });
      for (const child of children) await assertDrained(child);
    }
    if (credentials.has(key)) {
      await writeFile(credentialPath, credentials.get(key), { mode: 0o600 });
    } else {
      const login = spawnSync("codex", ["login", "--with-api-key"], {
        env: nativeEnv, encoding: "utf8", input: key, timeout: 10_000
      });
      assert.equal(login.status, 0, login.stderr);
      credentials.set(key, await readFile(credentialPath));
    }
    const loggedIn = await accounts.getCodexStatus();
    assert.equal(loggedIn.ok, true, JSON.stringify(loggedIn));
    assert.equal(loggedIn.account.connected, true, JSON.stringify(loggedIn));
    const beforeCatalog = children.length;
    await Promise.all([controller.modelCatalog(), controller.modelCatalog()]);
    assert.equal(children.length, beforeCatalog + 1, "one catalog probe per login");
    for (const child of children) await assertDrained(child);
    const description = await controller.describeProvider(session.sessionId);
    assert.notEqual(description.accountIdentitySignature, previousSignature);
    previousSignature = description.accountIdentitySignature;
    const provider = providers.at(-1);
    if (!threadId) {
      threadId = (await provider.startThread({
        cwd: source, model: "gpt-5.6-luna", approvalPolicy: "never", sandbox: "read-only", historyMode: "paginated"
      })).id;
    } else {
      assert.equal((await provider.resumeThread(threadId, { cwd: source })).id, threadId);
    }
    let timer;
    let unsubscribe = () => {};
    const completed = new Promise((resolve, reject) => {
      timer = setTimeout(() => reject(new Error(`Turn timed out: ${stderr}`)), 10_000);
      unsubscribe = provider.subscribe((event) => {
        if (event.method === "turn/completed" && event.params.threadId === threadId) resolve(event.params.turn);
      });
    });
    // Observed from here on, so a send that throws leaves no unhandled rejection; the timer and the subscription end on any exit.
    completed.catch(() => {});
    let sent;
    let turn;
    try {
      sent = await provider.sendTurn(threadId, [`Reply HANDOVER_OK_${index + 1}`], {
        cwd: source, model: "gpt-5.6-luna", approvalPolicy: "never", sandboxPolicy: { type: "readOnly" },
        clientUserMessageId: `handover-${index}`
      });
      turn = await completed;
    } finally {
      clearTimeout(timer);
      unsubscribe();
    }
    assert.equal(turn.id, sent.id);
    assert.equal(turn.status, "completed", JSON.stringify(turn));
    submittedTurnIds.push(sent.id);
    assert.equal(requests.at(-1), `Bearer ${key}`);
    assert.equal(requests.length, index + 1, "no duplicate delivery during handover");
    const history = await provider.listThreadTurns(threadId, { limit: 10, itemsView: "full" });
    // Instruction revisions can add context-only records. Every submitted turn
    // must survive exactly once; the request count above rules out model replay.
    assert.deepEqual(history.data.filter(({ id }) => submittedTurnIds.includes(id)).map(({ id }) => id).sort(),
      [...submittedTurnIds].sort());
    assert.match(JSON.stringify(history.data[0].items), /HANDOVER_OK/u);
  }
  const stopped = await controller.invalidateAppServerRuntimes({ reason: "server-shutdown" });
  assert.equal(stopped.ok, true, JSON.stringify(stopped));
  for (const child of children) await assertDrained(child);
  t.diagnostic(`Three credential restorations, two logouts, ${children.length} native processes verified drained, one continued thread.`);
});
