import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createVibe64SessionStore } from "@local/vibe64-runtime/server/sessionStore";
import { serializeVibe64AssistantSelection } from "@local/vibe64-runtime/shared";
import { discardAssistantChangeoverMessage, sessionConversationKey, rememberAssistantBeforeChangeover, replaceNativeConversation, requireCompletedConversationRewind, requireCompletedNativeConversationReplacement, sendWithAssistantChangeover } from "../../packages/vibe64-terminals/src/server/assistantChangeover.js";
import { createSessionConversationBinding, readMainConversationHistory } from "../../packages/vibe64-terminals/src/server/mainConversationBinding.js";
import { zapHandover } from "../../packages/vibe64-terminals/src/shared/conversationZap.js";

function selection(engineId, providerId = "") {
  return { engineId, agentId: engineId === "codex" ? "codex" : "build",
    modelProviderId: providerId || (engineId === "codex" ? "openai" : "deepseek"),
    modelId: engineId === "codex" ? "gpt-6-astra" : "deepseek-chat",
    variantId: "", catalogRevision: `sha256:${"a".repeat(64)}` };
}

async function harness(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-changeover-"));
  t.after(() => rm(root, { force: true, recursive: true }));
  const makeStore = () => createVibe64SessionStore({ projectContextRoot: root, projectRuntimeRoot: path.join(root, "runtime") });
  let store = makeStore();
  const sessionId = "changeover";
  await store.createSession({ runtimeKind: "genesis", sessionId });
  await store.writeMetadataValue(sessionId, "assistant_selection", serializeVibe64AssistantSelection(selection("codex")));
  const calls = [];
  const receipts = new Set();
  const logs = [];
  let serial = 0;
  const api = {
    get store() { return store; },
    calls, logs, receipts, failure: "", inspectUnknown: false, notAdmitted: false, provisional: new Set(),
    nativeThread: "", closeFailure: false,
    // Named store operations a test replaces; a restart starts with the real ones.
    storeDoubles: {},
    async replace(input) { return replaceNativeConversation(sessionId, input, await api.context(), agent); },
    async bindNative() {
      for (const [name, value] of Object.entries({ codex_conversation_id: "codex-original-thread",
        codex_conversation_workdir: root, agent_identity_provider: "codex",
        agent_identity_conversation_id: "codex-original-thread", agent_identity_workdir: root })) {
        await store.writeMetadataValue(sessionId, name, value);
      }
    },
    // A provisional message (its native receipt unconfirmed) reads as one, whether the whole chat is read or only
    // the turns the changeover asks for.
    async context() {
      const unconfirmed = turn => !turn || !api.provisional.has(turn.user?.messageId) ? turn : {
        ...turn, user: { ...turn.user, receipt: false },
        messages: turn.messages.map(message => message.role === "user" ? { ...message, receipt: false } : message)
      };
      const conversationStorage = {
        ...store.conversationStorage,
        read: (scope, operation) => store.conversationStorage.read(scope, transaction => operation({
          ...transaction,
          readTurn: async (...args) => unconfirmed(await transaction.readTurn(...args)),
          readChangesAfter: async after => {
            const changes = await transaction.readChangesAfter(after);
            return { ...changes, turns: changes.turns.map(unconfirmed) };
          }
        }))
      };
      return { runtime: { store: { ...store, ...api.storeDoubles, ...(api.provisional.size ? {
        readConversationLog: async id => (await store.readConversationLog(id)).map(unconfirmed),
        conversationStorage
      } : {}) } }, session: await store.readSession(sessionId) };
    },
    async select(engineId, providerId) {
      const context = await api.context();
      const old = sessionConversationKey(context.session);
      const next = selection(engineId, providerId);
      if (old !== sessionConversationKey({ metadata: { assistant_selection: JSON.stringify(next) } })) await rememberAssistantBeforeChangeover(context, old);
      await store.writeMetadataValue(sessionId, "assistant_selection", serializeVibe64AssistantSelection(next));
    },
    async cancel(messageId) { return discardAssistantChangeoverMessage(sessionId, messageId, await api.context()); },
    async send(message, messageId = `message-${++serial}`) {
      return sendWithAssistantChangeover(sessionId, { message, messageId }, await api.context(), agent, (entry) => logs.push(entry));
    },
    async restart() { store = makeStore(); api.storeDoubles = {}; },
    async history() { return store.readConversationLog(sessionId); },
    async editAnswer(turnId, text) { await store.upsertConversationAssistantMessage(sessionId, { turnId, text }); }
  };
  const agent = {
    async closeSession(_id, context) {
      assert.equal(context.changeover, true);
      assert.equal(context.forgetConversationBinding, true);
      if (api.closeFailure) throw new Error("Native stop unconfirmed");
      api.nativeThread = "fresh-successor";
      return { ok: true };
    },
    async inspectMessageAdmission(_id, { messageId, threadId }) {
      if (!api.inspectUnknown && receipts.has(`${threadId}/${messageId}`)) return { admission: "accepted" };
      return { admission: api.notAdmitted ? "not-admitted" : "unknown" };
    },
    async sendMessage(_id, input, context) {
      const selected = JSON.parse(context.session.metadata.assistant_selection);
      const { engineId } = selected;
      const threadId = api.nativeThread || `${sessionConversationKey(context.session)}-original-thread`;
      if (api.failure === "preflight") return { ok: false, delivered: false };
      await input.onPromptSending?.({ threadId });
      calls.push({ engineId, threadId, messageId: input.messageId, message: input.message });
      if (api.failure === "lost-before-acceptance") throw new Error("connection lost before native acceptance");
      if (api.failure === "rejected") {
        await input.onPromptRejected?.();
        return { ok: false, delivered: false };
      }
      receipts.add(`${threadId}/${input.messageId}`);
      if (api.failure === "lost-response") throw new Error("connection lost after native acceptance");
      await store.writeConversationUserMessage(sessionId, {
        messageId: input.messageId, text: input.displayMessage || input.message, turnMetadata: { engineId, assistantSelection: selected }
      });
      await store.writeConversationAssistantMessage(sessionId, {
        messageId: `reply-${input.messageId}`, text: `${engineId} answer to ${input.displayMessage || input.message}`
      });
      if (api.failure === "lost-after-persist") throw new Error("local delivery state was lost");
      return { ok: true, delivered: true, threadId };
    }
  };
  return api;
}

