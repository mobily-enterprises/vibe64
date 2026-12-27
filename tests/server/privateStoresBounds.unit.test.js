import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, stat, truncate, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createVibe64SessionStore, VIBE64_SESSION_STATUS } from "@local/vibe64-runtime/server/sessionStore";
import * as stateUpgrades from "../../packages/vibe64-core/src/server/stateUpgrades.js";
import retiredProjectBootstrap from "../../packages/vibe64-core/src/server/stateUpgrades/20261025-retired-project-bootstrap.js";
import retiredTourPreference from "../../packages/vibe64-core/src/server/stateUpgrades/20261023-retired-tour-preference.js";
import { upgradePlanReviewOnly as realPlanReviewOnly } from "../../packages/vibe64-terminals/src/server/planReviewOnlyUpgrade.js";
import { upgradeRequestsNeverWait as realRequestsNeverWait } from "../../packages/vibe64-terminals/src/server/requestsNeverWaitUpgrade.js";
import { inTrustedRecordsFormerPlace } from "../../packages/vibe64-core/src/server/trustedSessionRecords.js";
import { IO_COUNTED, processIo, rssGrowthDuring } from "./processIo.js";

// An upgrade's cost follows what it changes, never what is stored (docs/state-upgrades.md, the size rule). The stores'
// move (20261201) renames: on a workspace with GBs of archives and backups and thousands of files, its check and
// apply read no file's contents, so the bytes they read, their memory and their time stay those of a small one. The
// removal of release 20's old copies (20261202) deletes them unread, from its record. Release 20's copy read every byte
// about seven times, and its removal three: 4 min 42 s and 13 GB of page cache on a hosted workspace. The publishing
// store's move (20261203-publishing-private-store) renames one folder, after an lstat of each entry in it.
const MOVE_ID = "20261201-private-secret-stores";
const REMOVAL_ID = "20261202-former-secret-stores-removed";
// The archived Learn transcripts' move renames each attempt's conversation, after an lstat of each learner, attempt and
// conversation; its own test below bounds it with hundreds of attempts beside GBs it leaves alone.
const TRANSCRIPTS_ID = "20261203-archived-learn-transcripts";
// The sessions' given values' move follows; sessionSecretsUpgrade.unit.test.js bounds its owner against real session records.
const VALUES_ID = "20261203-session-secret-values";
const PUBLISHING_ID = "20261203-publishing-private-store";
// The session trusted records' move follows; trustedSessionRecords.unit.test.js bounds it against real session records.
const RECORDS_ID = "20261203-trusted-records";
// The plans' Review-only step follows; planReviewOnlyUpgrade.unit.test.js runs its owner against real session records.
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
// The numbered upgrades from the stores' move on, in order: the one list of them here, so a later upgrade is added to it
// and nowhere else (privateSecretStores.unit.test.js asserts the same list is the ledger's tail).
const FROM_MOVE = [MOVE_ID, REMOVAL_ID, TRANSCRIPTS_ID, VALUES_ID, PUBLISHING_ID, RECORDS_ID, REVIEW_ONLY_ID, NEVER_WAIT_ID, PLAN_ON_FLAG_ID, PASS_LEDGERS_ID,
  SESSION_RENEWAL_RECORDS_ID, SESSION_REPOSITORY_RECORDS_ID, HELPER_OWNERS_ID, SESSION_REPOSITORY_AUTHORITY_ID, REPOSITORY_WORKFLOW_PRIVATE_ID,
  PLANNED_RESTARTS_PRIVATE_ID, LEARNER_RECORDS_PRIVATE_ID, ASSISTANT_SETTINGS_PRIVATE_ID, SESSION_CREATORS_ID, PROJECT_RECORDS_PRIVATE_ID,
  CRASH_RECORDS_PRIVATE_ID, PERSONAL_PROFILE_PRIVATE_ID, PROMPT_HINTS_PRIVATE_ID, HELPER_OWNERS_OTHER_KINDS_ID, PASS_LEDGERS_PRIVATE_ID, PASS_RUNS_ID, COLLEAGUE_ARCHIVED_CHATS_ID];
