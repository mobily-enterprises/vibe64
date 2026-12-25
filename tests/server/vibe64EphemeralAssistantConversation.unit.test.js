import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { vibe64AgentExecutionProfileAuditSnapshot } from "@local/vibe64-runtime/shared";
import { createConversationRuntime } from "@jskit-ai/assistant-core/server/conversation";

import {
  vibe64Driver
} from "../../packages/vibe64-genesis/src/server/promptContext.js";
import { createCodexSessionAgentProvider } from "../fixtures/codexProviderAdapter.js";
import {
  createOpenCodeSessionAgentProvider
} from "../../packages/vibe64-terminals/src/server/agent/providers/opencodeSessionAgentProvider.js";
import {
  createSessionAgentManager
} from "../../packages/vibe64-terminals/src/server/agent/sessionAgentManager.js";
import {
  defineEphemeralAssistantScope
} from "../../packages/vibe64-terminals/src/server/agent/sessionAgentRules.js";
import {
  createCodexScopedConversationPreparation
} from "../../packages/vibe64-terminals/src/server/codexScopedConversationPreparation.js";
import { sessionAgentManagerDefaults } from "../fixtures/sessionAgentManagerDefaults.js";

const catalogRevision = `sha256:${"a".repeat(64)}`;

test("generic ephemeral assistant scope is exact, bounded, and independent of projects", () => {
  const scope = defineEphemeralAssistantScope({
    environment: {},
    id: "repair_123",
    runtimeRoot: "/tmp/vibe64-ephemeral-runtime",
    stableContext: "Trusted host context",
    workdir: "/tmp/vibe64-ephemeral-workdir"
  });
  assert.equal(scope.id, "repair_123");
  assert.equal(scope.stableContext, "Trusted host context");
  assert.equal(Object.isFrozen(scope), true);
  assert.equal(vibe64Driver({
    scope: "ephemeral",
    stableContext: scope.stableContext
  }), scope.stableContext);
  assert.throws(() => defineEphemeralAssistantScope({
    ...scope,
    projectSlug: "should-not-exist"
  }), /unsupported fields: projectSlug/u);
  assert.throws(() => defineEphemeralAssistantScope({
    ...scope,
    stableContext: "x".repeat((64 * 1024) + 1)
  }), /bounded stable context/u);
  const missingRuntimeRoot = { ...scope };
  delete missingRuntimeRoot.runtimeRoot;
  assert.throws(() => defineEphemeralAssistantScope(missingRuntimeRoot), /missing required fields: runtimeRoot/u);
  assert.throws(() => defineEphemeralAssistantScope({
    ...scope,
    stableContext: { text: "not a string" }
  }), /stable context must be a string/u);
  assert.throws(() => vibe64Driver({
    conversationKind: "system-repair",
    scope: "ephemeral",
    stableContext: "No hosted kinds in public Genesis."
  }), /unsupported fields: conversationKind/u);
});

test("an ephemeral assistant scope is refused for each boundary it must keep", () => {
  const scope = { environment: { SAFE_NAME: "value" }, id: "repair_123", runtimeRoot: "/tmp/vibe64-ephemeral-runtime",
    stableContext: "Trusted host context", workdir: "/tmp/vibe64-ephemeral-workdir" };
  assert.deepEqual(defineEphemeralAssistantScope({ ...scope, id: "a".repeat(128), stableContext: `  ${"x".repeat(64 * 1024)}  ` }).environment,
    { SAFE_NAME: "value" }, "the largest id and context are accepted");
  const refused = [
    ["a scope that is not an object", null, /must be an object/u],
    ["an array scope", [], /must be an object/u],
    ["an id with a capital", { id: "Repair_1" }, /stable lowercase scope id/u],
    ["an id that starts with a digit", { id: "1repair" }, /stable lowercase scope id/u],
    ["an id with a path separator", { id: "repair/../x" }, /stable lowercase scope id/u],
    ["an id longer than 128 characters", { id: "a".repeat(129) }, /stable lowercase scope id/u],
    ["a relative workdir", { workdir: "work/dir" }, /roots must be absolute paths/u],
    ["a relative runtime root", { runtimeRoot: "../runtime" }, /roots must be absolute paths/u],
    ["a blank stable context", { stableContext: "   " }, /bounded stable context/u],
    ["a stable context over 64 KiB", { stableContext: "x".repeat((64 * 1024) + 1) }, /bounded stable context/u],
    ["an environment that is an array", { environment: [] }, /environment must be an object/u],
    ["an environment that is null", { environment: null }, /environment must be an object/u],
    ["a lowercase environment name", { environment: { path: "x" } }, /must contain string environment values/u],
    ["an environment name that starts with a digit", { environment: { "1PATH": "x" } }, /must contain string environment values/u],
    ["a non-string environment value", { environment: { SAFE_NAME: 1 } }, /must contain string environment values/u]
  ];
  for (const [name, change, message] of refused) {
    assert.throws(() => defineEphemeralAssistantScope(change && !Array.isArray(change) ? { ...scope, ...change } : change), message, name);
  }
});

