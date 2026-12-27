import assert from "node:assert/strict";
import fsPromises, { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import * as stateUpgrades from "../../packages/vibe64-core/src/server/stateUpgrades.js";
import { publishStateUpgradeFiles } from "../../packages/vibe64-core/src/server/stateUpgradeFiles.js";

// Once an apply has begun changing state, no earlier release may start on it: before an upgrade's first change the
// runner records it in the ledger as begun ({ id, begunAt }, no completedAt), which every earlier release refuses, and
// the next apply runs that upgrade again. A check changes nothing and records nothing, so a refused check still leaves
// the release before free to start.
const REVISIONS_ID = "20261130-chat-history-revisions";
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
// The registry from the revisions upgrade on begins with these, in this order; an upgrade added after them is part of
// each test's tail (read from the registry) and needs no edit here, only a stub below if its owner must not run.
const KNOWN_TAIL = [REVISIONS_ID, MOVE_ID, REMOVAL_ID, TRANSCRIPTS_ID, VALUES_ID, PUBLISHING_ID, RECORDS_ID, REVIEW_ONLY_ID, NEVER_WAIT_ID, PLAN_ON_FLAG_ID, PASS_LEDGERS_ID,
  SESSION_RENEWAL_RECORDS_ID, SESSION_REPOSITORY_RECORDS_ID, HELPER_OWNERS_ID, SESSION_REPOSITORY_AUTHORITY_ID, REPOSITORY_WORKFLOW_PRIVATE_ID,
  PLANNED_RESTARTS_PRIVATE_ID, LEARNER_RECORDS_PRIVATE_ID, ASSISTANT_SETTINGS_PRIVATE_ID, SESSION_CREATORS_ID, PROJECT_RECORDS_PRIVATE_ID,
  CRASH_RECORDS_PRIVATE_ID, PERSONAL_PROFILE_PRIVATE_ID, PROMPT_HINTS_PRIVATE_ID, HELPER_OWNERS_OTHER_KINDS_ID, PASS_LEDGERS_PRIVATE_ID, PASS_RUNS_ID, COLLEAGUE_ARCHIVED_CHATS_ID];
// The sessions' given values' move and the plans' Review-only step have their owners run against real session records
// in sessionSecretsUpgrade.unit.test.js and planReviewOnlyUpgrade.unit.test.js.
const runUpgrades = options => stateUpgrades.runStateUpgrades({ moveSessionSecretValues: async () => {},
  upgradePlanReviewOnly: async () => {}, upgradeRequestsNeverWait: async () => {}, upgradePlanOnFlag: async () => {}, upgradePassLedgerMove: async () => {}, upgradePassRuns: async () => {}, moveColleagueArchivedChats: async () => {}, ...options });

/**
 * Whether release 19 or 20 starts on a ledger: their readLedger's check, word for word (stateUpgrades.js at
 * f564a1692 and 053e8bafa), given the ids their registry knows, in order. A ledger it rejects stops their start.
 */
function earlierReleaseAccepts(ledger, knownIds) {
  return !(ledger?.version !== 1 || !Array.isArray(ledger.applied) || ledger.applied.length > knownIds.length ||
    ledger.applied.some((entry, index) => entry?.id !== knownIds[index] ||
      typeof entry?.completedAt !== "string" || !Number.isFinite(Date.parse(entry.completedAt))));
}

/** State whose ledger records every upgrade before 20261130-chat-history-revisions, with release 20's ids. */
async function stateBeforeRevisions(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-upgrade-fence-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const systemRoot = path.join(root, "state");
  await stateUpgrades.recordStateUpgradeBaseline({ systemRoot, report() {} });
  const ledgerPath = path.join(systemRoot, "editor-private/upgrades/applied.json");
  const baseline = JSON.parse(await readFile(ledgerPath, "utf8"));
  const ids = baseline.applied.map(entry => entry.id);
  const first = ids.indexOf(REVISIONS_ID);
  assert.notEqual(first, -1, "the registry holds the revisions upgrade");
  const tail = ids.slice(first);
  assert.deepEqual(tail.slice(0, KNOWN_TAIL.length), KNOWN_TAIL);
  const ledger = { version: 1, applied: baseline.applied.slice(0, first) };
  await writeFile(ledgerPath, JSON.stringify(ledger));
  return {
    systemRoot,
    ledgerPath,
    readLedger: async () => JSON.parse(await readFile(ledgerPath, "utf8")),
    // Release 20 knows every upgrade up to the stores' move; release 19 every one before it.
    release20Ids: ids.slice(0, ids.indexOf(MOVE_ID) + 1),
    release19Ids: ids.slice(0, first + 1),
    tail
  };
}

test("an apply records an upgrade as begun before its first change, which releases 19 and 20 refuse, and the next apply runs it again", async t => {
  const f = await stateBeforeRevisions(t);
  const runs = [];
  const seen = [];
  const begunTimes = [];
  const revisions = fail => async ({ apply, begunAt }) => {
    runs.push(apply);
    // The begun time the runner gives the upgrade: none before it is recorded begun, then that entry's, on every rerun.
    begunTimes.push(begunAt);
    if (!apply) return;
    seen.push((await f.readLedger()).applied.at(-1));
    if (fail) throw new Error("stopped part way");
  };
  // The check records nothing.
  assert.deepEqual((await runUpgrades({ systemRoot: f.systemRoot, report() {},
    upgradeChatHistoryRevisions: revisions(false) })).pending, f.tail);
  assert.ok(earlierReleaseAccepts(await f.readLedger(), f.release19Ids));

  await assert.rejects(runUpgrades({ systemRoot: f.systemRoot, apply: true, report() {},
    upgradeChatHistoryRevisions: revisions(true) }), /stopped part way/u);
  // The begun entry was on disk when the upgrade's apply started, and stays after it stopped.
  assert.equal(seen[0].id, REVISIONS_ID);
  assert.equal(Object.hasOwn(seen[0], "completedAt"), false);
  assert.ok(Number.isFinite(Date.parse(seen[0].begunAt)));
  const stopped = await f.readLedger();
  assert.deepEqual(stopped.applied.at(-1), seen[0]);
  assert.equal(earlierReleaseAccepts(stopped, f.release20Ids), false, "release 20 refuses a begun entry");
  assert.equal(earlierReleaseAccepts(stopped, f.release19Ids), false, "release 19 refuses a begun entry");

  // A check of the begun state names it pending; the next apply runs it again, then the rest, and records each.
  const messages = [];
  assert.deepEqual((await runUpgrades({ systemRoot: f.systemRoot, report: (level, message) => messages.push(message),
    upgradeChatHistoryRevisions: revisions(false) })).pending, f.tail);
  assert.ok(messages.some(message => message.includes(`${REVISIONS_ID} began in an earlier apply that stopped`)), messages.join("\n"));
  runs.length = 0;
  seen.length = 0;
  assert.deepEqual((await runUpgrades({ systemRoot: f.systemRoot, apply: true, report() {},
    upgradeChatHistoryRevisions: revisions(false) })).applied, f.tail);
  assert.deepEqual(runs, [false, true]);
  assert.equal(seen[0].begunAt, stopped.applied.at(-1).begunAt, "the resumed upgrade keeps its first begun time");
  const first = stopped.applied.at(-1).begunAt;
  assert.deepEqual(begunTimes, [null, null, first, first, first, first]);
  const done = await f.readLedger();
  assert.deepEqual(done.applied.slice(-f.tail.length).map(entry => entry.id), f.tail);
  for (const entry of done.applied) {
    assert.deepEqual(Object.keys(entry).sort(), ["completedAt", "id"]);
  }
  assert.deepEqual((await runUpgrades({ systemRoot: f.systemRoot, apply: true, report() {} })).applied, []);
});

// An apply copies every file it changes into its backups, before and after, once it has begun: a disk that cannot hold
// them would stop it there, every rerun the same. Its check counts them, and what one upgrade stages again, against the
// free space each filesystem has (statfs, made small here as a full disk shows it), and refuses before anything changes.
test("an apply whose backups and staged files do not fit is refused by its check, before anything is recorded begun", async t => {
  const f = await stateBeforeRevisions(t);
  const file = path.join(f.systemRoot, "notes.txt");
  const original = "o".repeat(64 * 1024);
  await writeFile(file, original);
  const revisions = context => publishStateUpgradeFiles({ ...context,
    prepareUpdates: async () => [{ filePath: file, original, contents: "n".repeat(64 * 1024) }] });
  const before = await readFile(f.ledgerPath, "utf8");
  const real = fsPromises.statfs;
  fsPromises.statfs = async (...args) => ({ ...await real(...args), bavail: 4, bsize: 4096 });
  syncBuiltinESMExports();
  try {
    for (const apply of [false, true]) {
      await assert.rejects(runUpgrades({ systemRoot: f.systemRoot, apply, report() {},
        upgradeChatHistoryRevisions: revisions }), /Not enough free space for this apply/u, `apply: ${apply}`);
    }
  } finally {
    fsPromises.statfs = real;
    syncBuiltinESMExports();
  }
  assert.equal(await readFile(f.ledgerPath, "utf8"), before, "nothing is recorded begun");
  assert.equal(await readFile(file, "utf8"), original);
  // With the space there, the same apply runs.
  assert.deepEqual((await runUpgrades({ systemRoot: f.systemRoot, apply: true, report() {},
    upgradeChatHistoryRevisions: revisions })).applied.slice(0, 3), [REVISIONS_ID, MOVE_ID, REMOVAL_ID]);
  assert.equal(await readFile(file, "utf8"), "n".repeat(64 * 1024));
});

// The apply then publishes each file into the state itself, a full copy beside it renamed over it, so the state's
// filesystem also holds what the published files add (all of a new file) beside the backups and the staged copy.
test("an apply whose published files do not fit beside its backups and staged files is refused by its check", async t => {
  const f = await stateBeforeRevisions(t);
  const file = path.join(f.systemRoot, "added.txt");
  const contents = "n".repeat(64 * 1024);
  const revisions = context => publishStateUpgradeFiles({ ...context,
    prepareUpdates: async () => [{ filePath: file, original: null, contents }] });
  const before = await readFile(f.ledgerPath, "utf8");
  const real = fsPromises.statfs;
  // Room for the backups (64 KiB) and the staged copy (64 KiB), all on one filesystem here, but not for the published
  // file's 64 KiB as well.
  fsPromises.statfs = async (...args) => ({ ...await real(...args), bavail: 40, bsize: 4096 });
  syncBuiltinESMExports();
  try {
    await assert.rejects(runUpgrades({ systemRoot: f.systemRoot, apply: true, report() {},
      upgradeChatHistoryRevisions: revisions }), /Not enough free space for this apply/u);
  } finally {
    fsPromises.statfs = real;
    syncBuiltinESMExports();
  }
  assert.equal(await readFile(f.ledgerPath, "utf8"), before, "nothing is recorded begun");
  await assert.rejects(readFile(file), { code: "ENOENT" });
});

test("a refused check records nothing, so the release before still starts", async t => {
  const f = await stateBeforeRevisions(t);
  const before = await readFile(f.ledgerPath, "utf8");
  await assert.rejects(runUpgrades({ systemRoot: f.systemRoot, apply: true, report() {},
    upgradeChatHistoryRevisions: async () => { throw new Error("refused by its check"); } }), /refused by its check/u);
  assert.equal(await readFile(f.ledgerPath, "utf8"), before);
  assert.ok(earlierReleaseAccepts(await f.readLedger(), f.release19Ids));
});

test("a begun entry is only ever the ledger's last, for the next upgrade in order", async t => {
  const f = await stateBeforeRevisions(t);
  const ledger = await f.readLedger();
  const begunAt = new Date().toISOString();
  const lastId = ledger.applied.at(-1).id;
  for (const applied of [
    // Not the last entry.
    [...ledger.applied.slice(0, -1), { id: lastId, begunAt }, { id: REVISIONS_ID, completedAt: begunAt }],
    // Not the next upgrade.
    [...ledger.applied, { id: MOVE_ID, begunAt }],
    // Not a time.
    [...ledger.applied, { id: REVISIONS_ID, begunAt: "soon" }],
    // Both begun and completed.
    [...ledger.applied, { id: REVISIONS_ID, begunAt, completedAt: begunAt }]
  ]) {
    await writeFile(f.ledgerPath, JSON.stringify({ version: 1, applied }));
    await assert.rejects(runUpgrades({ systemRoot: f.systemRoot, report() {} }), /ledger/u, JSON.stringify(applied.at(-1)));
    await assert.rejects(runUpgrades({ systemRoot: f.systemRoot, apply: true, report() {} }), /ledger/u);
  }
});
