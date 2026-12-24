import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { copyFile, mkdir, mkdtemp, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { CONVERSATION_LOG_PAGE_ROLES } from "@jskit-ai/assistant-core/shared/conversation";
import { upgradeChatHistorySegments } from "@local/vibe64-runtime/server/chatTranscriptLogUpgrade";
import { checkConversationFiles, conversationFiles } from "@local/vibe64-runtime/server/sessionConversationFiles";
import { createVibe64SessionStore } from "@local/vibe64-runtime/server/sessionStore";
import { MOVED_TRANSCRIPT_NOTE, wholeTranscriptLogContents } from "@local/vibe64-runtime/server/sessionTranscriptLog";

// 20261129-chat-history-segments: every chat's whole-record transcript.jsonl (the previous release's, version 2)
// becomes a current file of its newest turns and the history files of the others.

const exec = promisify(execFile);

/** A turn's page facts as JSKIT reads them from the turn readTurn returns (assistant-core's conversationTurnFacts). */
const pageFacts = (turn) => ({
  turnId: turn.turnId,
  roles: CONVERSATION_LOG_PAGE_ROLES.filter((role) => turn[role]),
  hasMessages: Boolean(turn.system || turn.user || turn.assistant || turn.commentary?.length || turn.thinking?.length),
  completedEnvelope: turn.metadata?.runtime?.origin === "application" && turn.metadata.runtime.completedEnvelope === true
});
const at = (turn, second = 0) => new Date(Date.UTC(2026, 9, 1) + turn * 60_000 + second * 1000).toISOString();

async function fixture(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-history-upgrade-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const systemRoot = path.join(root, "state");
  const createStore = () => createVibe64SessionStore({ projectContextRoot: root, projectRuntimeRoot: path.join(systemRoot, "projects/example") });
  const backupRoot = path.join(systemRoot, "upgrades/backups/20261129-chat-history-segments");
  // The runner names the upgrades still to run in its apply: here only this one, unless a test says otherwise.
  const run = (apply, report = () => {}, pendingUpgrades = ["20261129-chat-history-segments"]) =>
    upgradeChatHistorySegments({ systemRoot, backupRoot, apply, report, pendingUpgrades });
  return { root, systemRoot, store: createStore(), createStore, backupRoot, run };
}

/** A whole chat as the previous release kept it: questions, notes, thinking, answers, attachments, a red entry. */
function wholeChat(count, { summary = false } = {}) {
  const turns = new Map();
  for (let index = 1; index <= count; index += 1) {
    const id = String(index).padStart(6, "0");
    turns.set(id, {
      messages: [
        { role: "user", text: `Question ${index}`, at: at(index), messageId: `user-${index}`,
          ...(index % 5 ? {} : { attachments: [{ id: `upload-${index}`, name: "notes.txt" }] }) },
        { role: "commentary", text: `Note ${index}`, at: at(index, 1), messageId: `note-${index}`, outputId: `out-${index}` },
        { role: "thinking", text: `Thinking ${index}`, at: at(index, 2) },
        { role: "assistant", text: `Answer ${index}`, at: at(index, 3), messageId: `reply-${index}`,
          ...(index % 7 ? {} : { data: { approval: { id: `approval-${index}`, state: "approved" } } }) }
      ],
      metadata: { actorId: "ada", engineId: "codex", runtime: { status: index === count ? "interrupted" : "completed", nativeTurnId: `native-${index}` } }
    });
  }
  const notice = String(count + 1).padStart(6, "0");
  turns.set(notice, { messages: [{ role: "system", text: "The AI was interrupted.", at: at(count + 1), messageId: `notice-${count}` }],
    metadata: { kind: "turn_interruption", cause: "server_restart", at: at(count + 1) } });
  return {
    turns,
    metadata: { runtime: { version: 3, engine: "codex", segmentId: "segment-1", seen: { "reply-1": "b".repeat(64) } } },
    rewound: count > 3 ? ["000002"] : [],
    ...(summary ? { summary: { text: "Earlier work: the plan and its first steps.", throughTurnId: "000003" } } : {})
  };
}

/** Writes a chat as the previous release left it: transcript.jsonl whole, and, for one 20261124 converted, its note. */
async function writePreviousChat(logRoot, record, { note = false } = {}) {
  await mkdir(logRoot, { recursive: true });
  const file = path.join(logRoot, "transcript.jsonl");
  const contents = wholeTranscriptLogContents(record);
  await writeFile(file, contents);
  if (note) await writeFile(path.join(logRoot, "transcript.json"), MOVED_TRANSCRIPT_NOTE);
  return { file, contents };
}

// What the chat shows: its visible turns, each turn's words in order and its metadata.
function expectedLog(record) {
  return [...record.turns].filter(([id]) => !record.rewound.includes(id)).map(([turnId, turn]) => ({
    turnId, texts: turn.messages.map((message) => message.text), metadata: turn.metadata
  }));
}

async function shownLog(store, scope) {
  return (await store.readConversationLog(scope)).map((turn) => ({ turnId: turn.turnId,
    texts: turn.messages.map((message) => message.text), metadata: turn.metadata }));
}

test("the upgrade gives every chat (live, temporary, closing, archived, prepared renewal) its history without losing a message", async (t) => {
  const f = await fixture(t);
  const records = { live: wholeChat(300, { summary: true }), closing: wholeChat(12), archived: wholeChat(130), temporary: wholeChat(90) };
  for (const sessionId of ["live", "closing", "archived"]) {
    await f.store.createSession({ sessionId, runtimeKind: "genesis" });
    await writePreviousChat(f.store.paths(sessionId).conversationLogRoot, records[sessionId], { note: sessionId === "live" });
  }
  await f.store.writeSessionConversation("live", "temporary", { title: "A temporary chat" });
  await writePreviousChat(path.join(f.store.paths("live").conversationsRoot, "temporary/conversation-log"), records.temporary);
  await f.store.createSession({ sessionId: "empty", runtimeKind: "genesis" });
  await f.store.writeStatus("archived", "archived");
  await f.store.publishSessionArchive("archived");
  const archiveRoot = f.store.paths().archivedSessionsRoot;
  const preparedRoot = path.join(archiveRoot, ".renewals/retained-renewal");
  await mkdir(preparedRoot, { recursive: true });
  for (const suffix of [".tar.gz", ".json"]) await copyFile(path.join(archiveRoot, `archived${suffix}`), path.join(preparedRoot, `archived${suffix}`));
  const closingRoot = path.join(f.store.paths().closingSessionsRoot, "closing");
  await mkdir(path.dirname(closingRoot), { recursive: true });
  await rename(f.store.paths("closing").sessionRoot, closingRoot);
  const liveFile = path.join(f.store.paths("live").conversationLogRoot, "transcript.jsonl");
  const liveOriginal = await readFile(liveFile, "utf8");
  const archiveOriginal = await readFile(path.join(archiveRoot, "archived.tar.gz"));

  // This release never reads the previous one's file: the person is told to run the upgrade.
  await assert.rejects(f.store.readConversationLog("live"), { code: "vibe64_conversation_upgrade_required" });

  const reports = [];
  await f.run(false, (_level, message) => reports.push(message));
  assert.equal(await readFile(liveFile, "utf8"), liveOriginal, "A check changes nothing.");
  assert.deepEqual(await readFile(path.join(archiveRoot, "archived.tar.gz")), archiveOriginal);
  await assert.rejects(readFile(path.join(f.backupRoot, "manifest.json")), { code: "ENOENT" });
  assert.ok(reports.some((message) => /5 chat\(s\) to give a history/u.test(message)), JSON.stringify(reports));

  await f.run(true);
  const store = f.createStore();
  assert.deepEqual(await shownLog(store, "live"), expectedLog(records.live));
  // Each turn's facts, a history turn's from the index the upgrade wrote, are JSKIT's for the turn as it reads.
  const facts = await store.conversationStorage.read("live", async (tx) => ({
    listed: await tx.listTurnFacts(),
    read: (await Promise.all((await tx.listTurnIds()).map((id) => tx.readTurn(id)))).map(pageFacts)
  }));
  assert.equal(facts.listed.length, 300);
  assert.deepEqual(facts.listed, facts.read);
  assert.deepEqual(await shownLog(store, { sessionId: "live", conversationId: "temporary" }), expectedLog(records.temporary));
  assert.deepEqual(await shownLog(store, "archived"), expectedLog(records.archived));
  assert.deepEqual(await store.conversationStorage.read("live", (tx) => tx.readSummary()), records.live.summary);
  assert.deepEqual(await store.conversationStorage.read("live", (tx) => tx.readMetadata()), records.live.metadata);
  assert.equal(await store.conversationMessageIdExists("live", "user-2"), true, "A hidden turn's message still counts as sent.");
  assert.equal(await store.conversationMessageIdExists("live", "never-sent"), false);
  const old = await store.conversationStorage.read("live", (tx) => tx.readTurn("000035"));
  assert.deepEqual([old.user.attachments, old.assistant.data], [[{ id: "upload-35", name: "notes.txt" }], { approval: { id: "approval-35", state: "approved" } }]);
  const converted = await readFile(liveFile, "utf8");
  assert.ok(converted.startsWith('{"version":3,'));
  assert.ok((await readdir(path.join(path.dirname(liveFile), "history"))).some((name) => name.startsWith("segment-")));
  assert.equal(await readFile(path.join(f.backupRoot, "before", path.relative(f.systemRoot, liveFile)), "utf8"), liveOriginal);
  for (const archive of [path.join(archiveRoot, "archived.tar.gz"), path.join(preparedRoot, "archived.tar.gz")]) {
    const members = (await exec("tar", ["-tzf", archive])).stdout.split("\n");
    const current = members.find((name) => name.endsWith("/conversation-log/transcript.jsonl"));
    assert.ok((await exec("tar", ["-xOzf", archive, current])).stdout.startsWith('{"version":3,'), archive);
    assert.ok(members.some((name) => /\/conversation-log\/history\/segment-000001-1\.json$/u.test(name)), archive);
  }
  assert.ok((await readFile(path.join(closingRoot, "conversation-log/transcript.jsonl"), "utf8")).startsWith('{"version":3,'));

  // Rerunning the finished upgrade (before the services start again) changes nothing.
  const manifest = await readFile(path.join(f.backupRoot, "manifest.json"), "utf8");
  await f.run(true);
  await f.run(false);
  assert.equal(await readFile(path.join(f.backupRoot, "manifest.json"), "utf8"), manifest);
  assert.equal(await readFile(liveFile, "utf8"), converted);

  // The converted chat (release 12's current file) is saved as this release's, version 4, at its first write
  // (20261130-chat-history-revisions converts it before then on a deployment), and takes later messages by appending.
  await store.writeConversationUserMessage("live", { text: "After the upgrade", messageId: "after" });
  const saved = await readFile(liveFile, "utf8");
  assert.ok(saved.startsWith('{"version":4,'));
  await store.writeConversationUserMessage("live", { text: "And another", messageId: "another" });
  assert.equal((await readFile(liveFile, "utf8")).slice(0, saved.length), saved);
  assert.deepEqual((await f.createStore().readConversationLog("live")).slice(-2).map((turn) => turn.user.text), ["After the upgrade", "And another"]);
});

test("an apply stopped between a chat's history and its current file leaves the chat refused rather than half read, and the next apply finishes it", async (t) => {
  const f = await fixture(t);
  await f.store.createSession({ sessionId: "one", runtimeKind: "genesis" });
  const record = wholeChat(200);
  const { file, contents } = await writePreviousChat(f.store.paths("one").conversationLogRoot, record);
  await assert.rejects(f.run(true, (_level, message) => {
    if (message.startsWith("Published state:")) throw new Error("power cut");
  }), /power cut/);
  assert.equal(await readFile(file, "utf8"), contents, "The whole chat stays until its history is complete.");
  assert.equal((await readdir(path.join(path.dirname(file), "history"))).length, 1);
  await assert.rejects(f.createStore().readConversationLog("one"), { code: "vibe64_conversation_upgrade_required" });
  await f.run(false);
  await f.run(true);
  assert.deepEqual(await shownLog(f.createStore(), "one"), expectedLog(record));
  assert.equal(await readFile(path.join(f.backupRoot, "before", path.relative(f.systemRoot, file)), "utf8"), contents);

  // A history file this upgrade did not publish beside a whole chat is inspected, never replaced.
  await f.store.createSession({ sessionId: "two", runtimeKind: "genesis" });
  const two = await writePreviousChat(f.store.paths("two").conversationLogRoot, wholeChat(100));
  const stray = path.join(path.dirname(two.file), "history/segment-000000-1.json");
  await mkdir(path.dirname(stray));
  await writeFile(stray, "written by someone else\n");
  await assert.rejects(f.run(true), /history files this upgrade did not publish/u);
  assert.equal(await readFile(two.file, "utf8"), two.contents);
  assert.equal(await readFile(stray, "utf8"), "written by someone else\n");
});

test("the upgrade refuses an unreadable chat before changing anything, and a chat the upgrades before it convert first", async (t) => {
  const f = await fixture(t);
  await f.store.createSession({ sessionId: "one", runtimeKind: "genesis" });
  await f.store.createSession({ sessionId: "two", runtimeKind: "genesis" });
  const good = await writePreviousChat(f.store.paths("two").conversationLogRoot, wholeChat(80));
  const logRoot = f.store.paths("one").conversationLogRoot;
  await mkdir(logRoot, { recursive: true });
  const lines = wholeTranscriptLogContents(wholeChat(3)).split("\n");
  for (const contents of ["not json\n", `${lines[0]}\n{"turns":[["000001",{"keep"\n{"turns":[]}\n`]) {
    await writeFile(path.join(logRoot, "transcript.jsonl"), contents);
    await assert.rejects(f.run(true), /cannot be converted/u);
    assert.equal(await readFile(path.join(logRoot, "transcript.jsonl"), "utf8"), contents);
    assert.equal(await readFile(good.file, "utf8"), good.contents);
    await assert.rejects(readFile(path.join(f.backupRoot, "manifest.json")), { code: "ENOENT" });
  }
  // A transcript.json 20261124 has not converted yet: a check counts it while that upgrade is still to run in the
  // same apply, and refuses it, as an apply does, once that upgrade is recorded.
  await rm(path.join(logRoot, "transcript.jsonl"));
  await writeFile(path.join(logRoot, "transcript.json"), `${JSON.stringify({ version: 1, metadata: {}, rewound: [], turns: [] })}\n`);
  const reports = [];
  await f.run(false, (_level, message) => reports.push(message), ["20261124-chat-transcript-log", "20261129-chat-history-segments"]);
  assert.ok(reports.some((message) => /1 more in an earlier layout/u.test(message)), JSON.stringify(reports));
  await assert.rejects(f.run(false), /still in an earlier layout/u);
  await assert.rejects(f.run(true), /still in an earlier layout/u);
  assert.equal(await readFile(good.file, "utf8"), good.contents);
});

// The upgrade's proof that a conversion lost nothing (checkConversationFiles) reads each file as this release does, and
// this release opens a history file only under the generation the chat's current file and index name: one named under
// any other generation is a file the chat could never read, so the proof refuses it.
test("the conversion's proof refuses a history file named under another generation than the chat's", () => {
  const record = wholeChat(200);
  const files = [...conversationFiles(record)];
  const proved = (rename) => {
    const check = checkConversationFiles(record);
    for (const [relative, contents] of files) check.file(rename(relative), contents);
    check.finish();
  };
  proved((relative) => relative);
  assert.ok(files.some(([relative]) => /^history\/segment-000001-1\.json$/u.test(relative)), files.map(([name]) => name).join(", "));
  for (const renamed of [/^(history\/segment-000001-)\d+/u, /^(history\/index-)\d+/u]) {
    assert.throws(() => proved((relative) => relative.replace(renamed, (_name, prefix) => `${prefix}7`)), /another generation/u, String(renamed));
  }
});
