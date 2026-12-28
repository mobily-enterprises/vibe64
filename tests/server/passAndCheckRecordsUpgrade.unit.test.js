import assert from "node:assert/strict";
import { lstat, mkdir, mkdtemp, readdir, readFile, rm, symlink, truncate, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createVibe64SessionStore } from "@local/vibe64-runtime/server/sessionStore";
import { managedSessionSourcePath, SESSION_SOURCE_PATH_AUTHORITY_MANAGED } from "@local/vibe64-core/server/sessionSourcePath";
import { trustedConversationFolder } from "@local/vibe64-core/server/trustedSessionRecords";
import * as stateUpgrades from "../../packages/vibe64-core/src/server/stateUpgrades.js";
import passAndCheckRecords from "../../packages/vibe64-core/src/server/stateUpgrades/20261228-pass-and-check-records.js";
import { upgradePassAndCheckRecords } from "../../packages/vibe64-terminals/src/server/passAndCheckRecordsUpgrade.js";
import { IO_COUNTED, bytesRead } from "./processIo.js";

// 20261228-pass-and-check-records (28 Dec 2026): a plan item's check is one run of its named tests on the session's tree,
// with no run before the plan's change, and that run's exit is its result. Each open or closing session's current plans
// (Main chat's and each temporary chat's) keep their item check records (item-checks.json) without the run before the
// change or a verdict's notes, and a check whose run on the session's tree exited 0 passes. It replaces the retired upgrades of the old pass and
// plan-check data, whose ids keep their places in every ledger.

const ID = "20261228-pass-and-check-records";
const RETIRED = ["20261114-after-plan-passes", "20261123-passes-in-plans", "20261205-plan-review-only", "20261224-pass-ledgers",
  "20261225-pass-ledgers-private", "20261226-pass-runs"];
const MiB = 1024 * 1024;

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

// An item's run on the session's tree, as every release recorded it.
const ran = { label: "server", command: "npm test -- tests/a.test.js", counts: { passed: 2, failed: 0 }, exit: 0, runId: "check-1",
  tree: "t".repeat(40) };
const item = (n, fields) => ({ item: n, title: `Item ${n}`, files: ["tests/a.test.js"], at: "2026-12-20T00:00:00.000Z", ...fields });

// Records as earlier releases wrote them (planItemChecks.js), and as this release keeps each.
const SHAPES = [
  {
    why: "a pass with its run before the change (16 Dec 2026)",
    old: item(1, { passed: true, ...ran, red: { command: "npm test", counts: { passed: 0, failed: 2 }, exit: 1, runId: "check-0", base: "b".repeat(40) } }),
    now: item(1, { passed: true, ...ran })
  },
  {
    why: "a pass that reused an earlier run before the change, with the digests it compared (24 Dec 2026)",
    old: item(2, { passed: true, ...ran, fileDigests: { "tests/a.test.js": "d".repeat(64) }, red: { exit: 1, base: "b".repeat(40) },
      redReusedFrom: "2026-12-19T00:00:00.000Z" }),
    now: item(2, { passed: true, ...ran })
  },
  {
    why: "a pass judged from its tests, with notes (27 Dec 2026)",
    old: item(3, { passed: true, ...ran, ranWith: "jskit test", fileDigests: {}, red: { exit: 1, judged: true, base: "b".repeat(40) },
      notes: ["judged by its exit"] }),
    now: item(3, { passed: true, ...ran, ranWith: "jskit test" })
  },
  {
    why: "a failure of a verdict read from its tests' results, though its run exited 0 (27 Dec 2026)",
    old: item(8, { passed: false, ...ran, ranWith: "jskit test", fileDigests: {},
      reason: "Its run on the session's tree proves nothing: it ran none of the named tests.", fix: "name tests the run runs" }),
    now: item(8, { passed: true, ...ran, ranWith: "jskit test" })
  },
  {
    why: "a failure only because the tests passed before the change too",
    old: item(4, { passed: false, ...ran, fileDigests: {}, red: { exit: 0, base: "b".repeat(40) },
      reason: "Its tests pass before the change too (on bbbbbbbbbbbb), so they prove nothing about it.",
      fix: "make the item's tests fail without its change" }),
    now: item(4, { passed: true, ...ran })
  },
  {
    why: "a failure only because the run before the change could not be made, with no evidence of it",
    old: item(5, { passed: false, ...ran, fileDigests: {}, reason: "Its run before the change (on bbbbbbbbbbbb) could not be made: no worktree",
      fix: "run the item's check again" }),
    now: item(5, { passed: true, ...ran })
  },
  {
    why: "a failure of its own run keeps its reason",
    old: item(6, { passed: false, ...ran, exit: 1, fileDigests: {}, reason: "Its tests fail: npm test exited 1.", fix: "" }),
    now: item(6, { passed: false, ...ran, exit: 1, reason: "Its tests fail: npm test exited 1.", fix: "" })
  },
  {
    why: "a refusal before any run stays as it is",
    old: item(7, { passed: false, reason: "The Stack's checks can't be read: no Stack", fix: "make genesis/stack.md read again (genesis check)" }),
    now: item(7, { passed: false, reason: "The Stack's checks can't be read: no Stack", fix: "make genesis/stack.md read again (genesis check)" })
  }
];