/** The upgrades from `id` to the last one: what is still pending when the ledger stops before `id`. */
const pendingFrom = id => FROM_MOVE.slice(FROM_MOVE.indexOf(id));
const moveSessionSecretValues = async () => {};
const upgradePlanReviewOnly = async () => {};
const upgradeRequestsNeverWait = async () => {};
const upgradePlanOnFlag = async () => {};
const upgradePassLedgerMove = async () => {};
const upgradePassRuns = async () => {};
const moveColleagueArchivedChats = async () => {};
const MiB = 1024 * 1024;
const GiB = 1024 * MiB;
// What a run may read at all (its ledger, a bundle's lifecycle journal, release 20's record), and what a large
// workspace may add to it.
const READ_BOUND = 4 * MiB;
const READ_GROWTH = 2 * MiB;
const MEMORY_GROWTH = 96 * MiB;
// A large apply's whole time on a busy test host: it takes about a second, and release 20's copy of the large state
// minutes. It stays well below the 10 s each test of this file gets, setup included (JSKIT's testMs:
// test-time-bounds.json gives this file no bound of its own), so a slow apply fails here with its summary instead of
// being stopped by name without it.
const LARGE_APPLY_MS = 5_000;

// Only Linux counts the bytes a process reads (processIo.js); elsewhere (macOS) each test skips, saying so, and the
// Linux runs (CI and the test machines) prove these bounds.

/** The bytes this process has read through read calls so far (rchar) and from the disk (read_bytes). */
function bytesRead() {
  const { rchar, read_bytes: disk } = processIo();
  return { rchar, disk };
}

async function measured(work) {
  const before = bytesRead();
  const started = performance.now();
  const { result, rssGrowth } = await rssGrowthDuring(work);
  const after = bytesRead();
  return { result, ms: performance.now() - started, read: after.rchar - before.rchar, disk: after.disk - before.disk, rssGrowth };
}

async function put(root, relative, contents) {
  await mkdir(path.dirname(path.join(root, relative)), { recursive: true });
  await writeFile(path.join(root, relative), contents);
}

/** A file of size bytes that holds no data blocks: GBs cost the test nothing unless the code reads them. */
async function sparse(root, relative, size) {
  await put(root, relative, "");
  await truncate(path.join(root, relative), size);
}

const finished = slug => JSON.stringify({ kind: "vibe64.project-archive-lifecycle", slug,
  steps: { "resources-removed": true, "source-removed": true, "state-removal-started": true, "state-removed": true } });

/**
 * A workspace's stores as release 19 left them: small, or large (GBs of backups and archives, thousands of backup
 * files, hundreds of transcripts and projects, and thousands of files beside them that never move).
 */
async function workspace(t, large) {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-private-stores-bounds-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const systemRoot = path.join(root, "state");
  await stateUpgrades.recordStateUpgradeBaseline({ systemRoot, report() {} });
  const ledgerPath = path.join(systemRoot, "editor-private/upgrades/applied.json");
  const ledger = JSON.parse(await readFile(ledgerPath, "utf8"));
  ledger.applied = ledger.applied.slice(0, ledger.applied.findIndex(entry => entry.id === MOVE_ID));
  await writeFile(ledgerPath, JSON.stringify(ledger));
  const scale = large ? { backups: 3000, bigBackups: 4, bundles: 30, transcripts: 200, projects: 60, beside: 5000 }
    : { backups: 3, bigBackups: 1, bundles: 1, transcripts: 1, projects: 1, beside: 3 };
  const files = [];
  await put(systemRoot, "ai-connections/connections.json", "{}");
  await put(systemRoot, "ai-connections/codex/p/connection.json", "{}");
  for (let index = 0; index < scale.backups; index += 1) {
    files.push(`upgrades/backups/2026110${index % 9}-upgrade/f${index}.json`);
    await put(systemRoot, files.at(-1), "{\"backup\":true}");
  }
  for (let index = 0; index < scale.bigBackups; index += 1) {
    files.push(`upgrades/backups/20261110-archived-closing-chats/big${index}.tar`);
    await sparse(systemRoot, files.at(-1), large ? 512 * MiB : MiB);
  }
  for (let index = 0; index < scale.bundles; index += 1) {
    const bundle = `project-archives/p${index}/20261101T10000${index}000Z-p${index}`;
    await put(systemRoot, `${bundle}/manifest.json`, "{}");
    await put(systemRoot, `${bundle}/lifecycle.json`, finished(`p${index}`));
    await sparse(systemRoot, `${bundle}/runtime-state.tgz`, large ? 20 * MiB : MiB);
    files.push(`${bundle}/manifest.json`, `${bundle}/lifecycle.json`, `${bundle}/runtime-state.tgz`);
  }
  for (let index = 0; index < scale.transcripts; index += 1) {
    files.push(`colleague/owner/learn/t${index}.json`);
    await put(systemRoot, files.at(-1), "{}");
  }
  for (let index = 0; index < scale.projects; index += 1) {
    files.push(`projects/k${index}/env/user-values.json`);
    await put(systemRoot, files.at(-1), "{}");
  }
  for (let index = 0; index < scale.beside; index += 1) {
    await put(systemRoot, `projects/k0/sessions/s${index}/record.json`, "{\"stays\":true}");
  }
  return { systemRoot, ledgerPath, files, bytes: large ? (4 * 512 + 30 * 20) * MiB : 0 };
}