for (const engineId of ["codex", "opencode"]) {
  test(`${engineId} reuses its provider lifecycle for one non-project ephemeral conversation`, async () => {
    const calls = [];
    const controller = conversationController(calls);
    const conversationRuntime = scopedConversationRuntime(controller, engineId);
    const provider = engineId === "codex"
      ? createCodexSessionAgentProvider({ controller, conversationRuntime })
      : createOpenCodeSessionAgentProvider({ mainMessagePreparation: {}, terminals: {}, accounts: {} });
    const manager = createSessionAgentManager({
      ...sessionAgentManagerDefaults,
      conversationRuntime,
      providers: [provider],
      async readAssistantAccess() {
        return {
          available: true,
          ownerOnly: true
        };
      }
    });
    const selection = {
      agentId: engineId,
      catalogRevision,
      engineId,
      modelId: "model-1",
      modelProviderId: engineId === "codex" ? "openai" : "provider-1",
      schema: "vibe64.assistant-selection.v1",
      variantId: "low"
    };
    const scope = {
      environment: {},
      id: `${engineId}_ephemeral_1`,
      runtimeRoot: `/tmp/${engineId}-ephemeral-runtime`,
      stableContext: "Host-supplied context without tools.",
      workdir: `/tmp/${engineId}-ephemeral-workdir`
    };
    const options = {
      assistantSelection: selection,
      vibe64User: { role: "owner", username: "owner" }
    };

    const created = await manager.createEphemeralConversation(scope, {}, options);
    const started = await manager.startEphemeralConversationTurn(scope, {
      conversationId: created.conversationId,
      message: "Inspect this state unchanged.",
      messageId: "message_1"
    }, options);
    const read = await manager.readEphemeralConversation(scope, {
      conversationId: created.conversationId,
      runId: started.runId
    }, options);
    const waited = await manager.waitForEphemeralConversationTurn(scope, {
      conversationId: created.conversationId,
      runId: started.runId
    }, options);
    await manager.stopEphemeralConversation(scope, {
      conversationId: created.conversationId,
      runId: started.runId
    }, options);
    await manager.deleteEphemeralConversation(scope, {
      conversationId: created.conversationId
    }, options);

    assert.equal(read.message, "Done");
    assert.equal(waited.message, "Done");
    assert.deepEqual(calls.map((call) => call.name), [
      "create",
      "start",
      "read",
      "wait",
      "stop",
      "delete"
    ]);
    for (const call of calls) {
      assert.equal(call.sessionId, scope.id);
      assert.equal(call.options.assistantScope.id, scope.id);
      assert.equal(call.options.assistantScope.stableContext, scope.stableContext);
      if (engineId === "opencode") {
        assert.equal(call.options.runtime, null);
        assert.equal(call.options.session, null);
      }
    }
    assert.equal(calls.find((call) => call.name === "start").input.message, "Inspect this state unchanged.");
    assert.equal(manager.binding(scope.id), "");
  });
}

