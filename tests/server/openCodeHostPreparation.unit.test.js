import assert from "node:assert/strict";
import test from "node:test";

import {
  createOpenCodeHostPreparation,
  requireOpenCodeConnection
} from "../../packages/vibe64-terminals/src/server/openCodeHostPreparation.js";

function hostPreparation(overrides = {}) {
  return createOpenCodeHostPreparation({
    env: {},
    getAssistantManager: () => null,
    listConnections: async () => [],
    project: { currentServiceDataRoot: () => "" },
    resolveConnection: async () => null,
    sharedRuntime: {
      closed: false,
      processes: new Map(),
      temporaryConversations: new Map(),
      async writeBindings() {}
    },
    ...overrides
  });
}

// 23 Dec 2026: a release or a failed preparation can remove a session's OpenCode environment while OpenCode creates its
// conversation; publishing the new conversation then failed with "Cannot set properties of undefined".
test("a conversation whose session environment was removed while it started is refused as not running", async () => {
  const preparation = hostPreparation();
  const options = preparation.upstreamSessionOptions({
    key: "session-1",
    selection: { agentId: "build", modelId: "deepseek-chat", modelProviderId: "deepseek" },
    workdir: "/work"
  });
  await assert.rejects(
    options.identity.publish("ses_native_1"),
    (error) => error?.code === "vibe64_opencode_process_not_running" && /closed while it was starting/u.test(error.message)
  );
  assert.equal(preparation.sessionEnvironments.has("session-1"), false);
});

test("an OpenCode conversation host refuses a connection whose key or route changed since it was resolved", async () => {
  const saved = { apiKey: "deepseek-key-2", canonicalUrl: "https://gateway.example.test/v1", modelProviderId: "deepseek" };
  const preparation = hostPreparation({ resolveConnection: async () => saved });
  for (const connection of [
    { apiKey: "deepseek-key-1", baseURL: saved.canonicalUrl, providerId: "deepseek" },
    { apiKey: saved.apiKey, baseURL: "https://other.example.test/v1", providerId: "deepseek" }
  ]) {
    await assert.rejects(
      preparation.conversationHost({ connection }),
      (error) => error?.code === "vibe64_opencode_connection_changed"
    );
  }
});

test("an OpenCode connection with a malformed billing endpoint is refused", () => {
  const connection = { apiKey: "zai-key", modelProviderId: "zai-coding-plan" };
  assert.equal(requireOpenCodeConnection({ ...connection, endpointCode: "coding.v4" }, "zai-coding-plan").endpointCode, "coding.v4");
  for (const endpointCode of ["Coding", "-coding", "coding/v4", "a".repeat(129)]) {
    assert.throws(
      () => requireOpenCodeConnection({ ...connection, endpointCode }, "zai-coding-plan"),
      (error) => error?.code === "vibe64_assistant_connection_route_invalid",
      endpointCode
    );
  }
});

// c119 F5: a missing service data root was a bare TypeError, a 500 with no words the person could act on.
test("OpenCode without a service data root is refused with a code and a sentence, not a TypeError", () => {
  const preparation = hostPreparation();
  assert.throws(
    () => preparation.sharedRoots(),
    (error) => error?.name === "AppError" && error.status === 409 &&
      error.code === "vibe64_opencode_service_data_root_missing" &&
      /OpenCode cannot start/u.test(error.message)
  );
});