const checksText = (records) => JSON.stringify({ schemaVersion: 1, records }) + "\n";

/** A state root with one project, whose sessions' plan folders are made on demand. */
async function workspace(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-pass-and-check-records-"));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5 }));
  const systemRoot = path.join(root, "state");
  const projectRuntimeRoot = path.join(systemRoot, "projects/project-one");
  const store = createVibe64SessionStore({ projectContextRoot: projectRuntimeRoot, projectRuntimeRoot });
  const { activeSessionsRoot, closingSessionsRoot, archivedSessionsRoot } = store.paths();
  return {
    systemRoot,
    archivedSessionsRoot,
    plans: (sessionId, { closing = false, chat = "" } = {}) =>
      path.join(closing ? closingSessionsRoot : activeSessionsRoot, sessionId, ...(chat ? ["conversations", chat] : []), "plans"),
    run: (apply, extra = {}) => passAndCheckRecords.run({ systemRoot, backupRoot: path.join(systemRoot, "upgrades/backups", ID),
      report: () => {}, upgradePassAndCheckRecords, apply, ...extra })
  };
}

test("the upgrade needs its owner, which the candidate upgrade-state command supplies", async (t) => {
  const { systemRoot } = await workspace(t);
  assert.equal(passAndCheckRecords.id, ID);
  await assert.rejects(passAndCheckRecords.run({ systemRoot, backupRoot: systemRoot, report: () => {}, apply: false }),
    /candidate upgrade-state command/u);
});

test("each earlier release's item check record keeps one run: Main chat's, a temporary chat's and a closing session's plans", async (t) => {
  const w = await workspace(t);
  const files = [path.join(w.plans("open"), "item-checks.json"), path.join(w.plans("open", { chat: "helper" }), "item-checks.json"),
    path.join(w.plans("closing-one", { closing: true }), "item-checks.json")];
  for (const file of files) await put(file, checksText(SHAPES.map((shape) => shape.old)));
  const before = await snapshot(w.systemRoot);
  await w.run(false);
  assert.deepEqual(await snapshot(w.systemRoot), before, "the check writes nothing");
  await w.run(true);
  for (const file of files) {
    const { records } = JSON.parse(await readFile(file, "utf8"));
    for (const [index, shape] of SHAPES.entries()) assert.deepEqual(records[index], shape.now, `${shape.why} (${file})`);
  }
  assert.equal(await readFile(path.join(w.systemRoot, "upgrades/backups", ID, "before", path.relative(w.systemRoot, files[0])), "utf8"),
    before[path.relative(w.systemRoot, files[0])], "the apply keeps the original before it rewrites it");
  const converted = await snapshot(w.plans("open"));
  await w.run(true);
  assert.deepEqual(await snapshot(w.plans("open")), converted, "a second apply changes nothing");
});

test("a records file it can't read is named and left as it is; current records and plans without any are untouched", async (t) => {
  const w = await workspace(t);
  const unreadable = path.join(w.plans("junk"), "item-checks.json");
  await put(unreadable, "{ not json");
  const otherShape = path.join(w.plans("future"), "item-checks.json");
  await put(otherShape, JSON.stringify({ schemaVersion: 2, records: [] }));
  const current = path.join(w.plans("current"), "item-checks.json");
  await put(current, checksText([item(1, { passed: true, ...ran })]));
  await mkdir(w.plans("linked"), { recursive: true });
  await symlink(current, path.join(w.plans("linked"), "item-checks.json"));
  await mkdir(w.plans("none"), { recursive: true });
  const before = await snapshot(w.systemRoot);
  const reports = [];
  await w.run(true, { report: (level, message) => reports.push({ level, message }) });
  assert.deepEqual(await snapshot(w.systemRoot), before);
  for (const file of [unreadable, otherShape, path.join(w.plans("linked"), "item-checks.json")]) {
    assert.ok(reports.some(({ level, message }) => level === "warning" && message.includes(file)), `${file}: ${JSON.stringify(reports)}`);
  }
});

