import assert from "node:assert/strict";
import test from "node:test";
import os from "node:os";
import { startTerminalSession, closeTerminalSession, readTerminalSession } from "@local/vibe64-execution/server/terminalSessions";
import { runWithProjectRequestContext } from "@local/vibe64-core/server/projectRequestContext";

import {
  createSessionAgentManager
} from "../../packages/vibe64-terminals/src/server/agent/sessionAgentManager.js";
import {
  VIBE64_ASSISTANT_SELECTION_METADATA,
  VIBE64_AGENT_PROVIDER_NOT_IMPLEMENTED_CODE
} from "@local/vibe64-runtime/shared";
import { sessionAgentManagerDefaults } from "../fixtures/sessionAgentManagerDefaults.js";

const SESSION_AGENT_PROVIDER_BINDING_CONFLICT_CODE = "vibe64_agent_provider_binding_conflict";

const catalogRevision = `sha256:${"a".repeat(64)}`;

// These policy units exercise the current admitted scope operations against the
// original mocked provider boundary; they do not simulate a native engine.
const executionProfileOptions = { assistantSelection: {
  schema: "vibe64.assistant-selection.v1", engineId: "codex", agentId: "codex",
  modelProviderId: "openai", modelId: "provider-owned-model", variantId: "low", catalogRevision
} };
function executionProfileScope(id) {
  return { id, workdir: `/fixture/helpers/${id}/workdir`, runtimeRoot: `/fixture/helpers/${id}/runtime`,
    stableContext: "Bounded execution profile policy fixture.", environment: {} };
}

test("native replacement blocks terminal and goal bypass while permitting ordinary chat admission after preparation", async () => {
  const calls = [];
  const manager = createSessionAgentManager({ ...sessionAgentManagerDefaults, providers: [{ id: "codex", transportId: "codex_app_server",
    async sendMessage() { calls.push("send"); return { ok: true }; },
    async startTerminal() { calls.push("terminal"); return { ok: true }; },
    async updateGoal() { calls.push("goal"); return { ok: true }; }
  }] });
  const options = { session: { metadata: { assistant_changeover: JSON.stringify({ replacement: { status: "preparing" } }) } } };
  await assert.rejects(manager.sendMessage("one", {}, options), { code: "vibe64_conversation_replacement_pending" });
  options.session.metadata.assistant_changeover = JSON.stringify({ replacement: { status: "ready" } });
  await assert.rejects(manager.startTerminal("one", {}, options), { code: "vibe64_conversation_replacement_briefing_pending" });
  await assert.rejects(manager.updateGoal("one", { action: "resume" }, options), { code: "vibe64_conversation_replacement_briefing_pending" });
  await manager.sendMessage("one", {}, options);
  assert.deepEqual(calls, ["send"]);
});

function routingManagerFixture({
  resolveAssistantUser = sessionAgentManagerDefaults.resolveAssistantUser,
  disconnected = [],
  withoutModels = [],
  withoutToolCalls = []
} = {}) {
  const selection = (engineId, modelProviderId, modelId) => ({ schema: "vibe64.assistant-selection.v1",
    engineId, agentId: engineId, modelProviderId, modelId, variantId: "", catalogRevision });
  const senior = selection("codex", "openai", "gpt-6-astra");
  const junior = selection("codex", "deepseek", "deepseek-flash");
  const team = selection("opencode", "opencode", "big-pickle");
  const helper = selection("opencode", "deepseek", "deepseek-v4-flash");
  const configuration = { schemaVersion: 5, revision: 7, owner: { senior, junior, quickHelper: helper, router: junior,
    colleague: { follows: "senior" }, fix: { follows: "junior" }, explain: { follows: "quickHelper" } },
  nonOwner: { colleague: team, quickHelper: helper, fix: { follows: "colleague" }, explain: { follows: "quickHelper" } } };
  const facts = new Map([senior, junior, team, helper].map((value) => [value.modelId, {
    available: true, ownerOnly: value === senior, connectionIdentity: `connection:${value.modelId}`
  }]));
  const calls = [];
  const manager = createSessionAgentManager({
    ...sessionAgentManagerDefaults,
    resolveAssistantUser,
    readRoutingConfiguration: async () => configuration,
    readAssistantAccess: async (context) => {
      calls.push({ type: "access", ...context });
      return facts.get(context.assistantSelection.modelId);
    },
    providers: ["codex", "opencode"].map((id) => ({ id, transportId: `${id}_server`,
      async capabilities(context, input) {
        calls.push({ type: "catalog", context, input });
        const choices = [senior, junior, team, helper].filter((value) => value.engineId === id &&
          (!input.modelProviderId || input.modelProviderId === value.modelProviderId) &&
          (!input.modelId || input.modelId === value.modelId));
        return { engineId: id, transportId: `${id}_server`, revision: catalogRevision,
          agents: [{ id, mode: "primary" }],
          modelProviders: [...new Set(choices.map((value) => value.modelProviderId))].map((providerId) => ({
            id: providerId, connected: !disconnected.includes(id), models: choices.filter((value) => value.modelProviderId === providerId && !withoutModels.includes(id))
              .map((value) => ({ id: value.modelId, status: "available", variants: [],
                capabilities: { toolcall: !withoutToolCalls.includes(value.modelId) } }))
          })) };
      }
    }))
  });
  const session = { sessionId: "main", metadata: { assistant_selection: JSON.stringify(senior) } };
  const options = { session, vibe64User: { role: "user", username: "member" } };
  const owner = { session, vibe64User: { role: "owner", username: "owner" } };
  return { manager, configuration, facts, calls, options, owner, senior, junior, team, helper };
}

test("the AI setup read lists connected tools, both setups and illustrative decisions without connection identities", async () => {
  const f = routingManagerFixture();
  const view = await f.manager.inspectRoutingConfiguration(f.configuration, f.owner);
  assert.deepEqual(view.engines.map(({ engineId, connected }) => [engineId, connected]), [["codex", true], ["opencode", true]]);
  const { owner, nonOwner } = view.setups;
  assert.equal(owner.roles.senior.value.modelId, "gpt-6-astra");
  assert.deepEqual([owner.roles.colleague.value, owner.roles.colleague.followedRole, owner.roles.colleague.effective.modelId],
    [{ follows: "senior" }, "senior", "gpt-6-astra"]);
  assert.ok(owner.roles.senior.choices.some(({ engineId }) => engineId === "opencode"), "every tool's models are offered");
  assert.ok(owner.roles.senior.choices.some(({ ownerOnly }) => ownerOnly));
  assert.equal(nonOwner.roles.colleague.choices.some(({ ownerOnly }) => ownerOnly), false, "team pickers list only workspace-use models");
  assert.equal(owner.preview.senior.effectiveSelection.modelId, "gpt-6-astra");
  assert.deepEqual([nonOwner.preview.fix.effectiveSelection.modelId, nonOwner.preview.fix.followedRole], ["big-pickle", "colleague"]);
  assert.equal(nonOwner.preview.source_explanation.effectiveSelection.modelId, f.helper.modelId);
  assert.doesNotMatch(JSON.stringify(view), /connectionIdentity|connection:big-pickle/);
  const member = await f.manager.inspectRoutingConfiguration(f.configuration, f.options);
  assert.deepEqual([member.viewer.senior.approvalRequired, member.viewer.senior.effectiveSelection], [true, null]);
  assert.equal(member.viewer.fix.effectiveSelection.modelId, "big-pickle");
  assert.equal(f.manager.binding("main"), "");
  const disconnected = routingManagerFixture({ disconnected: ["codex"] });
  const connected = await disconnected.manager.inspectRoutingConfiguration(disconnected.configuration, disconnected.owner);
  assert.deepEqual(connected.engines.map(({ engineId }) => engineId), ["opencode"]);
  assert.ok(connected.setups.owner.roles.senior.error, "a saved model on a disconnected tool explains itself");
});

test("a personal team model is refused on the setup screen while the owner keeps it", async () => {
  const f = routingManagerFixture();
  f.configuration.nonOwner.colleague = f.senior;
  const view = await f.manager.inspectRoutingConfiguration(f.configuration, f.owner);
  assert.equal(view.setups.nonOwner.roles.colleague.error, "Team members can't use personal plans. Choose a Workspace-use model.");
  assert.equal(view.setups.owner.roles.senior.error, "");
  const member = await f.manager.resolveAssistantPurpose({ purpose: "colleague" }, f.options);
  assert.deepEqual([member.available, member.reasonCode], [false, "vibe64_assistant_owner_required"]);
});

test("a saved model whose account is signed out names that account and AI Accounts, on the setup screen and when used", async () => {
  const f = routingManagerFixture();
  f.facts.set("gpt-6-astra", { available: false, ownerOnly: true, connectionIdentity: "", missingAccountLabel: "Codex (OpenAI)" });
  const refusal = "Codex (OpenAI) isn't connected. Reconnect it in AI Accounts or choose another model.";
  const view = await f.manager.inspectRoutingConfiguration(f.configuration, f.owner);
  assert.equal(view.setups.owner.roles.senior.error, refusal);
  const senior = await f.manager.resolveAssistantPurpose({ purpose: "senior" }, f.owner);
  assert.deepEqual([senior.available, senior.reasonCode, senior.message], [false, "vibe64_assistant_connection_unavailable", refusal]);
});

// The owner, 22 Dec 2026: Senior implements as Junior does, so the setup screen refuses a Senior that cannot call tools.
test("the setup screen refuses a Senior model without tool calls, as it does Junior's", async () => {
  const f = routingManagerFixture({ withoutToolCalls: ["gpt-6-astra"] });
  const view = await f.manager.inspectRoutingConfiguration(f.configuration, f.owner);
  assert.equal(view.setups.owner.roles.senior.error, "Choose a model that supports coding tools.");
  assert.equal(view.setups.owner.roles.junior.error, "");
  assert.equal(view.setups.owner.preview.senior.reasonCode, "vibe64_assistant_capability_unavailable");
});

test("purpose resolution uses the current user role instead of its saved role", async () => {
  const current = { username: "changed-user", role: "member" };
  const f = routingManagerFixture({ resolveAssistantUser: async (actor) => {
    assert.equal(actor.username, current.username);
    return current;
  } });
  const options = { ...f.options, vibe64User: { username: current.username, role: "owner" } };
  const junior = await f.manager.resolveAssistantPurpose({ purpose: "junior" }, options);
  assert.deepEqual([junior.available, junior.approvalRequired], [false, true]);
  const colleague = await f.manager.resolveAssistantPurpose({ purpose: "colleague" }, options);
  assert.equal(colleague.effectiveSelection.modelId, "big-pickle");
  assert.equal(f.calls.filter(({ type }) => type === "access").every(({ vibe64User }) => vibe64User.role === "member"), true);
});

test("curated Codex dispatch validates its models without discovering GPT models", async () => {
  const f = routingManagerFixture();
  f.configuration.owner.senior = f.junior;
  const decision = await f.manager.resolveAssistantPurpose({ purpose: "junior" }, f.owner);
  assert.equal(decision.available, true, decision.message);
  assert.deepEqual(f.calls.filter(({ type }) => type === "catalog").map(({ input }) => input), [{
    modelProviderId: "deepseek", configuredOnly: "true"
  }]);
});

test("native AI admission refreshes the actor and revocation leaves Stop available", async () => {
  let current = { username: "member", role: "member", home: "/current-home" };
  const calls = [];
  const manager = createSessionAgentManager({
    ...sessionAgentManagerDefaults,
    resolveAssistantUser: async (actor) => {
      if (!actor?.username || !current) throw Object.assign(new Error("Actor is no longer available."), { code: "actor_unavailable" });
      return current;
    },
    readAssistantAccess: async () => ({ available: true, ownerOnly: false }),
    providers: [{ id: "codex", transportId: "codex_app_server",
      async sendMessage(context) { calls.push(context.vibe64User); return { ok: true }; },
      async stopConversation() { calls.push("stop"); return { ok: true }; }
    }]
  });
  const options = { vibe64User: { username: "member", role: "owner", home: "/stale-home" } };
  await manager.sendMessage("one", { message: "Code" }, options);
  assert.deepEqual(calls, [current]);
  const access = await manager.assistantAccess("one", options);
  assert.equal(Object.hasOwn(access, "vibe64User"), false);
  current = null;
  await assert.rejects(manager.sendMessage("one", { message: "More" }, options), { code: "actor_unavailable" });
  await manager.stopConversation("one", { conversationId: "native" }, options);
  assert.equal(calls.length, 2);
  assert.equal(calls[1], "stop");
  await runWithProjectRequestContext({ vibe64User: { username: "owner", role: "owner" } }, async () => {
    await assert.rejects(manager.sendMessage("one", { message: "Missing actor" }, { vibe64User: null }), { code: "actor_unavailable" });
  });
  assert.equal(calls.length, 2);
});

test("Quick helper choices and saved assignments include Pickle with current model validation", async () => {
  const f = routingManagerFixture();
  f.configuration.owner.quickHelper = f.team;
  const view = await f.manager.inspectRoutingConfiguration(f.configuration, f.owner);
  const pickle = view.setups.owner.roles.quickHelper.choices.find(({ modelId }) => modelId === "big-pickle");
  assert.equal(pickle.compatibilityError, "");
  assert.equal(view.setups.owner.roles.quickHelper.error, "");
  assert.equal(view.viewer.prompt_hint.available, true);
  f.calls.length = 0;
  const voice = await f.manager.resolveAssistantPurpose({ purpose: "voice_turn" }, f.owner);
  assert.equal(voice.available, true, voice.message);
  assert.equal(voice.effectiveSelection.modelId, "big-pickle");
  assert.deepEqual(voice.executionProfileRequest, { profileId: "helper", workloadId: "voice_turn" });
  assert.equal(f.calls.some(({ type }) => type === "catalog"), true);
});

