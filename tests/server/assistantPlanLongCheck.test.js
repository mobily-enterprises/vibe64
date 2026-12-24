import assert from "node:assert/strict";
import test from "node:test";
import { readPlanState, readWorkPlan, readWorkPlanPage } from "../../packages/vibe64-terminals/src/server/assistantWorkPlan.js";
import { planRunState, planWaitingLine } from "../../packages/vibe64-terminals/src/shared/planState.js";
import { fixture, reportOutcome } from "../fixtures/assistantRouting.js";
import { requestInFlight } from "@local/vibe64-runtime/shared/assistantRequestState";
import { NO_SERVER_RUN } from "../../packages/vibe64-terminals/src/server/turnInterruptions.js";
import { end, finish, fixedOnce, implement, tickItems, completePlan } from "../fixtures/assistantPlanFlow.js";

// The incident of 7 Dec 2026, end to end on the simple plan machine (assistantPlanMachine.test.js has each rule on its
// own). A plan's whole Verification ran for about two hours on the host; every message the person sent meanwhile was
// refused ("preparing its next step"), and their Continue started a second whole Verification that ran interleaved
// with the first. Now: one final check at a time; its first failing part (lint here) goes to the plan's one automatic
// fix, told the part's first error lines and log (the owner, 9 Dec 2026); a message while it runs reaches the AI and
// the check runs on; Resume while it runs starts nothing; an orderly restart runs it again from the start, once.

const PARTS = ["lint", "unit tests", "browser tests"];
const LINT_LINES = ["src/form.js", "  12:7  error  'name' is assigned a value but never used  no-unused-vars"];

/**
 * A host's check runner whose whole run is slow: it reports its first part (lint) and keeps running until the test
 * answers it (`answer(i, ...)`), or until its signal aborts, as a stopped check ends. It counts the whole runs running at
 * once, which must never pass one. `failAtLint` answers as a fail-fast host does: lint failed, the other parts never ran.
 * `stopAnswersLate`: a stopped run answers only when the test answers it, as a run whose teardown takes a while does.
 */