/** The same workspace as release 20's copy left it: private copies, its record naming each, its upgrade recorded. */
async function copiedByRelease20(t, large) {
  const w = await workspace(t, large);
  const copied = {};
  for (const relative of w.files) copied[relative] = "0".repeat(64);
  for (const relative of ["ai-connections/connections.json", "ai-connections/codex/p/connection.json"]) copied[relative] = "0".repeat(64);
  await put(w.systemRoot, "editor-private/converted-stores.json", JSON.stringify({ version: 1, copied, allStores: true }));
  const ledger = JSON.parse(await readFile(w.ledgerPath, "utf8"));
  ledger.applied.push({ id: MOVE_ID, completedAt: new Date().toISOString() });
  await writeFile(w.ledgerPath, JSON.stringify(ledger));
  return w;
}

test("the stores' move reads, holds and takes the same on a workspace with GBs of archives and thousands of files as on a small one", IO_COUNTED, async t => {
  const runs = {};
  for (const [name, large] of [["small", false], ["large", true]]) {
    const w = await workspace(t, large);
    const check = await measured(() => stateUpgrades.runStateUpgrades({ systemRoot: w.systemRoot, report() {}, moveSessionSecretValues, upgradePlanReviewOnly, upgradeRequestsNeverWait, upgradePlanOnFlag, upgradePassLedgerMove, upgradePassRuns, moveColleagueArchivedChats }));
    const apply = await measured(() => stateUpgrades.runStateUpgrades({ systemRoot: w.systemRoot, apply: true, report() {}, moveSessionSecretValues, upgradePlanReviewOnly, upgradeRequestsNeverWait, upgradePlanOnFlag, upgradePassLedgerMove, upgradePassRuns, moveColleagueArchivedChats }));
    assert.deepEqual(apply.result.applied, pendingFrom(MOVE_ID));
    runs[name] = { check, apply, files: w.files.length, bytes: w.bytes };
  }
  const summary = JSON.stringify(Object.fromEntries(Object.entries(runs).map(([name, { check, apply, files, bytes }]) =>
    [name, { files, gib: bytes / GiB, checkRead: check.read, applyRead: apply.read, applyDisk: apply.disk,
      checkMs: Math.round(check.ms), applyMs: Math.round(apply.ms) }])));
  for (const phase of ["check", "apply"]) {
    for (const name of ["small", "large"]) assert.ok(runs[name][phase].read < READ_BOUND, `${name} ${phase}: ${summary}`);
    assert.ok(runs.large[phase].read - runs.small[phase].read < READ_GROWTH, `${phase} read grows: ${summary}`);
  }
  assert.ok(runs.large.apply.rssGrowth - runs.small.check.rssGrowth < MEMORY_GROWTH, `memory grows: ${summary}`);
  assert.ok(runs.large.apply.ms < LARGE_APPLY_MS, `large apply time: ${summary}`);
  t.diagnostic(summary);
});

