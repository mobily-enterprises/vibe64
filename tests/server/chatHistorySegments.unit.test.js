import assert from "node:assert/strict";
import { appendFile, mkdir, mkdtemp, readdir, readFile, rename, rm, utimes, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  conversationMessageIdentity,
  conversationMessageVersion,
  createConversationStorage
} from "@jskit-ai/assistant-core/server/conversation";
import { createVibe64SessionStore } from "@local/vibe64-runtime/server/sessionStore";
import { conversationFiles } from "@local/vibe64-runtime/server/sessionTranscriptHistory";
import {
  parsePreviousTranscriptLog,
  previousTranscriptLogContents,
  readTranscriptLog,
  transcriptLogContents
} from "@local/vibe64-runtime/server/sessionTranscriptLog";
import { markHistoricalConversationRewound, seedConversationRecord } from "./vibe64TestHelpers.js";

// A chat keeps its newest turns in transcript.jsonl and the older ones in conversation-log/history/
// (sessionTranscriptHistory.js). These tests hold that a chat with history behaves exactly as one whole record did,
// that what a page and a message need never reads the turns it does not show, and that a stopped write loses nothing.

const at = (serial, second = 0) => new Date(Date.UTC(2026, 9, 1) + serial * 60_000 + second * 1000).toISOString();

async function fixture(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-chat-history-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const createStore = () => createVibe64SessionStore({ projectContextRoot: root, projectRuntimeRoot: path.join(root, "state/projects/example") });
  const store = createStore();
  await store.createSession({ sessionId: "one", runtimeKind: "genesis" });
  const logRoot = store.paths("one").conversationLogRoot;
  return { root, store, createStore, logRoot, history: path.join(logRoot, "history"), transcript: path.join(logRoot, "transcript.jsonl") };
}

// Another writer changed the chat: the next read loads it from its files, not from this process's cache.
let touched = Date.UTC(2026, 10, 29) / 1000;
async function changedElsewhere(file) {
  touched += 1;
  await utimes(file, touched, touched);
}

/** A whole chat record of `count` turns: a question and an answer each, every fifth question with an attachment. */
function chatRecord(count) {
  const turns = new Map();
  for (let index = 1; index <= count; index += 1) {
    turns.set(String(index).padStart(6, "0"), { messages: [
      { role: "user", text: `Question ${index}`, at: at(index), messageId: `user-${index}`,
        ...(index % 5 ? {} : { attachments: [{ id: `upload-${index}`, name: "notes.txt" }] }) },
      { role: "assistant", text: `Answer ${index}`, at: at(index, 3), messageId: `reply-${index}` }
    ], metadata: { actorId: "ada", runtime: { status: "completed" } } });
  }
  return { turns, metadata: { runtime: { version: 3 } }, rewound: [] };
}

/** Adds `count` turns of a question and an answer in one transaction, as a long import or a test's seed does. */
async function addTurns(store, scope, count, prefix = "turn") {
  await store.conversationStorage.write(scope, async (tx) => {
    for (let index = 0; index < count; index += 1) {
      const id = await tx.nextTurnId();
      await tx.appendMessage(id, { role: "user", text: `${prefix} question ${id}`, at: at(Number(id)), messageId: `${prefix}-user-${id}` });
      await tx.appendMessage(id, { role: "assistant", text: `${prefix} answer ${id}`, at: at(Number(id), 3), messageId: `${prefix}-reply-${id}` });
    }
  });
}

