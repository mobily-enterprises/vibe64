import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { copyFile, mkdir, mkdtemp, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { upgradeChatHistoryRevisions } from "@local/vibe64-runtime/server/chatTranscriptLogUpgrade";
import { createVibe64SessionStore } from "@local/vibe64-runtime/server/sessionStore";
import { conversationFiles } from "@local/vibe64-runtime/server/sessionConversationFiles";
import { legacyTranscriptJson, wholeTranscriptLogContents } from "@local/vibe64-runtime/server/sessionTranscriptLog";

// 20261130-chat-history-revisions: every chat's release 12 current file (version 3) becomes version 4, whose history
// header and index hold its history's revisions, so a chat's changes since a revision are found without reading its
// history.

const exec = promisify(execFile);
const at = (turn, second = 0) => new Date(Date.UTC(2026, 9, 1) + turn * 60_000 + second * 1000).toISOString();

async function fixture(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-revisions-upgrade-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const systemRoot = path.join(root, "state");
  const createStore = () => createVibe64SessionStore({ projectContextRoot: root, projectRuntimeRoot: path.join(systemRoot, "projects/example") });
  const backupRoot = path.join(systemRoot, "upgrades/backups/20261130-chat-history-revisions");
  // The runner names the upgrades still to run in its apply: here only this one, unless a test says otherwise.
  const run = (apply, report = () => {}, pendingUpgrades = ["20261130-chat-history-revisions"]) =>
    upgradeChatHistoryRevisions({ systemRoot, backupRoot, apply, report, pendingUpgrades });
  return { root, systemRoot, store: createStore(), createStore, backupRoot, run };
}

/**
 * A chat of `count` turns whose messages carry revision stamps, as a chat whose turns changed after JSKIT stamped
 * them holds them: turn n was written at revision n, and every seventh answer changed again later, at 10,000 + n.
 */
function stampedChat(count) {
  const turns = new Map();
  for (let index = 1; index <= count; index += 1) {
    turns.set(String(index).padStart(6, "0"), {
      messages: [
        { role: "user", text: `Question ${index}`, at: at(index), messageId: `user-${index}`, transcriptRevision: { added: index, changed: index },
          ...(index % 5 ? {} : { attachments: [{ id: `upload-${index}`, name: "notes.txt" }] }) },
        { role: "assistant", text: `Answer ${index}`, at: at(index, 3), messageId: `reply-${index}`,
          transcriptRevision: { added: index, changed: index % 7 ? index : 10_000 + index } }
      ],
      metadata: { actorId: "ada", engineId: "codex", runtime: { status: "completed" } }
    });
  }
  return { turns, metadata: { runtime: { version: 3 } }, rewound: count > 3 ? ["000002"] : [] };
}

/** Writes a chat's files as conversationFiles makes them: release 12's (3) or this release's (4). */
async function writeChat(logRoot, record, version) {
  for (const [relative, contents] of conversationFiles(record, version)) {
    await mkdir(path.dirname(path.join(logRoot, relative)), { recursive: true });
    await writeFile(path.join(logRoot, relative), contents);
  }
  return path.join(logRoot, "transcript.jsonl");
}

/** Every file under a folder, by its path there. */
async function files(root) {
  const found = new Map();
  for (const entry of await readdir(root, { recursive: true, withFileTypes: true })) {
    if (entry.isFile()) found.set(path.relative(root, path.join(entry.parentPath, entry.name)), await readFile(path.join(entry.parentPath, entry.name)));
  }
  return found;
}

/** What a chat shows and what changed after a revision, as a store reads it. */
function chatState(store, scope, after) {
  return store.conversationStorage.read(scope, async (tx) => ({
    turns: await Promise.all((await tx.listTurnIds()).map((id) => tx.readTurn(id))),
    revision: await tx.readRevision(),
    changed: (await tx.readChangesAfter(after)).turns.map((turn) => turn.turnId)
  }));
}

/** The largest stamp among a chat's turns from `first` to `last`. */
function stampsOf(record, first, last) {
  let revision = 0;
  for (const [turnId, turn] of record.turns) {
    if (Number(turnId) < first || Number(turnId) > last) continue;
    for (const message of turn.messages) revision = Math.max(revision, message.transcriptRevision.changed);
  }
  return revision;
}

test("the upgrade gives every chat (live, temporary, closing, archived, prepared renewal) its revisions, leaves this release's chats as they are, and a second run changes nothing", async (t) => {
  const f = await fixture(t);
  const records = { live: stampedChat(500), short: stampedChat(30), closing: stampedChat(100), archived: stampedChat(200), temporary: stampedChat(150), current: stampedChat(300) };
  const files12 = {};
  for (const sessionId of ["live", "short", "closing", "archived", "current"]) {
    await f.store.createSession({ sessionId, runtimeKind: "genesis" });
    files12[sessionId] = await writeChat(f.store.paths(sessionId).conversationLogRoot, records[sessionId], sessionId === "current" ? 4 : 3);
  }
  await f.store.writeSessionConversation("live", "temporary", { title: "A temporary chat" });
  files12.temporary = await writeChat(path.join(f.store.paths("live").conversationsRoot, "temporary/conversation-log"), records.temporary, 3);
  await f.store.writeStatus("archived", "archived");
  await f.store.publishSessionArchive("archived");
  const archiveRoot = f.store.paths().archivedSessionsRoot;
  const preparedRoot = path.join(archiveRoot, ".renewals/retained-renewal");
  await mkdir(preparedRoot, { recursive: true });
  for (const suffix of [".tar.gz", ".json"]) await copyFile(path.join(archiveRoot, `archived${suffix}`), path.join(preparedRoot, `archived${suffix}`));
  const closingRoot = path.join(f.store.paths().closingSessionsRoot, "closing");
  await mkdir(path.dirname(closingRoot), { recursive: true });
  await rename(f.store.paths("closing").sessionRoot, closingRoot);
  const scopes = { live: "live", short: "short", temporary: { sessionId: "live", conversationId: "temporary" }, archived: "archived", current: "current" };
  // Before the upgrade this release reads each chat, release 12's included, as it does after it.
  const before = {};
  for (const [name, scope] of Object.entries(scopes)) before[name] = await chatState(f.createStore(), scope, 400);
  const workspace = await files(f.systemRoot);

  const reports = [];
  await f.run(false, (_level, message) => reports.push(message));
  assert.deepEqual(await files(f.systemRoot), workspace, "A check changes nothing.");
  assert.ok(reports.some((message) => /6 chat\(s\) to give their history's revisions/u.test(message)), JSON.stringify(reports));

  await f.run(true);
  const store = f.createStore();
  for (const [name, scope] of Object.entries(scopes)) {
    assert.deepEqual(await chatState(store, scope, 400), before[name], `${name} reads as it did.`);
  }
  // Each chat's revision is its largest stamp; the changes after 400 are the turns written or changed since.
  assert.equal(before.live.revision, stampsOf(records.live, 1, 500));
  assert.deepEqual(before.live.changed, [...records.live.turns.keys()].filter((id) => Number(id) > 400 || Number(id) % 7 === 0));
  for (const name of ["live", "short", "temporary"]) {
    const current = await readFile(files12[name], "utf8");
    assert.ok(current.startsWith('{"version":4,'), name);
  }
  // A chat with history has a version 4 index under a new generation, with each segment's revision; its segments
  // and id shards are the ones it had.
  const live = await readFile(files12.live, "utf8");
  const header = JSON.parse(live.split("\n")[0]).history;
  assert.equal(header.generation, 2);
  const historyRoot = path.join(path.dirname(files12.live), "history");
  const index = JSON.parse(await readFile(path.join(historyRoot, "index-2.json"), "utf8"));
  assert.equal(index.version, 4);
  assert.deepEqual(index.revisions, Array.from({ length: 10 }, (_segment, position) => stampsOf(records.live, position * 48 + 1, (position + 1) * 48)));
  assert.equal(header.revision, Math.max(...index.revisions));
  for (const [relative, contents] of workspace) {
    if (relative.includes(`${path.sep}history${path.sep}`)) assert.deepEqual(await readFile(path.join(f.systemRoot, relative)), contents, relative);
  }
  // This release's chat is as it was; each converted current file is backed up.
  assert.deepEqual(await readFile(files12.current), workspace.get(path.relative(f.systemRoot, files12.current)));
  for (const name of ["live", "short", "temporary"]) {
    const relative = path.relative(f.systemRoot, files12[name]);
    assert.deepEqual(await readFile(path.join(f.backupRoot, "before", relative)), workspace.get(relative), name);
  }
  for (const archive of [path.join(archiveRoot, "archived.tar.gz"), path.join(preparedRoot, "archived.tar.gz")]) {
    const members = (await exec("tar", ["-tzf", archive])).stdout.split("\n");
    const current = members.find((name) => name.endsWith("/conversation-log/transcript.jsonl"));
    assert.ok((await exec("tar", ["-xOzf", archive, current])).stdout.startsWith('{"version":4,'), archive);
    assert.ok(members.some((name) => /\/conversation-log\/history\/index-2\.json$/u.test(name)), archive);
  }
  assert.ok((await readFile(path.join(closingRoot, "conversation-log/transcript.jsonl"), "utf8")).startsWith('{"version":4,'));

  // Rerunning the finished upgrade (before the services start again) changes nothing.
  const upgraded = await files(f.systemRoot);
  await f.run(true);
  await f.run(false);
  assert.deepEqual(await files(f.systemRoot), upgraded);

  // The converted chat takes new messages by appending to its current file, at the revision after its largest.
  await store.writeConversationUserMessage("live", { text: "After the upgrade", messageId: "after" });
  assert.equal((await readFile(files12.live, "utf8")).slice(0, live.length), live);
  const reread = await chatState(f.createStore(), "live", before.live.revision);
  assert.deepEqual([reread.revision, reread.changed], [before.live.revision + 1, ["000501"]]);
});

test("an apply stopped between a chat's new index and its current file leaves the release 12 chat readable, and the next apply converts it under a newer generation", async (t) => {
  const f = await fixture(t);
  await f.store.createSession({ sessionId: "one", runtimeKind: "genesis" });
  const record = stampedChat(200);
  const file = await writeChat(f.store.paths("one").conversationLogRoot, record, 3);
  const original = await readFile(file, "utf8");
  const before = await chatState(f.createStore(), "one", 150);
  await assert.rejects(f.run(true, (_level, message) => {
    if (message.startsWith("Published state:")) throw new Error("power cut");
  }), /power cut/);
  assert.equal(await readFile(file, "utf8"), original, "The current file stays until the index it names is published.");
  const historyRoot = path.join(path.dirname(file), "history");
  assert.ok((await readdir(historyRoot)).includes("index-2.json"));
  assert.deepEqual(await chatState(f.createStore(), "one", 150), before);
  await f.run(false);
  await f.run(true);
  const header = JSON.parse((await readFile(file, "utf8")).split("\n")[0]).history;
  assert.equal(header.generation, 3, "A generation none of its files had.");
  assert.deepEqual(await chatState(f.createStore(), "one", 150), before);
  assert.equal(await readFile(path.join(f.backupRoot, "before", path.relative(f.systemRoot, file)), "utf8"), original);
});

// A check before 20261129-chat-history-segments' apply, in the same apply, finds chats in its layout (or in
// 20261124-chat-transcript-log's, before both): it converts each as those upgrades will, then as this one does, staging
// nothing. A chat this upgrade would refuse once they have converted it (here a revision stamp that is no number, which
// they keep as it is) is refused by the check, before anything changes, and not by this apply after theirs.
test("a check before the earlier chat upgrades' apply converts a chat as they and this one will, refusing what this one would", async (t) => {
  const f = await fixture(t);
  await f.store.createSession({ sessionId: "one", runtimeKind: "genesis" });
  const logRoot = f.store.paths("one").conversationLogRoot;
  await mkdir(logRoot, { recursive: true });
  const file = path.join(logRoot, "transcript.jsonl");
  const after20261124 = ["20261129-chat-history-segments", "20261130-chat-history-revisions"];
  const reports = [];
  // A whole chat with history: counted, nothing refused.
  await writeFile(file, wholeTranscriptLogContents(stampedChat(200)));
  await f.run(false, (_level, message) => reports.push(message), after20261124);
  assert.ok(reports.some((message) => /1 more in an earlier layout/u.test(message)), JSON.stringify(reports));
  const bad = stampedChat(200);
  bad.turns.get("000001").messages[1].transcriptRevision = { added: 1, changed: "later" };
  await writeFile(file, wholeTranscriptLogContents(bad));
  await assert.rejects(f.run(false, undefined, after20261124), /Chat transcript .* (did not convert exactly|cannot be converted)/u);
  // The same chat still in its transcript.json, with 20261124 to run before both.
  await rm(file);
  await writeFile(path.join(logRoot, "transcript.json"), `${JSON.stringify(legacyTranscriptJson(bad))}\n`);
  await assert.rejects(f.run(false, undefined, ["20261124-chat-transcript-log", ...after20261124]),
    /Chat transcript .* (did not convert exactly|cannot be converted)/u);
  await writeFile(path.join(logRoot, "transcript.json"), `${JSON.stringify(legacyTranscriptJson(stampedChat(200)))}\n`);
  await f.run(false, undefined, ["20261124-chat-transcript-log", ...after20261124]);
  await assert.rejects(readFile(path.join(f.backupRoot, "manifest.json")), { code: "ENOENT" });
});

test("the upgrade refuses a damaged chat before changing anything, and a chat the upgrades before it convert first", async (t) => {
  const f = await fixture(t);
  await f.store.createSession({ sessionId: "one", runtimeKind: "genesis" });
  await f.store.createSession({ sessionId: "two", runtimeKind: "genesis" });
  const good = await writeChat(f.store.paths("two").conversationLogRoot, stampedChat(100), 3);
  const goodContents = await readFile(good, "utf8");
  const logRoot = f.store.paths("one").conversationLogRoot;
  const file = await writeChat(logRoot, stampedChat(200), 3);
  const historyRoot = path.join(logRoot, "history");
  const refused = async (pattern) => {
    await assert.rejects(f.run(true), pattern);
    assert.equal(await readFile(good, "utf8"), goodContents);
    await assert.rejects(readFile(path.join(f.backupRoot, "manifest.json")), { code: "ENOENT" });
  };
  // A segment its index names is missing, then holds other turns.
  const segment = path.join(historyRoot, "segment-000001-1.json");
  const segmentContents = await readFile(segment, "utf8");
  await rename(segment, `${segment}.aside`);
  await refused(/history file segment-000001-1\.json is missing/u);
  await writeFile(segment, (await readFile(path.join(historyRoot, "segment-000000-1.json"), "utf8")));
  await refused(/history segment 1 does not hold the turns its header names/u);
  await rm(`${segment}.aside`);
  await writeFile(segment, segmentContents);
  // Its current file is not one this release reads: not JSON, or damaged before its last line.
  const contents = await readFile(file, "utf8");
  for (const damaged of ["not json\n", `${contents.split("\n")[0]}\n{"turns":[["000001",{"keep"\n{"turns":[]}\n`]) {
    await writeFile(file, damaged);
    await refused(/cannot be converted/u);
    assert.equal(await readFile(file, "utf8"), damaged);
  }
  // A whole chat (version 2) 20261129 has not converted yet: a check counts it while that upgrade is still to run in
  // the same apply, and refuses it, as an apply does, once that upgrade is recorded.
  await writeFile(file, wholeTranscriptLogContents(stampedChat(3)));
  await rm(historyRoot, { recursive: true });
  const reports = [];
  await f.run(false, (_level, message) => reports.push(message), ["20261129-chat-history-segments", "20261130-chat-history-revisions"]);
  assert.ok(reports.some((message) => /1 more in an earlier layout/u.test(message)), JSON.stringify(reports));
  await assert.rejects(f.run(false), /still in an earlier layout/u);
  await refused(/still in an earlier layout/u);
});
