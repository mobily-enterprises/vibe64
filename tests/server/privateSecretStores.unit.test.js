import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmod, link, lstat, mkdir, mkdtemp, readFile, readdir, realpath, rm, rmdir, stat, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import * as stateUpgrades from "../../packages/vibe64-core/src/server/stateUpgrades.js";
import { onAnotherFilesystem, onAnotherMount } from "./mountStubs.js";

// The stores that may hold secrets live in the editor's private state (editor-private below the state root), which
// every session, agent and Preview has hidden. The numbered upgrade 20261201-private-secret-stores moves each there by
// rename on the same filesystem, never by copy: a store that is its own folder (the upgrades' backups, each finished
// archive bundle) in one rename; a store whose files sit beside what stays (AI keys, Env values, Colleague transcripts)
// gathered once, file by file, into a fixed-name folder in the private state that is renamed into place whole, so each
// store is there complete or not at all. Nothing is read, hashed or copied, and no old copy is kept. On state release
// 20's copy reached, 20261202-former-secret-stores-removed deletes the old copies it recorded, unread.
const MOVE_ID = "20261201-private-secret-stores";
const REMOVAL_ID = "20261202-former-secret-stores-removed";
const TRANSCRIPTS_ID = "20261203-archived-learn-transcripts";
const VALUES_ID = "20261203-session-secret-values";
const PUBLISHING_ID = "20261203-publishing-private-store";
const RECORDS_ID = "20261203-trusted-records";
const REVIEW_ONLY_ID = "20261205-plan-review-only";
const NEVER_WAIT_ID = "20261211-requests-never-wait";
const PLAN_ON_FLAG_ID = "20261215-plan-on-flag";
const PASS_LEDGERS_ID = "20261224-pass-ledgers";
const SESSION_RENEWAL_RECORDS_ID = "20261224-session-renewal-records";
const SESSION_REPOSITORY_RECORDS_ID = "20261224-session-repository-records";
const HELPER_OWNERS_ID = "20261224-helper-owners";
const SESSION_REPOSITORY_AUTHORITY_ID = "20261224-session-repository-authority";
const REPOSITORY_WORKFLOW_PRIVATE_ID = "20261224-repository-workflow-private";
const PLANNED_RESTARTS_PRIVATE_ID = "20261224-planned-restarts-private";
const LEARNER_RECORDS_PRIVATE_ID = "20261224-learner-records-private";
const ASSISTANT_SETTINGS_PRIVATE_ID = "20261224-assistant-settings-private";
const SESSION_CREATORS_ID = "20261224-session-creators";
const PROJECT_RECORDS_PRIVATE_ID = "20261224-project-records-private";
const CRASH_RECORDS_PRIVATE_ID = "20261224-crash-records-private";
const PERSONAL_PROFILE_PRIVATE_ID = "20261224-personal-profile-private";
const PROMPT_HINTS_PRIVATE_ID = "20261224-prompt-hints-private";
const HELPER_OWNERS_OTHER_KINDS_ID = "20261225-helper-owners-other-kinds";
const PASS_LEDGERS_PRIVATE_ID = "20261225-pass-ledgers-private";
const PASS_RUNS_ID = "20261226-pass-runs";
const COLLEAGUE_ARCHIVED_CHATS_ID = "20261227-colleague-archived-chats";
const PASS_AND_CHECK_RECORDS_ID = "20261228-pass-and-check-records";
// The upgrades from the stores' move on, in order: the one place that lists them (stateBeforeTheMove asserts it is the
// ledger's tail), so a later numbered upgrade is added here and nowhere else.
const FROM_MOVE = [MOVE_ID, REMOVAL_ID, TRANSCRIPTS_ID, VALUES_ID, PUBLISHING_ID, RECORDS_ID, REVIEW_ONLY_ID, NEVER_WAIT_ID, PLAN_ON_FLAG_ID, PASS_LEDGERS_ID,
  SESSION_RENEWAL_RECORDS_ID, SESSION_REPOSITORY_RECORDS_ID, HELPER_OWNERS_ID, SESSION_REPOSITORY_AUTHORITY_ID, REPOSITORY_WORKFLOW_PRIVATE_ID,
  PLANNED_RESTARTS_PRIVATE_ID, LEARNER_RECORDS_PRIVATE_ID, ASSISTANT_SETTINGS_PRIVATE_ID, SESSION_CREATORS_ID, PROJECT_RECORDS_PRIVATE_ID,
  CRASH_RECORDS_PRIVATE_ID, PERSONAL_PROFILE_PRIVATE_ID, PROMPT_HINTS_PRIVATE_ID, HELPER_OWNERS_OTHER_KINDS_ID, PASS_LEDGERS_PRIVATE_ID, PASS_RUNS_ID, COLLEAGUE_ARCHIVED_CHATS_ID, PASS_AND_CHECK_RECORDS_ID];
const FROM_REMOVAL = FROM_MOVE.slice(1);
const REVISIONS_ID = "20261130-chat-history-revisions";
const SECRET = "fixture-only-secret-value";
// The sessions' given values' move and the requests that never wait, which follow, have their owners run against real
// session records in sessionSecretsUpgrade.unit.test.js and requestsNeverWaitUpgrade.unit.test.js.
const runUpgrades = options => stateUpgrades.runStateUpgrades({ moveSessionSecretValues: async () => {},
  upgradeRequestsNeverWait: async () => {}, upgradePlanOnFlag: async () => {}, upgradePassAndCheckRecords: async () => {}, moveColleagueArchivedChats: async () => {}, ...options });
const BUNDLE = "project-archives/alpha/20261101T100000000Z-alpha";