function slowRunner({ stopAnswersLate = false } = {}) {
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
      if (!stopAnswersLate) {
        request.signal?.addEventListener("abort", () => run.answer.resolve({ refusal: { reason: `check c-${n} was stopped`, runId: `c-${n}` } }), { once: true });
      }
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
// What the plan's one automatic fix shows in the chat, as Vibe64's.
const FIX = "Fix what failed in the plan's final check.";
const fieldsOf = (record) => ({ on: record?.on, phase: record?.phase, waiting: record?.waiting, automaticFix: record?.automaticFix });
const message = (messageId, text, extra = {}) => ({ messageId, message: text, submissionKind: "send", ...extra });
const ROUTER_TAIL = async () => [{ user: { text: "Please propose validation." }, messages: [{ role: "assistant", text: "Add the agreed required-field rule." }] }];
/** Where the plan's record leaves it: working, checking, waiting or paused (planRunState). */
const runState = async (f) => planRunState(await readPlanState(f.context));
/** Waits, briefly, for what the routing does after its lock (the part it records, a run it may start). */
async function until(condition, what) {
  for (let tries = 0; tries < 500; tries += 1) {
    if (await condition()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.fail(`timed out waiting for ${what}`);
}

test("a slow final check that fails at lint: one check at a time, a message is answered beside it, Stop stops it, Resume starts nothing, an orderly restart reruns it once", async (t) => {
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
  assert.deepEqual(await readPlanState(f.context).then(({ phase, part }) => ({ phase, part })),
    { phase: "checking", part: { index: 1, count: 3, label: "lint" } }, "the plan bar names the part running");
  f.context.runtime.store.readConversationTail = ROUTER_TAIL;

  // 3a. Resume pressed while the check runs: nothing new starts and the running check goes on.
  // Whichever comes first: its answer, or a second check (which starts before the answer, and holds it).
  const pressed = f.service.send("session-1", message("resume-1", "Resume", { planAction: "resume" }), f.context).catch((error) => error);
  await Promise.race([pressed, runner.started(1)]);
  assert.equal(runner.runs.length, 1, "Resume while the check runs starts no second check");
  assert.equal(first.request.signal.aborted, false, "Resume leaves the running check running");
  assert.equal(await runState(f), "checking");
  assert.equal(f.sends.length, aiTurns, "nothing went to the AI");
  // Resume answers that it turned the plan on and sent nothing.
  assert.deepEqual(await pressed, { ok: true, delivered: false, messageId: "resume-1", planAction: "resume" });

  // 3b. A message while the check runs is never refused: the AI answers it, and the check runs on (E81, 8 Dec 2026: a
  // message pauses the AI's work, never a running check). Only Stop stops the check.
  const answer = await f.service.send("session-1", message("m-1", "Why is this taking so long?"), f.context);
  assert.equal(answer.delivered, true);
  assert.match(f.sends.at(-1).input.message, /Why is this taking so long\?/u);
  assert.equal(first.request.signal.aborted, false, "the running check runs on");
  assert.equal(await runState(f), "checking");
  await f.service.stop("session-1", f.context);
  assert.equal(first.request.signal.aborted, true, "Stop stops the running check");
  await checking;
  assert.equal(runner.running, 0);
  const afterStop = await readPlanState(f.context);
  assert.deepEqual([afterStop.on, afterStop.phase, afterStop.waiting?.kind], [true, "checking", "check-stopped"]);
  await f.service.afterTurn("session-1", end(f.state()), f.context);

  // The person's next message: answered first, then its turn's end runs the whole Verification again, from its start.
  await f.service.send("session-1", message("m-2", "Run it again."), f.context);
  const retrying = f.service.afterTurn("session-1", end(f.state()), f.context);
  const second = await runner.started(1);
  assert.equal(await runState(f), "checking");

  // 5. An orderly restart while it runs: the next editor finds the plan Checking and runs the check again from the
  // start, once. (This editor and its check stop with the restart; the next one has its own runner.)
  const next = slowRunner();
  t.after(() => next.release());
  const restarted = f.restart({ checkRunner: next, serverRun: { ...NO_SERVER_RUN, id: "run-2",
    endOf: async (id) => id === "run-1" ? { cause: "restart", at: "2026-12-07T09:00:00.000Z" } : null } });
  const reconciling = restarted.reconcile("session-1", f.context);
  await next.started(0);
  assert.equal(await runState(f), "checking", "the restart kept the plan Checking");

  // 2. Lint, the first part, fails: the plan's one automatic fix builds, told lint's failure, its first error lines and
  // its log. No other part ran.
  next.answer(0, failAtLint("c-31"));
  await reconciling;
  // Reconcile never waits for the check it started: the check's end, and the fix that follows it, come on their own.
  await until(() => f.sends.at(-1).input.displayMessage === FIX, "the automatic fix");
  assert.deepEqual(fieldsOf(await readPlanState(f.context)), { on: true, phase: "building", waiting: undefined, automaticFix: "used" });
  const fix = f.sends.at(-1).input;
  assert.equal(fix.displayMessage, FIX);
  for (const fact of [/failed in one part: lint \(npm run lint\) exited 1/u, /Not run: unit tests, browser tests/u,
    /no-unused-vars/u, /vibe64-helper check follow c-31/u]) {
    assert.match(fix.message, fact);
  }
  assert.deepEqual(next.seen.parts, ["lint"]);
  const { current } = await readWorkPlanPage(f.context, { summary: true });
  assert.equal(current.step.planState.waiting, undefined, "nothing waits for the person: the fix builds");

  // Once: another reconcile runs no check, and the check the restart cut short changes nothing when it ends.
  await restarted.reconcile("session-1", f.context);
  assert.equal(next.runs.length, 1, "the restart reran the check once");
  runner.answer(1, { command: "npm run lint", counts: null, exit: 0, runId: "c-1", parts: [] });
  // That check's end settles as an ordinary turn end does, with no failure.
  assert.deepEqual(await retrying.then((value) => ({ value }), (error) => ({ error: `${error.code}: ${error.message}` })),
    { value: undefined });
  assert.equal(second.request.signal.aborted, false);
  assert.equal(await runState(f), "working");
  assert.equal((await readWorkPlan(f.context)).status, "active", "nothing finished the plan: the fix works on it");

  // Never two whole checks at once, in either editor, and only lint ever started.
  assert.deepEqual([runner.seen.maxRunning, next.seen.maxRunning, runner.runs.length, next.runs.length], [1, 1, 2, 1]);
  assert.deepEqual(runner.seen.parts, ["lint", "lint"]);
  // The person's two messages, and the one automatic fix.
  assert.equal(f.sends.length, aiTurns + 3, "only the person's messages and the automatic fix went to the AI");
});

/**
 * Startup recovery of the open projects' chats (serviceTurnRecovery.js), as the restarted editor runs it: it visits the
 * sessions in the order given, one after another, each a fixture's chat and that chat's routing in the restarted editor.
 * @param {Record<string, { f: object, routing: object }>} sessions by the id recovery knows each session by
 * @param {string[]} recovered the sessions whose assistant recovery prepared (and so reconciled), in order
 */
async function recovery(sessions, recovered) {
  const { createServiceTurnRecovery } = await import("../../packages/vibe64-terminals/src/server/serviceTurnRecovery.js");
  const { silentLogger } = await import("@jskit-ai/kernel/server/runtime/logger");
  for (const { f } of Object.values(sessions)) f.context.runtime.store.listSessionConversations = async () => [];
  return createServiceTurnRecovery({
    state: { lifecycle: { closing: false }, shutdownSignal: new AbortController(),
      assistantRuntime: { authorizeProjectMessage: async (sender) => sender } },
    logger: silentLogger,
    project: { listProjects: async () => ({ projects: [{ slug: "shop", runtime: { open: true } }] }), runInProjectContext: async (_slug, operation) => operation() },
    sessionAccess: { listOpenProjectRuntimeSessions: async () => Object.keys(sessions).map((sessionId) => ({ sessionId })),
      projectRuntimeContext: () => ({ projectSlug: "shop" }) },
    assistantContext: { assistantSessionOptions: async (sessionId) => sessions[sessionId].f.context },
    ensureAgentSession: async (sessionId) => {
      recovered.push(sessionId);
      // Each fixture's chat is its own session-1.
      await sessions[sessionId].routing.reconcile("session-1", sessions[sessionId].f.context);
      return { ok: true };
    },
    mainChatRouting: { stopUnrecovered: async () => false },
    sessionConversations: {},
    serverRun: { id: "run-2", isRunning: async () => false },
    retryAfterMs: 5
  });
}
const PASSED = { command: "npm run lint; npm test; npm run test:e2e", counts: null, exit: 0, runId: "c-9", parts: [] };
// The editor after run-1, which stopped in order (an orderly hot patch restart) or crashed; it started after every
// record of run-1's, as a restarted editor does.
const nextRun = (cause) => {
  const ended = { cause, at: "2026-12-10T10:10:00.000Z" };
  return { ...NO_SERVER_RUN, id: "run-2", startedAt: new Date(Date.now() + 1000).toISOString(),
    endOf: async (id) => id === "run-1" ? ended : null, previousEnd: async () => ended };
};

// A Checking record never outlives its check (item 2). A message during a host-run check replaces the check's request
// (E81), so the request no longer says a check runs; a restart then finds the plan Checking with nothing running or
// resuming it. 10 Dec 2026: an orderly hot patch restart came after the person asked "Where are the tests running
// now?", and the plan stopped ("Plan stopped: Vibe64 restarted during the final check") until their Retry. An orderly
// restart keeps the plan's state, so startup recovery runs the check again, as it does a check its request owns.
test("an orderly restart after a message during the final check runs the check again, and its pass makes the plan Done", async (t) => {
  const runner = slowRunner();
  const f = await fixture(t, { mode: "auto" }, { readyPlan: false, checkRunner: runner, serverRun: { ...NO_SERVER_RUN, id: "run-1" } });
  t.after(() => runner.release());
  await implement(f);
  await tickItems(f);
  await completePlan(f);
  const checking = finish(f, "complete");
  await runner.started(0);
  f.context.runtime.store.readConversationTail = ROUTER_TAIL;
  const answer = await f.service.send("session-1", message("m-1", "Where are the tests running now?"), f.context);
  assert.equal(answer.delivered, true);
  assert.notEqual(f.state().planVerification?.status, "running", "the message's request owns no check");
  // The message's answer ends, as its engine's run record says: nothing is at work on the chat's request (Vibe64's own
  // work on it, never its stored state, assistantRequestState.js), only the plan's record says Checking.
  await f.service.afterTurn("session-1", end(f.state()), f.context);
  f.context.session.agentRuns = [{ providerTurnId: f.state().turnId, state: "completed" }];
  assert.equal(requestInFlight(f.state()), false);
  assert.equal(await runState(f), "checking");
  const request = f.state();

  // The restart: startup recovery visits the session for its Checking record alone, and its reconcile runs the check
  // again from the start, on the restarted editor's runner, leaving the message's request as it was.
  const next = slowRunner();
  t.after(() => next.release());
  const recovered = [];
  const recovering = (await recovery({ "session-1": { f, routing: f.restart({ checkRunner: next, serverRun: nextRun("restart") }) } }, recovered))();
  await until(() => next.runs.length === 1, "the check to run again");
  assert.deepEqual(recovered, ["session-1"], "recovery visited the Checking session");
  assert.equal(await runState(f), "checking");
  assert.deepEqual(f.state(), request);

  // It passes: the plan is Done and archived, and the message's request stays as it was.
  next.answer(0, PASSED);
  assert.equal((await recovering).ok, true);
  // Recovery never waits for the check it started: the check's end comes on its own.
  await until(async () => await readPlanState(f.context) === null, "the check's end");
  assert.equal(await readPlanState(f.context), null, "the plan is Done");
  assert.equal(await readWorkPlan(f.context), null);
  assert.deepEqual(f.state(), request);
  assert.equal(next.runs.length, 1, "once");
  // The cut-short check's end changes nothing.
  runner.answer(0, { command: "npm run lint", counts: null, exit: 0, runId: "c-0", parts: [] });
  await checking;
  assert.equal(await readPlanState(f.context), null);
});

// The same restart while the message's answer still ran: the answer resumes first, the check runs again beside it, and
// a failure's automatic fix waits for the answer to end, as it would have before the restart.
test("an orderly restart during the answer to a message sent while the final check ran resumes the answer, runs the check again beside it, and its fix waits for the answer", async (t) => {
  const runner = slowRunner();
  const f = await fixture(t, { mode: "auto" }, { readyPlan: false, checkRunner: runner, serverRun: { ...NO_SERVER_RUN, id: "run-1" } });
  t.after(() => runner.release());
  await implement(f);
  await tickItems(f);
  await completePlan(f);
  const checking = finish(f, "complete");
  await runner.started(0);
  f.context.runtime.store.readConversationTail = ROUTER_TAIL;
  // A question, which Router answers as a conversation of its own.
  f.router.respond = async () => ({ ok: true, text: '{"mode":"senior"}' });
  await f.service.send("session-1", message("m-1", "Where are the tests running now?"), f.context);
  assert.deepEqual([f.state().messageId, f.state().status, f.state().serverRunId], ["m-1", "working", "run-1"]);

  const next = slowRunner();
  t.after(() => next.release());
  const restarted = f.restart({ checkRunner: next, serverRun: nextRun("restart") });
  const reconciling = restarted.reconcile("session-1", f.context);
  await until(() => next.runs.length === 1, "the check to run again");
  assert.equal(f.sends.at(-1).input.displayMessage, "Continue after the interruption.", "the answer resumed first");
  assert.deepEqual([f.state().messageId, f.state().status], ["m-1", "working"]);
  assert.equal(await runState(f), "checking");
  // The resumed answer's turn runs, as its engine says.
  f.turnRuns();

  // Lint fails while the answer runs: the plan waits, its automatic fix owed to the answer's end.
  const sent = f.sends.length;
  next.answer(0, failAtLint("c-41"));
  await reconciling;
  // Reconcile never waits for the check it started: the check's end comes on its own.
  await until(async () => (await readPlanState(f.context)).waiting, "the check's end");
  const { waiting } = await readPlanState(f.context);
  assert.deepEqual([waiting?.kind, waiting?.owed], ["check-failed", "fix"]);
  assert.equal(f.sends.length, sent, "nothing starts beside the answer");
  f.turnIdle();
  await restarted.afterTurn("session-1", end(f.state()), f.context);
  assert.equal(f.sends.length, sent + 1, "the answer's end starts the fix, once");
  assert.equal(f.sends.at(-1).input.displayMessage, FIX);
  assert.deepEqual(fieldsOf(await readPlanState(f.context)), { on: true, phase: "building", waiting: undefined, automaticFix: "used" });
  runner.answer(0, { command: "npm run lint", counts: null, exit: 0, runId: "c-0", parts: [] });
  await checking;
  assert.equal(await runState(f), "working");
});

// 10 Dec 2026: restart recovery visits the sessions one after another, and a final check run again after a hot patch
// restart runs for as long as the whole check takes (about 40 minutes for a large project). Recovery starts it and goes
// on: the next session's resume never waits for it.
test("restart recovery resumes the next session at once while an earlier session's final check runs again", async (t) => {
  // The first session: a message replaced its final check's request, and the editor then restarted in order.
  const runner = slowRunner();
  const f = await fixture(t, { mode: "auto" }, { readyPlan: false, checkRunner: runner, serverRun: { ...NO_SERVER_RUN, id: "run-1" } });
  t.after(() => runner.release());
  await implement(f);
  await tickItems(f);
  await completePlan(f);
  const checking = finish(f, "complete");
  await runner.started(0);
  f.context.runtime.store.readConversationTail = ROUTER_TAIL;
  await f.service.send("session-1", message("m-1", "Where are the tests running now?"), f.context);
  await f.service.afterTurn("session-1", end(f.state()), f.context);
  // The second session: its Senior chat's turn was running when the editor restarted.
  const other = await fixture(t, { mode: "senior" }, { serverRun: { ...NO_SERVER_RUN, id: "run-1" } });
  await other.service.send("session-1", message("request-2", "Add the agreed required-field rule."), other.context);
  assert.deepEqual([other.state().status, other.sends.length], ["working", 1]);

  const next = slowRunner();
  t.after(() => next.release());
  const recovered = [];
  const pass = (await recovery({
    "session-1": { f, routing: f.restart({ checkRunner: next, serverRun: nextRun("restart") }) },
    "session-2": { f: other, routing: other.restart({ serverRun: nextRun("restart") }) }
  }, recovered))();
  await until(() => other.sends.length === 2, "the second session's resume");
  assert.equal(other.sends.at(-1).input.displayMessage, "Continue after the interruption.");
  assert.deepEqual([next.runs.length, next.running], [1, 1], "the first session's check runs again meanwhile");
  assert.equal((await pass).ok, true, "the pass ends while that check still runs");
  assert.deepEqual(recovered, ["session-1", "session-2"]);
  assert.equal(await runState(f), "checking");

  // The check run again still decides the plan: it passes, and the plan is Done.
  next.answer(0, PASSED);
  await until(async () => await readPlanState(f.context) === null, "the plan to be Done");
  runner.answer(0, { command: "npm run lint", counts: null, exit: 0, runId: "c-0", parts: [] });
  await checking;
  assert.equal(await readPlanState(f.context), null);
});

// The same for a plan's first final check: its Review and Deslop completed the plan and reported, then the editor
// restarted before deciding that turn's end. The next editor's reconcile decides it, which begins the final check;
// recovery starts it and goes on to the next session's resume.
test("restart recovery resumes the next session at once while an earlier session's first final check runs", async (t) => {
  // The first session: its Review and Deslop turn completed the plan and reported complete; its end was never decided.
  const f = await fixture(t, { mode: "auto" }, { readyPlan: false, checkRunner: slowRunner(), serverRun: { ...NO_SERVER_RUN, id: "run-1" } });
  await implement(f);
  await tickItems(f);
  await completePlan(f);
  await reportOutcome(f, "complete", { involved: true });
  const reviewed = f.state();
  f.context.runtime.store.readConversationTail = async () => [{ user: { messageId: reviewed.followup?.messageId || reviewed.messageId,
    text: "Execute the plan" }, assistant: { text: "Actual final explanation." }, messages: [{ role: "assistant", text: "Actual final explanation." }] }];
  f.context.session.agentRuns = [{ active: false, state: "completed", providerTurnId: reviewed.turnId }];
  assert.equal(await runState(f), "working");
  // The second session: its Senior chat's turn was running when the editor restarted.
  const other = await fixture(t, { mode: "senior" }, { serverRun: { ...NO_SERVER_RUN, id: "run-1" } });
  await other.service.send("session-1", message("request-2", "Add the agreed required-field rule."), other.context);
  assert.deepEqual([other.state().status, other.sends.length], ["working", 1]);

  const next = slowRunner();
  t.after(() => next.release());
  const recovered = [];
  const pass = (await recovery({
    "session-1": { f, routing: f.restart({ checkRunner: next, serverRun: nextRun("restart") }) },
    "session-2": { f: other, routing: other.restart({ serverRun: nextRun("restart") }) }
  }, recovered))();
  await until(() => other.sends.length === 2, "the second session's resume");
  assert.equal(other.sends.at(-1).input.displayMessage, "Continue after the interruption.");
  assert.deepEqual([next.runs.length, next.running], [1, 1], "the first session's final check runs meanwhile");
  assert.equal((await pass).ok, true, "the pass ends while that check still runs");
  assert.deepEqual(recovered, ["session-1", "session-2"]);
  assert.equal(await runState(f), "checking");

  // The check still decides the plan: it passes, and the plan is Done.
  next.answer(0, PASSED);
  await until(async () => await readPlanState(f.context) === null, "the plan to be Done");
  assert.equal(await readWorkPlan(f.context), null);
});

// After a crash the same left-over Checking record leaves the plan waiting for the person with a clear reason, and
// nothing reruns the check by itself: a check that brought the editor down must never rerun itself in a loop. This holds
// when the restarted editor admits a message before it reconciles the chat (the first recovery try waited for the editor
// before, say): the request is now this editor's, but the record is older than this editor and the run before it
// crashed. Left Checking, nothing could reach it, and the session would read as busy for good. The message is
// Colleague's, a request of its own: the person's own would carry the plan on and run the check (15 Dec 2026).
test("after a crash a Checking record older than the editor leaves the plan waiting, also when the editor answered a message first", async (t) => {
  const runner = slowRunner();
  const f = await fixture(t, { mode: "auto" }, { readyPlan: false, checkRunner: runner, serverRun: { ...NO_SERVER_RUN, id: "run-1" } });
  t.after(() => runner.release());
  await implement(f);
  await tickItems(f);
  await completePlan(f);
  const checking = finish(f, "complete");
  await runner.started(0);
  f.context.runtime.store.readConversationTail = ROUTER_TAIL;
  await f.service.send("session-1", message("m-1", "Why is this taking so long?"), f.context);
  await f.service.afterTurn("session-1", end(f.state()), f.context);

  const next = slowRunner();
  t.after(() => next.release());
  const restarted = f.restart({ checkRunner: next, serverRun: nextRun("crash") });
  const answer = await restarted.send("session-1", { ...message("m-2", "Is it still running?"),
    turnMetadata: { source: "orchestrator", orchestrator: { client: "colleague", forPerson: "owner" } } }, f.context);
  assert.equal(answer.delivered, true);
  assert.equal(f.state().serverRunId, "run-2", "the request is this editor's");
  await restarted.afterTurn("session-1", end(f.state()), f.context);
  await restarted.reconcile("session-1", f.context);
  const { on, phase, waiting } = await readPlanState(f.context);
  assert.deepEqual([on, phase, waiting?.kind], [true, "checking", "interrupted"]);
  assert.match(waiting.message, /your next message runs it again/u);
  // The bar's one line says why it waits: no AI turn was running.
  assert.equal(planWaitingLine(waiting), "Waiting for you: Vibe64 stopped during the final check");
  assert.equal(next.runs.length, 0, "nothing reran the check by itself");
  // The cut-short check's end changes nothing.
  runner.answer(0, { command: "npm run lint", counts: null, exit: 0, runId: "c-0", parts: [] });
  await checking;
  assert.equal((await readPlanState(f.context)).waiting.kind, "interrupted");
});

// The same left-over Checking record, from a plan the person paused while its check ran: Pause lets a running check
// finish (15 Dec 2026), so the record still says it runs. Read as Paused rather than Checking, the restarted editor
// neither ran the check again nor let the plan wait, and the session read as Checking for good, with nothing running.
test("a paused plan's Checking record older than the editor: an orderly restart runs its check again, a crash leaves it waiting, still paused", async (t) => {
  for (const cause of ["restart", "crash"]) {
    const runner = slowRunner();
    const f = await fixture(t, { mode: "auto" }, { readyPlan: false, checkRunner: runner, serverRun: { ...NO_SERVER_RUN, id: "run-1" } });
    t.after(() => runner.release());
    await implement(f);
    await tickItems(f);
    await completePlan(f);
    const checking = finish(f, "complete");
    await runner.started(0);
    await f.service.send("session-1", message(`pause-${cause}`, "Pause", { planAction: "pause" }), f.context);
    f.context.runtime.store.readConversationTail = ROUTER_TAIL;
    await f.service.send("session-1", message("m-1", "Why is this taking so long?"), f.context);
    await f.service.afterTurn("session-1", end(f.state()), f.context);
    assert.deepEqual(fieldsOf(await readPlanState(f.context)), { on: false, phase: "checking", waiting: undefined, automaticFix: undefined }, cause);

    const next = slowRunner();
    t.after(() => next.release());
    await f.restart({ checkRunner: next, serverRun: nextRun(cause) }).reconcile("session-1", f.context);
    if (cause === "restart") {
      // The check the restart cut short runs again, still paused, and its pass is recorded: the plan is Done.
      await until(() => next.runs.length === 1, `${cause}: the check to run again`);
      next.answer(0, PASSED);
      await until(async () => await readPlanState(f.context) === null, `${cause}: the check's end`);
      assert.equal(await readWorkPlan(f.context), null, `${cause}: Done`);
    } else {
      const { on, phase, waiting } = await readPlanState(f.context);
      assert.deepEqual([on, phase, waiting?.kind, waiting?.why], [false, "checking", "interrupted", "Vibe64 stopped during the final check"], cause);
      assert.equal(next.runs.length, 0, "nothing reran the check by itself");
    }
    runner.answer(0, { command: "npm run lint", counts: null, exit: 0, runId: "c-0", parts: [] });
    await checking;
  }
});

// A check this editor ran ends, and its end waits for the lock behind a reconcile (a page opening the chat): no check
// runs any more and the request is a message's (E81), but the Checking record is this editor's, so the reconcile keeps
// it and the check's own end makes the plan Done.
test("a reconcile ahead of this editor's check end keeps the plan Checking for that end", async (t) => {
  const runner = slowRunner();
  const f = await fixture(t, { mode: "auto" }, { readyPlan: false, checkRunner: runner, serverRun: { ...NO_SERVER_RUN, id: "run-1", startedAt: "2026-12-08T00:00:00.000Z" } });
  t.after(() => runner.release());
  await implement(f);
  await tickItems(f);
  await completePlan(f);
  const checking = finish(f, "complete");
  await runner.started(0);
  f.context.runtime.store.readConversationTail = ROUTER_TAIL;
  await f.service.send("session-1", message("m-1", "Why is this taking so long?"), f.context);
  await f.service.afterTurn("session-1", end(f.state()), f.context);
  const held = f.holdLock();
  await held.started;
  const reconciling = f.service.reconcile("session-1", f.context);
  runner.answer(0, { command: "npm run lint", counts: null, exit: 0, runId: "c-0", parts: [] });
  await until(() => runner.running === 0, "the check's end");
  held.release();
  await reconciling;
  await checking;
  assert.equal(await readPlanState(f.context), null, "the check's end made the plan Done");
  assert.equal(await readWorkPlan(f.context), null);
});

// The plan bar's Stop of a running check with no AI turn (item 7): routing's Stop stops the check, the plan waiting for
// the person, and says so, so the service's Stop interrupts no turn that doesn't exist and reports success.
test("Stop of a final check with no AI turn stops it and reports success without interrupting a turn", async (t) => {
  const { stopSessionWork } = await import("../../packages/vibe64-terminals/src/server/serviceAssistant.js");
  const runner = slowRunner();
  const f = await fixture(t, { mode: "auto" }, { readyPlan: false, checkRunner: runner, serverRun: { ...NO_SERVER_RUN, id: "run-1" } });
  t.after(() => runner.release());
  await implement(f);
  await tickItems(f);
  await completePlan(f);
  const checking = finish(f, "complete");
  const first = await runner.started(0);
  assert.equal(await runState(f), "checking");
  const interrupts = [];
  const stopped = await stopSessionWork({
    assistantContext: { assistantSessionOptions: async () => f.context },
    assistantRouting: f.service,
    goals: { stopGoalIntent: async () => {}, pauseGoalOnStop: async () => {} },
    sessionAgent: {
      interruptTurn: async () => { interrupts.push(true); return { ok: false, error: "No turn is running." }; },
      sessionState: async () => ({ turn: { active: false } })
    }
  }, "session-1", { reason: "skip-review" }, f.context);
  assert.equal(stopped.ok, true, "Stop reports success");
  assert.deepEqual(interrupts, [], "no turn to interrupt");
  assert.equal(first.request.signal.aborted, true, "the check's runner stopped");
  await checking;
  const record = await readPlanState(f.context);
  assert.deepEqual([record.on, record.waiting?.kind], [true, "check-stopped"]);
});

// Review, 10 Dec 2026: a stopped final check whose runner answered only after the next one began ended the new check
// with the old one's stop, also once a message had replaced the new check's request (E81).
test("a stopped final check that answers after the person's message began the next one and a message came neither stops nor changes it", async (t) => {
  const runner = slowRunner({ stopAnswersLate: true });
  const f = await fixture(t, { mode: "auto" }, { readyPlan: false, checkRunner: runner, serverRun: { ...NO_SERVER_RUN, id: "run-1" } });
  t.after(() => runner.release());
  await implement(f);
  await tickItems(f);
  await completePlan(f);
  const checking = finish(f, "complete");
  const first = await runner.started(0);
  f.context.runtime.store.readConversationTail = ROUTER_TAIL;
  await f.service.stop("session-1", f.context);
  assert.equal(first.request.signal.aborted, true, "Stop stops the running check");
  assert.equal((await readPlanState(f.context)).waiting?.kind, "check-stopped");
  // The person's message while the stopped check is still being torn down: answered first, its end starts the next
  // check, and a message reaches the AI beside it, its request the chat's now.
  await f.service.send("session-1", message("again-1", "Run it again."), f.context);
  const rechecking = f.service.afterTurn("session-1", end(f.state()), f.context);
  const second = await runner.started(1);
  assert.equal((await f.service.send("session-1", message("m-1", "Why is this taking so long?"), f.context)).delivered, true);
  // The message's answer runs, as its engine says.
  f.turnRuns();
  // The stopped check's answer arrives now.
  runner.answer(0, { refusal: { reason: "check c-0 was stopped", runId: "c-0" } });
  await checking;
  assert.equal(second.request.signal.aborted, false, "the new check runs on");
  assert.equal(await runState(f), "checking", "the plan is the new check's");
  // The new check's own end is the plan's.
  runner.answer(1, failAtLint("c-9"));
  await until(async () => await runState(f) !== "checking", "the new check's end");
  await rechecking;
  const ended = await readPlanState(f.context);
  assert.deepEqual([await runState(f), ended.waiting?.kind, ended.waiting?.owed], ["waiting", "check-failed", "fix"]);
});

// Routing's Stop beside a message's answer (E81): it says there is no turn left to interrupt only once the message's
// request has finished, under the lock or without it (while a Save holds it); while its turn runs, the caller
// interrupts that turn.
test("Stop of a final check a message's request sits beside says no turn is left only once that turn has ended", async (t) => {
  async function messageDuringCheck(turnEnded) {
    const runner = slowRunner();
    const f = await fixture(t, { mode: "auto" }, { readyPlan: false, checkRunner: runner, serverRun: { ...NO_SERVER_RUN, id: "run-1" } });
    t.after(() => runner.release());
    await implement(f);
    await tickItems(f);
    await completePlan(f);
    const checking = finish(f, "complete");
    const first = await runner.started(0);
    f.context.runtime.store.readConversationTail = ROUTER_TAIL;
    await f.service.send("session-1", message("m-1", "Why is this taking so long?"), f.context);
    // The message's answer runs, as its engine says, until its turn ends.
    if (!turnEnded) f.turnRuns();
    if (turnEnded) {
      await f.service.afterTurn("session-1", end(f.state()), f.context);
      // The message's answer finished its request (a conversation's, say): nothing of it is left to send or stop.
      f.metadata.assistant_routing_request = JSON.stringify({ ...f.state(), status: "complete", delivery: "accepted", followup: null });
    }
    return { f, checking, first };
  }
  const answering = await messageDuringCheck(false);
  assert.equal(await answering.f.service.stop("session-1", answering.f.context), false, "the message's turn is left to interrupt");
  assert.equal(answering.first.request.signal.aborted, true, "the check stopped");
  await answering.checking;

  const answered = await messageDuringCheck(true);
  assert.equal(await answered.f.service.stop("session-1", answered.f.context), true, "no turn is left");
  assert.equal(answered.first.request.signal.aborted, true);
  await answered.checking;

  const saving = await messageDuringCheck(true);
  const held = saving.f.holdLock({ whileAssistantWorks: true });
  await held.started;
  assert.equal(await saving.f.service.stop("session-1", saving.f.context), true, "no turn is left, without the lock");
  assert.equal(saving.first.request.signal.aborted, true);
  held.release();
  await held.ended;
  await saving.checking;
  assert.equal((await readPlanState(saving.f.context)).waiting.kind, "check-stopped");
});

// Items 16, 19 and 28 (8 Dec 2026): the plan's final check records the full test suite's pass, names each part's check
// as it starts, and says when the host stopped it after 20 failing tests.
/** A host runner whose whole run answers `answer`, announcing `parts` first, each as its check is made. */
const answeringRunner = (answer, parts = []) => ({
  runs: 0,
  async runWhole(request) {
    this.runs += 1;
    for (const part of parts) request.onPart?.(part);
    return typeof answer === "function" ? answer() : answer;
  },
  async runNamedFiles() {
    throw new Error("a plan's final check never reruns an item's tests");
  }
});
async function checkedPlan(t, checkRunner) {
  const f = await fixture(t, { mode: "auto" }, { readyPlan: false, checkRunner });
  await implement(f);
  await tickItems(f);
  await completePlan(f);
  await finish(f, "complete");
  return f;
}
const PASSED_WHOLE = { command: "npm run lint; npm test", counts: { passed: 3, failed: 0 }, exit: 0, runId: "c-1 c-2",
  parts: [{ label: "lint", command: "npm run lint", exit: 0, runId: "c-1", failedFiles: [] },
    { label: "unit tests", command: "npm test", exit: 0, runId: "c-2", failedFiles: [] }] };

test("a plan's final check that passes records the full test suite's pass; one that fails records none", async (t) => {
  const { readFullTestSuitePass } = await import("../../packages/vibe64-terminals/src/server/fullTestSuiteRecord.js");
  const passed = await checkedPlan(t, answeringRunner(PASSED_WHOLE));
  assert.equal(await readWorkPlan(passed.context), null, "Done");
  const recorded = await readFullTestSuitePass(passed.context.runtime.stateRoot);
  assert.ok(recorded && !Number.isNaN(Date.parse(recorded.lastPassedAt)), JSON.stringify(recorded));

  const failed = await checkedPlan(t, answeringRunner({ ...PASSED_WHOLE, exit: 1, parts: [{ ...PASSED_WHOLE.parts[0], exit: 1 }] }));
  await fixedOnce(failed);
  assert.equal((await readPlanState(failed.context)).waiting.kind, "check-failed");
  assert.equal(await readFullTestSuitePass(failed.context.runtime.stateRoot), null);

  // Without a host runner, the AI turn's passing report is the suite's pass too.
  const byTurn = await fixture(t, { mode: "auto" }, { readyPlan: false, checkRunner: null });
  await implement(byTurn);
  await tickItems(byTurn);
  await completePlan(byTurn);
  await finish(byTurn, "complete");
  assert.equal(await readFullTestSuitePass(byTurn.context.runtime.stateRoot), null, "the turn that runs the check hasn't reported yet");
  await finish(byTurn, "complete", { explanation: "lint and unit tests passed." });
  assert.ok(await readFullTestSuitePass(byTurn.context.runtime.stateRoot));
});

test("a full test suite pass that can't be recorded never stops the passing plan", async (t) => {
  const { mkdir } = await import("node:fs/promises");
  const path = await import("node:path");
  const f = await fixture(t, { mode: "auto" }, { readyPlan: false, checkRunner: answeringRunner(PASSED_WHOLE) });
  // A folder where the record's file goes: its write fails.
  await mkdir(path.join(f.context.runtime.stateRoot, "settings", "full-test-suite.json"), { recursive: true });
  await implement(f);
  await tickItems(f);
  await completePlan(f);
  await finish(f, "complete");
  assert.equal(await readWorkPlan(f.context), null, "Done all the same");
  assert.equal(await readPlanState(f.context), null);
  assert.equal(f.state().status, "complete");
});

test("each part of the final check names its check as it starts: the plan's record carries the id and the part's start", async (t) => {
  const answer = Promise.withResolvers();
  const runner = answeringRunner(() => answer.promise, [{ label: "lint", index: 1, count: 3, checkId: "c-41" }]);
  t.after(() => answer.resolve({ refusal: { reason: "the test ended" } }));
  const f = await fixture(t, { mode: "auto" }, { readyPlan: false, checkRunner: runner });
  await implement(f);
  await tickItems(f);
  await completePlan(f);
  const checking = finish(f, "complete");
  await until(async () => (await readPlanState(f.context))?.part, "the part the plan names");
  const { phase, part, at } = await readPlanState(f.context);
  assert.deepEqual({ phase, part }, { phase: "checking", part: { index: 1, count: 3, label: "lint", checkId: "c-41" } });
  assert.ok(!Number.isNaN(Date.parse(at)), "since when the part runs");
  answer.resolve(PASSED_WHOLE);
  await checking;
});

test("a final check the host stopped after 20 failing tests says so first, names the parts not run, and the bar's short line says it", async (t) => {
  const stoppedRun = { command: "npm run lint; npm test", counts: { passed: 4, failed: 20 }, exit: 1, runId: "c-1 c-2",
    parts: [{ label: "lint", command: "npm run lint", exit: 1, runId: "c-1", failedFiles: [], firstLines: LINT_LINES },
      { label: "unit tests", command: "npm test", exit: 1, runId: "c-2", failedFiles: [] }],
    notRun: ["browser tests"], stoppedAfterFailures: 20 };
  const f = await checkedPlan(t, answeringRunner(stoppedRun));
  // Its one automatic fix, then the check again, which the host stops after 20 failures again.
  await fixedOnce(f);
  const { waiting } = await readPlanState(f.context);
  assert.equal(waiting.kind, "check-failed");
  assert.ok(waiting.message.startsWith("Stopped after 20 failing tests: something systemic is likely. "), waiting.message);
  assert.match(waiting.message, /Not run: browser tests\./u);
  // A short plain line, no part's label: which parts failed is the AI's to say, in its reply.
  assert.equal(waiting.why, "the final check stopped after 20 failures");
  assert.equal(planWaitingLine(waiting), "Waiting for you: the final check stopped after 20 failures");
});
