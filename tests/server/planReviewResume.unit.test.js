import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { requestView } from "@local/vibe64-runtime/shared/assistantRequestState";
import { fixture } from "../fixtures/assistantRouting.js";
import { end, finish, implement } from "../fixtures/assistantPlanFlow.js";
import { coverItems } from "../fixtures/planItemCoverage.js";
import { manageWorkPlan, readPlanState, readWorkPlan } from "../../packages/vibe64-terminals/src/server/assistantWorkPlan.js";
import { assistantPlanRole } from "../../packages/vibe64-terminals/src/server/assistantRoutingRequests.js";
import { planRunState } from "../../packages/vibe64-terminals/src/shared/planState.js";
import { createPassLedger, readPassLedger } from "../../packages/vibe64-terminals/src/server/passLedger.js";
import { passStatus, tickPass } from "../../packages/vibe64-terminals/src/server/passLedgerCommands.js";
import { refuseUnreadPassLedger } from "../../packages/vibe64-terminals/src/server/passLedgerDone.js";

// PR-98VF80KQ (a Genesis session, 25 Dec 2026): a plan's Review and Deslop turn ended without completing the plan, and
// nothing could finish it: the plan command refused the plan's `complete` as "This turn belongs to no running request of
// this chat". However that turn ended, the person's Retry of it or their next message runs the plan's own Review and
// Deslop again, whose turn alone completes the plan; another session's message never does.

const reviewSends = (f) => f.sends.filter(({ input }) => input.displayMessage === "Senior reviews and deslops the plan's changes.");
const goOn = (messageId = "next-1", extra = {}) => ({ messageId, message: "Please finish the plan.", submissionKind: "send", ...extra });
// The conversation as the review's own turn left it: its reply, with no report.
const reviewReplied = (f) => {
  f.context.runtime.store.readConversationTail = async () => [{ user: { messageId: f.state().followup?.messageId, text: "Review" },
    assistant: { text: "Half reviewed." }, messages: [{ role: "assistant", text: "Half reviewed." }] }];
};

/** The plan command's `complete`, in the role the plan command gives the chat's running request (agentSessionCommand.js). */
async function completeAsRunningTurn(f) {
  await coverItems(f.context);
  const plan = await readWorkPlan(f.context);
  await manageWorkPlan(f.context, { operation: "complete", expectedRevision: plan.revision,
    expectedProgressRevision: plan.progressRevision || "" }, assistantPlanRole(f.state()));
  return readWorkPlan(f.context);
}

/** The plan built and its Review and Deslop started, then that review's turn ending without completing it. */
async function reviewEnded(t, how) {
  const f = await fixture(t, { mode: "auto" }, { readyPlan: false, source: true });
  await implement(f);
  assert.equal(reviewSends(f).length, 1);
  if (how === "unreported") {
    reviewReplied(f);
    await f.service.afterTurn("session-1", end(f.state()), f.context);
    assert.equal(requestView(f.state()), "unreported");
  } else if (how === "waits") {
    await finish(f, "wait", { waitsFor: "the person's word on the naming" });
    assert.equal(planRunState(await readPlanState(f.context)), "waiting");
  } else if (how === "stalled") {
    f.metadata.assistant_routing_request = JSON.stringify({ ...f.state(), stalledTurns: 1 });
    await finish(f, "continue", { progress: false });
    assert.equal((await readPlanState(f.context)).waiting?.kind, "stalled");
  }
  assert.equal((await readWorkPlan(f.context)).status, "active", "the plan is not completed");
  return f;
}

test("the person's Retry of a Review and Deslop turn that ended unreported runs that review again, which completes the plan", async (t) => {
  const f = await reviewEnded(t, "unreported");
  const sent = f.sends.length;
  await f.service.send("session-1", { messageId: f.state().messageId, reviewAction: "retry" }, f.context);
  assert.equal(f.sends.length, sent + 1, "one more turn");
  assert.deepEqual([f.state().stage, f.state().planReview], ["review", true]);
  assert.equal(assistantPlanRole(f.state()), "review", "the plan command acts as the plan's review");
  assert.equal((await completeAsRunningTurn(f)).status, "completed");
});

for (const how of ["unreported", "waits", "stalled"]) {
  test(`the person's next message after a Review and Deslop turn that ended ${how} runs the plan's review, which completes the plan`, async (t) => {
    const f = await reviewEnded(t, how);
    const sent = f.sends.length;
    await f.service.send("session-1", goOn(), f.context);
    assert.equal(f.sends.length, sent + 1, "one turn");
    assert.deepEqual([f.state().stage, f.state().planReview, f.sends.at(-1).input.genesisTask], ["review", true, "review"]);
    assert.match(f.sends.at(-1).input.message, /Please finish the plan\./u, "the person's words lead it");
    assert.equal(assistantPlanRole(f.state()), "review");
    assert.equal((await completeAsRunningTurn(f)).status, "completed");
  });
}

