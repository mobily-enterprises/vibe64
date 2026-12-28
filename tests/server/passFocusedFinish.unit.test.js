import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { moveRequest } from "@local/vibe64-runtime/shared/assistantRequestState";
import { fixture } from "../fixtures/assistantRouting.js";
import { finish } from "../fixtures/assistantPlanFlow.js";
import { readPassCheck, writePassCheck } from "../../packages/vibe64-terminals/src/server/passCheckState.js";
import { createServerRun } from "../../packages/vibe64-terminals/src/server/turnInterruptions.js";
import { createFakeGenesisPassRun } from "./fakeGenesisPassRun.js";

// The owner, 28 Dec 2026: "consider the pass finished once the focused tests pass". A pass that reaches `reviewed`
// starts no final check: Vibe64 reports `verified` as host:focused-tests-only, its ref saying so with the session's
// checks since the run started, and the pass finishes and saves as after a passing final check. A pass an earlier
// editor left in its final check finishes the same way at the restart, its check stopped by its id; a pass in the fix
// round after a failed final check finishes when its review reports complete.

const PASS_REQUEST = { messageId: "pass-1", message: "Security pass the whole app.", genesisTask: "security-pass", submissionKind: "send" };
const FILES = ["src/a.js"];
const FOCUSED_REF = /^focused tests only, no full run; /u;

/** A host runner that counts the final checks it is asked to start and the checks it is asked to stop. */
function spyRunner() {
  const runner = {
    wholeRuns: 0,
    stopped: [],
    runWhole: async () => {
      runner.wholeRuns += 1;
      return { command: "npm run verify", counts: { passed: 1, failed: 0 }, exit: 0, runId: "whole-run" };
    },
    runNamedFiles: async ({ runArgv }) => ({ command: runArgv.join(" "), counts: { passed: 1, failed: 0 }, exit: 0, runId: "named-run" }),
    stopCheck: async ({ checkId }) => {
      runner.stopped.push(checkId);
    }
  };
  return runner;
}

async function passFixture(t, options = {}) {
  const genesis = createFakeGenesisPassRun({ files: FILES, titles: { "security-pass": "Security pass" } });
  const saves = [];
  const f = await fixture(t, { mode: "senior", autoSave: true }, {
    readyPlan: false, source: true, passRun: genesis, onPlanCompleted: async () => { saves.push("saved"); return "Saved."; }, ...options
  });
  genesis.head = await f.source.head();
  await f.service.send("session-1", PASS_REQUEST, f.context);
  await genesis.tick(f.context, { files: FILES, by: "host:vibe64" });
  return { f, genesis, saves, run: f.state().passRun };
}

const verifiedOf = (genesis) => genesis.calls.find(([name, input]) => name === "step" && input.step === "verified")?.[1];

async function until(condition, what, { ms = 5000 } = {}) {
  const deadline = Date.now() + ms;
  while (!(await condition())) {
    if (Date.now() > deadline) assert.fail(`timed out waiting for: ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

test("a pass that reaches reviewed finishes and saves at once on its focused tests, its checks named, no final check started", async (t) => {
  const checkRunner = spyRunner();
  const { f, genesis, saves } = await passFixture(t, { checkRunner });
  // The project's check records: this session's check since the run started is named; another session's, and one from
  // before the run, are not.
  const records = [
    { kind: "check-run", sessionId: "session-1", runId: "ck-mine-2", at: "2026-12-27T10:00:01.000Z", exit: 0 },
    { kind: "check-run", sessionId: "other-session", runId: "ck-other", at: "2026-12-27T10:00:00.500Z", exit: 0 },
    { kind: "check-run", sessionId: "session-1", runId: "ck-mine-1", at: "2026-12-27T10:00:00.000Z", exit: 1 },
    { kind: "check-run", sessionId: "session-1", runId: "ck-before", at: "2026-12-25T00:00:00.000Z", exit: 0 }
  ];
  await mkdir(path.join(f.context.runtime.stateRoot, "checks"), { recursive: true });
  await writeFile(path.join(f.context.runtime.stateRoot, "checks", "check-runs.json"), JSON.stringify({ schemaVersion: 1, records }));
  await finish(f, "complete");
  await finish(f, "complete");
  await until(() => genesis.sessions.get("session-1").done.length === 1, "the run finished");
  await until(() => saves.length === 1, "the work was saved");
  assert.equal(checkRunner.wholeRuns, 0, "no final check started");
  const verified = verifiedOf(genesis);
  assert.equal(verified.by, "host:focused-tests-only");
  assert.equal(verified.ref, "focused tests only, no full run; checks ck-mine-1, ck-mine-2");
  assert.equal(verified.head, await f.source.head());
  assert.equal(verified.exit, 0);
  assert.equal(f.state().status, "complete");
});

test("a pass in its final check when an earlier editor stopped finishes at the restart, its check stopped by its id", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "v64-pass-focused-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const first = createServerRun({ systemRoot: root, version: "0.1.86" });
  await first.started;
  const checkRunner = spyRunner();
  const { f, genesis, saves, run } = await passFixture(t, { serverRun: first, checkRunner });
  await finish(f, "complete");
  // As the editor before the patch left it: reviewed at HEAD, its final check Checking on the host's runner.
  await genesis.step(f.context, { step: "reviewed", through: genesis.head });
  await writePassCheck(f.context, {
    on: true, phase: "checking", passRun: run, part: { index: 1, count: 1, label: "Tests", checkId: "ck-left" }, at: "2026-12-27T00:00:00.000Z"
  });
  const state = moveRequest(f.state(), "nextStep");
  Object.assign(state, {
    planReview: false, planVerification: { status: "running", startedAt: "2026-12-27T00:00:00.000Z" }, delivery: "accepted", serverRunId: first.id
  });
  f.metadata.assistant_routing_request = JSON.stringify(state);
  await first.recordPlannedStop("server-shutdown");
  const next = createServerRun({ systemRoot: root, version: "0.1.86" });
  await next.started;
  await f.restart({ serverRun: next }).reconcile("session-1", f.context);
  await until(() => genesis.sessions.get("session-1").done.length === 1, "the run finished");
  await until(() => saves.length === 1, "the work was saved");
  assert.deepEqual(checkRunner.stopped, ["ck-left"], "the check the earlier editor left running is stopped by its id");
  assert.equal(checkRunner.wholeRuns, 0, "no final check runs again");
  assert.equal(verifiedOf(genesis).by, "host:focused-tests-only");
  assert.match(verifiedOf(genesis).ref, FOCUSED_REF);
  assert.equal(await readPassCheck(f.context), null, "the pass's check record goes");
});

test("a pass in the fix round after a failed final check finishes when its review reports complete", async (t) => {
  const checkRunner = spyRunner();
  const { f, genesis, saves, run } = await passFixture(t, { checkRunner });
  // The failed check's one automatic fix: the pass's check record Building with its fix used, the request the pass's
  // implementation turn again.
  await writePassCheck(f.context, { on: true, phase: "building", passRun: run, automaticFix: "used", at: "2026-12-27T00:00:00.000Z" });
  await finish(f, "complete");
  await finish(f, "complete");
  await until(() => genesis.sessions.get("session-1").done.length === 1, "the run finished");
  await until(() => saves.length === 1, "the work was saved");
  assert.equal(checkRunner.wholeRuns, 0, "no final check runs again");
  assert.equal(verifiedOf(genesis).by, "host:focused-tests-only");
  assert.equal(verifiedOf(genesis).ref, "focused tests only, no full run; none recorded");
});
