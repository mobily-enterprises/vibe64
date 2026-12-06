import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  COVERAGE_METADATA, planReviewCoverage, recordCoveredPasses, rememberCleanHead, rememberCoverage
} from "../../packages/vibe64-terminals/src/server/planReviewCoverage.js";
import { afterPlanBase, rememberAfterPlanBase } from "../../packages/vibe64-terminals/src/server/afterPlanBase.js";

// A finished plan's Review and Deslop count as Genesis's own since-last runs only when Git proves it: the plan's changes
// started where each pass was last recorded, and the source is still exactly what the review left, saved. Only
// Genesis's pass record files may differ, as recording itself changes them. Real Git repositories throughout.

async function repository(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-coverage-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const source = path.join(root, "sessions", "active", "session-1", "source");
  await mkdir(path.join(source, "genesis"), { recursive: true });
  const git = (...args) => execFileSync("git", args, { cwd: source, encoding: "utf8" }).trim();
  git("init", "--quiet", "--initial-branch=main");
  git("config", "user.name", "Vibe64 Test");
  git("config", "user.email", "vibe64@example.test");
  await writeFile(path.join(source, "form.js"), "export const form = {};\n");
  git("add", "-A");
  git("commit", "--quiet", "-m", "The app");
  let changes = 0;
  const commit = async (file, message) => {
    changes += 1;
    await writeFile(path.join(source, file), `change ${changes}\n`);
    git("add", "-A");
    git("commit", "--quiet", "-m", message);
    return git("rev-parse", "HEAD");
  };
  const metadata = { source_path: source, source_path_authority: "managed_session_source", source_kind: "session_clone" };
  const session = { sessionId: "session-1", metadata };
  const store = {
    readMetadataValue: async (_id, name) => metadata[name],
    writeMetadataValue: async (_id, name, value) => { metadata[name] = value; }
  };
  return { source, git, commit, session, store, metadata };
}

/** Genesis's listing, with each pass's since-last run at `commits[id]` (short, as Genesis gives it) or none. */
const listing = (commits) => ({ passes: ["review", "deslop"].map((id) => ({ id, title: id === "review" ? "Review" : "Deslop",
  runs: [{ id: "whole", request: `${id} whole` }, ...(commits[id] ? [{ id: "since-last", commit: commits[id].slice(0, 7), request: `${id} since` }] : [])] })) });