test("owner-only assistant access rejects a member before provider creation", async () => {
  let providerCalls = 0;
  const manager = createSessionAgentManager({
    ...sessionAgentManagerDefaults,
    providers: [{
      id: "codex",
      transportId: "codex_app_server",
      async createConversation() {
        providerCalls += 1;
        return { conversationId: "conversation_1", ok: true };
      }
    }],
    async readAssistantAccess() {
      return { available: true, ownerOnly: true };
    }
  });
  await assert.rejects(() => manager.createEphemeralConversation({
    environment: {},
    id: "member_ephemeral",
    runtimeRoot: "/tmp/member-ephemeral-runtime",
    stableContext: "Trusted context",
    workdir: "/tmp/member-ephemeral-workdir"
  }, {}, {
    assistantSelection: {
      agentId: "codex",
      catalogRevision,
      engineId: "codex",
      modelId: "model-1",
      modelProviderId: "openai",
      variantId: "low"
    },
    vibe64User: { role: "member" }
  }), /owner/u);
  assert.equal(providerCalls, 0);
});

test("a foreign scoped helper retains its exact model, profile provenance and independent binding", async () => {
  const calls = [];
  let identity = "shared-key-1";
  const controller = conversationController(calls);
  const conversationRuntime = scopedConversationRuntime(controller, "opencode");
  const provider = createOpenCodeSessionAgentProvider({ mainMessagePreparation: {}, terminals: {}, accounts: {} });
  const manager = createSessionAgentManager({
    ...sessionAgentManagerDefaults,
    conversationRuntime,
    providers: [provider, { id: "codex", transportId: "codex_app_server" }],
    readAssistantAccess: async () => ({ available: true, ownerOnly: false,
      connectionIdentity: identity, defaultModelId: "legacy-helper-model" })
  });
  const mainSelection = { engineId: "codex", agentId: "codex", modelProviderId: "openai",
    modelId: "gpt-6-astra", variantId: "", catalogRevision };
  const session = { sessionId: "main", metadata: { assistant_selection: JSON.stringify(mainSelection) } };
  await manager.assistantAccess("main", { session });
  const scope = { id: "router_job", environment: {}, workdir: "/tmp/helper-work", runtimeRoot: "/tmp/helper-runtime",
    stableContext: "Classify supplied text only." };
  const selection = { engineId: "opencode", agentId: "opencode", modelProviderId: "deepseek",
    modelId: "selected-router-model", variantId: "", catalogRevision };
  const options = { assistantSelection: selection, session, runtime: { stateRoot: "/tmp/parent-runtime" },
    routingConversationId: "temporary-parent", vibe64User: { username: "member", role: "user" } };
  const profile = await manager.resolveEphemeralExecutionProfile(scope, { profileId: "helper", workloadId: "prompt_hint" }, options);
  assert.equal(profile.model, selection.modelId, "scoped helpers ignore the old per-connection helper model");
  assert.equal(manager.binding("main"), "codex");
  assert.equal(manager.binding(scope.id), "opencode");
  const create = (executionProfile, change = {}, changedScope = scope) => manager.createEphemeralConversation(changedScope, {
    executionProfile, ephemeral: true
  }, { ...options, ...change });
  await assert.rejects(create(structuredClone(profile)), /not issued/);
  await assert.rejects(create(profile, { assistantSelection: { ...selection, modelProviderId: "another-provider" } }), /not issued/);
  await assert.rejects(create(profile, { vibe64User: { username: "another-user", role: "user" } }), /not issued/);
  await assert.rejects(create(profile, {}, { ...scope, stableContext: "Changed private context" }), /not issued/);
  identity = "shared-key-2";
  await assert.rejects(create(profile), /not issued/);
  identity = "shared-key-1";
  await assert.rejects(create(profile, { expectedConnectionIdentity: "replaced-key" }), { code: "vibe64_assistant_connection_changed" });
  const created = await create(profile);
  await assert.rejects(manager.startEphemeralConversationTurn(scope, { executionProfile: profile,
    conversationId: created.conversationId, message: "Changed", steer: true }, options), /supplied text only/);
  await assert.rejects(manager.startEphemeralConversationTurn(scope, { executionProfile: profile,
    conversationId: created.conversationId, message: "Changed", attachments: [{ path: "/private/file" }] }, options), /supplied text only/);
  await manager.startEphemeralConversationTurn(scope, { executionProfile: profile, ephemeral: true,
    conversationId: created.conversationId, message: "Supplied text" }, options);
  for (const call of calls) {
    assert.equal(call.sessionId, scope.id);
    assert.equal(call.options.session, null);
    assert.equal(call.options.runtime, null);
    assert.equal(call.options.assistantSelection.modelId, selection.modelId);
  }
  await manager.deleteEphemeralConversation(scope, { conversationId: created.conversationId }, options);
  assert.equal(manager.binding("main"), "codex");
  assert.equal(manager.binding(scope.id), "");
  await assert.rejects(create(profile), /not issued/, "cleanup retires the profile's binding");
});

