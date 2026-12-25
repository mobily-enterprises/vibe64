import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { createRetainedConversationHelper } from "../../packages/vibe64-terminals/src/server/retainedConversationHelper.js";

const PROFILE = {
  profileId: "helper", workloadId: "conversation_summary", providerId: "codex", revision: "helper-v1", model: "cheap-helper", thinking: "low",
  limits: { maxInputCharacters: 200000, maxOutputCharacters: 16000, timeoutMs: 120000 },
  policy: { environmentAccess: false, networkAccess: false, repositoryWrite: false, tools: "none" },
  request: { allowProviderModelFallback: false, reasoning: true, summary: false }
};

async function runWith(t, response) {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-retained-helper-"));
  t.after(() => rm(root, { force: true, recursive: true }));
  let retained = null;
  const helper = createRetainedConversationHelper({
    root,
    receipt: { read: () => structuredClone(retained), async write(value) { retained = structuredClone(value); } },
    terminals: {
      resolveAssistantPurpose: async () => ({ available: true, effectiveSelection: { modelId: "cheap-helper" }, connectionIdentity: "member-helper" }),
      resolveEphemeralAgentExecutionProfile: async () => PROFILE,
      runEphemeralAgentChatTurn: async () => response,
      deleteEphemeralAgentConversation: async () => ({ ok: true })
    }
  });
  return helper.runHelper({}, {
    workloadId: "conversation_summary", stableContext: "Summarize.", promptLabel: "Summarize", data: {},
    outputSchema: { type: "object" }, signal: new AbortController().signal
  });
}

// A Helper that did not finish keeps the code and status it ended with, so the caller can tell a cancelled run from a
// failed one and the person is told to try again.
test("a Helper that does not finish keeps its code and says how it ended", async (t) => {
  await assert.rejects(runWith(t, { ok: false, code: "vibe64_helper_failed", error: "The model refused." }), (error) => {
    assert.equal(error.code, "vibe64_helper_failed");
    assert.equal(error.message, "The model refused.");
    return true;
  });
  await assert.rejects(runWith(t, { ok: true, status: "cancelled" }), (error) => {
    assert.ok(error.status >= 400 && error.status < 500);
    assert.match(error.message, /cancelled/u);
    assert.match(error.message, /Try again/u);
    assert.ok(error.code, "a refusal carries a code");
    return true;
  });
  await assert.rejects(runWith(t, { ok: false }), (error) => {
    assert.match(error.message, /Try again/u);
    return true;
  });
});
