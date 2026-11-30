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
// stays where they run. The release after removes each old copy whose private copy is verified
// (20261202-former-secret-stores-removed), and refuses, naming each file and why and never a value, before removing
// anything, where one is not.
const MOVE_ID = "20261201-private-secret-stores";
const REMOVAL_ID = "20261202-former-secret-stores-removed";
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
  assert.deepEqual(ledger.applied.slice(at).map(entry => entry.id), [MOVE_ID, REMOVAL_ID],
    "the stores' move is followed only by the removal of their old copies");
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

/** Every store's file copied into the private state; its old copy still there (removed: false) or gone. */
async function assertCopied(f, { removed = false } = {}) {
  for (const [relative, contents] of Object.entries(storeFiles)) {
    assert.equal(await readFile(f.privatePath(relative), "utf8"), contents, relative);
    assert.equal((await stat(f.privatePath(relative))).mode & 0o777, 0o600, relative);
    // The old copy stays, unread, until the release after removes it.
    if (removed) assert.equal(await exists(path.join(f.systemRoot, relative)), false, relative);
    else assert.equal(await readFile(path.join(f.systemRoot, relative), "utf8"), contents, relative);
  }
  for (const [relative, contents] of Object.entries(otherFiles)) {
    assert.equal(await exists(f.privatePath(relative)), false, relative);
    assert.equal(await readFile(path.join(f.systemRoot, relative), "utf8"), contents, relative);
  }
  assert.equal((await stat(f.privatePath("ai-connections"))).mode & 0o777, 0o700);
  const record = JSON.parse(await readFile(f.privatePath("converted-stores.json"), "utf8"));
  assert.deepEqual(record, { version: 1, allStores: true, copied: Object.fromEntries(Object.entries(storeFiles)
    .map(([relative, contents]) => [relative, sha256(contents)])) });
  assert.doesNotMatch(JSON.stringify(f.messages), new RegExp(SECRET, "u"), "no value is ever reported");
}

test("the upgrades' check copies and removes nothing; their apply copies every store's file into the private state, read back and recorded, then removes each old copy and the folders only a store held", async t => {
  const f = await stateBeforeTheMove(t);
  const before = await Promise.all(Object.keys(storeFiles).map(relative => readFile(path.join(f.systemRoot, relative), "utf8")));
  // In one run, the removal's check counts the files the move will copy as verified by that copy.
  assert.deepEqual((await stateUpgrades.runStateUpgrades({ systemRoot: f.systemRoot, report: f.report })).pending, [MOVE_ID, REMOVAL_ID]);
  assert.deepEqual((await readdir(path.join(f.systemRoot, "editor-private"))).sort(), ["upgrades"]);
  assert.deepEqual(await Promise.all(Object.keys(storeFiles).map(relative => readFile(path.join(f.systemRoot, relative), "utf8"))), before);
  assert.ok(f.messages.some(({ message }) => message.includes("AI connection key file(s) to copy")), JSON.stringify(f.messages));

  assert.deepEqual((await stateUpgrades.runStateUpgrades({ systemRoot: f.systemRoot, apply: true, report: f.report })).applied,
    [MOVE_ID, REMOVAL_ID]);
  await assertCopied(f, { removed: true });
  // The apply took the earlier upgrades' backup in first, before any upgrade ran (an upgrade reads its earlier backups
  // there), exactly once; the upgrade then copied the other stores' files and found that one copied already.
  const count = Object.keys(storeFiles).length;
  assert.deepEqual(f.messages.filter(({ message }) => /Copied \d+ state upgrade backup/u.test(message)).map(({ message }) => message),
    ["Copied 1 state upgrade backup file(s) into the editor's private state, each read back and compared."]);
  assert.ok(f.messages.some(({ message }) => message ===
    `${MOVE_ID}: ${count - 1} file(s) copied into the editor's private state; 1 copied already.`), JSON.stringify(f.messages));
  // The removal then removed every old copy, that backup's included.
  assert.ok(f.messages.some(({ message }) => message === `${REMOVAL_ID}: ${count} old file(s) removed from below the state root.`),
    JSON.stringify(f.messages));
  for (const emptied of ["upgrades", "project-archives/alpha", "project-archives/old"]) {
    assert.equal(await exists(path.join(f.systemRoot, emptied)), false, emptied);
  }
  // Never an engine's home, a Colleague thread's folder, a folder holding anything else, or where an archive is built.
  for (const kept of ["project-archives/beta", "projects/alpha/env", "ai-connections/codex/deepseek/home", "colleague/NDI/learn/lobby"]) {
    assert.equal(await exists(path.join(f.systemRoot, kept)), true, kept);
  }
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
  // The command's upgrade then finds every file copied already, and records the move; the next removes the old copies.
  assert.deepEqual((await stateUpgrades.runStateUpgrades({ systemRoot: f.systemRoot, apply: true, report: f.report })).applied,
    [MOVE_ID, REMOVAL_ID]);
  assert.ok(f.messages.some(({ message }) => message.includes(`0 file(s) copied into the editor's private state; ${Object.keys(storeFiles).length} copied already`)),
    JSON.stringify(f.messages));
  await assertCopied(f, { removed: true });
});

