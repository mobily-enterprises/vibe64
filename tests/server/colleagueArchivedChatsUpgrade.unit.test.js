import assert from "node:assert/strict";
import { lstat, mkdir, mkdtemp, readdir, readFile, rm, truncate, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createStateUpgradePlan } from "@local/vibe64-core/server/stateUpgradeFiles";
import archivedChats from "../../packages/vibe64-core/src/server/stateUpgrades/20261227-colleague-archived-chats.js";
import { moveColleagueArchivedChats } from "../../packages/vibe64-colleague/src/server/archivedChatsUpgrade.js";
import { IO_COUNTED, bytesRead, rssGrowthDuring } from "./processIo.js";

// 20261227-colleague-archived-chats (27 Dec 2026): Colleague kept every chat a person started fresh from whole inside
// their one record (editor-private/colleague/<owner>/conversation.json, and a Learn thread's learn/<thread>.json), so
// each save rewrote all of them. Each kept chat now has a file of its own beside the record
// (<record>-previous/<scopeId>.json), written once, and the record keeps only its index entry. The upgrade moves the
// chats an earlier release kept inside records.

const at = "2026-11-20T10:00:00.000Z";
const colleague = (systemRoot, ...parts) => path.join(systemRoot, "editor-private", "colleague", ...parts);
const exists = (filePath) => lstat(filePath).then(() => true, (error) => error.code === "ENOENT" ? false : Promise.reject(error));

/** Every file below root, by its path from root, with its text. */
async function snapshot(root) {
  const files = {};
  const walk = async (folder) => {
    for (const entry of await readdir(folder, { withFileTypes: true }).catch(() => [])) {
      const full = path.join(folder, entry.name);
      if (entry.isDirectory()) await walk(full);
      else files[path.relative(root, full)] = await readFile(full, "utf8");
    }
  };
  await walk(root);
  return files;
}

/**
 * A kept chat as releases before 27 Dec 2026 kept it inside the record. An older one lacks what later releases add: no
 * model choice, status, error or runtime metadata, and turns with no times.
 */
function keptChat(runtimeOwner, scopeId, next, { turns = 2, older = false, unconfirmed = [] } = {}) {
  const conversationLog = Array.from({ length: turns }, (_, index) => {
    const turnId = String(index + 1).padStart(6, "0");
    return { turnId, messages: [
      { messageId: `${scopeId}-${index}`, role: "user", text: `Question ${index} ${"q".repeat(200)}`, ...(older ? {} : { at }) },
      { messageId: `${turnId}:reply`, role: "assistant", text: `Answer ${index} ${"a".repeat(800)}`, ...(older ? {} : { at }) }
    ] };
  });
  return {
    scopeId,
    runtimeId: `${runtimeOwner}:${scopeId}`,
    ...(older ? {} : { assistantSelection: { engineId: "codex", modelProviderId: "openai", modelId: "gpt-5" }, status: "ready", error: "" }),
    conversationLog,
    ...(older ? {} : { conversationMetadata: { runtime: { engine: "api", request: { messageId: `${scopeId}-request` } } } }),
    archivedAt: at,
    unconfirmedMessages: unconfirmed,
    freshOperation: { operationId: `fresh-${scopeId}`, conversationId: next }
  };
}

/** A record keeping chats, each pointing at the next; an older record has previousConversations last, as 20261006 added it. */
function keepingRecord(runtimeOwner, scopes, { older = false, chat = () => ({}) } = {}) {
  const current = scopes.at(-1);
  const previousConversations = scopes.slice(0, -1).map((scopeId, index) =>
    keptChat(runtimeOwner, scopeId, scopes[index + 1], chat(index)));
  const base = { schemaVersion: 3, runtimeId: runtimeOwner, scopeId: current, assistantSelection: null, status: "ready", error: "",
    conversationLog: [] };
  return older ? { ...base, previousConversations } : { ...base, previousConversations, watches: [], observations: [], assignments: [] };
}

async function putRecord(file, record) {
  await mkdir(path.dirname(file), { recursive: true });
  const text = JSON.stringify(record);
  await writeFile(file, text);
  return text;
}

async function workspace(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-kept-chats-"));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5 }));
  return path.join(root, "state");
}

function run(systemRoot, apply, options = {}) {
  const reports = [];
  return moveColleagueArchivedChats({
    systemRoot, apply, backupRoot: path.join(systemRoot, "editor-private", "upgrades", "backups", "20261227-colleague-archived-chats"),
    report: (level, message) => reports.push({ level, message }), ...options
  }).then(() => reports);
}

/** The index entry the record keeps for a kept chat. */
function indexEntry(chat, unconfirmedCount = 0) {
  return {
    scopeId: chat.scopeId, runtimeId: chat.runtimeId,
    ...(Object.hasOwn(chat, "assistantSelection") ? { assistantSelection: chat.assistantSelection } : {}),
    archivedAt: chat.archivedAt, freshOperation: chat.freshOperation, unconfirmedCount
  };
}