test("another session's message never runs a plan's Review and Deslop that ended: the plan waits for the person", async (t) => {
  const f = await reviewEnded(t, "waits");
  const sent = f.sends.length;
  const fromProject = goOn("project-1", { turnMetadata: { projectMessage: { sessionId: "session-2", title: "Other" } } });
  await f.service.send("session-1", fromProject, f.context).catch(() => null);
  assert.notEqual(f.state().planReview === true && f.state().messageId === "project-1", true, "never the plan's review");
  assert.notEqual(assistantPlanRole(f.state()), "review");
  await assert.rejects(completeAsRunningTurn(f), (error) => ["vibe64_work_plan_read_only", "vibe64_work_plan_review_completes"].includes(error.code));
  assert.ok(f.sends.length <= sent + 1);
  assert.equal((await readWorkPlan(f.context)).status, "active");
});

// A pass's ledger lists the source's files as the pass starts; a file the session's own change deletes afterwards can't
// be read, so it never counts as unread: tick, status and the plan's complete leave it out as deleted.
const RUN = { pass: "review", request: "Review the whole app.", run: "first", base: "a".repeat(40), start: "2026-12-25T09:00:00.000Z" };
const NO_READS = { readsOf: async () => ({ files: new Map(), unmeasured: [] }) };

async function ledgerFixture(t, files) {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-plan-review-ledger-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const sourceRoot = path.join(root, "source");
  const sessionRoot = path.join(root, "session");
  await mkdir(path.join(sourceRoot, "src"), { recursive: true });
  const git = (...args) => execFileSync("git", args, { cwd: sourceRoot, stdio: "pipe" });
  git("init", "--quiet", "--initial-branch=main");
  // No Git work in the background (auto gc, maintenance) that would still write while the folder is removed.
  git("config", "gc.auto", "0");
  git("config", "maintenance.auto", "false");
  for (const file of files) await writeFile(path.join(sourceRoot, file), `export const name = ${JSON.stringify(file)};\n`);
  git("add", "-A");
  git("-c", "user.name=Vibe64 Test", "-c", "user.email=vibe64@example.test", "commit", "--quiet", "-m", "The app");
  const context = { runtime: { store: { paths: () => ({ sessionRoot, conversationsRoot: path.join(sessionRoot, "conversations") }) } },
    session: { sessionId: "session-1" } };
  const planFolder = path.join(sessionRoot, "plans");
  await createPassLedger(planFolder, RUN, files.map((file) => ({ path: file })));
  // The session's own commit deletes files after the ledger listed them.
  const deleteFiles = (...gone) => {
    git("rm", "--quiet", "--", ...gone);
    git("-c", "user.name=Vibe64 Test", "-c", "user.email=vibe64@example.test", "commit", "--quiet", "-m", "Deslop: remove dead code");
  };
  return { sourceRoot, context, planFolder, deleteFiles };
}

test("a ledger line for a file the session deleted is never unread: status, tick and complete leave it out as deleted", async (t) => {
  for (const size of [3, 300]) {
    const files = Array.from({ length: size }, (_, index) => `src/f${String(index).padStart(3, "0")}.js`);
    const gone = files.filter((_, index) => index % 3 === 0);
    const kept = files.filter((file) => !gone.includes(file));
    const f = await ledgerFixture(t, files);
    f.deleteFiles(...gone);
    const status = await passStatus(f.context, { sourceRoot: f.sourceRoot });
    assert.deepEqual(status.counts, { read: 0, unread: kept.length, leftOut: gone.length, waiting: 0, total: size }, `${size}: status`);
    assert.ok(!status.unread.some((file) => gone.includes(file)), `${size}: no deleted file is unread`);
    const ledger = await readPassLedger(f.planFolder, "review");
    assert.deepEqual(gone.map((file) => ledger.files.get(file)), gone.map(() => ({ state: "left-out", info: "deleted", tick: null })));
    // Complete names only the files still there.
    await assert.rejects(refuseUnreadPassLedger(f.planFolder, "Review", f.sourceRoot), (error) => {
      assert.equal(error.code, "vibe64_work_plan_pass_unread");
      assert.equal(error.params.unread, kept.length);
      assert.ok(!gone.some((file) => error.message.includes(file)), `${size}: complete names no deleted file`);
      return true;
    });
  }
});

test("a tick of a deleted file, named or in a sweep, leaves it out as deleted", async (t) => {
  const f = await ledgerFixture(t, ["src/a.js", "src/b.js", "src/c.js"]);
  f.deleteFiles("src/a.js");
  const named = await tickPass(f.context, NO_READS, { files: ["src/a.js"], sourceRoot: f.sourceRoot });
  assert.deepEqual([named.deleted, named.asked, named.counts], [["src/a.js"], 0, { read: 0, unread: 2, leftOut: 1, waiting: 0, total: 3 }]);
  f.deleteFiles("src/b.js", "src/c.js");
  const sweep = await tickPass(f.context, NO_READS, { sourceRoot: f.sourceRoot });
  assert.deepEqual([sweep.deleted, sweep.asked, sweep.counts.unread], [["src/b.js", "src/c.js"], 0, 0]);
  await refuseUnreadPassLedger(f.planFolder, "Review", f.sourceRoot);
});

test("a plan whose only unread ledger files the session deleted completes", async (t) => {
  const f = await ledgerFixture(t, ["src/a.js", "src/b.js"]);
  f.deleteFiles("src/a.js", "src/b.js");
  await refuseUnreadPassLedger(f.planFolder, "Review", f.sourceRoot);
  assert.equal((await readPassLedger(f.planFolder, "review")).unread, 0);
});
