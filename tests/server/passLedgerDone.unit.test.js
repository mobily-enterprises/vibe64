// A pass's plan completes only when every line of its ledger is ticked or left out (the owner's design, 24 Dec 2026):
// its Review and Deslop's `complete` is refused while one is unread, naming them and saying how to go on, and while a
// file the AI left out on its own waits for the person's Leave out in Passes; a declared rule's leave-out needs no one
// (security pass, 24 Dec 2026, the owner's decision 34). Once it
// completes, Vibe64 archives it and has Genesis record the ledger's pass, `passes done <pass> --commit`, at the commit
// Vibe64 already records passes at (sessionPassRecords.js), once. A plan with no pass ledger completes as before.
// Genesis stands in here, writing and committing its record as Genesis's pass-record.js does.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { silentLogger } from "@jskit-ai/kernel/server/runtime/logger";

import { createAssistantRoutingPlanFinish } from "../../packages/vibe64-terminals/src/server/assistantRoutingPlanFinish.js";
import { manageWorkPlan, planDirectory, readPlanFinish, readWorkPlan } from "../../packages/vibe64-terminals/src/server/assistantWorkPlan.js";
import { appendPassTicks, createPassLedger, leavePassLedgerFilesOut, readPassLedger } from "../../packages/vibe64-terminals/src/server/passLedger.js";
import { createAgentPassCommand } from "../../packages/vibe64-terminals/src/server/passLedgerCommands.js";
import { createProjectPasses } from "../../packages/vibe64-terminals/src/server/projectPasses.js";
import { createServiceState } from "../../packages/vibe64-terminals/src/server/serviceState.js";
import { createServiceSessionWork } from "../../packages/vibe64-terminals/src/server/serviceSessionWork.js";
import { commandRunner, git } from "./connectedCopiesTestHelpers.js";
import { coverItems } from "../fixtures/planItemCoverage.js";
import { withSessionWorkOperationsInProcess } from "./sessionWorkOperationsInProcess.js";

const PASS = "security-pass";
const IDENTITY = {
  GIT_AUTHOR_EMAIL: "vibe64@example.test",
  GIT_AUTHOR_NAME: "Vibe64 Test",
  GIT_COMMITTER_EMAIL: "vibe64@example.test",
  GIT_COMMITTER_NAME: "Vibe64 Test"
};
const PERSON = { id: "person-1", username: "person" };
const PLAN = "# Security pass\n\n- [x] 1. Guard the app's pages\n";
const tick = (file) => ({ path: file, at: "2026-12-24T10:00:00.000Z", agent: "helper", transcript: "helper.jsonl" });

/**
 * Genesis's `passes done <pass> --commit`: records the named pass in genesis/passes.json and commits that file alone,
 * "Pass finished: Security pass at <HEAD's short id>". `asked` lists what each call named.
 */
function genesisPassesDone(asked) {
  return async ({ projectRoot, ...named }) => {
    asked.push(named);
    if (named.pass !== PASS) return { recorded: [], commit: null };
    const head = await git(projectRoot, ["rev-parse", "HEAD"]);
    await mkdir(path.join(projectRoot, "genesis"), { recursive: true });
    await writeFile(path.join(projectRoot, "genesis/passes.json"), `${JSON.stringify({ [PASS]: { lastRun: "2026-12-24T11:00:00Z" } })}\n`);
    await git(projectRoot, ["add", "genesis/passes.json"]);
    await git(projectRoot, ["commit", "-m", `Pass finished: Security pass at ${head.slice(0, 7)}`]);
    return { recorded: [PASS], commit: await git(projectRoot, ["rev-parse", "HEAD"]) };
  };
}