const storeFiles = {
  "ai-connections/connections.json": JSON.stringify({ version: 1, providers: { deepseek: { apiKey: `${SECRET}-opencode` } } }),
  "ai-connections/codex/deepseek/connection.json": JSON.stringify({ apiKey: `${SECRET}-codex` }),
  "ai-connections/claude/zai/connection.json": JSON.stringify({ apiKey: `${SECRET}-claude` }),
  "projects/alpha/env/user-values.json": JSON.stringify({ version: 1, environments: { dev: { API_KEY: { value: `${SECRET}-env` } } } }),
  "colleague/NDI/conversation.json": JSON.stringify({ schemaVersion: 3, conversationLog: [{ text: `${SECRET}-colleague` }] }),
  "colleague/NDI/learn/lobby.json": JSON.stringify({ schemaVersion: 3, conversationLog: [{ text: `${SECRET}-learn` }] }),
  "upgrades/backups/20261006-colleague-conversation-history/NDI/conversation.json": `${SECRET}-backup`,
  [`${BUNDLE}/manifest.json`]: JSON.stringify({ slug: "alpha" }),
  [`${BUNDLE}/lifecycle.json`]: JSON.stringify({ kind: "vibe64.project-archive-lifecycle", slug: "alpha",
    steps: { "resources-removed": true, "source-removed": true, "state-removal-started": true, "state-removed": true } }),
  [`${BUNDLE}/runtime-state.tgz`]: `${SECRET}-archive`,
  [`${BUNDLE}/databases/app.sql.gz`]: `${SECRET}-dump`,
  // From before the lifecycle journal: a bundle with its manifest is finished.
  "project-archives/old/20261001T100000000Z-old/manifest.json": JSON.stringify({ slug: "old" }),
  "project-archives/old/20261001T100000000Z-old/source.tgz": `${SECRET}-old-archive`
};
// Beside the stores, and never moved: what the engines run with, what holds no secret, and an archive still being built.
// (ai-connections/routing.json stayed too, until 20261203-trusted-records, which moves it into the private state.)
const otherFiles = {
  "ai-connections/codex/deepseek/home/.codex/config.toml": "engine runtime copy",
  "ai-connections/codex/deepseek/auth/codex/status.json": JSON.stringify({ connected: true }),
  "projects/alpha/env/other.json": "{}",
  "projects/alpha/sessions/one/record.json": "{}",
  "colleague/NDI/colleague_0123456789abcdef0123456789abcdef/native.jsonl": "engine history",
  "colleague/NDI/learn/lobby/colleague_0123456789abcdef0123456789abcdef/native.jsonl": "engine history",
  "project-archives/beta/20261102T100000000Z-beta/lifecycle.json": JSON.stringify({ kind: "vibe64.project-archive-lifecycle", slug: "beta",
    steps: { "source-archived": true } }),
  "project-archives/beta/20261102T100000000Z-beta/source.tgz": "being built"
};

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
async function stateBeforeTheMove(t, { pending = 0, files = { ...storeFiles, ...otherFiles } } = {}) {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-private-stores-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const systemRoot = path.join(root, "state");
  await stateUpgrades.recordStateUpgradeBaseline({ systemRoot, report() {} });
  const ledgerPath = path.join(systemRoot, "editor-private/upgrades/applied.json");
  const ledger = JSON.parse(await readFile(ledgerPath, "utf8"));
  const at = ledger.applied.findIndex(entry => entry.id === MOVE_ID);
  assert.deepEqual(ledger.applied.slice(at).map(entry => entry.id), [...FROM_MOVE],
    "the stores' move is followed only by the removal of release 20's old copies, the archived Learn transcripts' move, the " +
    "sessions' given values' move, the publishing store's move, the session trusted records' move, the plans' Review-only " +
    "step, requests that never wait and plans on until paused");
  const ids = ledger.applied.map(entry => entry.id);
  ledger.applied = ledger.applied.slice(0, at - pending);
  await writeFile(ledgerPath, JSON.stringify(ledger));
  await put(systemRoot, files);
  const messages = [];
  return {
    root,
    systemRoot,
    ledgerPath,
    messages,
    release19Ids: ids.slice(0, at),
    report: (level, message) => messages.push({ level, message }),
    privatePath: relative => path.join(systemRoot, "editor-private", relative),
    statePath: relative => path.join(systemRoot, relative),
    readLedger: async () => JSON.parse(await readFile(ledgerPath, "utf8"))
  };
}

/** Each store file's inode where it is now: a rename keeps it, a copy never does. */
async function inodes(f, files = storeFiles) {
  return Object.fromEntries(await Promise.all(Object.keys(files).map(async relative => [relative, (await lstat(f.statePath(relative))).ino])));
}

/** Every store's file is in the private state, the same file (its inode) it was, with the editor's modes. */
async function assertMoved(f, before, files = storeFiles) {
  for (const [relative, contents] of Object.entries(files)) {
    const info = await lstat(f.privatePath(relative));
    assert.equal(info.ino, before[relative], `${relative} was renamed, not copied`);
    assert.equal(info.mode & 0o777, 0o600, relative);
    assert.equal(await readFile(f.privatePath(relative), "utf8"), contents, relative);
    assert.equal(await exists(f.statePath(relative)), false, `${relative} left the old place`);
  }
  for (const [relative, contents] of Object.entries(otherFiles)) {
    assert.equal(await exists(f.privatePath(relative)), false, relative);
    assert.equal(await readFile(f.statePath(relative), "utf8"), contents, relative);
  }
  for (const folder of ["ai-connections", "ai-connections/codex", "projects", "projects/alpha/env", "colleague/NDI/learn",
    "upgrades/backups", "project-archives/alpha", BUNDLE, `${BUNDLE}/databases`]) {
    assert.equal((await stat(f.privatePath(folder))).mode & 0o777, 0o700, folder);
  }
  const left = (await readdir(f.privatePath(""))).filter(name => name.endsWith("-gathering") || name === "converted-stores.json");
  assert.deepEqual(left, [], "no gathering folder and no record is left");
  assert.doesNotMatch(JSON.stringify(f.messages), new RegExp(SECRET, "u"), "no value is ever reported");
}

