import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, unlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { listGenesisProjectChanges } from "../../packages/vibe64-genesis/src/server/index.js";
import { passLedgerFolder, readPassLedger } from "../../packages/vibe64-terminals/src/server/passLedger.js";
import { endPassLedger } from "../../packages/vibe64-terminals/src/server/passLedgerDone.js";
import { parseLedgerRanges, readInFull } from "../../packages/vibe64-terminals/src/server/passLedgerReads.js";
import { startPassLedger } from "../../packages/vibe64-terminals/src/server/passLedgerStart.js";

// 24 Dec 2026: once Genesis records a pass finished at a commit, its next run's ledger is one diff from that commit:
// each changed file with its changed lines (and their context), a file new since then whole, a deleted file not listed,
// the first run's reasons leaving files out; a ranged line counts as read once reads at one line count cover every range
// (the owner's design).
const REVIEW = "Review the whole app.";
const reviewSince = (commit) => `Review: the changes since commit ${commit}, judged against the whole app.`;
const listTests = async () => ({ files: [] });
// Genesis's listing of passes, as recordedSince reads it: each pass's whole-app run and, once recorded, its run since.
const listing = (commit, ids = ["review"]) => async () => ({
  passes: ids.map((id) => ({
    id,
    runs: [{ id: "whole", request: id === "review" ? REVIEW : `${id} the whole app.` },
      { id: "since-last", request: id === "review" ? reviewSince(commit) : `${id} since ${commit}.`, commit }]
  }))
});
const numbered = (count, label) => Array.from({ length: count }, (_, index) => `${label} ${index + 1}`).join("\n") + "\n";

/** A session whose managed source is a fresh Genesis project in Git, and the plan context that names it. */
async function session(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-pass-since-"));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5 }));
  const sessionId = "pass-since";
  const source = path.join(root, "sessions", "active", sessionId, "source");
  await mkdir(source, { recursive: true });
  const git = (...args) => execFileSync("git", ["-C", source, ...args], { encoding: "utf8" }).trim();
  git("init", "-q");
  const context = {
    session: { sessionId, metadata: { source_path: source, source_path_authority: "managed_session_source", source_kind: "session_clone" } },
    runtime: { store: { paths: () => ({ sessionRoot: path.join(root, "state"), conversationsRoot: path.join(root, "state", "conversations") }) } }
  };
  const write = async (name, content) => {
    await mkdir(path.dirname(path.join(source, name)), { recursive: true });
    await writeFile(path.join(source, name), content);
  };
  const commit = () => {
    git("add", "-A");
    git("-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-qm", "files");
    return git("rev-parse", "HEAD");
  };
  // A Genesis project with no Stack components, as `genesis init` leaves one: every text file counts as source.
  await write("genesis/stack.md", "# Stack\n\n## Components\n");
  return { source, context, write, commit, planFolder: path.join(root, "state", "plans") };
}

const at = (second) => `2026-12-24T10:00:${String(second).padStart(2, "0")}.000Z`;
const read = (start, end, total, second) => ({ start, end, total, at: at(second), agent: "helper", transcript: "/t/one.jsonl" });