/** A session with its pass's work committed, the session work service over it, and Genesis standing in. */
async function session(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-pass-ledger-done-"));
  t.after(() => rm(root, { force: true, recursive: true }));
  const remote = path.join(root, "remote.git");
  const source = path.join(root, "session");
  await git(root, ["init", "--bare", "--initial-branch=main", remote]);
  await git(root, ["clone", remote, source]);
  await writeFile(path.join(source, "app.txt"), "app\n");
  await git(source, ["add", "app.txt"]);
  await git(source, ["commit", "-m", "initial"]);
  await git(source, ["push", "origin", "main"]);
  const base = await git(source, ["rev-parse", "HEAD"]);
  await git(source, ["checkout", "-b", "vibe64/session-1"]);
  await writeFile(path.join(source, "app.txt"), "app, guarded\n");
  await git(source, ["commit", "-am", "Guard the app"]);
  const sessionRecord = { metadata: { base_branch: "main", base_commit: base, source_path: source }, sessionId: "session-1", sourcePath: source };
  const stateRoot = path.join(root, "state");
  const metadata = new Map();
  const runtime = {
    store: {
      deleteMetadataValue: async (_sessionId, name) => { metadata.delete(name); },
      paths: () => ({ conversationsRoot: path.join(stateRoot, "conversations"), sessionRoot: stateRoot }),
      readMetadataValue: async (_sessionId, name) => metadata.get(name) || "",
      writeMetadataValue: async (_sessionId, name, value) => { metadata.set(name, value); }
    }
  };
  const context = { runtime, session: sessionRecord };
  const project = {
    readCurrentProject: async () => ({
      githubRepository: { cloneUrl: remote, fullName: "example/shop" },
      repository: { defaultBranch: "main", mode: "github" },
      repositoryMode: "github",
      slug: "shop"
    }),
    runProjectSourceExclusive: (operation) => operation()
  };
  const asked = [];
  const runCommand = withSessionWorkOperationsInProcess(commandRunner, IDENTITY, { recordPassFinished: genesisPassesDone(asked) });
  const work = createServiceSessionWork({
    agentConversations: {},
    codexGitCommand: { sessionWorkSaveContext: async () => ({ commandOptions: {}, runCommand }) },
    env: {},
    logger: silentLogger,
    project,
    sessionAccess: { sessionContext: async (_sessionId, input) => ({ runtime: input.runtime || runtime, session: input.session || sessionRecord }) },
    sessionAgent: {},
    state: createServiceState({ readClaudeAccountStatus: async () => ({ loggedIn: false }) }),
    workspacePreparation: {},
    workspaceSetup: {}
  });
  const finish = createAssistantRoutingPlanFinish({
    onPlanCompleted: () => "",
    publish: async () => {},
    records: { save: async () => {}, writeNotice: async () => {} },
    finishPlanPass: work.finishArchivedPlan
  });
  const planFolder = planDirectory(context);
  return {
    asked,
    context,
    planFolder,
    source,
    /** The pass's ledger, as its start makes it. */
    ledger: (lines) => createPassLedger(planFolder, {
      pass: PASS, request: "Security pass the whole app.", run: "first", base, start: "2026-12-24T09:00:00.000Z"
    }, lines),
    /** A plan, every item proven and covered, made current. */
    async plan(text = PLAN) {
      await manageWorkPlan(context, { operation: "new", text, expectedRevision: "", expectedProgressRevision: "", archiveCurrent: true }, "senior");
      await coverItems(context);
      return readWorkPlan(context);
    },
    /** Its Review and Deslop completes it. */
    complete: (plan) => manageWorkPlan(context, {
      operation: "complete", expectedRevision: plan.revision, expectedProgressRevision: plan.progressRevision
    }, "review"),
    /** Vibe64 archives the completed plan, as after its final check. */
    archive: (completed) => finish.archiveCompletedPlan(context, { messageId: "m1", submittedBy: PERSON }, completed),
    subject: () => git(source, ["log", "-1", "--format=%s"])
  };
}

