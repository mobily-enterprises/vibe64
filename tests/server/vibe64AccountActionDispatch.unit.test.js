import assert from "node:assert/strict";
import test, { after } from "node:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { createActionCatalogue } from "@jskit-ai/kernel/server/actions";
import { createServiceToolCatalog } from "@jskit-ai/assistant-core/server";
import { registerVibe64ActionContext, createVibe64ActionPolicy } from "@local/vibe64-core/server/actionContext";
import { createAccountsActions, createAiConnectionActions } from "../../packages/vibe64-accounts/src/server/accountsActions.js";
import { createAiConnectionService, createManagedAiConnections } from "../../packages/vibe64-accounts/src/server/aiConnectionService.js";
import { createAiConnectionStore } from "../../packages/vibe64-accounts/src/server/aiConnectionStore.js";
import { registerLocalAiConnectionRoutes, registerRoutes } from "../../packages/vibe64-accounts/src/server/registerRoutes.js";
import { configureStudioProjectContext, getStudioProjectContext } from "@local/vibe64-core/server/studioProjectContext";
import { silentLogger } from "@jskit-ai/kernel/server/runtime/logger";
import { testReply, testRouteApp, findRegisteredRoute } from "./vibe64RouteTestHelpers.js";

// The server configures the Studio project context before any feature reads it: here from this file's own home,
// never the host's environment or the account's home.
const home = mkdtempSync(path.join(os.tmpdir(), "vibe64-account-routes-"));
after(() => rmSync(home, { recursive: true, force: true }));
configureStudioProjectContext({ env: {}, home });

