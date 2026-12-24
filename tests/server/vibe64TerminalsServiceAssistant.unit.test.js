import assert from "node:assert/strict";
import test from "node:test";
import { customEndpointProvider } from "@local/vibe64-core/shared/curatedCodexProviders";
import { createServiceAssistant } from "../../packages/vibe64-terminals/src/server/serviceAssistant.js";
import { createServiceProviderAccess } from "../../packages/vibe64-terminals/src/server/serviceProviderAccess.js";

// The real connection and model-access operations of the session assistant, with
// the credential stores and the host's assistant runtime stubbed: what a caller
// gets back, and what it is refused with.

function assistantWith({ connections = {}, runtime = {}, authorized = [] } = {}) {
  return createServiceAssistant({
    state: { assistantRuntime: runtime },
    sessionAgent: {
      requireAssistantAccessForSelection: async (selection, options) => { authorized.push({ selection, options }); }
    },
    codexProviderConnections: connections
  });
}

const selection = (engineId, modelProviderId, modelId = "model-1") => ({ engineId, modelProviderId, modelId });

test("a connection is refused unless it is the authorized selection's own provider", async () => {
  const authorized = [];
  const assistant = assistantWith({ authorized });
  await assert.rejects(
    assistant.resolveConversationConnection({ integrationId: "zai", assistantSelection: selection("claude", "deepseek") }, { marker: 1 }),
    { message: "The requested connection differs from the authorized assistant selection." }
  );
  assert.equal(authorized.length, 1);
  assert.equal(authorized[0].options.marker, 1);
});

test("Claude and Codex connections carry the saved provider's key, model and endpoint", async () => {
  const calls = [];
  const connections = {
    claudeProviderSettings: async id => { calls.push(["claude", id]); return { apiKey: "claude-key", canonicalUrl: "https://claude.example/api" }; },
    runtimeOptions: async id => { calls.push(["runtimeOptions", id]); },
    read: async (id, engine) => { calls.push(["read", id, engine]); return { apiKey: "codex-key" }; }
  };
  const assistant = assistantWith({ connections });
  assert.deepEqual(
    await assistant.resolveConversationConnection({ integrationId: "deepseek", assistantSelection: selection("claude", "deepseek", "deepseek-flash") }),
    { providerId: "deepseek", model: "deepseek-flash", apiKey: "claude-key", baseURL: "https://claude.example/api" }
  );
  assert.deepEqual(
    await assistant.resolveConversationConnection({ integrationId: "zai", assistantSelection: selection("codex", "zai", "glm-5.3") }),
    { providerId: "zai", model: "glm-5.3", apiKey: "codex-key" }
  );
  assert.deepEqual(calls, [["claude", "deepseek"], ["runtimeOptions", "zai"], ["read", "zai", "codex"]]);
});

test("a custom endpoint connection carries its own provider and base URL, and needs no key", async () => {
  const saved = { baseUrl: "https://llm.example/v1", model: "local-model", contextWindow: 32000 };
  const connections = {
    runtimeOptions: async () => {},
    read: async () => saved,
    openCodeEndpoint: async () => ({ apiKey: "", provider: { custom: true, baseUrl: "https://opencode.example/v1" } })
  };
  const assistant = assistantWith({ connections });
  const codex = await assistant.resolveConversationConnection({
    integrationId: "custom",
    assistantSelection: selection("codex", "custom", "local-model")
  });
  const provider = customEndpointProvider("codex", saved);
  assert.equal(codex.providerId, "custom");
  assert.equal(codex.model, "local-model");
  assert.equal(codex.apiKey, undefined);
  assert.deepEqual(codex.provider, provider);
  assert.equal(codex.baseURL, provider.baseUrl);
  assert.deepEqual(
    await assistant.resolveConversationConnection({ integrationId: "custom", assistantSelection: selection("opencode", "custom", "local-model") }),
    {
      providerId: "custom",
      model: "local-model",
      apiKey: "",
      provider: { custom: true, baseUrl: "https://opencode.example/v1" },
      baseURL: "https://opencode.example/v1"
    }
  );
});

test("an OpenCode provider is resolved by the host's assistant runtime with the whole selection", async () => {
  const resolved = [];
  const assistant = assistantWith({
    runtime: { resolveConnection: async value => { resolved.push(value); return { apiKey: "opencode-key" }; } }
  });
  const assistantSelection = selection("opencode", "deepseek", "deepseek-flash");
  assert.deepEqual(
    await assistant.resolveConversationConnection({ integrationId: "deepseek", assistantSelection }),
    { providerId: "deepseek", model: "deepseek-flash", apiKey: "opencode-key" }
  );
  assert.deepEqual(resolved, [assistantSelection]);
});

test("a provider with no key is refused with the reconnect code, never run on a missing credential", async () => {
  for (const [engineId, connections, runtime] of [
    ["claude", { claudeProviderSettings: async () => ({ apiKey: "" }) }, {}],
    ["codex", { runtimeOptions: async () => {}, read: async () => null }, {}],
    ["opencode", {}, { resolveConnection: async () => ({}) }]
  ]) {
    const assistant = assistantWith({ connections, runtime });
    await assert.rejects(
      assistant.resolveConversationConnection({ integrationId: "deepseek", assistantSelection: selection(engineId, "deepseek") }),
      error => error.status === 409
        && error.code === "vibe64_assistant_account_reconnect_required"
        && error.message === "Reconnect the selected AI account before continuing.",
      engineId
    );
  }
});