test("changeover accompanies the normal user prompt and keeps the authored bubble clean", async (t) => {
  const h = await harness(t);
  await h.send("Build a clock");
  assert.equal(h.calls[0].message, "Build a clock");
  await h.select("opencode");
  assert.equal(h.calls.length, 1, "selection must not send a prompt");
  await h.send("Make it blue");
  assert.equal(h.calls.length, 2);
  assert.match(h.calls[1].message, /Build a clock/);
  assert.ok(h.calls[1].message.endsWith("User's message:\nMake it blue"));
  assert.equal((await h.history()).at(-1).user.text, "Make it blue");
  assert.equal((await h.history()).at(-1).metadata.engineId, "opencode");
  await h.select("codex");
  await h.send("Now add seconds");
  assert.equal(h.calls[2].threadId, h.calls[0].threadId);
  assert.match(h.calls[2].message, /Make it blue/);
  assert.doesNotMatch(h.calls[2].message, /Build a clock/);
  assert.equal(h.logs.filter((entry) => entry.event === "accepted").length, 3,
    "ordinary sends and catch-up sends both retain exact native admission evidence");
  assert.ok(h.logs.every((entry) => !Object.hasOwn(entry, "message")));
});

test("changeover preserves the recorded model behind each orchestrator's messages", async (t) => {
  const h = await harness(t);
  await h.send("Plan the green marker");
  await h.select("codex", "deepseek");
  const coder = { ...selection("codex", "deepseek"), modelId: "deepseek-flash", variantId: "high" };
  await h.store.writeMetadataValue("changeover", "assistant_selection", serializeVibe64AssistantSelection(coder));
  await h.send("Create the green marker");
  const recorded = await h.history();
  await h.select("opencode");
  await h.send("What did DeepSeek create?");
  const { messages } = JSON.parse(h.calls.at(-1).message.split("\n").find((line) => line.startsWith('{"messages":')));
  for (const [index, request] of ["Plan the green marker", "Create the green marker"].entries()) {
    const turn = messages.filter((message) => message.text.includes(request));
    assert.deepEqual(turn.map((message) => message.role), ["user", "assistant"]);
    for (const message of turn) {
      assert.deepEqual(message.assistantSelection, recorded[index].metadata.assistantSelection);
    }
  }
  assert.equal((await h.history()).at(-1).user.text, "What did DeepSeek create?");
});