test("a chat with history reads and writes as one whole record does: every transaction matches JSKIT's own storage, its revisions and the changes after one included", async (t) => {
  const f = await fixture(t);
  let record = { turns: new Map(), metadata: {} };
  const reference = createConversationStorage({
    async readRecord() { return record; },
    async writeRecord(_scope, next) { record = next; }
  });
  let seed = 20261129;
  const random = (limit) => (seed = (seed * 1103515245 + 12345) % 2147483648) % limit;
  const pick = (values) => values[random(values.length)];
  let serial = 0;
  const message = (role) => ({ role, text: `Message ${++serial}`, at: at(serial), messageId: `m-${serial}` });
  const ids = () => [...record.turns.keys()];
  // One transaction's operations, chosen from the reference's turns, run the same way against both storages.
  function plan() {
    const operations = [];
    for (let count = random(3) + 1; count > 0; count -= 1) {
      const id = ids().length ? pick(ids()) : "next";
      switch (ids().length ? random(10) : 0) {
        case 0: case 1: case 2: case 3: operations.push({ kind: "append", id: "next", message: message(pick(["user", "system"])) }); break;
        case 4: operations.push({ kind: "append", id, message: message(pick(["assistant", "commentary", "thinking"])) }); break;
        case 5: case 6: operations.push({ kind: "metadata", id, patch: { runtime: { status: pick(["running", "completed", "interrupted"]), seen: ++serial } } }); break;
        case 7: operations.push({ kind: "replace", id, message: { role: "assistant", text: `Replaced ${++serial}`, at: at(serial) } }); break;
        case 8: operations.push({ kind: "summary", id, text: `Summary ${++serial}` }); break;
        default: operations.push({ kind: "chat", value: { runtime: { version: 3, step: ++serial } } });
      }
    }
    if (!random(15)) operations.push({ kind: "fail" });
    return operations;
  }
  // The session store also records a replaced answer's native version first, as Vibe64's replaceAssistant does.
  async function run(tx, operations, storeRules) {
    for (const operation of operations) {
      const id = operation.id === "next" ? await tx.nextTurnId() : operation.id;
      if (operation.kind === "append") await tx.appendMessage(id, structuredClone(operation.message));
      else if (operation.kind === "metadata") await tx.updateTurnMetadata(id, structuredClone(operation.patch));
      else if (operation.kind === "replace") {
        const previous = await tx.readTurn(id);
        const key = conversationMessageIdentity(id, { role: "assistant" });
        if (storeRules && previous?.assistant && !previous.metadata?.nativeMessageVersions?.[key]) {
          await tx.updateTurnMetadata(id, { nativeMessageVersions: { ...previous.metadata?.nativeMessageVersions,
            [key]: conversationMessageVersion(previous.assistant) } });
        }
        await tx.replaceAssistant(id, structuredClone(operation.message));
      }
      else if (operation.kind === "summary") await tx.writeSummary({ text: operation.text, throughTurnId: id });
      else if (operation.kind === "chat") await tx.writeMetadata(structuredClone(operation.value));
      else throw new Error("rolled back");
    }
  }
  // `after` is a revision an engine saw earlier: the turns changed since are the same, stamped alike, wherever the chat
  // keeps them, history turns and the turns moved to history since included.
  async function view(storage, touchedIds, probes, whole = false, after = -1) {
    return storage.read("one", async (tx) => {
      const turnIds = await tx.listTurnIds();
      const read = whole ? turnIds : touchedIds.filter((id) => turnIds.includes(id));
      return {
        turnIds,
        revision: await tx.readRevision(),
        changes: await tx.readChangesAfter(after),
        next: await tx.nextTurnId(),
        metadata: await tx.readMetadata(),
        summary: await tx.readSummary(),
        turns: await Promise.all(read.map((id) => tx.readTurn(id))),
        found: await Promise.all(probes.map((id) => tx.findMessageTurnId(id))),
        sent: await Promise.all(probes.map((id) => tx.hasMessage(id))),
        ...(whole ? { after: await tx.readTurnsAfter(turnIds[Math.floor(turnIds.length / 3)] || "") } : {}),
        // JSKIT's own storage lists each turn's page facts too, so its answer is the one the chat must give.
        ...(whole ? { facts: await tx.listTurnFacts() } : {})
      };
    });
  }
  const steps = 300;
  let failures = 0;
  // The revision after each step, as an engine that saw the chat then saved it.
  const revisions = [];
  for (let step = 0; step < steps; step += 1) {
    const operations = plan();
    const outcomes = [];
    for (const storage of [reference, f.store.conversationStorage]) {
      outcomes.push(await storage.write("one", (tx) => run(tx, operations, storage === reference))
        .then(() => "committed", (error) => error.message));
    }
    assert.equal(outcomes[1], outcomes[0], `Step ${step}: ${JSON.stringify(operations)}`);
    if (outcomes[0] !== "committed") failures += 1;
    const probes = [`m-${random(serial + 1)}`, `m-${random(serial + 1)}`, "never-sent"];
    const touchedIds = operations.map((operation) => operation.id).filter((id) => id && id !== "next");
    const whole = step % 60 === 59;
    // A cursor from 1 to 37 steps back (-1, every turn, at each whole read): what changed in between, as JSKIT has it.
    const after = whole ? -1 : revisions.at(-1 - (step % 37)) ?? -1;
    const expected = await view(reference, touchedIds, probes, whole, after);
    assert.deepEqual(await view(f.store.conversationStorage, touchedIds, probes, whole, after), expected, `Step ${step} reads as the whole record.`);
    revisions.push(expected.revision);
  }
  assert.ok(revisions.at(-1) > steps / 3, `The committed writes took revisions (${revisions.at(-1)} after ${steps} steps).`);
  assert.ok(failures > 0, "Some transactions rolled back.");
  const { record: current } = await readTranscriptLog(f.transcript);
  assert.ok(current.history.turns >= 2 * 48, `The chat moved turns to history (${current.history.turns} of ${record.turns.size}).`);
  assert.ok(current.turns.size <= 64);
  // A restarted process reads the same chat from its files.
  await changedElsewhere(f.transcript);
  const restarted = f.createStore();
  const expected = await view(reference, [], [`m-1`, `m-${serial}`, "never-sent"], true);
  assert.deepEqual(await view(restarted.conversationStorage, [], [`m-1`, `m-${serial}`, "never-sent"], true), expected);
  // And the changes after an older revision, from history's files.
  const older = revisions[Math.floor(steps / 3)];
  assert.deepEqual(await view(restarted.conversationStorage, [], [], false, older), await view(reference, [], [], false, older));
  // Only the files the newest state and the one before it name are kept.
  const names = await readdir(f.history);
  assert.ok(names.filter((name) => name.startsWith("index-")).length <= 2, names.join(", "));
  assert.ok(names.filter((name) => name.startsWith("segment-")).length <= 2 * current.history.turns / 48, names.join(", "));
});