/** Whether release 19 starts on the ledger: its readLedger's check, word for word (stateUpgrades.js at f564a1692). */
function release19Accepts(ledger, knownIds) {
  return !(ledger?.version !== 1 || !Array.isArray(ledger.applied) || ledger.applied.length > knownIds.length ||
    ledger.applied.some((entry, index) => entry?.id !== knownIds[index] ||
      typeof entry?.completedAt !== "string" || !Number.isFinite(Date.parse(entry.completedAt))));
}

test("the check moves nothing; the apply renames every store into the private state, whole or gathered, reading and copying nothing", async t => {
  const f = await stateBeforeTheMove(t);
  const before = await inodes(f);
  // Unreadable files still move: the move never reads one.
  await chmod(f.statePath("ai-connections/claude/zai/connection.json"), 0o000);
  await chmod(f.statePath(`${BUNDLE}/runtime-state.tgz`), 0o000);
  assert.deepEqual((await runUpgrades({ systemRoot: f.systemRoot, report: f.report })).pending, [...FROM_MOVE]);
  assert.deepEqual((await readdir(f.privatePath(""))).sort(), ["upgrades"]);
  assert.deepEqual(await inodes(f), before);
  const checked = f.messages.map(({ message }) => message).join("\n");
  for (const line of ["3 AI connection key file(s) to move", "1 Development Env value file(s) to move", "2 Colleague transcript(s) to move",
    "1 state upgrade backups folder(s) to move", "2 finished project archive(s) to move"]) {
    assert.ok(checked.includes(line), `${line}\n${checked}`);
  }

  assert.deepEqual((await runUpgrades({ systemRoot: f.systemRoot, apply: true, report: f.report })).applied,
    [...FROM_MOVE]);
  await assertMoved(f, before);
  assert.ok(f.messages.some(({ message }) => message === `${MOVE_ID}: 9 item(s) moved into the editor's private state by rename; nothing was copied.`),
    JSON.stringify(f.messages));
  assert.ok(f.messages.some(({ message }) => message.startsWith(`${REMOVAL_ID}: 0 old file(s)`)), JSON.stringify(f.messages));
  // The folders only a store held go; never an engine's home, a Colleague thread's folder, a folder holding anything
  // else, or where an archive is built.
  for (const emptied of ["upgrades", "project-archives/alpha", "project-archives/old"]) {
    assert.equal(await exists(f.statePath(emptied)), false, emptied);
  }
  for (const kept of ["project-archives/beta", "projects/alpha/env", "ai-connections/codex/deepseek/home", "colleague/NDI/learn/lobby"]) {
    assert.equal(await exists(f.statePath(kept)), true, kept);
  }
  // The ledger is a whole one, which release 19 refuses (it knows neither upgrade).
  const ledger = await f.readLedger();
  assert.deepEqual(ledger.applied.slice(-FROM_MOVE.length).map(entry => entry.id), FROM_MOVE);
  assert.equal(release19Accepts(ledger, f.release19Ids), false);
  // Once recorded, nothing moves again: a file that turns up in the old place since stays there, never taken in.
  await put(f.systemRoot, { "ai-connections/codex/deepseek/connection.json": JSON.stringify({ apiKey: "planted" }) });
  assert.equal(await stateUpgrades.convertFormerStoresAtStart({ systemRoot: f.systemRoot, report: f.report }), "moved");
  assert.deepEqual((await runUpgrades({ systemRoot: f.systemRoot, apply: true, report: f.report })).applied, []);
  assert.equal(await readFile(f.privatePath("ai-connections/codex/deepseek/connection.json"), "utf8"), storeFiles["ai-connections/codex/deepseek/connection.json"]);
});

test("an upgrade before the move keeps its backups where its time kept them, and the move takes them in with the folder", async t => {
  const f = await stateBeforeTheMove(t, { pending: 1 });
  const before = await inodes(f);
  const runs = [];
  const result = await runUpgrades({
    systemRoot: f.systemRoot,
    apply: true,
    report: f.report,
    upgradeChatHistoryRevisions: async ({ backupRoot, apply }) => {
      runs.push({ apply, backupRoot, earlier: await readFile(path.join(path.dirname(backupRoot),
        "20261006-colleague-conversation-history/NDI/conversation.json"), "utf8") });
      if (apply) await put(f.systemRoot, { [`upgrades/backups/${REVISIONS_ID}/manifest.json`]: "{}" });
    }
  });
  assert.deepEqual(result.applied, [REVISIONS_ID, ...FROM_MOVE]);
  assert.deepEqual(runs.map(({ apply }) => apply), [false, true]);
  for (const { backupRoot, earlier } of runs) {
    assert.equal(backupRoot, f.statePath(`upgrades/backups/${REVISIONS_ID}`));
    assert.equal(earlier, `${SECRET}-backup`);
  }
  await assertMoved(f, before);
  assert.equal(await readFile(f.privatePath(`upgrades/backups/${REVISIONS_ID}/manifest.json`), "utf8"), "{}");
});

// Its check found no backups folder, so the apply's reuse of the check's plan has nothing of it to compare: the backups
// an earlier upgrade of the same apply writes there still move, never left where every session reads them.
test("backups an upgrade before the move writes in the same apply, where its check found no backups folder, move with the stores", async t => {
  const files = Object.fromEntries(Object.entries({ ...storeFiles, ...otherFiles }).filter(([relative]) => !relative.startsWith("upgrades/")));
  const f = await stateBeforeTheMove(t, { pending: 1, files });
  const result = await runUpgrades({ systemRoot: f.systemRoot, apply: true, report: f.report,
    upgradeChatHistoryRevisions: async ({ apply }) => {
      if (apply) await put(f.systemRoot, { [`upgrades/backups/${REVISIONS_ID}/manifest.json`]: "{}" });
    } });
  assert.deepEqual(result.applied.slice(0, 3), [REVISIONS_ID, MOVE_ID, REMOVAL_ID]);
  assert.equal(await readFile(f.privatePath(`upgrades/backups/${REVISIONS_ID}/manifest.json`), "utf8"), "{}");
  assert.equal(await exists(f.statePath("upgrades")), false, "no backup is left where every session reads it");
});

