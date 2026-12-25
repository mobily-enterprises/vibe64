import assert from "node:assert/strict";
import fsPromises, { appendFile, copyFile, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createConversationStorage } from "@jskit-ai/assistant-core/server/conversation";
import {
  parseTranscriptLog,
  readTranscriptLog,
  transcriptChangeLine,
  transcriptLogContents,
  writeTranscriptLog
} from "../../packages/vibe64-runtime/src/server/sessionTranscriptLog.js";

// 25 Dec 2026: the editor kept 8 parsed chats, so 10 busy sessions evicted each other and every read of a chat parsed
// its whole current file again, and so did every read after another writer appended one line. The parsed chats are now
// kept by their bytes, and a chat that grew by appends is read from where the kept one ended.

// What readTranscriptLog reads from the test's chats and what it hands JSON.parse, while `on`.
const counted = { root: null, on: false, readBytes: 0, parses: 0, parsedChars: 0, wholeParses: 0 };
// A JSON.parse of more than this is a whole chat: every append the tests make is far smaller.
const WHOLE_PARSE_CHARS = 64 * 1024;
const { open: realOpen } = fsPromises;
fsPromises.open = async (file, ...rest) => {
  const handle = await realOpen(file, ...rest);
  if (!counted.root || typeof file !== "string" || !file.startsWith(counted.root)) return handle;
  const read = handle.read.bind(handle);
  handle.read = async (...args) => {
    const result = await read(...args);
    if (counted.on) counted.readBytes += result.bytesRead;
    return result;
  };
  return handle;
};
syncBuiltinESMExports();
const realParse = JSON.parse;
JSON.parse = function countedParse(text, reviver) {
  if (counted.on && typeof text === "string") {
    counted.parses += 1;
    counted.parsedChars += text.length;
    if (text.length > WHOLE_PARSE_CHARS) counted.wholeParses += 1;
  }
  return realParse.call(JSON, text, reviver);
};

async function fixture(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-chat-tail-"));
  counted.root = root;
  t.after(async () => {
    counted.root = null;
    await rm(root, { recursive: true, force: true });
  });
  return root;
}

/** Counts what `work` reads and parses. */
async function measure(work) {
  Object.assign(counted, { on: true, readBytes: 0, parses: 0, parsedChars: 0, wholeParses: 0 });
  try {
    const result = await work();
    return { result, readBytes: counted.readBytes, parses: counted.parses, parsedChars: counted.parsedChars, wholeParses: counted.wholeParses };
  } finally {
    counted.on = false;
  }
}

const at = (serial) => new Date(Date.UTC(2026, 11, 25) + serial * 60_000).toISOString();
const turnId = (number) => String(number).padStart(6, "0");

/** A chat of `turns` turns, each a question of `textBytes` characters. */
function chatRecord(turns, textBytes, seed = "q") {
  const record = { metadata: { runtime: { version: 3 } }, rewound: [], turns: new Map() };
  for (let index = 1; index <= turns; index += 1) {
    record.turns.set(turnId(index), { messages: [{ role: "user", text: seed.repeat(textBytes), at: at(index), messageId: `user-${index}` }],
      metadata: { actorId: "ada", runtime: { status: "completed" } } });
  }
  return record;
}

/**
 * Another writer adds one turn to the chat at `file`, as its own writeTranscriptLog does: a change line appended in
 * place. Returns the line's size.
 */
async function appendElsewhere(file, chat, text) {
  const number = chat.record.turns.size + 1;
  const next = { ...chat.record, turns: new Map(chat.record.turns) };
  next.turns.set(turnId(number), { messages: [{ role: "assistant", text, at: at(number), messageId: `reply-${turnId(number)}` }] });
  const line = transcriptChangeLine(chat.record, next);
  assert.ok(!line.startsWith('{"version"'), "the other writer appends a change line");
  await appendFile(file, line);
  chat.record = next;
  return Buffer.byteLength(line);
}

