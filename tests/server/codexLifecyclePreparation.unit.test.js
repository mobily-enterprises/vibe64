import assert from "node:assert/strict";
import test from "node:test";
import { createCodexLifecyclePreparation } from "../../packages/vibe64-terminals/src/server/codexLifecyclePreparation.js";

// What Codex's lifecycle preparation refuses before it binds a saved storage provider or releases a renewal's
// predecessor attachments.

function lifecyclePreparation({ storageOptions = async () => { throw new Error("storage options reached"); }, project = {}, runtime = {} } = {}) {
  return createCodexLifecyclePreparation({
    project,
    runtimeHost: {},
    sessionRuntimeHost: { createRuntimeForSession: async () => runtime, codexAppServerStorageRuntimeOptionsForSession: storageOptions },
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

test("a session's cleanup that cannot find where its attachments are kept says so as a retryable failure, not silently", async () => {
  const lookup = new Error("the runtime could not be read");
  const runtime = { getSession: async () => ({ sessionId: "session-1", metadata: {} }), stateRoot: "/unit/state" };
  const preparation = lifecyclePreparation({ project: { createRuntimeWithoutSource: async () => { throw lookup; } }, runtime });
  const cleanup = await preparation.prepareCodexSessionCleanup("session-1").read();
  await assert.rejects(cleanup.complete(null), (error) => {
    assert.equal(error.code, "vibe64_session_cleanup_attachments_unlocated");
    assert.equal(error.retryable, true);
    assert.equal(error.message, "Closing the session could not find where its uploaded attachments are kept, so it left them in place. Try again.");
    assert.equal(error.cause, lookup);
    return true;
  });
  // A changeover keeps the attachments, so it never looks for them.
  const changeover = await preparation.prepareCodexSessionCleanup("session-1", { changeover: true }).read();
  await changeover.complete(null);
});