test("the editor's start moves the stores of state that waits for the move alone, records it, and leaves earlier pending upgrades to the command", async t => {
  const earlier = await stateBeforeTheMove(t, { pending: 1 });
  assert.equal(await stateUpgrades.convertFormerStoresAtStart({ systemRoot: earlier.systemRoot, report: earlier.report }), "pending");
  assert.equal(await exists(earlier.privatePath("ai-connections")), false);

  const f = await stateBeforeTheMove(t);
  const before = await inodes(f);
  assert.equal(await stateUpgrades.convertFormerStoresAtStart({ systemRoot: f.systemRoot, report: f.report }), "converted");
  assert.deepEqual((await f.readLedger()).applied.at(-1).id, MOVE_ID, "the start records the move as the command would");
  // The command then has only the removal of release 20's old copies left, which finds none.
  assert.deepEqual((await runUpgrades({ systemRoot: f.systemRoot, apply: true, report: f.report })).applied, [...FROM_REMOVAL]);
  await assertMoved(f, before);
});

test("a link, a special file or a file with another name where a store moves is refused, naming each and never its value; a link where a folder would be is left, unread", async t => {
  const f = await stateBeforeTheMove(t);
  // Each is refused: a second name for a key (a session holding it would reach it once moved), a link and a FIFO in
  // a folder that moves whole.
  await link(f.statePath("ai-connections/codex/deepseek/connection.json"), path.join(f.root, "second-name"));
  await symlink(path.join(f.root, "outside"), f.statePath("upgrades/backups/20261006-colleague-conversation-history/elsewhere"));
  execFileSync("mkfifo", [f.statePath(`${BUNDLE}/pipe`)]);
  // Left where it is and named: a link where a project's env folder or a Colleague owner's folder would be.
  const outside = path.join(f.root, "outside");
  await mkdir(path.join(outside, "env"), { recursive: true });
  await writeFile(path.join(outside, "env/user-values.json"), JSON.stringify({ value: `${SECRET}-outside` }));
  await mkdir(f.statePath("projects/gamma"), { recursive: true });
  await symlink(path.join(outside, "env"), f.statePath("projects/gamma/env"));
  await symlink(outside, f.statePath("colleague/elsewhere"));
  const ledger = await readFile(f.ledgerPath, "utf8");
  const before = await inodes(f);
  const refused = error => (error.cause ?? error).code === "vibe64_private_stores_refused" &&
    error.message.includes("ai-connections/codex/deepseek/connection.json: has another name") &&
    error.message.includes("upgrades/backups/20261006-colleague-conversation-history/elsewhere: a link") &&
    error.message.includes(`${BUNDLE}/pipe: not a plain file or folder`) &&
    !error.message.includes("projects/gamma") && !/fixture-only/u.test(error.message);
  await assert.rejects(runUpgrades({ systemRoot: f.systemRoot, report: f.report }), refused);
  await assert.rejects(runUpgrades({ systemRoot: f.systemRoot, apply: true, report: f.report }), refused);
  assert.equal(await readFile(f.ledgerPath, "utf8"), ledger, "a refused check records nothing: the release before still starts");
  assert.deepEqual(await inodes(f), before);
  assert.deepEqual((await readdir(f.privatePath(""))).sort(), ["upgrades"]);

  await rm(path.join(f.root, "second-name"));
  await rm(f.statePath("upgrades/backups/20261006-colleague-conversation-history/elsewhere"));
  await rm(f.statePath(`${BUNDLE}/pipe`));
  assert.deepEqual((await runUpgrades({ systemRoot: f.systemRoot, apply: true, report: f.report })).applied, [...FROM_MOVE]);
  await assertMoved(f, before);
  assert.equal(await exists(f.privatePath("projects/gamma")), false);
  assert.equal(await exists(f.privatePath("colleague/elsewhere")), false);
  const warnings = f.messages.filter(({ level }) => level === "warning").map(({ message }) => message).join("\n");
  assert.match(warnings, /projects\/gamma\/env is a link or another kind of file/u);
  assert.match(warnings, /colleague\/elsewhere is a link or another kind of file/u);
  assert.doesNotMatch(JSON.stringify(f.messages), /fixture-only/u, "no value is ever reported");
});

test("an apply stopped after any step leaves each store whole or not moved, no earlier release starts on it, and the next apply finishes it", async t => {
  // Count the steps of one whole apply first.
  const counted = await stateBeforeTheMove(t);
  const steps = [];
  await runUpgrades({ systemRoot: counted.systemRoot, apply: true, report() {},
    privateStoresStep: async step => { steps.push(step); } });
  // The move's own steps: each rename, and its record of a move begun; the removal's come after the move is recorded.
  const moveSteps = steps.filter(step => !step.startsWith("removal"));
  assert.ok(moveSteps.length >= 12, steps.join("\n"));
  const stores = { "ai-connections": ["ai-connections/connections.json", "ai-connections/codex/deepseek/connection.json",
    "ai-connections/claude/zai/connection.json"], projects: ["projects/alpha/env/user-values.json"],
  colleague: ["colleague/NDI/conversation.json", "colleague/NDI/learn/lobby.json"] };
  for (let stop = 1; stop <= moveSteps.length; stop += 1) {
    const f = await stateBeforeTheMove(t);
    const before = await inodes(f);
    let count = 0;
    await assert.rejects(runUpgrades({ systemRoot: f.systemRoot, apply: true, report() {},
      privateStoresStep: async () => {
        if (++count === stop) throw new Error(`stopped after step ${stop}`);
      } }), new RegExp(`stopped after step ${stop}`, "u"));
    // A gathered store is in its private folder whole, or not at all.
    for (const [folder, files] of Object.entries(stores)) {
      if (await exists(f.privatePath(folder))) {
        for (const relative of files) assert.ok(await exists(f.privatePath(relative)), `${moveSteps[stop - 1]}: ${relative}`);
      }
    }
    const ledger = await f.readLedger();
    assert.equal(ledger.applied.at(-1).id, MOVE_ID, moveSteps[stop - 1]);
    assert.equal(Object.hasOwn(ledger.applied.at(-1), "completedAt"), false, "begun, not completed");
    assert.equal(release19Accepts(ledger, f.release19Ids), false, `${moveSteps[stop - 1]}: release 19 refuses`);
    assert.deepEqual((await runUpgrades({ systemRoot: f.systemRoot, apply: true, report: f.report })).applied,
      [...FROM_MOVE], moveSteps[stop - 1]);
    await assertMoved(f, before);
  }
});

