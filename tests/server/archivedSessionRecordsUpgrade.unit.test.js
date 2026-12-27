import assert from "node:assert/strict";
import { mkdir, mkdtemp, readdir, readFile, rm, truncate, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createVibe64SessionStore, VIBE64_SESSION_STATUS } from "@local/vibe64-runtime/server/sessionStore";
import * as stateUpgrades from "../../packages/vibe64-core/src/server/stateUpgrades.js";
import { upgradePlanOnFlag } from "../../packages/vibe64-terminals/src/server/planOnFlagUpgrade.js";
import { upgradePassLedgerMove } from "../../packages/vibe64-terminals/src/server/passLedgerMoveUpgrade.js";
import { upgradePassRuns } from "../../packages/vibe64-terminals/src/server/passRunUpgrade.js";
import { moveColleagueArchivedChats } from "../../packages/vibe64-colleague/src/server/archivedChatsUpgrade.js";
import { upgradePlanReviewOnly } from "../../packages/vibe64-terminals/src/server/planReviewOnlyUpgrade.js";
import { upgradeRequestsNeverWait } from "../../packages/vibe64-terminals/src/server/requestsNeverWaitUpgrade.js";
import { IO_COUNTED, bytesRead, rssGrowthDuring } from "./processIo.js";

// Since 20261203-trusted-records a session's routing request and each temporary chat's record live with its trusted
// records in the editor's private state, and stay there when the session is archived: outside its archive. The routing
// upgrades after that move (20261205-plan-review-only, 20261211-requests-never-wait) rewrite them, run here in order
// by the runner, with their real owners, on a state whose ledger records everything up to the move.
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
const owners = { upgradePlanReviewOnly, upgradeRequestsNeverWait, upgradePlanOnFlag, upgradePassLedgerMove, upgradePassRuns, moveColleagueArchivedChats };
const MiB = 1024 * 1024;
const GiB = 1024 * MiB;

// A request a release between 23 Nov and 5 Dec 2026 saved: schema version 7, waiting for the person's Continue.
const request = (fields) => JSON.stringify({ schemaVersion: 7, messageId: "m1", status: "waiting", delivery: "accepted",
  mode: "senior", stage: "implementation", workflow: true, input: { message: "Add validation." }, ...fields });
// The same request as both upgrades leave it.
const current = (fields) => JSON.stringify({ ...JSON.parse(request(fields)), schemaVersion: 8, reviewsPlan: false, status: "complete" });

async function snapshot(root, prefix = "") {
  const result = {};
  for (const entry of await readdir(root, { withFileTypes: true }).catch((error) => error.code === "ENOENT" ? [] : Promise.reject(error))) {
    const name = path.join(prefix, entry.name);
    if (entry.isDirectory()) Object.assign(result, await snapshot(path.join(root, entry.name), name));
    else result[name] = await readFile(path.join(root, entry.name), "utf8");
  }
  return result;
}

/** A state whose ledger records every upgrade up to the trusted records' move, with one project's session store. */
async function workspace(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-archived-session-records-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const systemRoot = path.join(root, "state");
  await stateUpgrades.recordStateUpgradeBaseline({ systemRoot, report() {} });
  const ledgerPath = path.join(systemRoot, "editor-private/upgrades/applied.json");
  const ledger = JSON.parse(await readFile(ledgerPath, "utf8"));
  ledger.applied = ledger.applied.slice(0, ledger.applied.findIndex((entry) => entry.id === RECORDS_ID) + 1);
  await writeFile(ledgerPath, JSON.stringify(ledger));
  const store = createVibe64SessionStore({ projectContextRoot: systemRoot, projectRuntimeRoot: path.join(systemRoot, "projects/project-one") });
  return { systemRoot, store };
}

/** A session with Main chat's request and a temporary chat's, archived as a release after the move archives one. */
async function archivedSession(store, sessionId, { saved = request } = {}) {
  await store.createSession({ sessionId, runtimeKind: "genesis" });
  await store.writeMetadataValue(sessionId, "assistant_routing_request", saved({ messageId: `${sessionId}-main` }));
  await store.writeSessionConversation(sessionId, "helper", { title: "Helper",
    routingMetadata: { assistant_routing_request: saved({ messageId: `${sessionId}-helper` }) } });
  await store.writeStatus(sessionId, VIBE64_SESSION_STATUS.ARCHIVED);
  await store.publishSessionArchive(sessionId);
  const { trustedRecordsRoot } = store.paths(sessionId);
  return { main: path.join(trustedRecordsRoot, "assistant_routing_request"), helper: path.join(trustedRecordsRoot, "conversations", "helper.json") };
}

const run = (systemRoot, apply) => stateUpgrades.runStateUpgrades({ systemRoot, apply, report() {}, ...owners });