test("all account operations use project-independent canonical contracts and authenticated actors", async () => {
  const owner = { username: "owner", role: "owner" };
  let user = owner;
  let managementAllowed = true;
  const calls = [];
  const events = [];
  const requireAiManagement = ({ vibe64User }) => {
    if (vibe64User && vibe64User.role !== "owner") {
      throw Object.assign(new Error("Only the workspace owner can manage AI connections."), {
        code: "vibe64_owner_required", statusCode: 403
      });
    }
    return managementAllowed ? null : { ok: false, code: "management_disabled", error: "Management unavailable." };
  };
  const cases = [
    ["GET", "", "read", "getStatus", { refresh: true, providerIds: ["codex"] }],
    ["GET", "/model-routing", "model-routing.read", "readModelRouting", { setup: "nonOwner", choiceRole: "colleague", choiceSearch: "deep", choiceOffset: 20 }],
    ["PATCH", "/model-routing", "model-routing.save", "saveModelRouting", { revision: 1, owner: { colleague: { follows: "senior" } }, nonOwner: { fix: null } }],
    ["POST", "/model-routing/preview", "model-routing.preview", "previewModelRouting", { revision: 1, owner: {},
      preferProvider: { setup: "nonOwner", modelProviderId: "deepseek", engineId: "claude" } }],
    ["GET", "/codex-providers", "codex-providers.read", "readCodexProviders", {}],
    ["PATCH", "/codex-providers", "codex-providers.save", "saveCodexProvider", { modelProviderId: "deepseek", engineId: "codex", apiKey: "fixture-only" }],
    ["POST", "/codex-providers/remove", "codex-providers.remove", "removeCodexProvider", { modelProviderId: "deepseek", engineId: "claude" }],
    ["POST", "/auth", "auth.start", "startAuth", { accountId: "codex", mode: "device" }],
    ["POST", "/logout", "logout", "logout", { accountId: "codex" }],
    ["GET", "/auth/:sessionId", "auth-session.read", "readAuthSession", {}],
    ["DELETE", "/auth/:sessionId", "auth-session.cancel", "cancelAuthSession", {}],
    ["POST", "/git-identity", "git-identity.save", "saveGitIdentity", { gitUserName: "Owner", gitUserEmail: "owner@example.test" }],
    ["PATCH", "/personal-ai-profile", "personal-ai-profile.save", "savePersonalAiProfile", { preferredName: "Owner" }],
    ["GET", "/ai-connections", "ai-connections.list", "list", {}],
    ["GET", "/ai-connections/catalog", "ai-connections.catalog", "catalog", { modelProviderId: "deepseek", engineId: "claude" }],
    ["PATCH", "/ai-connections/:providerId", "ai-connections.save", "save", { apiKey: "fixture-only", providerRevision: `sha256:${"a".repeat(64)}`, label: "Provider", modelProviderId: "forged-provider" }],
    ["POST", "/ai-connections/:providerId/remove", "ai-connections.remove", "remove", {}],
    ["PATCH", "/ai-connections/:providerId/model-access", "ai-connections.modelAccess", "modelAccess", { operation: "check-available" }]
  ];
  const record = (method) => async (input) => { calls.push({ method, input }); return { ok: true }; };
  const accounts = { ...Object.fromEntries(cases.filter((entry) => !entry[2].startsWith("ai-connections.")).map((entry) => [entry[3], record(entry[3])])), subscribeAuthTerminal() {} };
  const aiConnectionService = Object.fromEntries(cases.filter((entry) => entry[2].startsWith("ai-connections.")).map((entry) => [entry[3], record(entry[3])]));
  const actions = createActionCatalogue({ policy: createVibe64ActionPolicy({ localhostCheckBypassed: false }), events: { async publish(event) { events.push(event); } } });
  actions.register({ contributorId: "accounts", domain: "accounts", actions: [
    ...createAccountsActions({ accounts }),
    ...createAiConnectionActions({ managedAiConnections: createManagedAiConnections({ aiConnectionService, requireAiManagement }) })
  ].map((action) => ({ channels: ["api", "automation"], surfaces: ["app"], ...action })) });
  registerVibe64ActionContext(actions, { resolveUser: async () => user,
    authorizeProject() { throw new Error("Account access must not require a project."); } });
  const app = testRouteApp();
  registerRoutes(app.http, { localhostCheckBypassed: true, projectContext: getStudioProjectContext() });
  registerLocalAiConnectionRoutes(app.http, { localhostCheckBypassed: true, projectContext: getStudioProjectContext() });
  assert.equal(actions.listDefinitions().length, 18);
  for (const [method, suffix, operation, serviceMethod, data] of cases) {
    const route = findRegisteredRoute(app, { method, path: `/api/vibe64/accounts${suffix}` });
    assert.ok(route, operation);
    const actionId = `vibe64.accounts.${operation}`;
    let input;
    const request = { params: { ...(suffix.includes(":sessionId") ? { sessionId: "login-1" } : {}),
      ...(suffix.includes(":providerId") ? { providerId: "deepseek" } : {}) }, input: { [method === "GET" ? "query" : "body"]: data },
      executeAction({ actionId: id, input: value }) {
        assert.equal(id, actionId);
        assert.equal(Object.hasOwn(value, "vibe64User"), false);
        input = value;
        return actions.execute({ actionId, input, context: { channel: "api", surface: "app", requestMeta: { request } } });
      }
    };
    const reply = testReply();
    const eventStart = events.length;
    await route.handler(request, reply);
    assert.equal(reply.payload.ok, true, `${operation}: ${JSON.stringify(reply.payload)}`);
    const expected = calls.at(-1);
    assert.equal(expected.method, serviceMethod);
    assert.equal(expected.input.vibe64User, owner);
    if (operation === "ai-connections.save") assert.equal(expected.input.modelProviderId, "deepseek");
    const execute = (value = input) => actions.execute({ actionId, input: value, context: { channel: "automation", surface: "app" } });
    const eventCount = events.length - eventStart;
    await execute();
    assert.deepEqual(calls.at(-1), expected, operation);
    assert.equal(events.length - eventStart, eventCount * 2);
    for (let index = 1; index <= eventCount; index++) {
      const { occurredAt: httpTime, ...httpEvent } = events.at(-index - eventCount);
      const { occurredAt: directTime, ...directEvent } = events.at(-index);
      assert.ok(httpTime && directTime);
      assert.deepEqual(directEvent, httpEvent);
    }
    assert.equal(actions.getDefinition(actionId).input.mode, "create");
    assert.equal(actions.getDefinition(actionId).extensions.vibe64.projectScoped, false);
    const count = calls.length;
    await assert.rejects(execute({ ...input, vibe64User: owner }), { code: "ACTION_VALIDATION_FAILED" });
    user = null;
    await assert.rejects(execute(), { statusCode: 401 });
    if (operation.startsWith("ai-connections.")) {
      user = { username: "member", role: "member" };
      await assert.rejects(execute(), { statusCode: 403 });
      await route.handler(request, reply);
      assert.equal(reply.statusCode, 403);
      user = owner;
      managementAllowed = false;
      assert.equal((await execute()).statusCode, 403);
      await route.handler(request, reply);
      assert.equal(reply.statusCode, 403);
      managementAllowed = true;
    }
    user = owner;
    assert.equal(calls.length, count, operation);
  }
  const count = calls.length;
  for (const [operation, input] of [
    ["logout", {}], ["auth.start", {}], ["auth-session.read", {}], ["git-identity.save", { gitUserName: "Name" }],
    ["model-routing.save", { owner: {} }], ["model-routing.preview", { revision: 1, orchestrators: {} }],
    ["ai-connections.save", { modelProviderId: "deepseek", engineId: "codex", apiKey: "fixture-only" }],
    ["ai-connections.save", { modelProviderId: "deepseek", providerRevision: "revision" }],
    ["ai-connections.remove", { modelProviderId: "../other" }],
    ["ai-connections.modelAccess", { modelProviderId: "opencode", operation: "run-command" }]
  ]) await assert.rejects(actions.execute({ actionId: `vibe64.accounts.${operation}`, input, context: { channel: "automation", surface: "app" } }), { code: "ACTION_VALIDATION_FAILED" }, operation);
  assert.equal(calls.length, count);
});