test("an apply stopped after the move is recorded leaves state no earlier release starts on, and the next apply has only the removal left", async t => {
  const f = await stateBeforeTheMove(t);
  const before = await inodes(f);
  await assert.rejects(runUpgrades({ systemRoot: f.systemRoot, apply: true, report() {},
    privateStoresStep: async step => {
      if (step.startsWith("removal")) throw new Error("stopped after the move was recorded");
    } }), /stopped after the move was recorded/u);
  const ledger = await f.readLedger();
  assert.deepEqual(ledger.applied.slice(-2).map(entry => [entry.id, Object.hasOwn(entry, "completedAt")]), [[MOVE_ID, true], [REMOVAL_ID, false]]);
  assert.equal(release19Accepts(ledger, f.release19Ids), false);
  assert.deepEqual((await runUpgrades({ systemRoot: f.systemRoot, apply: true, report: f.report })).applied, [...FROM_REMOVAL]);
  await assertMoved(f, before);
});

test("what release 20's copy left part way, with no record of every store, is deleted, only what fits the copy's shape, and the stores move", async t => {
  const f = await stateBeforeTheMove(t);
  // Release 20's apply was stopped while copying: copies of some files, a temporary file, a partial record of the
  // backups it copied first, and a copy of a key the person removed since, under release 19.
  await put(f.systemRoot, {
    "editor-private/upgrades/backups/20261006-colleague-conversation-history/NDI/conversation.json": `${SECRET}-backup`,
    "editor-private/upgrades/backups/20261001-pruned-since/file.json": "{}",
    "editor-private/ai-connections/connections.json": "stale copy",
    "editor-private/ai-connections/gemini/key/connection.json": "a key removed since",
    "editor-private/ai-connections/.vibe64-write-0b9f2a2e-5c1d-4f7e-8a3b-1c2d3e4f5a6b.tmp": "half",
    [`editor-private/${BUNDLE}/manifest.json`]: "copied first",
    "editor-private/converted-stores.json": JSON.stringify({ version: 1, copied: {} })
  });
  const before = await inodes(f);
  assert.deepEqual((await runUpgrades({ systemRoot: f.systemRoot, apply: true, report: f.report })).applied, [...FROM_MOVE]);
  await assertMoved(f, before);
  for (const gone of ["upgrades/backups/20261001-pruned-since", "ai-connections/gemini"]) {
    assert.equal(await exists(f.privatePath(gone)), false, gone);
  }
  assert.ok(f.messages.some(({ message }) => message.includes("Deleted what release 20's copy left part way")), JSON.stringify(f.messages));
});

test("anything beside release 20's partial copy that is not of its shape is refused, naming each, and nothing is deleted", async t => {
  const f = await stateBeforeTheMove(t);
  await put(f.systemRoot, {
    "editor-private/ai-connections/connections.json": "stale copy",
    "editor-private/ai-connections/notes.txt": "not a copy",
    "editor-private/colleague/NDI/learn/lobby/native.jsonl": "not a copy"
  });
  await symlink(path.join(f.root, "outside"), f.privatePath("ai-connections/codex"));
  const refused = error => (error.cause ?? error).code === "vibe64_private_stores_refused" &&
    error.message.includes("editor-private/ai-connections/notes.txt") &&
    error.message.includes("editor-private/colleague/NDI/learn/lobby/native.jsonl") &&
    error.message.includes("editor-private/ai-connections/codex: a link") && !error.message.includes("connections.json");
  await assert.rejects(runUpgrades({ systemRoot: f.systemRoot, report: f.report }), refused);
  await assert.rejects(runUpgrades({ systemRoot: f.systemRoot, apply: true, report: f.report }), refused);
  assert.equal(await readFile(f.privatePath("ai-connections/connections.json"), "utf8"), "stale copy");
  assert.equal(await readFile(f.privatePath("ai-connections/notes.txt"), "utf8"), "not a copy");
});

// A bundle release 20's archiver moved entry by entry, manifest first, and stopped: its built half below the state root
// holds the rest, its finished lifecycle journal last.
const PART_WAY = "gamma/20261202T100000000Z-gamma";
const partWayFiles = {
  [`editor-private/project-archives/${PART_WAY}/manifest.json`]: "{}",
  [`editor-private/project-archives/${PART_WAY}/private-state/k2/env/user-values.json`]: `${SECRET}-gamma`,
  [`project-archives/${PART_WAY}/source.tgz`]: "source",
  [`project-archives/${PART_WAY}/lifecycle.json`]: JSON.stringify({ kind: "vibe64.project-archive-lifecycle", slug: "gamma",
    steps: { "resources-removed": true, "source-removed": true, "state-removal-started": true, "state-removed": true } })
};

