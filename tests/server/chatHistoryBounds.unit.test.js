import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, utimes } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createVibe64SessionStore } from "@local/vibe64-runtime/server/sessionStore";
import { seedConversationRecord } from "./vibe64TestHelpers.js";

// A chat's ordinary reads and writes cost what the turns they handle cost, never what its history costs: each
// operation below, run as the first one after another writer changed the chat (a restart's first read, a helper
// process's message), reads the same bounded amount at 500 turns as at 12,000 (about 22 MB of history, the size of
// a chat used every day for two months). The bytes are what this process read (/proc/self/io), files of every
// kind included.

const SMALL = 500;
const LARGE = 12_000;
// The newest turns, one history segment and one message-id shard, whatever the chat's length.
const BOUND = 512 * 1024;
// What 11,500 more turns of history may add: nothing it holds, only the current turns' share of the cycle.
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

/**
 * A chat of `count` turns at the measured shape of a long-lived one: 3.35 messages and about 1.85 KB per turn.
 * @param {number} count
 */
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

async function bytesRead() {
  return Number(/^rchar: (\d+)$/mu.exec(await readFile("/proc/self/io", "utf8"))[1]);
}

/**
 * Each operation's bytes read, run after another writer changed the chat.
 * @param {ReturnType<typeof createVibe64SessionStore>} store
 * @param {string} sessionId
 * @param {number} count
 */
async function measure(store, sessionId, count) {
  const transcript = path.join(store.paths(sessionId).conversationLogRoot, "transcript.jsonl");
  let touched = Date.UTC(2026, 10, 29) / 1000;
  const last = String(count).padStart(6, "0");
  const middle = String(Math.ceil(count / 2)).padStart(6, "0");
  const operations = {
    "turn count": async () => {
      assert.equal((await store.readConversationLogPage(sessionId, { limit: 1 })).pagination.totalTurnCount, count);
    },
    "newest turns": async () => {
      const turns = await store.conversationStorage.read(sessionId, async (transaction) => {
        const ids = await transaction.listTurnIds();
        return Promise.all(ids.slice(-10).map((id) => transaction.readTurn(id)));
      });
      assert.equal(turns.at(-1).turnId, last);
    },
    "an older turn": async () => {
      const turn = await store.conversationStorage.read(sessionId, (transaction) => transaction.readTurn(middle));
      assert.equal(turn.turnId, middle);
    },
    "a receipt": async () => {
      await store.conversationStorage.write(sessionId, (transaction) => transaction.updateTurnMetadata(last, { runtime: { status: "complete" } }));
    },
    "the chat's status": async () => {
      await store.conversationStorage.write(sessionId, async (transaction) => {
        await transaction.writeMetadata({ ...await transaction.readMetadata(), runtime: { status: "idle" } });
      });
    },
    "a message": async () => {
      const turn = await store.writeConversationUserMessage(sessionId, { messageId: messageId(`new-${count}`), text: "One more question" });
      assert.equal(turn.turnId, String(count + 1).padStart(6, "0"));
    },
    "its answer": async () => {
      const turn = await store.writeConversationAssistantMessage(sessionId, { messageId: messageId(`answer-${count}`), text: "One more answer" });
      assert.equal(turn.assistant.text, "One more answer");
    }
  };
  const bytes = {};
  for (const [name, operation] of Object.entries(operations)) {
    touched += 1;
    await utimes(transcript, touched, touched);
    const before = await bytesRead();
    await operation();
    bytes[name] = await bytesRead() - before;
  }
  return bytes;
}

test("a page, a turn count, a receipt and a message read the same bounded bytes at 500 turns as at 12,000", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-chat-history-bounds-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const results = {};
  for (const count of [20, SMALL, LARGE]) {
    const store = createVibe64SessionStore({ projectContextRoot: root, projectRuntimeRoot: path.join(root, "state", "projects", "example") });
    const sessionId = `chat-${count}`;
    await store.createSession({ sessionId, runtimeKind: "genesis" });
    await seedConversationRecord(store, sessionId, chatRecord(count));
    // The 20-turn chat loads every module the operations use before anything is counted.
    results[count] = await measure(store, sessionId, count);
  }
  for (const name of Object.keys(results[LARGE])) {
    t.diagnostic(`${name}: ${results[SMALL][name]} B at ${SMALL} turns, ${results[LARGE][name]} B at ${LARGE} turns`);
  }
  for (const name of Object.keys(results[LARGE])) {
    const small = results[SMALL][name];
    const large = results[LARGE][name];
    assert.ok(large < BOUND, `${name} read ${large} B at ${LARGE} turns, more than the ${BOUND} B of its newest turns`);
    assert.ok(large - small < GROWTH, `${name} read ${large - small} B more at ${LARGE} turns than at ${SMALL}`);
  }
});