test("Colleague reads every saved provider's readiness through the original owner without credentials or account effects", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "v64-zai-status-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const filePath = path.join(root, "connections.json");
  let verifications = 0;
  let changes = 0;
  const store = createAiConnectionStore({ readModelIds: async () => [], filePath,
    async verifyConnection() { verifications++; return { ok: true }; },
    async onConnectionChanged() { changes++; }
  });
  const service = createAiConnectionService({ aiConnections: store, logger: silentLogger,
    initializeModelRouting: async () => ({ ok: true }), readAssistantCapabilities: async () => ({ ok: true, engines: [] }) });
  const owner = { username: "owner", role: "owner" };
  let actor = owner;
  let managementAllowed = true;
  let reads = 0;
  const actions = createActionCatalogue({ policy: createVibe64ActionPolicy({ localhostCheckBypassed: false }) });
  actions.register({ contributorId: "accounts", domain: "accounts", actions: createAiConnectionActions({
    managedAiConnections: createManagedAiConnections({
      aiConnectionService: { async list() { reads++; return service.list(); } },
      requireAiManagement: ({ vibe64User }) => vibe64User?.role === "owner" && managementAllowed ? null
        : { ok: false, code: "vibe64_owner_required", error: "private-host-error" }
    })
  }).map(action => ({ channels: ["api", "automation"], surfaces: ["app"], ...action })) });
  registerVibe64ActionContext(actions, { resolveUser: async () => actor,
    authorizeProject() { assert.fail("Saved connection status must work without a project."); } });
  const catalog = createServiceToolCatalog(actions);
  const context = { channel: "automation", surface: "app" };
  const toolSet = catalog.resolveToolSet(context);
  assert.deepEqual(toolSet.tools.map(tool => tool.actionId ?? tool.name), ["vibe64.accounts.ai-connections.list", "assistant_result_read"]);
  const tool = toolSet.tools[0];
  assert.doesNotThrow(() => catalog.toOpenAiToolSchema(tool));
  const execute = (input = {}) => catalog.executeToolCall({ toolName: tool.name, toolSet, context,
    argumentsText: JSON.stringify(input) });
  let response = await execute();
  assert.equal(response.ok, true, JSON.stringify(response));
  assert.deepEqual(response.result, { ok: true, unavailable: false, connections: [] });
  await assert.rejects(readFile(filePath), { code: "ENOENT" }, "status must not create account state");

  const revision = `sha256:${"a".repeat(64)}`;
  const connect = (id) => store.upsertConnection({ modelProviderId: id, apiKey: "fixture-private-secret-1234", providerRevision: revision },
    { provider: { id, definitionRevision: revision } });
  await connect("zai-coding-plan");
  response = await execute();
  assert.deepEqual(response.result.connections.map(({ provider, ready }) => [provider, ready]), [["zai-coding-plan", true]],
    "a Coding Plan is its own connection");
  await connect("zai");
  await connect("openai");
  for (const mode of ["recommended", "all"]) {
    if (mode === "all") await store.updateModelAccess("zai", { unlocked: true });
    const before = await readFile(filePath, "utf8");
    const effectCounts = [verifications, changes];
    response = await execute();
    assert.equal(response.ok, true, JSON.stringify(response));
    const zai = response.result.connections.find(row => row.provider === "zai");
    assert.deepEqual(zai, { provider: "zai", label: zai.label, ready: true, reason: "", preferred: true,
      defaultModelId: "glm-4.7-flash", modelAccessMode: mode });
    assert.deepEqual(response.result.connections.find(row => row.provider === "openai"), { provider: "openai", label: "OpenAI",
      ready: true, reason: "", preferred: false, defaultModelId: "gpt-5-mini", modelAccessMode: null }, "every saved provider, not only Z.AI");
    assert.deepEqual(response.result.connections.map(row => row.provider).sort(), ["openai", "zai", "zai-coding-plan"]);
    assert.doesNotMatch(JSON.stringify(response), /secret|1234|keyHint|fingerprint|providerRevision|connections\.json|••••/);
    assert.equal(await readFile(filePath, "utf8"), before);
    assert.deepEqual([verifications, changes], effectCounts, "reading does not verify, unlock, invalidate or publish");
  }
  const api = await actions.execute({ actionId: tool.actionId, input: {}, context: { channel: "api", surface: "app" } });
  assert.deepEqual(api.connections.map(row => row.modelProviderId).sort(), ["openai", "zai", "zai-coding-plan"], "the original UI list retains every connection");
  assert.ok(api.connections.find(row => row.modelProviderId === "zai").keyHint);

  const localActors = [];
  const requireLocalManagement = ({ vibe64User }) => { localActors.push(vibe64User); return null; };
  const localActions = createActionCatalogue({ policy: createVibe64ActionPolicy({ localhostCheckBypassed: false }) });
  localActions.register({ contributorId: "accounts", domain: "accounts", actions: createAiConnectionActions({
    managedAiConnections: createManagedAiConnections({ aiConnectionService: service, requireAiManagement: requireLocalManagement })
  }).map(action => ({ channels: ["api", "automation"], surfaces: ["app"], ...action })) });
  assert.deepEqual(await localActions.execute({ actionId: tool.actionId, input: {}, context: { channel: "api", surface: "app" } }), api,
    "standalone loopback account reads retain their existing host policy without a signed-in owner identity");
  const localApp = testRouteApp();
  registerLocalAiConnectionRoutes(localApp.http, { projectContext: getStudioProjectContext() });
  const localRequest = { hostname: "localhost", ip: "127.0.0.1", query: {},
    executeAction({ actionId, input }) {
      return localActions.execute({ actionId, input, context: { channel: "api", surface: "app", requestMeta: { request: localRequest } } });
    }
  };
  const localReply = testReply();
  await findRegisteredRoute(localApp, { method: "GET", path: "/api/vibe64/accounts/ai-connections" }).handler(localRequest, localReply);
  assert.equal(localReply.statusCode, 200);
  assert.deepEqual(localReply.payload, api);
  assert.deepEqual(localActors, [undefined, undefined], "the action alone checks management, once per lane, with no signed-in actor");

  const beforeReads = reads;
  for (const input of [{ vibe64User: owner }, { apiKey: "fixture-private-secret" }, { modelProviderId: "zai-coding-plan" }]) {
    assert.equal((await execute(input)).ok, false);
  }
  actor = { username: "member", role: "member" };
  assert.equal((await execute()).result.ok, false, "the single management policy refuses a member's read");
  actor = null;
  assert.equal((await execute()).ok, false);
  assert.equal(reads, beforeReads);
  actor = owner;
  managementAllowed = false;
  response = await execute();
  assert.equal(response.ok, true, JSON.stringify(response));
  assert.deepEqual(response.result, { ok: false, unavailable: false, connections: [], code: "vibe64_owner_required",
    error: "private-host-error" }, "a refusal keeps its own code and words, so Colleague can say who may see these");
  assert.equal(reads, beforeReads);
  managementAllowed = true;
});

