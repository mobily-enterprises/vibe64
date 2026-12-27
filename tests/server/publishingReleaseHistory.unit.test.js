// History lists the newest activity first. A failed release that a new
// confirmation resumes is the latest thing that happened, so it moves above
// dry runs made in between instead of staying where it first started.
import assert from "node:assert/strict";
import fs, { mkdtemp, readdir, rm } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { silentLogger } from "@jskit-ai/kernel/server/runtime/logger";

import { createReleaseHistoryStore } from "../../packages/vibe64-publishing/src/server/state/releaseHistoryStore.js";

test("a resumed release lists above the dry runs made since it first started", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-publishing-history-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  let clock = Date.parse("2026-10-23T10:00:00.000Z");
  const history = createReleaseHistoryStore({ runtimeRoot: root, now: () => new Date(clock += 60_000).toISOString(), logger: silentLogger });
  const release = await history.create({ kind: "release" });
  await history.update(release.id, (record) => ({ ...record, status: "failed" }));
  const dryRun = await history.create({ kind: "dry-run" });
  assert.deepEqual((await history.list()).map(({ id }) => id), [dryRun.id, release.id]);
  await history.update(release.id, (record) => ({ ...record, status: "running", resumedAt: new Date(clock += 60_000).toISOString() }));
  assert.deepEqual((await history.list()).map(({ id }) => id), [release.id, dryRun.id]);
});

// Release history keeps every real release, so a list that read every record would cost
// more with every dry run. It reads each record file once, then only new ones.
async function recordReads(t, recordCount) {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-publishing-history-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  let clock = Date.parse("2026-10-23T10:00:00.000Z");
  const now = () => new Date(clock += 60_000).toISOString();
  const writer = createReleaseHistoryStore({ runtimeRoot: root, now, logger: silentLogger });
  for (let index = 0; index < recordCount; index += 1) {
    await writer.create({ kind: "dry-run", status: "succeeded" });
  }
  const history = createReleaseHistoryStore({ runtimeRoot: root, now, logger: silentLogger });
  const releases = path.join(root, "releases");
  const originalReadFile = fs.readFile;
  let reads = 0;
  t.mock.method(fs, "readFile", async (...args) => {
    if (String(args[0]).startsWith(releases)) reads += 1;
    return originalReadFile(...args);
  });
  syncBuiltinESMExports();
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });

  assert.equal((await history.list({ limit: Infinity })).length, recordCount);
  const first = reads;
  await history.list({ limit: 30 });
  await history.list({ limit: Infinity });
  const repeated = reads - first;
  const created = await history.create({ kind: "dry-run" });
  await history.update(created.id, (record) => ({ ...record, status: "failed" }));
  const afterWrites = reads;
  const [newest] = await history.list({ limit: 1 });
  const listAfterWrites = reads - afterWrites;
  assert.equal(newest.id, created.id);
  assert.equal(newest.status, "failed", "a list shows the store's own update");
  assert.equal(newest.log, undefined, "a listed record leaves its log to read(id)");
  assert.deepEqual((await history.read(created.id)).log, []);
  t.mock.restoreAll();
  syncBuiltinESMExports();
  return { first, repeated, listAfterWrites };
}

test("release history reads each record file once, so later lists cost the same at 10 and 200 records", async (t) => {
  const small = await recordReads(t, 10);
  const large = await recordReads(t, 200);
  assert.equal(small.first, 10);
  assert.equal(large.first, 200);
  assert.deepEqual(
    [small.repeated, small.listAfterWrites],
    [large.repeated, large.listAfterWrites],
    "a list after the first must not read more files as history grows"
  );
  assert.deepEqual([large.repeated, large.listAfterWrites], [0, 0]);
});

// The page polls the publishing state every 2 s while a release runs, and each
// state read and plan lists the whole history: a list that copied every record
// cost more with every release and dry run ever made.
async function listCopies(t, recordCount) {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-publishing-history-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  let clock = Date.parse("2026-10-23T10:00:00.000Z");
  const history = createReleaseHistoryStore({ runtimeRoot: root, now: () => new Date(clock += 60_000).toISOString(), logger: silentLogger });
  for (let index = 0; index < recordCount; index += 1) {
    await history.create({ kind: "release", status: "succeeded", targets: { "app-npm": { status: "proven", proof: { integrity: `sha512-${index}` } } } });
  }
  await history.list({ limit: Infinity });
  const originalClone = globalThis.structuredClone;
  let copies = 0;
  t.mock.method(globalThis, "structuredClone", (...args) => {
    copies += 1;
    return originalClone(...args);
  });
  const listed = await history.list({ limit: Infinity });
  await history.list({ limit: 30 });
  t.mock.restoreAll();
  return { copies, listed, history };
}

