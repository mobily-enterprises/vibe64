import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, rm, utimes, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createConversationChangeover } from "@jskit-ai/assistant-core/server/conversation";
import { silentLogger } from "@jskit-ai/kernel/server/runtime/logger";
import { createVibe64SessionStore } from "@local/vibe64-runtime/server/sessionStore";
import { conversationFiles } from "@local/vibe64-runtime/server/sessionConversationFiles";
import { serializeVibe64AssistantSelection } from "@local/vibe64-runtime/shared";
import { sendWithAssistantChangeover } from "../../packages/vibe64-terminals/src/server/assistantChangeover.js";
import { recentChatContext } from "../../packages/vibe64-terminals/src/server/temporaryConversationRules.js";
import { createTemporaryConversationTurns } from "../../packages/vibe64-terminals/src/server/temporaryConversationTurns.js";
import { IO_COUNTED, bytesRead } from "./processIo.js";

// A temporary chat's AI change and the delivery check of a message its changeover attempted read what the engine
// missed, through the chat's history reader after the engine's saved revision, never the chat; and the recent Main
// context a new temporary chat copies reads Main's newest turns, never all of Main. Each reads the same bounded bytes
// at 50 turns as at 5,000 and 12,000, in history format version 4 and in release 12's version 3. The bytes are what
// this process read (/proc/self/io), files of every kind included, each operation run as the first after another
// writer changed the chat. A release 12 chat (version 3) is read whole once per process, to find its segments'
// revisions, until a write saves it as version 4 (chatChangeoverBounds): a temporary chat's first send saves it so,
// and Main's recent context, which writes nothing, is measured at its next read.

const SIZES = [50, 5_000, 12_000];
// The newest turns, the changeover's record, a message-id shard, whatever the chat's length.
const BOUND = 512 * 1024;
// What 11,950 more turns may add: nothing of what they hold.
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

// Each size's record is built once for the file: its four tests only write it (conversationFiles reads it, never changes it).
const recordsBySize = new Map();
function chatRecord(count) {
  if (!recordsBySize.has(count)) recordsBySize.set(count, buildChatRecord(count));
  return recordsBySize.get(count);
}