test("Codex scoped profile discovery and every lifecycle operation keep the selected provider context", async () => {
  const calls = [];
  const controller = { ...conversationController(calls),
    async readHelperModel() { throw new Error("Scoped helpers must not read the legacy helper preference"); },
    async executionProfileModelCatalog(sessionId, options) {
      calls.push({ name: "profile", sessionId, options });
      return { data: [{ model: "deepseek-flash", supportedReasoningEfforts: [{ reasoningEffort: "low" }] }] };
    }
  };
  const conversationRuntime = scopedConversationRuntime(controller);
  const manager = createSessionAgentManager({ ...sessionAgentManagerDefaults, conversationRuntime,
    providers: [createCodexSessionAgentProvider({ controller, conversationRuntime })] });
  const scope = { id: "codex_helper", environment: {}, workdir: "/tmp/helper", runtimeRoot: "/tmp/runtime",
    stableContext: "Summarize supplied text only." };
  const options = { assistantSelection: { engineId: "codex", agentId: "codex", modelProviderId: "deepseek",
    modelId: "deepseek-flash", variantId: "low", catalogRevision } };
  const profile = await manager.resolveEphemeralExecutionProfile(scope, { profileId: "helper", workloadId: "conversation_summary" }, options);
  assert.equal(profile.model, "deepseek-flash");
  assert.equal(profile.thinking, "low");
  const created = await manager.createEphemeralConversation(scope, { ephemeral: true, executionProfile: profile }, options);
  const input = { conversationId: created.conversationId, executionProfile: profile, message: "Summarize", runId: "run_1" };
  await manager.startEphemeralConversationTurn(scope, input, options);
  await manager.readEphemeralConversation(scope, input, options);
  await manager.waitForEphemeralConversationTurn(scope, input, options);
  await manager.stopEphemeralConversation(scope, input, options);
  await manager.deleteEphemeralConversation(scope, input, options);
  for (const call of calls) {
    assert.equal(call.sessionId, scope.id);
    assert.equal(call.options.assistantScope.id, scope.id);
    assert.equal((call.name === "profile" ? call.options : call.input).agentSettings.modelProviderId, "deepseek");
  }
});

// The real drivers receive the fixture's recording owner through their actual
// descriptor contracts; every original provider call and context is retained.
function scopedConversationRuntime(controller, engine = "codex") {
  const provider = engine === "codex" ? createCodexSessionAgentProvider({ controller })
    : createOpenCodeSessionAgentProvider({ mainMessagePreparation: {}, terminals: {}, accounts: {} });
  return createConversationRuntime({
    authorize: ({ context, conversationId }) => context.sessionId === conversationId,
    host: { conversation: ({ id, context, input, operation }) => {
      const native = engine === "codex"
        ? { runOwner: { ...controller,
              closeSession: (sessionId, options) => controller.closeAllForSession(sessionId, options) },
            providerOwner: { async stopCachedProvidersForSession() {
              const result = await controller.closeAllForSession(id, context);
              return { ...result, stopped: result.closed };
            } },
            preparation: { cleanup: options => options } }
        : { owner: {
              closeSession: (sessionId, options) => controller.closeAllForSession(sessionId, options),
              createPreparedConversation: ({ input, context }) => controller.createConversation(id, input, context),
              runPreparedConversationTurn: ({ input, context }) => controller.startConversationTurn(id, input, context),
              readPreparedConversation: ({ context }, input) => controller.readConversation(id, input, context),
              waitPreparedConversationTurn: ({ context }, input) => controller.waitForConversationTurn(id, input, context),
              stopPreparedConversation: ({ context }, input) => controller.stopConversation(id, input, context),
              deletePreparedConversation: ({ context }, input) => controller.deleteConversation(id, input, context)
            },
            preparation: {
              cleanup: options => ({ sessionId: id, options }),
              creation: (input, context) => ({ input, context }),
              turn: (input, context) => ({ input, context }),
              existing: (input, context) => ({ input, context })
            } };
      if (operation === "dispose") {
        const request = provider.prepareConversationRequest("closeSession", context);
        return { sessionId: id, namespace: request.namespace, engine, native, context, options: input };
      }
      if (operation === "create") {
        const request = provider.prepareConversationRequest("createConversation", context, input);
        return { sessionId: id, engine, native, input: request.input, context: request.context };
      }
      return { sessionId: id, namespace: `fixture\0${id}\0${context.scopedConversationId}`, engine,
        native: { ...native, scoped: { conversationId: context.scopedConversationId, context } } };
    } }
  });
}

