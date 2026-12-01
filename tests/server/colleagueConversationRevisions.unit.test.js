import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createConversationStorage, storedConversationHistory } from "@jskit-ai/assistant-core/server/conversation";
import { silentLogger } from "@jskit-ai/kernel/server/runtime/logger";
import { createColleagueRecords } from "../../packages/vibe64-colleague/src/server/colleagueRecords.js";
import { prepareCopiedColleagueConversation } from "../../packages/vibe64-colleague/src/server/conversationRecord.js";

// JSKIT's conversation runtime reads a Colleague chat by revision: an engine coming back to it reads only what changed
// since its last delivery (seenThrough), an open only the turns changed since the last open (openedThrough). Those
// revisions are the stamps JSKIT's storage keeps on each saved message and turn, so a Colleague record must keep them.

const OWNER = "owner";
const at = (serial, second = 0) => new Date(Date.UTC(2026, 10, 1) + serial * 60_000 + second * 1000).toISOString();
const turnId = (number) => String(number).padStart(6, "0");

function emptyRecord() {
  return { schemaVersion: 3, scopeId: "colleague_one", runtimeId: OWNER, previousConversations: [], status: "idle",
    conversationLog: [], watches: [], assignments: [], observations: [] };
}

/** Colleague's record storage over one thread's record, saved to `file` as the service saves it. */
function colleagueRecords(file, record = emptyRecord()) {
  const conversationOwners = new Map();
  const records = createColleagueRecords({
    actions: { listDefinitions: () => [], execute: async () => ({}) },
    terminals: {},
    events: null,
    serviceState: { conversationOwners },
    logger: silentLogger
  });
  const state = { file, record, saving: Promise.resolve(), browserObservers: new Set() };
  conversationOwners.set(OWNER, state);
  return { storage: records.storage, persist: records.persist, state };
}

async function exchange(storage, number, question, answer) {
  await storage.write(OWNER, async (transaction) => {
    await transaction.appendMessage(turnId(number), { role: "user", text: question, at: at(number), messageId: `user-${number}` });
    await transaction.appendMessage(turnId(number), { role: "assistant", text: answer, at: at(number, 3), messageId: `reply-${number}` });
  });
}

/** The changeover's reader of the chat, as JSKIT's runtime builds it, counting the turns each of its reads returns. */
function countedHistory(storage, counts) {
  return storedConversationHistory((operation) => storage.read(OWNER, (transaction) => operation({
    ...transaction,
    async readChangesAfter(after) {
      const changes = await transaction.readChangesAfter(after);
      counts.push(changes.turns.length);
      return changes;
    }
  })));
}

test("an engine coming back to a Colleague chat gets what it missed, reading the same turns at 500 and at 12,000", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-colleague-revisions-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const turnsRead = {};
  for (const size of [500, 12_000]) {
    const file = path.join(root, `colleague-${size}.json`);
    const { storage } = colleagueRecords(file);
    await storage.write(OWNER, async (transaction) => {
      for (let number = 1; number <= size; number += 1) {
        await transaction.appendMessage(turnId(number), { role: "user", text: `Question ${number}`, at: at(number), messageId: `user-${number}` });
        await transaction.appendMessage(turnId(number), { role: "assistant", text: `Answer ${number}`, at: at(number, 3), messageId: `reply-${number}` });
      }
    });
    // The engine's last delivery saved the chat's revision then as its cursor.
    const seenThrough = await storage.read(OWNER, (transaction) => transaction.readRevision());
    // Another engine answered meanwhile, in a turn the returning engine has not seen.
    await exchange(storage, size + 1, "Asked while away", "Answered while away");
    const counts = [];
    const missed = await countedHistory(storage, counts).readChangesAfter(seenThrough);
    assert.ok(missed.sequence > seenThrough, `At ${size} turns the chat's revision moved past the cursor.`);
    assert.deepEqual(missed.messages.map((message) => message.text), ["Asked while away", "Answered while away"],
      `At ${size} turns the returning engine is given the exchange it missed.`);
    assert.deepEqual(missed.messages.map((message) => message.addedSequence > seenThrough), [true, true],
      `At ${size} turns the missed messages are new to the engine, not corrections.`);
    // The saved file holds the same revisions: a restarted service reads the same changes.
    const restarted = colleagueRecords(file, JSON.parse(await readFile(file, "utf8")));
    const again = await countedHistory(restarted.storage, counts).readChangesAfter(seenThrough);
    assert.deepEqual(again, missed, `At ${size} turns a restart reads the same changes from the saved record.`);
    turnsRead[size] = counts;
  }
  assert.deepEqual(turnsRead[500], [1, 1], "At 500 turns the returning engine reads only the turn it missed.");
  assert.deepEqual(turnsRead[12_000], turnsRead[500], "At 12,000 turns it reads the same turns as at 500.");
});

