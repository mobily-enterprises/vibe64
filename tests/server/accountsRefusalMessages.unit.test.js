import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createAccountCredentials } from "../../packages/vibe64-accounts/src/server/accountCredentials.js";
import { createAiConnectionActions } from "../../packages/vibe64-accounts/src/server/accountsActions.js";
import { createAiConnectionRuntime } from "../../packages/vibe64-accounts/src/server/aiConnectionRuntime.js";

// A sign-out over stubs: the host command's answer is the only thing that varies.
function credentialsAnswering(hostResult, systemRoot) {
  const row = { id: "codex", label: "Codex", connected: true };
  return createAccountCredentials({
    access: {
      accountChange: (_kind, _input, _meta, run) => run(),
      aiManagementError: () => null,
      authCredentialContext: () => ({}),
      accountRunHostCommand: async () => hostResult,
      debugInputForLog: () => ({}),
      systemRoot
    },
    authDebug() {},
    authSessionViews: { forgetFinishedAuthSessions: async () => null },
    env: {},
    notifications: {},
    statusReads: { codexStatusWithNewMarker: async () => row, accountStatus: async () => row }
  });
}

test("a sign-out the host command refused says why and leaves the account row as it was", async (t) => {
  const systemRoot = await mkdtemp(path.join(os.tmpdir(), "v64-logout-"));
  t.after(() => rm(systemRoot, { recursive: true, force: true }));
  const refused = await credentialsAnswering({ ok: false, output: "\u001b[31mnot logged in to any hosts\u001b[0m" }, systemRoot)
    .logout({ accountId: "codex" });
  assert.equal(refused.ok, false);
  assert.equal(refused.code, "account_logout_failed");
  assert.equal(refused.error, "not logged in to any hosts");
  assert.deepEqual(refused.errors, [{ code: "account_logout_failed", message: "not logged in to any hosts" }]);
  assert.equal(refused.account.connected, true);

  const silent = await credentialsAnswering({ ok: false, output: "" }, systemRoot).logout({ accountId: "codex" });
  assert.equal(silent.error, "Codex could not be signed out. Try again.");

  const timedOut = await credentialsAnswering({ ok: false, error: "The command took too long.", output: "" }, systemRoot)
    .logout({ accountId: "codex" });
  assert.equal(timedOut.error, "The command took too long.");

  const done = await credentialsAnswering({ ok: true, output: "Logged out" }, systemRoot).logout({ accountId: "codex" });
  assert.deepEqual([done.ok, done.code], [true, undefined]);
});

test("a connection change blocked by open OpenCode terminals is a 409 conflict with the instruction", async (t) => {
  const systemRoot = await mkdtemp(path.join(os.tmpdir(), "v64-ai-busy-"));
  t.after(() => rm(systemRoot, { recursive: true, force: true }));
  const revision = `sha256:${"a".repeat(64)}`;
  const provider = { id: "deepseek", label: "DeepSeek", defaultModelId: "deepseek-flash", definitionRevision: revision, apiKeyCompatible: true,
    models: [{ id: "deepseek-flash", label: "Flash", status: "available" }] };
  const save = (invalidateAgentRuntimes) => createAiConnectionRuntime({ publishConnectionChanged: async () => null, systemRoot, terminals: {
    async verifyAssistantConnection() { return { ok: true }; },
    invalidateAgentRuntimes
  } }).upsertConnection({ modelProviderId: "deepseek", apiKey: "fixture-key", providerRevision: revision }, { provider });
  // The native owner answers without having published the change.
  await assert.rejects(save(async () => ({ ok: true })), {
    code: "vibe64_ai_connection_runtime_busy", message: "Close OpenCode native terminals, then retry this connection change.", statusCode: 409
  });
  await assert.rejects(save(async () => ({ ok: false, failed: [{ error: "A terminal is still open." }] })), {
    code: "vibe64_ai_connection_runtime_busy", message: "A terminal is still open.", statusCode: 409
  });
});

test("Colleague's list of AI connections passes a refusal's own words and code through", () => {
  const list = createAiConnectionActions({ managedAiConnections: {} }).find((action) => action.id.endsWith("ai-connections.list"));
  const { transformResult, output } = list.extensions.assistant;
  assert.ok(output.schema, "the answer keeps a schema");
  assert.deepEqual(transformResult({ ok: false, code: "vibe64_owner_required", error: "Only the workspace owner can manage AI connections and models." }), {
    ok: false, unavailable: false, connections: [], code: "vibe64_owner_required",
    error: "Only the workspace owner can manage AI connections and models."
  });
  assert.deepEqual(transformResult({ ok: false, errors: [{ code: "read_failed", message: "x" }] }), {
    ok: false, unavailable: false, connections: [], code: "read_failed",
    error: "Saved AI connection status could not be read. Go to AI Accounts for details."
  });
});