test("a private copy is never replaced, and a link where a store should be is never followed: each is named, never its value, and refuses the removal", async t => {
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

  assert.equal(await stateUpgrades.convertFormerStoresAtStart({ systemRoot: f.systemRoot, report: f.report }), "converted");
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
  // The command's removal refuses each of them, check and apply alike, before anything is removed or recorded.
  const ledger = await readFile(f.ledgerPath, "utf8");
  const refused = error => error.message.includes("ai-connections/codex/deepseek/connection.json: differs from its copy") &&
    error.message.includes("projects/gamma/env: a link or another kind of file") &&
    error.message.includes("colleague/elsewhere: a link or another kind of file") && !/fixture-only/u.test(error.message);
  await assert.rejects(stateUpgrades.runStateUpgrades({ systemRoot: f.systemRoot, report: f.report }), refused);
  await assert.rejects(stateUpgrades.runStateUpgrades({ systemRoot: f.systemRoot, apply: true, report: f.report }), refused);
  assert.equal(await readFile(f.ledgerPath, "utf8"), ledger);
  for (const [relative, contents] of Object.entries(storeFiles)) {
    assert.equal(await readFile(path.join(f.systemRoot, relative), "utf8"), contents, relative);
  }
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
  assert.deepEqual(result.applied, ["20261130-chat-history-revisions", MOVE_ID, REMOVAL_ID]);
  assert.deepEqual(runs.map(({ apply }) => apply), [false, true]);
  for (const { backupRoot, earlier } of runs) {
    assert.equal(backupRoot, f.privatePath("upgrades/backups/20261130-chat-history-revisions"));
    assert.equal(earlier, `${SECRET}-backup`, "the earlier backups are in the private state before the upgrade runs");
  }
  await assertCopied(f, { removed: true });
});

test("an old copy that is not verified refuses the removal, check and apply, naming each and never its value; an archive the archiver has not moved in is left to it", async t => {
  const f = await stateBeforeTheMove(t);
  // The release before copied the stores and recorded its upgrade.
  assert.equal(await stateUpgrades.convertFormerStoresAtStart({ systemRoot: f.systemRoot, report: f.report }), "converted");
  const ledger = JSON.parse(await readFile(f.ledgerPath, "utf8"));
  ledger.applied.push({ id: MOVE_ID, completedAt: new Date().toISOString() });
  await writeFile(f.ledgerPath, JSON.stringify(ledger));
  // Since then: a key changed where an older release put back kept it, a file a session planted, a link, a private
  // transcript the person changed whose old copy is still the one copied (verified: it goes), and an archive finished
  // where it is built, which the archiver moves in itself.
  await writeFile(path.join(f.systemRoot, "ai-connections/codex/deepseek/connection.json"), JSON.stringify({ apiKey: `${SECRET}-changed` }));
  await put(f.systemRoot, { "projects/beta/env/user-values.json": JSON.stringify({ value: `${SECRET}-planted` }) });
  await symlink(path.join(f.root, "outside"), path.join(f.systemRoot, "colleague/elsewhere"));
  await writeFile(f.privatePath("colleague/NDI/conversation.json"), "{}");
  const building = {
    "project-archives/gamma/20261202T100000000Z-gamma/manifest.json": JSON.stringify({ slug: "gamma" }),
    "project-archives/gamma/20261202T100000000Z-gamma/lifecycle.json": JSON.stringify({ kind: "vibe64.project-archive-lifecycle",
      slug: "gamma", steps: { "resources-removed": true, "source-removed": true, "state-removal-started": true } }),
    "project-archives/gamma/20261202T100000000Z-gamma/runtime-state.tgz": `${SECRET}-gamma`
  };
  await put(f.systemRoot, building);
  const before = await Promise.all(Object.keys(storeFiles).map(relative => readFile(path.join(f.systemRoot, relative), "utf8")));
  const refused = error => error.message.includes("ai-connections/codex/deepseek/connection.json: changed since it was copied") &&
    error.message.includes("projects/beta/env/user-values.json: never copied into the editor's private state") &&
    error.message.includes("colleague/elsewhere: a link or another kind of file") &&
    !error.message.includes("colleague/NDI/conversation.json") && !error.message.includes("gamma") && !error.message.includes(SECRET);
  await assert.rejects(stateUpgrades.runStateUpgrades({ systemRoot: f.systemRoot, report: f.report }), refused);
  await assert.rejects(stateUpgrades.runStateUpgrades({ systemRoot: f.systemRoot, apply: true, report: f.report }), refused);
  assert.deepEqual(await Promise.all(Object.keys(storeFiles).map(relative => readFile(path.join(f.systemRoot, relative), "utf8"))), before,
    "nothing is removed");
  // Inspected and settled by hand, the next apply removes them all, and leaves the archive being moved to the archiver.
  await rm(path.join(f.systemRoot, "ai-connections/codex/deepseek/connection.json"));
  await rm(path.join(f.systemRoot, "projects/beta"), { recursive: true });
  await rm(path.join(f.systemRoot, "colleague/elsewhere"));
  assert.deepEqual((await stateUpgrades.runStateUpgrades({ systemRoot: f.systemRoot, apply: true, report: f.report })).applied, [REMOVAL_ID]);
  for (const relative of Object.keys(storeFiles)) assert.equal(await exists(path.join(f.systemRoot, relative)), false, relative);
  for (const [relative, contents] of Object.entries(building)) {
    assert.equal(await readFile(path.join(f.systemRoot, relative), "utf8"), contents, relative);
  }
  assert.ok(f.messages.some(({ message }) => message.includes("3 finished project archive file(s) not moved into the private state yet are left to the archiver")),
    JSON.stringify(f.messages));
  assert.equal(await readFile(f.privatePath("colleague/NDI/conversation.json"), "utf8"), "{}", "a private copy is never changed");
  assert.doesNotMatch(JSON.stringify(f.messages), new RegExp(SECRET, "u"), "no value is ever reported");
});