test("a page's turn facts and turn count read no history turn, an old turn reads only its own segment, and the process keeps only current files", async (t) => {
  const f = await fixture(t);
  await seedConversationRecord(f.store, "one", chatRecord(500));
  const aside = path.join(f.root, "aside");
  await mkdir(aside);
  const segments = (await readdir(f.history)).filter((name) => name.startsWith("segment-")).sort();
  assert.equal(segments.length, 10, segments.join(", "));
  for (const name of segments) await rename(path.join(f.history, name), path.join(aside, name));
  // Without a single history turn on disk: a page of the newest turns, the turn count and every turn's facts.
  await changedElsewhere(f.transcript);
  const page = await f.store.readConversationLogPage("one", { limit: 10 });
  assert.equal(page.pagination.totalTurnCount, 500);
  assert.deepEqual(page.conversationLog.map((turn) => turn.user.text), Array.from({ length: 10 }, (_, index) => `Question ${491 + index}`));
  const facts = await f.store.conversationStorage.read("one", (tx) => tx.listTurnFacts());
  assert.equal(facts.length, 500);
  assert.deepEqual(facts[0], { turnId: "000001", roles: ["user", "assistant"], hasMessages: true, completedEnvelope: false });
  assert.equal(await f.store.conversationMessageIdExists("one", "reply-499"), true);
  // An old turn needs its own segment, and no other.
  await assert.rejects(f.store.conversationStorage.read("one", (tx) => tx.readTurn("000150")), { code: "vibe64_invalid_conversation_storage_format" });
  await rename(path.join(aside, segments[3]), path.join(f.history, segments[3]));
  const old = await f.store.conversationStorage.read("one", (tx) => tx.readTurn("000150"));
  assert.deepEqual([old.user.text, old.user.attachments, old.assistant.text], ["Question 150", [{ id: "upload-150", name: "notes.txt" }], "Answer 150"]);
  await assert.rejects(f.store.conversationStorage.read("one", (tx) => tx.readTurn("000010")), { code: "vibe64_invalid_conversation_storage_format" });
  for (const name of segments) await rename(path.join(aside, name), path.join(f.history, name)).catch(() => {});
  // The process's cache holds the current file's record: its newest turns and history's fixed-size header.
  const { record } = await readTranscriptLog(f.transcript);
  assert.equal(record.turns.size, 20);
  assert.deepEqual(record.history, { turns: 480, runs: [[1, 480]], ids: 960, bits: 0, generation: 1, revision: 0 });
  // A late receipt for an old turn saves its segment again, under the next generation, and no other.
  await f.store.conversationStorage.write("one", (tx) => tx.updateTurnMetadata("000150", { runtime: { status: "interrupted" } }));
  const after = (await readdir(f.history)).filter((name) => name.startsWith("segment-")).sort();
  // The one it replaced stays while the state before this one may still be read.
  assert.deepEqual(after, [...segments, "segment-000003-2.json"].sort());
  await changedElsewhere(f.transcript);
  const reread = await f.createStore().conversationStorage.read("one", (tx) => tx.readTurn("000150"));
  assert.equal(reread.metadata.runtime.status, "interrupted");
});