test("Colleague saves the person's own stated Git name and email and returns only those values", async () => {
  const calls = [];
  const accounts = { getStatus() {}, async saveGitIdentity(input) {
    calls.push(input);
    return { ok: true, output: "private-output", account: { id: "github", username: "private-login", token: "private-token",
      gitIdentity: { name: input.gitUserName, email: input.gitUserEmail } } };
  } };
  const member = { username: "member", role: "member" };
  const actions = createActionCatalogue({ policy: createVibe64ActionPolicy({ localhostCheckBypassed: false }), events: { async publish() {} } });
  actions.register({ contributorId: "accounts", domain: "accounts", actions: createAccountsActions({ accounts })
    .map(action => ({ channels: ["api", "automation"], surfaces: ["app"], ...action })) });
  registerVibe64ActionContext(actions, { resolveUser: async () => member,
    authorizeProject() { assert.fail("A Git identity belongs to the person, not a project."); } });
  const catalog = createServiceToolCatalog(actions);
  const context = { channel: "automation", surface: "app" };
  const toolSet = catalog.resolveToolSet(context);
  const tool = toolSet.tools.find(entry => entry.actionId === "vibe64.accounts.git-identity.save");
  assert.match(tool.description, /values the person stated.*never guess/su);
  const response = await catalog.executeToolCall({ toolName: tool.name, toolSet, context,
    argumentsText: JSON.stringify({ gitUserName: "Ada Lovelace", gitUserEmail: "ada@example.test" }) });
  assert.equal(response.ok, true, JSON.stringify(response));
  assert.deepEqual(response.result, { ok: true, gitUserName: "Ada Lovelace", gitUserEmail: "ada@example.test" });
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].vibe64User, member, "the save runs as the signed-in person");
  assert.equal(JSON.stringify(response).includes("private"), false);
});