test("the removal of release 20's old copies reads only its record, however much they hold", IO_COUNTED, async t => {
  const runs = {};
  for (const [name, large] of [["small", false], ["large", true]]) {
    const w = await copiedByRelease20(t, large);
    const apply = await measured(() => stateUpgrades.runStateUpgrades({ systemRoot: w.systemRoot, apply: true, report() {}, moveSessionSecretValues, upgradePlanReviewOnly, upgradeRequestsNeverWait, upgradePlanOnFlag, upgradePassLedgerMove, upgradePassRuns, moveColleagueArchivedChats }));
    assert.deepEqual(apply.result.applied, pendingFrom(REMOVAL_ID));
    runs[name] = apply;
  }
  const summary = JSON.stringify(Object.fromEntries(Object.entries(runs).map(([name, run]) =>
    [name, { read: run.read, disk: run.disk, ms: Math.round(run.ms) }])));
  for (const name of ["small", "large"]) assert.ok(runs[name].read < READ_BOUND, `${name}: ${summary}`);
  assert.ok(runs.large.read - runs.small.read < READ_GROWTH, `read grows: ${summary}`);
  assert.ok(runs.large.ms < LARGE_APPLY_MS, `large removal time: ${summary}`);
  t.diagnostic(summary);
});

/**
 * A workspace whose ledger waits from the archived Learn transcripts' move, small or large: practice archives as
 * Training's learning space left them (each attempt's record, conversation and project, the project's GBs sparse in the
 * large one), beside thousands of files that never move.
 */
async function transcriptsWorkspace(t, large) {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-learn-transcripts-bounds-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const systemRoot = path.join(root, "state");
  await stateUpgrades.recordStateUpgradeBaseline({ systemRoot, report() {} });
  const ledgerPath = path.join(systemRoot, "editor-private/upgrades/applied.json");
  const ledger = JSON.parse(await readFile(ledgerPath, "utf8"));
  ledger.applied = ledger.applied.slice(0, ledger.applied.findIndex(entry => entry.id === TRANSCRIPTS_ID));
  await writeFile(ledgerPath, JSON.stringify(ledger));
  const scale = large ? { learners: 25, attempts: 20, project: 4 * MiB, conversation: 256 * 1024, beside: 3000 }
    : { learners: 1, attempts: 1, project: MiB, conversation: 256 * 1024, beside: 3 };
  for (let learner = 0; learner < scale.learners; learner += 1) {
    for (let attempt = 0; attempt < scale.attempts; attempt += 1) {
      const bundle = `training/practice-archives/${Buffer.from(`${1000 + learner}`).toString("base64url")}/a${attempt}`;
      await put(systemRoot, `${bundle}/attempt.json`, JSON.stringify({ attemptId: `a${attempt}` }));
      await sparse(systemRoot, `${bundle}/conversation.json`, scale.conversation);
      await sparse(systemRoot, `${bundle}/project/payload.bin`, scale.project);
    }
  }
  for (let index = 0; index < scale.beside; index += 1) {
    await put(systemRoot, `projects/k0/sessions/s${index}/record.json`, "{\"stays\":true}");
  }
  const attempts = scale.learners * scale.attempts;
  return { systemRoot, attempts, bytes: attempts * (scale.project + scale.conversation) };
}

test("the archived Learn transcripts' move reads, holds and takes the same with hundreds of attempts beside GBs it leaves alone as on a small workspace", IO_COUNTED, async t => {
  const runs = {};
  const following = pendingFrom(TRANSCRIPTS_ID);
  for (const [name, large] of [["small", false], ["large", true]]) {
    const w = await transcriptsWorkspace(t, large);
    const messages = [];
    const report = (level, message) => messages.push(`${level}: ${message}`);
    const check = await measured(() => stateUpgrades.runStateUpgrades({ systemRoot: w.systemRoot, report, moveSessionSecretValues, upgradePlanReviewOnly, upgradeRequestsNeverWait, upgradePlanOnFlag, upgradePassLedgerMove, upgradePassRuns, moveColleagueArchivedChats }));
    const apply = await measured(() => stateUpgrades.runStateUpgrades({ systemRoot: w.systemRoot, apply: true, report, moveSessionSecretValues, upgradePlanReviewOnly, upgradeRequestsNeverWait, upgradePlanOnFlag, upgradePassLedgerMove, upgradePassRuns, moveColleagueArchivedChats }));
    assert.deepEqual(check.result.pending, following);
    assert.deepEqual(apply.result.applied, following);
    assert.ok(messages.includes(`info: ${TRANSCRIPTS_ID}: ${w.attempts} archived Learn transcript(s) moved into the editor's ` +
      "private state by rename; nothing was copied."), messages.join("\n"));
    runs[name] = { check, apply, attempts: w.attempts, bytes: w.bytes };
  }
  const summary = JSON.stringify(Object.fromEntries(Object.entries(runs).map(([name, { check, apply, attempts, bytes }]) =>
    [name, { attempts, gib: bytes / GiB, checkRead: check.read, applyRead: apply.read, applyDisk: apply.disk,
      checkMs: Math.round(check.ms), applyMs: Math.round(apply.ms) }])));
  for (const phase of ["check", "apply"]) {
    for (const name of ["small", "large"]) assert.ok(runs[name][phase].read < READ_BOUND, `${name} ${phase}: ${summary}`);
    assert.ok(runs.large[phase].read - runs.small[phase].read < READ_GROWTH, `${phase} read grows: ${summary}`);
  }
  assert.ok(runs.large.apply.rssGrowth - runs.small.check.rssGrowth < MEMORY_GROWTH, `memory grows: ${summary}`);
  assert.ok(runs.large.apply.ms < LARGE_APPLY_MS, `large apply time: ${summary}`);
  t.diagnostic(summary);
});