test("a message id is found at any distance: a notice shown once stays once, and the id shards double without losing one", async (t) => {
  const f = await fixture(t);
  const notice = "application-notice:missing-env:DATABASE_URL";
  await f.store.writeConversationSystemMessage("one", { text: "Set DATABASE_URL first.", messageId: notice });
  await addTurns(f.store, "one", 300);
  assert.equal(await f.store.writeConversationSystemMessage("one", { text: "Set DATABASE_URL first.", messageId: notice }), null,
    "The notice from the first turn, in history now, is not shown again.");
  assert.equal(await f.store.conversationMessageIdExists("one", notice), true);
  assert.equal(await f.store.conversationMessageIdExists("one", "never-sent"), false);
  assert.equal((await f.store.findSubmittedConversationTurn("one", "turn-user-000005")).user.text, "turn question 000005");
  assert.equal((await f.store.readFirstUserMessage("one")).text, "turn question 000002");
  let { record } = await readTranscriptLog(f.transcript);
  assert.equal(record.history.bits, 0);
  // Past 1,024 ids the shards double, rebuilt from the old ones: every id is still found.
  await addTurns(f.store, "one", 400, "more");
  ({ record } = await readTranscriptLog(f.transcript));
  assert.equal(record.history.bits, 1);
  const names = await readdir(f.history);
  assert.ok(names.includes("ids-1-0.jsonl") && names.includes("ids-1-1.jsonl"), names.join(", "));
  const expected = [notice, ...Array.from({ length: 700 }, (_, index) => {
    const id = String(index + 2).padStart(6, "0");
    return index < 300 ? [`turn-user-${id}`, `turn-reply-${id}`] : [`more-user-${id}`, `more-reply-${id}`];
  }).flat()];
  await changedElsewhere(f.transcript);
  const found = await f.createStore().conversationStorage.read("one", (tx) => Promise.all(expected.map((id) => tx.hasMessage(id))));
  assert.deepEqual(expected.filter((_, index) => !found[index]), []);
  // The shards before the doubling go with the next change to history.
  await addTurns(f.store, "one", 48, "later");
  assert.equal((await readdir(f.history)).includes("ids-0-0.jsonl"), false);
});

