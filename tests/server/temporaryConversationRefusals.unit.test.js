import assert from "node:assert/strict";
import test from "node:test";
import { createTemporaryConversationInteraction } from "../../packages/vibe64-terminals/src/server/temporaryConversationInteraction.js";
import { presentation } from "../../packages/vibe64-terminals/src/server/temporaryConversationRules.js";

// What a temporary chat refuses: commands that do not carry the chat's own authority, a setting it does not offer, a
// model changed in a mode that does not allow it, a settings change that cannot be saved because another holds it, and
// a name or draft that cannot be kept.

const SESSION = "session-1";
const CHAT = "chat-1";
const CATALOG_REVISION = `sha256:${"a".repeat(64)}`;

function interaction({ mode = "senior", routingExclusive } = {}) {
  const executed = [];
  const saved = [];
  const record = {
    conversationId: CHAT,
    state: "open",
    agentSettings: { model: "model-a", thinking: "low" },
    assistantSelection: {
      engineId: "codex",
      modelProviderId: "openai",
      agentId: "codex",
      modelId: "model-a",
      catalogRevision: CATALOG_REVISION
    },
    routingMetadata: {}
  };
  const context = {
    runtime: {
      store: {
        runSessionExclusive: routingExclusive || (async (_session, _name, operation) => ({ acquired: true, value: await operation() }))
      }
    }
  };
  const chats = createTemporaryConversationInteraction({
    chatRecords: {
      recordFor: async () => record,
      selectedContext: () => ({ session: { metadata: { assistant_routing: JSON.stringify({ mode }) } } }),
      saveWith: async (_ctx, current, change) => {
        const patch = change(current);
        saved.push(patch);
        return { ...current, ...patch };
      },
      purposes: async () => ({})
    },
    chatTurns: { routingContext: async () => ({}), write: async (_session, _options, operation) => operation({}) },
    chatLifecycle: {},
    sessionAgent: { resolveSelection: async selection => ({ ...selection, catalogRevision: CATALOG_REVISION }), requireAssistantAccessForSelection: async () => {} },
    conversationRuntime: {},
    actions: { execute: async call => { executed.push(call); return { ok: true }; } },
    attachments: {},
    readSessionContext: async () => context,
    publishSessionChanged: async () => {},
    routing: { applyGoalSelection: async () => {} },
    conversationTurns: {}
  });
  return { chats, executed, saved };
}

const authority = (extra = {}) => ({
  sessionId: SESSION,
  conversationId: CHAT,
  projectSlug: "shop",
  requestContext: { surface: "app" },
  ...extra
});

async function binding(chats) {
  return chats.conversationBinding(SESSION, { temporaryConversationId: CHAT, runtime: { stateRoot: "/state" } });
}

test("a chat's commands run only with the authority of that chat in that session", async () => {
  const { chats, executed } = interaction();
  const { commands } = await binding(chats);
  const refused = error => error.status === 403 && error.code === "conversation_forbidden"
    && error.messageCode === "vibe64_temporary_command_forbidden";
  const foreign = [
    undefined,
    {},
    { browserAuthority: authority({ conversationId: "chat-2" }) },
    { browserAuthority: authority({ sessionId: "session-2" }) }
  ];
  for (const context of foreign) {
    await assert.rejects(async () => commands.cancel({}, context), refused);
    await assert.rejects(async () => commands.send({ messageId: "m1", text: "hi", data: {} }, context), refused);
    await assert.rejects(async () => commands.select({ agentSettings: { model: "model-b" } }, context), refused);
  }
  assert.deepEqual(executed, []);

  await commands.select({ agentSettings: { model: "model-b" } }, { browserAuthority: authority() });
  assert.equal(executed.length, 1);
  assert.deepEqual(executed[0].input, {
    agentSettings: { model: "model-b" },
    sessionId: SESSION,
    conversationId: CHAT,
    projectSlug: "shop"
  });
  assert.deepEqual(executed[0].context, { surface: "app" });
});

test("a chat selects only its declared mode or model", async () => {
  const { chats, executed } = interaction();
  const { commands } = await binding(chats);
  const context = { browserAuthority: authority() };
  for (const input of [{ presentation: { title: "x" } }, { agentSettings: { model: "m" }, extra: true }, null]) {
    assert.throws(() => commands.select(input, context), error => error.status === 400 && error.code === "conversation_input_invalid");
  }
  assert.deepEqual(executed, []);
});

