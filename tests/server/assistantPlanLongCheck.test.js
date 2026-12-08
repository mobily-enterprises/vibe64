import assert from "node:assert/strict";
import test from "node:test";
import { readPlanState, readWorkPlan, readWorkPlanPage } from "../../packages/vibe64-terminals/src/server/assistantWorkPlan.js";
import { assistantNextStep } from "../../packages/vibe64-terminals/src/shared/assistantNextStep.js";
import { fixture } from "../fixtures/assistantRouting.js";
import { NO_SERVER_RUN } from "../../packages/vibe64-terminals/src/server/turnInterruptions.js";
import { end, finish, implement, tickItems, completePlan } from "../fixtures/assistantPlanFlow.js";

// The incident of 7 Dec 2026, end to end on the simple plan machine (assistantPlanMachine.test.js has each rule on its
// own). A plan's whole Verification ran for about two hours on the host; every message the person sent meanwhile was
// refused ("preparing its next step"), and their Continue started a second whole Verification that ran interleaved
// with the first. Now: one final check at a time; its first failing part (lint here) stops the plan with one message,
// the part's first error lines and Fix it / Retry; a message while it runs stops it and reaches the AI; Continue or
// Retry while it runs starts nothing; an orderly restart runs it again from the start, once.

const PARTS = ["lint", "unit tests", "browser tests"];
const LINT_LINES = ["src/form.js", "  12:7  error  'name' is assigned a value but never used  no-unused-vars"];

/**
 * A host's check runner whose whole run is slow: it reports its first part (lint) and keeps running until the test
 * answers it (`answer(i, ...)`), or until its signal aborts, as a stopped check ends. It counts the whole runs running at
 * once, which must never pass one. `failAtLint` answers as a fail-fast host does: lint failed, the other parts never ran.
 */
function slowRunner() {
  const runs = [];
  const waiting = [];
  let running = 0;
  const seen = { maxRunning: 0, parts: [] };
  return {
    runs,
    seen,
    get running() { return running; },
    /** The next whole run's start (index `n`, from 0). */
    started(n) {
      if (runs[n]) return Promise.resolve(runs[n]);
      const gate = Promise.withResolvers();
      waiting[n] = gate;
      return gate.promise;
    },
    answer(n, value) { runs[n].answer.resolve(value); },
    release() { for (const run of runs) run.answer.resolve({ refusal: { reason: "the test ended" } }); },
    async runWhole(request) {
      running += 1;
      seen.maxRunning = Math.max(seen.maxRunning, running);
      const run = { request, answer: Promise.withResolvers() };
      const n = runs.push(run) - 1;
      request.signal?.addEventListener("abort", () => run.answer.resolve({ refusal: { reason: `check c-${n} was stopped`, runId: `c-${n}` } }), { once: true });
      // Fail fast: the host starts the first part and stops at it when it fails, so the parts after it never start.
      seen.parts.push(PARTS[0]);
      request.onPart?.({ label: PARTS[0], index: 1, count: PARTS.length });
      waiting[n]?.resolve(run);
      try {
        return await run.answer.promise;
      } finally {
        running -= 1;
      }
    },
    async runNamedFiles() {
      throw new Error("a plan's final check never reruns an item's tests");
    }
  };
}
const failAtLint = (runId) => ({ command: "npm run lint; npm test; npm run test:e2e", counts: null, exit: 1, runId,
  parts: [{ label: "lint", command: "npm run lint", exit: 1, runId, failedFiles: [], firstLines: LINT_LINES }],
  notRun: ["unit tests", "browser tests"] });
