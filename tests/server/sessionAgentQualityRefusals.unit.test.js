// What a person is told when an AI action is refused for a reason that passes by itself: a connection change
// in flight when a terminal opens, and a model catalogue that could not be read while routing a request.
import assert from "node:assert/strict";
import os from "node:os";
import test from "node:test";
import { startTerminalSession, closeTerminalSession } from "@local/vibe64-execution/server/terminalSessions";

import { createSessionAgentManager } from "../../packages/vibe64-terminals/src/server/agent/sessionAgentManager.js";
import { sessionAgentManagerDefaults } from "../fixtures/sessionAgentManagerDefaults.js";

const catalogRevision = `sha256:${"a".repeat(64)}`;
const selection = (modelId) => ({ schema: "vibe64.assistant-selection.v1", engineId: "opencode", agentId: "build",
  modelProviderId: "deepseek", modelId, variantId: "", catalogRevision });

test("opening a terminal during a connection change says a change is in progress, not how to retry one", async (t) => {
  const opening = Promise.withResolvers(), release = Promise.withResolvers();
  const namespace = "vibe64-opencode:quality-fixture:session";
  let terminal;
  const manager = createSessionAgentManager({ ...sessionAgentManagerDefaults, defaultProviderId: "opencode",
    readAssistantAccess: async () => { opening.resolve(); await release.promise; return { available: true, ownerOnly: false, connectionIdentity: "old-key" }; },
    providers: [{ id: "opencode", transportId: "opencode_test",
      async startTerminal() {
        terminal = await startTerminalSession({ command: process.execPath, args: ["-e", "setInterval(() => {}, 1000)"], cwd: os.tmpdir(), namespace });
        t.after(() => closeTerminalSession(terminal.id, { namespace }));
        return terminal;
      },
      async closeTerminal() { return closeTerminalSession(terminal.id, { namespace }); },
      async invalidateRuntimes(_context, input) { await input.publish(); return { ok: true }; } }]
  });
  const options = { assistantSelection: selection("model"), vibe64User: { role: "owner", username: "owner" } };
  const pending = manager.startTerminal("session", {}, options);
  await opening.promise;
  const change = manager.invalidateRuntimes({ provider: "opencode", modelProviderId: "deepseek", publish() {} });
  const refusedChange = assert.rejects(change, { code: "vibe64_opencode_connection_in_use" });
  await assert.rejects(manager.startTerminal("other", {}, options), (error) => {
    assert.equal(error.statusCode ?? error.status, 409);
    assert.equal(error.code, "vibe64_opencode_connection_in_use");
    assert.match(error.message, /connection change is in progress/u);
    assert.match(error.message, /again in a moment/u);
    assert.doesNotMatch(error.message, /retry this connection change|Close OpenCode native terminals/u);
    return true;
  });
  release.resolve(); await pending; await refusedChange;
  // The person who is changing the connection keeps the message that tells them to close terminals.
  await assert.rejects(manager.invalidateRuntimes({ provider: "opencode", modelProviderId: "deepseek", publish() {} }),
    (error) => /Close OpenCode native terminals.*retry this connection change/u.test(error.message));
  await manager.closeTerminal("session", { terminalSessionId: terminal.id }, options);
});

function routingManager(capabilities) {
  const senior = selection("senior-model"), junior = selection("junior-model");
  const configuration = { schemaVersion: 5, revision: 3, owner: { senior, junior, quickHelper: junior, router: junior,
    colleague: { follows: "senior" }, fix: { follows: "junior" }, explain: { follows: "quickHelper" } }, nonOwner: {} };
  return createSessionAgentManager({ ...sessionAgentManagerDefaults,
    readRoutingConfiguration: async () => configuration,
    readAssistantAccess: async () => ({ available: true, ownerOnly: false, connectionIdentity: "connection" }),
    providers: [{ id: "opencode", transportId: "opencode_test", capabilities }] });
}

const owner = { vibe64User: { role: "owner", username: "owner" }, session: { sessionId: "main", metadata: {} } };

test("routing tells the person to retry when the model catalogue changed between two page reads", async () => {
  let reads = 0;
  const manager = routingManager(async (_context, input) => ({ engineId: "opencode", transportId: "opencode_test",
    revision: reads++ === 0 ? catalogRevision : `sha256:${"b".repeat(64)}`, agents: [{ id: "build", mode: "primary" }],
    modelProviders: [{ id: input.modelProviderId, connected: true, models: [{ id: input.modelId, status: "available", variants: [], capabilities: { toolcall: true } }] }],
    page: { hasMore: false, nextCursor: "" } }));
  const decision = await manager.resolveAssistantPurpose({ purpose: "senior" }, owner);
  assert.equal(decision.available, false);
  assert.equal(decision.reasonCode, "vibe64_assistant_connection_unavailable");
  assert.equal(decision.message, "The model catalogue changed. Retry routing.");
});

test("routing says the catalogue could not be read, without the raw failure, and still resolves once it can", async () => {
  let failing = true;
  const manager = routingManager(async (_context, input) => {
    if (failing) throw new Error("socket hang up");
    return { engineId: "opencode", transportId: "opencode_test", revision: catalogRevision, agents: [{ id: "build", mode: "primary" }],
      modelProviders: [{ id: input.modelProviderId, connected: true, models: [{ id: input.modelId, status: "available", variants: [], capabilities: { toolcall: true } }] }],
      page: { hasMore: false, nextCursor: "" } };
  });
  const decision = await manager.resolveAssistantPurpose({ purpose: "senior" }, owner);
  assert.equal(decision.available, false);
  assert.equal(decision.message, "The model catalogue could not be read. Retry routing in a moment.");
  assert.doesNotMatch(decision.message, /socket/u);
  failing = false;
  assert.equal((await manager.resolveAssistantPurpose({ purpose: "senior" }, owner)).available, true);
});