test("a rollover stopped before its current file is published leaves the chat as it was, and the next message completes it", async (t) => {
  const f = await fixture(t);
  await addTurns(f.store, "one", 64);
  const before = await readFile(f.transcript);
  const fsp = process.getBuiltinModule("node:fs/promises");
  const realRename = fsp.rename;
  fsp.rename = async (from, to) => {
    if (path.basename(to) === "transcript.jsonl") throw Object.assign(new Error("power cut"), { code: "EIO" });
    return realRename(from, to);
  };
  try {
    await assert.rejects(f.store.writeConversationUserMessage("one", { text: "Lost question", messageId: "lost" }), /power cut/);
  } finally {
    fsp.rename = realRename;
  }
  assert.deepEqual(await readFile(f.transcript), before, "The chat's record is the one before.");
  assert.ok((await readdir(f.history)).some((name) => name.startsWith("segment-")), "History's files were written first.");
  // And a shard append the stop left unfinished.
  for (const name of (await readdir(f.history)).filter((entry) => entry.startsWith("ids-"))) await appendFile(path.join(f.history, name), '["torn');
  await changedElsewhere(f.transcript);
  const restarted = f.createStore();
  assert.equal((await restarted.readConversationLog("one")).length, 64);
  assert.equal(await restarted.conversationMessageIdExists("one", "lost"), false);
  assert.equal(await restarted.conversationMessageIdExists("one", "turn-user-000001"), true);
  await restarted.writeConversationUserMessage("one", { text: "Next question", messageId: "next" });
  await changedElsewhere(f.transcript);
  const reread = f.createStore();
  const log = await reread.readConversationLog("one");
  assert.deepEqual(log.map((turn) => turn.user.text), [...Array.from({ length: 64 }, (_, index) => `turn question ${String(index + 1).padStart(6, "0")}`), "Next question"]);
  assert.equal((await readTranscriptLog(f.transcript)).record.history.turns, 48);
  for (const id of ["turn-user-000001", "turn-reply-000048", "turn-user-000049", "next"]) assert.equal(await reread.conversationMessageIdExists("one", id), true, id);
  for (const name of (await readdir(f.history)).filter((entry) => entry.startsWith("ids-"))) {
    const text = await readFile(path.join(f.history, name), "utf8");
    assert.ok(text.endsWith("\n"), name);
    for (const line of text.split("\n").filter(Boolean)) JSON.parse(line);
  }
});

// A writer removes the history files that neither its new state nor the one before name, so a reader that started
// before two history changes finds a file its current file names gone. It reads the chat as it is after them.
test("a reader paused before history while two history changes commit reads the chat as it is after them, and one that keeps losing its files is refused", async (t) => {
  const f = await fixture(t);
  await seedConversationRecord(f.store, "one", chatRecord(500));
  /**
   * Starts a read whose callback gets `pause`, which holds it (in its first `pauses` runs) until the writes given to
   * whileWriting have committed.
   */
  function pausedRead(callback, pauses = 1) {
    let runs = 0;
    const held = [];
    let waiter = null;
    const reading = f.store.conversationStorage.read("one", (tx) => {
      runs += 1;
      const run = runs;
      return callback(tx, async () => {
        if (run > pauses) return;
        const gate = Promise.withResolvers();
        if (waiter) waiter(gate);
        else held.push(gate);
        waiter = null;
        await gate.promise;
      });
    });
    reading.catch(() => {});
    return {
      async whileWriting(writes) {
        const gate = held.shift() || await new Promise((resolve) => { waiter = resolve; });
        await writes();
        gate.resolve();
      },
      reading,
      runs: () => runs
    };
  }
  const receipt = (status) => f.store.conversationStorage.write("one", (tx) => tx.updateTurnMetadata("000150", { runtime: { status } }));
  // Paused after its current file, before any history file: two rollovers remove the history index it names.
  const page = async (tx, pause) => {
    await tx.listTurnIds();
    await pause();
    return { facts: (await tx.listTurnFacts()).length, old: (await tx.readTurn("000150")).metadata.runtime.status };
  };
  const first = pausedRead(page);
  await first.whileWriting(async () => {
    await addTurns(f.store, "one", 48, "later");
    await addTurns(f.store, "one", 48, "later");
  });
  assert.deepEqual(await first.reading, { facts: 596, old: "completed" });
  assert.equal(first.runs(), 2, "It started once more from the newest current file.");
  assert.equal((await readTranscriptLog(f.transcript)).record.history.turns, 576);
  // Paused after the history index, before the old turn's segment: two late receipts for that turn remove the segment.
  const second = pausedRead(async (tx, pause) => {
    const facts = (await tx.listTurnFacts()).length;
    await pause();
    return { facts, old: (await tx.readTurn("000150")).metadata.runtime.status };
  });
  await second.whileWriting(async () => {
    await receipt("running");
    await receipt("interrupted");
  });
  assert.deepEqual(await second.reading, { facts: 596, old: "interrupted" });
  assert.equal(second.runs(), 2);
  // Once more and no further: a reader whose files go again is refused as before.
  const third = pausedRead(page, 2);
  for (const status of ["running", "completed"]) {
    await third.whileWriting(async () => {
      await receipt(status);
      await receipt("interrupted");
    });
  }
  await assert.rejects(third.reading, { code: "vibe64_conversation_storage_changed" });
  assert.equal(third.runs(), 2);
});