const message = (messageId, text, extra = {}) => ({ messageId, message: text, submissionKind: "send", ...extra });
const ROUTER_TAIL = async () => [{ user: { text: "Please propose validation." }, messages: [{ role: "assistant", text: "Add the agreed required-field rule." }] }];
/** Waits, briefly, for what the routing does after its lock (the part it records, a run it may start). */
async function until(condition, what) {
  for (let tries = 0; tries < 500; tries += 1) {
    if (await condition()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.fail(`timed out waiting for ${what}`);
}

test("a slow final check that fails at lint: one check at a time, a message is answered beside it, Stop stops it, Continue and Retry start nothing, an orderly restart reruns it once", async (t) => {
  const runner = slowRunner();
  const f = await fixture(t, { mode: "auto" }, { readyPlan: false, checkRunner: runner, serverRun: { ...NO_SERVER_RUN, id: "run-1" } });
  // A failing assertion leaves no check running behind it.
  t.after(() => runner.release());

  // 1. Every item built and reviewed: Checking starts, the host's runner runs the whole Verification once.
  await implement(f);
  await tickItems(f);
  await completePlan(f);
  const aiTurns = f.sends.length;
  const checking = finish(f, "complete");
  const first = await runner.started(0);
  await until(async () => (await readPlanState(f.context))?.part, "the part the plan bar names");
  assert.equal(runner.runs.length, 1);
  assert.deepEqual(await readPlanState(f.context).then(({ state, part }) => ({ state, part })),
    { state: "checking", part: { index: 1, count: 3, label: "lint" } }, "the plan bar names the part running");
  f.context.runtime.store.readConversationTail = ROUTER_TAIL;

  // 3a. Continue, then Retry, pressed while the check runs: nothing new starts and the running check goes on.
  for (const [id, text] of [["continue-1", "Continue"], ["retry-1", "Retry the plan."]]) {
    // Whichever comes first: its answer, or a second check (which starts before the answer, and holds it).
    const pressed = f.service.send("session-1", message(id, text, { passAction: "continue" }), f.context).catch((error) => error);
    await Promise.race([pressed, runner.started(1)]);
    assert.equal(runner.runs.length, 1, `${text} while the check runs starts no second check`);
    assert.equal(first.request.signal.aborted, false, `${text} leaves the running check running`);
    assert.equal((await readPlanState(f.context)).state, "checking");
  }
  assert.equal(f.sends.length, aiTurns, "nothing went to the AI");

  // 3b. A message while the check runs is never refused: the AI answers it, and the check runs on (E81, 8 Dec 2026: a
  // message pauses the AI's work, never a running check). Only Stop stops the check.
  const answer = await f.service.send("session-1", message("m-1", "Why is this taking so long?"), f.context);
  assert.equal(answer.delivered, true);
  assert.match(f.sends.at(-1).input.message, /Why is this taking so long\?/u);
  assert.equal(first.request.signal.aborted, false, "the running check runs on");
  assert.equal((await readPlanState(f.context)).state, "checking");
  await f.service.stop("session-1", f.context);
  assert.equal(first.request.signal.aborted, true, "Stop stops the running check");
  await checking;
  assert.equal(runner.running, 0);
  const afterStop = await readPlanState(f.context);
  assert.deepEqual([afterStop.state, afterStop.stopped.reason, afterStop.stopped.stoppedIn], ["stopped", "stop", "checking"]);
  await f.service.afterTurn("session-1", end(f.state()), f.context);

  // The person's Retry: Checking runs the whole Verification again, from its start.
  const retrying = f.service.send("session-1", message("retry-2", "Retry the plan.", { passAction: "continue" }), f.context);
  const second = await runner.started(1);
  assert.equal((await readPlanState(f.context)).state, "checking");

  // 5. An orderly restart while it runs: the next editor finds the plan Checking and runs the check again from the
  // start, once. (This editor and its check stop with the restart; the next one has its own runner.)
  const next = slowRunner();
  t.after(() => next.release());
  const restarted = f.restart({ checkRunner: next, serverRun: { ...NO_SERVER_RUN, id: "run-2",
    endOf: async (id) => id === "run-1" ? { cause: "restart", at: "2026-12-07T09:00:00.000Z" } : null } });
  const reconciling = restarted.reconcile("session-1", f.context);
  await next.started(0);
  assert.equal((await readPlanState(f.context)).state, "checking", "the restart kept the plan Checking");

  // 2. Lint, the first part, fails: the plan is Stopped within it, with one message, lint's first error lines, its log
  // and Fix it / Retry. No other part ran.
  next.answer(0, failAtLint("c-31"));
  await reconciling;
  const { state, stopped } = await readPlanState(f.context);
  assert.equal(state, "stopped");
  assert.deepEqual([stopped.reason, stopped.stoppedIn, stopped.part, stopped.firstLines, stopped.log],
    ["check-failed", "checking", "lint", LINT_LINES, "vibe64-helper check follow c-31"]);
  assert.match(stopped.message, /failed in one part: lint \(npm run lint\) exited 1/u);
  assert.match(stopped.message, /Not run: unit tests, browser tests/u);
  assert.deepEqual(next.seen.parts, ["lint"]);
  const { current } = await readWorkPlanPage(f.context, { summary: true });
  const card = assistantNextStep({ step: current.step, planContinues: true });
  assert.deepEqual([card.state, card.primary?.label, card.secondary?.label], ["stopped", "Fix it", "Retry"]);
  assert.deepEqual(card.stopped.firstLines, LINT_LINES);

  // Once: another reconcile runs nothing, and the check the restart cut short changes nothing when it ends.
  await restarted.reconcile("session-1", f.context);
  assert.equal(next.runs.length, 1, "the restart reran the check once");
  runner.answer(1, { command: "npm run lint", counts: null, exit: 0, runId: "c-1", parts: [] });
  await retrying.catch(() => null);
  assert.equal(second.request.signal.aborted, false);
  assert.equal((await readPlanState(f.context)).stopped.reason, "check-failed");
  assert.equal((await readWorkPlan(f.context)).status, "completed", "nothing finished the plan");

  // Never two whole checks at once, in either editor, and only lint ever started.
  assert.deepEqual([runner.seen.maxRunning, next.seen.maxRunning, runner.runs.length, next.runs.length], [1, 1, 2, 1]);
  assert.deepEqual(runner.seen.parts, ["lint", "lint"]);
  assert.equal(f.sends.length, aiTurns + 1, "only the person's message went to the AI");
});
