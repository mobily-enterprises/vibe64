import assert from "node:assert/strict";
import test from "node:test";
import { createOpenCodeScopedPreparation } from "../../packages/vibe64-terminals/src/server/openCodeScopedPreparation.js";

// A bounded OpenCode helper's answer is held to its execution profile's output limit; a conversation that is no helper's
// is not.

function scopedPreparation() {
  return createOpenCodeScopedPreparation({
    project: {},
    contextFor: async () => ({ sessionId: "helper_1", key: "project\0helper_1", assistantScope: { id: "helper_1" } }),
    hostPreparation: {
      async prepareProcess() { return {}; },
      sharedRoots: () => ({ workdir: "/shared" }),
      promptContext: () => null,
      async writeSessionEnvironmentRegistry() {}
    },
    events: { detachedObservationProjection: () => ({}) },
    publishSessionChanged: async () => {},
    trackShutdownWork: (work) => work,
    prepareSessionCleanup: async () => null,
    logger: { warn() {}, info() {} }
  });
}

const helperProfile = (maxOutputCharacters) => ({
  limits: { maxInputCharacters: 10_000, maxOutputCharacters, timeoutMs: 30_000 },
  model: "provider-owned-model",
  policy: { environmentAccess: false, networkAccess: false, repositoryWrite: false, tools: "none" },
  profileId: "helper",
  providerId: "opencode",
  request: { allowProviderModelFallback: false, reasoning: true, summary: false },
  revision: "opencode-helper-v1",
  thinking: "low",
  workloadId: "source_explanation"
});

test("a bounded OpenCode helper's answer over its profile's output limit is refused, and one within it is returned as it is", async () => {
  const existing = await scopedPreparation().prepareExistingDetachedTarget("helper_1", { conversationId: "conversation_1" }, {});
  const profile = helperProfile(10);
  const answer = { text: "x".repeat(10), threadId: "thread_1" };
  assert.equal(existing.projectResult(answer, profile), answer, "an answer at the limit is returned as it is");
  assert.equal(existing.projectResult({ text: "x".repeat(10_000) }, null).text.length, 10_000, "a conversation with no profile has no limit");
  assert.throws(() => existing.projectResult({ text: "x".repeat(11) }, profile), (error) => {
    assert.equal(error.code, "vibe64_opencode_execution_output_too_large");
    assert.equal(error.message, "The bounded OpenCode helper output exceeded its execution-profile limit.");
    assert.equal(error.statusCode ?? error.status, 502);
    return true;
  });
});

test("a bounded OpenCode helper's turn is refused before anything is prepared when its input is over the profile's limit", async () => {
  const preparation = scopedPreparation();
  const input = { prompt: "x".repeat(11), executionProfile: { ...helperProfile(10), limits: { maxInputCharacters: 10, maxOutputCharacters: 10, timeoutMs: 30_000 } } };
  await assert.rejects(preparation.prepareDetachedChatTurn("helper_1", input, {}), (error) => {
    assert.equal(error.code, "vibe64_opencode_execution_input_too_large");
    assert.equal(error.statusCode ?? error.status, 413);
    return true;
  });
});