test("voice preflight rejects missing setup without discovery and validates the actor's own Quick helper", async () => {
  const f = routingManagerFixture();
  const input = { purpose: "voice_turn" };
  delete f.configuration.nonOwner.quickHelper;
  const missing = await f.manager.resolveAssistantPurpose(input, f.options);
  assert.deepEqual([missing.available, missing.reasonCode], [false, "vibe64_team_ai_role_unconfigured"]);
  assert.match(missing.message, /hasn't chosen a Quick helper model for team members/);
  assert.equal(f.calls.some(({ type }) => type === "catalog"), false);
  f.configuration.owner.quickHelper = null;
  assert.match((await f.manager.resolveAssistantPurpose(input, f.owner)).message, /Choose a Quick helper/);
  f.configuration.nonOwner.quickHelper = f.helper;
  const member = await f.manager.resolveAssistantPurpose(input, f.options);
  assert.equal(member.available, true, member.message);
  assert.equal(member.effectiveSelection.modelId, f.helper.modelId);
  const removed = routingManagerFixture({ withoutModels: ["opencode"] });
  const unavailable = await removed.manager.resolveAssistantPurpose(input, removed.options);
  assert.equal(unavailable.available, false, "preflight cannot admit a removed model");
  assert.equal(removed.calls.some(({ type }) => type === "catalog"), true);
});

test("lightweight mode previews cannot bypass model validation at dispatch", async () => {
  const f = routingManagerFixture();
  f.configuration.owner.junior = { ...f.junior, modelId: "removed-model" };
  f.facts.set("removed-model", { ...f.facts.get(f.junior.modelId) });
  const purposes = await f.manager.inspectAssistantPurposes({ mode: "junior" }, f.owner);
  assert.equal(purposes.junior.available, true, "the picker checks connections, not live model availability");
  assert.equal(purposes.junior.effectiveSelection.modelId, "removed-model");
  assert.equal(f.calls.some(({ type }) => type === "catalog"), false);
  const admitted = await f.manager.resolveAssistantPurpose({ purpose: "junior", validateModels: false }, f.owner);
  assert.equal(admitted.available, false, "request input cannot disable dispatch validation");
  assert.match(admitted.message, /available/);
});

test("team members' model catalogue leaves out personal plans", async () => {
  const manager = createSessionAgentManager({
    ...sessionAgentManagerDefaults,
    readAssistantAccess: async ({ modelProviderId }) => ({ available: true, ownerOnly: modelProviderId === "anthropic", connectionIdentity: "c" }),
    providers: [{ id: "claude", transportId: "claude_cli", async capabilities() {
      return { engineId: "claude", transportId: "claude_cli", revision: catalogRevision, agents: [],
        modelProviders: ["anthropic", "deepseek", "zai"].map((id) => ({ id, connected: id !== "zai", models: [{ id: `${id}-model`, status: "available", variants: [] }] })),
        page: { hasMore: false, nextCursor: "" } };
    } }] });
  const providers = async (vibe64User) => (await manager.listCapabilities({ engineId: "claude", allConnectedModels: "true" }, { vibe64User }))
    .engines[0].modelProviders.map(({ id }) => id);
  assert.deepEqual(await providers({ username: "ana", role: "member" }), ["deepseek", "zai"]);
  assert.deepEqual(await providers({ username: "tony", role: "owner" }), ["anthropic", "deepseek", "zai"]);
});

test("routing preview loads every connected OpenCode model page and refuses mixed catalogue revisions", async () => {
  const calls = [];
  let changed = false;
  const manager = createSessionAgentManager({ ...sessionAgentManagerDefaults, readAssistantAccess: async () => ({ available: true, ownerOnly: false, connectionIdentity: "shared-connection" }),
    providers: [{ id: "opencode", transportId: "opencode_server", async capabilities(_context, input) {
      calls.push(input);
      const providerId = input.modelProviderId || "opencode";
      const models = input.modelProviderId ? [{ id: input.cursor ? "later-model" : "first-model", status: "available", variants: [] }] : [];
      return { engineId: "opencode", transportId: "opencode_server", revision: input.cursor && changed ? `sha256:${"b".repeat(64)}` : catalogRevision,
        agents: [{ id: "build", mode: "primary" }], modelProviders: input.modelProviderId
          ? [{ id: providerId, connected: true, models }]
          : ["opencode", "deepseek"].map((id) => ({ id, connected: true, models: [] })),
        page: { hasMore: Boolean(input.modelProviderId && !input.cursor), nextCursor: input.modelProviderId && !input.cursor ? "second" : "" } };
    } }] });
  const configuration = { schemaVersion: 5, revision: 1, owner: {}, nonOwner: {} };
  const view = await manager.inspectRoutingConfiguration(configuration);
  const choices = view.setups.owner.roles.junior.choices;
  assert.equal(choices.length, 4);
  assert.deepEqual(choices.filter(({ modelId }) => modelId === "later-model").map(({ modelProviderId }) => modelProviderId), ["opencode", "deepseek"]);
  assert.equal(calls.length, 5);
  const catalog = await manager.listCapabilities({ engineId: "opencode", allConnectedModels: "true" });
  assert.equal(catalog.engines[0].modelProviders.flatMap(row => row.models).length, 4);
  assert.equal(catalog.engines[0].page.hasMore, false);
  changed = true;
  await assert.rejects(manager.listCapabilities({ engineId: "opencode", allConnectedModels: "true" }), /catalogue changed/);
  const invalid = await manager.inspectRoutingConfiguration(configuration);
  assert.equal(invalid.engines[0].engineId, "opencode", "a new connection's catalogue failure remains visible before it has routing settings");
  assert.match(invalid.engines[0].error, /catalogue changed/);
  assert.deepEqual(invalid.setups.owner.roles.junior.choices, []);
});

test("a team member reaches only workspace-use connections and never the owner's personal selection", async () => {
  const f = routingManagerFixture();
  const access = await f.manager.requireAssistantAccessForSelection(f.team, f.options);
  assert.equal(access.engineId, "opencode");
  assert.equal(access.connectionIdentity, "connection:big-pickle");
  await assert.rejects(f.manager.requireAssistantAccessForSelection(f.senior, f.options), { code: "vibe64_assistant_owner_required" });
  assert.equal(f.manager.binding("main"), "", "preview never binds the main conversation");
});

test("captured member and preview actors do not inherit an ambient owner's access", async () => {
  const f = routingManagerFixture();
  await runWithProjectRequestContext({ vibe64User: { role: "owner" } }, async () => {
    const result = await f.manager.resolveAssistantPurpose({ purpose: "colleague", actor: { role: "owner" } }, f.options);
    assert.equal(result.effectiveSelection.modelId, "big-pickle");
    assert.ok(f.calls.filter(({ type }) => type === "access").every(({ vibe64User }) => vibe64User.username === "member"));
    assert.ok(f.calls.filter(({ type }) => type === "catalog").every(({ context }) => context.vibe64User.username === "member"));
    assert.equal((await f.manager.resolveAssistantPurpose({ purpose: "senior" }, f.options)).approvalRequired, true);
    await assert.rejects(f.manager.requireAssistantAccessForSelection(f.senior, f.options), { code: "vibe64_assistant_owner_required" });
  });
  const owner = await f.manager.resolveAssistantPurpose({ purpose: "senior" }, f.owner);
  assert.equal(owner.effectiveSelection.modelId, "gpt-6-astra");
  await runWithProjectRequestContext({ vibe64User: f.options.vibe64User }, async () => {
    const member = await f.manager.resolveAssistantPurpose({ purpose: "senior", actor: { role: "owner" } }, {
      session: f.options.session, vibe64User: null
    });
    assert.equal(member.approvalRequired, true, "empty optional user does not erase authenticated context");
  });
});

test("purpose resolution merges exact OpenCode models without consulting its first catalogue page", async () => {
  const f = routingManagerFixture();
  Object.assign(f.configuration.owner, { senior: f.team, junior: f.helper });
  const result = await f.manager.resolveAssistantPurpose({ purpose: "junior" }, f.owner);
  assert.equal(result.available, true, result.message);
  assert.equal(result.seniorJuniorPair.senior.effectiveSelection.modelId, "big-pickle");
  assert.equal(result.seniorJuniorPair.junior.effectiveSelection.modelId, "deepseek-v4-flash");
  assert.deepEqual(f.calls.filter(({ type }) => type === "catalog").map(({ input }) => input.modelId), ["big-pickle", "deepseek-v4-flash"]);
});

test("independent Router and Quick helper resolve exact destinations without reading unrelated roles", async () => {
  const f = routingManagerFixture();
  const helper = await f.manager.resolveAssistantPurpose({ purpose: "prompt_hint" }, f.options);
  assert.equal(helper.available, true, helper.message);
  assert.equal(helper.effectiveSelection.modelId, f.helper.modelId);
  assert.deepEqual(helper.executionProfileRequest, { profileId: "helper", workloadId: "prompt_hint" });
  assert.deepEqual(f.calls.filter(({ type }) => type === "catalog").map(({ input }) => input), [{
    modelProviderId: "deepseek", modelId: "deepseek-v4-flash", limit: "1"
  }]);
  assert.deepEqual(f.calls.filter(({ type }) => type === "access").map(({ assistantSelection }) => assistantSelection.modelId), [f.helper.modelId]);
  f.calls.length = 0;
  const router = await f.manager.resolveAssistantPurpose({ purpose: "request_routing" }, f.owner);
  assert.equal(router.effectiveSelection.modelId, f.junior.modelId);
  assert.deepEqual(f.calls.filter(({ type }) => type === "access").map(({ assistantSelection }) => assistantSelection.modelId), [f.junior.modelId]);
  assert.equal(f.manager.binding("main"), "");
});

test("runtime resolution previews unsaved settings and never substitutes an unavailable model", async () => {
  const f = routingManagerFixture();
  const input = { purpose: "auto" };
  const automatic = await f.manager.resolveAssistantPurpose(input, f.owner);
  assert.equal(automatic.available, true, automatic.message);
  assert.equal(automatic.seniorJuniorPair.senior.effectiveSelection.modelId, f.senior.modelId);
  const draft = structuredClone(f.configuration);
  draft.owner.senior = f.junior;
  const preview = await f.manager.resolveAssistantPurpose(input, { ...f.owner, configuration: draft });
  assert.equal(preview.seniorJuniorPair.senior.effectiveSelection.modelId, f.junior.modelId);
  assert.equal(f.configuration.owner.senior.modelId, "gpt-6-astra");
  f.facts.get(f.junior.modelId).available = false;
  const unavailable = await f.manager.resolveAssistantPurpose({ purpose: "junior" }, f.owner);
  assert.deepEqual([unavailable.available, unavailable.reasonCode], [false, "vibe64_assistant_connection_unavailable"]);
  assert.equal(Object.hasOwn(unavailable, "backupUsed"), false);
});

function providerCapabilities(engineId, transportId, {
  connected = true
} = {}) {
  return {
    agents: [{ id: engineId, mode: "primary" }],
    authentication: { modes: [engineId === "codex" ? "oauth" : "api-key"] },
    defaults: {
      agentId: engineId,
      modelId: "model-1",
      modelProviderId: engineId === "codex" ? "openai" : "deepseek",
      variantId: "high"
    },
    engineId,
    health: { status: "ready" },
    label: engineId,
    modelProviders: [{
      connected,
      id: engineId === "codex" ? "openai" : "deepseek",
      models: [{
        id: "model-1",
        variants: [{ id: "high" }]
      }]
    }],
    revision: catalogRevision,
    transportId
  };
}

test("session agent manager keeps receipt inspection available after personal inference access is lost", async () => {
  for (const [engineId, transportId] of [
    ["codex", "codex_app_server"], ["opencode", "opencode_server"], ["claude", "claude_stream_json"]
  ]) {
    const calls = [];
    const manager = createSessionAgentManager({
      ...sessionAgentManagerDefaults,
      readAssistantAccess: async () => ({ ownerOnly: true }),
      providers: [{ id: engineId, transportId,
        async inspectMessageAdmission(context, input) {
          calls.push({ context, input });
          return { ok: true, admission: "unknown" };
        }
      }]
    });
    const input = { messageId: "continuation", threadId: "original-thread" };
    const options = { agentSettings: { providerId: engineId }, vibe64User: { role: "user", username: "member" } };
    const result = await manager.inspectMessageAdmission("session-1", input, options);
    assert.equal(result.admission, "unknown");
    assert.equal(calls.length, 1);
    assert.deepEqual(calls[0].input, input);
    assert.equal(calls[0].context.vibe64User.role, "user");
    assert.equal(calls[0].context.sessionId, "session-1");
  }
});

test("session agent manager sends a message through the selected provider", async () => {
  let received = null;
  const manager = createSessionAgentManager({
    ...sessionAgentManagerDefaults,
    providers: [{
      id: "codex",
      transportId: "codex_app_server",
      async sendMessage(context, input) {
        received = { context, input };
        return {
          delivered: true,
          ok: true
        };
      }
    }]
  });
  const turnOwnership = {
    threadId: "thread-1",
    turnId: "turn-1"
  };

  const result = await manager.sendMessage("session-1", {
    message: "Continue"
  }, {
    agentSettings: {
      providerId: "codex"
    },
    turnOwnership
  });

  assert.equal(received.input.message, "Continue");
  assert.deepEqual(received.context.turnOwnership, turnOwnership);
  assert.equal(result.delivered, true);
  assert.equal(result.providerId, "codex");
  assert.equal(result.transportId, "codex_app_server");
});

test("session agent manager exposes provider-owned renewal primitives with trusted context", async () => {
  const calls = [];
  const runtime = { stateRoot: "/runtime/project" };
  const session = { sessionId: "session-1" };
  const manager = createSessionAgentManager({
    ...sessionAgentManagerDefaults,
    providers: [{
      id: "codex",
      transportId: "codex_app_server",
      async generateSessionRenewalHandover(context, input) {
        calls.push(["generate", context, input]);
        return { ok: true, turnId: "turn-old" };
      },
      async releaseRenewalPredecessorProcessExitProof(context, input) {
        calls.push(["release-proof", context, input]);
        return { ok: true, released: true };
      },
      async releaseRenewalPredecessorAttachments(context, input) {
        calls.push(["release-attachments", context, input]);
        return { ok: true, released: true };
      },
      async releaseRenewalSuccessorProcessExitProof(context, input) {
        calls.push(["release-successor-proof", context, input]);
        return { ok: true, released: true };
      },
      async seedSessionRenewalHandover(context, input) {
        calls.push(["seed", context, input]);
        return { ok: true, turnId: "turn-new" };
      }
    }]
  });
  const options = { runtime, session };

  const generated = await manager.generateSessionRenewalHandover(
    session.sessionId,
    { operationId: "renewal:generate" },
    options
  );
  const seeded = await manager.seedSessionRenewalHandover(
    session.sessionId,
    { operationId: "renewal:seed" },
    options
  );
  const attachmentsReleased = await manager.releaseRenewalPredecessorAttachments(
    session.sessionId,
    { renewalId: "renewal-1" },
    options
  );
  const released = await manager.releaseRenewalPredecessorProcessExitProof(
    session.sessionId,
    { renewalId: "renewal-1" },
    options
  );
  const successorAuthorization = { renewalId: "renewal-1", successorSessionId: session.sessionId };
  const successorReleased = await manager.releaseRenewalSuccessorProcessExitProof(
    session.sessionId,
    {
      authorization: successorAuthorization,
      renewalId: "renewal-1"
    },
    options
  );

  assert.equal(generated.turnId, "turn-old");
  assert.equal(seeded.turnId, "turn-new");
  assert.equal(attachmentsReleased.released, true);
  assert.equal(released.released, true);
  assert.equal(successorReleased.released, true);
  assert.deepEqual(calls.map(([name]) => name), [
    "generate",
    "seed",
    "release-attachments",
    "release-proof",
    "release-successor-proof"
  ]);
  assert.equal(calls[0][1].runtime, runtime);
  assert.equal(calls[0][1].session, session);
  assert.equal(calls[1][1].runtime, runtime);
  assert.equal(calls[1][1].session, session);
  assert.equal(calls[2][1].runtime, runtime);
  assert.equal(calls[2][1].session, session);
  assert.equal(calls[2][2].renewalId, "renewal-1");
  assert.equal(calls[3][1].runtime, runtime);
  assert.equal(calls[3][1].session, session);
  assert.equal(calls[3][2].renewalId, "renewal-1");
  assert.equal(calls[4][1].runtime, runtime);
  assert.equal(calls[4][1].session, session);
  assert.equal(calls[4][2].authorization, successorAuthorization);
  assert.equal(calls[4][2].renewalId, "renewal-1");
  assert.equal(manager.binding(session.sessionId), "");
});

test("session agent manager exposes focused provider conversations", async () => {
  const calls = [];
  const onEvent = () => null;
  const manager = createSessionAgentManager({
    ...sessionAgentManagerDefaults,
    providers: [{
      id: "codex",
      transportId: "codex_app_server",
      async createConversation(context, input) {
        calls.push(["create", context, input]);
        return {
          conversationId: "conversation-1",
          ok: true
        };
      },
      async startConversationTurn(context, input) {
        calls.push(["start", context, input]);
        return {
          ok: true,
          runId: "run-1"
        };
      },
      async waitForConversationTurn(context, input) {
        calls.push(["wait", context, input]);
        return {
          message: "Done",
          ok: true
        };
      }
    }]
  });
  const options = {
    onEvent
  };

  const created = await manager.createConversation("session-1", {}, options);
  const started = await manager.startConversationTurn("session-1", {
    conversationId: created.conversationId,
    message: "Do the task."
  }, options);
  const result = await manager.waitForConversationTurn("session-1", {
    conversationId: created.conversationId,
    runId: started.runId
  }, options);

  assert.equal(result.message, "Done");
  assert.deepEqual(calls.map(([name]) => name), ["create", "start", "wait"]);
  assert.equal(calls[2][1].onEvent, onEvent);
});

test("session agent manager exposes active Temporary AI conversation state", async () => {
  let receivedContext = null;
  const manager = createSessionAgentManager({
    ...sessionAgentManagerDefaults,
    providers: [{
      id: "codex",
      transportId: "codex_app_server",
      async hasActiveTemporaryConversation(context) {
        receivedContext = context;
        return {
          active: true,
          ok: true
        };
      }
    }]
  });

  const state = await manager.hasActiveTemporaryConversation("session-1", {}, {
    runtime: { stateRoot: "/runtime" },
    session: { sessionId: "session-1" }
  });

  assert.equal(state.active, true);
  assert.equal(state.providerId, "codex");
  assert.equal(receivedContext.session.sessionId, "session-1");
});

test("session agent manager rejects unavailable providers", async () => {
  const manager = createSessionAgentManager({
    ...sessionAgentManagerDefaults,
    providers: [{
      id: "codex",
      transportId: "codex_app_server",
      async sendMessage() {
        throw new Error("Codex must not be called.");
      }
    }]
  });

  await assert.rejects(
    manager.sendMessage("session-1", {
      message: "Hello"
    }, {
      providerId: "opencode"
    }),
    (error) => error?.code === VIBE64_AGENT_PROVIDER_NOT_IMPLEMENTED_CODE
  );
});

test("shared assistant verification authorizes every caller before joining provider work", async () => {
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  const callers = [];
  let checks = 0;
  const manager = createSessionAgentManager({
    ...sessionAgentManagerDefaults,
    async readAssistantAccess(context) {
      callers.push(context.vibe64User.username);
      return { ownerOnly: true };
    },
    providers: [{
      id: "codex",
      transportId: "codex_app_server",
      async ensureSession() {
        checks += 1;
        entered.resolve();
        await release.promise;
        return { ok: true };
      }
    }]
  });
  const owner = { vibe64User: { role: "owner", username: "owner" } };
  const first = manager.ensureSession("session-1", owner);
  await entered.promise;
  const second = manager.ensureSession("session-1", owner);
  try {
    await assert.rejects(manager.ensureSession("session-1", {
      vibe64User: { role: "user", username: "member" }
    }), { code: "vibe64_assistant_owner_required" });
  } finally {
    release.resolve();
  }
  assert.ok((await Promise.all([first, second])).every((result) => result.ok));
  assert.equal(checks, 1);
  assert.deepEqual(callers, ["owner", "owner", "member"]);
});

test("session agent manager keeps one provider bound to a session", async () => {
  const adapter = (id) => ({
    id,
    transportId: `${id}_transport`,
    async ensureSession() {
      return { ok: true };
    }
  });
  const manager = createSessionAgentManager({
    ...sessionAgentManagerDefaults,
    providers: [adapter("codex"), adapter("opencode")]
  });

  await manager.ensureSession("session-1", {
    providerId: "codex"
  });
  await assert.rejects(
    manager.ensureSession("session-1", {
      providerId: "opencode"
    }),
    (error) => error?.code === SESSION_AGENT_PROVIDER_BINDING_CONFLICT_CODE
  );
});

test("session agent manager treats durable engine metadata as authoritative", async () => {
  const calls = [];
  const adapter = (id) => ({
    id,
    transportId: `${id}_transport`,
    async sendMessage(context) {
      calls.push([id, context.assistantSelection]);
      return { ok: true };
    }
  });
  const manager = createSessionAgentManager({
    ...sessionAgentManagerDefaults,
    providers: [adapter("codex"), adapter("opencode")]
  });
  const selection = {
    agentId: "build",
    catalogRevision,
    engineId: "opencode",
    modelId: "deepseek-chat",
    modelProviderId: "deepseek",
    schema: "vibe64.assistant-selection.v1",
    variantId: "high"
  };
  const session = {
    metadata: {
      [VIBE64_ASSISTANT_SELECTION_METADATA]: JSON.stringify(selection)
    },
    sessionId: "session-1"
  };

  const result = await manager.sendMessage(session.sessionId, { message: "Hello" }, {
    agentSettings: { providerId: "codex" },
    session
  });

  assert.equal(result.engineId, "opencode");
  assert.deepEqual(calls, [["opencode", selection]]);
  await assert.rejects(
    manager.sendMessage(session.sessionId, { message: "No" }, {
      engineId: "codex",
      session
    }),
    (error) => error.code === SESSION_AGENT_PROVIDER_BINDING_CONFLICT_CODE
  );
});

test("session agent manager replaces a provisional binding with durable engine metadata", async () => {
  const calls = [];
  const adapter = (id) => ({
    id,
    transportId: `${id}_transport`,
    async ensureSession() {
      calls.push(id);
      return { ok: true };
    }
  });
  const manager = createSessionAgentManager({
    ...sessionAgentManagerDefaults,
    providers: [adapter("codex"), adapter("opencode")]
  });

  await manager.ensureSession("session-1");
  const session = {
    metadata: {
      [VIBE64_ASSISTANT_SELECTION_METADATA]: JSON.stringify({
        agentId: "build",
        catalogRevision,
        engineId: "opencode",
        modelId: "deepseek-chat",
        modelProviderId: "deepseek",
        schema: "vibe64.assistant-selection.v1",
        variantId: "high"
      })
    },
    sessionId: "session-1"
  };
  const result = await manager.ensureSession(session.sessionId, {
    session
  });

  assert.deepEqual(calls, ["codex", "opencode"]);
  assert.equal(result.engineId, "opencode");
  assert.equal(manager.binding(session.sessionId), "opencode");
});

test("session agent manager resolves live engine capabilities without fallback", async () => {
  const manager = createSessionAgentManager({
    ...sessionAgentManagerDefaults,
    providers: [{
      id: "codex",
      transportId: "codex_app_server",
      async capabilities() {
        return providerCapabilities("codex", "codex_app_server");
      }
    }, {
      id: "opencode",
      transportId: "opencode_server",
      async capabilities() {
        return providerCapabilities("opencode", "opencode_server");
      }
    }]
  });

  const catalog = await manager.listCapabilities();
  assert.deepEqual(catalog.engines.map((engine) => engine.engineId), ["codex", "opencode"]);
  assert.deepEqual(await manager.resolveSelection({
    engineId: "opencode",
    modelId: "model-1",
    modelProviderId: "deepseek"
  }), {
    agentId: "opencode",
    catalogRevision,
    engineId: "opencode",
    modelId: "model-1",
    modelProviderId: "deepseek",
    schema: "vibe64.assistant-selection.v1",
    variantId: "high"
  });
  await assert.rejects(
    manager.resolveSelection({
      engineId: "opencode",
      modelId: "made-up",
      modelProviderId: "deepseek"
    }),
    (error) => error.code === "vibe64_assistant_selection_unavailable"
  );
});

test("a Models choice from the whole catalogue resolves although one provider's page has another revision", async () => {
  const wholeRevision = `sha256:${"c".repeat(64)}`;
  const manager = createSessionAgentManager({ ...sessionAgentManagerDefaults, providers: [{ id: "claude", transportId: "claude_cli", async capabilities(_context, input) {
    return { engineId: "claude", transportId: "claude_cli", revision: input.modelProviderId ? catalogRevision : wholeRevision,
      agents: [{ id: "claude", mode: "primary" }], defaults: { agentId: "claude", modelProviderId: "deepseek", modelId: "pro" },
      modelProviders: [{ id: "deepseek", connected: true, models: [{ id: "pro", status: "available", variants: [{ id: "high" }] }] }] };
  } }] });
  const choice = { engineId: "claude", modelProviderId: "deepseek", modelId: "pro", variantId: "high" };
  assert.equal((await manager.resolveSelection({ ...choice, catalogRevision: wholeRevision })).catalogRevision, wholeRevision);
  assert.equal((await manager.resolveSelection({ ...choice, catalogRevision })).catalogRevision, catalogRevision);
  await assert.rejects(manager.resolveSelection({ ...choice, catalogRevision: `sha256:${"d".repeat(64)}` }),
    (error) => error.code === "vibe64_assistant_catalog_stale");
});

test("session agent manager reconciles each durable engine separately", async () => {
  const calls = [];
  const adapter = (id) => ({
    id,
    transportId: `${id}_transport`,
    async reconcileSessions(_context, sessions) {
      calls.push([id, sessions.map((session) => session.sessionId)]);
      return { count: sessions.length, ok: true };
    }
  });
  const selectionMetadata = (engineId) => ({
    [VIBE64_ASSISTANT_SELECTION_METADATA]: JSON.stringify({
      agentId: engineId,
      catalogRevision,
      engineId,
      modelId: "model-1",
      modelProviderId: engineId === "codex" ? "openai" : "deepseek",
      schema: "vibe64.assistant-selection.v1",
      variantId: "high"
    })
  });
  const manager = createSessionAgentManager({
    ...sessionAgentManagerDefaults,
    providers: [adapter("codex"), adapter("opencode")]
  });

  const result = await manager.reconcileSessions([
    { metadata: selectionMetadata("opencode"), sessionId: "open-1" },
    { metadata: selectionMetadata("codex"), sessionId: "codex-1" },
    { metadata: selectionMetadata("opencode"), sessionId: "open-2" }
  ]);

  assert.deepEqual(calls, [
    ["opencode", ["open-1", "open-2"]],
    ["codex", ["codex-1"]]
  ]);
  assert.equal(result.results.length, 2);
});

test("session agent manager describes providers without binding a session", async () => {
  const manager = createSessionAgentManager({
    ...sessionAgentManagerDefaults,
    providers: [{
      id: "codex",
      transportId: "codex_app_server",
      async describeProvider() {
        return {
          accountIdentitySignature: `sha256:${"b".repeat(64)}`,
          providerId: "codex",
          transportId: "codex_app_server"
        };
      }
    }]
  });

  assert.deepEqual(await manager.describeProvider(), {
    accountIdentitySignature: `sha256:${"b".repeat(64)}`,
    providerId: "codex",
    transportId: "codex_app_server"
  });
  assert.equal(manager.binding("session-1"), "");
});

test("session agent manager binds and delegates authoritative provider descriptions", async () => {
  let received = null;
  const manager = createSessionAgentManager({
    ...sessionAgentManagerDefaults,
    providers: [{
      id: "codex",
      transportId: "codex_app_server",
      async describeProvider(context) {
        received = context;
        return {
          accountIdentitySignature: `sha256:${"a".repeat(64)}`,
          providerId: "codex",
          transportId: "codex_app_server"
        };
      }
    }, {
      id: "other",
      transportId: "other_transport"
    }]
  });
  const session = { sessionId: "session-1" };
  const description = await manager.describeProvider({
    providerId: "codex",
    runtime: { stateRoot: "/runtime" },
    session
  });

  assert.deepEqual(description, {
    accountIdentitySignature: `sha256:${"a".repeat(64)}`,
    providerId: "codex",
    transportId: "codex_app_server"
  });
  assert.equal(Object.isFrozen(description), true);
  assert.equal(received.session, session);
  assert.equal(manager.binding("session-1"), "codex");
  await assert.rejects(
    manager.describeProvider({ providerId: "other", session }),
    (error) => error.code === SESSION_AGENT_PROVIDER_BINDING_CONFLICT_CODE
  );
});

test("session agent manager rejects non-fingerprint account descriptions", async () => {
  const manager = createSessionAgentManager({
    ...sessionAgentManagerDefaults,
    providers: [{
      id: "codex",
      transportId: "codex_app_server",
      async describeProvider() {
        return {
          accountIdentitySignature: "credential-shaped-account-identity",
          providerId: "codex",
          transportId: "codex_app_server"
        };
      }
    }]
  });

  await assert.rejects(
    manager.describeProvider({ session: { sessionId: "session-1" } }),
    /did not return a stable account identity/u
  );
});

test("session agent manager never resolves a live model profile before helper cleanup", async () => {
  let deletes = 0;
  let resolutions = 0;
  const manager = createSessionAgentManager({
    ...sessionAgentManagerDefaults,
    providers: [{
      id: "codex",
      transportId: "codex_app_server",
      async deleteDetachedChatThread(_context, input) {
        deletes += 1;
        assert.deepEqual(input.executionProfile, {
          profileId: "helper",
          workloadId: "source_explanation"
        });
        return { ok: true };
      },
      async resolveExecutionProfile() {
        resolutions += 1;
        throw new Error("Cleanup must not consult the live model catalog.");
      }
    }]
  });

  const result = await manager.deleteDetachedChatThread("session-1", {
    executionProfile: {
      profileId: "helper",
      workloadId: "source_explanation"
    },
    threadId: "thread-1"
  });
  assert.equal(result.ok, true);
  assert.equal(deletes, 1);
  assert.equal(resolutions, 0);
});

test("session agent manager rejects malformed helper cleanup markers before provider work", async () => {
  let deletes = 0;
  const manager = createSessionAgentManager({
    ...sessionAgentManagerDefaults,
    providers: [{
      id: "codex",
      transportId: "codex_app_server",
      async deleteDetachedChatThread() {
        deletes += 1;
        throw new Error("Malformed cleanup must not reach the provider.");
      }
    }]
  });

  await assert.rejects(
    manager.deleteDetachedChatThread("session-1", {
      executionProfile: "helper",
      threadId: "thread-1"
    }),
    (error) => (
      error.code === "vibe64_agent_execution_profile_invalid" &&
      error.field === "request"
    )
  );
  assert.equal(deletes, 0);
});

test("session agent manager resolves semantic execution profiles before provider work", async () => {
  const calls = [];
  const abortController = new AbortController();
  const manager = createSessionAgentManager({
    ...sessionAgentManagerDefaults,
    providers: [{
      id: "codex",
      transportId: "codex_app_server",
      async resolveExecutionProfile(context, request) {
        calls.push(["resolve", context, request]);
        return {
          limits: {
            maxInputCharacters: 10_000,
            maxOutputCharacters: 1_000,
            timeoutMs: 30_000
          },
          model: "provider-owned-model",
          policy: {
            environmentAccess: false,
            networkAccess: false,
            repositoryWrite: false,
            tools: "none"
          },
          profileId: request.profileId,
          providerId: "codex",
          request: {
            allowProviderModelFallback: false,
            reasoning: true,
            summary: false
          },
          revision: "codex-helper-v1",
          thinking: "low",
          workloadId: request.workloadId
        };
      },
      async createConversation(context, input) {
        calls.push(["run", context, input]);
        return {
          executionProfile: input.executionProfile,
          ok: true,
          text: "Done"
        };
      }
    }]
  });

  const result = await manager.createEphemeralConversation(executionProfileScope("session-1"), {
    executionProfile: {
      profileId: "helper",
      workloadId: "source_explanation"
    },
    prompt: "Explain this source."
  }, { ...executionProfileOptions,
    signal: abortController.signal
  });

  assert.deepEqual(calls.map(([operation]) => operation), ["resolve", "run"]);
  assert.deepEqual(calls[0][2], {
    profileId: "helper",
    workloadId: "source_explanation"
  });
  assert.equal(calls[0][1].signal, abortController.signal);
  assert.equal(calls[1][1].signal, abortController.signal);
  assert.equal(calls[1][2].executionProfile.model, "provider-owned-model");
  assert.equal(result.executionProfile.revision, "codex-helper-v1");
});

test("session agent manager executes its exact pre-resolved profile without resolving again", async () => {
  let resolutions = 0;
  const detachedProfiles = [];
  const providerResolution = {
    limits: {
      maxInputCharacters: 10_000,
      maxOutputCharacters: 1_000,
      timeoutMs: 30_000
    },
    model: "provider-owned-model",
    policy: {
      environmentAccess: false,
      networkAccess: false,
      repositoryWrite: false,
      tools: "none"
    },
    profileId: "helper",
    providerId: "codex",
    request: {
      allowProviderModelFallback: false,
      reasoning: true,
      summary: false
    },
    revision: "codex-helper-v1",
    thinking: "low",
    workloadId: "source_explanation"
  };
  const manager = createSessionAgentManager({
    ...sessionAgentManagerDefaults,
    providers: [{
      id: "codex",
      transportId: "codex_app_server",
      async resolveExecutionProfile() {
        resolutions += 1;
        return providerResolution;
      },
      async createConversation(_context, input) {
        detachedProfiles.push(input.executionProfile);
        return {
          executionProfile: input.executionProfile,
          ok: true,
          text: "Done"
        };
      },
      async startConversationTurn(_context, input) {
        detachedProfiles.push(input.executionProfile);
        return {
          executionProfile: input.executionProfile,
          ok: true,
          text: "Streamed"
        };
      }
    }]
  });

  const resolved = await manager.resolveEphemeralExecutionProfile(executionProfileScope("session-1"), {
    profileId: "helper",
    workloadId: "source_explanation"
  }, executionProfileOptions);
  const result = await manager.createEphemeralConversation(executionProfileScope("session-1"), {
    executionProfile: resolved,
    prompt: "Explain this source."
  }, executionProfileOptions);
  const streamed = await manager.startEphemeralConversationTurn(executionProfileScope("session-1"), {
    executionProfile: resolved,
    prompt: "Explain this source again."
  }, executionProfileOptions);

  assert.equal(resolutions, 1);
  assert.equal(Object.isFrozen(resolved), true);
  assert.deepEqual(detachedProfiles, [providerResolution, providerResolution]);
  assert.deepEqual(result.executionProfile, providerResolution);
  assert.deepEqual(streamed.executionProfile, providerResolution);
});

test("session agent manager rejects copied, forged, and cross-session pre-resolved profiles", async () => {
  let detachedTurns = 0;
  const providerResolution = {
    limits: {
      maxInputCharacters: 10_000,
      maxOutputCharacters: 1_000,
      timeoutMs: 30_000
    },
    model: "provider-owned-model",
    policy: {
      environmentAccess: false,
      networkAccess: false,
      repositoryWrite: false,
      tools: "none"
    },
    profileId: "helper",
    providerId: "codex",
    request: {
      allowProviderModelFallback: false,
      reasoning: true,
      summary: false
    },
    revision: "codex-helper-v1",
    thinking: "low",
    workloadId: "source_explanation"
  };
  const manager = createSessionAgentManager({
    ...sessionAgentManagerDefaults,
    providers: [{
      id: "codex",
      transportId: "codex_app_server",
      async closeSession() {
        return { closed: true, ok: true };
      },
      async resolveExecutionProfile() {
        return providerResolution;
      },
      async createConversation() {
        detachedTurns += 1;
        return { ok: true };
      }
    }]
  });
  const resolved = await manager.resolveEphemeralExecutionProfile(executionProfileScope("session-1"), {
    profileId: "helper",
    workloadId: "source_explanation"
  }, executionProfileOptions);

  for (const [sessionId, executionProfile] of [
    ["session-1", providerResolution],
    ["session-1", { ...resolved }],
    ["session-2", resolved]
  ]) {
    await assert.rejects(
      manager.createEphemeralConversation(executionProfileScope(sessionId), {
        executionProfile,
        prompt: "Explain this source."
      }, executionProfileOptions),
      (error) => (
        error.code === "vibe64_agent_execution_profile_invalid" &&
        error.field === "executionProfile"
      )
    );
  }
  await manager.closeSession("session-1");
  await assert.rejects(
    manager.createEphemeralConversation(executionProfileScope("session-1"), {
      executionProfile: resolved,
      prompt: "Do not reuse a profile from a closed session binding."
    }, executionProfileOptions),
    (error) => (
      error.code === "vibe64_agent_execution_profile_invalid" &&
      error.field === "executionProfile"
    )
  );
  assert.equal(detachedTurns, 0);
});

test("session agent manager forwards an exact renewal cleanup context only when explicitly supplied", async () => {
  const closeContexts = [];
  const manager = createSessionAgentManager({
    ...sessionAgentManagerDefaults,
    providers: [{
      async closeSession(context) {
        closeContexts.push(context);
        return { closed: true, ok: true };
      },
      id: "codex",
      transportId: "codex_app_server"
    }]
  });
  const runtime = { id: "runtime" };
  const session = {
    metadata: {
      renewal_id: "renewal-1",
      renewed_from: "source-session"
    },
    sessionId: "renewal-successor",
    status: "renewal_pending"
  };
  const renewalCleanup = {
    renewalId: "renewal-1",
    sourceSessionId: "source-session"
  };

  await manager.closeSession("ordinary-session");
  await manager.closeSession(session.sessionId, {
    preserveProcessExitProof: true,
    renewalCleanup,
    runtime,
    session
  });

  assert.equal(closeContexts[0].runtime, null);
  assert.equal(closeContexts[0].session, null);
  assert.equal(closeContexts[0].renewalCleanup, null);
  assert.equal(closeContexts[0].preserveProcessExitProof, false);
  assert.equal(closeContexts[1].runtime, runtime);
  assert.equal(closeContexts[1].session, session);
  assert.equal(closeContexts[1].renewalCleanup, renewalCleanup);
  assert.equal(closeContexts[1].preserveProcessExitProof, true);
});

test("session agent manager rejects malformed provider resolutions before provider work", async () => {
  let detachedTurns = 0;
  const manager = createSessionAgentManager({
    ...sessionAgentManagerDefaults,
    providers: [{
      id: "codex",
      transportId: "codex_app_server",
      async resolveExecutionProfile(_context, request) {
        return {
          limits: {
            maxInputCharacters: 10_000,
            maxOutputCharacters: 1_000,
            timeoutMs: 30_000
          },
          model: "provider-owned-model",
          policy: {
            environmentAccess: false,
            networkAccess: true,
            repositoryWrite: false,
            tools: "none"
          },
          profileId: request.profileId,
          providerId: "codex",
          request: {
            allowProviderModelFallback: false,
            reasoning: true,
            summary: false
          },
          revision: "codex-helper-v1",
          thinking: "low",
          workloadId: request.workloadId
        };
      },
      async createConversation() {
        detachedTurns += 1;
        throw new Error("Malformed provider resolutions must not reach detached work.");
      }
    }]
  });

  await assert.rejects(
    manager.createEphemeralConversation(executionProfileScope("session-1"), {
      executionProfile: {
        profileId: "helper",
        workloadId: "source_explanation"
      },
      prompt: "Explain this source."
    }, executionProfileOptions),
    (error) => (
      error.code === "vibe64_agent_execution_profile_unsafe" &&
      error.field === "policy.networkAccess"
    )
  );
  assert.equal(detachedTurns, 0);
});

test("session agent manager rejects provider resolution identity mismatches before detached work", async () => {
  const validResolution = {
    limits: {
      maxInputCharacters: 10_000,
      maxOutputCharacters: 1_000,
      timeoutMs: 30_000
    },
    model: "provider-owned-model",
    policy: {
      environmentAccess: false,
      networkAccess: false,
      repositoryWrite: false,
      tools: "none"
    },
    profileId: "helper",
    providerId: "codex",
    request: {
      allowProviderModelFallback: false,
      reasoning: true,
      summary: false
    },
    revision: "codex-helper-v1",
    thinking: "low",
    workloadId: "source_explanation"
  };

  for (const mismatch of [
    {
      field: "profileId",
      value: "interactive",
      verify(error) {
        return error.code === "vibe64_agent_execution_profile_unknown" &&
          error.profileId === "interactive";
      }
    },
    {
      field: "providerId",
      value: "other",
      verify(error) {
        return error.code === "vibe64_agent_execution_profile_invalid" &&
          error.field === "resolution.providerId" &&
          error.expected === "codex" &&
          error.actual === "other";
      }
    },
    {
      field: "workloadId",
      value: "prompt_hint",
      verify(error) {
        return error.code === "vibe64_agent_execution_profile_invalid" &&
          error.field === "resolution.workloadId" &&
          error.expected === "source_explanation" &&
          error.actual === "prompt_hint";
      }
    }
  ]) {
    let detachedTurns = 0;
    const manager = createSessionAgentManager({
      ...sessionAgentManagerDefaults,
      providers: [{
        id: "codex",
        transportId: "codex_app_server",
        async resolveExecutionProfile() {
          return {
            ...validResolution,
            [mismatch.field]: mismatch.value
          };
        },
        async createConversation() {
          detachedTurns += 1;
          throw new Error("Mismatched provider resolutions must not reach detached work.");
        }
      }]
    });

    await assert.rejects(
      manager.createEphemeralConversation(executionProfileScope("session-1"), {
        executionProfile: {
          profileId: "helper",
          workloadId: "source_explanation"
        },
        prompt: "Explain this source."
      }, executionProfileOptions),
      mismatch.verify
    );
    assert.equal(detachedTurns, 0);
  }
});

test("session agent manager validates direct provider resolution identity before attribution", async () => {
  const manager = createSessionAgentManager({
    ...sessionAgentManagerDefaults,
    providers: [{
      id: "codex",
      transportId: "codex_app_server",
      async resolveExecutionProfile(requestContext, request) {
        assert.equal(requestContext.providerId, "codex");
        return {
          limits: {
            maxInputCharacters: 10_000,
            maxOutputCharacters: 1_000,
            timeoutMs: 30_000
          },
          model: "provider-owned-model",
          policy: {
            environmentAccess: false,
            networkAccess: false,
            repositoryWrite: false,
            tools: "none"
          },
          profileId: request.profileId,
          providerId: "other",
          request: {
            allowProviderModelFallback: false,
            reasoning: true,
            summary: false
          },
          revision: "codex-helper-v1",
          thinking: "low",
          workloadId: request.workloadId
        };
      }
    }]
  });

  await assert.rejects(
    manager.resolveExecutionProfile("session-1", {
      profileId: "helper",
      workloadId: "source_explanation"
    }),
    (error) => (
      error.code === "vibe64_agent_execution_profile_invalid" &&
      error.field === "resolution.providerId" &&
      error.expected === "codex" &&
      error.actual === "other"
    )
  );
});

test("session agent manager rejects consumer-owned execution details before provider resolution", async () => {
  let providerCalls = 0;
  const manager = createSessionAgentManager({
    ...sessionAgentManagerDefaults,
    providers: [{
      id: "codex",
      transportId: "codex_app_server",
      async resolveExecutionProfile() {
        providerCalls += 1;
        throw new Error("Malformed semantic requests must not reach the provider.");
      },
      async createConversation() {
        providerCalls += 1;
        throw new Error("Detached work must not start.");
      }
    }]
  });

  await assert.rejects(manager.createEphemeralConversation(executionProfileScope("session-1"), {
    executionProfile: {
      model: "consumer-must-not-control-this",
      profileId: "helper",
      workloadId: "source_explanation"
    },
    prompt: "Explain this source."
  }, executionProfileOptions), (error) => (
    error.code === "vibe64_agent_execution_profile_invalid" &&
    error.field === "request.model"
  ));
  assert.equal(providerCalls, 0);
});

test("session agent manager fails closed when a provider cannot resolve a requested profile", async () => {
  const manager = createSessionAgentManager({
    ...sessionAgentManagerDefaults,
    providers: [{
      id: "codex",
      transportId: "codex_app_server",
      async resolveExecutionProfile() {
        throw new Error("This provider has no helper execution profile.");
      },
      async createConversation() {
        throw new Error("Detached work must not start.");
      }
    }]
  });

  await assert.rejects(
    manager.createEphemeralConversation(executionProfileScope("session-1"), {
      executionProfile: {
        profileId: "helper",
        workloadId: "source_explanation"
      },
      prompt: "Explain this source."
    }, executionProfileOptions),
    /This provider has no helper execution profile/u
  );
});

test("session agent manager surfaces required Codex authentication before helper work starts", async () => {
  let detachedTurns = 0;
  const manager = createSessionAgentManager({
    ...sessionAgentManagerDefaults,
    providers: [{
      id: "codex",
      transportId: "codex_app_server",
      async resolveExecutionProfile() {
        const error = new Error(
          "Codex could not activate the selected account for isolated helper work. Reconnect Codex and retry."
        );
        error.code = "vibe64_codex_helper_auth_unavailable";
        throw error;
      },
      async createConversation() {
        detachedTurns += 1;
        throw new Error("Unauthenticated helper work must not start.");
      }
    }]
  });

  await assert.rejects(
    manager.createEphemeralConversation(executionProfileScope("session-1"), {
      executionProfile: {
        profileId: "helper",
        workloadId: "source_explanation"
      },
      prompt: "Explain this source."
    }, executionProfileOptions),
    (error) => (
      error.code === "vibe64_codex_helper_auth_unavailable" &&
      /Reconnect Codex and retry/u.test(error.message)
    )
  );
  assert.equal(detachedTurns, 0);
});

test("session agent manager gates AI work with only the current connection's ownerOnly flag", async () => {
  async function run({ ownerOnly, role }) {
    let descriptions = 0;
    let sends = 0;
    const manager = createSessionAgentManager({
      ...sessionAgentManagerDefaults,
      readAssistantAccess: async () => ({ ownerOnly }),
      providers: [{
        id: "codex",
        transportId: "codex_app_server",
        async describeProvider() {
          descriptions += 1;
          return {};
        },
        async sendMessage() {
          sends += 1;
          return { delivered: true, ok: true };
        }
      }]
    });
    const options = { vibe64User: { role, username: role } };
    return {
      access: await manager.assistantAccess("session-1", options),
      descriptions: () => descriptions,
      manager,
      options,
      sends: () => sends
    };
  }

  for (const example of [
    { allowed: true, ownerOnly: false, role: "owner" },
    { allowed: true, ownerOnly: false, role: "user" },
    { allowed: true, ownerOnly: true, role: "owner" },
    { allowed: false, ownerOnly: true, role: "user" }
  ]) {
    const harness = await run(example);
    assert.equal(harness.access.canUse, example.allowed);

    if (example.allowed) {
      await harness.manager.sendMessage("session-1", { message: "Hello" }, harness.options);
      assert.equal(harness.sends(), 1);
    } else {
      await assert.rejects(
        harness.manager.describeProvider({
          ...harness.options,
          session: { sessionId: "session-1" }
        }),
        (error) => error.code === "vibe64_assistant_owner_required"
      );
      await assert.rejects(
        harness.manager.sendMessage("session-1", { message: "Hello" }, harness.options),
        (error) => error.code === "vibe64_assistant_owner_required"
      );
      assert.equal(harness.descriptions(), 0);
      assert.equal(harness.sends(), 0);
    }
  }
});

test("session agent manager leaves non-AI reads and cleanup available on personal connections", async () => {
  const calls = [];
  const manager = createSessionAgentManager({
    ...sessionAgentManagerDefaults,
    readAssistantAccess: async () => ({ ownerOnly: true }),
    providers: [{
      id: "codex",
      transportId: "codex_app_server",
      async closeSession() {
        calls.push("close");
        return { closed: true, ok: true };
      },
      async readConversation() {
        calls.push("read");
        return { messages: [], ok: true };
      }
    }]
  });
  const options = { vibe64User: { role: "user", username: "member" } };

  await manager.readConversation("session-1", {}, options);
  await manager.closeSession("session-1", options);

  assert.deepEqual(calls, ["read", "close"]);
});

test("session agent manager authorizes terminal input against its captured connection without session hydration", async () => {
  const accessReads = [];
  const terminalWrites = [];
  const session = {
    metadata: {
      [VIBE64_ASSISTANT_SELECTION_METADATA]: JSON.stringify({
        agentId: "build",
        catalogRevision,
        engineId: "opencode",
        modelId: "model-1",
        modelProviderId: "deepseek",
        schema: "vibe64.assistant-selection.v1",
        variantId: "high"
      })
    },
    sessionId: "session-1"
  };
  const manager = createSessionAgentManager({
    ...sessionAgentManagerDefaults,
    readAssistantAccess: async (context) => {
      accessReads.push(context);
      return { available: true, ownerOnly: false };
    },
    providers: [{
      id: "codex",
      transportId: "codex_app_server"
    }, {
      id: "opencode",
      transportId: "opencode_server",
      async startTerminal() {
        return { id: "terminal-1", ok: true, status: "running" };
      },
      async writeTerminal(context, input) {
        terminalWrites.push({ context, input });
        return { ok: true, written: true };
      }
    }]
  });

  await manager.startTerminal(session.sessionId, {}, {
    session,
    vibe64User: { role: "owner", username: "owner" }
  });
  const result = await manager.writeTerminal(
    session.sessionId,
    "terminal-1",
    "\u0003"
  );

  assert.equal(accessReads.length, 2);
  assert.equal(accessReads[0].modelProviderId, "deepseek");
  assert.equal(accessReads[1].modelProviderId, "deepseek");
  assert.equal(accessReads[1].session, null);
  assert.equal(manager.binding(session.sessionId), "opencode");
  assert.equal(terminalWrites.length, 1);
  assert.equal(terminalWrites[0].context.providerId, "opencode");
  assert.equal(terminalWrites[0].context.assistantAccess.canUse, true);
  assert.equal(terminalWrites[0].input.data, "\u0003");
  assert.equal(result.providerId, "opencode");
});

test("native terminal input never adopts another actor's access, replacement key or routed destination", async () => {
  for (const engineId of ["codex", "claude", "opencode"]) {
    const owner = { role: "owner", username: "owner" };
    const member = { role: "user", username: "member" };
    const selection = { schema: "vibe64.assistant-selection.v1", engineId,
      modelProviderId: "deepseek", modelId: "model-1", agentId: "build", variantId: "high", catalogRevision };
    let access = { available: true, ownerOnly: false, connectionIdentity: "key-1" };
    let writes = 0;
    let closes = 0;
    let starts = 0;
    const manager = createSessionAgentManager({ ...sessionAgentManagerDefaults, defaultProviderId: engineId,
      readAssistantAccess: async ({ assistantSelection }) => {
        assert.equal(assistantSelection.modelProviderId, "deepseek");
        return access;
      },
      providers: [{ id: engineId, transportId: `${engineId}_test`,
        async startTerminal() { starts++; return { ok: true, id: `terminal-${engineId}` }; },
        async writeTerminal() { writes++; return { ok: true }; },
        async closeTerminal() { closes++; return { ok: true }; },
        async readConversation() { return { ok: true }; }
      }]
    });
    const terminalId = `terminal-${engineId}`;
    await manager.startTerminal("session-1", {}, { assistantSelection: selection, vibe64User: owner });
    const input = (actor = member) => manager.writeTerminal("session-1", terminalId, "hello\n", {}, { vibe64User: actor });
    await input();
    assert.equal(writes, 1);
    access = { ...access, ownerOnly: true };
    await assert.rejects(input(), { code: "vibe64_assistant_owner_required" });
    await input(owner);
    access = { ...access, available: false };
    await assert.rejects(input(owner), { code: "vibe64_assistant_connection_unavailable" });
    access = { available: true, ownerOnly: false, connectionIdentity: "key-2" };
    await assert.rejects(input(owner), { code: "vibe64_assistant_connection_changed" });
    await assert.rejects(manager.writeTerminal("other-session", terminalId, "hello\n", {}, { vibe64User: owner }),
      { code: "vibe64_assistant_terminal_reopen_required" });
    access.connectionIdentity = "key-1";
    await manager.readConversation("session-1", {}, { assistantSelection: { ...selection, modelProviderId: "personal" } });
    await assert.rejects(input(), { code: "vibe64_assistant_terminal_reopen_required" });
    // Reusing a live PTY cannot overwrite the original connection or revive it.
    await manager.startTerminal("session-1", {}, { assistantSelection: selection, vibe64User: owner });
    await assert.rejects(input(), { code: "vibe64_assistant_terminal_reopen_required" });
    access.available = false;
    await manager.closeTerminal("session-1", { terminalSessionId: terminalId }, { vibe64User: member });
    assert.equal(closes, 1);
    access.available = true;
    await manager.startTerminal("session-1", {}, { assistantSelection: selection, vibe64User: owner });
    await input();
    assert.equal(writes, 3);
    assert.equal(starts, 3);
  }
});

test("closing a terminal id from another session leaves the owning session's PTY binding and input in place", async () => {
  const owner = { role: "owner", username: "owner" };
  const selection = { schema: "vibe64.assistant-selection.v1", engineId: "opencode",
    modelProviderId: "deepseek", modelId: "model-1", agentId: "build", variantId: "high", catalogRevision };
  const closes = [];
  let writes = 0;
  const manager = createSessionAgentManager({ ...sessionAgentManagerDefaults, defaultProviderId: "opencode",
    readAssistantAccess: async () => ({ available: true, ownerOnly: false, connectionIdentity: "key-1" }),
    providers: [{ id: "opencode", transportId: "opencode_test",
      async startTerminal() { return { ok: true, id: "terminal-1" }; },
      async writeTerminal() { writes++; return { ok: true }; },
      // The execution owner closes only an id it holds in the calling session's namespace.
      async closeTerminal(context) {
        closes.push(context.sessionId);
        return { ok: true, closed: context.sessionId === "session-1" };
      }
    }]
  });
  const input = () => manager.writeTerminal("session-1", "terminal-1", "hello\n", {}, { vibe64User: owner });
  await manager.startTerminal("session-1", {}, { assistantSelection: selection, vibe64User: owner });
  // A browser holding a stale session and terminal pair closes the id from another session.
  await manager.closeTerminal("other-session", { terminalSessionId: "terminal-1" }, { vibe64User: owner });
  await input();
  assert.equal(writes, 1, "the owning session's live PTY still takes input");
  await manager.closeTerminal("session-1", { terminalSessionId: "terminal-1" }, { vibe64User: owner });
  await assert.rejects(input(), { code: "vibe64_assistant_terminal_reopen_required" });
  assert.deepEqual(closes, ["other-session", "session-1"]);
});

test("closing a session forgets every temporary chat's binding it made, however many chats it used", async () => {
  for (const chats of [1, 4]) {
    const manager = createSessionAgentManager({
      ...sessionAgentManagerDefaults,
      providers: [{
        id: "codex",
        transportId: "codex_app_server",
        async readConversation() { return { ok: true }; },
        async closeSession() { return { ok: true }; }
      }]
    });
    const chatIds = Array.from({ length: chats }, (_, index) => `chat-${index + 1}`);
    for (const routingConversationId of chatIds) {
      await manager.readConversation("session-1", {}, { routingConversationId });
    }
    await manager.readConversation("session-2", {}, { routingConversationId: "chat-1" });
    assert.deepEqual(chatIds.map((routingConversationId) => manager.binding("session-1", { routingConversationId })),
      chatIds.map(() => "codex"));
    await manager.closeSession("session-1");
    assert.deepEqual(chatIds.map((routingConversationId) => manager.binding("session-1", { routingConversationId })),
      chatIds.map(() => ""), `${chats} temporary chat bindings are released with their session`);
    assert.equal(manager.binding("session-2", { routingConversationId: "chat-1" }), "codex",
      "another session's chat of the same id keeps its binding");
  }
});

test("plan allowance is private to authorized native plan users", async () => {
  for (const engineId of ["codex", "claude", "opencode"]) {
    for (const ownerOnly of [true, false]) {
      for (const role of ["owner", "user"]) {
        let reads = 0;
        const manager = createSessionAgentManager({
          ...sessionAgentManagerDefaults,
          readAssistantAccess: async () => ({ ownerOnly }),
          providers: [{ id: engineId, transportId: engineId === "codex" ? "codex_app_server" : engineId === "claude" ? "claude_stream_json" : "opencode_server",
            readPlanUsage: engineId === "opencode" ? undefined : async () => { reads += 1; return { status: "available", windows: [] }; }
          }]
        });
        const result = await manager.readPlanUsage("session-1", {
          agentSettings: { providerId: engineId }, vibe64User: { role }
        });
        const allowed = engineId !== "opencode" && ownerOnly && role === "owner";
        assert.equal(reads, allowed ? 1 : 0);
        assert.equal(result.status, allowed ? "available" : "unsupported");
        // The engine's plan names the allowance and its usage page.
        if (allowed) assert.deepEqual([result.providerLabel, result.managementUrl], engineId === "claude"
          ? ["Claude", "https://claude.ai/settings/usage"] : ["Codex", "https://chatgpt.com/codex/settings/usage"]);
      }
    }
  }
});

test("provider balances follow connection access across engines without requiring a personal subscription", async () => {
  for (const engineId of ["codex", "claude", "opencode"]) {
    for (const ownerOnly of [true, false]) {
      for (const role of ["owner", "user"]) {
        const assistantSelection = { schema: "vibe64.assistant-selection.v1", engineId, modelProviderId: "deepseek",
          modelId: "deepseek-chat", agentId: engineId, variantId: "", catalogRevision };
        let reads = 0;
        const manager = createSessionAgentManager({
          ...sessionAgentManagerDefaults,
          readAssistantAccess: async () => ({ ownerOnly }),
          readProviderUsage: async (current) => {
            assert.deepEqual(current, assistantSelection);
            reads++;
            return { status: "available", balances: [{ currency: "USD", amount: "12.40" }], windows: [] };
          },
          providers: [{ id: engineId, transportId: `${engineId}_test`, readPlanUsage: () => assert.fail("Native plan read is unrelated to this key") }]
        });
        const result = await manager.readPlanUsage("session-1", { assistantSelection, vibe64User: { role } });
        const allowed = !ownerOnly || role === "owner";
        assert.equal(reads, allowed ? 1 : 0);
        assert.equal(result.status, allowed ? "available" : "unsupported");
      }
    }
  }
});

test("goal reads and stopping remain available while starting and resuming require model access", async () => {
  for (const engineId of ["codex", "claude", "opencode"]) {
    for (const role of ["owner", "user"]) {
      let reads = 0;
      let writes = 0;
      const manager = createSessionAgentManager({
        ...sessionAgentManagerDefaults,
        readAssistantAccess: async () => ({ ownerOnly: true }),
        providers: [{ id: engineId, transportId: engineId === "codex" ? "codex_app_server" : engineId === "claude" ? "claude_stream_json" : "opencode_server",
          readGoal: engineId === "opencode" ? undefined : async () => { reads += 1; return { status: "available", goal: null }; },
          updateGoal: engineId === "opencode" ? undefined : async () => { writes += 1; return { ok: true }; }
        }]
      });
      const options = { agentSettings: { providerId: engineId }, vibe64User: { role } };
      const supported = engineId !== "opencode";
      await manager.readGoal("session-1", options);
      if (!supported) {
        const captured = [];
        assert.deepEqual(await manager.readGoal("session-1", options), { status: "unsupported", goal: null });
        assert.equal(await manager.readGoal("session-1", { ...options, canonicalGoal: true,
          async onGoalResult(result, target) { captured.push({ result, target }); }
        }), null);
        assert.deepEqual(captured, [{ result: { status: "unsupported", goal: null }, target: {
          segmentId: null, capabilities: { goals: false, goalBudgets: false, goalCommands: {} }
        } }], "An unsupported goal read must capture its own policy target before returning canonical null");
        const failure = new Error("Goal presentation unavailable");
        await assert.rejects(manager.readGoal("session-1", { ...options, canonicalGoal: true,
          async onGoalResult() { throw failure; }
        }), error => error === failure);
      }
      for (const action of ["pause", "cancel"]) {
        if (supported) await manager.updateGoal("session-1", { action }, options);
        else await assert.rejects(manager.updateGoal("session-1", { action }, options));
      }
      for (const action of ["set", "resume"]) {
        if (supported && role === "owner") await manager.updateGoal("session-1", { action }, options);
        else await assert.rejects(manager.updateGoal("session-1", { action }, options));
      }
      assert.equal(reads, supported ? 1 : 0);
      assert.equal(writes, supported ? (role === "owner" ? 4 : 2) : 0);
    }
  }
});

test("goal status and Stop target the retained goal selection without rebinding the visible chat", async () => {
  const selection = { schema: "vibe64.assistant-selection.v1", engineId: "codex", modelProviderId: "openai",
    modelId: "model-1", agentId: "build", variantId: "high", catalogRevision };
  const contexts = [];
  const manager = createSessionAgentManager({
    ...sessionAgentManagerDefaults,
    readAssistantAccess: async () => { throw new Error("Inference is unavailable."); },
    providers: [{ id: "codex", transportId: "codex_app_server",
      async readGoal(context) { contexts.push(context); return { status: "available", goal: { status: "active" } }; },
      async updateGoal(context) { contexts.push(context); return { ok: true }; }
    }, { id: "opencode", transportId: "opencode_server", async readConversation() { return { ok: true }; } }]
  });
  const session = { sessionId: "session-1", metadata: {
    [VIBE64_ASSISTANT_SELECTION_METADATA]: JSON.stringify({ ...selection, engineId: "opencode", modelProviderId: "deepseek" }),
    assistant_routing_goal: JSON.stringify({ status: "paused", selection })
  } };
  const options = { session, vibe64User: { role: "member", username: "member" } };
  await manager.readConversation(session.sessionId, {}, options);
  await manager.readGoal(session.sessionId, options);
  await manager.updateGoal(session.sessionId, { action: "pause" }, options);
  assert.equal(contexts.length, 2);
  for (const context of contexts) {
    assert.equal(context.assistantSelection.engineId, "codex");
    assert.equal(context.vibe64User, options.vibe64User);
    assert.equal(JSON.parse(context.session.metadata.assistant_selection).engineId, "codex");
  }
  assert.equal(manager.binding(session.sessionId), "opencode");
  assert.equal(JSON.parse(session.metadata.assistant_selection).engineId, "opencode");
});

test("purpose availability shares one response's facts and gives team members their own setup", async () => {
  const f = routingManagerFixture();
  const purposes = await f.manager.inspectAssistantPurposes({ mode: "junior" }, f.options);
  for (const purpose of ["senior", "junior", "review", "auto", "request_routing"]) {
    assert.deepEqual([purposes[purpose].available, purposes[purpose].approvalRequired], [false, true], purpose);
  }
  for (const purpose of ["colleague", "fix"]) assert.equal(purposes[purpose].effectiveSelection.modelId, f.team.modelId, purpose);
  for (const purpose of ["prompt_hint", "source_explanation"]) assert.equal(purposes[purpose].effectiveSelection.modelId, f.helper.modelId, purpose);
  assert.equal(purposes.colleague.settingsRevision, 7);
  assert.equal(f.calls.filter(({ type }) => type === "access").length, 2, "each connection/model is inspected once per response");
  assert.equal(f.calls.some(({ type }) => type === "catalog"), false, "the mode picker never waits for provider discovery");
  assert.equal(f.manager.binding("main"), "", "availability never binds the main chat");
  f.facts.get(f.helper.modelId).available = false;
  const refreshed = await f.manager.inspectAssistantPurposes({}, f.options);
  assert.equal(refreshed.prompt_hint.available, false, "a later response reads fresh connection facts");
  assert.equal(refreshed.fix.available, true, "independent role failure does not disable Fix it with AI");
});

test("purpose availability applies an explicit mode override without modifying other modes", async () => {
  const f = routingManagerFixture();
  const override = { ...f.junior, modelId: "deepseek-flash", variantId: "low" };
  const purposes = await f.manager.inspectAssistantPurposes({ mode: "junior", override }, f.owner);
  assert.equal(purposes.junior.effectiveSelection.variantId, "low");
  assert.equal(purposes.review.seniorJuniorPair.junior.effectiveSelection.variantId, "");
  assert.equal(purposes.senior.seniorJuniorPair.junior.effectiveSelection.variantId, "");
  assert.equal(purposes.auto.seniorJuniorPair.junior.effectiveSelection.variantId, "");
  assert.equal(purposes.prompt_hint.effectiveSelection.modelId, f.helper.modelId);
  assert.equal(f.configuration.owner.junior.variantId, "");
});

test("an owner on personal models has every purpose available; dispatch validates only that tool's catalogue", async () => {
  const f = routingManagerFixture();
  Object.assign(f.configuration.owner, { senior: f.senior, junior: f.senior, quickHelper: f.senior, router: f.senior });
  const purposes = await f.manager.inspectAssistantPurposes({ mode: "auto" }, f.owner);
  for (const [purpose, decision] of Object.entries(purposes)) {
    if (purpose === "custom") { assert.equal(decision.available, false); continue; }
    assert.equal(decision.available, true, `${purpose}: ${decision.message}`);
    assert.equal((decision.router || decision.effectiveSelection).modelId, f.senior.modelId, purpose);
  }
  assert.equal(f.calls.some(({ type }) => type === "catalog"), false);
  const admitted = await f.manager.resolveAssistantPurpose({ purpose: "auto", reviewEnabled: true }, f.owner);
  assert.equal(admitted.available, true, admitted.message);
  const catalogs = f.calls.filter(({ type }) => type === "catalog");
  assert.deepEqual(catalogs.map(({ input, context }) => [input.modelProviderId, context.vibe64User.username]), [["openai", "owner"]]);
  await assert.rejects(f.manager.requireAssistantAccessForSelection(f.senior, f.options), { code: "vibe64_assistant_owner_required" });
});


// Original detached admission/profile cases; scoped cases above remain intact.
test("Restored detached: session agent manager resolves semantic execution profiles before provider work", async () => {
  const calls = [];
  const abortController = new AbortController();
  const manager = createSessionAgentManager({
    ...sessionAgentManagerDefaults,
    providers: [{
      id: "codex",
      transportId: "codex_app_server",
      async resolveExecutionProfile(context, request) {
        calls.push(["resolve", context, request]);
        return {
          limits: {
            maxInputCharacters: 10_000,
            maxOutputCharacters: 1_000,
            timeoutMs: 30_000
          },
          model: "provider-owned-model",
          policy: {
            environmentAccess: false,
            networkAccess: false,
            repositoryWrite: false,
            tools: "none"
          },
          profileId: request.profileId,
          providerId: "codex",
          request: {
            allowProviderModelFallback: false,
            reasoning: true,
            summary: false
          },
          revision: "codex-helper-v1",
          thinking: "low",
          workloadId: request.workloadId
        };
      },
      async runDetachedChatTurn(context, input) {
        calls.push(["run", context, input]);
        return {
          executionProfile: input.executionProfile,
          ok: true,
          text: "Done"
        };
      }
    }]
  });

  const result = await manager.runDetachedChatTurn("session-1", {
    executionProfile: {
      profileId: "helper",
      workloadId: "source_explanation"
    },
    prompt: "Explain this source."
  }, {
    signal: abortController.signal
  });

  assert.deepEqual(calls.map(([operation]) => operation), ["resolve", "run"]);
  assert.deepEqual(calls[0][2], {
    profileId: "helper",
    workloadId: "source_explanation"
  });
  assert.equal(calls[0][1].signal, abortController.signal);
  assert.equal(calls[1][1].signal, abortController.signal);
  assert.equal(calls[1][2].executionProfile.model, "provider-owned-model");
  assert.equal(result.executionProfile.revision, "codex-helper-v1");
});

test("Restored detached: session agent manager executes its exact pre-resolved profile without resolving again", async () => {
  let resolutions = 0;
  const detachedProfiles = [];
  const providerResolution = {
    limits: {
      maxInputCharacters: 10_000,
      maxOutputCharacters: 1_000,
      timeoutMs: 30_000
    },
    model: "provider-owned-model",
    policy: {
      environmentAccess: false,
      networkAccess: false,
      repositoryWrite: false,
      tools: "none"
    },
    profileId: "helper",
    providerId: "codex",
    request: {
      allowProviderModelFallback: false,
      reasoning: true,
      summary: false
    },
    revision: "codex-helper-v1",
    thinking: "low",
    workloadId: "source_explanation"
  };
  const manager = createSessionAgentManager({
    ...sessionAgentManagerDefaults,
    providers: [{
      id: "codex",
      transportId: "codex_app_server",
      async resolveExecutionProfile() {
        resolutions += 1;
        return providerResolution;
      },
      async runDetachedChatTurn(_context, input) {
        detachedProfiles.push(input.executionProfile);
        return {
          executionProfile: input.executionProfile,
          ok: true,
          text: "Done"
        };
      },
      async streamDetachedChatTurn(_context, input) {
        detachedProfiles.push(input.executionProfile);
        return {
          executionProfile: input.executionProfile,
          ok: true,
          text: "Streamed"
        };
      }
    }]
  });

  const resolved = await manager.resolveExecutionProfile("session-1", {
    profileId: "helper",
    workloadId: "source_explanation"
  });
  const result = await manager.runDetachedChatTurn("session-1", {
    executionProfile: resolved,
    prompt: "Explain this source."
  });
  const streamed = await manager.streamDetachedChatTurn("session-1", {
    executionProfile: resolved,
    prompt: "Explain this source again."
  });

  assert.equal(resolutions, 1);
  assert.equal(Object.isFrozen(resolved), true);
  assert.deepEqual(detachedProfiles, [providerResolution, providerResolution]);
  assert.deepEqual(result.executionProfile, providerResolution);
  assert.deepEqual(streamed.executionProfile, providerResolution);
});

test("Restored detached: session agent manager rejects copied, forged, and cross-session pre-resolved profiles", async () => {
  let detachedTurns = 0;
  const providerResolution = {
    limits: {
      maxInputCharacters: 10_000,
      maxOutputCharacters: 1_000,
      timeoutMs: 30_000
    },
    model: "provider-owned-model",
    policy: {
      environmentAccess: false,
      networkAccess: false,
      repositoryWrite: false,
      tools: "none"
    },
    profileId: "helper",
    providerId: "codex",
    request: {
      allowProviderModelFallback: false,
      reasoning: true,
      summary: false
    },
    revision: "codex-helper-v1",
    thinking: "low",
    workloadId: "source_explanation"
  };
  const manager = createSessionAgentManager({
    ...sessionAgentManagerDefaults,
    providers: [{
      id: "codex",
      transportId: "codex_app_server",
      async closeSession() {
        return { closed: true, ok: true };
      },
      async resolveExecutionProfile() {
        return providerResolution;
      },
      async runDetachedChatTurn() {
        detachedTurns += 1;
        return { ok: true };
      }
    }]
  });
  const resolved = await manager.resolveExecutionProfile("session-1", {
    profileId: "helper",
    workloadId: "source_explanation"
  });

  for (const [sessionId, executionProfile] of [
    ["session-1", providerResolution],
    ["session-1", { ...resolved }],
    ["session-2", resolved]
  ]) {
    await assert.rejects(
      manager.runDetachedChatTurn(sessionId, {
        executionProfile,
        prompt: "Explain this source."
      }),
      (error) => (
        error.code === "vibe64_agent_execution_profile_invalid" &&
        error.field === "executionProfile"
      )
    );
  }
  await manager.closeSession("session-1");
  await assert.rejects(
    manager.runDetachedChatTurn("session-1", {
      executionProfile: resolved,
      prompt: "Do not reuse a profile from a closed session binding."
    }),
    (error) => (
      error.code === "vibe64_agent_execution_profile_invalid" &&
      error.field === "executionProfile"
    )
  );
  assert.equal(detachedTurns, 0);
});

test("Restored detached: session agent manager rejects malformed provider resolutions before provider work", async () => {
  let detachedTurns = 0;
  const manager = createSessionAgentManager({
    ...sessionAgentManagerDefaults,
    providers: [{
      id: "codex",
      transportId: "codex_app_server",
      async resolveExecutionProfile(_context, request) {
        return {
          limits: {
            maxInputCharacters: 10_000,
            maxOutputCharacters: 1_000,
            timeoutMs: 30_000
          },
          model: "provider-owned-model",
          policy: {
            environmentAccess: false,
            networkAccess: true,
            repositoryWrite: false,
            tools: "none"
          },
          profileId: request.profileId,
          providerId: "codex",
          request: {
            allowProviderModelFallback: false,
            reasoning: true,
            summary: false
          },
          revision: "codex-helper-v1",
          thinking: "low",
          workloadId: request.workloadId
        };
      },
      async runDetachedChatTurn() {
        detachedTurns += 1;
        throw new Error("Malformed provider resolutions must not reach detached work.");
      }
    }]
  });

  await assert.rejects(
    manager.runDetachedChatTurn("session-1", {
      executionProfile: {
        profileId: "helper",
        workloadId: "source_explanation"
      },
      prompt: "Explain this source."
    }),
    (error) => (
      error.code === "vibe64_agent_execution_profile_unsafe" &&
      error.field === "policy.networkAccess"
    )
  );
  assert.equal(detachedTurns, 0);
});

test("Restored detached: session agent manager rejects provider resolution identity mismatches before detached work", async () => {
  const validResolution = {
    limits: {
      maxInputCharacters: 10_000,
      maxOutputCharacters: 1_000,
      timeoutMs: 30_000
    },
    model: "provider-owned-model",
    policy: {
      environmentAccess: false,
      networkAccess: false,
      repositoryWrite: false,
      tools: "none"
    },
    profileId: "helper",
    providerId: "codex",
    request: {
      allowProviderModelFallback: false,
      reasoning: true,
      summary: false
    },
    revision: "codex-helper-v1",
    thinking: "low",
    workloadId: "source_explanation"
  };

  for (const mismatch of [
    {
      field: "profileId",
      value: "interactive",
      verify(error) {
        return error.code === "vibe64_agent_execution_profile_unknown" &&
          error.profileId === "interactive";
      }
    },
    {
      field: "providerId",
      value: "other",
      verify(error) {
        return error.code === "vibe64_agent_execution_profile_invalid" &&
          error.field === "resolution.providerId" &&
          error.expected === "codex" &&
          error.actual === "other";
      }
    },
    {
      field: "workloadId",
      value: "prompt_hint",
      verify(error) {
        return error.code === "vibe64_agent_execution_profile_invalid" &&
          error.field === "resolution.workloadId" &&
          error.expected === "source_explanation" &&
          error.actual === "prompt_hint";
      }
    }
  ]) {
    let detachedTurns = 0;
    const manager = createSessionAgentManager({
      ...sessionAgentManagerDefaults,
      providers: [{
        id: "codex",
        transportId: "codex_app_server",
        async resolveExecutionProfile() {
          return {
            ...validResolution,
            [mismatch.field]: mismatch.value
          };
        },
        async runDetachedChatTurn() {
          detachedTurns += 1;
          throw new Error("Mismatched provider resolutions must not reach detached work.");
        }
      }]
    });

    await assert.rejects(
      manager.runDetachedChatTurn("session-1", {
        executionProfile: {
          profileId: "helper",
          workloadId: "source_explanation"
        },
        prompt: "Explain this source."
      }),
      mismatch.verify
    );
    assert.equal(detachedTurns, 0);
  }
});

test("Restored detached: session agent manager rejects consumer-owned execution details before provider resolution", async () => {
  let providerCalls = 0;
  const manager = createSessionAgentManager({
    ...sessionAgentManagerDefaults,
    providers: [{
      id: "codex",
      transportId: "codex_app_server",
      async resolveExecutionProfile() {
        providerCalls += 1;
        throw new Error("Malformed semantic requests must not reach the provider.");
      },
      async runDetachedChatTurn() {
        providerCalls += 1;
        throw new Error("Detached work must not start.");
      }
    }]
  });

  await assert.rejects(manager.runDetachedChatTurn("session-1", {
    executionProfile: {
      model: "consumer-must-not-control-this",
      profileId: "helper",
      workloadId: "source_explanation"
    },
    prompt: "Explain this source."
  }), (error) => (
    error.code === "vibe64_agent_execution_profile_invalid" &&
    error.field === "request.model"
  ));
  assert.equal(providerCalls, 0);
});

test("Restored detached: session agent manager fails closed when a provider cannot resolve a requested profile", async () => {
  const manager = createSessionAgentManager({
    ...sessionAgentManagerDefaults,
    providers: [{
      id: "codex",
      transportId: "codex_app_server",
      async resolveExecutionProfile() {
        throw new Error("This provider has no helper execution profile.");
      },
      async runDetachedChatTurn() {
        throw new Error("Detached work must not start.");
      }
    }]
  });

  await assert.rejects(
    manager.runDetachedChatTurn("session-1", {
      executionProfile: {
        profileId: "helper",
        workloadId: "source_explanation"
      },
      prompt: "Explain this source."
    }),
    /This provider has no helper execution profile/u
  );
});

test("Restored detached: session agent manager surfaces required Codex authentication before helper work starts", async () => {
  let detachedTurns = 0;
  const manager = createSessionAgentManager({
    ...sessionAgentManagerDefaults,
    providers: [{
      id: "codex",
      transportId: "codex_app_server",
      async resolveExecutionProfile() {
        const error = new Error(
          "Codex could not activate the selected account for isolated helper work. Reconnect Codex and retry."
        );
        error.code = "vibe64_codex_helper_auth_unavailable";
        throw error;
      },
      async runDetachedChatTurn() {
        detachedTurns += 1;
        throw new Error("Unauthenticated helper work must not start.");
      }
    }]
  });

  await assert.rejects(
    manager.runDetachedChatTurn("session-1", {
      executionProfile: {
        profileId: "helper",
        workloadId: "source_explanation"
      },
      prompt: "Explain this source."
    }),
    (error) => (
      error.code === "vibe64_codex_helper_auth_unavailable" &&
      /Reconnect Codex and retry/u.test(error.message)
    )
  );
  assert.equal(detachedTurns, 0);
});

test("OpenCode credential publication drains pending PTY openings and refuses retained terminals before native invalidation", async t => {
  const opening = Promise.withResolvers(), release = Promise.withResolvers();
  const selection = { schema: "vibe64.assistant-selection.v1", engineId: "opencode", modelProviderId: "deepseek",
    modelId: "model", agentId: "build", variantId: "", catalogRevision };
  const calls = [];
  const namespace = "vibe64-opencode:fence-fixture:session";
  let terminal;
  const manager = createSessionAgentManager({ ...sessionAgentManagerDefaults, defaultProviderId: "opencode",
    readAssistantAccess: async () => { opening.resolve(); await release.promise; return { available: true, ownerOnly: false, connectionIdentity: "old-key" }; },
    providers: [{ id: "opencode", transportId: "opencode_test",
      async startTerminal() {
        calls.push("start");
        terminal = await startTerminalSession({ command: process.execPath, args: ["-e", "setInterval(() => {}, 1000)"], cwd: os.tmpdir(), namespace });
        t.after(() => closeTerminalSession(terminal.id, { namespace }));
        return terminal;
      },
      async closeTerminal() { calls.push("close"); return closeTerminalSession(terminal.id, { namespace }); },
      async invalidateRuntimes(_context, input) { calls.push("invalidate"); await input.publish(); return { ok: true }; }
    }]
  });
  const options = { assistantSelection: selection, vibe64User: { role: "owner", username: "owner" } };
  const pending = manager.startTerminal("session", {}, options);
  await opening.promise;
  let published = false;
  const change = manager.invalidateRuntimes({ provider: "opencode", modelProviderId: "deepseek", publish() { published = true; } });
  const refused = assert.rejects(change, { code: "vibe64_opencode_connection_in_use" });
  await assert.rejects(manager.startTerminal("other", {}, options), { code: "vibe64_opencode_connection_in_use" });
  release.resolve(); await pending; await refused;
  assert.deepEqual(calls, ["start"]);
  assert.equal(published, false);
  await manager.closeTerminal("session", { terminalSessionId: terminal.id }, options);
  await manager.invalidateRuntimes({ provider: "opencode", modelProviderId: "deepseek", publish() { published = true; } });
  assert.equal(published, true);
  assert.deepEqual(calls, ["start", "close", "invalidate"]);
});


test("Claude credential publication preserves known other-provider PTYs and refuses selected or unknown PTYs before prepare", async t => {
  for (const providerId of ["zai", "deepseek"]) {
    const namespace = `vibe64-claude:credential-fixture:${providerId}`;
    let terminal;
    const calls = [];
    const manager = createSessionAgentManager({ ...sessionAgentManagerDefaults, defaultProviderId: "claude",
      readAssistantAccess: async () => ({ available: true, ownerOnly: false, connectionIdentity: "old-key" }),
      providers: [{ id: "claude", transportId: "claude_test",
        async startTerminal() {
          terminal = await startTerminalSession({ command: process.execPath, args: ["-e", "setInterval(() => {}, 1000)"], cwd: os.tmpdir(), namespace });
          return terminal;
        },
        async invalidateRuntimes(_context, input) { calls.push(`stop:${input.modelProviderId}`); return { ok: true }; }
      }]
    });
    const selection = { schema: "vibe64.assistant-selection.v1", engineId: "claude", modelProviderId: providerId,
      modelId: "model", agentId: "claude", variantId: "", catalogRevision };
    await manager.startTerminal("session", {}, { assistantSelection: selection, vibe64User: { role: "owner", username: "owner" } });
    t.after(() => closeTerminalSession(terminal.id, { namespace }));
    const change = () => manager.invalidateRuntimes({ provider: "claude", modelProviderId: "deepseek", reason: "provider-key-change",
      prepare() { calls.push("prepare"); }, publish() { calls.push("publish"); } });
    if (providerId === "deepseek") {
      await assert.rejects(change(), { code: "vibe64_claude_connection_in_use" });
      assert.deepEqual(calls, []);
    } else {
      assert.equal((await change()).ok, true);
      assert.deepEqual(calls, ["prepare", "stop:deepseek", "publish"]);
    }
    assert.equal(readTerminalSession(terminal.id, { namespace }).status, "running");
    await closeTerminalSession(terminal.id, { namespace });
  }
  const namespace = "vibe64-claude:credential-fixture:unknown";
  const unknown = await startTerminalSession({ command: process.execPath, args: ["-e", "setInterval(() => {}, 1000)"], cwd: os.tmpdir(), namespace });
  t.after(() => closeTerminalSession(unknown.id, { namespace }));
  const manager = createSessionAgentManager({ ...sessionAgentManagerDefaults, providers: [{ id: "claude", transportId: "claude_test",
    invalidateRuntimes() { assert.fail("Unknown native PTY must refuse before runtime invalidation"); } }] });
  await assert.rejects(manager.invalidateRuntimes({ provider: "claude", modelProviderId: "deepseek", reason: "provider-key-change",
    prepare() { assert.fail("Unknown native PTY must refuse before marker write"); }, publish() { assert.fail("must not write key"); } }), { code: "vibe64_claude_connection_in_use" });
  assert.equal(readTerminalSession(unknown.id, { namespace }).status, "running");
});

test("Claude credential fence waits for admitted PTY opening and rejects new opening until publication", async t => {
  const entered = Promise.withResolvers(), release = Promise.withResolvers();
  const calls = [];
  const selection = { schema: "vibe64.assistant-selection.v1", engineId: "claude", modelProviderId: "deepseek",
    modelId: "model", agentId: "claude", variantId: "", catalogRevision };
  const namespace = "vibe64-claude:fence-fixture:session";
  const manager = createSessionAgentManager({ ...sessionAgentManagerDefaults, defaultProviderId: "claude",
    readAssistantAccess: async () => { entered.resolve(); await release.promise; return { available: true, ownerOnly: false, connectionIdentity: "old" }; },
    providers: [{ id: "claude", transportId: "claude_test",
      async startTerminal() {
        const terminal = await startTerminalSession({ command: process.execPath, args: ["-e", "setInterval(() => {}, 1000)"], cwd: os.tmpdir(), namespace });
        t.after(() => closeTerminalSession(terminal.id, { namespace }));
        return terminal;
      },
      invalidateRuntimes() { calls.push("stop"); return { ok: true }; } }]
  });
  const options = { assistantSelection: selection, vibe64User: { role: "owner", username: "owner" } };
  const pending = manager.startTerminal("session", {}, options); await entered.promise;
  const change = manager.invalidateRuntimes({ provider: "claude", modelProviderId: "deepseek", reason: "provider-key-change",
    prepare() { calls.push("prepare"); }, publish() { calls.push("publish"); } });
  const refused = assert.rejects(change, { code: "vibe64_claude_connection_in_use" });
  await assert.rejects(manager.startTerminal("late", {}, options), { code: "vibe64_claude_connection_in_use" });
  release.resolve(); await pending; await refused; assert.deepEqual(calls, []);
});

async function waitForTerminalStatus(id, namespace, status) {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    if (readTerminalSession(id, { namespace }).status === status) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.fail(`Terminal ${id} never reached ${status}.`);
}

test("connection changes ignore native PTYs that exited or closed outside the manager and name the sessions still holding one", async t => {
  for (const engineId of ["opencode", "claude"]) {
    const terminals = new Map();
    let exitCode = null;
    const calls = [];
    const manager = createSessionAgentManager({ ...sessionAgentManagerDefaults, defaultProviderId: engineId,
      readAssistantAccess: async () => ({ available: true, ownerOnly: false, connectionIdentity: "old-key" }),
      providers: [{ id: engineId, transportId: `${engineId}_test`,
        async startTerminal(context) {
          const namespace = `vibe64-${engineId}:binding-fixture:${context.sessionId}`;
          const script = exitCode === null ? "setInterval(() => {}, 1000)" : `process.exit(${exitCode})`;
          const terminal = await startTerminalSession({ command: process.execPath, args: ["-e", script], cwd: os.tmpdir(), namespace });
          terminals.set(context.sessionId, { id: terminal.id, namespace });
          t.after(() => closeTerminalSession(terminal.id, { namespace }));
          return terminal;
        },
        async invalidateRuntimes(_context, input) {
          calls.push("invalidate");
          if (engineId === "opencode") await input.publish();
          return { ok: true };
        }
      }]
    });
    const selection = { schema: "vibe64.assistant-selection.v1", engineId, modelProviderId: "deepseek",
      modelId: "model", agentId: engineId === "claude" ? "claude" : "build", variantId: "", catalogRevision };
    const options = { assistantSelection: selection, vibe64User: { role: "owner", username: "owner" } };
    const change = () => manager.invalidateRuntimes({ provider: engineId, modelProviderId: "deepseek", reason: "provider-key-change",
      prepare() { calls.push("prepare"); }, publish() { calls.push("publish"); } });

    // A native runtime release or Remove AI closes the PTY without the manager.
    await manager.startTerminal("released", {}, options);
    const released = terminals.get("released");
    await closeTerminalSession(released.id, { namespace: released.namespace });
    assert.equal((await change()).ok, true, `${engineId}: a closed PTY holds no connection`);

    // A PTY that exited while nobody watched stays listed as exited until closed.
    exitCode = 3;
    await manager.startTerminal("exited", {}, options);
    const exited = terminals.get("exited");
    await waitForTerminalStatus(exited.id, exited.namespace, "exited");
    calls.length = 0;
    assert.equal((await change()).ok, true, `${engineId}: an exited PTY holds no connection`);
    assert.deepEqual(calls, engineId === "claude" ? ["prepare", "invalidate", "publish"] : ["invalidate", "publish"]);

    exitCode = null;
    await manager.startTerminal("running", {}, options);
    calls.length = 0;
    await assert.rejects(change(), (error) => error.code === `vibe64_${engineId}_connection_in_use` &&
      /session running\b/u.test(error.message) && !/released|exited/u.test(error.message));
    assert.deepEqual(calls, []);
  }
});

test("beginning the server's shutdown reaches every engine before it returns and names the one that cannot begin", () => {
  const calls = [];
  const begin = (context, input) => { calls.push([context.providerId, input.reason]); };
  const providers = [
    { id: "claude", transportId: "claude_test",
      beginShutdown() { throw Object.assign(new Error("Claude could not begin."), { code: "fixture_claude_begin" }); } },
    { id: "codex", transportId: "codex_test", beginShutdown: begin },
    { id: "opencode", transportId: "opencode_test", beginShutdown: begin }
  ];
  const manager = createSessionAgentManager({ ...sessionAgentManagerDefaults, providers });
  const result = manager.beginShutdown();
  assert.deepEqual(calls, [["codex", "server-shutdown"], ["opencode", "server-shutdown"]]);
  assert.equal(result.ok, false);
  assert.deepEqual(result.failed.map(({ providerId, code, error, ok }) => ({ providerId, code, error, ok })),
    [{ providerId: "claude", code: "fixture_claude_begin", error: "Claude could not begin.", ok: false }]);
});

test("all-provider operations keep every provider's outcome and name the provider that threw", async () => {
  let opencodeFinished = false;
  // The slower engine holds its work until the test lets it finish: entered when the operation reached it.
  let slowEngine = null;
  const slowly = async (result) => {
    slowEngine.entered.resolve();
    await slowEngine.release.promise;
    opencodeFinished = true;
    return result;
  };
  const providers = [
    { id: "claude", transportId: "claude_test", closeProject() { throw new Error("Claude requires a prepared session workspace."); },
      invalidateRuntimes() { throw Object.assign(new Error("Claude shutdown failed."), { code: "fixture_claude_stop" }); } },
    { id: "codex", transportId: "codex_test", closeProject: async () => ({ ok: true, closed: 2, stopped: 2 }),
      invalidateRuntimes: async () => ({ ok: true, stopped: 2 }) },
    { id: "opencode", transportId: "opencode_test",
      closeProject: () => slowly({ ok: true, closed: 1, stopped: 1 }),
      invalidateRuntimes: () => slowly({ ok: true, stopped: 1 }) }
  ];
  const manager = createSessionAgentManager({ ...sessionAgentManagerDefaults, providers });
  for (const run of [() => manager.closeProject({}), () => manager.invalidateRuntimes({ reason: "server-shutdown" })]) {
    opencodeFinished = false;
    slowEngine = { entered: Promise.withResolvers(), release: Promise.withResolvers() };
    let settled = false;
    const running = run().finally(() => { settled = true; });
    await Promise.race([slowEngine.entered.promise, running]);
    // The other engines' outcomes, Claude's failure among them, settle in promise turns; one turn of the event loop
    // drains them all, so a caller that resumed without the held engine would have settled by now.
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(settled, false, "the caller waits for the engine still working");
    slowEngine.release.resolve();
    const result = await running;
    assert.equal(opencodeFinished, true, "the caller resumes only after every provider settled");
    assert.equal(result.ok, false);
    assert.equal(result.stopped, 3);
    assert.deepEqual(result.results.map(({ providerId, ok }) => [providerId, ok !== false]),
      [["claude", false], ["codex", true], ["opencode", true]]);
    assert.equal(result.failed.length, 1);
    assert.equal(result.failed[0].providerId, "claude");
    assert.match(result.failed[0].error, /^Claude (requires a prepared session workspace|shutdown failed)\.$/u);
  }
});
