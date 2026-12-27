import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fsPromises, { lstat, mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { manageWorkPlan, planDirectory, readWorkPlan, readWorkPlanPage } from "../../packages/vibe64-terminals/src/server/assistantWorkPlan.js";

// A plan's cost follows the change, never its history (25 Dec 2026: every write, tick and complete read and hashed
// every plan and progress document of every archived plan, and every first page and summary checked each archived
// plan's files again). A session with 300 archived plans writes and reads its plan as one with 10 does.

// The bytes this test's plans folders give back and the file checks (lstat) made in them, through every reader's own
// fs/promises calls.
const counted = { root: null, bytes: 0, lstats: 0 };
const inRoot = (file) => counted.root && String(file).startsWith(counted.root);
const { open: realOpen, readFile: realReadFile, lstat: realLstat } = fsPromises;
fsPromises.open = async (file, ...rest) => {
  const handle = await realOpen(file, ...rest);
  if (!inRoot(file)) return handle;
  const readWhole = handle.readFile.bind(handle);
  handle.readFile = async (...args) => {
    const text = await readWhole(...args);
    counted.bytes += Buffer.byteLength(text);
    return text;
  };
  const read = handle.read.bind(handle);
  handle.read = async (...args) => {
    const result = await read(...args);
    counted.bytes += result.bytesRead;
    return result;
  };
  return handle;
};
fsPromises.readFile = async (file, ...rest) => {
  const text = await realReadFile(file, ...rest);
  if (inRoot(file)) counted.bytes += Buffer.byteLength(text);
  return text;
};
fsPromises.lstat = (file, ...rest) => {
  if (inRoot(file)) counted.lstats += 1;
  return realLstat(file, ...rest);
};
syncBuiltinESMExports();

const sha256 = (text) => createHash("sha256").update(text).digest("hex");
const PLAN = "# Keep the ledger\n\n- [ ] 1. Record each entry\n  Tests: `tests/server/ledger.test.js`\n";
const FIRST_PROGRESS = "# Progress\n\n";

/**
 * A session with `archived` archived plans, written as an archive writes them (content-addressed documents and one
 * record each), the first of them sharing the current plan's first Progress, and a current plan.
 */
async function sessionWithHistory(t, archived) {
  const root = await mkdtemp(path.join(os.tmpdir(), `vibe64-plan-archive-cost-${archived}-`));
  t.after(() => rm(root, { recursive: true, force: true }));
  const sessionId = "plan-archive-cost";
  const context = { session: { sessionId }, runtime: { store: {
    paths: () => ({ sessionRoot: path.join(root, sessionId), conversationsRoot: path.join(root, sessionId, "conversations") })
  } } };
  await manageWorkPlan(context, { operation: "new", text: PLAN }, "senior");
  const folder = planDirectory(context);
  await mkdir(path.join(folder, "archive"), { recursive: true });
  for (let index = 0; index < archived; index += 1) {
    const plan = `Status: completed\n# Archived plan ${index + 1}\n\n- [x] 1. Part ${index + 1}\n`;
    const progress = index === 0 ? FIRST_PROGRESS : `# Progress\n\nPlan ${index + 1} is done.\n`;
    const [planRevision, progressRevision] = [sha256(plan), sha256(progress)];
    await writeFile(path.join(folder, "plan", planRevision + ".md"), plan);
    await writeFile(path.join(folder, "progress", progressRevision + ".md"), progress);
    const id = sha256("vibe64-plan-progress-v1\0" + JSON.stringify([planRevision, progressRevision]));
    const archivedAt = new Date(Date.UTC(2026, 11, 1) + index * 60_000).toISOString();
    await writeFile(path.join(folder, "archive", id + ".json"),
      JSON.stringify({ schemaVersion: 1, planRevision, progressRevision, archivedAt }) + "\n");
  }
  return { root, context, folder };
}

/** What `work` reads in the session's plans folder: bytes and file checks. */
async function cost(f, work) {
  counted.root = f.root;
  counted.bytes = 0;
  counted.lstats = 0;
  try {
    const result = await work();
    return { result, bytes: counted.bytes, lstats: counted.lstats };
  } finally {
    counted.root = null;
  }
}

async function progressWrite(context, progressText) {
  const current = await readWorkPlan(context);
  return manageWorkPlan(context, {
    operation: "progress-write", progressText, expectedRevision: current.revision, expectedProgressRevision: current.progressRevision
  }, "senior");
}

test("a progress-write reads the same bytes, and a summary read makes the same file checks, at 10 and 300 archived plans", async (t) => {
  const measured = {};
  for (const archived of [10, 300]) {
    const f = await sessionWithHistory(t, archived);
    // The editor has shown the plan once since the last archive.
    assert.equal((await readWorkPlanPage(f.context, { summary: true })).history.length, archived);
    const first = await cost(f, () => progressWrite(f.context, "# Progress\n\nEntry 1 is recorded.\n"));
    assert.equal(first.result.history.length, archived, "the write's answer lists every archived plan");
    const second = await cost(f, () => progressWrite(f.context, "# Progress\n\nEntry 2 is recorded.\n"));
    const summary = await cost(f, () => readWorkPlanPage(f.context, { summary: true }));
    assert.equal(summary.result.history.length, archived);
    measured[archived] = { write: second.bytes, summaryLstats: summary.lstats };

    // The write retired the Progress it replaced, which nothing else references, and kept the one an archived plan
    // still references.
    const progress = await readdir(path.join(f.folder, "progress"));
    assert.ok(progress.includes(sha256(FIRST_PROGRESS) + ".md"), `${archived}: an archived plan's Progress is kept`);
    assert.ok(!progress.includes(sha256("# Progress\n\nEntry 1 is recorded.\n") + ".md"), `${archived}: the replaced Progress is retired`);
    assert.ok(progress.includes(sha256("# Progress\n\nEntry 2 is recorded.\n") + ".md"), `${archived}: the current Progress is kept`);
    assert.equal(progress.length, archived + 1);
  }
  assert.deepEqual(measured[300], measured[10], JSON.stringify(measured));
});

test("an archive still retires every document nothing references, and keeps each archived plan's", async (t) => {
  const f = await sessionWithHistory(t, 10);
  const strayText = "Status: active\n# A plan nothing references\n\n- [ ] 1. Part\n";
  const stray = path.join(f.folder, "plan", sha256(strayText) + ".md");
  await writeFile(stray, strayText);
  const current = await readWorkPlan(f.context);
  const archived = await manageWorkPlan(f.context, {
    operation: "archive", expectedRevision: current.revision, expectedProgressRevision: current.progressRevision
  }, "senior");
  assert.equal(archived.history.length, 11);
  assert.equal(await lstat(stray).catch(() => null), null, "the unreferenced document is retired");
  assert.equal((await readdir(path.join(f.folder, "plan"))).length, 11, "every archived plan keeps its document");
  // History follows the archive: the plan archived now is listed by a summary read at once.
  assert.equal((await readWorkPlanPage(f.context, { summary: true })).history.length, 11);
});

test("an archive reads the same bytes at 10 and 300 archived plans", async (t) => {
  // An archive's cleanup sweep read and hashed every document an archived plan references, only to keep it (26 Dec
  // 2026: 1,765 bytes at 10 archived plans, 26,728 at 300).
  const measured = {};
  for (const archived of [10, 300]) {
    const f = await sessionWithHistory(t, archived);
    // The editor has shown the plan once since the last archive.
    assert.equal((await readWorkPlanPage(f.context, { summary: true })).history.length, archived);
    const current = await readWorkPlan(f.context);
    const archive = await cost(f, () => manageWorkPlan(f.context, {
      operation: "archive", expectedRevision: current.revision, expectedProgressRevision: current.progressRevision
    }, "senior"));
    assert.equal(archive.result.history.length, archived + 1);
    measured[archived] = archive.bytes;
  }
  assert.equal(measured[300], measured[10], JSON.stringify(measured));
});