test("switching repeatedly without sending never acknowledges missed history", async (t) => {
  const h = await harness(t);
  await h.send("Start here");
  await h.select("opencode");
  await h.select("codex");
  await h.send("Still here");
  assert.equal(h.calls.at(-1).message, "Still here");
  await h.select("opencode");
  await h.send("Continue there");
  assert.match(h.calls.at(-1).message, /Start here/);
  assert.match(h.calls.at(-1).message, /Still here/);
});

test("old bubble edits survive repeated engine changes and server restarts", async (t) => {
  const h = await harness(t);
  await h.send("Original request");
  const firstTurn = (await h.history())[0].turnId;
  for (let round = 1; round <= 12; round += 1) {
    await h.editAnswer(firstTurn, `Corrected answer ${round}`);
    await h.select(round % 2 ? "opencode" : "codex");
    await h.restart();
    await h.send(`Continue ${round}`);
    assert.match(h.calls.at(-1).message, new RegExp(`Corrected answer ${round}`));
    if (round > 1) assert.match(h.calls.at(-1).message, /"corrected":true/);
    assert.ok(h.calls.at(-1).message.endsWith(`Continue ${round}`));
  }
  assert.equal(h.calls.length, 13);
  assert.equal(new Set(h.calls.map((call) => call.threadId)).size, 2);
});

test("editing a bubble within the same engine sends a correction once", async (t) => {
  const h = await harness(t);
  await h.send("First");
  await h.send("Second");
  await h.editAnswer((await h.history())[0].turnId, "The corrected decision");
  await h.send("Use that decision");
  assert.match(h.calls.at(-1).message, /The corrected decision/);
  await h.send("Next task");
  assert.equal(h.calls.at(-1).message, "Next task");
});

test("an answer edited before the next send or first switch is never mistaken for native history", async (t) => {
  const h = await harness(t);
  await h.send("First answer");
  await h.editAnswer((await h.history())[0].turnId, "Corrected immediately");
  await h.select("opencode");
  await h.send("See that correction");
  await h.select("codex");
  await h.send("Return to the correction");
  assert.match(h.calls.at(-1).message, /Corrected immediately/);
  assert.match(h.calls.at(-1).message, /"corrected":true/);
});

test("an edited legacy answer retains its original version before changeover is initialized", async (t) => {
  const h = await harness(t);
  await h.store.writeConversationUserMessage("changeover", { text: "Legacy request", messageId: "legacy-request" });
  const answer = await h.store.writeConversationAssistantMessage("changeover", { text: "Legacy answer", messageId: "legacy-answer" });
  await h.editAnswer(answer.turnId, "Corrected legacy answer");
  await h.send("Use the correction");
  assert.match(h.calls.at(-1).message, /Corrected legacy answer/);
  assert.match(h.calls.at(-1).message, /"corrected":true/);
});