function conversationController(calls) {
  const capture = (name, result) => async (sessionId, input = {}, options = {}) => {
    calls.push({ input, name, options, sessionId });
    return result;
  };
  return {
    closeAllForSession: capture("close", { closed: true, ok: true }),
    createConversation: capture("create", { conversationId: "conversation_1", ok: true }),
    deleteConversation: capture("delete", { deleted: true, ok: true }),
    readConversation: capture("read", { message: "Done", ok: true, status: "completed" }),
    startConversationTurn: capture("start", { ok: true, runId: "run_1", status: "inProgress" }),
    stopConversation: capture("stop", { ok: true, status: "interrupted" }),
    waitForConversationTurn: capture("wait", { message: "Done", ok: true, status: "completed" })
  };
}

test("a bounded helper turn awaits parent ownership and leaves the working chat bound to its own agent", async () => {
  const calls = [];
  const controller = conversationController(calls);
  controller.waitForConversationTurn = async (sessionId, input) => {
    calls.push({ name: "wait", sessionId, input });
    return { ok: true, status: "completed", rawText: '{"subject":"Improve search"}' };
  };
  const conversationRuntime = scopedConversationRuntime(controller, "opencode");
  const manager = createSessionAgentManager({ ...sessionAgentManagerDefaults, conversationRuntime, providers: [createOpenCodeSessionAgentProvider({ mainMessagePreparation: {}, terminals: {}, accounts: {} }),
    { id: "codex", transportId: "codex_app_server" }],
    readAssistantAccess: async () => ({ available: true, ownerOnly: false, connectionIdentity: "shared" }) });
  const scope = { id: "naming_job", environment: {}, workdir: "/tmp/naming-work", runtimeRoot: "/tmp/naming-runtime",
    stableContext: "Name only the supplied change." };
  const session = { sessionId: "main", metadata: { assistant_selection: JSON.stringify({ engineId: "codex", agentId: "codex",
    modelProviderId: "openai", modelId: "gpt-6-astra", variantId: "", catalogRevision }) } };
  await manager.assistantAccess("main", { session });
  const retained = Promise.withResolvers();
  const threadObserved = Promise.withResolvers();
  const options = { session, assistantSelection: { engineId: "opencode", agentId: "build", modelProviderId: "deepseek",
    modelId: "deepseek-flash", variantId: "", catalogRevision }, vibe64User: { role: "member" },
    async onEvent(event) {
      if (event.type === "thread") { threadObserved.resolve(event); await retained.promise; }
    } };
  const executionProfile = await manager.resolveEphemeralExecutionProfile(scope, { profileId: "helper", workloadId: "commit_title" }, options);
  const running = manager.runEphemeralChatTurn(scope, { executionProfile, prompt: "Name this work." }, options);
  assert.equal((await threadObserved.promise).threadId, "conversation_1");
  assert.equal(calls.some(({ name }) => name === "start"), false);
  retained.resolve();
  const result = await running;
  assert.equal(result.text, '{"subject":"Improve search"}');
  assert.equal(result.executionProfile.model, "deepseek-flash");
  assert.equal(manager.binding("main"), "codex");
  assert.equal(calls.find(({ name }) => name === "start").sessionId, scope.id);
  assert.equal(calls.some(({ name }) => name === "delete"), false, "the parent keeps cleanup ownership");
  const start = controller.startConversationTurn;
  controller.startConversationTurn = async (...args) => ({ ...await start(...args), runId: "run_2" });
  const continued = await manager.runEphemeralChatTurn(scope, {
    executionProfile, prompt: "Refine that title.", conversationId: result.threadId
  }, options);
  assert.equal(calls.filter(({ name }) => name === "create").length, 1, "another response reuses the original native conversation");
  assert.equal(continued.threadId, result.threadId);
  assert.equal(continued.turnId, "run_2", "each response returns its actual native turn identity");
  assert.equal(calls.filter(({ name }) => name === "start").at(-1).input.conversationId, result.threadId);
  await manager.deleteEphemeralConversation(scope, { conversationId: result.threadId }, options);
  assert.equal(manager.binding(scope.id), "");
});

