import assert from "node:assert/strict";
import test from "node:test";
import { createTemporaryConversationInteraction } from "../../packages/vibe64-terminals/src/server/temporaryConversationInteraction.js";
import { createTemporaryConversationLifecycle } from "../../packages/vibe64-terminals/src/server/temporaryConversationLifecycle.js";
import { temporaryAutoModeRefusal } from "../../packages/vibe64-terminals/src/server/temporaryConversationRules.js";
import { serializeVibe64AssistantSelection } from "@local/vibe64-runtime/shared";

// A temporary chat that refuses Auto, or a model change in Auto, names the modes the person may pick: Senior or
// Junior for the workspace owner, Fix it with AI or Custom for a team member, who is refused Senior and Junior.

const SESSION = "session-1";
const CHAT = "chat-1";
const CATALOG_REVISION = `sha256:${"a".repeat(64)}`;
const OWNER = { role: "owner" };
const MEMBER = { role: "member" };

function interaction(mode) {
  const record = {
    conversationId: CHAT,
    state: "open",
    agentSettings: { model: "model-a", thinking: "low" },
    assistantSelection: { engineId: "codex", modelProviderId: "openai", agentId: "codex", modelId: "model-a", catalogRevision: CATALOG_REVISION },
    routingMetadata: {}
  };
  const context = { runtime: { store: { runSessionExclusive: async (_s, _n, operation) => ({ acquired: true, value: await operation() }) } } };
  return createTemporaryConversationInteraction({
    chatRecords: {
      recordFor: async () => record,
      selectedContext: () => ({ session: { metadata: { assistant_routing: JSON.stringify({ mode }) } } }),
      saveWith: async (_ctx, current, change) => ({ ...current, ...change(current) }),
      save: async () => {},
      purposes: async () => ({})
    },
    chatTurns: { routingContext: async () => ({}), write: async (_session, _options, operation) => operation({}) },
    chatLifecycle: {},
    sessionAgent: { resolveSelection: async (selection) => ({ ...selection, catalogRevision: CATALOG_REVISION }), requireAssistantAccessForSelection: async () => {} },
    conversationRuntime: {},
    actions: { execute: async () => ({ ok: true }) },
    attachments: {},
    readSessionContext: async () => context,
    publishSessionChanged: async () => {},
    routing: { applyGoalSelection: async () => {} },
    conversationTurns: {}
  });
}

function lifecycle() {
  const assistant_selection = serializeVibe64AssistantSelection({ engineId: "codex", modelProviderId: "openai", agentId: "codex",
    modelId: "model-a", variantId: "low", catalogRevision: CATALOG_REVISION });
  const ctx = { session: { metadata: { assistant_selection } }, runtime: { store: { readSessionConversation: async () => null } } };
  return createTemporaryConversationLifecycle({
    chatRecords: {},
    chatTurns: { writeSnapshot: async (_sessionId, _options, operation) => operation(ctx) },
    conversationRuntime: {}, conversationTurns: {}, logger: {}, publishSessionChanged: async () => {},
    readSessionContext: async () => {}, routing: {}, sessionAgent: {},
    temporaryCompletionAttempts: 1, temporaryCompletionRetryMs: 0
  });
}

// What each person is told to pick; a team member is never pointed at Senior or Junior, an owner at their modes.
const autoOffers = {
  owner: { picks: /Choose Senior or Junior/u, never: /Fix it with AI|Custom/u },
  member: { picks: /Choose Fix it with AI or Custom/u, never: /Senior|Junior/u }
};
const modelOffers = {
  owner: { picks: /Choose Senior or Junior before customizing its model/u, never: /Fix it with AI|Custom/u },
  member: { picks: /Choose Custom to pick its model/u, never: /Senior|Junior/u }
};

function refusedWith(status, code, offer) {
  return (error) => {
    assert.equal(error.status ?? error.statusCode, status, error.message);
    assert.equal(error.code, code, error.message);
    assert.match(error.message, offer.picks);
    assert.doesNotMatch(error.message, offer.never);
    return true;
  };
}

test("Auto refused in a temporary chat names the modes the person may pick", async () => {
  assert.match(temporaryAutoModeRefusal(true).message, /Auto is available in Main chat only/u);
  refusedWith(400, "vibe64_temporary_chat_auto_unavailable", autoOffers.owner)(temporaryAutoModeRefusal(true));
  refusedWith(400, "vibe64_temporary_chat_auto_unavailable", autoOffers.member)(temporaryAutoModeRefusal(false));
  for (const [who, vibe64User] of [["owner", OWNER], ["member", MEMBER]]) {
    const change = { sessionId: SESSION, conversationId: CHAT, assistantRouting: { mode: "auto" }, vibe64User };
    await assert.rejects(interaction("fix").updateTemporaryConversation(SESSION, change),
      refusedWith(400, "vibe64_temporary_chat_auto_unavailable", autoOffers[who]));
    await assert.rejects(lifecycle().createTemporaryConversation(SESSION, { assistantRouting: { mode: "auto" }, vibe64User }),
      refusedWith(400, "vibe64_temporary_chat_auto_unavailable", autoOffers[who]));
  }
});

test("a model change in an Auto temporary chat names the mode that lets the person pick one", async () => {
  for (const [who, vibe64User] of [["owner", OWNER], ["member", MEMBER]]) {
    const change = { sessionId: SESSION, conversationId: CHAT, agentSettings: { model: "model-b", thinking: "low" }, vibe64User };
    await assert.rejects(interaction("auto").updateTemporaryConversation(SESSION, change),
      refusedWith(409, "vibe64_temporary_chat_mode_required", modelOffers[who]));
  }
});
