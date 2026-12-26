import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { silentLogger } from "@jskit-ai/kernel/server/runtime/logger";
import { ASSISTANT_FINISHING_DEFAULTS } from "@local/vibe64-runtime/shared/assistantFinishing";
import { createAssistantRoutingPlanChecks } from "../../packages/vibe64-terminals/src/server/assistantRoutingPlanChecks.js";
import { ASSISTANT_ROUTING_REQUEST_SCHEMA } from "../../packages/vibe64-terminals/src/server/assistantRoutingRequests.js";
import { createAssistantRoutingRecords } from "../../packages/vibe64-terminals/src/server/assistantRoutingRecords.js";
import { createAssistantRoutingState } from "../../packages/vibe64-terminals/src/server/assistantRoutingState.js";
import { passLedgerDirectory, readPlanState, writePlanState } from "../../packages/vibe64-terminals/src/server/assistantWorkPlan.js";
import { readPassCheck } from "../../packages/vibe64-terminals/src/server/passCheckState.js";
import { passRunFrom } from "../../packages/vibe64-terminals/src/server/passRequests.js";
import { CHECK_FAILED_AFTER_FIX, planWaiting } from "../../packages/vibe64-terminals/src/shared/planState.js";
import { createFakeGenesisPassRun } from "./fakeGenesisPassRun.js";

// A pass's final check (26 Dec 2026: passes come out of plans): a pass request whose run Genesis has at `reviewed` is
// checked on the host's runner through the plan's final-check path, with the pass's own check record
// (passCheckState.js) in place of the plan's state. A pass writes Genesis's `verified` with the check's evidence and
// has the pass finished (planFinish.finishPass); a failure gets one automatic fix turn of the pass (no plan), a second
// failure waits for the person; Stop stops it; inside a Master pass's queue an item but the last runs the quick check
// as a checkpoint.

const run = promisify(execFile);
const PASS = "security-pass";
const FAILED = Object.freeze({
  command: "npm run verify", exit: 1, runId: "whole-failed",
  parts: [{ label: "server tests", command: "npm test", exit: 1, runId: "part-1", firstLines: ["Expected 1, got 2"] }]
});
const PASSED = Object.freeze({ command: "npm run verify", counts: { passed: 3, failed: 0 }, exit: 0, runId: "whole-passed" });