for (const phase of ["starting", "waiting"]) {
  test(`a bounded helper aborted while ${phase} stops its exact late native turn`, async () => {
    const calls = [];
    const controller = conversationController(calls);
    const started = Promise.withResolvers();
    const released = Promise.withResolvers();
    const abort = new AbortController();
    controller.startConversationTurn = async () => {
      if (phase === "starting") { started.resolve(); await released.promise; }
      return { ok: true, runId: "late-run", status: "inProgress" };
    };
    controller.waitForConversationTurn = async () => { started.resolve(); await released.promise; return { ok: true, status: "interrupted" }; };
    controller.stopConversation = async (sessionId, input) => {
      calls.push({ sessionId, input });
      released.resolve();
      return { ok: true };
    };
    const conversationRuntime = scopedConversationRuntime(controller, "opencode");
    const manager = createSessionAgentManager({ ...sessionAgentManagerDefaults, conversationRuntime, providers: [createOpenCodeSessionAgentProvider({ mainMessagePreparation: {}, terminals: {}, accounts: {} })] });
    const scope = { id: "cancel_helper", environment: {}, workdir: "/tmp/cancel-work", runtimeRoot: "/tmp/cancel-runtime",
      stableContext: "Supplied text only." };
    const options = { signal: abort.signal, assistantSelection: { engineId: "opencode", agentId: "build", modelProviderId: "opencode",
      modelId: "big-pickle", variantId: "", catalogRevision } };
    const executionProfile = await manager.resolveEphemeralExecutionProfile(scope, { profileId: "helper", workloadId: "prompt_hint" }, options);
    const running = manager.runEphemeralChatTurn(scope, { executionProfile, prompt: "Suggest." }, options);
    const rejected = assert.rejects(running, /cancelled/);
    await started.promise;
    abort.abort(new Error("cancelled"));
    released.resolve();
    await rejected;
    assert.equal(calls.at(-1).sessionId, scope.id);
    assert.equal(calls.at(-1).input.conversationId, "conversation_1");
    assert.equal(calls.at(-1).input.runId, "late-run");
  });
}

test("an aborted empty helper scope closes its provider resources and releases its binding", async () => {
  const calls = [];
  const manager = createSessionAgentManager({ ...sessionAgentManagerDefaults, providers: [{ id: "codex", transportId: "codex_app_server",
    async closeSession(context) { calls.push(context); return { ok: true, closed: true }; } }] });
  const scope = { id: "aborted_router", runtimeRoot: "/tmp/aborted-runtime", workdir: "/tmp/aborted-work",
    environment: {}, stableContext: "Supplied context only." };
  await manager.deleteEphemeralConversation(scope, {}, { assistantSelection: {
    engineId: "codex", agentId: "codex", modelProviderId: "openai", modelId: "gpt-6-luna", variantId: "low", catalogRevision } });
  assert.equal(calls[0].assistantScope.id, scope.id);
  assert.equal(calls[0].session, null);
  assert.equal(calls[0].runtime, null);
  assert.equal(manager.binding(scope.id), "");
});

// The Codex driver's own guards for a scoped helper: the scope must be the one its provider binding was made for, its
// working folder must exist, a bounded helper needs an ephemeral conversation, and a helper's profile cannot change.
function scopedPreparation(toolHome = { ok: true, toolHomeSource: "" }) {
  return createCodexScopedConversationPreparation({
    conversationPreparation: {},
    helperPreparation: { restoration() {}, ownershipError: (message) => new Error(message) },
    runtimeHost: { codexAppServerRuntimeOptions: (options) => options },
    sessionRuntimeHost: {},
    accountPreparation: { codexToolHomeResult: async () => toolHome },
    sessionEnvironment: { vibe64SessionContextInput: () => ({}) },
    actorMetadata: async () => ({})
  });
}