// What the removed fix checks and pass checks left (28 Dec 2026), as the releases before wrote it: a session's
// pass_fix_checks trusted record, each chat's pass-check.json beside its pass ledgers, and the plan checks' copies
// beside the session's managed source. The records go with a backup, the copies unread; the session's own work stays.
test("the removed checks' records and copies go: pass_fix_checks, pass-check.json and check-copies, the session's work kept", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-pass-check-leftovers-"));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5 }));
  const systemRoot = path.join(root, "state");
  const projectRuntimeRoot = path.join(systemRoot, "projects/project-one");
  const store = createVibe64SessionStore({ projectContextRoot: projectRuntimeRoot, projectRuntimeRoot });
  await store.createSession({ runtimeKind: "genesis", sessionId: "open" });
  const source = managedSessionSourcePath(path.join(root, "sources"), "open");
  await put(path.join(source, "work.txt"), "the session's work\n");
  for (const [name, value] of Object.entries({ source_kind: "session_clone", source_path: source,
    source_path_authority: SESSION_SOURCE_PATH_AUTHORITY_MANAGED })) {
    await store.writeMetadataValue("open", name, value);
  }
  const records = store.paths("open").trustedRecordsRoot;
  const fixChecks = path.join(records, "pass_fix_checks");
  await put(fixChecks, JSON.stringify({ schemaVersion: 1, checks: [{ n: 1, runId: "check-1", state: "running" }], waiting: null }) + "\n");
  const mainCheck = path.join(records, "plans", "pass-check.json");
  await put(mainCheck, JSON.stringify({ schemaVersion: 1, on: true, phase: "checking", passRun: { pass: "security-pass" } }) + "\n");
  const chatCheck = path.join(trustedConversationFolder(records, "helper"), "plans", "pass-check.json");
  await put(chatCheck, JSON.stringify({ schemaVersion: 1, on: false, phase: "building", passRun: { pass: "data-pass" } }) + "\n");
  const ledger = path.join(records, "plans", "passes", "security-pass", "run", "run.json");
  await put(ledger, "{}\n");
  const copies = path.join(path.dirname(source), "check-copies");
  await put(path.join(copies, "plan-check-1a2b3c4d", "tests", "a.test.js"), "test();\n");
  await put(path.join(copies, "plan-check-1a2b3c4d-connected", "lib", "x.js"), "x();\n");
  const backupRoot = path.join(systemRoot, "upgrades/backups", ID);
  const run = (apply) => passAndCheckRecords.run({ systemRoot, backupRoot, report: () => {}, upgradePassAndCheckRecords, apply });

  await run(false);
  for (const file of [fixChecks, mainCheck, chatCheck, path.join(copies, "plan-check-1a2b3c4d", "tests", "a.test.js")]) {
    assert.equal(await lstat(file).then(() => true), true, `the check leaves ${file}`);
  }
  await run(true);
  for (const file of [fixChecks, mainCheck, chatCheck, copies]) {
    await assert.rejects(lstat(file), { code: "ENOENT" }, `${file} goes`);
  }
  assert.equal(await readFile(path.join(backupRoot, "before", path.relative(systemRoot, fixChecks)), "utf8").then((text) => text.includes("check-1")), true,
    "the record is backed up before it goes");
  assert.equal(await readFile(path.join(source, "work.txt"), "utf8"), "the session's work\n");
  assert.equal(await readFile(ledger, "utf8"), "{}\n", "Genesis's run stays");
  await run(true);
});

/** One apply of the upgrade: the bytes it read through read calls (rchar) and its wall time in milliseconds. */
async function measuredApply(w) {
  const before = bytesRead();
  const started = performance.now();
  await w.run(true);
  return { read: bytesRead() - before, ms: performance.now() - started };
}