/** State release 20's copy reached: private copies, its record of every store, and its upgrade in the ledger. */
async function stateRelease20Copied(t) {
  const f = await stateBeforeTheMove(t);
  const copied = {};
  for (const [relative, contents] of Object.entries(storeFiles)) {
    await put(f.systemRoot, { [`editor-private/${relative}`]: contents });
    copied[relative] = "0".repeat(64);
  }
  await writeFile(f.privatePath("converted-stores.json"), JSON.stringify({ version: 1, copied, allStores: true }));
  const ledger = await f.readLedger();
  ledger.applied.push({ id: MOVE_ID, completedAt: new Date().toISOString() });
  await writeFile(f.ledgerPath, JSON.stringify(ledger));
  return f;
}

test("on state release 20 copied, the removal deletes each old copy its record names, unread, keeps every private copy, and leaves what it never copied", async t => {
  const f = await stateRelease20Copied(t);
  const privateBefore = await Promise.all(Object.keys(storeFiles).map(async relative => (await lstat(f.privatePath(relative))).ino));
  // Unreadable and changed since: deleted all the same, never read.
  await chmod(f.statePath("ai-connections/codex/deepseek/connection.json"), 0o000);
  await writeFile(f.statePath("colleague/NDI/conversation.json"), "changed in the old place since");
  // Never copied: planted since, and an archive finished since, which release 20's archiver moves in itself.
  await put(f.systemRoot, {
    "projects/beta/env/user-values.json": JSON.stringify({ value: `${SECRET}-planted` }),
    "project-archives/gamma/20261202T100000000Z-gamma/lifecycle.json": JSON.stringify({ kind: "vibe64.project-archive-lifecycle",
      slug: "gamma", steps: { "resources-removed": true, "source-removed": true, "state-removal-started": true } })
  });
  assert.deepEqual((await runUpgrades({ systemRoot: f.systemRoot, report: f.report })).pending, [...FROM_REMOVAL]);
  assert.ok(await exists(f.statePath("ai-connections/codex/deepseek/connection.json")), "the check deletes nothing");
  assert.deepEqual((await runUpgrades({ systemRoot: f.systemRoot, apply: true, report: f.report })).applied, [...FROM_REMOVAL]);
  for (const relative of Object.keys(storeFiles)) assert.equal(await exists(f.statePath(relative)), false, relative);
  assert.deepEqual(await Promise.all(Object.keys(storeFiles).map(async relative => (await lstat(f.privatePath(relative))).ino)), privateBefore);
  for (const kept of ["projects/beta/env/user-values.json", "project-archives/gamma/20261202T100000000Z-gamma/lifecycle.json",
    ...Object.keys(otherFiles)]) {
    assert.ok(await exists(f.statePath(kept)), kept);
  }
  for (const emptied of ["upgrades", "project-archives/alpha", "project-archives/old"]) {
    assert.equal(await exists(f.statePath(emptied)), false, emptied);
  }
  assert.equal(await exists(f.privatePath("converted-stores.json")), false);
  assert.ok(f.messages.some(({ message }) => message === `${REMOVAL_ID}: ${Object.keys(storeFiles).length} old file(s) release 20 copied deleted from below the state root, unread.`),
    JSON.stringify(f.messages));
  assert.doesNotMatch(JSON.stringify(f.messages), new RegExp(SECRET, "u"));
});

test("on state release 20 copied, the removal gathers once what its archiver left part way: a bundle's private state kept apart while it is built, and a bundle moved part way", async t => {
  const f = await stateRelease20Copied(t);
  const building = "beta/20261102T100000000Z-beta";
  await put(f.systemRoot, {
    // Release 20 kept a bundle's private state in its private bundle while it is built.
    [`editor-private/project-archives/${building}/private-state/k1/env/user-values.json`]: `${SECRET}-building`,
    ...partWayFiles
  });
  const values = (await lstat(f.privatePath(`project-archives/${building}/private-state/k1/env/user-values.json`))).ino;
  const source = (await lstat(f.statePath(`project-archives/${PART_WAY}/source.tgz`))).ino;
  assert.deepEqual((await runUpgrades({ systemRoot: f.systemRoot, apply: true, report: f.report })).applied, [...FROM_REMOVAL]);
  // The finished store holds finished bundles alone.
  assert.equal(await exists(f.privatePath(`project-archives/${building}`)), false);
  assert.equal((await lstat(f.privatePath(`project-archives-building/${building}.private-state/k1/env/user-values.json`))).ino, values);
  assert.ok(await exists(f.statePath(`project-archives/${building}/source.tgz`)), "a bundle being built stays where it is built");
  assert.deepEqual((await readdir(f.privatePath(`project-archives/${PART_WAY}`))).sort(), ["lifecycle.json", "manifest.json", "private-state", "source.tgz"]);
  assert.equal((await lstat(f.privatePath(`project-archives/${PART_WAY}/source.tgz`))).ino, source);
  assert.equal(await exists(f.statePath(`project-archives/${PART_WAY}`)), false);
  assert.equal(await exists(f.privatePath(`project-archives-building/${PART_WAY}`)), false);
});

/** What a refused check of the removal leaves: no old copy deleted, nothing recorded begun, both halves where they were. */
async function assertUnchanged(f, ledger) {
  assert.equal(await readFile(f.ledgerPath, "utf8"), ledger, "nothing is recorded begun: the release before still starts");
  for (const relative of Object.keys(storeFiles)) assert.ok(await exists(f.statePath(relative)), `${relative}: no old copy is deleted`);
  assert.deepEqual((await readdir(f.statePath(`project-archives/${PART_WAY}`))).sort(), ["lifecycle.json", "source.tgz"]);
  assert.deepEqual((await readdir(f.privatePath(`project-archives/${PART_WAY}`))).sort(), ["manifest.json", "private-state"]);
}