test("a Codex scoped helper is prepared only for its own scope id and an existing absolute working folder", async (t) => {
  const workdir = await mkdtemp(path.join(os.tmpdir(), "vibe64-scoped-preparation-"));
  t.after(() => rm(workdir, { force: true, recursive: true }));
  const scope = { id: "helper_1", workdir, environment: { SAFE_NAME: "value" }, stableContext: "Supplied text only." };
  const preparation = scopedPreparation();
  await assert.rejects(preparation.scope("another_helper", {}, scope), { name: "TypeError",
    message: "Codex ephemeral conversation scope does not match its provider binding." });
  await assert.rejects(preparation.scope("helper_1", {}, { ...scope, workdir: "relative/folder" }), { name: "TypeError",
    message: "Codex ephemeral conversation workdir must be absolute." });
  // A folder that was removed is a state a person can recover from, so it is a refusal that says what to do, not a TypeError.
  await assert.rejects(preparation.scope("helper_1", {}, { ...scope, workdir: path.join(workdir, "missing") }), (error) => {
    assert.equal(error.name, "AppError");
    assert.equal(error.status, 409);
    assert.equal(error.code, "vibe64_codex_ephemeral_workdir_unavailable");
    assert.equal(error.message, "The working folder of this Temporary AI task is no longer there. Reopen or recreate the session, then try again.");
    return true;
  });
  const prepared = await preparation.scope("helper_1", { agentSettings: { modelProviderId: "deepseek" } }, scope);
  assert.equal(prepared.providerOptions.assistantScope, scope);
  assert.equal(prepared.providerOptions.routingModelProviderId, "deepseek");
  assert.equal(prepared.providerOptions.workdir, workdir);
  const unavailable = { ok: false, error: "Connect Codex first." };
  assert.deepEqual(await scopedPreparation(unavailable).scope("helper_1", {}, scope), { result: unavailable },
    "a helper whose account home is refused is answered with that refusal");
});

test("a Codex scoped helper's create needs an ephemeral conversation, and a resumed one keeps its execution profile", () => {
  const profile = (revision) => ({
    limits: { maxInputCharacters: 10_000, maxOutputCharacters: 1_000, timeoutMs: 30_000 },
    model: "provider-owned-model",
    policy: { environmentAccess: false, networkAccess: false, repositoryWrite: false, tools: "none" },
    profileId: "helper",
    providerId: "codex",
    request: { allowProviderModelFallback: false, reasoning: true, summary: false },
    revision,
    thinking: "low",
    workloadId: "source_explanation"
  });
  const preparation = scopedPreparation();
  const context = { assistantScope: { id: "helper_1", stableContext: "Supplied text only." }, workdir: "/tmp/helper" };
  assert.throws(() => preparation.execution("helper_1", { executionProfile: profile("v1") }, {}, context, null, "create"),
    { message: "Scoped helpers require an ephemeral conversation." });
  assert.equal(preparation.execution("helper_1", { executionProfile: profile("v1"), ephemeral: true }, {}, context, null, "create")
    .executionProfile.revision, "v1");

  const identity = { conversationId: "conversation_1", prompt: "Explain." };
  const state = { executionProfile: vibe64AgentExecutionProfileAuditSnapshot(profile("v1")) };
  const resumed = (input, conversationState = state) => () => preparation.execution("helper_1", input, {}, context, conversationState, "turn", identity);
  assert.equal(resumed({ executionProfile: profile("v1") })().executionProfile.revision, "v1");
  assert.throws(resumed({ executionProfile: profile("v2") }), { message: "The scoped helper execution profile changed. Start a new helper." });
  assert.throws(resumed({}), { message: "The scoped helper execution profile changed. Start a new helper." },
    "a turn that names no profile is not the helper's");
  assert.throws(resumed({ executionProfile: profile("v1") }, {}), { message: "The scoped helper execution profile changed. Start a new helper." },
    "a helper that started without a profile does not gain one");
});