/** A session with a Git source, real records, the fake Genesis, a stand-in delivery and a stand-in planFinish. */
async function harness(t, { runner, mode = "senior", master = false, passes = [PASS, "test-pass"] } = {}) {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-pass-final-check-"));
  t.after(() => rm(root, { force: true, recursive: true }));
  const source = path.join(root, "sessions", "active", "session-1", "source");
  await mkdir(source, { recursive: true });
  const git = async (...args) => (await run("git", args, { cwd: source })).stdout.trim();
  await git("init", "--quiet", "--initial-branch=main");
  await git("config", "user.name", "Vibe64 Test");
  await git("config", "user.email", "vibe64@example.test");
  let changes = 0;
  const commit = async () => {
    changes += 1;
    await writeFile(path.join(source, "a.js"), `export const a = ${changes};\n`);
    await git("add", "-A");
    await git("commit", "--quiet", "-m", `Change ${changes}`);
    return git("rev-parse", "HEAD");
  };
  const head = await commit();
  const metadata = {
    source_path: source, source_path_authority: "managed_session_source", source_kind: "session_clone", canonical_commit: head,
    assistant_routing: JSON.stringify({ ...ASSISTANT_FINISHING_DEFAULTS, mode })
  };
  const session = { sessionId: "session-1", metadata };
  const notices = [];
  const store = {
    paths: () => ({ sessionRoot: path.join(root, "sessions", "session-1"), conversationsRoot: path.join(root, "sessions", "session-1", "conversations") }),
    readMetadataValue: async (_id, name) => metadata[name],
    writeMetadataValue: async (_id, name, value) => { metadata[name] = value; },
    readConversationTail: async () => [],
    writeConversationSystemMessage: async (_id, value) => { notices.push(value); return { turnId: value.messageId }; }
  };
  const context = { runtime: { store, stateRoot: root }, session, vibe64User: { role: "owner", username: "owner" } };
  const routingState = createAssistantRoutingState({ systemRoot: root, allowAuto: true });
  const agent = { readGoal: async () => ({ goal: null }), sessionState: async () => ({ turn: { active: false } }) };
  const records = createAssistantRoutingRecords({
    routingState, agent, publish: async () => {}, listPasses: async () => ({}), onMasterPassEnded: async () => {}
  });
  const delivered = [];
  const delivery = { deliver: async (_id, _context, state) => { delivered.push(structuredClone(state)); } };
  const finishes = [];
  const saves = [];
  const planFinish = {
    // PB-4's finishPass, as the seam names it: it records the call and answers what saveFinished takes.
    finishPass: async (finishContext, state) => {
      finishes.push(structuredClone(state));
      return { context: finishContext, state, save: false, passFinished: { pass: state.passRun.pass, recordCommit: null, queueId: state.passRun.queueId } };
    },
    saveFinished: async (_id, ended) => { saves.push(ended); },
    finishPlan: async () => { throw new Error("A pass finishes no plan."); }
  };
  let lock = Promise.resolve();
  const exclusiveAtTurnEnd = (_id, _options, operation) => {
    const next = lock.catch(() => {}).then(() => operation(context));
    lock = next;
    return next;
  };
  const fake = createFakeGenesisPassRun({ head, files: ["a.js"] });
  const planChecks = createAssistantRoutingPlanChecks({
    records, delivery, planFinish, exclusiveAtTurnEnd, checkRunner: runner, settleRefusedStep: async () => {}, agent,
    serverRun: { id: "server-run-1" }, reviewFirst: async () => { throw new Error("A pass has no plan to review first."); },
    logger: silentLogger, routingState, passRun: fake
  });
  const answer = master
    ? (await fake.queueAdd(context, { passes, scope: "whole", verify: "end", request: "Master pass the whole app." }), await fake.queueNext(context))
    : await fake.start(context, { pass: PASS, scope: { kind: "whole" }, request: "Security pass the whole app." });
  // The pass reviewed at HEAD, as PB's driver leaves it before its check.
  const review = async () => {
    await fake.tick(context, { files: ["a.js"], by: "host:vibe64" });
    if (!(await fake.status(context)).steps.some((entry) => entry.step === "fixed")) await fake.step(context, { step: "fixed" });
    await fake.step(context, { step: "reviewed", through: fake.head });
  };
  const request = {
    schemaVersion: ASSISTANT_ROUTING_REQUEST_SCHEMA, messageId: "pass-1", turnId: "turn-1", mode, resolvedMode: "senior", status: "working", stage: "review", reason: "implementation",
    input: { message: answer.run.request, genesisTask: answer.run.pass }, task: answer.run.pass,
    passRun: passRunFrom(answer, { master }), planInvolved: false, planReview: true, workPlan: null, delivery: "accepted",
    submittedBy: { role: "owner", username: "owner" }
  };
  metadata.assistant_routing_request = JSON.stringify(request);
  const state = () => JSON.parse(metadata.assistant_routing_request);
  const verified = () => fake.calls.filter(([name, input]) => name === "step" && input.step === "verified").map(([, input]) => input);
  return { context, agent, fake, planChecks, records, notices, delivered, finishes, saves, review, commit, git, state, verified, source };
}