/**
 * A workspace whose ledger waits only for the publishing store's move, small or large: the store as publishing writes it
 * (its keys file, sparse GBs in the large one, its index and the licences), beside thousands of files and GBs of
 * archives that never move.
 */
async function publishingWorkspace(t, large) {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-publishing-store-bounds-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const systemRoot = path.join(root, "state");
  await stateUpgrades.recordStateUpgradeBaseline({ systemRoot, report() {} });
  const ledgerPath = path.join(systemRoot, "editor-private/upgrades/applied.json");
  const ledger = JSON.parse(await readFile(ledgerPath, "utf8"));
  ledger.applied = ledger.applied.slice(0, ledger.applied.findIndex(entry => entry.id === PUBLISHING_ID));
  await writeFile(ledgerPath, JSON.stringify(ledger));
  const scale = large ? { keys: GiB, beside: 5000, archives: 30 } : { keys: 4096, beside: 3, archives: 1 };
  await sparse(systemRoot, "publishing/keys/keys.age", scale.keys);
  await put(systemRoot, "publishing/keys/keys-index.json", JSON.stringify({ contract: "vibe64.publishing-keys-index.v1", entries: [] }));
  await put(systemRoot, "publishing/licences.json", JSON.stringify({ contract: "vibe64.publishing-licences.v1", accepted: [] }));
  for (let index = 0; index < scale.beside; index += 1) {
    await put(systemRoot, `projects/k0/sessions/s${index}/record.json`, "{\"stays\":true}");
  }
  for (let index = 0; index < scale.archives; index += 1) {
    await sparse(systemRoot, `editor-private/project-archives/p${index}/20261101T10000${index}000Z-p${index}/runtime-state.tgz`,
      large ? 64 * MiB : MiB);
  }
  return { systemRoot, bytes: large ? GiB + 30 * 64 * MiB : 0 };
}

test("the publishing store's move reads, holds and takes the same with a GB keys file beside thousands of files as on a small workspace", IO_COUNTED, async t => {
  const runs = {};
  for (const [name, large] of [["small", false], ["large", true]]) {
    const w = await publishingWorkspace(t, large);
    const check = await measured(() => stateUpgrades.runStateUpgrades({ systemRoot: w.systemRoot, report() {}, moveSessionSecretValues, upgradePlanReviewOnly, upgradeRequestsNeverWait, upgradePlanOnFlag, upgradePassLedgerMove, upgradePassRuns, moveColleagueArchivedChats }));
    const apply = await measured(() => stateUpgrades.runStateUpgrades({ systemRoot: w.systemRoot, apply: true, report() {}, moveSessionSecretValues, upgradePlanReviewOnly, upgradeRequestsNeverWait, upgradePlanOnFlag, upgradePassLedgerMove, upgradePassRuns, moveColleagueArchivedChats }));
    assert.deepEqual(check.result.pending, pendingFrom(PUBLISHING_ID));
    assert.deepEqual(apply.result.applied, pendingFrom(PUBLISHING_ID));
    runs[name] = { check, apply, bytes: w.bytes };
  }
  const summary = JSON.stringify(Object.fromEntries(Object.entries(runs).map(([name, { check, apply, bytes }]) =>
    [name, { gib: bytes / GiB, checkRead: check.read, applyRead: apply.read, applyDisk: apply.disk,
      checkMs: Math.round(check.ms), applyMs: Math.round(apply.ms) }])));
  for (const phase of ["check", "apply"]) {
    for (const name of ["small", "large"]) assert.ok(runs[name][phase].read < READ_BOUND, `${name} ${phase}: ${summary}`);
    assert.ok(runs.large[phase].read - runs.small[phase].read < READ_GROWTH, `${phase} read grows: ${summary}`);
  }
  assert.ok(runs.large.apply.rssGrowth - runs.small.check.rssGrowth < MEMORY_GROWTH, `memory grows: ${summary}`);
  assert.ok(runs.large.apply.ms < LARGE_APPLY_MS, `large apply time: ${summary}`);
  t.diagnostic(summary);
});