test("a pass's plan with an unread ledger line can't complete; the refusal names it and says how to go on", async (t) => {
  const f = await session(t);
  await f.ledger([{ path: "app.txt" }, { path: "lib.txt" }, { path: "package-lock.json", state: "left-out", info: "lockfile" }]);
  await appendPassTicks(f.planFolder, PASS, [tick("lib.txt")]);
  const plan = await f.plan();

  await assert.rejects(f.complete(plan), (error) => {
    assert.equal(error.code, "vibe64_work_plan_pass_unread");
    assert.match(error.message, /security-pass pass has 1 unread file on its ledger/u);
    assert.match(error.message, /: app\.txt\./u);
    assert.doesNotMatch(error.message, /lib\.txt|package-lock/u);
    assert.match(error.message, /vibe64-helper pass tick/u);
    assert.match(error.message, /vibe64-helper pass leave-out --reason <why> <file>\.\.\., which waits for the person/u);
    assert.deepEqual(error.params, { pass: PASS, unread: 1, paths: ["app.txt"] });
    return true;
  });
  assert.equal((await readWorkPlan(f.context)).status, "active", "the plan stays active");
});

test("the refusal names up to 20 unread files and counts them all", async (t) => {
  const f = await session(t);
  const files = Array.from({ length: 25 }, (_, index) => `src/file-${String(index).padStart(2, "0")}.js`);
  await f.ledger(files.map((file) => ({ path: file })));

  await assert.rejects(f.complete(await f.plan()), (error) => {
    assert.match(error.message, /25 unread files/u);
    assert.match(error.message, /src\/file-19\.js, and 5 more\./u);
    assert.doesNotMatch(error.message, /src\/file-20\.js/u);
    assert.deepEqual(error.params.paths, files.slice(0, 20));
    return true;
  });
});

test("once its last line is ticked, the pass's plan completes and Genesis records the ledger's pass, once", async (t) => {
  const f = await session(t);
  await f.ledger([{ path: "app.txt" }, { path: "lib.txt" }]);
  await appendPassTicks(f.planFolder, PASS, [tick("lib.txt")]);
  const plan = await f.plan();
  await assert.rejects(f.complete(plan), { code: "vibe64_work_plan_pass_unread" });
  const guarded = await git(f.source, ["rev-parse", "HEAD"]);

  await appendPassTicks(f.planFolder, PASS, [tick("app.txt")]);
  const completed = await f.complete(plan);
  assert.equal(completed.status, "completed");
  assert.equal(await f.archive(completed), true);

  assert.deepEqual(f.asked, [{ pass: PASS }], "Genesis is asked for the ledger's pass by its id");
  assert.equal(await f.subject(), `Pass finished: Security pass at ${guarded.slice(0, 7)}`);
  assert.equal(await git(f.source, ["rev-parse", "HEAD^"]), guarded, "recorded at the commit the pass's work ends with");
  assert.deepEqual(JSON.parse(await readFile(path.join(f.source, "genesis/passes.json"), "utf8")), { [PASS]: { lastRun: "2026-12-24T11:00:00Z" } });
  const [archived] = (await manageWorkPlan(f.context, { operation: "history" }, "user")).history;
  assert.deepEqual((await readPlanFinish(f.context, archived.id)).recorded, [PASS]);

  // The pass is finished: the next plan has no pass of its own, and records nothing again.
  const next = await f.complete(await f.plan("# Tidy the inbox\n\n- [x] 1. Sort messages by date\n"));
  await f.archive(next);
  assert.deepEqual(f.asked, [{ pass: PASS }]);
});

/** The session's AI's `vibe64-helper pass`, over the session's store; it never ticks here. */
const agentPass = (f) => createAgentPassCommand({
  runInSessionProject: (_sessionId, operation) => operation({ store: f.context.runtime.store, sourceRoot: f.source }),
  coverageFor: async () => assert.fail("nothing here ticks"),
  ledgerChanged: () => {}
});
/** The chat's Passes over the session, where the person's own Leave out and Add are. */
const personPasses = (f, changes = []) => createProjectPasses({
  sessionContext: async () => ({ runtime: f.context.runtime, session: f.context.session }),
  ledgerChanged: (change) => changes.push(change)
});