test("covered only when the plan started at each pass's last record and the source is still what its review left, saved", async (t) => {
  const r = await repository(t);
  const none = await planReviewCoverage(r.session, listing({}));
  assert.deepEqual([none.review.covered, none.deslop.covered], [false, false], "no finished plan's review to record");
  // Review and Deslop were last recorded at this commit; the plan's work starts there.
  const recorded = await r.commit("genesis/passes.json", "Record Review and Deslop");
  const passes = listing({ review: recorded, deslop: recorded });
  await r.commit("form.js", "The plan's work");
  // The review ends with the work not yet committed: nothing is proven until the save leaves it clean.
  await writeFile(path.join(r.source, "form.js"), "reviewed\n");
  await rememberCoverage(r.store, r.session, recorded);
  assert.equal(JSON.parse(r.metadata[COVERAGE_METADATA]).head, "");
  assert.match((await planReviewCoverage(r.session, passes)).review.reason, /not saved cleanly/u);
  r.git("commit", "--quiet", "-am", "Automatic save");
  await rememberCleanHead(r.store, r.session);
  const covered = await planReviewCoverage(r.session, passes);
  assert.deepEqual([covered.review.covered, covered.deslop.covered], [true, true]);
  // A change after the review, saved or not, ends the proof.
  await writeFile(path.join(r.source, "form.js"), "unreviewed\n");
  assert.match((await planReviewCoverage(r.session, passes)).review.reason, /changes the plan's Review and Deslop didn't review/u);
  r.git("commit", "--quiet", "-am", "Unreviewed work");
  assert.match((await planReviewCoverage(r.session, passes)).review.reason, /changed since the plan's Review and Deslop/u);
});

test("with Automatically save changes off, the person's own Save of exactly what the review left proves it; anything else doesn't", async (t) => {
  const r = await repository(t);
  const recorded = await r.commit("genesis/passes.json", "Record Review and Deslop");
  const passes = listing({ review: recorded, deslop: recorded });
  // The review ends with the work uncommitted, a new file among it, and no automatic save follows.
  await writeFile(path.join(r.source, "form.js"), "reviewed\n");
  await writeFile(path.join(r.source, "added.js"), "reviewed too\n");
  await rememberCoverage(r.store, r.session, recorded);
  assert.equal(JSON.parse(r.metadata[COVERAGE_METADATA]).head, "");
  assert.match((await planReviewCoverage(r.session, passes)).review.reason, /not saved cleanly/u, "nothing is saved yet");
  // The person saves by hand, exactly what the review left; recording a pass only changes Genesis's record.
  await writeFile(path.join(r.source, "genesis", "passes.json"), "recorded meanwhile\n");
  r.git("add", "-A");
  r.git("commit", "--quiet", "-m", "Save by hand");
  const covered = await planReviewCoverage(r.session, passes);
  assert.deepEqual([covered.review.covered, covered.deslop.covered], [true, true], covered.review.reason);
  // A change after the review, saved too, ends the proof.
  await writeFile(path.join(r.source, "form.js"), "unreviewed\n");
  assert.match((await planReviewCoverage(r.session, passes)).review.reason, /not saved cleanly/u);
  r.git("commit", "--quiet", "-am", "Unreviewed work");
  assert.match((await planReviewCoverage(r.session, passes)).review.reason, /changed since the plan's Review and Deslop/u);
});

test("a Save by hand of something other than what the review left proves nothing", async (t) => {
  const r = await repository(t);
  const recorded = await r.commit("genesis/passes.json", "Record Review and Deslop");
  await writeFile(path.join(r.source, "form.js"), "reviewed\n");
  await rememberCoverage(r.store, r.session, recorded);
  await writeFile(path.join(r.source, "form.js"), "edited after the review\n");
  r.git("commit", "--quiet", "-am", "Save by hand");
  const result = await planReviewCoverage(r.session, listing({ review: recorded, deslop: recorded }));
  assert.deepEqual([result.review.covered, result.deslop.covered], [false, false]);
  assert.match(result.review.reason, /changed since the plan's Review and Deslop/u);
});

test("not covered when other work came between a pass's last record and the plan, or the pass was never recorded", async (t) => {
  const r = await repository(t);
  const recorded = await r.commit("genesis/passes.json", "Record Review");
  const between = await r.commit("form.js", "Work no plan reviewed");
  await rememberCoverage(r.store, r.session, between);
  const result = await planReviewCoverage(r.session, listing({ review: recorded }));
  assert.equal(result.review.covered, false);
  assert.match(result.review.reason, /didn't start at Review's last recorded run: other work came between/u);
  assert.equal(result.deslop.covered, false);
  assert.match(result.deslop.reason, /Deslop has no recorded run to continue from: run it over the whole app first/u);
  // Only Genesis's own record changing in between still counts: recording itself changes it.
  const record = await r.commit("genesis/passes-added.json", "Record another pass");
  await rememberCoverage(r.store, r.session, record);
  assert.equal((await planReviewCoverage(r.session, listing({ review: between }))).review.covered, true);
});

test("plan after plan, each recorded: the next plan's changes start where the saved work left the session, so its review covers them too", async (t) => {
  const r = await repository(t);
  const recorded = await r.commit("genesis/passes.json", "Record Review and Deslop");
  r.metadata.canonical_commit = recorded;
  // A plan finishes as Vibe64 finishes it: its Review and Deslop leave the work unsaved, the plan ends and the next
  // plan's base is kept, then Automatically save changes commits the work.
  const finish = async (text) => {
    await writeFile(path.join(r.source, "form.js"), text);
    const base = await afterPlanBase(r.session);
    await rememberCoverage(r.store, r.session, base);
    await rememberAfterPlanBase(r.store, r.session);
    r.git("commit", "--quiet", "-am", "Automatic save");
    await rememberCleanHead(r.store, r.session);
    return { base, saved: r.git("rev-parse", "HEAD") };
  };
  const first = await finish("the first plan's work\n");
  assert.equal(first.base, recorded);
  assert.equal((await planReviewCoverage(r.session, listing({ review: recorded, deslop: recorded }))).review.covered, true);
  // Vibe64 records both once a plan whose Verification passed finishes, and saves the record on its own commit.
  const record = await r.commit("genesis/passes.json", "Record the plan's Review and Deslop");
  const second = await finish("the second plan's work\n");
  assert.equal(second.base, first.saved, "the second plan's changes start after the first plan's saved work, not before it");
  const covered = await planReviewCoverage(r.session, listing({ review: record, deslop: record }));
  assert.deepEqual([covered.review.covered, covered.deslop.covered], [true, true], covered.review.reason);
  // A pass recorded after the plan's base by a commit that carries other work too: the plan's review covered more
  // than the changes since, never exactly them.
  await writeFile(path.join(r.source, "genesis", "passes.json"), "recorded with other work\n");
  await writeFile(path.join(r.source, "form.js"), "other work\n");
  r.git("commit", "--quiet", "-am", "Record with other work");
  await rememberCoverage(r.store, r.session, second.saved);
  const mixed = await planReviewCoverage(r.session, listing({ review: r.git("rev-parse", "HEAD") }));
  assert.equal(mixed.review.covered, false);
  assert.match(mixed.review.reason, /didn't start at Review's last recorded run/u);
});

test("plan after plan with Automatically save changes off: Mark done after a Save by hand moves the next plan's base to the saved work, so its review covers it too", async (t) => {
  const r = await repository(t);
  const recorded = await r.commit("genesis/passes.json", "Record Review and Deslop");
  r.metadata.canonical_commit = recorded;
  const recordPass = async () => {};
  // A plan finishes with no automatic save: its work stays unsaved until the person saves it, then marks both done.
  const finish = async (text) => {
    await writeFile(path.join(r.source, "form.js"), text);
    const base = await afterPlanBase(r.session);
    await rememberCoverage(r.store, r.session, base);
    await rememberAfterPlanBase(r.store, r.session);
    r.git("commit", "--quiet", "-am", "Save by hand");
    return base;
  };
  await finish("the first plan's work\n");
  const firstSaved = r.git("rev-parse", "HEAD");
  await recordCoveredPasses(r.store, r.session, listing({ review: recorded, deslop: recorded }), ["review", "deslop"], { recordPass });
  const record = await r.commit("genesis/passes.json", "Record the plan's Review and Deslop");
  const secondBase = await finish("the second plan's work\n");
  assert.equal(secondBase, firstSaved, "the second plan's changes start after the first plan's saved work");
  const covered = await planReviewCoverage(r.session, listing({ review: record, deslop: record }));
  assert.deepEqual([covered.review.covered, covered.deslop.covered], [true, true], covered.review.reason);
});

test("Mark done records exactly the covered passes through Genesis and uses up the proof; anything else is refused before any write", async (t) => {
  const r = await repository(t);
  const recorded = await r.commit("genesis/passes.json", "Record Review and Deslop");
  await rememberCoverage(r.store, r.session, recorded);
  const recordedPasses = [];
  const recordPass = async ({ projectRoot, pass }) => {
    assert.equal(projectRoot, r.source);
    recordedPasses.push(pass);
  };
  // Not covered: the review was never recorded.
  await assert.rejects(recordCoveredPasses(r.store, r.session, listing({ deslop: recorded }), ["review", "deslop"], { recordPass }),
    { code: "vibe64_plan_review_not_covered" });
  await assert.rejects(recordCoveredPasses(r.store, r.session, listing({ review: recorded }), ["security-pass"], { recordPass }),
    { code: "vibe64_plan_review_pass_unknown" });
  await assert.rejects(recordCoveredPasses(r.store, r.session, listing({ review: recorded }), [], { recordPass }),
    { code: "vibe64_plan_review_pass_unknown" });
  assert.deepEqual(recordedPasses, [], "nothing was recorded");
  const passes = listing({ review: recorded, deslop: recorded });
  assert.deepEqual(await recordCoveredPasses(r.store, r.session, passes, ["deslop", "review"], { recordPass }), ["review", "deslop"]);
  assert.deepEqual(recordedPasses, ["review", "deslop"]);
  assert.equal(r.metadata[COVERAGE_METADATA], "", "the proof is used up");
  await assert.rejects(recordCoveredPasses(r.store, r.session, passes, ["review"], { recordPass }), { code: "vibe64_plan_review_not_covered" });
});

test("Mark done for one pass keeps the proof for the other until every covered pass is recorded", async (t) => {
  const r = await repository(t);
  const recorded = await r.commit("genesis/passes.json", "Record Review and Deslop");
  await rememberCoverage(r.store, r.session, recorded);
  const recordedPasses = [];
  const recordPass = async ({ pass }) => {
    recordedPasses.push(pass);
    // Recording changes Genesis's record in the working tree, as Genesis's `passes done` does.
    await writeFile(path.join(r.source, "genesis", "passes.json"), `${recordedPasses.join(",")}\n`);
  };
  const passes = listing({ review: recorded, deslop: recorded });
  assert.deepEqual(await recordCoveredPasses(r.store, r.session, passes, ["review"], { recordPass }), ["review"]);
  assert.notEqual(r.metadata[COVERAGE_METADATA], "", "Deslop's proof is kept");
  const after = await planReviewCoverage(r.session, passes);
  assert.equal(after.review.covered, false, "Review is recorded already");
  assert.match(after.review.reason, /already recorded/u);
  assert.equal(after.deslop.covered, true, after.deslop.reason);
  await assert.rejects(recordCoveredPasses(r.store, r.session, passes, ["review"], { recordPass }), { code: "vibe64_plan_review_not_covered" });
  assert.deepEqual(await recordCoveredPasses(r.store, r.session, passes, ["deslop"], { recordPass }), ["deslop"]);
  assert.deepEqual(recordedPasses, ["review", "deslop"]);
  assert.equal(r.metadata[COVERAGE_METADATA], "", "the proof is used up once both are recorded");
});
