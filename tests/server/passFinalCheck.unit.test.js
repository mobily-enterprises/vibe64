import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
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
import { readPlanState } from "../../packages/vibe64-terminals/src/server/assistantWorkPlan.js";
import { readPassCheck } from "../../packages/vibe64-terminals/src/server/passCheckState.js";
import { passRunFrom } from "../../packages/vibe64-terminals/src/server/passRequests.js";
import { createFakeGenesisPassRun } from "./fakeGenesisPassRun.js";

// A pass's end (the owner, 28 Dec 2026: "consider the pass finished once the focused tests pass"): a pass request whose
// run Genesis has at `reviewed` starts no final check; Vibe64 writes Genesis's `verified` as host:focused-tests-only,
// with HEAD and its tree, and has the pass finished (planFinish.finishPass), with the pass's own check record
// (passCheckState.js) in place of the plan's state while it does.

const run = promisify(execFile);
const PASS = "security-pass";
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

test("a reviewed pass finishes on its focused tests: Genesis's verified carries HEAD and its tree, by host:focused-tests-only", async (t) => {
  const h = await harness(t, { runner: { runWhole: async () => { throw new Error("never runs"); } } });
  await h.review();
  const pending = await h.planChecks.beginPassCheck(h.context, h.state());
  assert.equal(pending?.skipped, true, "no check runs: what follows the lock is the save");
  const head = await h.git("rev-parse", "HEAD");
  assert.deepEqual(h.verified(), [{
    step: "verified", head, tree: await h.git("rev-parse", "HEAD^{tree}"), exit: 0, ref: "focused tests only, no full run; none recorded",
    by: "host:focused-tests-only"
  }]);
  assert.equal(h.finishes.length, 1, "the pass finishes (finishPass)");
  await h.planChecks.runPlanCheck("session-1", pending);
  assert.equal(h.saves.length, 1, "finishPass's answer goes to saveFinished");
  assert.equal(h.saves[0].passFinished.pass, PASS);
  assert.equal(await readPassCheck(h.context), null, "the finished pass's check record goes");
  assert.equal(await readPlanState(h.context), null, "no plan state is written for a pass");
  assert.ok(h.notices.some((notice) => /finishes it on its focused tests, with no full run/u.test(notice.text)));
  assert.equal(h.delivered.length, 0, "no AI turn runs a check");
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