test("a temporary chat keeps its history the same way", async (t) => {
  const f = await fixture(t);
  await f.store.writeSessionConversation("one", "temporary", { title: "A temporary chat" });
  const scope = { sessionId: "one", conversationId: "temporary" };
  await addTurns(f.store, scope, 130, "temp");
  const logRoot = path.join(f.store.paths("one").conversationsRoot, "temporary/conversation-log");
  assert.ok((await readdir(path.join(logRoot, "history"))).some((name) => name.startsWith("segment-")));
  await changedElsewhere(path.join(logRoot, "transcript.jsonl"));
  const log = await f.createStore().readConversationLog(scope);
  assert.equal(log.length, 130);
  assert.equal(log[0].user.text, "temp question 000001");
  assert.equal(await f.store.writeConversationUserMessage(scope, { text: "Again", messageId: "temp-user-000001" }), null);
  assert.deepEqual(await f.store.readConversationLog("one"), [], "The main chat is apart.");
});

test("a hidden turn in history stays hidden from lists, pages and lookups, and its messages still count as sent", async (t) => {
  const f = await fixture(t);
  await seedConversationRecord(f.store, "one", chatRecord(150));
  await markHistoricalConversationRewound(f.store, "one", ["000002"]);
  const storage = f.createStore();
  const ids = await storage.conversationStorage.read("one", (tx) => tx.listTurnIds());
  assert.equal(ids.length, 149);
  assert.equal(ids.includes("000002"), false);
  assert.equal((await storage.readConversationLog("one")).some((turn) => turn.turnId === "000002"), false);
  assert.equal(await storage.readConversationLogTurn("one", "000002"), null);
  assert.equal(await storage.findSubmittedConversationTurn("one", "user-2"), null);
  assert.equal(await storage.conversationMessageIdExists("one", "user-2"), true);
  assert.equal(await storage.writeConversationUserMessage("one", { text: "Retry", messageId: "user-2" }), null);
  const facts = await storage.conversationStorage.read("one", (tx) => tx.listTurnFacts());
  assert.equal(facts.some((fact) => fact.turnId === "000002"), false);
  assert.equal(facts.length, 149);
});