/** A chat of `count` turns Codex answered, at the measured shape of a long-lived one: 3.35 messages and 1.85 KB a turn. */
function buildChatRecord(count) {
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

/** Writes a chat's files in history format `version` (release 12 wrote 3). */
async function seedChat(logRoot, record, version) {
  for (const [relative, contents] of conversationFiles(record, version)) {
    await mkdir(path.dirname(path.join(logRoot, relative)), { recursive: true });
    await writeFile(path.join(logRoot, relative), contents);
  }
}

let touched = Date.UTC(2026, 10, 30) / 1000;
/**
 * The bytes and time an operation took, run as the first after another writer changed the chat's transcript, or
 * (`changed: false`) as the next read of an unchanged one.
 */
async function measure(transcriptFile, operation, { changed = true } = {}) {
  if (changed) {
    touched += 1;
    await utimes(transcriptFile, touched, touched);
  }
  const before = await bytesRead();
  const started = performance.now();
  const result = await operation();
  const ms = performance.now() - started;
  return { result, bytes: await bytesRead() - before, ms };
}

/**
 * A temporary chat `count` turns long, as its turns run on the shared conversation runtime: its routing context over
 * the session's store, its record (with the two Main messages it started from) and a Codex engine that answers in it,
 * or (`lost`) admits a message and loses its answer.
 */
async function temporaryChat(root, sessionId, count, version) {
  const store = createVibe64SessionStore({ projectContextRoot: root, projectRuntimeRoot: path.join(root, "state", "projects", "example") });
  await store.createSession({ sessionId, runtimeKind: "genesis" });
  await store.writeSessionConversation(sessionId, "chat", { state: "open" });
  const scope = { sessionId, conversationId: "chat" };
  const logRoot = path.join(store.paths(sessionId).conversationsRoot, "chat", "conversation-log");
  await seedChat(logRoot, chatRecord(count), version);
  const record = {
    conversationId: "chat",
    state: "open",
    status: "completed",
    providerConversationId: "",
    routingMetadata: {},
    assistantSelection: selection("codex"),
    recentChatContext: { truncated: false, capturedAt: "2026-11-30T00:00:00.000Z", messages: [
      { id: "main-context/000001/0", role: "user", text: "From Main", at: "2026-09-25T00:00:00.000Z", attachments: [], receipt: false },
      { id: "main-context/000001/1", role: "assistant", text: "Main answered", at: "2026-09-25T00:01:00.000Z", attachments: [], receipt: false }
    ] }
  };
  const chatRecords = {
    recordFor: async () => record,
    selectedContext: () => ({ session: { metadata: { assistant_selection: serializeVibe64AssistantSelection(selection("codex")) } } }),
    bindingKey: () => "codex",
    save: async (_ctx, _current, patch) => Object.assign(record, patch)
  };
  const turns = createTemporaryConversationTurns({
    chatRecords,
    sessionAgent: {},
    conversationRuntime: {},
    attachments: {},
    runAgentWrite: async () => assert.fail("The chat's context is given."),
    routingWaitMs: 0,
    readSessionContext: async () => assert.fail("The chat's context is given."),
    prepareAgentSkills: async () => {},
    systemRoot: path.join(root, "system"),
    prepareSelection: async () => {},
    publishSessionChanged: async () => {},
    temporarySaveDelayMs: 10,
    logger: silentLogger,
    conversationTurns: {}
  });
  const session = await store.readSession(sessionId);
  const context = await turns.routingContext({ session: { ...session, sessionId }, runtime: { store } }, "chat");
  const { prepare } = turns.persistentConversationOptions(context, record);
  const prompts = [];
  const engine = ({ lost = false } = {}) => ({
    async sendMessage(_id, input) {
      await input.onPromptSending?.({ threadId: "codex-thread" });
      prompts.push(input.message);
      if (lost) throw new Error("connection lost after native acceptance");
      await store.writeConversationUserMessage(scope, { messageId: input.messageId, text: input.displayMessage || input.message,
        turnMetadata: { engineId: "codex", assistantSelection: selection("codex") } });
      await store.writeConversationAssistantMessage(scope, { messageId: `reply-${input.messageId}`, text: `codex answered ${input.messageId}` });
      return { ok: true, delivered: true, threadId: "codex-thread" };
    },
    async inspectMessageAdmission() {
      return { admission: "accepted" };
    }
  });
  return {
    store,
    record,
    prompts,
    transcriptFile: path.join(logRoot, "transcript.jsonl"),
    /** A send, as the chat's routing dispatches it: through Vibe64's changeover, with its starting context. */
    send(input, options) {
      return sendWithAssistantChangeover(sessionId, input, context, engine(options), undefined, record.recentChatContext.messages);
    },
    /** An AI change's remembering of the engine's replies, as JSKIT's scoped provider runs it on the chat's continuity. */
    async change() {
      const { engineId, messages, history, ...continuity } = await prepare.continuity(sessionId, context, { remember: true });
      await createConversationChangeover(continuity).remember({ engineId, messages, history });
    },
    /** The delivery check of a message the changeover attempted, as JSKIT's scoped provider runs it on the continuity. */
    async check(messageIdToCheck) {
      const answering = engine();
      const { engineId, messages, history, turnMetadata, ...continuity } = await prepare.continuity(sessionId, context);
      return createConversationChangeover({ ...continuity, agent: {
        inspectMessageAdmission: (request) => answering.inspectMessageAdmission(request),
        sendMessage() { throw new Error("Receipt inspection cannot submit another native prompt."); }
      } }).send({ engineId, messages, history, input: { messageId: messageIdToCheck }, turnMetadata, inspectOnly: true });
    }
  };
}

function assertBounded(results, label, unbounded = []) {
  const [small, ...larger] = SIZES;
  for (const name of Object.keys(results[small]).filter((key) => !unbounded.includes(key))) {
    for (const size of larger) {
      assert.ok(results[size][name].bytes < BOUND, `${label}: ${name} read ${results[size][name].bytes} B at ${size} turns`);
      assert.ok(results[size][name].bytes - results[small][name].bytes < GROWTH,
        `${label}: ${name} read ${results[size][name].bytes - results[small][name].bytes} B more at ${size} turns than at ${small}`);
    }
  }
}
function report(context, results, label) {
  for (const name of Object.keys(results[SIZES[0]])) {
    context.diagnostic(`${label} ${name}: ${SIZES.map((size) =>
      `${results[size][name].bytes} B in ${results[size][name].ms.toFixed(1)} ms at ${size} turns`).join(", ")}`);
  }
}

for (const version of [4, 3]) {
  test(`a temporary chat's AI change and a changeover's delivery check read what the engine missed, the same bounded bytes at 50 turns as at 12,000 (history version ${version})`, IO_COUNTED, async (context) => {
    const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-temporary-bounds-"));
    context.after(() => rm(root, { recursive: true, force: true }));
    const results = {};
    // The 20-turn chat loads every module the operations use before anything is counted.
    for (const count of [20, ...SIZES]) {
      const chat = await temporaryChat(root, `temporary-${count}`, count, version);
      // Codex's first send reads the chat whole, once, and saves the revision it has seen.
      assert.equal((await chat.send({ message: "First", messageId: "first" })).delivered, true);
      const change = await measure(chat.transcriptFile, () => chat.change());
      const saved = JSON.parse(chat.record.routingMetadata.assistant_changeover);
      assert.equal(saved.lastEngine, "codex");
      assert.ok(Number.isSafeInteger(saved.engines.codex.seenThrough), "The AI change keeps the engine's revision.");
      // A message Codex admitted and whose answer was lost: its check finds the engine's receipt.
      await assert.rejects(chat.send({ message: "Lost answer", messageId: "lost" }, { lost: true }), /connection lost/u);
      const check = await measure(chat.transcriptFile, () => chat.check("lost"));
      assert.equal(check.result.delivered, true);
      assert.equal((await chat.store.findSubmittedConversationTurn({ sessionId: `temporary-${count}`, conversationId: "chat" }, "lost")).user.text,
        "Lost answer");
      results[count] = { "an AI change": change, "a changeover's delivery check": check };
    }
    report(context, results, `version ${version}:`);
    assertBounded(results, `version ${version}`);
  });
}

/** The newest forty visible messages of a chat record, as recent chat context keeps them. */
function newestContext(record) {
  return [...record.turns].flatMap(([turnId, turn]) => turn.messages.map((message, index) => ({
    id: `main-context/${turnId}/${index}`,
    text: message.text
  }))).slice(-40);
}

for (const version of [4, 3]) {
  test(`a temporary chat's recent Main context reads Main's newest turns, the same bounded bytes at 50 turns as at 12,000 (history version ${version})`, IO_COUNTED, async (context) => {
    const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-recent-context-bounds-"));
    context.after(() => rm(root, { recursive: true, force: true }));
    const store = createVibe64SessionStore({ projectContextRoot: root, projectRuntimeRoot: path.join(root, "state", "projects", "example") });
    const results = {};
    for (const count of [20, ...SIZES]) {
      const sessionId = `main-${count}`;
      await store.createSession({ sessionId, runtimeKind: "genesis" });
      const record = chatRecord(count);
      const logRoot = store.paths(sessionId).conversationLogRoot;
      await seedChat(logRoot, record, version);
      const transcriptFile = path.join(logRoot, "transcript.jsonl");
      const capture = () => store.mutateSession(sessionId, () => recentChatContext(store, sessionId));
      const first = await measure(transcriptFile, capture, { changed: version === 4 });
      const read = version === 4 ? first : await measure(transcriptFile, capture, { changed: false });
      for (const { result } of [first, read]) {
        assert.deepEqual(result.messages.map(({ id, text: value }) => ({ id, text: value })), newestContext(record));
        assert.equal(result.truncated, false);
      }
      results[count] = { "recent chat context": read, ...(version === 3 ? { "its first read in this process": first } : {}) };
    }
    report(context, results, `version ${version}:`);
    assertBounded(results, `version ${version}`, ["its first read in this process"]);
  });
}