// Security pass, 24 Dec 2026 (the owner's decision 34): `vibe64-helper pass leave-out` is the AI's own command line, so a
// file it leaves out, `--person` or not, settles nothing: the pass waits for the person's own Leave out or Add.
test("a file the AI leaves out on its own, --person or not, keeps the pass's plan from completing: it waits for the person", async (t) => {
  const f = await session(t);
  await f.ledger([{ path: "app.txt" }, { path: "vendor/big.js" }, { path: "notes.md" }]);
  await appendPassTicks(f.planFolder, PASS, [tick("app.txt")]);
  const command = agentPass(f);
  const answer = await command("session-1", { args: ["leave-out", "--reason", "vendored", "vendor/big.js"] });
  assert.match(answer.text, /Left out, waiting for the person: vendor\/big\.js/u);
  assert.match(answer.text, /Leave out or Add each in the chat's Passes/u);
  await command("session-1", { args: ["leave-out", "--person", "--reason", "notes", "notes.md"] });
  const plan = await f.plan();

  await assert.rejects(f.complete(plan), (error) => {
    assert.equal(error.code, "vibe64_work_plan_pass_waiting");
    assert.match(error.message, /security-pass pass has 2 files the AI left out that wait for the person/u);
    assert.match(error.message, /: vendor\/big\.js, notes\.md\./u);
    assert.match(error.message, /they Leave out or Add each in the chat's Passes/u);
    assert.deepEqual(error.params, { pass: PASS, waiting: 2, paths: ["vendor/big.js", "notes.md"] });
    return true;
  });
  assert.equal((await readWorkPlan(f.context)).status, "active", "the plan stays active");
  assert.deepEqual(f.asked, [], "the pass is not recorded");
});

test("the person's Leave out in Passes settles what the AI left out, and the pass's plan completes and is recorded", async (t) => {
  const f = await session(t);
  await f.ledger([{ path: "app.txt" }, { path: "vendor/big.js" }]);
  await appendPassTicks(f.planFolder, PASS, [tick("app.txt")]);
  await agentPass(f)("session-1", { args: ["leave-out", "--person", "--reason", "vendored", "vendor/big.js"] });
  const plan = await f.plan();
  await assert.rejects(f.complete(plan), { code: "vibe64_work_plan_pass_waiting" });

  const changes = [];
  const decided = await personPasses(f, changes).decidePassFiles("session-1", { pass: PASS, decision: "leave-out", files: ["vendor/big.js"] });
  assert.deepEqual([decided.ok, decided.changed, decided.ledger.waiting], [true, ["vendor/big.js"], []]);
  assert.equal(changes.length, 1, "the pass pages are told once");
  assert.deepEqual((await readPassLedger(f.planFolder, PASS)).files.get("vendor/big.js"),
    { state: "left-out", info: "left out (the person, on the pass's page)", tick: null });
  await f.archive(await f.complete(plan));

  assert.deepEqual(f.asked, [{ pass: PASS }]);
  assert.match(await f.subject(), /^Pass finished: Security pass at /u);
});

// The owner's condition: what a pass's start leaves out by the ledger's declared rules stays automatic, so a pass never
// stalls overnight waiting for the person.
test("files the ledger leaves out by its declared rules let the pass's plan complete without the person", async (t) => {
  const f = await session(t);
  const rules = ["deleted", "link", "not-a-file", "lockfile", "genesis", "pass", "generated", "empty", "binary"];
  await f.ledger([{ path: "app.txt" }, ...rules.map((rule) => ({ path: `left/${rule}`, state: "left-out", info: rule }))]);
  await appendPassTicks(f.planFolder, PASS, [tick("app.txt")]);
  const ledger = await readPassLedger(f.planFolder, PASS);
  assert.deepEqual([ledger.leftOut, ledger.waiting], [rules.length, 0]);

  await f.archive(await f.complete(await f.plan()));
  assert.deepEqual(f.asked, [{ pass: PASS }]);
});

// A ledger stored before this change keeps working: a line `--person` wrote then ("(the person)", the AI's in the
// person's name) is shown as waiting, with its reason, never dropped, and the person settles it as any other.
test("a leave-out stored before the person's own action existed is shown as waiting with its reason, never lost", async (t) => {
  const f = await session(t);
  await f.ledger([{ path: "app.txt" }, { path: "vendor/big.js" }]);
  await appendPassTicks(f.planFolder, PASS, [tick("app.txt")]);
  await leavePassLedgerFilesOut(f.planFolder, PASS, ["vendor/big.js"], "vendored (the person)");
  const ledger = await readPassLedger(f.planFolder, PASS);
  assert.deepEqual([ledger.waitingPaths, ledger.files.get("vendor/big.js").info, ledger.leftOut], [["vendor/big.js"], "vendored (the person)", 0]);
  const plan = await f.plan();
  await assert.rejects(f.complete(plan), { code: "vibe64_work_plan_pass_waiting" });

  await personPasses(f).decidePassFiles("session-1", { pass: PASS, decision: "leave-out", files: ["vendor/big.js"] });
  await f.archive(await f.complete(plan));
  assert.deepEqual(f.asked, [{ pass: PASS }]);
});

test("a pass's plan archived before it completes leaves its ledger to the plan that goes on with the pass", async (t) => {
  const f = await session(t);
  await f.ledger([{ path: "app.txt" }]);
  const first = await f.plan();
  await manageWorkPlan(f.context, { operation: "archive", expectedRevision: first.revision, expectedProgressRevision: first.progressRevision }, "senior");

  await assert.rejects(f.complete(await f.plan()), { code: "vibe64_work_plan_pass_unread" });
  assert.deepEqual(f.asked, []);
});

test("an open ledger is its pass's plan's: a plan made after that one was set aside completes and records nothing", async (t) => {
  const f = await session(t);
  await f.ledger([{ path: "app.txt" }]);
  // The first plan made after the pass starts is the pass's, and keeps it when its title changes.
  const first = await f.plan();
  await manageWorkPlan(f.context, {
    operation: "write", text: "# Security pass over the app\n\n- [x] 1. Guard the app's pages\n",
    expectedRevision: first.revision, expectedProgressRevision: first.progressRevision
  }, "senior");
  await coverItems(f.context);
  const renamed = await readWorkPlan(f.context);
  await assert.rejects(f.complete(renamed), { code: "vibe64_work_plan_pass_unread" });
  await manageWorkPlan(f.context, {
    operation: "archive", expectedRevision: renamed.revision, expectedProgressRevision: renamed.progressRevision
  }, "senior");

  // The person sets the pass aside for other work: that plan completes, and the pass is not recorded at it.
  const other = await f.complete(await f.plan("# Tidy the inbox\n\n- [x] 1. Sort messages by date\n"));
  assert.equal(other.status, "completed");
  assert.equal(await f.archive(other), true);
  assert.deepEqual(f.asked, []);

  // The pass's plan, made again, still waits for its unread file.
  await assert.rejects(f.complete(await f.plan("# Security pass over the app\n\n- [x] 1. Guard the app's pages\n")),
    { code: "vibe64_work_plan_pass_unread" });
});

test("a plan with no pass ledger completes and archives as before, recording nothing", async (t) => {
  const f = await session(t);
  const head = await f.subject();

  const completed = await f.complete(await f.plan("# Tidy the inbox\n\n- [x] 1. Sort messages by date\n"));
  assert.equal(completed.status, "completed");
  assert.equal(await f.archive(completed), true);

  assert.deepEqual(f.asked, []);
  assert.equal(await f.subject(), head);
});