test("a bundle moved part way whose built half is on another filesystem than the private state is refused by the check, naming each entry, and nothing changes", async t => {
  const f = await stateRelease20Copied(t);
  await put(f.systemRoot, partWayFiles);
  onAnotherFilesystem(t, f.statePath(`project-archives/${PART_WAY}`));
  const ledger = await readFile(f.ledgerPath, "utf8");
  const refused = error => (error.cause ?? error).code === "vibe64_private_stores_refused" && ["lifecycle.json", "source.tgz"].every(name =>
    error.message.includes(`project-archives/${PART_WAY}/${name}: on another filesystem than the editor's private state`));
  await assert.rejects(runUpgrades({ systemRoot: f.systemRoot, report: f.report }), refused);
  await assert.rejects(runUpgrades({ systemRoot: f.systemRoot, apply: true, report: f.report }), refused);
  await assertUnchanged(f, ledger);
});

// rename refuses to cross mounts (EXDEV) even of one filesystem, which st_dev does not tell apart; the move's mark, or
// the begun removal, would come first.
const mountsNamed = () => readFile("/proc/self/mountinfo", "utf8").then(() => true, () => false);

test("a store that moves on another mount of the private state's filesystem (a bind mount) is refused by the check, as another filesystem is", async t => {
  if (!await mountsNamed()) {
    t.skip("Only Linux's /proc names each mount");
    return;
  }
  const onMount = error => (error.cause ?? error).code === "vibe64_private_stores_refused" &&
    error.message.includes(`${BUNDLE}: on another filesystem than the editor's private state`);
  const f = await stateBeforeTheMove(t);
  const ledger = await readFile(f.ledgerPath, "utf8");
  onAnotherMount(t, await realpath(f.statePath(path.dirname(BUNDLE))));
  await assert.rejects(runUpgrades({ systemRoot: f.systemRoot, report: f.report }), onMount);
  await assert.rejects(runUpgrades({ systemRoot: f.systemRoot, apply: true, report: f.report }), onMount);
  assert.equal(await readFile(f.ledgerPath, "utf8"), ledger, "nothing is recorded begun");
  assert.deepEqual((await readdir(f.privatePath(""))).sort(), ["upgrades"], "no mark of a move begun, and nothing moved");
});

// A folder that moves whole carries a mount inside it along without moving what is on that mount: each entry inside the
// backups and inside a finished bundle is checked as the folder itself is.
const BACKUP_FOLDER = "upgrades/backups/20261006-colleague-conversation-history";

test("another filesystem mounted inside the backups or a finished bundle is refused by the check, naming each entry, and nothing moves", async t => {
  const f = await stateBeforeTheMove(t);
  const ledger = await readFile(f.ledgerPath, "utf8");
  const before = await inodes(f);
  onAnotherFilesystem(t, f.statePath(BACKUP_FOLDER));
  onAnotherFilesystem(t, f.statePath(`${BUNDLE}/databases`));
  const refused = error => (error.cause ?? error).code === "vibe64_private_stores_refused" &&
    [`${BACKUP_FOLDER}/NDI`, `${BUNDLE}/databases/app.sql.gz`].every(entry =>
      error.message.includes(`${entry}: on another filesystem than the editor's private state`));
  await assert.rejects(runUpgrades({ systemRoot: f.systemRoot, report: f.report }), refused);
  await assert.rejects(runUpgrades({ systemRoot: f.systemRoot, apply: true, report: f.report }), refused);
  assert.equal(await readFile(f.ledgerPath, "utf8"), ledger, "nothing is recorded begun");
  assert.deepEqual((await readdir(f.privatePath(""))).sort(), ["upgrades"], "no mark of a move begun, and nothing moved");
  assert.deepEqual(await inodes(f), before);
});

test("another mount of the private state's filesystem inside the backups or a finished bundle is refused by the check", async t => {
  if (!await mountsNamed()) {
    t.skip("Only Linux's /proc names each mount");
    return;
  }
  const f = await stateBeforeTheMove(t);
  const ledger = await readFile(f.ledgerPath, "utf8");
  onAnotherMount(t, await realpath(f.statePath(BACKUP_FOLDER)));
  onAnotherMount(t, await realpath(f.statePath(`${BUNDLE}/databases`)));
  const refused = error => (error.cause ?? error).code === "vibe64_private_stores_refused" &&
    [BACKUP_FOLDER, `${BUNDLE}/databases`].every(entry =>
      error.message.includes(`${entry}: on another filesystem than the editor's private state`));
  await assert.rejects(runUpgrades({ systemRoot: f.systemRoot, report: f.report }), refused);
  await assert.rejects(runUpgrades({ systemRoot: f.systemRoot, apply: true, report: f.report }), refused);
  assert.equal(await readFile(f.ledgerPath, "utf8"), ledger, "nothing is recorded begun");
  assert.deepEqual((await readdir(f.privatePath(""))).sort(), ["upgrades"], "no mark of a move begun, and nothing moved");
});

test("a bundle moved part way whose built half is on another mount of the private state's filesystem is refused by the check", async t => {
  if (!await mountsNamed()) {
    t.skip("Only Linux's /proc names each mount");
    return;
  }
  const g = await stateRelease20Copied(t);
  await put(g.systemRoot, partWayFiles);
  const removalLedger = await readFile(g.ledgerPath, "utf8");
  onAnotherMount(t, await realpath(g.statePath(`project-archives/${PART_WAY}`)));
  const partWayOnMount = error => (error.cause ?? error).code === "vibe64_private_stores_refused" &&
    error.message.includes(`project-archives/${PART_WAY}/source.tgz: on another filesystem than the editor's private state`);
  await assert.rejects(runUpgrades({ systemRoot: g.systemRoot, report: g.report }), partWayOnMount);
  await assert.rejects(runUpgrades({ systemRoot: g.systemRoot, apply: true, report: g.report }), partWayOnMount);
  await assertUnchanged(g, removalLedger);
});

