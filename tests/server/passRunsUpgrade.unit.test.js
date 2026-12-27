import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { lstat, mkdir, mkdtemp, readdir, readFile, rename, rm, symlink, truncate, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { logPassRunEvent, passQueue, passStatus } from "genesis-compiler";
import { trustedConversationRecordPath } from "@local/vibe64-core/server/trustedSessionRecords";
import { createStateUpgradePlan } from "@local/vibe64-core/server/stateUpgradeFiles";
import { createVibe64SessionStore } from "@local/vibe64-runtime/server/sessionStore";
import passRuns from "../../packages/vibe64-core/src/server/stateUpgrades/20261226-pass-runs.js";
import { passLedgerDirectory, readWorkPlan } from "../../packages/vibe64-terminals/src/server/assistantWorkPlan.js";
import { PASS_QUEUE_SCHEMA, PASS_RUN_SCHEMA } from "../../packages/vibe64-terminals/src/server/genesisPassSchemas.js";
import { carriedPassRun } from "../../packages/vibe64-terminals/src/server/passRequestAdmission.js";
import { upgradePassRuns } from "../../packages/vibe64-terminals/src/server/passRunUpgrade.js";
import { IO_COUNTED, bytesRead } from "./processIo.js";

// 20261226-pass-runs (26 Dec 2026): passes come out of plans, and Genesis owns a pass's state (the pass contract). Each
// open pass ledger an earlier release kept in the editor's private state becomes Genesis's open run in the same place
// (`<passLedgerDirectory>/passes/<pass>/run/`, the adapter's stateDir), the chat's routing request drives it on (its
// `passRun`), the plan bound to it is archived with no pass record, a Master pass in progress becomes Genesis's queue,
// and an ended ledger moves to `<pass>/done/<runId>/`.

const sha = (text) => createHash("sha256").update(text).digest("hex");
const ID = "20261226-pass-runs";
const REQUEST_KEY = "assistant_routing_request";
const backups = (systemRoot, name = ID) => path.join(systemRoot, "upgrades/backups", name);

async function put(filePath, contents) {
  await mkdir(path.dirname(filePath), { recursive: true });
  await writeFile(filePath, contents);
}

/** Every file below root, by its path from root, with its text. */
async function snapshot(root) {
  const files = {};
  const walk = async (folder) => {
    for (const entry of await readdir(folder, { withFileTypes: true }).catch(() => [])) {
      const full = path.join(folder, entry.name);
      if (entry.isDirectory()) await walk(full);
      else if (entry.isSymbolicLink()) files[path.relative(root, full)] = "(link)";
      else files[path.relative(root, full)] = await readFile(full, "utf8");
    }
  };
  await walk(root);
  return files;
}

const exists = (filePath) => lstat(filePath).then(() => true, (error) => error.code === "ENOENT" ? false : Promise.reject(error));
const lines = (rows) => rows.map((row) => row.join("\t") + "\n").join("");
const jsonLines = async (filePath) => (await readFile(filePath, "utf8")).split("\n").filter(Boolean).map((line) => JSON.parse(line));

/** A plan pair as the plan store keeps it: its documents by revision and current.json naming them. */
async function putPlan(plansRoot, text, progress) {
  await put(path.join(plansRoot, "plan", `${sha(text)}.md`), text);
  await put(path.join(plansRoot, "progress", `${sha(progress)}.md`), progress);
  const record = { schemaVersion: 1, planRevision: sha(text), progressRevision: sha(progress) };
  await put(path.join(plansRoot, "current.json"), JSON.stringify(record) + "\n");
  // The archive identity the plan store gives this pair (assistantWorkPlan.js's pairIdentity).
  return sha("vibe64-plan-progress-v1\0" + JSON.stringify([record.planRevision, record.progressRevision]));
}

/** A state root with one project, and sessions whose managed source is a Git repository holding `files`. */
async function workspace(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-pass-runs-"));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5 }));
  const systemRoot = path.join(root, "state");
  const projectRuntimeRoot = path.join(systemRoot, "projects/project-one");
  const store = createVibe64SessionStore({ projectContextRoot: projectRuntimeRoot, projectRuntimeRoot });
  const session = async (sessionId, files) => {
    const source = path.join(root, "sources/sessions/active", sessionId, "source");
    await mkdir(source, { recursive: true });
    const git = (...args) => execFileSync("git", ["-C", source, "-c", "user.name=Test", "-c", "user.email=test@example.com", ...args], { encoding: "utf8" }).trim();
    git("init", "-q");
    for (const [name, content] of Object.entries(files)) await put(path.join(source, name), content);
    git("add", "-A");
    git("commit", "-qm", "files");
    await store.createSession({ sessionId, runtimeKind: "genesis",
      metadata: { source_path: source, source_path_authority: "managed_session_source", source_kind: "session_clone" } });
    const context = { runtime: { store }, session: { sessionId } };
    // The ledgers' folder as the editor keeps it (assistantWorkPlan.js passLedgerDirectory), and the pass state root the
    // Genesis adapter names (its stateDir): `<that>/passes`.
    const stateDir = path.join(passLedgerDirectory(context), "passes");
    const trusted = store.paths(sessionId).trustedRecordsRoot;
    return { sessionId, source, git, context, stateDir, trusted, plansRoot: path.join(store.paths().activeSessionsRoot, sessionId, "plans") };
  };
  return { root, systemRoot, store, session };
}

/** An earlier release's pass ledger (passLedger.js until 26 Dec 2026): pass.json, ledger.tsv and ticks.tsv. */
async function putLedger(stateDir, record, listed, ticks, extra = {}) {
  const folder = path.join(stateDir, record.pass);
  await put(path.join(folder, "ledger.tsv"), typeof listed === "string" ? listed : lines(listed));
  await put(path.join(folder, "ticks.tsv"), lines(ticks));
  await put(path.join(folder, "pass.json"), JSON.stringify({ schemaVersion: 1, ...record }) + "\n");
  for (const [name, value] of Object.entries(extra)) await put(path.join(folder, name), JSON.stringify({ schemaVersion: 1, ...value }) + "\n");
  return folder;
}

/** A saved routing request (schema 8) as an earlier release left it, a plan's step that ended. */
const planRequest = (fields = {}) => ({
  schemaVersion: 8, messageId: "m-1", input: { message: "Security pass the whole app." }, mode: "senior", resolvedMode: "senior",
  status: "complete", delivery: "accepted", reason: "review", workflow: true, stage: "implementation", planInvolved: true,
  reviewsPlan: false, workPlan: { revision: "a".repeat(64), status: "active" }, ...fields
});

const putMainRequest = (s, request) => put(path.join(s.trusted, REQUEST_KEY), JSON.stringify(request) + "\n");
const mainRequest = async (s) => JSON.parse(await readFile(path.join(s.trusted, REQUEST_KEY), "utf8"));
const chatRecordPath = (s, id) => trustedConversationRecordPath(s.trusted, id);
const putChatRequest = (s, id, request) => put(chatRecordPath(s, id), JSON.stringify({
  conversationId: id, createdAt: "2026-12-20T00:00:00.000Z", routingMetadata: { [REQUEST_KEY]: JSON.stringify(request) }
}) + "\n");
const chatRequest = async (s, id) => JSON.parse(JSON.parse(await readFile(chatRecordPath(s, id), "utf8")).routingMetadata[REQUEST_KEY]);

/** Genesis's own read of a converted run (its `pass status`, the installed genesis-compiler's). */
const genesisStatus = (s, stateDir, pass = null) => passStatus({ projectRoot: s.source, rootMode: "directory", stateDir, ...(pass ? { pass } : {}) });

/** Whether the person's next message carries the run on (the pass driver's carriedPassRun), Genesis answering. */
const carries = (s, stateDir, request) => carriedPassRun({ status: (_context, { pass }) => genesisStatus(s, stateDir, pass) },
  s.context, request, { messageId: "m-next", message: "Go on." });

const blobOf = (session, file) => session.git("hash-object", file);
const run = (systemRoot, apply, backupRoot = backups(systemRoot), extra = {}) =>
  passRuns.run({ systemRoot, backupRoot, report: () => {}, upgradePassRuns, apply, ...extra });
/** One run that keeps what it reports. */
async function reported(systemRoot, apply, extra = {}) {
  const reports = [];
  await run(systemRoot, apply, backups(systemRoot), { report: (level, message) => reports.push({ level, message }), ...extra });
  return reports;
}

test("the pass state's schemas are named once", () => {
  assert.equal(PASS_RUN_SCHEMA, "genesis.pass.v1");
  assert.equal(PASS_QUEUE_SCHEMA, "genesis.pass-queue.v1");
  assert.equal(passRuns.id, ID);
});

test("the upgrade needs its owner, which the candidate upgrade-state command supplies", async (t) => {
  const { systemRoot } = await workspace(t);
  await assert.rejects(passRuns.run({ systemRoot, backupRoot: backups(systemRoot), report: () => {}, apply: false }),
    /candidate upgrade-state command/u);
});

// (1) A Security pass mid-plan: some files ticked, one the AI left out waiting for the person, a run since the pass's
// own since-last commit, and the plan bound to it with unticked items, building.
test("a plan-bound Security pass mid-plan becomes its open run, which the chat's next message carries on; its plan is archived, unrecorded", async (t) => {
  const { systemRoot, session } = await workspace(t);
  const security = await session("security", { "src/api.js": "export const api = 1;\n", "src/auth.js": "export const auth = 1;\n",
    "src/view.js": "export const view = 1;\n", "package-lock.json": "{}\n", "docs/notes.md": "# Notes\n" });
  // The pass's since-last commit: the commit Genesis recorded it done at, which a next run's ledger counts from
  // (passLedgerStart.js runFrom: the full id of Genesis's `since-last` run's commit).
  const since = security.git("rev-parse", "HEAD");
  await put(path.join(security.source, "src/api.js"), "export const api = 2;\n");
  security.git("commit", "-qam", "change the api");
  const head = security.git("rev-parse", "HEAD");
  const request = `Security pass: the changes since commit ${since.slice(0, 7)}, judged against the whole app.`;
  await putLedger(security.stateDir,
    { pass: "security-pass", request, run: "since", base: head, since, start: "2026-12-25T10:15:00.000Z" },
    [["src/api.js", "unread", "1-1"], ["src/auth.js", "unread", ""], ["src/view.js", "unread", ""], ["package-lock.json", "left-out", "lockfile"],
      ["docs/notes.md", "left-out", "only notes (agent main)"]],
    [["src/api.js", "2026-12-25T10:20:00.000Z", "main", "transcript-1"], ["src/auth.js", "2026-12-25T10:21:00.000Z", "helper:a1", "transcript-2"]],
    { "plan.json": { title: "Security pass" } });
  const PLAN = "Status: active\n# Security pass\n\n- [x] Fix: refuse other people's orders\n  Tests: `tests/orders.test.js`\n- [ ] Fix: bound the session cookie\n";
  const archiveId = await putPlan(security.plansRoot, PLAN, "# Progress\n\n- Read the api.\n");
  await put(path.join(security.plansRoot, "state.json"), JSON.stringify({ schemaVersion: 2, on: true, phase: "building", at: "2026-12-25T10:30:00.000Z" }) + "\n");
  await put(path.join(security.plansRoot, "item-checks.json"), JSON.stringify({ schemaVersion: 1, records: [] }) + "\n");
  // The plan's request: its turn ended asking the person, the plan building.
  await putMainRequest(security, planRequest({ task: "security-pass", planReview: true, checkAfterAnswer: true }));
  const sourceBefore = await snapshot(security.source);

  const before = await snapshot(systemRoot);
  await run(systemRoot, false);
  assert.deepEqual(await snapshot(systemRoot), before, "the check changes nothing");

  await run(systemRoot, true);
  const runFolder = path.join(security.stateDir, "security-pass", "run");
  const runId = "security-pass-20261225T101500Z";
  assert.deepEqual(JSON.parse(await readFile(path.join(runFolder, "run.json"), "utf8")), {
    schema: PASS_RUN_SCHEMA, runId, pass: "security-pass", title: "Security pass",
    scope: { kind: "since", since }, startCommit: head, startedAt: "2026-12-25T10:15:00.000Z", request, queueId: null
  }, "a since run keeps its pass's own since-last commit, so its finish still records");
  assert.equal(await readFile(path.join(runFolder, "ledger.tsv"), "utf8"), lines([["src/api.js", "unread", "1-1"], ["src/auth.js", "unread", ""],
    ["src/view.js", "unread", ""], ["package-lock.json", "left-out", "lockfile"], ["docs/notes.md", "waiting", "only notes (agent main)"]]),
  "one line per path: the AI's own leave-out waits for the person in the contract's own state");
  assert.equal(await readFile(path.join(runFolder, "ticks.tsv"), "utf8"), lines([
    ["src/api.js", "2026-12-25T10:20:00.000Z", "host:vibe64", blobOf(security, "src/api.js")],
    ["src/auth.js", "2026-12-25T10:21:00.000Z", "host:vibe64", blobOf(security, "src/auth.js")]
  ]), "each tick is the editor's (host:vibe64), with its file's blob");
  assert.deepEqual(await jsonLines(path.join(runFolder, "steps.jsonl")), [
    { step: "started", at: "2026-12-25T10:15:00.000Z", by: "host:vibe64", evidence: { migrated: ID, files: 5 } }
  ], "an unread file and a waiting one: started only");
  assert.equal(await exists(path.join(runFolder, "findings.jsonl")), false, "no findings yet: the contract reads none as none");
  assert.deepEqual((await readdir(path.join(security.stateDir, "security-pass"))).sort(), ["run"], "pass.json, plan.json and the old ledger files go");

  assert.equal(await readWorkPlan(security.context), null, "the plan is no longer current");
  assert.equal(await exists(path.join(security.plansRoot, "state.json")), false, "the plan's phase goes with it");
  assert.equal(await exists(path.join(security.plansRoot, "item-checks.json")), false);
  const archived = JSON.parse(await readFile(path.join(security.plansRoot, "archive", `${archiveId}.json`), "utf8"));
  assert.deepEqual({ ...archived, archivedAt: undefined },
    { schemaVersion: 1, planRevision: sha(PLAN), progressRevision: sha("# Progress\n\n- Read the api.\n"), archivedAt: undefined });
  assert.equal(await exists(path.join(security.plansRoot, "archive", `${archiveId}.finish.json`)), false,
    "no plan finish is kept: nothing reads one now, and no archive records a pass");

  const saved = await mainRequest(security);
  const passRun = { pass: "security-pass", title: "Security pass", runId, startCommit: head, queueId: null, master: false };
  assert.deepEqual(saved, { ...planRequest({ task: "security-pass" }), passRun, workPlan: null, planInvolved: false },
    "the chat's request drives the run; the plan's step is no longer its");
  assert.deepEqual(await snapshot(security.source), sourceBefore, "the source is only read: no record commit, nothing written");

  const carried = await carries(security, security.stateDir, saved);
  assert.equal(carried?.run, saved.passRun, "the person's next message carries the run on");
  assert.equal(carried.status.run.runId, runId, "Genesis reads the converted run as its open run");
  assert.deepEqual(carried.status.ledger.waiting, [{ path: "docs/notes.md", reason: "only notes (agent main)" }]);

  const after = await snapshot(systemRoot);
  await run(systemRoot, true);
  assert.deepEqual(await snapshot(systemRoot), after, "a retry changes nothing");
  await run(systemRoot, true, backups(systemRoot, "again"));
  assert.deepEqual(await snapshot(systemRoot), after, "a second run finds nothing to convert");
});

// (2) A Data pass with all 25 files ticked and no plan, and the session's unsaved work in its source.
test("a Data pass with every file ticked and no plan is read; the source's uncommitted changes stay byte for byte", async (t) => {
  const { systemRoot, session } = await workspace(t);
  const files = Object.fromEntries(Array.from({ length: 25 }, (_, index) => [`src/file${String(index).padStart(2, "0")}.js`, `export const n = ${index};\n`]));
  const data = await session("data", files);
  // The pass's own work, uncommitted: a changed file and a new one.
  await put(path.join(data.source, "src/file03.js"), "export const n = 'changed';\n");
  await put(path.join(data.source, "src/new.js"), "export const added = true;\n");
  const sourceBefore = await snapshot(data.source);
  const status = data.git("status", "--porcelain");
  const names = Object.keys(files);
  await putLedger(data.stateDir,
    { pass: "data-pass", request: "Data pass the whole app.", run: "first", base: data.git("rev-parse", "HEAD"), since: null, start: "2026-12-24T22:00:05.120Z" },
    names.map((name) => [name, "unread", ""]),
    names.map((name, index) => [name, `2026-12-24T23:${String(index).padStart(2, "0")}:00.000Z`, "helper", `t${index}`]));
  await putMainRequest(data, planRequest({ task: "data-pass", workPlan: null, planInvolved: false }));

  await run(systemRoot, true);
  const runFolder = path.join(data.stateDir, "data-pass", "run");
  const record = JSON.parse(await readFile(path.join(runFolder, "run.json"), "utf8"));
  assert.deepEqual({ runId: record.runId, title: record.title, scope: record.scope },
    { runId: "data-pass-20261224T220005Z", title: "Data pass", scope: { kind: "whole" } });
  assert.deepEqual(await jsonLines(path.join(runFolder, "steps.jsonl")), [
    { step: "started", at: "2026-12-24T22:00:05.120Z", by: "host:vibe64", evidence: { migrated: ID, files: 25 } },
    { step: "read", at: "2026-12-24T23:24:00.000Z", by: "host:vibe64", evidence: { migrated: ID, files: 25, ticked: 25, leftOut: 0 } }
  ], "every line ticked: read, at its last tick");
  const ticks = (await readFile(path.join(runFolder, "ticks.tsv"), "utf8")).split("\n").filter(Boolean).map((line) => line.split("\t"));
  assert.deepEqual(ticks.find(([file]) => file === "src/file03.js").slice(2), ["host:vibe64", blobOf(data, "src/file03.js")],
    "a file the pass changed is ticked at the blob the run has now");
  assert.deepEqual(await snapshot(data.source), sourceBefore, "the source, its Git folder included, is unchanged byte for byte");
  assert.equal(data.git("status", "--porcelain"), status);
  assert.equal((await mainRequest(data)).passRun?.runId, "data-pass-20261224T220005Z", "the chat's request drives the run on");
});

// (3) A stuck Review plan: completed, checking and waiting, its ledger bound to whatever plan is current (no plan.json),
// so archiving it as Vibe64 did would have had Genesis record the Review.
test("a stuck Review plan is archived, unrecorded, its run is written, and its open request ends to carry the run", async (t) => {
  const { systemRoot, session } = await workspace(t);
  const review = await session("review", { "a.js": "a();\n", "b.js": "b();\n" });
  await putLedger(review.stateDir,
    { pass: "review", request: "Review the whole app.", run: "first", base: review.git("rev-parse", "HEAD"), since: null, start: "2026-12-23T08:00:00Z" },
    [["a.js", "unread", ""], ["b.js", "unread", ""], ["b.js", "left-out", "generated by the build (the person, on the pass's page)"]],
    [["a.js", "2026-12-23T08:10:00.000Z", "main", "t"]]);
  const PLAN = "Status: completed\n# Review: the whole app\n\n- [x] Fix: a() runs twice\n";
  const archiveId = await putPlan(review.plansRoot, PLAN, "# Progress\n\n");
  await put(path.join(review.plansRoot, "state.json"), JSON.stringify({ schemaVersion: 2, on: true, phase: "checking", at: "2026-12-23T09:00:00.000Z",
    waiting: { kind: "review" } }) + "\n");
  // Another plan of the same session's history is left alone.
  await put(path.join(review.plansRoot, "archive", `${"e".repeat(64)}.json`), "{}\n");
  // The plan's check request, still open as the editor stopped.
  await putMainRequest(review, planRequest({ task: "review", status: "working", planVerification: { status: "running" } }));

  await run(systemRoot, true);
  const runFolder = path.join(review.stateDir, "review", "run");
  assert.equal(JSON.parse(await readFile(path.join(runFolder, "run.json"), "utf8")).title, "Review");
  assert.deepEqual((await jsonLines(path.join(runFolder, "steps.jsonl"))).map((step) => step.step), ["started", "read"],
    "a ticked file and one the person left out: read");
  assert.equal(await readFile(path.join(runFolder, "ledger.tsv"), "utf8"),
    lines([["a.js", "unread", ""], ["b.js", "left-out", "generated by the build (the person, on the pass's page)"]]), "the last line of a path wins");
  assert.equal(await readWorkPlan(review.context), null);
  assert.equal(await exists(path.join(review.plansRoot, "state.json")), false, "the stuck check's record goes with the plan");
  assert.equal(await exists(path.join(review.plansRoot, "archive", `${archiveId}.json`)), true);
  assert.equal(await readFile(path.join(review.plansRoot, "archive", `${"e".repeat(64)}.json`), "utf8"), "{}\n");
  const saved = await mainRequest(review);
  assert.equal(saved.status, "complete", "the plan's check it ran ended with the plan");
  assert.equal(saved.planVerification, undefined);
  assert.equal((await carries(review, review.stateDir, saved))?.run.runId, "review-20261223T080000Z", "the next message carries the Review on");
});

// A ledger an editor stopped while writing: a line it cut short, and a line in no state Genesis reads.
test("a ledger is written again from its paths' states, never copied: no cut line, no stuck path", async (t) => {
  const { systemRoot, session } = await workspace(t);
  const s = await session("cut", { "a.js": "a();\n", "b.js": "b();\n", "c.js": "c();\n", "d.js": "d();\n" });
  await putLedger(s.stateDir,
    { pass: "quality-pass", request: "Quality pass the whole app.", run: "first", base: s.git("rev-parse", "HEAD"), since: null, start: "2026-12-22T01:02:03.000Z" },
    "a.js\tunread\t\nb.js\tunread\t\nb.js\tread\nd.js\tbogus\t\nc.js\tunr",
    [["a.js", "2026-12-22T01:05:00.000Z", "main", "t"], ["b.js", "2026-12-22T01:06:00.000Z", "main", "t"]]);

  await run(systemRoot, true);
  const runFolder = path.join(s.stateDir, "quality-pass", "run");
  assert.equal(await readFile(path.join(runFolder, "ledger.tsv"), "utf8"), lines([["a.js", "unread", ""], ["b.js", "unread", ""]]),
    "whole lines only, one valid line per path, ending in a newline Genesis's next line follows");
  const status = await genesisStatus(s, s.stateDir, "quality-pass");
  assert.deepEqual({ total: status.ledger.total, ticked: status.ledger.ticked, unread: status.ledger.unread }, { total: 2, ticked: 2, unread: [] },
    "Genesis reads every path as ticked: none is stuck unread");
  assert.deepEqual(status.steps.map(({ step }) => step), ["started", "read"]);
});

// A Master pass in progress: its review settled, its Security pass's ledger mid-run, the rest to do.
test("a Master pass in progress becomes Genesis's queue, verified at its end, its running pass the converted run", async (t) => {
  const { systemRoot, session } = await workspace(t);
  const master = await session("master", { "a.js": "a();\n" });
  const head = master.git("rev-parse", "HEAD");
  const request = "Master pass the whole app.";
  const log = (event) => logPassRunEvent({ projectRoot: master.source, rootMode: "directory", run: "master-pass", event });
  await log({ kind: "start", request, startCommit: head, passes: ["review", "security-pass", "ux-pass"] });
  await log({ kind: "pass-start", pass: "review", runKind: "full" });
  await log({ kind: "pass-end", pass: "review", runKind: "full", to: head, itemsTotal: 1, itemsDone: 1 });
  await log({ kind: "settled", pass: "review", seenThrough: head });
  await log({ kind: "pass-start", pass: "security-pass", runKind: "full" });
  await putLedger(master.stateDir,
    { pass: "security-pass", request: "Security pass the whole app.", run: "first", base: head, since: null, start: "2026-12-25T10:15:00.000Z" },
    [["a.js", "unread", ""]], []);
  await putMainRequest(master, planRequest({ task: "master-pass", status: "working", input: { message: request, genesisTask: "master-pass" } }));
  // A second session's Master pass request whose run log can't be read: its run is carried as a pass of its own.
  const lost = await session("lost", { "a.js": "a();\n" });
  await putLedger(lost.stateDir,
    { pass: "ux-pass", request: "User experience pass the whole app.", run: "first", base: lost.git("rev-parse", "HEAD"), since: null, start: "2026-12-25T11:00:00.000Z" },
    [["a.js", "unread", ""]], []);
  await putMainRequest(lost, planRequest({ task: "master-pass" }));

  const reports = await reported(systemRoot, true);
  const queue = JSON.parse(await readFile(path.join(master.stateDir, "queue.json"), "utf8"));
  const runId = "security-pass-20261225T101500Z";
  assert.match(queue.id, /^queue-\d{8}T\d{6}Z[0-9a-f]{4}$/u, "a queue's id as Genesis words one");
  assert.deepEqual(queue, {
    schema: PASS_QUEUE_SCHEMA, id: queue.id, request, scope: "whole", verify: "end", items: [
      { pass: "review", state: "finished", runId: null, recordCommit: head },
      { pass: "security-pass", state: "running", runId },
      { pass: "ux-pass", state: "queued", runId: null }
    ]
  });
  assert.equal(JSON.parse(await readFile(path.join(master.stateDir, "security-pass", "run", "run.json"), "utf8")).queueId, queue.id);
  const saved = await mainRequest(master);
  assert.deepEqual(saved.passRun, { pass: "security-pass", title: "Security pass", runId, startCommit: head, queueId: queue.id, master: true });
  assert.equal(saved.task, "security-pass");
  assert.equal(saved.status, "complete");
  assert.deepEqual(await passQueue({ projectRoot: master.source, rootMode: "directory", stateDir: master.stateDir }), queue, "Genesis reads the queue");
  assert.equal((await genesisStatus(master, master.stateDir)).run.runId, runId, "Genesis's open run is the queue's running item's");
  assert.equal((await carries(master, master.stateDir, saved))?.run.master, true);

  assert.equal(await exists(path.join(lost.stateDir, "queue.json")), false);
  assert.deepEqual((await mainRequest(lost)).passRun, { pass: "ux-pass", title: "User experience pass", runId: "ux-pass-20261225T110000Z",
    startCommit: lost.git("rev-parse", "HEAD"), queueId: null, master: false });
  assert.ok(reports.some(({ level, message }) => level === "warning" && message.includes("project-one/lost") && /Master pass/u.test(message)),
    "the session whose Master pass can't be read is warned about");
});

test("an ended ledger moves whole to done/<runId>/; a routed chat's run is carried by its own request; a pass Genesis doesn't know stays", async (t) => {
  const { systemRoot, session } = await workspace(t);
  const quality = await session("quality", { "a.js": "a();\n" });
  const head = quality.git("rev-parse", "HEAD");
  const ended = await putLedger(quality.stateDir,
    { pass: "ux-pass", request: "User experience pass the whole app.", run: "first", base: head, since: null, start: "2026-12-20T07:08:09.000Z" },
    [["a.js", "unread", ""]], [["a.js", "2026-12-20T07:10:00.000Z", "main", "t"]],
    { "ended.json": { plan: "f".repeat(64), at: "2026-12-20T08:00:00.000Z" }, "plan.json": { title: "UX pass" } });
  const endedFiles = await snapshot(ended);
  const custom = await putLedger(quality.stateDir,
    { pass: "custom-pass", request: "Custom pass the whole app.", run: "first", base: head, since: null, start: "2026-12-21T00:00:00.000Z" },
    [["a.js", "unread", ""]], []);
  const customFiles = await snapshot(custom);
  // A routed chat's ledgers are in its own folder beside its record.
  const chat = { ...quality.context, routingConversationId: "helper-1" };
  const chatState = path.join(passLedgerDirectory(chat), "passes");
  await putLedger(chatState,
    { pass: "speed-pass", request: "Speed pass the whole app.", run: "first", base: head, since: null, start: "2026-12-21T00:00:00.000Z" },
    [["a.js", "unread", ""]], []);
  await putChatRequest(quality, "helper-1", planRequest({ task: "speed-pass" }));

  const reports = await reported(systemRoot, true);
  assert.deepEqual(await readdir(ended), ["done"]);
  assert.deepEqual(await snapshot(path.join(ended, "done", "ux-pass-20261220T070809Z")), endedFiles, "moved as it was, by rename");
  assert.equal(JSON.parse(await readFile(path.join(chatState, "speed-pass", "run", "run.json"), "utf8")).title, "Speed pass");
  assert.equal((await chatRequest(quality, "helper-1")).passRun?.runId, "speed-pass-20261221T000000Z", "the chat's own request drives its run");
  assert.deepEqual(await snapshot(custom), customFiles, "a pass Genesis has none such of would be a run nothing can end: it stays");
  assert.ok(reports.some(({ level, message }) => level === "warning" && message.includes("custom-pass")));
});

test("the plan and request go with the chat's pass started last: a converted run and a ledger left alone count", async (t) => {
  const { systemRoot, session } = await workspace(t);
  const PLAN = "Status: active\n# Later pass\n\n- [ ] One\n";
  const sessions = [];
  for (const [name, later] of [["left", "left-alone"], ["converted", "converted"]]) {
    const s = await session(name, { "a.js": "a();\n" });
    const head = s.git("rev-parse", "HEAD");
    await putLedger(s.stateDir, { pass: "data-pass", request: "Data pass the whole app.", run: "first", base: head, since: null, start: "2026-12-20T00:00:00.000Z" },
      [["a.js", "unread", ""]], []);
    if (later === "left-alone") {
      const folder = await putLedger(s.stateDir, { pass: "speed-pass", request: "Speed pass the whole app.", run: "first", base: head, since: null,
        start: "2026-12-21T00:00:00.000Z" }, [["a.js", "unread", ""]], []);
      await rm(path.join(folder, "ledger.tsv"));
      await symlink("/dev/null", path.join(folder, "ledger.tsv"));
    } else {
      await put(path.join(s.stateDir, "speed-pass", "run", "run.json"), JSON.stringify({ schema: PASS_RUN_SCHEMA, runId: "speed-pass-20261221T000000Z",
        pass: "speed-pass", startedAt: "2026-12-21T00:00:00.000Z" }) + "\n");
    }
    await putPlan(s.plansRoot, PLAN, "# Progress\n");
    await putMainRequest(s, planRequest({ task: "speed-pass" }));
    sessions.push(s);
  }
  await run(systemRoot, true);
  for (const s of sessions) {
    assert.equal(await exists(path.join(s.plansRoot, "current.json")), true, `${s.sessionId}: the later pass's plan stays current`);
    assert.equal((await mainRequest(s)).passRun, undefined, `${s.sessionId}: the request is the later pass's, never the earlier run's`);
    assert.equal(await exists(path.join(s.stateDir, "data-pass", "run", "run.json")), true, `${s.sessionId}: the earlier ledger is still converted`);
  }
});

test("an apply stopped part way finishes the rest: an ended ledger set aside reaches done/", async (t) => {
  const { systemRoot, session } = await workspace(t);
  const s = await session("stopped", { "a.js": "a();\n" });
  const head = s.git("rev-parse", "HEAD");
  const ended = await putLedger(s.stateDir,
    { pass: "ui-pass", request: "UI pass the whole app.", run: "first", base: head, since: null, start: "2026-12-19T00:00:00.000Z" },
    [["a.js", "unread", ""]], [], { "ended.json": { plan: "a".repeat(64), at: "2026-12-19T03:00:00.000Z" } });
  const endedFiles = await snapshot(ended);
  // Stopped after the ended ledger's folder was set aside, before it reached done/.
  await rename(ended, path.join(s.stateDir, ".moving-ui-pass-20261219T000000Z"));

  await run(systemRoot, true);
  assert.deepEqual(await snapshot(path.join(ended, "done", "ui-pass-20261219T000000Z")), endedFiles);
  assert.deepEqual(await readdir(s.stateDir), ["ui-pass"]);
  const after = await snapshot(systemRoot);
  await run(systemRoot, true, backups(systemRoot, "again"));
  assert.deepEqual(await snapshot(systemRoot), after);
});

test("the apply publishes what its check prepared when nothing it read has changed since", async (t) => {
  const { systemRoot, session } = await workspace(t);
  const s = await session("handover", { "a.js": "a();\n" });
  await putLedger(s.stateDir, { pass: "data-pass", request: "Data pass the whole app.", run: "first", base: s.git("rev-parse", "HEAD"), since: null,
    start: "2026-12-20T00:00:00.000Z" }, [["a.js", "unread", ""]], []);
  const plan = createStateUpgradePlan();
  t.after(() => plan.discard());
  await reported(systemRoot, false, { plan });
  const reports = await reported(systemRoot, true, { plan });
  assert.ok(reports.some(({ message }) => /Publishing the \d+ state file\(s\) the check prepared/u.test(message)), JSON.stringify(reports));
  assert.equal(await exists(path.join(s.stateDir, "data-pass", "run", "run.json")), true);
});

/** One apply of the upgrade: the bytes it read through read calls (rchar) and its wall time in milliseconds. */
async function measuredApply(systemRoot) {
  const before = bytesRead();
  const started = performance.now();
  await run(systemRoot, true);
  return { read: bytesRead() - before, ms: performance.now() - started };
}

// An upgrade's cost follows what it changes, never what is stored (docs/state-upgrades.md, the size rule): it lists each
// session's ledgers' folder, and reads only the ledgers it converts and the plan bound to one.
test("its cost follows the open ledgers, never the sessions' plans, transcripts or archives", IO_COUNTED, async (t) => {
  const small = await workspace(t);
  await mkdir(path.join(small.store.paths().activeSessionsRoot, "one/plans"), { recursive: true });
  const smallRun = await measuredApply(small.systemRoot);

  const large = await workspace(t);
  const archive = path.join(large.store.paths().archivedSessionsRoot, "old.tar.gz");
  await put(archive, "");
  await truncate(archive, 4 * 1024 ** 3);
  for (let index = 0; index < 300; index += 1) {
    const plans = path.join(large.store.paths().activeSessionsRoot, `s${index}/plans`);
    await putPlan(plans, `Status: active\n# Plan ${index}\n\n- [ ] One\n`, "# Progress\n");
    for (const file of [`plan/${"0".repeat(64)}.md`, "../transcripts/main.jsonl"]) {
      await put(path.join(plans, file), "");
      await truncate(path.join(plans, file), 16 * 1024 ** 2);
    }
  }
  const largeRun = await measuredApply(large.systemRoot);
  assert.ok(largeRun.read - smallRun.read < 1024 * 1024, `9 GiB more stored read ${largeRun.read - smallRun.read} bytes more`);
  assert.ok(largeRun.ms < 10_000, `the large apply took ${Math.round(largeRun.ms)} ms`);
});

// 20261226-pass-runs is released, so it is never changed (docs/state-upgrades.md), yet what it writes goes through live
// helpers: moveRequest's planEnd, lineOf's escaping, planTitle, PLAN_LIMIT and the pass state's schema. These are the
// bytes it wrote as released, for a ledger that uses each, written out here with none of those helpers; a change to one
// that alters them fails here, and its old form is then frozen into the upgrade (27 Dec 2026 data pass).
test("what it writes stays byte for byte as released, whatever the live helpers it calls become", async (t) => {
  const { systemRoot, session } = await workspace(t);
  const s = await session("pinned", { "a.js": "a();\n", "b.js": "b();\n" });
  const head = s.git("rev-parse", "HEAD");
  // A path and a person's reason with a backslash and a tab, escaped as the ledger keeps them.
  const LEDGER = "a.js\tunread\t\nb.js\tunread\t\ndocs\\\\x\\t.md\tleft-out\tC:\\\\out\\tdir (the person, on the pass's page)\n";
  await putLedger(s.stateDir,
    { pass: "review", request: "Review the whole app.", run: "first", base: head, since: null, start: "2026-12-23T08:00:00Z" },
    LEDGER, [["a.js", "2026-12-23T08:10:00.000Z", "main", "t1"], ["b.js", "2026-12-23T08:11:00.000Z", "helper:a1", "t2"]],
    { "plan.json": { title: "Review: the whole app" } });
  await putPlan(s.plansRoot, "Status: active\n# Review: the whole app\n\n- [ ] Fix: a() runs twice\n", "# Progress\n\n");
  await putMainRequest(s, planRequest({ task: "review", status: "working", planReview: true, planVerification: { status: "running" } }));

  await run(systemRoot, true);
  const runFolder = path.join(s.stateDir, "review", "run");
  const written = async (name) => readFile(path.join(runFolder, name), "utf8");
  assert.equal(await written("ledger.tsv"), LEDGER);
  assert.equal(await written("ticks.tsv"), `a.js\t2026-12-23T08:10:00.000Z\thost:vibe64\t${blobOf(s, "a.js")}\n` +
    `b.js\t2026-12-23T08:11:00.000Z\thost:vibe64\t${blobOf(s, "b.js")}\n`);
  assert.equal(await written("steps.jsonl"),
    '{"step":"started","at":"2026-12-23T08:00:00Z","by":"host:vibe64","evidence":{"migrated":"20261226-pass-runs","files":3}}\n' +
    '{"step":"read","at":"2026-12-23T08:11:00.000Z","by":"host:vibe64","evidence":{"migrated":"20261226-pass-runs","files":3,"ticked":2,"leftOut":1}}\n');
  const runId = "review-20261223T080000Z";
  assert.equal(await written("run.json"), JSON.stringify({ schema: "genesis.pass.v1", runId, pass: "review", title: "Review",
    scope: { kind: "whole" }, startCommit: head, startedAt: "2026-12-23T08:00:00Z", request: "Review the whole app.", queueId: null }) + "\n");
  assert.equal(await readFile(path.join(s.trusted, REQUEST_KEY), "utf8"), JSON.stringify({
    schemaVersion: 8, messageId: "m-1", input: { message: "Security pass the whole app." }, mode: "senior", resolvedMode: "senior",
    status: "complete", delivery: "accepted", reason: "review", workflow: true, stage: "implementation", planInvolved: false,
    reviewsPlan: false, workPlan: null, task: "review",
    passRun: { pass: "review", title: "Review", runId, startCommit: head, queueId: null, master: false }
  }) + "\n", "the open request ends as planEnd moved it when released: its status only");
  assert.equal(await exists(path.join(s.plansRoot, "current.json")), false, "the plan titled as plan.json names it is archived");

  // A bound plan over 256 KiB is refused, as released.
  const big = await workspace(t);
  const b = await big.session("big", { "a.js": "a();\n" });
  await putLedger(b.stateDir, { pass: "review", request: "Review the whole app.", run: "first", base: b.git("rev-parse", "HEAD"), since: null,
    start: "2026-12-23T08:00:00Z" }, [["a.js", "unread", ""]], []);
  await putPlan(b.plansRoot, "Status: active\n# Review\n" + "x".repeat(256 * 1024), "# Progress\n");
  await assert.rejects(run(big.systemRoot, false), /is not a regular file under 262144 bytes/u);
});