test("a new engine gets 30 recent bubbles; a returning engine gets all missed bubbles", async (t) => {
  const h = await harness(t);
  for (let i = 0; i < 20; i += 1) await h.send(`Earlier ${i}`);
  await h.select("opencode");
  await h.send("Switch now");
  // 20 turns are 40 bubbles (each request and its answer): the 30 most recent are turns 5 to 19, both bubbles each.
  const quoted = JSON.parse(h.calls.at(-1).message.split("\n").find((line) => line.startsWith('{"messages":'))).messages;
  assert.equal(quoted.length, 30);
  assert.deepEqual([quoted[0].text, quoted.at(-1).text], ["Earlier 5", "codex answer to Earlier 19"]);
  assert.doesNotMatch(h.calls.at(-1).message, /Earlier 4"/);
  for (let i = 0; i < 20; i += 1) await h.send(`Missed ${i}`);
  await h.select("codex");
  await h.send("Return now");
  assert.match(h.calls.at(-1).message, /Missed 0/);
  assert.match(h.calls.at(-1).message, /Missed 19/);
});

test("preflight failure can be edited and retried without losing the preamble", async (t) => {
  const h = await harness(t);
  await h.send("Background");
  await h.select("opencode");
  h.failure = "preflight";
  await h.send("First draft", "draft-one");
  h.failure = "";
  await h.send("Edited draft", "draft-two");
  assert.match(h.calls.at(-1).message, /Background/);
  assert.match(h.calls.at(-1).message, /You are joining an existing Vibe64 session/);
  assert.ok(h.calls.at(-1).message.endsWith("Edited draft"));
  assert.doesNotMatch(h.calls.at(-1).message, /First draft/);
});

test("an explicit native rejection retries the same frozen prompt", async (t) => {
  const h = await harness(t);
  await h.send("Background");
  await h.select("opencode");
  h.failure = "rejected";
  await h.send("Continue", "retry-message");
  const rejected = h.calls.at(-1).message;
  h.failure = "";
  await h.send("Continue", "retry-message");
  assert.equal(h.calls.at(-1).message, rejected);
  assert.equal((await h.history()).at(-1).user.text, "Continue");
});

test("lost receipt plus restart checks acceptance and never resends or exposes the preamble", async (t) => {
  const h = await harness(t);
  await h.send("Background");
  await h.select("opencode");
  h.failure = "lost-response";
  await assert.rejects(h.send("Continue", "lost-message"), /connection lost/);
  await h.restart();
  h.failure = "";
  const result = await h.send("Continue", "lost-message");
  assert.equal(result.delivered, true);
  assert.equal(h.calls.length, 2);
  assert.equal((await h.history()).at(-1).user.text, "Continue");
  await h.send("Continue", "lost-message");
  assert.equal(h.calls.length, 2);
});

test("provisional history cannot settle pending or duplicate delivery and never enters quoted prompts or fingerprints", async (t) => {
  const h = await harness(t);
  await h.send("Original", "first");
  await h.select("opencode");
  h.failure = "lost-response";
  await assert.rejects(h.send("Unconfirmed", "second"), /connection lost/);
  await h.store.writeConversationUserMessage("changeover", {
    messageId: "second", text: "Unconfirmed", turnMetadata: { engineId: "opencode", assistantSelection: selection("opencode") }
  });
  h.provisional.add("second");
  h.failure = "";
  h.inspectUnknown = true;
  const pending = await h.send("Unconfirmed", "second");
  assert.equal(pending.delivered, false);
  assert.equal(pending.code, "vibe64_changeover_delivery_unconfirmed");
  assert.equal(h.calls.length, 2);
  assert.ok(JSON.parse(await h.store.readMetadataValue("changeover", "assistant_changeover")).engines.opencode.pending);
  h.inspectUnknown = false;
  assert.equal((await h.send("Unconfirmed", "second")).delivered, true);
  assert.equal(h.calls.length, 2);
  assert.equal(JSON.parse(await h.store.readMetadataValue("changeover", "assistant_changeover")).engines.opencode.pending, undefined);
  h.inspectUnknown = true;
  assert.equal((await h.send("Unconfirmed", "second")).delivered, false);
  assert.equal(h.calls.length, 2);
  const context = await h.context();
  const projected = await readMainConversationHistory(context.runtime.store, "changeover");
  const original = await readMainConversationHistory(h.store, "changeover");
  assert.equal(projected.find(message => message.messageId === "second").receipt, false);
  assert.deepEqual(projected.map(message => message.version), original.map(message => message.version));
  await h.select("codex");
  await h.send("Continue", "third");
  assert.match(h.calls.at(-1).message, /Unconfirmed/);
  assert.doesNotMatch(h.calls.at(-1).message, /"receipt"/);
  assert.equal((await h.history()).some(turn => turn.messages.some(message => Object.hasOwn(message, "receipt"))), false);
});

test("a saved authored bubble confirms acceptance even when native receipt inspection is unavailable", async (t) => {
  const h = await harness(t);
  await h.send("Background");
  await h.select("opencode");
  h.failure = "lost-after-persist";
  await assert.rejects(h.send("Continue", "saved-message"), /local delivery state was lost/u);
  await h.restart();
  h.inspectUnknown = true;
  h.failure = "";
  assert.equal((await h.send("Continue", "saved-message")).delivered, true);
  assert.equal(h.calls.length, 2);
  await h.send("Next request");
  assert.equal(h.calls.length, 3);
});

test("uncertain receipt blocks replay but permits switching to another engine", async (t) => {
  const h = await harness(t);
  await h.send("Background");
  await h.select("opencode");
  h.failure = "lost-response";
  await assert.rejects(h.send("Continue", "lost-message"), /connection lost after native acceptance/u);
  h.failure = "";
  h.inspectUnknown = true;
  await h.restart();
  assert.equal((await h.send("Continue", "lost-message")).code, "vibe64_changeover_delivery_unconfirmed");
  assert.equal(h.calls.length, 2);
  await h.select("codex");
  assert.equal((await h.send("Use this AI instead")).delivered, true);
  assert.equal(h.calls.length, 3);
});

// Production incident: one lost message made every later message to its chat fail.
for (const wayOut of ["proof it never arrived", "Cancel"]) {
  test(`an unconfirmed attempt blocks only its own retry: a newer message is not sent until ${wayOut} decides it`, async (t) => {
    const h = await harness(t);
    await h.send("Background");
    h.failure = "lost-before-acceptance";
    await assert.rejects(h.send("Lost", "lost-message"), /before native acceptance/);
    h.failure = "";
    await assert.rejects(h.send("Next request", "next-message"), error => {
      assert.equal(error.code, "vibe64_assistant_earlier_delivery_unconfirmed");
      assert.equal(error.statusCode, 409);
      assert.equal(error.delivery, "not-sent", "the newer message was never prepared or dispatched");
      assert.deepEqual(error.details, { unconfirmedMessageId: "lost-message" });
      assert.match(error.message, /Retry that earlier message .* or Cancel it/);
      return true;
    });
    const retry = await h.send("Lost", "lost-message");
    assert.equal(retry.code, "vibe64_changeover_delivery_unconfirmed");
    assert.match(retry.error, /Cancel it so later messages can be sent/);
    assert.equal(h.calls.length, 2, "neither the retry nor the newer message is dispatched");
    if (wayOut === "Cancel") await h.cancel("lost-message");
    else h.notAdmitted = true;
    assert.equal((await h.send("Next request", "next-message")).delivered, true);
    assert.deepEqual(h.calls.map(call => call.messageId), ["message-1", "lost-message", "next-message"]);
    assert.equal(JSON.parse(await h.store.readMetadataValue("changeover", "assistant_changeover")).engines.codex.pending, undefined);
  });
}

test("Codex models share one native history across providers and restart", async (t) => {
  const h = await harness(t);
  for (const provider of ["openai", "deepseek", "zai-coding-plan", "openai"]) {
    await h.select("codex", provider);
    await h.send(`Request for ${provider}`);
    assert.equal(h.calls.at(-1).message, `Request for ${provider}`);
    assert.equal(h.calls.at(-1).threadId, h.calls[0].threadId);
    await h.restart();
  }
  assert.deepEqual((await h.history()).map((turn) => turn.metadata.assistantSelection.modelProviderId),
    ["openai", "deepseek", "zai-coding-plan", "openai"]);
});

test("an uncertain Codex changeover blocks another model until its receipt is resolved", async (t) => {
  const h = await harness(t);
  await h.select("opencode");
  await h.send("Background");
  await h.select("codex", "deepseek");
  h.failure = "lost-response";
  await assert.rejects(h.send("Continue", "uncertain-deepseek"), /connection lost after native acceptance/u);
  await h.restart();
  h.failure = "";
  h.inspectUnknown = true;
  await h.select("codex", "zai-coding-plan");
  assert.equal((await h.send("Continue", "uncertain-deepseek")).code, "vibe64_changeover_delivery_unconfirmed");
  assert.equal(h.calls.length, 2);
  h.inspectUnknown = false;
  assert.equal((await h.send("Continue", "uncertain-deepseek")).delivered, true);
  assert.equal(h.calls.length, 2, "Native receipt recovery must not duplicate delivery");
});

const replacementRequest = { operationId: "rotation-1", expectedConversationId: "codex-original-thread", handover: "Keep the blue clock and its seconds display." };

test("unfinished historical Undo blocks assistant work while completed markers remain intact", async (t) => {
  const h = await harness(t);
  await h.bindNative();
  const state = { lastEngine: "codex", engines: { codex: { seen: {} } },
    rewind: { turnId: "000001", turnIds: ["000001"], checkpoint: { messageId: "old" }, completed: false } };
  const saved = JSON.stringify(state);
  await h.store.writeMetadataValue("changeover", "assistant_changeover", saved);
  const message = "An unfinished conversation Undo from a previous release blocks assistant work. Complete it using the previous release before upgrading.";
  assert.throws(() => requireCompletedConversationRewind({ metadata: { assistant_changeover: saved } }),
    { code: "vibe64_conversation_rewind_pending", message });
  await assert.rejects(h.send("Blocked"), { code: "vibe64_conversation_rewind_pending", message });
  await assert.rejects(h.replace(replacementRequest), { code: "vibe64_conversation_replacement_unavailable", message });
  assert.equal(await h.store.readMetadataValue("changeover", "assistant_changeover"), saved);
  assert.equal(h.calls.length, 0);
  assert.equal(h.nativeThread, "");
  state.rewind.completed = true;
  await h.store.writeMetadataValue("changeover", "assistant_changeover", JSON.stringify(state));
  await h.send("Continue");
  assert.deepEqual(JSON.parse(await h.store.readMetadataValue("changeover", "assistant_changeover")).rewind, state.rewind);
});

test("native replacement preserves History and delivers the briefing once with the next ordinary Send", async (t) => {
  const h = await harness(t);
  await h.send("Build the clock");
  await h.bindNative();
  const history = await h.history();
  assert.equal((await h.replace(replacementRequest)).replacement.status, "ready");
  assert.deepEqual(await h.history(), history);
  assert.equal(h.calls.length, 1, "replacement performs no inference");
  assert.equal(await h.store.readMetadataValue("changeover", "codex_conversation_id"), "");
  await h.restart();
  assert.equal((await h.replace(replacementRequest)).replacement.status, "ready");
  await h.send("Continue", "successor-first");
  assert.equal(h.calls.at(-1).threadId, "fresh-successor");
  assert.match(h.calls.at(-1).message, /Keep the blue clock/u);
  assert.equal((await h.history()).at(-1).user.text, "Continue");
  const state = JSON.parse(await h.store.readMetadataValue("changeover", "assistant_changeover"));
  assert.equal(state.replacement.status, "accepted");
  assert.equal(state.replacement.handover, undefined);
  assert.equal(state.retiredConversations[0].conversationId, "codex-original-thread");
  assert.equal(state.retiredConversations[0].successorConversationId, "fresh-successor");
  await h.send("Next");
  assert.equal(h.calls.at(-1).message, "Next");
});

test("failed shutdown blocks Send across restart and retries the same replacement", async (t) => {
  const h = await harness(t);
  await h.bindNative();
  h.closeFailure = true;
  await assert.rejects(h.replace(replacementRequest), /stop unconfirmed/u);
  await h.restart();
  assert.doesNotThrow(() => requireCompletedNativeConversationReplacement({}));
  const pending = await h.context();
  assert.throws(() => requireCompletedNativeConversationReplacement(pending.session), { code: "vibe64_conversation_replacement_pending" });
  await assert.rejects(h.send("Do not deliver"), { code: "vibe64_conversation_replacement_pending" });
  assert.equal(await h.store.readMetadataValue("changeover", "codex_conversation_id"), "codex-original-thread");
  h.closeFailure = false;
  assert.equal((await h.replace(replacementRequest)).replacement.status, "ready");
});

test("partial binding writes resume without starting a successor or losing predecessor ownership", async (t) => {
  const h = await harness(t);
  await h.bindNative();
  const remove = h.store.deleteMetadataValue;
  let writes = 0;
  h.storeDoubles = { deleteMetadataValue: async (...args) => {
    if (++writes === 2) throw new Error("simulated process loss");
    return remove(...args);
  } };
  await assert.rejects(h.replace(replacementRequest), /simulated process loss/u);
  await h.restart();
  await assert.rejects(h.send("Blocked"), { code: "vibe64_conversation_replacement_pending" });
  assert.equal((await h.replace(replacementRequest)).replacement.previous.conversationId, "codex-original-thread");
  assert.equal(h.calls.length, 0);
});

test("uncertain successor delivery retains predecessor ownership and recovers its receipt without repeating inference", async (t) => {
  const h = await harness(t);
  await h.bindNative();
  await h.replace(replacementRequest);
  h.failure = "lost-response";
  await assert.rejects(h.send("Continue", "first-new"), /connection lost/u);
  await h.restart();
  let state = JSON.parse(await h.store.readMetadataValue("changeover", "assistant_changeover"));
  assert.equal(state.replacement.status, "ready");
  assert.equal(state.retiredConversations, undefined);
  h.failure = "";
  await h.send("Continue", "first-new");
  state = JSON.parse(await h.store.readMetadataValue("changeover", "assistant_changeover"));
  assert.equal(state.replacement.status, "accepted");
  assert.equal(state.retiredConversations.length, 1);
  assert.equal(h.calls.length, 1);
});

test("replacement rejects changed identity, unbounded briefing and unconfirmed delivery", async (t) => {
  const h = await harness(t);
  await h.bindNative();
  await assert.rejects(h.replace({ ...replacementRequest, expectedConversationId: "other" }), /identity changed/u);
  await assert.rejects(h.replace({ ...replacementRequest, handover: "a".repeat(65537) }), /65536/u);
  await h.select("opencode");
  h.failure = "lost-response";
  await assert.rejects(h.send("Pending", "pending"), /connection lost/u);
  await h.select("codex");
  await assert.rejects(h.replace(replacementRequest), /pending delivery/u);
});

test("replacement refuses to deliver its briefing to the predecessor and blocks native bypass before briefing", async (t) => {
  const h = await harness(t);
  await h.bindNative();
  await h.replace(replacementRequest);
  const { session } = await h.context();
  assert.throws(() => requireCompletedNativeConversationReplacement(session, { requireBriefing: true }),
    { code: "vibe64_conversation_replacement_briefing_pending" });
  h.nativeThread = "codex-original-thread";
  await assert.rejects(h.send("Continue"), /fresh successor before sending/u);
  assert.equal(h.calls.length, 0);
  assert.equal((await h.history()).length, 0);
});

test("an AI without context usage gets a history budget only while a zap awaits its first message", async (t) => {
  const h = await harness(t);
  const runtime = { store: h.store, getSessionWithoutSource: id => h.store.readSession(id) };
  // OpenCode's host shape: no readContextUsage.
  const provider = { id: "opencode", async prepareConversationHost() {
    return { namespace: "opencode", native: {}, state: {}, context: { runtime, session: await h.store.readSession("changeover") } };
  } };
  const open = () => createSessionConversationBinding(provider, "changeover");
  const replaced = handover => h.store.writeMetadataValue("changeover", "assistant_changeover", JSON.stringify({
    lastEngine: "", engines: { opencode: { seen: {} } }, replacement: { engineId: "opencode", status: "ready", handover } }));
  assert.equal((await open()).maximumHistoryBytes, undefined, "JSKIT's 30-message window, untrimmed");
  await replaced("Continue the original work.");
  assert.equal((await open()).maximumHistoryBytes, undefined, "an ordinary replacement brings recent messages as before");
  const handover = zapHandover();
  await replaced(handover);
  const binding = await open();
  assert.equal(typeof binding.maximumHistoryBytes, "function");
  assert.equal(await binding.maximumHistoryBytes({ input: { message: "Hi" }, handover }),
    Buffer.byteLength(JSON.stringify({ messages: [], removedMessageIds: [] })));
  assert.equal(await binding.maximumHistoryBytes({ input: { message: "Hi" }, handover: "" }), Number.MAX_SAFE_INTEGER);
});

test("a summary that fails ends its reason as a sentence before the chat-is-saved sentence", async (t) => {
  const h = await harness(t);
  const runtime = { store: h.store, getSessionWithoutSource: id => h.store.readSession(id) };
  let reason = "";
  // A Claude-shaped host whose context is nearly full and whose summary fails with `reason`.
  const provider = { id: "claude", async prepareConversationHost() {
    return { namespace: "claude", native: {}, state: {}, context: { runtime, session: await h.store.readSession("changeover") },
      readContextUsage: async () => ({ usedTokens: 990_000, windowTokens: 1_000_000 }),
      compactContext: async () => { throw new Error(reason); } };
  } };
  const binding = await createSessionConversationBinding(provider, "changeover");
  const refusal = async () => {
    try {
      await binding.maximumHistoryBytes({ input: { message: "Hi" }, handover: "", setPhase: async () => {} });
    } catch (error) {
      return error;
    }
    throw new Error("a failed summary refuses the message");
  };
  reason = "Claude stopped the summary";
  const error = await refusal();
  assert.equal(error.code, "vibe64_assistant_context_full");
  assert.equal(error.message, "The assistant's memory is full and could not be summarised automatically: " +
    "Claude stopped the summary. Your chat is saved; try again.");
  reason = "Claude stopped the summary!";
  assert.match((await refusal()).message, /: Claude stopped the summary! Your chat is saved; try again\.$/u, "a reason already ended keeps its end");
});
