import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { startCodexHistoryAdapter } from "@jskit-ai/assistant-core/testing/native-codex";
import { spawn, spawnSync } from "node:child_process";
import { createServer } from "node:http";
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test, { codexAppServerArguments } from "../fixtures/codexNativeNetwork.js";
import { CodexAppServerJsonRpcClient } from "@jskit-ai/assistant-core/testing/native-codex";
import { createCodexAppServerAgentProvider } from "../fixtures/codexAppServerAgentProvider.js";

// A native test needs a Codex CLI that starts. Public's whole server run (the Stack's verify:public part,
// `npm run test:full`) runs it on any host where `codex` starts under the run's host path guard. A Node-wrapped `codex`
// (the test machines' own) cannot start its native binary under that guard, so on those machines, and wherever it is not
// installed, this proof is covered by no run.
const CODEX_PROBE = spawnSync("codex", ["--version"], { timeout: 5000 });
const NO_CODEX = CODEX_PROBE.status === 0 ? false
  : `Codex CLI ${CODEX_PROBE.error?.code === "ENOENT" ? "is not installed" : "does not start"} on this host: covered by no run here (see the note above)`;

test("native provider switches preserve history without restarting, and cold recovery restores the provider", {
  skip: NO_CODEX
}, async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-provider-switch-"));
  const requests = [];
  let stage = "startup";
  const nativeEvents = [];
  const logs = [];
  let heldRequest = null;
  let rejectContext = false;
  let failCompaction = false;
  let client;
  let observer;
  let nextChild;
  let nextClient;
  let server = null;
  let adapter = null;
  let child = null;
  // Registered before the first step that can fail, so a setup failure still stops what the test started and removes
  // its folder.
  t.after(async () => {
    t.diagnostic(JSON.stringify({ stage, events: nativeEvents.slice(-12), logs: logs.slice(-8),
      routes: requests.slice(-4).map(request => request.route) }));
    heldRequest?.release.resolve();
    observer?.close(); client?.close(); nextClient?.close();
    for (const ownedChild of [child, nextChild].filter(Boolean)) {
      try { process.kill(-ownedChild.pid, "SIGTERM"); } catch (error) { if (error.code !== "ESRCH") throw error; }
      await new Promise((resolve) => ownedChild.exitCode !== null || ownedChild.signalCode !== null ? resolve() : ownedChild.once("exit", resolve));
    }
    await adapter?.close();
    if (server?.listening) { server.closeAllConnections(); await new Promise((resolve) => server.close(resolve)); }
    await rm(root, { recursive: true, force: true });
  });
  server = createServer(async (request, response) => {
    let body = "";
    for await (const chunk of request) body += chunk;
    if (!request.url.endsWith("/responses")) { response.writeHead(404).end(); return; }
    const input = JSON.parse(body);
    requests.push({ route: request.url, authorization: request.headers.authorization, input });
    if (heldRequest) {
      heldRequest.entered.resolve();
      await heldRequest.release.promise;
    }
    if (rejectContext) {
      response.writeHead(400, { "content-type": "application/json" }).end(JSON.stringify({
        error: { code: "context_length_exceeded", message: "Fixture context rejection" }
      }));
      return;
    }
    if (request.url === "/openai/responses" && input.input.some((item) => item.type === "reasoning" && item.content?.length)) {
      response.writeHead(400).end(JSON.stringify({ error: { message: "reasoning.content must be empty" } })); return;
    }
    const foreignProvider = request.url.split("/")[1];
    const metadata = JSON.parse(input.client_metadata?.["x-codex-turn-metadata"] || "{}");
    if (failCompaction && foreignProvider !== "openai") {
      response.writeHead(400, { "content-type": "application/json" }).end(JSON.stringify({
        error: { code: "invalid_request_error", message: "Fixture compaction failure" }
      }));
      return;
    }
    if (!failCompaction && foreignProvider === "openai" && metadata.request_kind === "compaction") {
      const item = { type: "compaction", encrypted_content: `fixture-summary-${requests.length}` };
      const result = { id: `response-${requests.length}`, object: "response", status: "completed", output: [item],
        usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 } };
      response.writeHead(200, { "content-type": "text/event-stream" });
      for (const event of [
        { type: "response.created", response: { ...result, status: "in_progress", output: [] } },
        { type: "response.output_item.done", output_index: 0, item },
        { type: "response.completed", response: result }
      ]) response.write(`data: ${JSON.stringify(event)}\n\n`);
      response.end();
      return;
    }
    const reasoning = foreignProvider !== "openai" ? [{
      id: `reasoning-${requests.length}`, type: "reasoning", summary: [],
      encrypted_content: foreignProvider === "deepseek" ? "deepseek-opaque-state" : null,
      content: [{ type: "reasoning_text", text: `${foreignProvider.toUpperCase()}_REASONING_MARKER: preserve the tool result.` }]
    }] : [];
    const item = { id: `message-${requests.length}`, type: "message", status: "completed", role: "assistant",
      content: [{ type: "output_text", text: "Fixture reply", annotations: [] }] };
    const result = { id: `response-${requests.length}`, object: "response", created_at: 1, status: "completed",
      model: input.model, output: [...reasoning, item], usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 } };
    response.writeHead(200, { "content-type": "text/event-stream" });
    for (const event of [
      { type: "response.created", response: { ...result, status: "in_progress", output: [] } },
      ...reasoning.map((item) => ({ type: "response.output_item.done", output_index: 0, item })),
      { type: "response.output_item.added", output_index: reasoning.length, item: { ...item, status: "in_progress", content: [] } },
      { type: "response.output_text.delta", item_id: item.id, output_index: reasoning.length, content_index: 0, delta: "Fixture reply" },
      { type: "response.output_item.done", output_index: reasoning.length, item },
      { type: "response.completed", response: result }
    ]) response.write(`data: ${JSON.stringify(event)}\n\n`);
    response.end();
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  adapter = await startCodexHistoryAdapter({ token: randomUUID(), fetchImpl: (_url, options) =>
    fetch(`http://127.0.0.1:${server.address().port}/openai/responses`, options) });
  await writeFile(path.join(root, "config.toml"), "check_for_update_on_startup = false\n");
  // Every app-server starts as the product starts it (prepareCodexModelCatalog), with the CLI's own model catalogue:
  // without one, the openai provider's model manager fetches chatgpt.com before each turn and resume.
  const exported = spawnSync("codex", ["debug", "models", "--bundled", "-c", "check_for_update_on_startup=false"], {
    env: { PATH: process.env.PATH, HOME: root, CODEX_HOME: root, LANG: "C.UTF-8" }, encoding: "utf8", timeout: 20_000
  });
  assert.equal(exported.status, 0, exported.stderr);
  await writeFile(path.join(root, "models.json"), exported.stdout);
  const catalog = ["-c", `model_catalog_json=${JSON.stringify(path.join(root, "models.json"))}`];
  const socket = path.join(root, "server.sock");
  child = spawn("codex", codexAppServerArguments(socket, catalog), {
    env: { PATH: process.env.PATH, HOME: root, CODEX_HOME: root, LANG: "C.UTF-8" }, stdio: ["ignore", "ignore", "pipe"], detached: true
  });
  child.stderr.resume();
  const deadline = Date.now() + 10_000;
  while (true) {
    try { await access(socket); break; } catch {
      if (Date.now() > deadline) throw new Error("Native app-server did not create its socket.");
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  }
  async function connect() {
    const connection = new CodexAppServerJsonRpcClient({ endpoint: `unix://${socket}`, requestTimeoutMs: 10_000 });
    await connection.connect();
    await connection.initialize({ clientInfo: { name: "vibe64-routing-test", version: "1" }, capabilities: { experimentalApi: true } });
    return connection;
  }
  client = await connect();
  await client.request("account/login/start", { type: "apiKey", apiKey: "fixture-secret-openai" });
  const environment = { PATH: "/usr/bin:/bin", VIBE64_TEST_CONTROL_GENERATION: "routing-fixture" };
  let settingsProvider = "openai";
  const provider = createCodexAppServerAgentProvider({
    threadEnv: environment, prepareThreadEnvironment: async () => environment,
    logger: { info: (fields) => logs.push(fields), warn: (fields) => logs.push(fields) },
    prepareThreadParams: async (params) => {
      const modelProvider = params.modelProvider || settingsProvider;
      return modelProvider === "openai" ? { ...params, modelProvider } : { ...params, modelProvider, config: { ...params.config,
        [`model_providers.${modelProvider}`]: { name: modelProvider,
          base_url: `http://127.0.0.1:${server.address().port}/${modelProvider}`, wire_api: "responses",
          requires_openai_auth: false, supports_websockets: false, stream_max_retries: 0,
          experimental_bearer_token: `fixture-secret-${modelProvider}` }
      } };
    }
  });
  provider.runtime = { historyAdapterBaseUrl: adapter.baseUrl };
  provider.client = client;
  provider.activeClient = async () => client;
  client.subscribe((event) => {
    nativeEvents.push({ method: event.method, status: event.params?.goal?.status || event.params?.thread?.status,
      ...(event.params?.threadSettings ? { settings: { model: event.params.threadSettings.model,
        effort: event.params.threadSettings.effort, modelProvider: event.params.threadSettings.modelProvider } } : {}) });
    provider.publishNotification(event);
  });
  const settings = (modelProvider) => ({ modelProvider, model: "gpt-6-sol", cwd: root, approvalPolicy: "never", sandbox: "danger-full-access" });
  const { id: threadId } = await provider.startThread(settings("openai"));
  const { id: otherId } = await provider.startThread(settings("openai"));
  function nextTurn(connection) {
    let unsubscribe;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { unsubscribe?.(); reject(new Error("Native turn timed out.")); }, 10_000);
      unsubscribe = connection.subscribe((event) => {
        if (event.method === "turn/completed" && event.params.threadId === threadId) {
          clearTimeout(timer); unsubscribe(); resolve(event.params.turn);
        }
      });
    });
  }
  async function completed(operation) {
    const done = nextTurn(client);
    await operation();
    assert.equal((await done).status, "completed");
  }
  async function send(text) {
    await completed(() => client.request("turn/start", { threadId, model: "gpt-6-sol", input: [{ type: "text", text }] }));
  }
  await send("Remember FIRST_CONTEXT_MARKER.");
  await completed(() => client.request("thread/shellCommand", {
    threadId, command: "printf '%s' \"$VIBE64_TEST_CONTROL_GENERATION\" > preserved.txt", timeoutMs: 2000
  }));
  const switched = await provider.resumeThread(threadId, settings("deepseek"));
  assert.equal(switched.id, threadId);
  assert.equal(switched.response.modelProvider, "deepseek");
  await send("Continue using the previous context and tool result.");
  assert.equal(requests.at(-1).route, "/deepseek/responses");
  assert.match(JSON.stringify(requests.at(-1).input.input), /FIRST_CONTEXT_MARKER/);
  assert.match(JSON.stringify(requests.at(-1).input.input), /preserved\.txt/);
  assert.equal((await client.request("thread/read", { threadId: otherId })).thread.status.type, "idle");
  assert.equal(await readFile(path.join(root, "preserved.txt"), "utf8"), "routing-fixture");
  await provider.resumeThread(threadId, settings("openai"));
  await send("Check the implementation in the same conversation.");
  assert.equal(requests.at(-1).route, "/openai/responses");
  assert.match(JSON.stringify(requests.at(-1).input.input), /DEEPSEEK_REASONING_MARKER/);
  assert.ok(!JSON.stringify(requests.at(-1).input.input).includes("deepseek-opaque-state"));
  await provider.resumeThread(threadId, settings("deepseek"));
  await send("Continue after the review.");
  assert.ok(requests.at(-1).input.input.some((item) => item.type === "reasoning" &&
    item.encrypted_content === "deepseek-opaque-state" && item.content?.[0]?.text.includes("DEEPSEEK_REASONING_MARKER")));
  await provider.resumeThread(threadId, settings("openai"));
  const glm = await provider.resumeThread(threadId, settings("glm"));
  assert.equal(glm.id, threadId);
  assert.equal(glm.response.modelProvider, "glm");
  await send("Implement using GLM with the same context and tools.");
  assert.equal(requests.at(-1).route, "/glm/responses");
  assert.match(JSON.stringify(requests.at(-1).input.input), /FIRST_CONTEXT_MARKER/);
  assert.match(JSON.stringify(requests.at(-1).input.input), /preserved\.txt/);
  await provider.resumeThread(threadId, settings("openai"));
  await send("Review GLM's implementation in the same conversation.");
  assert.equal(requests.at(-1).route, "/openai/responses");
  assert.match(JSON.stringify(requests.at(-1).input.input), /GLM_REASONING_MARKER/);
  assert.ok(!requests.at(-1).input.input.some((item) => item.type === "reasoning" && item.content?.length));
  await provider.resumeThread(threadId, settings("glm"));
  await send("Continue with GLM after review.");
  assert.ok(requests.at(-1).input.input.some((item) => item.type === "reasoning" &&
    item.encrypted_content === null && item.content?.[0]?.text.includes("GLM_REASONING_MARKER")));
  await provider.resumeThread(threadId, settings("openai"));
  assert.ok(requests.every((request) => request.authorization === `Bearer fixture-secret-${request.route.split("/")[1]}`));
  assert.equal((await client.request("thread/read", { threadId: otherId })).thread.status.type, "idle");
  assert.equal(child.exitCode, null);
  assert.ok(!JSON.stringify(logs).includes("fixture-secret"));

  // A settings save during an automatic goal turn keeps that turn alive, then
  // reloads the same native thread and lets its next turn use the new provider.
  heldRequest = { entered: Promise.withResolvers(), release: Promise.withResolvers() };
  stage = "starting native goal";
  const startedGoal = await provider.setGoal(threadId, { objective: "Continue until explicitly paused", tokenBudget: 10000 });
  stage = "waiting for first goal inference";
  await heldRequest.entered.promise;
  const nativeCalls = [];
  const originalRequest = client.request.bind(client);
  client.request = (method, ...args) => { nativeCalls.push(method); return originalRequest(method, ...args); };
  settingsProvider = "deepseek";
  stage = "saving next-turn provider";
  assert.deepEqual(await provider.updateThreadSettings(threadId, { model: "gpt-6-sol", effort: "low" }), { ok: true, pending: true });
  const changing = provider.threadEnvironmentTasks.get(threadId);
  assert.equal((await client.request("thread/read", { threadId })).thread.status.type, "active");
  assert.equal((await provider.readGoal(threadId)).goal.status, "active");
  assert.equal((await client.request("thread/goal/get", { threadId })).goal.status, "paused");
  assert.equal(nativeCalls.includes("turn/interrupt"), false);
  assert.equal(nativeCalls.includes("thread/resume"), false);
  const currentRequest = heldRequest;
  heldRequest = { entered: Promise.withResolvers(), release: Promise.withResolvers() };
  currentRequest.release.resolve();
  stage = "applying deferred provider";
  await changing;
  stage = "waiting for next goal inference";
  await heldRequest.entered.promise;
  assert.equal(requests.at(-1).route, "/deepseek/responses");
  assert.equal(requests.at(-1).input.reasoning.effort, "low");
  const continuedGoal = (await provider.readGoal(threadId)).goal;
  assert.equal(continuedGoal.createdAt, startedGoal.goal.createdAt);
  assert.equal(continuedGoal.objective, startedGoal.goal.objective);
  assert.equal(continuedGoal.tokenBudget, startedGoal.goal.tokenBudget);
  assert.ok(continuedGoal.tokensUsed >= startedGoal.goal.tokensUsed);
  assert.equal(nativeCalls.includes("turn/interrupt"), false, "The settings transition never interrupts native work");
  await provider.setGoalStatus(threadId, "paused");
  stage = "stopping goal fixture";
  const finishedGoalTurn = nextTurn(client);
  const activeTurn = (await client.request("thread/turns/list", { threadId, limit: 1, sortDirection: "desc", itemsView: "summary" })).data[0];
  await provider.interruptTurn(threadId, activeTurn.id);
  heldRequest.release.resolve();
  heldRequest = null;
  assert.equal((await finishedGoalTurn).status, "interrupted");
  assert.equal((await provider.readGoal(threadId)).goal.status, "paused");
  await provider.clearGoal(threadId);
  client.request = originalRequest;
  settingsProvider = "openai";
  await provider.resumeThread(threadId, settings("openai"));
  stage = "cold observer recovery";

  // A fresh observer must reconstruct the saved provider's configuration when
  // restoring a cold thread, even though a history read has no model override.
  for (const modelProvider of ["deepseek", "glm"]) {
    await provider.resumeThread(threadId, settings(modelProvider));
    await client.request("thread/unsubscribe", { threadId });
    const restored = createCodexAppServerAgentProvider(provider.options);
    restored.runtime = provider.runtime;
    restored.client = client;
    restored.activeClient = async () => client;
    const stopObserving = client.subscribe((event) => restored.publishNotification(event));
    const beforeRead = requests.length;
    try {
      await restored.ensureThreadControls(threadId);
      await restored.readThreadStatus(threadId);
    } finally {
      stopObserving();
    }
    assert.equal((await client.request("thread/read", { threadId })).thread.modelProvider, modelProvider);
    assert.equal(requests.length, beforeRead, "restoring history must not send an inference request");
    await provider.resumeThread(threadId, settings("openai"));
  }


  // A second native subscriber must not make a successful settings ack conceal
  // an unchanged recipient. No user request is sent under uncertain settings.
  observer = await connect();
  await observer.request("thread/resume", { threadId });
  const before = requests.length;
  await assert.rejects(provider.resumeThread(threadId, settings("deepseek")), /native subscriber/);
  assert.equal(requests.length, before);

  // This installed protocol documents path resume but does not expose its
  // path field. Keep older separate-home histories intact; do not pretend a
  // fresh thread is an adoption of that history.
  observer.close(); observer = null;
  const original = await client.request("thread/read", { threadId });
  assert.ok(original.thread.path, JSON.stringify(Object.keys(original.thread)));
  await client.request("thread/unsubscribe", { threadId });
  const nextHome = path.join(root, "next-home");
  await mkdir(nextHome, { mode: 0o700 });
  const nextSocket = path.join(nextHome, "server.sock");
  nextChild = spawn("codex", codexAppServerArguments(nextSocket, catalog), {
    env: { PATH: process.env.PATH, HOME: nextHome, CODEX_HOME: nextHome, LANG: "C.UTF-8" }, stdio: ["ignore", "ignore", "pipe"], detached: true
  });
  let nextDiagnostic = "";
  nextChild.stderr.on("data", (chunk) => { nextDiagnostic += chunk; });
  const nextDeadline = Date.now() + 10_000;
  while (true) {
    try { await access(nextSocket); break; } catch {
      if (Date.now() > nextDeadline) throw new Error(`Second native app-server did not create its socket: ${nextDiagnostic}`);
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  }
  nextClient = new CodexAppServerJsonRpcClient({ endpoint: `unix://${nextSocket}`, requestTimeoutMs: 10_000 });
  await nextClient.connect();
  await nextClient.initialize({ clientInfo: { name: "vibe64-adoption-test", version: "1" }, capabilities: { experimentalApi: true } });
  await assert.rejects(nextClient.request("thread/resume", { threadId, path: original.thread.path,
    ...settings("deepseek"), config: { "model_providers.deepseek": {
      name: "deepseek", base_url: `http://127.0.0.1:${server.address().port}/deepseek`, wire_api: "responses",
      requires_openai_auth: false, supports_websockets: false, experimental_bearer_token: "fixture-secret-deepseek"
    } }
  }), /no rollout found/);

  // Restart the native process as well as the observer, using the same saved history.
  await provider.resumeThread(threadId, settings("deepseek"));
  await client.request("thread/unsubscribe", { threadId });
  client.close();
  nextClient.close();
  for (const ownedChild of [child, nextChild]) {
    process.kill(-ownedChild.pid, "SIGTERM");
    await new Promise((resolve) => ownedChild.exitCode !== null || ownedChild.signalCode !== null ? resolve() : ownedChild.once("exit", resolve));
  }
  const coldSocket = path.join(root, "cold.sock");
  nextChild = spawn("codex", codexAppServerArguments(coldSocket, catalog), {
    env: { PATH: process.env.PATH, HOME: root, CODEX_HOME: root, LANG: "C.UTF-8" }, stdio: ["ignore", "ignore", "pipe"], detached: true
  });
  nextChild.stderr.resume();
  const coldDeadline = Date.now() + 10_000;
  while (true) {
    try { await access(coldSocket); break; } catch {
      if (Date.now() > coldDeadline) throw new Error("Cold native app-server did not create its socket.");
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  }
  nextClient = new CodexAppServerJsonRpcClient({ endpoint: `unix://${coldSocket}`, requestTimeoutMs: 10_000 });
  await nextClient.connect();
  await nextClient.initialize({ clientInfo: { name: "vibe64-cold-provider-test", version: "1" }, capabilities: { experimentalApi: true } });
  const coldObserver = createCodexAppServerAgentProvider(provider.options);
  coldObserver.runtime = provider.runtime;
  coldObserver.client = nextClient;
  coldObserver.activeClient = async () => nextClient;
  nextClient.subscribe((event) => coldObserver.publishNotification(event));
  const coldCalls = [];
  const coldRequest = nextClient.request.bind(nextClient);
  nextClient.request = (method, ...args) => { coldCalls.push(method); return coldRequest(method, ...args); };
  const beforeColdRead = requests.length;
  await coldObserver.ensureThreadControls(threadId);
  await coldObserver.readThreadStatus(threadId);
  assert.equal((await nextClient.request("thread/read", { threadId })).thread.modelProvider, "deepseek");
  assert.equal(requests.length, beforeColdRead, "cold recovery must not make an inference request");
  assert.ok(!coldCalls.includes("account/read"), "an external-provider recovery must not require an OpenAI account");

  // Exercise the native lifecycle, not just the compact/start acknowledgement.
  // Both directions must wait for a completed summary, and failed/interrupted
  // work must never be submitted again by the Vibe64 provider or adapter.
  const events = [];
  nextClient.subscribe((event) => events.push(event));
  for (const destination of ["openai", "deepseek"]) {
    await coldObserver.resumeThread(threadId, settings(destination));
    const eventStart = events.length;
    heldRequest = { entered: Promise.withResolvers(), release: Promise.withResolvers() };
    let finished = nextTurn(nextClient);
    await nextClient.request("thread/compact/start", { threadId });
    await heldRequest.entered.promise;
    assert.ok(events.slice(eventStart).some((event) => event.method === "item/started" && event.params.item.type === "contextCompaction"));
    assert.ok(!events.slice(eventStart).some((event) => event.method === "item/completed" && event.params.item.type === "contextCompaction"));
    assert.equal((await nextClient.request("thread/read", { threadId })).thread.status.type, "active");
    heldRequest.release.resolve();
    const compactedTurn = await finished;
    assert.equal(compactedTurn.status, "completed", JSON.stringify(compactedTurn.error));
    heldRequest = null;
    assert.ok(events.slice(eventStart).some((event) => event.method === "item/completed" && event.params.item.type === "contextCompaction"));
    const nativePath = (await nextClient.request("thread/read", { threadId })).thread.path;
    const saved = await readFile(nativePath, "utf8");
    const summaries = saved.trim().split("\n").map((line) => JSON.parse(line)).filter((row) => row.type === "compacted");
    assert.ok(summaries.length);
    if (destination === "openai") assert.ok(summaries.at(-1).payload.replacement_history.some((item) => item.type === "compaction"));
    else assert.match(summaries.at(-1).payload.message, /Fixture reply/);

    rejectContext = true;
    const beforeFailure = requests.length;
    finished = nextTurn(nextClient);
    await coldObserver.sendTurn(threadId, [{ type: "text", text: "PENDING_WORK_ONCE" }], { model: "gpt-6-sol" });
    assert.equal((await finished).status, "failed");
    assert.equal(requests.length, beforeFailure + 1, "a rejected inference must not replay the turn");
    rejectContext = false;
    assert.match(await readFile(nativePath, "utf8"), /PENDING_WORK_ONCE/);
    assert.equal(await readFile(path.join(root, "preserved.txt"), "utf8"), "routing-fixture");

    failCompaction = true;
    const beforeCompactionFailure = requests.length;
    finished = nextTurn(nextClient);
    await nextClient.request("thread/compact/start", { threadId });
    assert.equal((await finished).status, "failed");
    failCompaction = false;
    assert.equal(requests.length, beforeCompactionFailure + 1);
    const failedHistory = await readFile(nativePath, "utf8");
    assert.equal(failedHistory.trim().split("\n").filter((line) => JSON.parse(line).type === "compacted").length, summaries.length);
    assert.match(failedHistory, /PENDING_WORK_ONCE/);

    const beforeStop = requests.length;
    const stopEvents = events.length;
    heldRequest = { entered: Promise.withResolvers(), release: Promise.withResolvers() };
    finished = nextTurn(nextClient);
    await nextClient.request("thread/compact/start", { threadId });
    await heldRequest.entered.promise;
    const running = events.slice(stopEvents).find((event) => event.method === "turn/started" && event.params.threadId === threadId);
    assert.ok(running);
    await nextClient.request("turn/interrupt", { threadId, turnId: running.params.turn.id });
    assert.equal((await finished).status, "interrupted");
    heldRequest.release.resolve();
    heldRequest = null;
    assert.equal(requests.length, beforeStop + 1);
    const afterStop = await readFile(nativePath, "utf8");
    assert.equal(afterStop.trim().split("\n").filter((line) => JSON.parse(line).type === "compacted").length, summaries.length);
    assert.match(afterStop, /PENDING_WORK_ONCE/);
    assert.equal(await readFile(path.join(root, "preserved.txt"), "utf8"), "routing-fixture");
  }
});