// The routing upgrades of 5 and 11 Dec (20261205-plan-review-only, 20261211-requests-never-wait), with their real owners
// (the tests above stand them in): they decide on each session's manifest, metadata and chats' records, read once, and
// open every archived session by design (docs/state-upgrades.md gives their cost), so what the large workspace adds is
// sessions that need no change. Never what sits beside them: GBs of other archives and backups, and thousands of
// private records.
const routingRequest = (schemaVersion, status, messageId) => JSON.stringify({ schemaVersion, messageId, status, delivery: "accepted",
  mode: "senior", stage: "implementation", workflow: true, ...(schemaVersion === 8 ? { reviewsPlan: false } : {}), input: { message: "Add validation." } });

async function routingWorkspace(t, large) {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-routing-upgrades-bounds-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const systemRoot = path.join(root, "state");
  await stateUpgrades.recordStateUpgradeBaseline({ systemRoot, report() {} });
  const ledgerPath = path.join(systemRoot, "editor-private/upgrades/applied.json");
  const ledger = JSON.parse(await readFile(ledgerPath, "utf8"));
  ledger.applied = ledger.applied.slice(0, ledger.applied.findIndex(entry => entry.id === RECORDS_ID) + 1);
  await writeFile(ledgerPath, JSON.stringify(ledger));
  const store = createVibe64SessionStore({ projectContextRoot: systemRoot, projectRuntimeRoot: path.join(systemRoot, "projects/project-one") });
  // The changes: an open session whose request waits (version 7), and an archived one.
  await store.createSession({ sessionId: "waiting", runtimeKind: "genesis" });
  await store.writeMetadataValue("waiting", "assistant_routing_request", routingRequest(7, "waiting", "w1"));
  await store.createSession({ sessionId: "archived", runtimeKind: "genesis" });
  await store.writeMetadataValue("archived", "assistant_routing_request", routingRequest(7, "waiting", "a1"));
  await store.writeStatus("archived", VIBE64_SESSION_STATUS.ARCHIVED);
  await store.publishSessionArchive("archived");
  const scale = large ? { current: 30, beside: 3000, archives: 4, archiveSize: GiB } : { current: 0, beside: 3, archives: 1, archiveSize: MiB };
  for (let index = 0; index < scale.current; index += 1) {
    await store.createSession({ sessionId: `current-${index}`, runtimeKind: "genesis" });
    await store.writeMetadataValue(`current-${index}`, "assistant_routing_request", routingRequest(8, "complete", `c${index}`));
  }
  for (let index = 0; index < scale.beside; index += 1) {
    await put(systemRoot, `editor-private/projects/other/sessions/s${index}/assistant_routing_request`, routingRequest(7, "waiting", `s${index}`));
  }
  for (let index = 0; index < scale.archives; index += 1) {
    await sparse(systemRoot, `editor-private/project-archives/p${index}/20261101T100000000Z-p${index}/runtime-state.tgz`, scale.archiveSize);
  }
  await sparse(systemRoot, "upgrades/backups/20261110-archived-closing-chats/big.tar", large ? GiB : MiB);
  return { systemRoot, store, bytes: large ? (scale.archives + 1) * GiB : 0 };
}