test("a next run lists each changed file with its changed ranges, a new file whole, and no deleted file", async (t) => {
  const repo = await session(t);
  await repo.write(".gitattributes", "dist/** linguist-generated\n");
  await repo.write("app.js", numbered(60, "line"));
  await repo.write("other.js", numbered(200, "other"));
  await repo.write("gone.js", numbered(20, "gone"));
  await repo.write("dist/bundle.js", numbered(20, "bundle"));
  const recorded = repo.commit();
  await repo.write("app.js", numbered(60, "line").replace("line 3\n", "line three\n").replace("line 50\n", "line fifty\n"));
  await repo.write("added.js", numbered(5, "added"));
  await unlink(path.join(repo.source, "gone.js"));
  await repo.write("dist/bundle.js", numbered(20, "bundle").replace("bundle 10\n", "rebuilt 10\n"));
  const head = repo.commit();
  await repo.write("fresh.js", numbered(3, "fresh"));

  // The wrapper passes on the files Genesis says the changes delete.
  const changes = await listGenesisProjectChanges({ projectRoot: repo.source, since: recorded });
  assert.deepEqual(changes.deleted, ["gone.js"]);
  assert.deepEqual(changes.files.map((file) => file.path), ["added.js", "app.js", "dist/bundle.js", "fresh.js"]);

  const started = await startPassLedger(repo.context, {
    pass: "review", request: reviewSince(recorded), listPasses: listing(recorded), listTests
  });
  assert.deepEqual(started, {
    pass: "review",
    run: "since",
    since: recorded,
    total: 4,
    unread: 3,
    leftOut: { generated: 1 },
    leftOutFiles: { generated: ["dist/bundle.js"] },
    dropped: 1,
    fallback: false,
    text: `Listed 3 files changed since ${recorded.slice(0, 12)} to read for the review pass (1 at its changed lines); ` +
      "dropped 1 deleted file; left out 1: 1 generated or vendored file (dist/bundle.js). Reading starts now; name any file to add."
  });

  const ledger = await readPassLedger(repo.planFolder, "review");
  assert.deepEqual([...ledger.files], [
    ["added.js", { state: "unread", info: "", tick: null }],
    ["app.js", { state: "unread", info: "1-13,40-60", tick: null }],
    ["dist/bundle.js", { state: "left-out", info: "generated", tick: null }],
    ["fresh.js", { state: "unread", info: "", tick: null }]
  ]);
  const record = JSON.parse(await readFile(path.join(passLedgerFolder(repo.planFolder, "review"), "pass.json"), "utf8"));
  assert.deepEqual({ ...record, start: undefined },
    { schemaVersion: 1, pass: "review", request: reviewSince(recorded), run: "since", base: head, since: recorded, start: undefined });

  // The changed file counts as read once reads at its line count cover both ranges; one range alone never does.
  const ranges = parseLedgerRanges(ledger.files.get("app.js").info);
  assert.deepEqual(ranges, [[1, 13], [40, 60]]);
  assert.equal(readInFull([read(1, 13, 60, 1)], ranges), null);
  assert.deepEqual(readInFull([read(1, 13, 60, 1), read(40, 60, 60, 2)], ranges),
    { at: at(2), agent: "helper", transcript: "/t/one.jsonl", total: 60 });
  assert.equal(readInFull([read(1, 13, 60, 1), read(40, 61, 61, 2)], ranges), null, "reads at two line counts never join");
  // A new file is read whole.
  assert.equal(parseLedgerRanges(ledger.files.get("added.js").info), null);
  assert.equal(readInFull([read(1, 4, 5, 1)], null), null);
  assert.ok(readInFull([read(1, 5, 5, 1)], null));
});

test("a run starts since the pass's recorded commit whatever its request, unless its caller names none", async (t) => {
  const repo = await session(t);
  await repo.write("app.js", numbered(60, "line"));
  const recorded = repo.commit();
  await repo.write("app.js", numbered(60, "line").replace("line 30\n", "line thirty\n"));
  repo.commit();
  const listPasses = listing(recorded, ["review", "data-pass", "deslop"]);

  // The owner, 24 Dec 2026: the pass's done commit decides, so a whole-app request of a recorded pass runs since it.
  const whole = await startPassLedger(repo.context, { pass: "review", request: REVIEW, listPasses, listTests });
  assert.deepEqual([whole.run, whole.since, whole.unread], ["since", recorded, 1]);
  // A request that is none of the pass's runs counts from its recorded run.
  const recordedRun = await startPassLedger(repo.context, { pass: "data-pass", request: "Look over the data.", listPasses, listTests });
  assert.deepEqual([recordedRun.run, recordedRun.since], ["since", recorded]);
  assert.deepEqual([...(await readPassLedger(repo.planFolder, "data-pass")).files],
    [["app.js", { state: "unread", info: "20-40", tick: null }]]);
  // A caller that names no commit runs over the whole app, whatever Genesis recorded.
  const named = await startPassLedger(repo.context, { pass: "deslop", request: "deslop since it.", since: null, listPasses, listTests });
  assert.deepEqual([named.run, named.since], ["first", null]);
});

