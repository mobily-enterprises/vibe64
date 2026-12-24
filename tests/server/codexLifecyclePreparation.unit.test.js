import assert from "node:assert/strict";
import test from "node:test";
import { createCodexLifecyclePreparation } from "../../packages/vibe64-terminals/src/server/codexLifecyclePreparation.js";

// What Codex's lifecycle preparation refuses before it binds a saved storage provider or releases a renewal's
// predecessor attachments.

function lifecyclePreparation({ storageOptions = async () => { throw new Error("storage options reached"); } } = {}) {
  return createCodexLifecyclePreparation({
    project: {},
    runtimeHost: {},
    sessionRuntimeHost: { createRuntimeForSession: async () => ({}), codexAppServerStorageRuntimeOptionsForSession: storageOptions },
    sessionEnvironment: { codexAttachmentEnv: () => ({}) },
    providerHost: { codexAppServerSessionProviderContext: () => ({}) },
    conversationPreparation: {},
    helperPreparation: {},
    health: {}
  });
}

test("a saved Codex storage provider that is neither OpenAI nor a curated provider is refused before anything is prepared", async () => {
  const reached = [];
  const preparation = lifecyclePreparation({ storageOptions: async (...args) => { reached.push(args); throw new Error("storage options reached"); } });
  const context = { runtime: {}, session: { metadata: {} } };
  for (const modelProviderId of ["an-unknown-provider", "", undefined]) {
    await assert.rejects(preparation.prepareNativeStorageProvider("session-1", { modelProviderId }, context),
      { message: "The saved Codex storage provider is unknown." }, String(modelProviderId));
  }
  assert.deepEqual(reached, [], "no storage was prepared for it");
  for (const modelProviderId of ["openai", "deepseek"]) {
    await assert.rejects(preparation.prepareNativeStorageProvider("session-1", { modelProviderId }, context),
      { message: "storage options reached" }, `${modelProviderId} passes the check`);
  }
  assert.deepEqual(reached.map(([session]) => session.metadata.codex_routing_home_provider), ["openai", "deepseek"]);
});

test("a renewal's attachments are released only for a predecessor whose archived source is identified", async () => {
  const preparation = lifecyclePreparation();
  const predecessor = (metadata) => ({ renewalId: "renewal-1", runtime: {},
    session: { sessionId: "session-1", archived: true, status: "archived", metadata: { renewal_id: "renewal-1", renewed_to: "session-2", ...metadata } } });
  await assert.rejects(preparation.releaseRenewalPredecessorAttachments("session-1", predecessor({})),
    { name: "TypeError", message: "Renewal attachment release requires the archived predecessor source identity." });
  await assert.rejects(preparation.releaseRenewalPredecessorAttachments("session-1", { renewalId: "renewal-1" }),
    { name: "TypeError", message: "Renewal maintenance requires its exact archived predecessor and runtime." });
});