/** The request a private record holds: the value itself, or a temporary chat's record's routing request. */
async function savedRequest(filePath) {
  const text = await readFile(filePath, "utf8");
  return JSON.parse(filePath.endsWith(".json") ? JSON.parse(text).routingMetadata.assistant_routing_request : text);
}

test("an archived session's private chat records are only read by the routing upgrades' check, and backed up before the apply rewrites them", async (t) => {
  const { systemRoot, store } = await workspace(t);
  const records = await archivedSession(store, "kept");
  const originals = {};
  for (const filePath of Object.values(records)) originals[filePath] = await readFile(filePath, "utf8");
  assert.ok((await readdir(store.paths().archivedSessionsRoot)).includes("kept.tar.gz"), "the session is archived");
  assert.equal(originals[records.helper].includes("kept-helper"), true, "its chat's record stays in the private state");

  const before = await snapshot(systemRoot);
  const check = await run(systemRoot, false);
  assert.deepEqual(check.pending, [REVIEW_ONLY_ID, NEVER_WAIT_ID, PLAN_ON_FLAG_ID, PASS_LEDGERS_ID, SESSION_RENEWAL_RECORDS_ID, SESSION_REPOSITORY_RECORDS_ID, HELPER_OWNERS_ID, SESSION_REPOSITORY_AUTHORITY_ID, REPOSITORY_WORKFLOW_PRIVATE_ID, PLANNED_RESTARTS_PRIVATE_ID, LEARNER_RECORDS_PRIVATE_ID, ASSISTANT_SETTINGS_PRIVATE_ID, SESSION_CREATORS_ID, PROJECT_RECORDS_PRIVATE_ID, CRASH_RECORDS_PRIVATE_ID, PERSONAL_PROFILE_PRIVATE_ID, PROMPT_HINTS_PRIVATE_ID, HELPER_OWNERS_OTHER_KINDS_ID, PASS_LEDGERS_PRIVATE_ID, PASS_RUNS_ID, COLLEAGUE_ARCHIVED_CHATS_ID]);
  assert.deepEqual(await snapshot(systemRoot), before, "the check writes nothing, the archived session's private records included");

  const applied = await run(systemRoot, true);
  assert.deepEqual(applied.applied, [REVIEW_ONLY_ID, NEVER_WAIT_ID, PLAN_ON_FLAG_ID, PASS_LEDGERS_ID, SESSION_RENEWAL_RECORDS_ID, SESSION_REPOSITORY_RECORDS_ID, HELPER_OWNERS_ID, SESSION_REPOSITORY_AUTHORITY_ID, REPOSITORY_WORKFLOW_PRIVATE_ID, PLANNED_RESTARTS_PRIVATE_ID, LEARNER_RECORDS_PRIVATE_ID, ASSISTANT_SETTINGS_PRIVATE_ID, SESSION_CREATORS_ID, PROJECT_RECORDS_PRIVATE_ID, CRASH_RECORDS_PRIVATE_ID, PERSONAL_PROFILE_PRIVATE_ID, PROMPT_HINTS_PRIVATE_ID, HELPER_OWNERS_OTHER_KINDS_ID, PASS_LEDGERS_PRIVATE_ID, PASS_RUNS_ID, COLLEAGUE_ARCHIVED_CHATS_ID]);
  assert.deepEqual(await savedRequest(records.main), JSON.parse(current({ messageId: "kept-main" })));
  assert.deepEqual(await savedRequest(records.helper), JSON.parse(current({ messageId: "kept-helper" })));
  const backups = path.join(stateUpgrades.upgradeBackupsRoot(systemRoot), REVIEW_ONLY_ID);
  for (const [filePath, original] of Object.entries(originals)) {
    const relative = path.relative(systemRoot, filePath);
    assert.equal(await readFile(path.join(backups, "before", relative), "utf8").catch(() => null), original,
      `${relative}: the apply keeps its original bytes before rewriting it`);
  }
});