test("the routing upgrades of 5 and 11 Dec read, hold and take what their sessions need, not what sits beside them", IO_COUNTED, async t => {
  const runs = {};
  const owners = { moveSessionSecretValues, upgradePlanReviewOnly: realPlanReviewOnly, upgradeRequestsNeverWait: realRequestsNeverWait, upgradePlanOnFlag, upgradePassLedgerMove, upgradePassRuns, moveColleagueArchivedChats };
  for (const [name, large] of [["small", false], ["large", true]]) {
    const w = await routingWorkspace(t, large);
    const check = await measured(() => stateUpgrades.runStateUpgrades({ systemRoot: w.systemRoot, report() {}, ...owners }));
    const apply = await measured(() => stateUpgrades.runStateUpgrades({ systemRoot: w.systemRoot, apply: true, report() {}, ...owners }));
    assert.deepEqual(check.result.pending, pendingFrom(REVIEW_ONLY_ID));
    assert.deepEqual(apply.result.applied, pendingFrom(REVIEW_ONLY_ID));
    assert.equal(JSON.parse(await w.store.readMetadataValue("waiting", "assistant_routing_request")).status, "complete");
    assert.equal(JSON.parse(await w.store.readMetadataValue("waiting", "assistant_routing_request")).schemaVersion, 8);
    runs[name] = { check, apply, bytes: w.bytes };
  }
  const summary = JSON.stringify(Object.fromEntries(Object.entries(runs).map(([name, { check, apply, bytes }]) =>
    [name, { gib: bytes / GiB, checkRead: check.read, applyRead: apply.read, applyDisk: apply.disk,
      checkMs: Math.round(check.ms), applyMs: Math.round(apply.ms) }])));
  for (const phase of ["check", "apply"]) {
    for (const name of ["small", "large"]) assert.ok(runs[name][phase].read < READ_BOUND, `${name} ${phase}: ${summary}`);
    assert.ok(runs.large[phase].read - runs.small[phase].read < READ_GROWTH, `${phase} read grows: ${summary}`);
  }
  assert.ok(runs.large.apply.rssGrowth - runs.small.check.rssGrowth < MEMORY_GROWTH, `memory grows: ${summary}`);
  assert.ok(runs.large.apply.ms < LARGE_APPLY_MS, `large apply time: ${summary}`);
  t.diagnostic(summary);
});

// The two retired-field upgrades (20261023-retired-tour-preference, 20261025-retired-project-bootstrap) decide on one
// small record each (a person's Colleague preferences, a project's record), so their reads follow those records and
// never what sits beside them: GBs of archives, thousands of session files. A record without the retired field is
// read, never rewritten. They run here as their own scripts, on a state whose ledger is not involved, in their time as the
// upgrade command runs them (inTrustedRecordsFormerPlace: both are ordered before every move of trusted records, so a
// project's record is still in its project's own folder, where 20261224-project-records-private later finds it).
const RECORD_REREADS = 3;

/** Writes the files of one state at once, a few hundred at a time. */
async function putAll(root, files) {
  for (let from = 0; from < files.length; from += 250) {
    await Promise.all(files.slice(from, from + 250).map(([relative, contents]) => put(root, relative, contents)));
  }
}

const pick = ({ ino, mtimeMs }) => ({ ino, mtimeMs });

/** What an upgrade script's check and apply cost on a state, and the records it left alone as they were. */
async function retiredFieldRuns(t, { make, upgrade, retiredGone }) {
  const runs = {};
  for (const [name, large] of [["small", false], ["large", true]]) {
    const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-retired-field-bounds-"));
    t.after(() => rm(root, { recursive: true, force: true }));
    const state = await make(root, large);
    const before = await Promise.all(state.unchanged.map(async file => ({ file, ...pick(await stat(file)), text: await readFile(file, "utf8") })));
    const run = apply => inTrustedRecordsFormerPlace(() => upgrade.run({ systemRoot: root, apply, backupRoot: path.join(root, "upgrades/backups", upgrade.id), report() {} }));
    const check = await measured(() => run(false));
    const apply = await measured(() => run(true));
    await Promise.all(before.map(async entry => {
      const now = await stat(entry.file);
      assert.deepEqual({ ino: now.ino, mtimeMs: now.mtimeMs }, { ino: entry.ino, mtimeMs: entry.mtimeMs }, `${entry.file} was rewritten`);
      assert.equal(await readFile(entry.file, "utf8"), entry.text);
    }));
    for (const file of state.changed) assert.equal(retiredGone(await readFile(file, "utf8")), true, `${file} keeps its retired field`);
    runs[name] = { check, apply, recordBytes: state.recordBytes, records: state.unchanged.length + state.changed.length, bytes: state.bytes };
  }
  return runs;
}

