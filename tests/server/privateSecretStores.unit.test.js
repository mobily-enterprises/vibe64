import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { lstat, mkdir, mkdtemp, readFile, readdir, rm, stat, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import * as stateUpgrades from "../../packages/vibe64-core/src/server/stateUpgrades.js";

// The stores that may hold secrets move into the editor's private state (editor-private below the state root), which
// every session, agent and Preview has hidden: the numbered upgrade 20261201-private-secret-stores copies each file a
// store holds in the old place to the same path there, reads it back and compares it, and records it; the editor's
// start does the same for state whose ledger waits for that upgrade alone. What the engines keep for their own use
// stays where they run.
const MOVE_ID = "20261201-private-secret-stores";
const SECRET = "fixture-only-secret-value";

const storeFiles = {
  "ai-connections/connections.json": JSON.stringify({ version: 1, providers: { deepseek: { apiKey: `${SECRET}-opencode` } } }),
  "ai-connections/codex/deepseek/connection.json": JSON.stringify({ apiKey: `${SECRET}-codex` }),
  "ai-connections/claude/zai/connection.json": JSON.stringify({ apiKey: `${SECRET}-claude` }),
  "projects/alpha/env/user-values.json": JSON.stringify({ version: 1, environments: { dev: { API_KEY: { value: `${SECRET}-env` } } } }),
  "colleague/NDI/conversation.json": JSON.stringify({ schemaVersion: 3, conversationLog: [{ text: `${SECRET}-colleague` }] }),
  "colleague/NDI/learn/lobby.json": JSON.stringify({ schemaVersion: 3, conversationLog: [{ text: `${SECRET}-learn` }] }),
  "upgrades/backups/20261006-colleague-conversation-history/NDI/conversation.json": `${SECRET}-backup`,
  "project-archives/alpha/20261101T100000000Z-alpha/manifest.json": JSON.stringify({ slug: "alpha" }),
  "project-archives/alpha/20261101T100000000Z-alpha/lifecycle.json": JSON.stringify({ kind: "vibe64.project-archive-lifecycle", slug: "alpha",
    steps: { "resources-removed": true, "source-removed": true, "state-removal-started": true, "state-removed": true } }),
  "project-archives/alpha/20261101T100000000Z-alpha/runtime-state.tgz": `${SECRET}-archive`,
  "project-archives/alpha/20261101T100000000Z-alpha/databases/app.sql.gz": `${SECRET}-dump`,
  // From before the lifecycle journal: a bundle with its manifest is finished.
  "project-archives/old/20261001T100000000Z-old/manifest.json": JSON.stringify({ slug: "old" }),
  "project-archives/old/20261001T100000000Z-old/source.tgz": `${SECRET}-old-archive`
};
// Beside the stores, and never copied: what the engines run with, what holds no secret, and an archive still being built.
const otherFiles = {
  "ai-connections/codex/deepseek/home/.codex/config.toml": "engine runtime copy",
  "ai-connections/codex/deepseek/auth/codex/status.json": JSON.stringify({ connected: true }),
  "ai-connections/routing.json": JSON.stringify({ version: 2 }),
  "projects/alpha/env/other.json": "{}",
  "projects/alpha/sessions/one/record.json": "{}",
  "colleague/NDI/colleague_0123456789abcdef0123456789abcdef/native.jsonl": "engine history",
  "colleague/NDI/learn/lobby/colleague_0123456789abcdef0123456789abcdef/native.jsonl": "engine history",
  "project-archives/beta/20261102T100000000Z-beta/lifecycle.json": JSON.stringify({ kind: "vibe64.project-archive-lifecycle", slug: "beta",
    steps: { "source-archived": true } }),
  "project-archives/beta/20261102T100000000Z-beta/source.tgz": "being built"
};

const sha256 = text => createHash("sha256").update(text).digest("hex");

async function put(systemRoot, files) {
  for (const [relative, contents] of Object.entries(files)) {
    await mkdir(path.dirname(path.join(systemRoot, relative)), { recursive: true });
    await writeFile(path.join(systemRoot, relative), contents);
  }
}

async function exists(file) {
  return lstat(file).then(() => true, error => {
    if (error.code === "ENOENT") return false;
    throw error;
  });
}

/** State whose ledger records every upgrade before the stores' move (pending is how many more wait before it). */
async function stateBeforeTheMove(t, { pending = 0 } = {}) {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-private-stores-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const systemRoot = path.join(root, "state");
  await stateUpgrades.recordStateUpgradeBaseline({ systemRoot, report() {} });
  const ledgerPath = path.join(systemRoot, "editor-private/upgrades/applied.json");
  const ledger = JSON.parse(await readFile(ledgerPath, "utf8"));
  const at = ledger.applied.findIndex(entry => entry.id === MOVE_ID);
  assert.equal(at, ledger.applied.length - 1, "the stores' move is the registry's last upgrade");
  ledger.applied = ledger.applied.slice(0, at - pending);
  await writeFile(ledgerPath, JSON.stringify(ledger));
  await put(systemRoot, { ...storeFiles, ...otherFiles });
  const messages = [];
  return {
    root,
    systemRoot,
    ledgerPath,
    messages,
    report: (level, message) => messages.push({ level, message }),
    privatePath: relative => path.join(systemRoot, "editor-private", relative)
  };
}

async function assertCopied(f) {
  for (const [relative, contents] of Object.entries(storeFiles)) {
    assert.equal(await readFile(f.privatePath(relative), "utf8"), contents, relative);
    assert.equal((await stat(f.privatePath(relative))).mode & 0o777, 0o600, relative);
    // The old copy stays, unread, until the release after removes it.
    assert.equal(await readFile(path.join(f.systemRoot, relative), "utf8"), contents, relative);
  }
  for (const relative of Object.keys(otherFiles)) assert.equal(await exists(f.privatePath(relative)), false, relative);
  assert.equal((await stat(f.privatePath("ai-connections"))).mode & 0o777, 0o700);
  const record = JSON.parse(await readFile(f.privatePath("converted-stores.json"), "utf8"));
  assert.deepEqual(record, { version: 1, allStores: true, copied: Object.fromEntries(Object.entries(storeFiles)
    .map(([relative, contents]) => [relative, sha256(contents)])) });
  assert.doesNotMatch(JSON.stringify(f.messages), new RegExp(SECRET, "u"), "no value is ever reported");
}

test("the upgrade's check copies nothing, and its apply copies every store's file into the private state, read back and recorded", async t => {
  const f = await stateBeforeTheMove(t);
  assert.deepEqual((await stateUpgrades.runStateUpgrades({ systemRoot: f.systemRoot, report: f.report })).pending, [MOVE_ID]);
  assert.deepEqual((await readdir(path.join(f.systemRoot, "editor-private"))).sort(), ["upgrades"]);
  assert.ok(f.messages.some(({ message }) => message.includes("AI connection key file(s) to copy")), JSON.stringify(f.messages));

  assert.deepEqual((await stateUpgrades.runStateUpgrades({ systemRoot: f.systemRoot, apply: true, report: f.report })).applied, [MOVE_ID]);
  await assertCopied(f);
  // The apply took the earlier upgrades' backup in first, before any upgrade ran (an upgrade reads its earlier backups
  // there), exactly once; the upgrade then copied the other stores' files and found that one copied already.
  const count = Object.keys(storeFiles).length;
  assert.deepEqual(f.messages.filter(({ message }) => /Copied \d+ state upgrade backup/u.test(message)).map(({ message }) => message),
    ["Copied 1 state upgrade backup file(s) into the editor's private state, each read back and compared."]);
  assert.ok(f.messages.some(({ message }) => message ===
    `${MOVE_ID}: ${count - 1} file(s) copied into the editor's private state; 1 copied already.`), JSON.stringify(f.messages));
  // Once recorded, a file is never copied again: a key the person removed since stays removed, even after a start.
  await rm(f.privatePath("ai-connections/codex/deepseek/connection.json"));
  assert.equal(await stateUpgrades.convertFormerStoresAtStart({ systemRoot: f.systemRoot, report: f.report }), "moved");
  assert.deepEqual((await stateUpgrades.runStateUpgrades({ systemRoot: f.systemRoot, apply: true, report: f.report })).applied, []);
  assert.equal(await exists(f.privatePath("ai-connections/codex/deepseek/connection.json")), false);
});

test("the editor's start copies the stores of state that waits for the move alone, and leaves earlier pending upgrades to the command", async t => {
  const earlier = await stateBeforeTheMove(t, { pending: 1 });
  assert.equal(await stateUpgrades.convertFormerStoresAtStart({ systemRoot: earlier.systemRoot, report: earlier.report }), "pending");
  assert.equal(await exists(earlier.privatePath("ai-connections")), false);

  const f = await stateBeforeTheMove(t);
  assert.equal(await stateUpgrades.convertFormerStoresAtStart({ systemRoot: f.systemRoot, report: f.report }), "converted");
  await assertCopied(f);
  // The command's upgrade then finds every file copied already, and records the move.
  assert.deepEqual((await stateUpgrades.runStateUpgrades({ systemRoot: f.systemRoot, apply: true, report: f.report })).applied, [MOVE_ID]);
  assert.ok(f.messages.some(({ message }) => message.includes(`0 file(s) copied into the editor's private state; ${Object.keys(storeFiles).length} copied already`)),
    JSON.stringify(f.messages));
});

test("a private copy is never replaced, and a link where a store should be is never followed: each is named, never its value", async t => {
  const f = await stateBeforeTheMove(t);
  const privateKey = JSON.stringify({ apiKey: "fixture-only-private-key" });
  await mkdir(path.dirname(f.privatePath("ai-connections/codex/deepseek/connection.json")), { recursive: true });
  await writeFile(f.privatePath("ai-connections/codex/deepseek/connection.json"), privateKey);
  const outside = path.join(f.root, "outside");
  await mkdir(path.join(outside, "env"), { recursive: true });
  await writeFile(path.join(outside, "env/user-values.json"), JSON.stringify({ value: `${SECRET}-outside` }));
  await mkdir(path.join(f.systemRoot, "projects/gamma"), { recursive: true });
  await symlink(path.join(outside, "env"), path.join(f.systemRoot, "projects/gamma/env"));
  await symlink(outside, path.join(f.systemRoot, "colleague/elsewhere"));

  assert.deepEqual((await stateUpgrades.runStateUpgrades({ systemRoot: f.systemRoot, apply: true, report: f.report })).applied, [MOVE_ID]);
  assert.equal(await readFile(f.privatePath("ai-connections/codex/deepseek/connection.json"), "utf8"), privateKey);
  assert.equal(await exists(f.privatePath("projects/gamma")), false);
  assert.equal(await exists(f.privatePath("colleague/elsewhere")), false);
  const warnings = f.messages.filter(({ level }) => level === "warning").map(({ message }) => message).join("\n");
  assert.match(warnings, /ai-connections\/codex\/deepseek\/connection\.json differs from its copy in the editor's private state/u);
  assert.match(warnings, /projects\/gamma\/env is a link or another kind of file/u);
  assert.match(warnings, /colleague\/elsewhere is a link or another kind of file/u);
  assert.doesNotMatch(JSON.stringify(f.messages), /fixture-only/u, "no value is ever reported");
  const record = JSON.parse(await readFile(f.privatePath("converted-stores.json"), "utf8"));
  assert.equal(Object.hasOwn(record.copied, "ai-connections/codex/deepseek/connection.json"), false, "a kept file is not recorded as copied");
});

test("an apply takes the earlier upgrades' backups in before any upgrade runs, and writes each new backup in the private state", async t => {
  // The upgrade before the move is pending, and reads its own earlier backups (a retry's) where the runner keeps them.
  const f = await stateBeforeTheMove(t, { pending: 1 });
  const runs = [];
  const result = await stateUpgrades.runStateUpgrades({
    systemRoot: f.systemRoot,
    apply: true,
    report: f.report,
    upgradeChatHistoryRevisions: async ({ backupRoot, apply }) => {
      runs.push({ apply, backupRoot, earlier: await readFile(f.privatePath(
        "upgrades/backups/20261006-colleague-conversation-history/NDI/conversation.json"), "utf8").catch(() => "") });
    }
  });
  assert.deepEqual(result.applied, ["20261130-chat-history-revisions", MOVE_ID]);
  assert.deepEqual(runs.map(({ apply }) => apply), [false, true]);
  for (const { backupRoot, earlier } of runs) {
    assert.equal(backupRoot, f.privatePath("upgrades/backups/20261130-chat-history-revisions"));
    assert.equal(earlier, `${SECRET}-backup`, "the earlier backups are in the private state before the upgrade runs");
  }
  await assertCopied(f);
});