test("listing the history copies no record, so a list costs the same at 10 and 200 records and a listed record cannot change the store", async (t) => {
  const small = await listCopies(t, 10);
  const large = await listCopies(t, 200);
  assert.equal(large.listed.length, 200);
  assert.equal(small.copies, large.copies, "a list must not copy more as history grows");
  const [newest] = large.listed;
  assert.throws(() => { newest.status = "failed"; }, TypeError, "a listed record is the store's own, so it cannot be changed");
  assert.throws(() => { newest.targets["app-npm"].status = "failed"; }, TypeError);
  assert.equal((await large.history.list({ limit: 1 }))[0].status, "succeeded");
});

// The publication watch asks for the latest release: a release older than the
// newest 30 dry runs was missing from a capped read narrowed afterwards, so the
// watch said nothing had been released.
test("a list of one kind finds a release older than the newest 30 dry runs", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-publishing-history-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  let clock = Date.parse("2026-10-23T10:00:00.000Z");
  const history = createReleaseHistoryStore({ runtimeRoot: root, now: () => new Date(clock += 60_000).toISOString(), logger: silentLogger });
  const release = await history.create({ kind: "release", status: "succeeded" });
  for (let index = 0; index < 40; index += 1) await history.create({ kind: "dry-run", status: "succeeded" });
  assert.deepEqual((await history.list({ kind: "release", limit: 1 })).map(({ id }) => id), [release.id]);
  assert.equal((await history.list({ kind: "dry-run" })).length, 40);
  assert.equal((await history.list({ limit: 30 })).length, 30);
});

// Data pass c118-F1, the person's answer (26 Dec 2026): a dry run proves nothing lasting, so one older than 90 days is
// removed when a new record is written; every real release, however old, stays as the proof of what was published.
const DAY = 24 * 60 * 60 * 1000;

async function prunedHistory(t, dryRunCount, spanDays) {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-publishing-history-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  let clock = Date.parse("2025-01-01T10:00:00.000Z");
  const now = () => new Date(clock).toISOString();
  const history = createReleaseHistoryStore({ runtimeRoot: root, now, logger: silentLogger });
  const oldRelease = await history.create({ kind: "release", status: "succeeded" });
  const oldFailed = await history.create({ kind: "release", status: "failed" });
  const step = Math.floor((spanDays * DAY) / dryRunCount / 1000) * 1000;
  const dryRuns = [];
  for (let index = 0; index < dryRunCount; index += 1) {
    clock += step;
    dryRuns.push(await history.create({ kind: "dry-run", status: "succeeded" }));
  }
  clock += 60_000;
  const newest = await history.create({ kind: "release", status: "succeeded" });
  const cutoff = clock - 90 * DAY;
  const recent = dryRuns.filter(({ createdAt }) => Date.parse(createdAt) >= cutoff);
  const expected = [oldRelease, oldFailed, ...recent, newest].map(({ id }) => id).sort();
  const files = (await readdir(path.join(root, "releases"))).map((name) => name.slice(0, -".json".length)).sort();
  const listed = (await history.list({ limit: Infinity })).map(({ id }) => id).sort();
  // Another store of the folder (the editor after a restart) reads the same history.
  const reopened = createReleaseHistoryStore({ runtimeRoot: root, now, logger: silentLogger });
  const relisted = (await reopened.list({ limit: Infinity })).map(({ id }) => id).sort();
  return { expected, files, listed, relisted, kept: recent.length, removed: dryRunCount - recent.length };
}

test("a dry run older than 90 days is removed, while newer dry runs and every real release stay, at 4 and at 500 dry runs", async (t) => {
  for (const [dryRunCount, spanDays] of [[4, 200], [500, 730]]) {
    const { expected, files, listed, relisted, kept, removed } = await prunedHistory(t, dryRunCount, spanDays);
    assert.ok(kept > 0 && removed > 0, `${dryRunCount} dry runs over ${spanDays} days hold some older and some newer than 90 days`);
    assert.deepEqual(files, expected, `${dryRunCount} dry runs: only the old dry runs' files are gone (${removed} removed, ${kept} kept)`);
    assert.deepEqual(listed, expected, "the history lists what is kept");
    assert.deepEqual(relisted, expected, "a store opened afterwards lists the same");
  }
});