// A transcript transaction raises the session's revision only when it saved something (sessionUnchangedWrites); a
// change only to history's turns or to the summary commits after JSKIT's own write (recordTransaction), and counts too.
test("a change only to an older turn in history, or to a summary through one, raises the session's revision once", async (t) => {
  const f = await fixture(t);
  await seedConversationRecord(f.store, "one", chatRecord(150));
  const revision = async () => (await f.store.readManifest("one")).revision;
  const start = await revision();
  await f.store.conversationStorage.write("one", (tx) => tx.updateTurnMetadata("000020", { runtime: { status: "interrupted" } }));
  const afterTurn = await revision();
  await f.store.conversationStorage.write("one", (tx) => tx.writeSummary({ text: "The plan so far.", throughTurnId: "000020" }));
  const afterSummary = await revision();
  const turn = await f.store.conversationStorage.read("one", (tx) => tx.readTurn("000020"));
  assert.deepEqual([afterTurn - start, afterSummary - afterTurn, await revision() - afterSummary], [1, 1, 0]);
  assert.equal(turn.metadata.runtime.status, "interrupted");
});

test("a compaction summary through a turn in history is kept and read back", async (t) => {
  const f = await fixture(t);
  await seedConversationRecord(f.store, "one", chatRecord(150));
  await f.store.conversationStorage.write("one", (tx) => tx.writeSummary({ text: "The plan so far.", throughTurnId: "000020" }));
  await changedElsewhere(f.transcript);
  const storage = f.createStore().conversationStorage;
  assert.deepEqual(await storage.read("one", (tx) => tx.readSummary()), { text: "The plan so far.", throughTurnId: "000020" });
  const after = await storage.read("one", (tx) => tx.readTurnsAfter("000020"));
  assert.deepEqual([after.length, after[0].turnId, after.at(-1).turnId], [130, "000021", "000150"]);
  await assert.rejects(storage.write("one", (tx) => tx.writeSummary({ text: "Nowhere", throughTurnId: "000999" })), /does not exist/u);
});

test("a previous release's whole-chat file is refused until the offline upgrade, and the previous release refuses this one's", async (t) => {
  const f = await fixture(t);
  await mkdir(f.logRoot, { recursive: true });
  const previous = previousTranscriptLogContents(chatRecord(80));
  await writeFile(f.transcript, previous);
  await assert.rejects(f.store.readConversationLog("one"), { code: "vibe64_conversation_upgrade_required" });
  await assert.rejects(f.store.writeConversationUserMessage("one", { text: "Not yet" }), { code: "vibe64_conversation_upgrade_required" });
  assert.equal(await readFile(f.transcript, "utf8"), previous);
  // The previous release's reader is parsePreviousTranscriptLog's version check.
  assert.throws(() => parsePreviousTranscriptLog(Buffer.from(transcriptLogContents(chatRecord(3)))), { code: "vibe64_invalid_conversation_storage_format" });
  // History without the current file that names it is damage, never an empty chat.
  await rm(f.transcript);
  await mkdir(f.history);
  await assert.rejects(f.store.readConversationLog("one"), { code: "vibe64_invalid_conversation_storage_format" });
});

/** Writes a chat's files as conversationFiles makes them: this release's (version 4) or release 12's (version 3). */
async function writeChat(logRoot, record, version) {
  for (const [relative, contents] of conversationFiles(record, version)) {
    await mkdir(path.dirname(path.join(logRoot, relative)), { recursive: true });
    await writeFile(path.join(logRoot, relative), contents);
  }
}

/** Every file under a chat's conversation-log/, by its path there. */
async function chatFiles(logRoot) {
  const files = new Map();
  for (const entry of await readdir(logRoot, { recursive: true, withFileTypes: true })) {
    if (entry.isFile()) files.set(path.relative(logRoot, path.join(entry.parentPath, entry.name)), await readFile(path.join(entry.parentPath, entry.name), "utf8"));
  }
  return files;
}