test("a development copy of a Colleague chat keeps its revisions, so the cursors copied with it still match it", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-colleague-copy-revisions-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  // A record as a Colleague save keeps it: each turn as JSKIT reads it, with its revision stamps.
  let conversationLog = [];
  const stamped = createConversationStorage({
    async readRecord() { return { turns: new Map(conversationLog.map((turn) => [turn.turnId, turn])), metadata: {} }; },
    async writeRecord(_scope, _record, transaction) { conversationLog = (await transaction.readChangesAfter(-1)).turns; }
  });
  await stamped.write(OWNER, async (transaction) => {
    await transaction.appendMessage("000001", { role: "user", text: "Earlier request", at: at(1), messageId: "user-1" });
    await transaction.appendMessage("000001", { role: "assistant", text: "Earlier answer", at: at(1, 3), messageId: "reply-1" });
  });
  await stamped.write(OWNER, async (transaction) => {
    await transaction.appendMessage("000002", { role: "user", text: "Running request", at: at(2), messageId: "user-2",
      turnMetadata: { runtime: { status: "running", engine: "api", segmentId: "current" } } });
  });
  const revision = await stamped.read(OWNER, (transaction) => transaction.readRevision());
  assert.ok(revision > 0);
  const original = { ...emptyRecord(), status: "working", conversationLog };
  const copy = await prepareCopiedColleagueConversation(original, OWNER, { at: at(3) });
  assert.equal(copy.conversationLog[1].metadata.runtime.status, "interrupted", "The copy stops the running turn.");
  const { storage } = colleagueRecords(path.join(root, "copy.json"), copy);
  assert.ok(await storage.read(OWNER, (transaction) => transaction.readRevision()) > revision,
    "The copy's revision follows the original's, so a cursor saved in the original reads the copy's changes.");
  assert.deepEqual((await storage.read(OWNER, (transaction) => transaction.readChangesAfter(revision))).turns.map((turn) => turn.turnId),
    ["000002"], "Only the turn the copy changed reads as changed after the original's revision.");
});

// Each save rewrites the whole record durably: a new file renamed over the old one, which a busy disk delays. A
// 24-response Colleague turn saves its record about 25 times a response, JSKIT's storage after each of its
// transactions and the service after each of its changes, and about one save in five changes nothing.
test("a Colleague save that changes nothing leaves the saved file as it is, and one that changes something writes it", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-colleague-saves-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const file = path.join(root, "colleague.json");
  const { storage, persist, state } = colleagueRecords(file);
  await exchange(storage, 1, "Question", "Answer");
  const saved = await stat(file, { bigint: true });

  // Checked after each save: a new file never takes the number of the file still in place.
  await persist(state);
  assert.equal((await stat(file, { bigint: true })).ino, saved.ino, "the service's save of the unchanged record wrote no new file");
  await storage.write(OWNER, async () => {});
  assert.equal((await stat(file, { bigint: true })).ino, saved.ino, "a storage transaction that changed nothing wrote no new file");

  state.record.status = "ready";
  await persist(state);
  assert.notEqual((await stat(file, { bigint: true })).ino, saved.ino, "a save of a changed record writes it");
  assert.equal(JSON.parse(await readFile(file, "utf8")).status, "ready");
});