test("each kept chat moves to its own file byte for byte, the record keeps its index, nothing is deleted, and a rerun has nothing to do", async t => {
  const systemRoot = await workspace(t);
  const unconfirmed = [
    { messageId: "never-answered", clientId: "browser-1", text: "Did this arrive?", source: "client-reported", status: "unconfirmed" },
    { messageId: "colleague_ada1-0", clientId: "browser-1", text: "Question 0", source: "client-reported", status: "unconfirmed" }
  ];
  const ada = keepingRecord("ada", ["colleague_ada1", "colleague_ada2", "colleague_ada3", "colleague_ada4"],
    { chat: index => index === 0 ? { unconfirmed } : index === 1 ? { older: true } : {} });
  const lobby = keepingRecord("ada:learn", ["colleague_lobby1", "colleague_lobby2"]);
  const carl = keepingRecord("carl", ["colleague_carl1", "colleague_carl2"], { older: true, chat: () => ({ older: true }) });
  const bob = keepingRecord("bob", ["colleague_bob1"]);
  const texts = {
    ada: await putRecord(colleague(systemRoot, "ada", "conversation.json"), ada),
    lobby: await putRecord(colleague(systemRoot, "ada", "learn", "lobby.json"), lobby),
    carl: await putRecord(colleague(systemRoot, "carl", "conversation.json"), carl),
    bob: await putRecord(colleague(systemRoot, "bob", "conversation.json"), bob)
  };
  const before = await snapshot(systemRoot);

  const checked = await run(systemRoot, false);
  assert.deepEqual(await snapshot(systemRoot), before, "a check changes nothing");
  assert.ok(checked.some(({ message }) => message === "11 state file(s) to change."), JSON.stringify(checked));

  await run(systemRoot, true);
  const moved = [
    [colleague(systemRoot, "ada", "conversation.json"), ada, [1, 0, 0]],
    [colleague(systemRoot, "ada", "learn", "lobby.json"), lobby, [0]],
    [colleague(systemRoot, "carl", "conversation.json"), carl, [0]]
  ];
  for (const [file, original, counts] of moved) {
    const folder = file.replace(/\.json$/u, "-previous");
    for (const chat of original.previousConversations) {
      assert.equal(await readFile(path.join(folder, `${chat.scopeId}.json`), "utf8"), JSON.stringify(chat), `${chat.scopeId} is kept byte for byte`);
    }
    const ids = JSON.parse(await readFile(path.join(folder, "message-ids.json"), "utf8"));
    assert.deepEqual(Object.keys(ids), original.previousConversations.map(chat => chat.scopeId));
    for (const chat of original.previousConversations) {
      for (const turn of chat.conversationLog) for (const message of turn.messages) assert.ok(ids[chat.scopeId].includes(message.messageId));
    }
    const saved = await readFile(file, "utf8");
    assert.equal(saved, JSON.stringify({ ...original, previousConversations: original.previousConversations.map((chat, index) => indexEntry(chat, counts[index])) }),
      "the record keeps every other field as it was, in its order, and an index entry per kept chat");
  }
  const adaIds = JSON.parse(await readFile(colleague(systemRoot, "ada", "conversation-previous", "message-ids.json"), "utf8"));
  assert.ok(adaIds.colleague_ada1.includes("never-answered"), "an unconfirmed message's ID is kept");
  assert.ok(adaIds.colleague_ada3.includes("colleague_ada3-request"), "a kept chat's last request ID is kept");
  assert.equal(await readFile(colleague(systemRoot, "bob", "conversation.json"), "utf8"), texts.bob, "a record keeping no chat is left as it is");
  assert.equal(await exists(colleague(systemRoot, "bob", "conversation-previous")), false);

  const after = await snapshot(systemRoot);
  for (const file of Object.keys(before)) assert.ok(Object.hasOwn(after, file), `${file} is still there`);
  const backup = path.join(systemRoot, "editor-private", "upgrades", "backups", "20261227-colleague-archived-chats", "before",
    "editor-private", "colleague", "ada", "conversation.json");
  assert.equal(await readFile(backup, "utf8"), texts.ada, "the record as it was is backed up");

  const rerun = await run(systemRoot, false, { backupRoot: path.join(systemRoot, "rerun-backups") });
  assert.ok(rerun.some(({ message }) => message === "0 state file(s) to change."), JSON.stringify(rerun));
  await run(systemRoot, true, { backupRoot: path.join(systemRoot, "rerun-backups") });
  assert.deepEqual(await snapshot(systemRoot), after, "a rerun changes nothing");
});