/** What a fresh whole parse of the file says, which every read must equal. */
async function assertReadsAsWhole(file, read) {
  const whole = parseTranscriptLog(await readFile(file));
  assert.deepEqual(read.record, whole.record, `${path.basename(file)}: the record as a whole parse reads it`);
  assert.deepEqual([read.version, read.validBytes, read.snapshotBytes, read.changeBytes],
    [whole.version, whole.validBytes, whole.snapshotBytes, whole.changeBytes]);
}

test("10 chats each appended by another writer in turn are parsed once each, then only their appended lines", async t => {
  const root = await fixture(t);
  const chats = [];
  for (let index = 0; index < 10; index += 1) {
    const file = path.join(root, `chat-${index}.jsonl`);
    const record = chatRecord(30, 10 * 1024, String.fromCharCode(97 + index));
    await writeFile(file, transcriptLogContents(record));
    chats.push({ file, record });
  }
  const first = await measure(async () => {
    for (const chat of chats) await readTranscriptLog(chat.file);
  });
  assert.equal(first.wholeParses, 10, "each chat's first read parses it whole");

  let appended = 0;
  const rounds = await measure(async () => {
    for (let round = 0; round < 5; round += 1) {
      for (const chat of chats) {
        appended += await appendElsewhere(chat.file, chat, `Reply ${round} `.repeat(40));
        await readTranscriptLog(chat.file);
        // An unchanged chat read again is the kept one: 10 chats fit.
        await readTranscriptLog(chat.file);
      }
    }
  });
  assert.equal(rounds.wholeParses, 0, "50 appends across 10 chats parse no chat whole");
  assert.equal(rounds.parses, 50, "one parse for each append");
  assert.ok(rounds.parsedChars <= appended, `parsed ${rounds.parsedChars} characters for ${appended} appended bytes`);
  for (const chat of chats) await assertReadsAsWhole(chat.file, await readTranscriptLog(chat.file));
});

/** What reading one appended line costs on a chat of about `megabytes` MB. */
async function appendCost(root, megabytes) {
  const file = path.join(root, `chat-${megabytes}mb.jsonl`);
  const record = chatRecord(megabytes, 1024 * 1024);
  await writeFile(file, transcriptLogContents(record));
  await readTranscriptLog(file);
  const chat = { record };
  // The same turn id length and text at both sizes, so the line's size is the same.
  const lineBytes = await appendElsewhere(file, chat, "The reply. ".repeat(200));
  const cost = await measure(() => readTranscriptLog(file));
  await assertReadsAsWhole(file, cost.result);
  return { lineBytes, readBytes: cost.readBytes, parsedChars: cost.parsedChars };
}

test("an append by another writer costs its own size, at 1 MB as at 20 MB", async t => {
  const root = await fixture(t);
  const small = await appendCost(root, 1);
  const large = await appendCost(root, 20);
  assert.equal(small.lineBytes, large.lineBytes);
  assert.equal(large.parsedChars, small.parsedChars, "the characters parsed do not grow with the chat");
  assert.ok(large.parsedChars <= large.lineBytes, `parsed ${large.parsedChars} characters for a ${large.lineBytes}-byte line`);
  assert.equal(large.readBytes, small.readBytes, "the bytes read do not grow with the chat");
  assert.ok(large.readBytes < large.lineBytes + 1024, `read ${large.readBytes} bytes for a ${large.lineBytes}-byte line`);
});

test("the kept chats are bounded by their bytes: four 20 MB chats do not all stay", async t => {
  const root = await fixture(t);
  const files = Array.from({ length: 4 }, (_, index) => path.join(root, `big-${index}.jsonl`));
  await writeFile(files[0], transcriptLogContents(chatRecord(20, 1024 * 1024)));
  for (const file of files.slice(1)) await copyFile(files[0], file);
  const loaded = await measure(async () => {
    for (const file of files) await readTranscriptLog(file);
  });
  assert.equal(loaded.wholeParses, 4);
  const newest = await measure(() => readTranscriptLog(files[3]));
  assert.equal(newest.parses, 0, "the chat read last is kept");
  const oldest = await measure(() => readTranscriptLog(files[0]));
  assert.equal(oldest.wholeParses, 1, "the chat read first was let go: 80 MB of chats are more than the cache keeps");
});