test("a bundle moved part way whose place in the building area is taken is refused by the check, naming it, and nothing changes", async t => {
  const f = await stateRelease20Copied(t);
  await put(f.systemRoot, { ...partWayFiles, [`editor-private/project-archives-building/${PART_WAY}/notes.txt`]: "taken" });
  const ledger = await readFile(f.ledgerPath, "utf8");
  const refused = error => (error.cause ?? error).code === "vibe64_private_stores_refused" &&
    error.message.includes(`editor-private/project-archives/${PART_WAY}: also in editor-private/project-archives-building/${PART_WAY}`);
  await assert.rejects(runUpgrades({ systemRoot: f.systemRoot, report: f.report }), refused);
  await assert.rejects(runUpgrades({ systemRoot: f.systemRoot, apply: true, report: f.report }), refused);
  await assertUnchanged(f, ledger);
  assert.deepEqual(await readdir(f.privatePath(`project-archives-building/${PART_WAY}`)), ["notes.txt"]);
});

// The gathering's last steps: the emptied built half's folder goes, then the bundle, whole, takes its place in the
// finished store. An apply stopped between them leaves the bundle whole in the building area, its built half gone.
test("an apply stopped after a bundle moved part way left its built half, before it took its place, is finished by the next apply", async t => {
  const f = await stateRelease20Copied(t);
  await put(f.systemRoot, partWayFiles);
  const source = (await lstat(f.statePath(`project-archives/${PART_WAY}/source.tgz`))).ino;
  await assert.rejects(runUpgrades({ systemRoot: f.systemRoot, apply: true, report() {},
    privateStoresStep: async step => {
      if (step === `removal: project-archives/${PART_WAY}/lifecycle.json`) throw new Error("stopped after the last entry left");
    } }), /stopped after the last entry left/u);
  // What the apply does next, before the bundle takes its place.
  await rmdir(f.statePath(`project-archives/${PART_WAY}`));
  assert.deepEqual((await runUpgrades({ systemRoot: f.systemRoot, apply: true, report: f.report })).applied, [...FROM_REMOVAL]);
  assert.deepEqual((await readdir(f.privatePath(`project-archives/${PART_WAY}`))).sort(), ["lifecycle.json", "manifest.json", "private-state", "source.tgz"]);
  assert.equal((await lstat(f.privatePath(`project-archives/${PART_WAY}/source.tgz`))).ino, source);
  assert.equal(await exists(f.privatePath(`project-archives-building/${PART_WAY}`)), false);
  assert.equal(await exists(f.statePath(`project-archives/${path.dirname(PART_WAY)}`)), false);
});

// This release's archiver finishes a bundle in the building area too (privateArchiveBundles.js): what was built goes
// there whole, its private part, waiting beside it, goes inside it, and it is renamed into place. One its editor left
// part way, run before this upgrade applied, has no built half, as a gathering this upgrade stopped has none.
test("a bundle in the building area with its private part beside it is gathered with that part inside, and one that holds a private part already is refused", async t => {
  const finishing = "delta/20261203T100000000Z-delta";
  const bundleFiles = {
    [`editor-private/project-archives-building/${finishing}/manifest.json`]: "{}",
    [`editor-private/project-archives-building/${finishing}/lifecycle.json`]: partWayFiles[`project-archives/${PART_WAY}/lifecycle.json`],
    [`editor-private/project-archives-building/${finishing}/source.tgz`]: "source"
  };
  const part = `editor-private/project-archives-building/${finishing}.private-state/k4/env/user-values.json`;
  const f = await stateRelease20Copied(t);
  await put(f.systemRoot, { ...bundleFiles, [part]: `${SECRET}-delta` });
  const values = (await lstat(f.statePath(part))).ino;
  assert.deepEqual((await runUpgrades({ systemRoot: f.systemRoot, apply: true, report: f.report })).applied, [...FROM_REMOVAL]);
  assert.deepEqual((await readdir(f.privatePath(`project-archives/${finishing}`))).sort(), ["lifecycle.json", "manifest.json", "private-state", "source.tgz"]);
  assert.equal((await lstat(f.privatePath(`project-archives/${finishing}/private-state/k4/env/user-values.json`))).ino, values);
  assert.equal(await exists(f.privatePath(path.dirname(`project-archives-building/${finishing}`))), false, "nothing is left in the building area");

  const g = await stateRelease20Copied(t);
  await put(g.systemRoot, { ...bundleFiles, [part]: `${SECRET}-delta`,
    [`editor-private/project-archives-building/${finishing}/private-state/k5/env/user-values.json`]: `${SECRET}-other` });
  const ledger = await readFile(g.ledgerPath, "utf8");
  const refused = error => (error.cause ?? error).code === "vibe64_private_stores_refused" &&
    error.message.includes(`editor-private/project-archives-building/${finishing}: holds a private part, and another waits beside it`);
  await assert.rejects(runUpgrades({ systemRoot: g.systemRoot, report: g.report }), refused);
  await assert.rejects(runUpgrades({ systemRoot: g.systemRoot, apply: true, report: g.report }), refused);
  assert.equal(await readFile(g.ledgerPath, "utf8"), ledger, "nothing is recorded begun");
  assert.ok(await exists(g.statePath(part)));
  assert.ok(await exists(g.privatePath(`project-archives-building/${finishing}/private-state`)));
});

test("a record of every store without the move in the ledger (a start's copy, or an apply stopped before its ledger entry) counts the stores moved, and the removal deletes the old copies", async t => {
  const f = await stateRelease20Copied(t);
  const ledger = await f.readLedger();
  ledger.applied.pop();
  await writeFile(f.ledgerPath, JSON.stringify(ledger));
  assert.deepEqual((await runUpgrades({ systemRoot: f.systemRoot, apply: true, report: f.report })).applied, [...FROM_MOVE]);
  for (const [relative, contents] of Object.entries(storeFiles)) {
    assert.equal(await exists(f.statePath(relative)), false, relative);
    assert.equal(await readFile(f.privatePath(relative), "utf8"), contents, relative);
  }
  assert.ok(f.messages.some(({ message }) => message.includes("release 20 copied the stores here")), JSON.stringify(f.messages));
});