test("a reviewed pass's final check passes: Genesis's verified carries HEAD, its tree and the run, and the pass finishes", async (t) => {
  const runs = [];
  const h = await harness(t, { runner: { runWhole: async (request) => { runs.push(request); return PASSED; } } });
  await h.review();
  const pending = await h.planChecks.beginPassCheck(h.context, h.state());
  assert.ok(pending, "the host's runner runs it");
  assert.equal(h.state().planVerification.status, "running", "the request owns its check, as a plan's does");
  assert.equal(h.state().serverRunId, "server-run-1");
  assert.deepEqual([(await readPassCheck(h.context)).phase, (await readPassCheck(h.context)).passRun.runId], ["checking", h.state().passRun.runId]);
  assert.equal(await readPlanState(h.context), null, "no plan state is written for a pass");
  const mode = (await stat(path.join(passLedgerDirectory(h.context), "pass-check.json"))).mode & 0o777;
  assert.equal(mode, 0o600, "the record is the editor's alone");
  await h.planChecks.runPlanCheck("session-1", pending);

  assert.equal(runs.length, 1, "the whole Verification ran once");
  const head = await h.git("rev-parse", "HEAD");
  assert.deepEqual(h.verified(), [{ step: "verified", head, tree: await h.git("rev-parse", "HEAD^{tree}"), exit: 0, ref: "whole-passed" }]);
  assert.equal(h.finishes.length, 1, "the pass finishes (finishPass)");
  assert.equal(h.finishes[0].planVerification.status, "passed");
  assert.equal(h.saves.length, 1, "finishPass's answer goes to saveFinished");
  assert.equal(h.saves[0].passFinished.pass, PASS);
  assert.equal(await readPassCheck(h.context), null, "the finished pass's check record goes");
  assert.ok(h.notices.some((notice) => /The pass's final check passed: npm run verify \(run whole-passed\)/u.test(notice.text)));
  assert.equal(h.delivered.length, 0, "no AI turn runs the check");
});

test("a pass's failed final check gets one automatic fix turn of the pass, and a second failure waits for the person", async (t) => {
  const h = await harness(t, { runner: { runWhole: async () => FAILED } });
  await h.review();
  await h.planChecks.runPlanCheck("session-1", await h.planChecks.beginPassCheck(h.context, h.state()));

  assert.equal(h.delivered.length, 1, "the automatic fix turn starts");
  const fix = h.delivered[0];
  assert.deepEqual([fix.passRun.runId, fix.workPlan, fix.planInvolved, fix.planReview, fix.stage], [h.state().passRun.runId, null, false, false, "implementation"],
    "the fix is the pass request's implementation turn, with no plan");
  assert.match(fix.followup.message, /The pass's final check failed in one part: server tests/u);
  assert.match(fix.followup.message, /Expected 1, got 2/u);
  assert.doesNotMatch(fix.followup.message, /plan/u, "the fix names no plan");
  const fixing = await readPassCheck(h.context);
  assert.deepEqual([fixing.phase, fixing.automaticFix, fixing.waiting], ["building", "used", undefined]);
  assert.ok(h.notices.some((notice) => notice.text === "The pass's final check failed: Vibe64 has the AI fix it once, then runs the check again."));
  assert.deepEqual([h.verified(), h.finishes], [[], []], "nothing verified or finished");

  // The fix's commit, reviewed again by PB's driver, and the check fails again.
  h.fake.head = await h.commit();
  await h.review();
  await h.planChecks.runPlanCheck("session-1", await h.planChecks.beginPassCheck(h.context, h.state()));
  const waiting = await readPassCheck(h.context);
  assert.deepEqual([waiting.automaticFix, waiting.waiting.kind, waiting.waiting.why], ["used", "check-failed", CHECK_FAILED_AFTER_FIX],
    "the pass waits for the person after its one fix");
  assert.equal(h.delivered.length, 2, "one report turn explains it");
  const report = h.delivered[1];
  assert.deepEqual([report.reason, report.planInvolved, report.followup.reportsCheck, report.passRun.runId],
    ["conversation", false, true, h.state().passRun.runId], "a report turn only, which keeps the pass's run for the person's reply");
  assert.match(report.followup.message, /so the pass waits for the person/u);
  assert.match(h.delivered[1].followup.message, /already had the AI fix it once/u);
  assert.deepEqual([h.verified(), h.finishes], [[], []]);
});

test("the person's Stop of a running pass check aborts it, leaves the pass waiting and records nothing in Genesis", async (t) => {
  const started = Promise.withResolvers();
  const runner = {
    runWhole: ({ signal }) => new Promise((resolve) => {
      started.resolve();
      signal.addEventListener("abort", () => resolve({ refusal: { reason: "stopped" } }));
    })
  };
  const h = await harness(t, { runner });
  await h.review();
  const checking = h.planChecks.runPlanCheck("session-1", await h.planChecks.beginPassCheck(h.context, h.state()));
  await started.promise;
  assert.equal(h.records.checkRunning(h.context), true);
  // Stop's own call (assistantRoutingCancellation.js): the plan's records.waitForPerson, with no plan running.
  const stopped = planWaiting({ kind: "check-stopped", message: "The final check was stopped at your request: your next message runs it again." });
  assert.equal(await h.records.waitForPerson(h.context, stopped), true, "Stop records the pass's wait");
  await checking;
  assert.equal(h.records.checkRunning(h.context), false, "the check is forgotten");
  assert.equal((await readPassCheck(h.context)).waiting.kind, "check-stopped");
  assert.deepEqual([h.verified(), h.finishes, h.delivered], [[], [], []], "nothing verified, finished or delivered");
  assert.equal(await h.planChecks.waitCheckForPerson(h.context, stopped), false, "a pass already waiting keeps its first reason");
});

test("waitCheckForPerson aborts whichever check is Checking: a pass's, with no plan", async (t) => {
  const started = Promise.withResolvers();
  const runner = {
    runWhole: ({ signal }) => new Promise((resolve) => {
      started.resolve();
      signal.addEventListener("abort", () => resolve({ refusal: { reason: "stopped" } }));
    })
  };
  const h = await harness(t, { runner });
  await h.review();
  const checking = h.planChecks.runPlanCheck("session-1", await h.planChecks.beginPassCheck(h.context, h.state()));
  await started.promise;
  const waiting = planWaiting({ kind: "check-not-run", message: "An earlier editor's check is gone." });
  assert.equal(await h.planChecks.waitCheckForPerson(h.context, waiting), true);
  await checking;
  assert.equal((await readPassCheck(h.context)).waiting.kind, "check-not-run");
  assert.deepEqual([h.verified(), h.finishes], [[], []]);
});

test("inside a verify-end queue an item but the last runs the quick check, its verified a checkpoint; the last runs the whole", async (t) => {
  const ran = [];
  const runner = {
    runQuickCheck: async () => { ran.push("quick"); return { command: "jskit check", exit: 0, runId: "quick-1" }; },
    runWhole: async () => { ran.push("whole"); return PASSED; }
  };
  const first = await harness(t, { runner, master: true });
  await first.review();
  await first.planChecks.runPlanCheck("session-1", await first.planChecks.beginPassCheck(first.context, first.state()));
  assert.deepEqual(ran, ["quick"]);
  assert.equal(first.verified()[0].checkpoint, true);
  assert.equal(first.verified()[0].ref, "quick-1");
  assert.equal(first.finishes.length, 1);

  ran.length = 0;
  const last = await harness(t, { runner, master: true, passes: [PASS] });
  await last.review();
  await last.planChecks.runPlanCheck("session-1", await last.planChecks.beginPassCheck(last.context, last.state()));
  assert.deepEqual(ran, ["whole"], "the queue's last item runs the whole Verification");
  assert.equal(last.verified()[0].checkpoint, undefined);

  // A checkpoint on a runner with no quick check runs the whole Verification, still as a checkpoint.
  const whole = await harness(t, { runner: { runWhole: runner.runWhole }, master: true });
  ran.length = 0;
  await whole.review();
  await whole.planChecks.runPlanCheck("session-1", await whole.planChecks.beginPassCheck(whole.context, whole.state()));
  assert.deepEqual([ran, whole.verified()[0].checkpoint], [["whole"], true]);
});

test("a pass whose Review Genesis hasn't recorded, or whose verified Genesis refuses, waits for the person with why", async (t) => {
  const unreviewed = await harness(t, { runner: { runWhole: async () => { throw new Error("never runs"); } } });
  assert.equal(await unreviewed.planChecks.beginPassCheck(unreviewed.context, unreviewed.state()), null);
  const waiting = (await readPassCheck(unreviewed.context)).waiting;
  assert.equal(waiting.kind, "check-not-run");
  assert.match(waiting.message, /vibe64-helper pass status/u);
  assert.equal(unreviewed.state().status, "complete");

  const refused = await harness(t, { runner: { runWhole: async () => PASSED } });
  await refused.review();
  const step = refused.fake.step;
  refused.fake.step = async (context, input) => {
    if (input.step === "verified") throw Object.assign(new Error("PASS_STEP_UNPROVEN: the tree is not clean."), { code: "PASS_STEP_UNPROVEN", statusCode: 409 });
    return step(context, input);
  };
  await refused.planChecks.runPlanCheck("session-1", await refused.planChecks.beginPassCheck(refused.context, refused.state()));
  const refusal = (await readPassCheck(refused.context)).waiting;
  assert.match(refusal.message, /the tree is not clean/u, "Genesis's message");
  assert.deepEqual([refused.finishes, refused.state().status], [[], "complete"]);
});

// 26 Dec 2026 (review H3): after an orderly restart, checkAgain ran the plan's check (and moved a person's paused plan
// to Checking) where a pass's check was Checking beside it.
test("a pass's check run again after a restart is the pass's, even beside a person's paused plan", async (t) => {
  const h = await harness(t, { runner: { runWhole: async () => PASSED } });
  await h.review();
  await h.planChecks.beginPassCheck(h.context, h.state());
  const paused = { on: false, phase: "building", at: "2026-12-26T00:00:00.000Z" };
  await writePlanState(h.context, paused);
  const pending = await h.planChecks.checkAgain(h.context, h.state());
  assert.equal(pending?.pass?.passRun?.runId, h.state().passRun.runId, "the pass's check runs again");
  assert.deepEqual(await readPlanState(h.context), paused, "the paused plan stays as it was");
  pending.running.end();
});

// 26 Dec 2026 (review M7): a check whose request a person's message replaced passed, and Genesis's finish (its record
// commit) and the save ran beside the person's live turn.
test("a pass's check that passes beside the person's live turn records verified and owes its finish to that turn's end", async (t) => {
  const h = await harness(t, { runner: { runWhole: async () => PASSED } });
  await h.review();
  const pending = await h.planChecks.beginPassCheck(h.context, h.state());
  // The person's message replaced the check's request, and its turn runs.
  const person = { ...h.state(), messageId: "person-1", turnId: "turn-2", status: "working", delivery: "accepted", passRun: undefined };
  delete person.planVerification;
  h.context.runtime.store.writeMetadataValue("session-1", "assistant_routing_request", JSON.stringify(person));
  h.agent.sessionState = async () => ({ turn: { active: true } });
  await h.planChecks.runPlanCheck("session-1", pending);
  assert.equal(h.verified().length, 1, "Genesis records verified");
  // saveFinished takes the check's end whatever it answered: null saves nothing.
  assert.deepEqual([h.finishes, h.saves.filter(Boolean)], [[], []], "nothing finishes or saves beside the person's turn");
  const owed = await readPassCheck(h.context);
  assert.deepEqual([owed.phase, owed.owed, owed.waiting], ["checking", "finish", undefined]);
  assert.equal(await h.planChecks.owedAtTurnEnd(h.context), null, "still owed while the person's turn runs");
  assert.equal(h.finishes.length, 0);

  h.agent.sessionState = async () => ({ turn: { active: false } });
  h.context.runtime.store.writeMetadataValue("session-1", "assistant_routing_request", JSON.stringify({ ...person, status: "complete" }));
  const finished = await h.planChecks.owedAtTurnEnd(h.context);
  assert.equal(h.finishes.length, 1, "the pass finishes once that turn ended");
  assert.equal(h.finishes[0].passRun.runId, pending.pass.passRun.runId);
  assert.equal(finished?.passFinished?.pass, PASS, "its save follows after the lock");
  assert.equal(await readPassCheck(h.context), null);
  assert.equal(h.state().messageId, "person-1", "the person's request is never written over");
});

// 26 Dec 2026 (review M8): a final check on a tree with uncommitted tracked changes ran the whole Verification, and
// Genesis's finish then refused the tree.
test("a pass's final check doesn't start while a tracked file holds uncommitted changes", async (t) => {
  const h = await harness(t, { runner: { runWhole: async () => { throw new Error("never runs"); } } });
  await h.review();
  await writeFile(path.join(h.source, "a.js"), "export const a = 'uncommitted';\n");
  assert.equal(await h.planChecks.beginPassCheck(h.context, h.state()), null);
  const waiting = (await readPassCheck(h.context)).waiting;
  assert.equal(waiting.kind, "check-not-run");
  assert.match(waiting.message, /uncommitted changes to a tracked file: a\.js\. Genesis finishes a pass only on a clean tree/u);
  assert.deepEqual([h.verified(), h.finishes], [[], []]);
});