test("a kept chat it cannot move is refused before anything changes, naming its record; an unreadable record is left with a warning", async t => {
  const systemRoot = await workspace(t);
  const broken = keepingRecord("dora", ["colleague_dora1", "colleague_dora2"]);
  broken.previousConversations[0].conversationLog = "not a log";
  await putRecord(colleague(systemRoot, "dora", "conversation.json"), broken);
  await putRecord(colleague(systemRoot, "ada", "conversation.json"), keepingRecord("ada", ["colleague_ada1", "colleague_ada2"]));
  const before = await snapshot(systemRoot);
  await assert.rejects(run(systemRoot, false), /dora[\s\S]*conversation\.json/u);
  await assert.rejects(run(systemRoot, true), /dora[\s\S]*conversation\.json/u);
  assert.deepEqual(await snapshot(systemRoot), before);

  await rm(colleague(systemRoot, "dora"), { recursive: true });
  await putRecord(colleague(systemRoot, "ada", "conversation-previous", "colleague_ada1.json"), { other: true });
  await assert.rejects(run(systemRoot, true), /colleague_ada1\.json[\s\S]*already/u, "a kept chat's file holding something else is never replaced");
  await rm(colleague(systemRoot, "ada", "conversation-previous"), { recursive: true });

  await mkdir(colleague(systemRoot, "eve"), { recursive: true });
  await writeFile(colleague(systemRoot, "eve", "conversation.json"), "{not json");
  const reports = await run(systemRoot, true);
  assert.ok(reports.some(({ level, message }) => level === "warning" && /eve/u.test(message)), JSON.stringify(reports));
  assert.equal(await readFile(colleague(systemRoot, "eve", "conversation.json"), "utf8"), "{not json");
  assert.equal(await exists(colleague(systemRoot, "ada", "conversation-previous", "colleague_ada1.json")), true, "the others still move");
});

test("the numbered upgrade needs Colleague's owner, and its apply publishes what its check prepared", async t => {
  const systemRoot = await workspace(t);
  await putRecord(colleague(systemRoot, "ada", "conversation.json"), keepingRecord("ada", ["colleague_ada1", "colleague_ada2"]));
  await assert.rejects(archivedChats.run({ systemRoot, apply: false, backupRoot: path.join(systemRoot, "b"), report() {} }),
    /candidate upgrade-state command/u);
  const plan = createStateUpgradePlan();
  t.after(() => plan.discard());
  const reports = [];
  const context = { systemRoot, backupRoot: path.join(systemRoot, "b"), plan, moveColleagueArchivedChats,
    report: (level, message) => reports.push(message) };
  await archivedChats.run({ ...context, apply: false });
  await archivedChats.run({ ...context, apply: true });
  assert.ok(reports.some(message => /Publishing the 3 state file\(s\) the check prepared/u.test(message)), JSON.stringify(reports));
  assert.equal(await exists(colleague(systemRoot, "ada", "conversation-previous", "colleague_ada1.json")), true);
});

/** One check and apply, as the runner runs them: bytes read (rchar), wall time and how far memory rose. */
async function measured(systemRoot) {
  const plan = createStateUpgradePlan();
  try {
    const read = bytesRead();
    const started = performance.now();
    const { rssGrowth } = await rssGrowthDuring(async () => {
      await run(systemRoot, false, { plan });
      await run(systemRoot, true, { plan });
    });
    return { read: bytesRead() - read, ms: performance.now() - started, rssGrowth };
  } finally { await plan.discard(); }
}

// An upgrade's cost follows what it changes, never what is stored (docs/state-upgrades.md, the size rule): it lists
// Colleague's private folder and reads its records, never the engines' files, sessions, archives or archived lessons.
test("its cost follows the records keeping chats, never the engines' files, sessions, archives or archived lessons", IO_COUNTED, async t => {
  const people = async (systemRoot) => {
    await putRecord(colleague(systemRoot, "ada", "conversation.json"),
      keepingRecord("ada", Array.from({ length: 21 }, (_, index) => `colleague_ada${index}`), { chat: () => ({ turns: 50 }) }));
    await putRecord(colleague(systemRoot, "bob", "conversation.json"), keepingRecord("bob", ["colleague_bob0"]));
  };
  const small = await workspace(t);
  await people(small);
  const smallRun = await measured(small);

  const large = await workspace(t);
  await people(large);
  const sparse = async (file, bytes) => {
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, "");
    await truncate(file, bytes);
  };
  await sparse(path.join(large, "projects", "one", "sessions", "archived", "old.tar.gz"), 4 * 1024 ** 3);
  await sparse(path.join(large, "colleague", "ada", "native", "rollout.jsonl"), 2 * 1024 ** 3);
  await sparse(path.join(large, "editor-private", "training", "practice-archives", "ada", "lesson", "conversation.json"), 1024 ** 3);
  for (let index = 0; index < 2000; index += 1) {
    await sparse(path.join(large, "projects", "one", "sessions", "active", `s${index}`, "transcripts", "main.jsonl"), 16 * 1024 ** 2);
  }
  const largeRun = await measured(large);
  assert.equal((await readdir(colleague(large, "ada", "conversation-previous"))).length, 21, "every kept chat moved, and its IDs");
  assert.ok(largeRun.read - smallRun.read < 1024 * 1024, `7 GiB and 2,000 files more stored read ${largeRun.read - smallRun.read} bytes more`);
  assert.ok(largeRun.rssGrowth - smallRun.rssGrowth < 32 * 1024 ** 2, `the large apply took ${largeRun.rssGrowth} bytes of memory`);
  assert.ok(largeRun.ms < 10_000, `the large check and apply took ${Math.round(largeRun.ms)} ms`);
});