test("a model is customized only in a mode that lets the person pick one", async () => {
  // The workspace owner, who may pick Senior or Junior (a team member's choices are temporaryChatModeChoices'); with no
  // person, who is the owner depends on the host (actionContext.js, actsAsWorkspaceOwner).
  const change = { sessionId: SESSION, conversationId: CHAT, agentSettings: { model: "model-b", thinking: "low" }, vibe64User: { role: "owner" } };
  const auto = interaction({ mode: "auto" });
  await assert.rejects(auto.chats.updateTemporaryConversation(SESSION, change), error => error.status === 409
    && error.code === "vibe64_temporary_chat_mode_required" && error.message === "Choose Senior or Junior before customizing its model.");
  const fix = interaction({ mode: "fix" });
  await assert.rejects(fix.chats.updateTemporaryConversation(SESSION, change), error => error.status === 409
    && error.code === "vibe64_fix_chat_model_from_models");
  assert.deepEqual([...auto.saved, ...fix.saved], []);

  const senior = interaction({ mode: "senior" });
  const updated = await senior.chats.updateTemporaryConversation(SESSION, change);
  assert.equal(updated.ok, true);
  const override = JSON.parse(updated.routingMetadata.assistant_routing).override;
  assert.deepEqual([override.modelId, override.variantId], ["model-b", "low"], "the chat keeps the model the person chose");
  assert.deepEqual(senior.saved.map(patch => patch.agentSettings), [{ model: "model-b", thinking: "low" }]);
});

test("a settings change is refused, saving nothing, while another one holds the chat's settings", async () => {
  const waited = [];
  const { chats, saved } = interaction({
    routingExclusive: async (session, name, _operation, options) => {
      waited.push({ session, name, options });
      return { acquired: false };
    }
  });
  await assert.rejects(
    chats.updateTemporaryConversation(SESSION, { sessionId: SESSION, conversationId: CHAT, agentSettings: { model: "model-b", thinking: "low" } }),
    error => error.status === 409 && error.code === "vibe64_conversation_settings_busy"
  );
  assert.deepEqual(saved, []);
  assert.deepEqual(waited, [{
    session: SESSION,
    name: `assistant-settings-${CHAT}`,
    options: { operation: "temporary-assistant-settings", waitMs: 10_000 }
  }]);
});

test("a chat's name and draft are kept only when they are text of a size the chat can hold", () => {
  for (const field of ["title", "draft"]) {
    for (const value of [42, null, ["x"], { text: "x" }]) {
      assert.throws(
        () => presentation({ [field]: value }),
        error => error.status === 400 && error.code === "vibe64_conversation_field_invalid" && error.params?.field === field,
        `${field}: ${typeof value}`
      );
    }
  }
  // Too much text says its limit: a draft's is 100,000 characters, a name's is its own (below).
  assert.throws(
    () => presentation({ draft: "x".repeat(100_001) }),
    error => error.status === 400 && error.code === "vibe64_conversation_field_too_long" && error.params?.max === 100_000
      && error.params?.field === "draft" && error.message === "A chat draft can be at most 100,000 characters."
  );
  assert.throws(
    () => presentation({ title: "x".repeat(100_001) }),
    error => error.status === 400 && error.code === "vibe64_conversation_title_too_long" && error.params?.max === 80
  );
  assert.deepEqual(presentation({ draft: "x".repeat(100_000) }), { draft: "x".repeat(100_000) });
  assert.deepEqual(presentation({}), {});
  assert.deepEqual(presentation({ other: "ignored" }), {});

  assert.throws(
    () => presentation({ title: "x".repeat(81) }),
    error => error.status === 400 && error.code === "vibe64_conversation_title_too_long" && error.params?.max === 80
      && error.message === "Chat names can be at most 80 characters."
  );
  assert.deepEqual(presentation({ title: "x".repeat(80) }), { title: "x".repeat(80) });
  // The limit counts the name as kept, with its white space and control characters collapsed.
  assert.deepEqual(presentation({ title: `  ${"y".repeat(78)} \n\t\u0007 z  ` }), { title: `${"y".repeat(78)} z` });
  assert.deepEqual(presentation({ title: "first\nsecond\u0000third" }), { title: "first second third" });
  assert.deepEqual(presentation({ title: " \n " }), { title: "" });
});
