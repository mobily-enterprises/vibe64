import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readdir, readFile, rm, stat, utimes, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createConversationChangeover } from "@jskit-ai/assistant-core/server/conversation";
import { createVibe64SessionStore } from "@local/vibe64-runtime/server/sessionStore";
import { conversationFiles } from "@local/vibe64-runtime/server/sessionConversationFiles";
import { serializeVibe64AssistantSelection } from "@local/vibe64-runtime/shared";
import { rememberAssistantBeforeChangeover, sendWithAssistantChangeover } from "../../packages/vibe64-terminals/src/server/assistantChangeover.js";
import {
  MAIN_CONVERSATION_PRESENTATION,
  createMainConversationBinding
} from "../../packages/vibe64-terminals/src/server/mainConversationBinding.js";
import { seedConversationRecord } from "./vibe64TestHelpers.js";

// An engine's next send to a chat, and a check of whether a message reached it, read what that engine missed and the
// message checked, never the chat: each reads the same bounded bytes at 500 turns as at 12,000 (about 22 MB of
// history). Main's sends and delivery checks run in JSKIT's runtime, which reads a bound chat through its transcript's
// history reader when it offers one; Vibe64's own changeover (temporary chats, an AI change) reads through the same
// reader. The bytes are what this process read (/proc/self/io), files of every kind included, each operation run as
// the first after another writer changed the chat.

const SMALL = 500;
const LARGE = 12_000;
// The newest turns, the changeover's record, a message-id shard, whatever the chat's length.
const BOUND = 512 * 1024;
// What 11,500 more turns may add: nothing of what they hold.
const GROWTH = 256 * 1024;