test("a pass run again in its session once its last run ended gets a new ledger; a run still open keeps its own", async (t) => {
  const repo = await session(t);
  await repo.write("app.js", numbered(60, "line"));
  const recorded = repo.commit();
  const never = async () => ({ passes: [{ id: "review", lastRun: null, runs: [{ id: "whole", request: REVIEW }] }] });
  const first = await startPassLedger(repo.context, { pass: "review", request: REVIEW, listPasses: never, listTests });
  assert.deepEqual([first.run, first.unread], ["first", 1]);
  assert.equal((await readPassLedger(repo.planFolder, "review")).unread, 1);
  await assert.rejects(startPassLedger(repo.context, { pass: "review", request: reviewSince(recorded), listPasses: listing(recorded), listTests }),
    { code: "vibe64_pass_ledger_exists" });

  // Its plan completed and was archived, which ended its ledger; Genesis recorded the pass. Later work changes a line.
  assert.equal(await endPassLedger(repo.planFolder, "a".repeat(64)), "review");
  await repo.write("app.js", numbered(60, "line").replace("line 30\n", "line thirty\n"));
  repo.commit();

  // The person's next Review, or a Master pass run again, runs the pass again in the same session.
  const next = await startPassLedger(repo.context, { pass: "review", request: reviewSince(recorded), listPasses: listing(recorded), listTests });
  assert.deepEqual([next.run, next.since, next.unread], ["since", recorded, 1]);
  const ledger = await readPassLedger(repo.planFolder, "review");
  assert.deepEqual([...ledger.files], [["app.js", { state: "unread", info: "20-40", tick: null }]]);
  assert.deepEqual([ledger.record.run, ledger.record.since], ["since", recorded]);
  assert.equal(await endPassLedger(repo.planFolder, "b".repeat(64)), "review", "the new run is open until its own plan ends it");
});

test("changes reaching Genesis's share of the source make a next run read the whole app", async (t) => {
  const repo = await session(t);
  await repo.write("app.js", numbered(10, "line"));
  const recorded = repo.commit();
  const asked = [];
  const listChanges = async (query) => {
    asked.push(query);
    return { files: [{ path: "app.js", ranges: [{ start: 1, end: 10 }] }], deleted: ["old.js"], fallback: true, share: 0.75 };
  };

  const started = await startPassLedger(repo.context, {
    pass: "review", request: REVIEW, since: recorded, listPasses: listing(recorded), listTests, listChanges
  });

  assert.deepEqual(asked, [{ projectRoot: repo.source, since: recorded, pass: "review" }]);
  assert.deepEqual([started.run, started.since, started.fallback, started.dropped, started.unread], ["since", recorded, true, 1, 1]);
  assert.equal(started.text, `Listed 1 file to read for the review pass, the whole app: the changes since ${recorded.slice(0, 12)} ` +
    "reach 75% of its source; left out 1: 1 Genesis file (genesis/stack.md). Reading starts now; name any file to add.");
  assert.deepEqual([...(await readPassLedger(repo.planFolder, "review")).files], [
    ["app.js", { state: "unread", info: "", tick: null }],
    ["genesis/stack.md", { state: "left-out", info: "genesis", tick: null }]
  ]);
});

test("a ledger line's ranges read a-b,c-d with line numbers from 1, and anything else is refused", () => {
  assert.deepEqual(parseLedgerRanges("1-13,40-60"), [[1, 13], [40, 60]]);
  assert.deepEqual(parseLedgerRanges("7-7"), [[7, 7]]);
  assert.equal(parseLedgerRanges(""), null);
  for (const info of ["0-3", "5-2", "1-2,", ",1-2", "a-b", "1-2;3-4", " 1-2", "1", "1-99999999999999999999"]) {
    assert.throws(() => parseLedgerRanges(info), { code: "vibe64_pass_ledger_ranges_invalid" }, info);
  }
});