// A workspace this release receives holds this release's chats beside release 12's until its upgrade converts them,
// and one restored from a backup later: each reads and takes writes the same way.
test("release 12's chats (version 3) and this release's (version 4) in one workspace read and take writes alike: a read changes neither, and a release 12 chat's first write saves it as version 4", async (t) => {
  const f = await fixture(t);
  await f.store.createSession({ sessionId: "two", runtimeKind: "genesis" });
  await f.store.writeSessionConversation("one", "short", { title: "A temporary chat" });
  const short = { sessionId: "one", conversationId: "short" };
  const shortRoot = path.join(f.store.paths("one").conversationsRoot, "short/conversation-log");
  const twoRoot = f.store.paths("two").conversationLogRoot;
  // "one", with history, and its temporary chat as release 12 left them; "two" as this release keeps it.
  await writeChat(f.logRoot, chatRecord(500), 3);
  await writeChat(shortRoot, chatRecord(10), 3);
  await writeChat(twoRoot, chatRecord(500), 4);
  const chats = [["one", f.logRoot, 500], [short, shortRoot, 10], ["two", twoRoot, 500]];
  const before = await Promise.all(chats.map(([, root]) => chatFiles(root)));
  assert.ok(before[0].get("transcript.jsonl").startsWith('{"version":3,') && before[1].get("transcript.jsonl").startsWith('{"version":3,'));
  assert.ok(before[2].get("transcript.jsonl").startsWith('{"version":4,'));
  const look = (store, scope, after = 0) => store.conversationStorage.read(scope, async (tx) => ({
    revision: await tx.readRevision(),
    changed: (await tx.readChangesAfter(after)).turns.map((turn) => turn.turnId),
    every: (await tx.readChangesAfter(-1)).turns.length
  }));
  for (const [scope, , count] of chats) {
    const log = await f.store.readConversationLog(scope);
    assert.deepEqual([log.length, log[0].user.text, log.at(-1).assistant.text], [count, "Question 1", `Answer ${count}`]);
    // No turn has a revision yet: each is revision 0, and an engine that saw none is given them all.
    assert.deepEqual(await look(f.store, scope), { revision: 0, changed: [], every: count });
    assert.equal((await f.store.conversationStorage.read(scope, (tx) => tx.readTurn("000003"))).assistant.text, "Answer 3");
  }
  const reads = await Promise.all(chats.map(([, root]) => chatFiles(root)));
  for (const [position, files] of reads.entries()) assert.deepEqual(files, before[position], "A read changes no file.");

  // One write each: a late receipt for one of "one"'s history turns, a message to the temporary chat and to "two".
  await f.store.conversationStorage.write("one", (tx) => tx.updateTurnMetadata("000150", { runtime: { status: "interrupted" } }));
  await f.store.writeConversationUserMessage(short, { text: "After release 12", messageId: "short-after" });
  await f.store.writeConversationUserMessage("two", { text: "After release 12", messageId: "two-after" });
  const after = await Promise.all(chats.map(([, root]) => chatFiles(root)));
  for (const files of after) assert.ok(files.get("transcript.jsonl").startsWith('{"version":4,'), "Every chat written is version 4.");
  // "two" took its message as an append; "one" has a version 4 index holding each segment's revision.
  assert.equal(after[2].get("transcript.jsonl").slice(0, before[2].get("transcript.jsonl").length), before[2].get("transcript.jsonl"));
  const header = JSON.parse(after[0].get("transcript.jsonl").split("\n")[0]).history;
  const index = JSON.parse(after[0].get(`history/index-${header.generation}.json`));
  assert.equal(index.version, 4);
  assert.deepEqual([header.revision, index.revisions.length, index.revisions[3], Math.max(...index.revisions.toSpliced(3, 1))], [1, 10, 1, 0]);
  const expected = [{ revision: 1, changed: ["000150"], every: 500 }, { revision: 1, changed: ["000011"], every: 11 }, { revision: 1, changed: ["000501"], every: 501 }];
  for (const [position, [scope]] of chats.entries()) assert.deepEqual(await look(f.store, scope), expected[position]);
  // A restarted process reads each from its files as this one does.
  await changedElsewhere(path.join(f.logRoot, "transcript.jsonl"));
  const restarted = f.createStore();
  for (const [position, [scope]] of chats.entries()) assert.deepEqual(await look(restarted, scope), expected[position]);
  assert.equal((await restarted.conversationStorage.read("one", (tx) => tx.readTurn("000150"))).metadata.runtime.status, "interrupted");
});