test("a session still open beside an archived one, both saved at schema version 7, take the routing upgrades in one apply", async (t) => {
  const { systemRoot, store } = await workspace(t);
  const records = await archivedSession(store, "kept");
  await store.createSession({ sessionId: "open", runtimeKind: "genesis" });
  await store.writeMetadataValue("open", "assistant_routing_request", request({ messageId: "open-main" }));

  const check = await run(systemRoot, false);
  assert.deepEqual(check.pending, [REVIEW_ONLY_ID, NEVER_WAIT_ID, PLAN_ON_FLAG_ID, PASS_LEDGERS_ID, SESSION_RENEWAL_RECORDS_ID, SESSION_REPOSITORY_RECORDS_ID, HELPER_OWNERS_ID, SESSION_REPOSITORY_AUTHORITY_ID, REPOSITORY_WORKFLOW_PRIVATE_ID, PLANNED_RESTARTS_PRIVATE_ID, LEARNER_RECORDS_PRIVATE_ID, ASSISTANT_SETTINGS_PRIVATE_ID, SESSION_CREATORS_ID, PROJECT_RECORDS_PRIVATE_ID, CRASH_RECORDS_PRIVATE_ID, PERSONAL_PROFILE_PRIVATE_ID, PROMPT_HINTS_PRIVATE_ID, HELPER_OWNERS_OTHER_KINDS_ID, PASS_LEDGERS_PRIVATE_ID, PASS_RUNS_ID, COLLEAGUE_ARCHIVED_CHATS_ID],
    "a check leaves a version 7 request to plan-review-only, still to run before requests-never-wait");
  const applied = await run(systemRoot, true);
  assert.deepEqual(applied.applied, [REVIEW_ONLY_ID, NEVER_WAIT_ID, PLAN_ON_FLAG_ID, PASS_LEDGERS_ID, SESSION_RENEWAL_RECORDS_ID, SESSION_REPOSITORY_RECORDS_ID, HELPER_OWNERS_ID, SESSION_REPOSITORY_AUTHORITY_ID, REPOSITORY_WORKFLOW_PRIVATE_ID, PLANNED_RESTARTS_PRIVATE_ID, LEARNER_RECORDS_PRIVATE_ID, ASSISTANT_SETTINGS_PRIVATE_ID, SESSION_CREATORS_ID, PROJECT_RECORDS_PRIVATE_ID, CRASH_RECORDS_PRIVATE_ID, PERSONAL_PROFILE_PRIVATE_ID, PROMPT_HINTS_PRIVATE_ID, HELPER_OWNERS_OTHER_KINDS_ID, PASS_LEDGERS_PRIVATE_ID, PASS_RUNS_ID, COLLEAGUE_ARCHIVED_CHATS_ID]);
  assert.deepEqual(JSON.parse(await store.readMetadataValue("open", "assistant_routing_request")), JSON.parse(current({ messageId: "open-main" })));
  assert.deepEqual(await savedRequest(records.main), JSON.parse(current({ messageId: "kept-main" })));
  assert.deepEqual(await savedRequest(records.helper), JSON.parse(current({ messageId: "kept-helper" })));
});

async function put(root, relative, contents) {
  await mkdir(path.dirname(path.join(root, relative)), { recursive: true });
  await writeFile(path.join(root, relative), contents);
}

test("the routing upgrades read, hold and take the same for one archived session's changed records beside GBs and thousands of files they leave", IO_COUNTED, async (t) => {
  const runs = {};
  for (const [name, large] of [["small", false], ["large", true]]) {
    const { systemRoot, store } = await workspace(t);
    const records = await archivedSession(store, "kept");
    // An archived session already current, which the upgrades open and leave (they open every archive by design, so
    // their time grows with the archives, as their guide says: the same number here), and GBs of other projects'
    // archives and thousands of private records beside, which they never read.
    await archivedSession(store, "current-0", { saved: current });
    for (let index = 0; index < (large ? 3000 : 3); index += 1) {
      await put(systemRoot, `editor-private/projects/other/sessions/s${index}/assistant_routing_request`, request({ messageId: `s${index}` }));
    }
    for (let index = 0; index < (large ? 4 : 1); index += 1) {
      const archive = path.join(systemRoot, `editor-private/project-archives/p${index}/20261101T100000000Z-p${index}/runtime-state.tgz`);
      await put(systemRoot, path.relative(systemRoot, archive), "");
      await truncate(archive, large ? GiB : MiB);
    }
    const readBefore = bytesRead();
    const started = performance.now();
    const { rssGrowth } = await rssGrowthDuring(async () => {
      await run(systemRoot, false);
      await run(systemRoot, true);
    });
    runs[name] = { read: bytesRead() - readBefore, ms: Math.round(performance.now() - started), rssGrowth };
    assert.deepEqual(await savedRequest(records.helper), JSON.parse(current({ messageId: "kept-helper" })));
    const manifest = JSON.parse(await readFile(path.join(stateUpgrades.upgradeBackupsRoot(systemRoot), REVIEW_ONLY_ID, "manifest.json"), "utf8"));
    assert.deepEqual(manifest.files.map((file) => file.path).sort(),
      Object.values(records).map((file) => path.relative(systemRoot, file)).sort(),
      "the apply publishes the changed archived session's private records, and nothing it leaves: no archive is repacked");
  }
  const summary = JSON.stringify(runs);
  assert.ok(runs.large.read - runs.small.read < 2 * MiB, `read grows with what the upgrades leave: ${summary}`);
  assert.ok(runs.large.rssGrowth - runs.small.rssGrowth < 96 * MiB, `memory grows: ${summary}`);
  // No wall-clock bound: what the upgrades read and the memory they grow prove they do no work for what they leave, and
  // the time is in the diagnostic (a slow host must not fail this; the test's own limit still stops a hang).
  t.diagnostic(summary);
});