function assertRetiredFieldBounds(t, runs) {
  const summary = JSON.stringify(Object.fromEntries(Object.entries(runs).map(([name, { check, apply, records, recordBytes, bytes }]) =>
    [name, { records, recordBytes, gib: bytes / GiB, checkRead: check.read, applyRead: apply.read, applyDisk: apply.disk,
      checkMs: Math.round(check.ms), applyMs: Math.round(apply.ms) }])));
  for (const name of ["small", "large"]) {
    for (const phase of ["check", "apply"]) {
      assert.ok(runs[name][phase].read < RECORD_REREADS * runs[name].recordBytes + READ_GROWTH, `${name} ${phase} reads more than its records: ${summary}`);
    }
  }
  assert.ok(runs.large.apply.rssGrowth - runs.small.check.rssGrowth < MEMORY_GROWTH, `memory grows: ${summary}`);
  assert.ok(runs.large.apply.ms < LARGE_APPLY_MS, `large apply time: ${summary}`);
  t.diagnostic(summary);
}

test("the retired project bootstrap upgrade reads only the project records, however much sits beside them, and rewrites none it leaves alone", IO_COUNTED, async t => {
  const runs = await retiredFieldRuns(t, {
    upgrade: retiredProjectBootstrap,
    retiredGone: text => !Object.hasOwn(JSON.parse(text), "bootstrap"),
    async make(root, large) {
      const scale = large ? { projects: 1500, withField: 30, beside: 3000, archives: 4 } : { projects: 3, withField: 1, beside: 3, archives: 1 };
      const unchanged = [];
      const changed = [];
      const files = [];
      let recordBytes = 0;
      for (let index = 0; index < scale.projects; index += 1) {
        const file = `projects/p${index}/project.json`;
        const withField = index < scale.withField;
        const text = `${JSON.stringify({ ...(withField ? { bootstrap: { mode: "new", status: "pending" } } : {}), developmentDatabaseScope: "session", repository: { mode: "local" } }, null, 2)}\n`;
        files.push([file, text]);
        recordBytes += text.length;
        (withField ? changed : unchanged).push(path.join(root, file));
      }
      for (let index = 0; index < scale.beside; index += 1) files.push([`projects/p${scale.withField}/sessions/s${index}/record.json`, "{\"stays\":true}"]);
      await putAll(root, files);
      for (let index = 0; index < scale.archives; index += 1) await sparse(root, `project-archives/a${index}/runtime-state.tgz`, large ? GiB : MiB);
      return { unchanged, changed, recordBytes, bytes: large ? scale.archives * GiB : 0 };
    }
  });
  assertRetiredFieldBounds(t, runs);
});

test("the retired tour preference upgrade reads only the personal preference files, however much sits beside them, and rewrites none it leaves alone", IO_COUNTED, async t => {
  const runs = await retiredFieldRuns(t, {
    upgrade: retiredTourPreference,
    retiredGone: text => !Object.hasOwn(JSON.parse(text).settings, "welcomeTourDone"),
    async make(root, large) {
      const scale = large ? { people: 1500, withField: 30, beside: 3000, archives: 4 } : { people: 3, withField: 1, beside: 3, archives: 1 };
      const unchanged = [];
      const changed = [];
      const files = [];
      let recordBytes = 0;
      for (let index = 0; index < scale.people; index += 1) {
        const file = `assistant-preferences/${Buffer.from(`${1000 + index}`).toString("base64url")}/colleague.json`;
        const withField = index < scale.withField;
        const text = `${JSON.stringify({ schemaVersion: 1, settings: { avatar: "merc", voice: "kitten_jasper", readAloud: true, ...(withField ? { welcomeTourDone: true } : {}) } })}\n`;
        files.push([file, text]);
        recordBytes += text.length;
        (withField ? changed : unchanged).push(path.join(root, file));
      }
      for (let index = 0; index < scale.beside; index += 1) files.push([`projects/k0/sessions/s${index}/record.json`, "{\"stays\":true}"]);
      await putAll(root, files);
      for (let index = 0; index < scale.archives; index += 1) await sparse(root, `project-archives/a${index}/runtime-state.tgz`, large ? GiB : MiB);
      return { unchanged, changed, recordBytes, bytes: large ? scale.archives * GiB : 0 };
    }
  });
  assertRetiredFieldBounds(t, runs);
});