test("model access is changed only for OpenCode, and only where the host supports it", async () => {
  const forwarded = [];
  const withRuntime = assistantWith({ runtime: { updateModelAccess: async value => { forwarded.push(value); return { ok: true }; } } });
  for (const engineId of ["codex", "claude", undefined]) {
    assert.throws(
      () => withRuntime.updateAssistantModelAccess({ engineId, modelProviderId: "deepseek", unlocked: true }),
      error => error.status === 400 && error.code === "vibe64_assistant_model_access_not_configurable",
      String(engineId)
    );
  }
  assert.deepEqual(forwarded, []);

  assert.throws(
    () => assistantWith().updateAssistantModelAccess({ engineId: "opencode", modelProviderId: "deepseek", unlocked: true }),
    error => error.status === 409 && error.code === "vibe64_assistant_model_access_unavailable"
  );

  assert.deepEqual(
    await withRuntime.updateAssistantModelAccess(
      { engineId: "opencode", modelProviderId: "  deepseek ", unlocked: true },
      { vibe64User: { username: "owner" } }
    ),
    { ok: true }
  );
  await withRuntime.updateAssistantModelAccess({ engineId: "opencode", modelProviderId: "deepseek", unlocked: "yes" });
  assert.deepEqual(forwarded, [
    { engineId: "opencode", modelProviderId: "deepseek", unlocked: true, vibe64User: { username: "owner" } },
    { engineId: "opencode", modelProviderId: "deepseek", unlocked: false, vibe64User: null }
  ]);
});

function providerAccess({ claude, codexAccess, connection, runtime } = {}) {
  return createServiceProviderAccess({
    state: { assistantRuntime: runtime || {} },
    claudeProvider: { assistantAccess: async context => ({ from: "claude", context, ...claude }) },
    codex: { accounts: { assistantAccess: async () => { if (codexAccess instanceof Error) throw codexAccess; return { from: "codex-account", ownerOnly: false, connectionIdentity: "acct-1", ...codexAccess }; } } },
    codexProviderConnections: { connectionFor: async id => connection?.[id] ?? null }
  });
}

test("a session's assistant access is read from the engine that owns it", async () => {
  const claudeContext = { engineId: "claude" };
  assert.deepEqual(
    await providerAccess({ claude: { available: true } }).readAssistantAccess(claudeContext),
    { from: "claude", context: claudeContext, available: true }
  );

  const hostRead = [];
  const hosted = providerAccess({ runtime: { readAssistantAccess: async context => { hostRead.push(context); return { available: true, host: true }; } } });
  const opencodeContext = { engineId: "opencode", assistantSelection: { modelProviderId: "deepseek" } };
  assert.deepEqual(await hosted.readAssistantAccess(opencodeContext), { available: true, host: true });
  assert.deepEqual(hostRead, [opencodeContext]);

  const curated = providerAccess({
    connection: {
      deepseek: { engineStates: { codex: { connected: true, connectionIdentity: "codex-id" }, opencode: { connected: false } } },
      "zai-coding-plan": { engineStates: { codex: { connected: false } } }
    }
  });
  assert.deepEqual(
    await curated.readAssistantAccess({ engineId: "codex", modelProviderId: "deepseek" }),
    { available: true, connectionIdentity: "codex-id", missingAccountLabel: "", ownerOnly: false, endpointCode: "deepseek" }
  );
  assert.deepEqual(
    await curated.readAssistantAccess({ engineId: "codex", assistantSelection: { modelProviderId: "zai-coding-plan" } }),
    { available: false, connectionIdentity: "", missingAccountLabel: "GLM · Coding Plan", ownerOnly: true, endpointCode: "zai-coding-plan" }
  );
});

test("OpenCode reads the custom endpoint's own engine state, not Codex's", async () => {
  const access = providerAccess({
    connection: { custom: { engineStates: { codex: { connected: true, connectionIdentity: "codex-id" }, opencode: { connected: false } } } }
  });
  assert.deepEqual(
    await access.readAssistantAccess({ engineId: "opencode", modelProviderId: "custom" }),
    { available: false, connectionIdentity: "", missingAccountLabel: "Custom endpoint", ownerOnly: true, endpointCode: "custom" }
  );
  assert.equal((await access.readAssistantAccess({ engineId: "codex", modelProviderId: "custom" })).available, true);
});

test("the Codex account's access is merged with its connection, and an unreadable one only counts when it is connected", async () => {
  const connected = providerAccess({
    runtime: { codexConnectionStatus: async () => true },
    codexAccess: { ownerOnly: true }
  });
  assert.deepEqual(
    await connected.readAssistantAccess({ engineId: "codex" }),
    { from: "codex-account", ownerOnly: true, connectionIdentity: "acct-1", available: true, missingAccountLabel: "" }
  );

  const failure = new Error("account unreadable");
  await assert.rejects(
    providerAccess({ runtime: { codexConnectionStatus: async () => true }, codexAccess: failure }).readAssistantAccess({ engineId: "codex" }),
    failure
  );
  assert.deepEqual(
    await providerAccess({ runtime: { codexConnectionStatus: async () => false }, codexAccess: failure }).readAssistantAccess({ engineId: "codex" }),
    { available: false, missingAccountLabel: "Codex (OpenAI)", ownerOnly: true, connectionIdentity: "" }
  );
});
