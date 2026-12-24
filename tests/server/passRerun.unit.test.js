import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { appendFile, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { logPassRunEvent } from "genesis-compiler";
import { inspectGenesisPassRun } from "../../packages/vibe64-genesis/src/server/index.js";
import { nextMasterPass } from "../../packages/vibe64-terminals/src/server/masterPassNextPass.js";
import { readPassLedger } from "../../packages/vibe64-terminals/src/server/passLedger.js";
import { endPassLedger } from "../../packages/vibe64-terminals/src/server/passLedgerDone.js";
import { startPassLedger } from "../../packages/vibe64-terminals/src/server/passLedgerStart.js";

// The owner, 24 Dec 2026: a catch-up at the end is the same as running the Master pass again, where each pass reads only
// the diff from its own done commit, so a Master pass has no catch-ups at all. A pass with a done commit runs over the
// changed line ranges since that commit, as a new ledger, whatever its request says; only a pass never done reads every
// file. Before, a whole-app request "still gave a first run even after the pass was recorded".
const REVIEW = "Review the whole app.";
const listTests = async () => ({ files: [] });
// Genesis's listing of passes (`inspect passes`, listGenesisPasses): each pass's last completed run's time and, while
// HEAD's history holds the commit it was recorded at, its `since-last` run naming that commit; a pass never done has
// only its whole-app run. `done` maps each pass to its done commit, or to "" for one Genesis lists with its time and no
// run since it (done at a commit no longer in HEAD's history, or recorded with no commit).
const listing = (done) => async () => ({
  passes: Object.entries(done).map(([id, commit]) => ({
    id,
    lastRun: commit === null ? null : "2026-12-24T09:00:00Z",
    runs: [{ id: "whole", request: `${id} the whole app.` },
      ...(commit ? [{ id: "since-last", request: `${id}: the changes since commit ${commit}, judged against the whole app.`, commit }] : [])]
  }))
});
const numbered = (count, label) => Array.from({ length: count }, (_, index) => `${label} ${index + 1}`).join("\n") + "\n";
const files = async (planFolder, pass) => [...(await readPassLedger(planFolder, pass)).files].map(([file, { state, info }]) => [file, state, info]);

/** A session whose managed source is a Genesis project in Git, and the plan context that names it. */
async function session(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-pass-rerun-"));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5 }));
  const sessionId = "pass-rerun";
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
  const commit = (...options) => {
    git("add", "-A");
    git("-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-q", ...options, "-m", "files");
    return git("rev-parse", "HEAD");
  };
  // A Genesis project with no Stack components, as `genesis init` leaves one: every text file counts as source.
  await write("genesis/stack.md", "# Stack\n\n## Components\n");
  await write("app.js", numbered(100, "line"));
  await write("other.js", numbered(40, "other"));
  return { source, context, write, commit, planFolder: path.join(root, "state", "plans") };
}

test("a pass done at a commit, run again with a whole-app request, reads only the changed ranges and new files since it", async (t) => {
  const repo = await session(t);
  // The pass's first run, never done: every file. Its plan completes and ends its ledger; Genesis records it at A.
  const done = repo.commit();
  const first = await startPassLedger(repo.context, { pass: "review", request: REVIEW, listPasses: listing({ review: null }), listTests });
  assert.deepEqual([first.run, first.since, first.unread], ["first", null, 2]);
  assert.equal(await endPassLedger(repo.planFolder, "a".repeat(64), ""), "review");

  // Later work changes two ranges of one file and adds one.
  await repo.write("app.js", numbered(100, "line").replace("line 10\n", "line ten\n").replace("line 80\n", "line eighty\n"));
  await repo.write("added.js", numbered(5, "added"));
  const head = repo.commit();

  const again = await startPassLedger(repo.context, { pass: "review", request: REVIEW, listPasses: listing({ review: done }), listTests });
  assert.deepEqual([again.run, again.since, again.unread, again.total], ["since", done, 2, 2]);
  assert.equal(again.text, `Listed 2 files changed since ${done.slice(0, 12)} to read for the review pass (1 at its changed lines); ` +
    "left out none. Reading starts now; name any file to add.");
  assert.deepEqual(await files(repo.planFolder, "review"), [["added.js", "unread", ""], ["app.js", "unread", "1-20,70-90"]],
    "the ended ledger is replaced by the new run's: only the changed ranges and the new file");
  const { record } = await readPassLedger(repo.planFolder, "review");
  assert.deepEqual([record.request, record.run, record.since, record.base], [REVIEW, "since", done, head]);
});

test("a pass never done reads every file, and a commit the caller names wins over the done commit", async (t) => {
  const repo = await session(t);
  const older = repo.commit();
  await repo.write("app.js", numbered(100, "line").replace("line 50\n", "line fifty\n"));
  const done = repo.commit();
  await repo.write("other.js", numbered(40, "other").replace("other 5\n", "other five\n"));
  repo.commit();

  const never = await startPassLedger(repo.context, { pass: "data-pass", request: "data-pass since it.", listPasses: listing({ "data-pass": null }), listTests });
  assert.deepEqual([never.run, never.since, never.unread], ["first", null, 2]);
  assert.deepEqual(await files(repo.planFolder, "data-pass"),
    [["app.js", "unread", ""], ["genesis/stack.md", "left-out", "genesis"], ["other.js", "unread", ""]]);

  const named = await startPassLedger(repo.context, {
    pass: "review", request: REVIEW, since: older, listPasses: listing({ review: done }), listTests
  });
  assert.deepEqual([named.run, named.since], ["since", older]);
  assert.deepEqual(await files(repo.planFolder, "review"), [["app.js", "unread", "40-60"], ["other.js", "unread", "1-15"]]);
});

test("a done commit HEAD's history no longer holds gives a first run, whose start says why", async (t) => {
  const repo = await session(t);
  const done = repo.commit();
  // The history was rewritten since: the done commit still exists, but HEAD no longer descends from it.
  await repo.write("app.js", numbered(100, "line").replace("line 1\n", "line one\n"));
  repo.commit("--amend");

  const listed = await startPassLedger(repo.context, { pass: "review", request: REVIEW, listPasses: listing({ review: done }), listTests });
  assert.deepEqual([listed.run, listed.since, listed.unread], ["first", null, 2]);
  assert.equal(listed.text, `Listed 2 files to read for the review pass, the whole app: the commit it was last done at ` +
    `(${done.slice(0, 12)}) is not in HEAD's history any more; left out 1: 1 Genesis file (genesis/stack.md). ` +
    "Reading starts now; name any file to add.");

  // Genesis lists a pass whose record names no commit in HEAD's history with its time and no run since it: no commit to
  // name, so the start says only that Vibe64 can't tell what changed, as the Passes dialog does.
  const unlisted = await startPassLedger(repo.context, { pass: "deslop", request: "deslop the whole app.", listPasses: listing({ deslop: "" }), listTests });
  assert.deepEqual([unlisted.run, unlisted.since], ["first", null]);
  assert.match(unlisted.text, /^Listed 2 files to read for the deslop pass, the whole app: Vibe64 can't tell what changed since it last ran;/u);
});

test("a Master pass of two done passes run again starts each pass from its own done commit", async (t) => {
  const repo = await session(t);
  const reviewDone = repo.commit();
  await repo.write("app.js", numbered(100, "line").replace("line 30\n", "line thirty\n"));
  const securityDone = repo.commit();
  await repo.write("other.js", numbered(40, "other").replace("other 20\n", "other twenty\n"));
  repo.commit();
  const listPasses = listing({ review: reviewDone, "security-pass": securityDone });
  // A Master pass over the whole app runs each pass with its whole-app request.
  const review = await startPassLedger(repo.context, { pass: "review", request: "review the whole app.", listPasses, listTests });
  assert.deepEqual([review.run, review.since], ["since", reviewDone]);
  assert.deepEqual(await files(repo.planFolder, "review"), [["app.js", "unread", "20-40"], ["other.js", "unread", "10-30"]]);
  assert.equal(await endPassLedger(repo.planFolder, "b".repeat(64), ""), "review");

  const security = await startPassLedger(repo.context, {
    pass: "security-pass", request: "security-pass the whole app.", listPasses, listTests
  });
  assert.deepEqual([security.run, security.since], ["since", securityDone]);
  assert.deepEqual(await files(repo.planFolder, "security-pass"), [["other.js", "unread", "10-30"]]);
});

test("the Master pass's next pass starts once the finished pass settles, with no catch-up step, and none after the last", async (t) => {
  const repo = await session(t);
  const head = repo.commit();
  const projectRoot = repo.source;
  // Genesis's own run log, as the Master pass's AI keeps it (`passes log master-pass`), and its status as Vibe64 reads it.
  const log = (event) => logPassRunEvent({ projectRoot, rootMode: "directory", run: "master-pass", event });
  const status = () => inspectGenesisPassRun({ projectRoot });
  const runPass = async (pass) => {
    await log({ kind: "pass-start", pass, runKind: "since", from: head, itemsTotal: 2 });
    await log({ kind: "pass-end", pass, runKind: "since", to: head, itemsTotal: 2, itemsDone: 2 });
    await log({ kind: "settled", pass, seenThrough: head });
  };
  await log({ kind: "start", request: "Master pass the whole app.", startCommit: head, passes: ["review", "test-pass"] });
  await runPass("review");
  assert.deepEqual(nextMasterPass(await status(), ["review"]), { id: "test-pass", title: "Test pass" },
    "the Review settled with no catch-up logged: the Test pass starts");
  await runPass("test-pass");
  const last = await status();
  assert.equal(last.state, "running", "the Master pass's own request goes on to its end, where it asks about the whole suite once");
  assert.equal(nextMasterPass(last, ["test-pass"]), null, "no pass is left, and no catch-up starts after the last");

  // A run Genesis 1.10.66 logged in the middle of a catch-up round, read by this Genesis, which has no catch-ups and
  // folds the round's run as the pass running again: nothing starts beside it.
  await log({ kind: "start", request: "Master pass the whole app.", startCommit: head, passes: ["review", "test-pass", "data-pass"] });
  await runPass("review");
  await runPass("test-pass");
  const events = path.join(projectRoot, ".git", "genesis", "passes", "master-pass.events.jsonl");
  const commit = { id: head, short: head.slice(0, 7) };
  await appendFile(events, [
    { seq: 8, at: "2026-12-23T10:00:00Z", kind: "catch-up-start", after: "test-pass", round: 1, passes: ["review"] },
    { seq: 9, at: "2026-12-23T10:00:01Z", kind: "pass-start", pass: "review", runKind: "catch-up", from: commit }
  ].map((event) => JSON.stringify(event) + "\n").join(""));
  const caughtUp = await status();
  assert.deepEqual(caughtUp.passes.map(({ state }) => state), ["running", "settled", "to-do"]);
  assert.equal(nextMasterPass(caughtUp, ["test-pass"]), null);
});