const words = "the page shows what the person asked and the assistant answered while it worked on the project files ".split(" ");
function text(seed, length) {
  let value = "";
  for (let index = 0; value.length < length; index += 1) value += `${words[(seed + index) % words.length]} `;
  return value.slice(0, length);
}
function messageId(seed) {
  const hex = createHash("sha256").update(String(seed)).digest("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-a${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

/** A chat of `count` turns Codex answered, at the measured shape of a long-lived one: 3.35 messages and 1.85 KB a turn. */
function chatRecord(count) {
  const turns = new Map();
  let made = 0;
  const start = Date.UTC(2026, 8, 26);
  for (let turn = 1; turn <= count; turn += 1) {
    const roles = ["user", "commentary", ...(turn % 20 < 7 ? ["commentary"] : []), "assistant"];
    const messages = roles.map((role) => {
      made += 1;
      const length = role === "user" ? 260 : role === "assistant" ? 620 : 380;
      return { role, text: text(made, length), at: new Date(start + made * 60_000).toISOString(), messageId: messageId(made) };
    });
    turns.set(String(turn).padStart(6, "0"), { messages, metadata: { actorDisplayName: "Ada", actorId: "ada", engineId: "codex" } });
  }
  return { turns, metadata: {}, rewound: [] };
}

function selection(engineId) {
  return { engineId, agentId: engineId === "codex" ? "codex" : "build",
    modelProviderId: engineId === "codex" ? "openai" : "anthropic",
    modelId: engineId === "codex" ? "gpt-6-astra" : "claude-sonnet",
    variantId: "", catalogRevision: `sha256:${"a".repeat(64)}` };
}

async function bytesRead() {
  return Number(/^rchar: (\d+)$/mu.exec(await readFile("/proc/self/io", "utf8"))[1]);
}

// JSKIT's bound send, delivery check and replacement read through the transcript when it offers these three
// (assistant-core conversationReads.js nativeHistory); otherwise each passes transcript.history(), the whole chat.
const readsChanges = (transcript) => ["readChangesAfter", "readRecentMessages", "readMessage"]
  .every((name) => typeof transcript[name] === "function");

/**
 * A Main chat as its runtime sends to it: the session's store, its binding and a native engine of each kind that
 * answers in the chat.
 */
async function mainChat(root, sessionId) {
  const store = createVibe64SessionStore({ projectContextRoot: root, projectRuntimeRoot: path.join(root, "state", "projects", "example") });
  await store.createSession({ sessionId, runtimeKind: "genesis" });
  const transcriptFile = path.join(store.paths(sessionId).conversationLogRoot, "transcript.jsonl");
  const prompts = [];
  let touched = Date.UTC(2026, 10, 30) / 1000;
  const chat = {
    store,
    transcriptFile,
    prompts,
    selected: "codex",
    async select(engineId) {
      chat.selected = engineId;
      await store.writeMetadataValue(sessionId, "assistant_selection", serializeVibe64AssistantSelection(selection(engineId)));
    },
    /** An AI change, as the session's selection writer makes it: the previous engine's replies are remembered first. */
    async change(engineId) {
      await rememberAssistantBeforeChangeover(await chat.context(), chat.selected);
      await chat.select(engineId);
    },
    async context() {
      return { runtime: { store }, session: await store.readSession(sessionId), readSession: () => store.readSession(sessionId) };
    },
    /**
     * A native engine that answers in the chat, or (`lost`) admits the message and loses its answer, or (`elsewhere`)
     * answers in a chat this test does not read.
     */
    engine(engineId, { lost = false, elsewhere = false } = {}) {
      return {
        async sendMessage(input) {
          await input.onPromptSending?.({ threadId: `${engineId}-thread` });
          prompts.push({ engineId, messageId: input.messageId, message: input.message });
          if (lost) throw new Error("connection lost after native acceptance");
          if (elsewhere) return { ok: true, delivered: true, threadId: `${engineId}-thread` };
          await store.writeConversationUserMessage(sessionId, { messageId: input.messageId, text: input.displayMessage || input.message,
            turnMetadata: { engineId, assistantSelection: selection(engineId) } });
          await store.writeConversationAssistantMessage(sessionId, { messageId: `reply-${input.messageId}`, text: `${engineId} answered ${input.messageId}` });
          return { ok: true, delivered: true, threadId: `${engineId}-thread` };
        },
        async inspectMessageAdmission() {
          return { admission: "accepted" };
        }
      };
    },
    /**
     * JSKIT's changeover over the Main binding, sending as the bound runtime does; `release12` sends as release 12
     * did, the whole chat as a list, leaving what it delivered in the engine's binding (its `seen` versions, no
     * revision) and nothing in the chat.
     */
    async send(engineId, input, { lost = false, inspectOnly = false, release12 = false } = {}) {
      const binding = createMainConversationBinding(store, sessionId, await chat.context());
      const { transcript } = binding;
      const known = readsChanges(transcript) && !release12 ? { history: transcript } : { messages: await transcript.history() };
      return createConversationChangeover({ state: binding.state, transcript, identity: binding.identity,
        agent: chat.engine(engineId, { lost, elsewhere: release12 }), presentation: MAIN_CONVERSATION_PRESENTATION })
        .send({ engineId, ...known, input, turnMetadata: { engineId }, ...(inspectOnly ? { inspectOnly: true } : {}) });
    },
    /** Vibe64's own changeover (temporary chats, an AI change) for the session's selected engine. */
    async sendThroughVibe64(input) {
      const engine = chat.engine(chat.selected);
      return sendWithAssistantChangeover(sessionId, input, await chat.context(), {
        sendMessage: (_id, message) => engine.sendMessage(message),
        inspectMessageAdmission: (_id, request) => engine.inspectMessageAdmission(request),
        closeSession: async () => ({ ok: true })
      });
    },
    /** The bytes an operation read, run as the first after another writer changed the chat. */
    async measure(operation) {
      touched += 1;
      await utimes(transcriptFile, touched, touched);
      const before = await bytesRead();
      const started = performance.now();
      const result = await operation();
      const ms = performance.now() - started;
      const bytes = await bytesRead() - before;
      return { result, bytes, ms };
    }
  };
  await chat.select("codex");
  return chat;
}

test("an engine's send and a delivery check read what that engine missed, the same bounded bytes at 500 turns as at 12,000", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-changeover-bounds-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const results = {};
  for (const count of [20, SMALL, LARGE]) {
    const chat = await mainChat(root, `chat-${count}`);
    await seedConversationRecord(chat.store, `chat-${count}`, chatRecord(count));
    // Codex answered every turn under release 12, which saved what it had delivered and no revision; its first send
    // since reads the chat whole, once, and saves the revision.
    assert.equal((await chat.send("codex", { message: "Under release 12", messageId: "release-12" }, { release12: true })).delivered, true);
    assert.equal((await chat.send("codex", { message: "First", messageId: "first" })).delivered, true);
    // Claude joins with the newest messages; then Codex comes back to what Claude added.
    await chat.change("claude");
    assert.equal((await chat.send("claude", { message: "Claude joins", messageId: "joins" })).delivered, true);
    const bytes = {};
    const times = {};
    const change = await chat.measure(() => chat.change("codex"));
    bytes["an AI change"] = change.bytes;
    times["an AI change"] = change.ms;
    const returning = await chat.measure(() => chat.send("codex", { message: "Codex returns", messageId: "returns" }));
    bytes["an engine's send"] = returning.bytes;
    times["an engine's send"] = returning.ms;
    assert.equal(returning.result.delivered, true);
    const prompt = chat.prompts.at(-1).message;
    assert.match(prompt, /claude answered joins/u, "Codex is given what Claude added while it was away.");
    assert.doesNotMatch(prompt, /codex answered first/u, "and nothing it had.");
    // A message the engine admitted and whose answer was lost: its delivery check finds the engine's receipt.
    await assert.rejects(chat.send("codex", { message: "Lost answer", messageId: "lost" }, { lost: true }), /connection lost/u);
    const check = await chat.measure(() => chat.send("codex", { messageId: "lost" }, { inspectOnly: true }));
    bytes["a delivery check"] = check.bytes;
    times["a delivery check"] = check.ms;
    assert.equal(check.result.delivered, true);
    assert.equal((await chat.store.findSubmittedConversationTurn(`chat-${count}`, "lost")).user.text, "Lost answer");
    // Vibe64's own changeover: Claude comes back to what Codex added.
    await chat.change("claude");
    const own = await chat.measure(() => chat.sendThroughVibe64({ message: "Claude returns", messageId: "claude-returns" }));
    bytes["an engine's send through Vibe64's changeover"] = own.bytes;
    times["an engine's send through Vibe64's changeover"] = own.ms;
    assert.equal(own.result.delivered, true);
    assert.match(chat.prompts.at(-1).message, /codex answered returns/u);
    assert.doesNotMatch(chat.prompts.at(-1).message, /claude answered joins/u);
    // The 20-turn chat loads every module the operations use before anything is counted.
    results[count] = { bytes, times };
  }
  // Times are reported, never asserted: the bytes are what the chat's length could change.
  for (const name of Object.keys(results[LARGE].bytes)) {
    const [small, large] = [results[SMALL], results[LARGE]];
    t.diagnostic(`${name}: ${small.bytes[name]} B in ${small.times[name].toFixed(1)} ms at ${SMALL} turns, ${large.bytes[name]} B in ${large.times[name].toFixed(1)} ms at ${LARGE} turns`);
  }
  for (const name of Object.keys(results[LARGE].bytes)) {
    const small = results[SMALL].bytes[name];
    const large = results[LARGE].bytes[name];
    assert.ok(large < BOUND, `${name} read ${large} B at ${LARGE} turns, more than the ${BOUND} B of its newest turns`);
    assert.ok(large - small < GROWTH, `${name} read ${large - small} B more at ${LARGE} turns than at ${SMALL}`);
  }
});

test("a release 12 chat (no revision yet) is read whole once, saved as version 4 at that send, and read by its revision from then on", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-changeover-release-12-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const chat = await mainChat(root, "release-12");
  // The chat as release 12 left it: its history (version 3) with no revisions anywhere, and no stamps on its turns.
  const logRoot = chat.store.paths("release-12").conversationLogRoot;
  for (const [relative, contents] of conversationFiles(chatRecord(2_000), 3)) {
    await mkdir(path.dirname(path.join(logRoot, relative)), { recursive: true });
    await writeFile(path.join(logRoot, relative), contents);
  }
  const history = path.join(logRoot, "history");
  let historyBytes = 0;
  for (const name of await readdir(history)) if (name.startsWith("segment-")) historyBytes += (await stat(path.join(history, name))).size;
  // Codex answered it under release 12, which saved what it had delivered and no revision.
  assert.equal((await chat.send("codex", { message: "Under release 12", messageId: "release-12" }, { release12: true })).delivered, true);
  assert.ok((await readFile(chat.transcriptFile, "utf8")).startsWith('{"version":3,'), "A read leaves it as it is.");
  // Its first send reads it whole once: its history's revisions, and the engine's first look at the chat.
  const first = await chat.measure(() => chat.send("codex", { message: "First since release 12", messageId: "first" }));
  assert.equal(first.result.delivered, true);
  assert.ok(first.bytes > historyBytes, `The first send read ${first.bytes} B of a chat whose history is ${historyBytes} B.`);
  // That send saved it as version 4: its header and a new index hold the revisions.
  const current = await readFile(chat.transcriptFile, "utf8");
  assert.ok(current.startsWith('{"version":4,'), current.slice(0, 40));
  const header = JSON.parse(current.split("\n")[0]).history;
  const index = JSON.parse(await readFile(path.join(history, `index-${header.generation}.json`), "utf8"));
  assert.equal(index.version, 4);
  assert.equal(index.revisions.length, index.segments.length);
  assert.equal(header.revision, Math.max(...index.revisions));
  // From then on a send reads what changed since the engine's revision.
  await chat.change("claude");
  assert.equal((await chat.send("claude", { message: "Claude joins", messageId: "joins" })).delivered, true);
  await chat.change("codex");
  const returning = await chat.measure(() => chat.send("codex", { message: "Codex returns", messageId: "returns" }));
  assert.equal(returning.result.delivered, true);
  assert.ok(returning.bytes < BOUND, `The next send read ${returning.bytes} B.`);
  assert.match(chat.prompts.at(-1).message, /claude answered joins/u);
  assert.doesNotMatch(chat.prompts.at(-1).message, /codex answered first/u);
  // A restart reads it as it was saved.
  const restarted = createVibe64SessionStore({ projectContextRoot: root, projectRuntimeRoot: path.join(root, "state", "projects", "example") });
  const log = await restarted.readConversationLog("release-12");
  assert.equal(log.length, 2_000 + 3);
  assert.equal(log.at(-1).assistant.text, "codex answered returns");
});