test("a chat read from its tail reads as a whole parse would: an unfinished append, a rewrite in place and a damaged last line", async t => {
  const root = await fixture(t);
  const file = path.join(root, "chat.jsonl");
  const record = chatRecord(8, 2048);
  await writeFile(file, transcriptLogContents(record));
  const chat = { record };
  await readTranscriptLog(file);

  // Another writer's append half on disk: its bytes are not read as a line.
  const before = await readTranscriptLog(file);
  const next = { ...chat.record, turns: new Map(chat.record.turns) };
  next.turns.set(turnId(9), { messages: [{ role: "user", text: "Half written", at: at(9), messageId: "user-9" }] });
  const line = transcriptChangeLine(chat.record, next);
  await appendFile(file, line.slice(0, 20));
  const half = await readTranscriptLog(file);
  assert.equal(half.record.turns.size, 8);
  assert.equal(half.validBytes, before.validBytes);
  await assertReadsAsWhole(file, half);
  await appendFile(file, line.slice(20));
  chat.record = next;
  const finished = await readTranscriptLog(file);
  assert.equal(finished.record.turns.size, 9);
  assert.notEqual(finished.record, before.record, "the kept record is copied, never changed in place");
  assert.equal(before.record.turns.size, 8);
  await assertReadsAsWhole(file, finished);

  // This process writes after reading the other writer's append from the tail.
  const ours = { ...finished.record, turns: new Map(finished.record.turns) };
  ours.turns.set(turnId(10), { messages: [{ role: "assistant", text: "Ours", at: at(10), messageId: "reply-10" }] });
  await writeTranscriptLog(file, finished, ours);
  assert.deepEqual(parseTranscriptLog(await readFile(file)).record, ours);

  // A complete last line that is not JSON (blocks that never reached the disk) is left out, as a whole parse leaves it.
  await appendFile(file, "\0\0\0\0\n");
  const damaged = await readTranscriptLog(file);
  assert.equal(damaged.record.turns.size, 10);
  await assertReadsAsWhole(file, damaged);

  // The same file rewritten in place with another, longer chat is read whole, not as an append to the kept one.
  await writeFile(file, transcriptLogContents(chatRecord(12, 4096, "r")));
  const rewritten = await readTranscriptLog(file);
  assert.equal(rewritten.record.turns.size, 12);
  await assertReadsAsWhole(file, rewritten);
});

// 25 Dec 2026: a correction of a steer's reply became a turn of its own, with no question, about once in 30 runs. The
// record this process saved kept JSKIT's message index (JSKIT's storage adds it to the records it writes), and a chat
// read from its appended tail kept that index too, without the messages the appended lines added: JSKIT then found no
// turn for a message that was there. A chat read from its tail carries only what a whole parse gives.
test("a message another writer appended is found by its id after this process saved the chat, as after a whole read", async t => {
  const root = await fixture(t);
  const file = path.join(root, "chat.jsonl");
  await writeFile(file, transcriptLogContents(chatRecord(3, 512)));
  let saved = null;
  // The chat as the session store gives it to JSKIT: the saved record, which JSKIT's transaction writes over.
  const storage = createConversationStorage({
    async readRecord() {
      saved = await readTranscriptLog(file);
      return { ...saved.record };
    },
    async writeRecord(_scope, next) {
      saved = await writeTranscriptLog(file, saved, next);
    }
  });
  await storage.write("chat", (transaction) => transaction.appendMessage(turnId(3), {
    role: "assistant", text: "Answered here.", at: at(3), messageId: "reply-000003"
  }));
  const chat = { record: saved.record };
  await appendElsewhere(file, chat, "Answered by another writer.");
  const found = await storage.read("chat", async (transaction) => [
    await transaction.findMessageTurnId("reply-000003"),
    await transaction.findMessageTurnId(`reply-${turnId(4)}`)
  ]);
  assert.deepEqual(found, [turnId(3), turnId(4)], "each message is found in the turn that holds it");
  await assertReadsAsWhole(file, await readTranscriptLog(file));
});