// An upgrade's cost follows what it changes, never what is stored (docs/state-upgrades.md, the size rule): it lists each
// session's plan folders and reads only their item check records, never a plan, a transcript or an archive.
test("its cost follows the item check records, never the sessions' plans, transcripts or archives", IO_COUNTED, async (t) => {
  const small = await workspace(t);
  await put(path.join(small.plans("one"), "item-checks.json"), checksText([SHAPES[0].old]));
  const smallRun = await measuredApply(small);

  const large = await workspace(t);
  await put(path.join(large.plans("one"), "item-checks.json"), checksText([SHAPES[0].old]));
  const archive = path.join(large.archivedSessionsRoot, "old.tar.gz");
  await put(archive, "");
  await truncate(archive, 4 * 1024 ** 3);
  for (let index = 0; index < 300; index += 1) {
    const plans = large.plans(`s${index}`);
    for (const file of [`plan/${"0".repeat(64)}.md`, "../transcripts/main.jsonl"]) {
      await put(path.join(plans, file), "");
      await truncate(path.join(plans, file), 16 * MiB);
    }
  }
  const largeRun = await measuredApply(large);
  assert.ok(largeRun.read - smallRun.read < MiB, `9 GiB more stored read ${largeRun.read - smallRun.read} bytes more`);
  assert.ok(largeRun.ms < 10_000, `the large apply took ${Math.round(largeRun.ms)} ms`);
});

// The ledger: every id a workspace has recorded stays in its place, so a ledger that holds the retired upgrades is read
// as before, and the retired ones still pending change nothing: their old pass ledgers and plans are left unread.
test("a ledger that holds the retired upgrades reads as before; pending, they change nothing, and only the data fix converts", async (t) => {
  const w = await workspace(t);
  await stateUpgrades.recordStateUpgradeBaseline({ systemRoot: w.systemRoot, report() {} });
  const ledgerPath = path.join(w.systemRoot, "editor-private/upgrades/applied.json");
  const ledger = JSON.parse(await readFile(ledgerPath, "utf8"));
  const ids = ledger.applied.map((entry) => entry.id);
  for (const id of RETIRED) assert.ok(ids.includes(id), `${id} keeps its place in the registry`);
  assert.equal(ids.at(-1), ID);
  const owners = { upgradeRequestsNeverWait: async () => {}, upgradePlanOnFlag: async () => {}, moveColleagueArchivedChats: async () => {},
    upgradePassAndCheckRecords };

  // Recorded through 20261227: only the data fix is pending.
  await writeFile(ledgerPath, JSON.stringify({ ...ledger, applied: ledger.applied.slice(0, -1) }));
  assert.deepEqual((await stateUpgrades.runStateUpgrades({ systemRoot: w.systemRoot, report() {}, ...owners })).pending, [ID]);

  // Recorded through the trusted records' move: the retired upgrades are pending, and change nothing.
  await writeFile(ledgerPath, JSON.stringify({ ...ledger, applied: ledger.applied.slice(0, ids.indexOf("20261203-trusted-records") + 1) }));
  const oldLedger = path.join(w.plans("open"), "passes", "security-pass", "ledger.tsv");
  await put(oldLedger, "src/a.js\tunread\t\n");
  await put(path.join(w.plans("open"), "passes", "security-pass", "pass.json"), "{\"schemaVersion\":1,\"pass\":\"security-pass\"}\n");
  const checks = path.join(w.plans("open"), "item-checks.json");
  await put(checks, checksText([SHAPES[3].old]));
  const reports = [];
  const applied = await stateUpgrades.runStateUpgrades({ systemRoot: w.systemRoot, apply: true,
    report: (_level, message) => reports.push(message), ...owners });
  for (const id of RETIRED.slice(2)) assert.ok(applied.applied.includes(id), `${id} is recorded`);
  assert.equal(applied.applied.at(-1), ID);
  assert.equal(await readFile(oldLedger, "utf8"), "src/a.js\tunread\t\n", "an old pass ledger is left unread");
  assert.equal((await lstat(path.join(w.plans("open"), "passes", "security-pass", "pass.json"))).isFile(), true);
  assert.deepEqual(JSON.parse(await readFile(checks, "utf8")).records, [SHAPES[3].now]);
  assert.ok(reports.some((message) => message.includes("20261226-pass-runs was retired on 28 Dec 2026")), reports.join("\n"));
});
