import assert from "node:assert/strict";
import test from "node:test";
import { silentLogger } from "@jskit-ai/kernel/server/runtime/logger";
import { requestView } from "@local/vibe64-runtime/shared/assistantRequestState";
import { createAssistantRoutingInterruptions } from "../../packages/vibe64-terminals/src/server/assistantRoutingInterruptions.js";
import { ASSISTANT_ROUTING_REQUEST_SCHEMA } from "../../packages/vibe64-terminals/src/server/assistantRoutingRequests.js";
import { readPlanState, writePlanState } from "../../packages/vibe64-terminals/src/server/assistantWorkPlan.js";
import { planRunState } from "../../packages/vibe64-terminals/src/shared/planState.js";
import { fixture, planDocument, publishPlanFixture } from "../fixtures/assistantRouting.js";

// F54 (27 Dec 2026): when a workspace's AI account reached its usage limit, every turn the limit cut waited for a
// person's message, through two account switches and the limit's reset. A chat turn the usage limit cut is resumed by
// itself, once, when its AI account changes (a new key, a new sign-in, another account) or the limit's reset (its engine
// named) has come, through the resume an orderly restart's turn takes: a plain request as its own request, a plan's
// turn as its plan's step, a pass request as its run's step. Never while another turn runs (that turn's end resumes it),
// never once the person's message carried the work on, once across servers sharing the session store, and a turn cut
// again waits for the next change or reset.

const HOUR_MS = 3_600_000;
const request = { messageId: "request-1", message: "Yes, implement it.", submissionKind: "send" };
const NOTE = /\[Vibe64 note: your previous turn was interrupted\. The AI account reached its usage limit at [^\]]*Vibe64 resumed this conversation\./u;

/** Claude Code's usage-limit words, its reset two hours after the real clock, rounded up to its minute. */
function limitWords() {
  const reset = new Date(Math.ceil((Date.now() + 2 * HOUR_MS) / 60_000) * 60_000);
  const hours = reset.getUTCHours();
  return `You've hit your session limit · resets ${hours % 12 || 12}:${String(reset.getUTCMinutes()).padStart(2, "0")}${hours < 12 ? "am" : "pm"} (UTC)`;
}

/**
 * A Main chat whose request runs, on an injected clock and a timer that only records what it is asked to schedule.
 * @param {import("node:test").TestContext} t
 * @param {object} [preferences]
 * @param {object} [options] the routing fixture's options
 */
async function limitedChat(t, preferences = { mode: "senior" }, options = {}) {
  const clock = { now: Date.now() };
  const scheduled = [];
  const limitResume = { schedule: (sessionId, conversationId, at) => scheduled.push([sessionId, conversationId, at]) };
  const f = await fixture(t, preferences, { now: () => clock.now, limitResume, ...options });
  const account = `${f.assignments.senior.engineId}:${f.assignments.senior.modelProviderId}`;
  return {
    f,
    clock,
    scheduled,
    /** The usage limit cuts the request's running turn. */
    cut: () => f.service.afterTurn("session-1", { payload: { agentRun: { active: false, state: "failed",
      providerTurnId: f.state().turnId, error: limitWords() } } }, f.context),
    /** The workspace's AI account for the request's AI changes (another account signed in, another key). */
    changeAccount: (n) => f.connections.set(account, { connectionIdentity: `${account}:${n}` }),
    entries: () => [...f.notices.values()].map(turn => turn.system.data?.vibe64TurnInterruption).filter(Boolean),
    lines: () => [...f.notices.values()].map(turn => turn.system.text)
  };
}

test("a turn the usage limit cut records the account it was cut on and the reset, then resumes once when the AI account changes", async t => {
  const h = await limitedChat(t);
  await h.f.service.send("session-1", request, h.f.context);
  await h.cut();
  const stopped = h.f.state();
  assert.deepEqual([stopped.status, h.f.sends.length], ["complete", 1], "the cut ends the request; nothing is sent");
  const { limitWait, resetAt } = stopped.interruptions.at(-1);
  assert.deepEqual([limitWait.engineId, limitWait.connectionIdentity, limitWait.resetAt], ["codex", "codex:openai:1", resetAt]);
  assert.ok(Date.parse(resetAt) > h.clock.now, "the reset still to come");
  assert.deepEqual(h.scheduled, [["session-1", "", Date.parse(resetAt)]], "the host's timer waits for the reset");
  assert.match(stopped.error, /Vibe64 resumes it once the limit resets or the AI account changes, or send a message to go on now\.$/u);
  assert.match(h.lines()[0], /\nNot resumed yet: Vibe64 resumes it when the limit resets at \d\d:\d\d UTC, or once the AI account changes\.$/u);

  // The same account, its limit holding: nothing goes.
  assert.deepEqual(await h.f.service.resumeAfterLimit("session-1", {}), { sessionId: "session-1", skipped: true, reason: "limit-holds" });
  assert.equal(h.f.sends.length, 1);

  h.changeAccount(2);
  assert.deepEqual(await h.f.service.resumeAfterLimit("session-1", {}),
    { sessionId: "session-1", resumed: true, reason: "account-changed" });
  assert.equal(h.f.sends.length, 2, "resumed once");
  assert.match(h.f.sends[1].input.message, NOTE, "its own request, led by Vibe64's note");
  assert.match(h.f.sends[1].input.message, /Original request: Yes, implement it\./u);
  assert.deepEqual([h.f.state().messageId, h.f.state().status, h.f.state().error], ["request-1", "working", undefined]);
  assert.equal(h.f.state().interruptions.at(-1).limitWait, undefined, "the wait is claimed");
  assert.deepEqual(h.entries().map(entry => entry.outcome), ["usage-limit", "resumed"]);
  assert.equal(h.lines()[1].split("\n")[1], "Resumed with the AI account connected now.");

  // A second change, or another try, never resumes it twice.
  h.changeAccount(3);
  assert.equal((await h.f.service.resumeAfterLimit("session-1", {})).reason, "not-waiting");
  assert.equal(h.f.sends.length, 2);
});

test("a turn the usage limit cut resumes once its reset has passed, and one cut again waits for the next change or reset", async t => {
  const h = await limitedChat(t);
  await h.f.service.send("session-1", request, h.f.context);
  await h.cut();
  h.clock.now += 3 * HOUR_MS;
  assert.deepEqual(await h.f.service.resumeAfterLimit("session-1", {}), { sessionId: "session-1", resumed: true, reason: "limit-reset" });
  assert.equal(h.f.sends.length, 2);
  assert.match(h.f.sends[1].input.message, NOTE);
  assert.equal(h.lines()[1].split("\n")[1], "Resumed after the usage limit reset.");
  assert.equal((await h.f.service.resumeAfterLimit("session-1", {})).reason, "not-waiting", "once");

  // Cut again by the limit: the engine names a reset already past, so only the next account change resumes it.
  await h.cut();
  assert.equal(h.f.state().status, "complete");
  assert.equal(h.f.state().interruptions.at(-1).limitWait.resetAt, undefined);
  assert.equal((await h.f.service.resumeAfterLimit("session-1", {})).reason, "limit-holds");
  assert.equal(h.f.sends.length, 2, "no loop");
  h.changeAccount(2);
  assert.equal((await h.f.service.resumeAfterLimit("session-1", {})).reason, "account-changed");
  assert.equal(h.f.sends.length, 3);
});

test("the person's message first carries the work on: the cut turn is never resumed after it", async t => {
  const h = await limitedChat(t);
  await h.f.service.send("session-1", request, h.f.context);
  await h.cut();
  await h.f.service.send("session-1", { ...request, messageId: "request-2", message: "Go on." }, h.f.context);
  assert.equal(h.f.sends.length, 2);
  h.changeAccount(2);
  h.clock.now += 3 * HOUR_MS;
  assert.equal((await h.f.service.resumeAfterLimit("session-1", {})).reason, "not-waiting");
  assert.equal(h.f.sends.length, 2);
  assert.equal(h.f.state().messageId, "request-2");
});

test("while another turn runs nothing is resumed; that turn's end resumes it once", async t => {
  const h = await limitedChat(t);
  await h.f.service.send("session-1", request, h.f.context);
  await h.cut();
  h.changeAccount(2);
  h.f.turnRuns("engine-woke");
  assert.equal((await h.f.service.resumeAfterLimit("session-1", {})).reason, "turn-at-work");
  assert.equal(h.f.sends.length, 1);
  h.f.turnIdle();
  await h.f.service.afterTurn("session-1", { payload: { agentRun: { active: false, state: "completed", providerTurnId: "engine-woke" } } }, h.f.context);
  assert.equal(h.f.sends.length, 2, "the other turn's end resumed it");
  assert.equal((await h.f.service.resumeAfterLimit("session-1", {})).reason, "not-waiting");
});

test("two editors over one session store resume the cut turn once, and a restarted editor resumes it from the store", async t => {
  const h = await limitedChat(t);
  await h.f.service.send("session-1", request, h.f.context);
  await h.cut();
  // The session store's own lock is all the two editors share (each holds its own agent-write lock).
  const store = h.f.context.runtime.store;
  let held = Promise.resolve();
  store.mutateSession = (_id, operation) => {
    const run = held.then(() => operation());
    held = run.catch(() => {});
    return run;
  };
  const other = h.f.restart({ exclusive: (_id, options, operation) => operation({ ...h.f.context, ...options }) });
  h.changeAccount(2);
  const results = await Promise.all([h.f.service.resumeAfterLimit("session-1", {}), other.resumeAfterLimit("session-1", {})]);
  assert.equal(results.filter(result => result.resumed).length, 1, JSON.stringify(results));
  assert.equal(h.f.sends.length, 2, "resumed once");

  // Cut again on the new account; a new editor (a restart: nothing of the old one's memory) resumes it after the reset.
  await h.cut();
  const restarted = h.f.restart();
  h.clock.now += 3 * HOUR_MS;
  h.changeAccount(3);
  assert.equal((await restarted.resumeAfterLimit("session-1", {})).resumed, true);
  assert.equal(h.f.sends.length, 3);
});

test("a plan's turn the usage limit cut resumes as its plan's step: the plan that waited with it goes on", async t => {
  const h = await limitedChat(t, { mode: "auto" }, { readyPlan: false });
  await publishPlanFixture(h.f.context, planDocument());
  await writePlanState(h.f.context, { on: false, phase: "building" });
  await h.f.service.send("session-1", { messageId: "plan-1", message: "Implement the plan.", submissionKind: "send", planAction: "resume" }, h.f.context);
  assert.equal(planRunState(await readPlanState(h.f.context)), "working");
  const sent = h.f.sends.length;
  await h.cut();
  const waiting = await readPlanState(h.f.context);
  assert.deepEqual([waiting.waiting?.kind, waiting.waiting?.why], ["interrupted", "the AI account reached its usage limit"]);
  assert.equal(requestView(h.f.state()), "ended");
  h.changeAccount(2);
  assert.equal((await h.f.service.resumeAfterLimit("session-1", {})).resumed, true);
  assert.equal(h.f.sends.length, sent + 1);
  assert.equal(planRunState(await readPlanState(h.f.context)), "working", "the plan goes on");
  assert.deepEqual([h.f.state().messageId, h.f.state().status, h.f.state().stage], ["plan-1", "working", "review"]);
  assert.match(h.f.sends.at(-1).input.message, /Continue the plan's Review and Deslop from where it stopped\./u);
});

test("a plan the person paused after the cut is not resumed", async t => {
  const h = await limitedChat(t, { mode: "auto" }, { readyPlan: false });
  await publishPlanFixture(h.f.context, planDocument());
  await writePlanState(h.f.context, { on: false, phase: "building" });
  await h.f.service.send("session-1", { messageId: "plan-1", message: "Implement the plan.", submissionKind: "send", planAction: "resume" }, h.f.context);
  const sent = h.f.sends.length;
  await h.cut();
  await h.f.service.send("session-1", { messageId: "pause-1", message: "", submissionKind: "send", planAction: "pause" }, h.f.context);
  h.changeAccount(2);
  assert.equal((await h.f.service.resumeAfterLimit("session-1", {})).reason, "plan-not-waiting");
  assert.equal(h.f.sends.length, sent);
});

test("a pass request's turn the usage limit cut resumes as its pass run's step", async () => {
  const metadata = {};
  const store = {
    readMetadataValue: async (_id, key) => metadata[key],
    writeMetadataValue: async (_id, key, value) => { metadata[key] = value; },
    mutateSession: async (_id, operation) => operation()
  };
  const context = { routingConversationId: "", runtime: { store }, session: { sessionId: "s1", metadata } };
  const notices = [];
  const resumeNotes = [];
  const delivered = [];
  const connection = { identity: "claude:anthropic:1" };
  const decisionNow = () => ({ role: "senior", connectionIdentity: connection.identity, effectiveSelection: { engineId: "claude" } });
  const records = {
    async prepareFollowup(_context, state, _stage, { resumeNote }) {
      resumeNotes.push(resumeNote);
      state.followup = { message: resumeNote };
    },
    save: async (_context, state) => { metadata.assistant_routing_request = JSON.stringify(state); },
    writeNotice: async (_context, _state, notice) => { notices.push(notice); },
    currentGoal: async () => ({ goal: null }),
    waitForPerson: async () => false
  };
  const routing = createAssistantRoutingInterruptions({
    records,
    decisions: { destinations: decision => ({ [decision.role]: decision }), resolve: async () => decisionNow() },
    delivery: { deliver: async (sessionId) => { delivered.push(sessionId); return { delivered: true }; } },
    agent: { sessionState: async () => ({ turn: { active: false } }) },
    exclusiveAfterWrites: async (_id, _options, operation) => operation(context),
    serverRun: { endOf: async () => null, countCrashTurn: async () => {} },
    logger: silentLogger,
    passRun: { status: async () => ({ run: { runId: "run-7", pass: "security", title: "Security pass" }, step: { n: 3 } }) }
  });
  const state = { schemaVersion: ASSISTANT_ROUTING_REQUEST_SCHEMA, status: "working", delivery: "accepted", workflow: true, stage: "implementation", resolvedMode: "senior", messageId: "message-1",
    input: { messageId: "message-1", message: "Run the Security pass" }, turnId: "turn-1", serverRunId: "this-run", interruptions: [],
    assignments: { senior: { engineId: "claude" } }, decision: decisionNow(),
    passRun: { pass: "security", title: "Security pass", runId: "run-7", startCommit: "abc", queueId: null, master: false } };
  const run = { state: "failed", error: "You've hit your session limit" };
  assert.equal(await routing.afterInterruption("s1", context, state, await routing.interruptionOf(state, run)), true);
  await records.save(context, state);
  assert.deepEqual(delivered, [], "the cut stops it");
  assert.equal((await routing.resumeAfterLimit("s1", {})).reason, "limit-holds", "no reset named, the same account");
  connection.identity = "claude:anthropic:2";
  assert.equal((await routing.resumeAfterLimit("s1", {})).resumed, true);
  assert.deepEqual(delivered, ["s1"]);
  assert.match(resumeNotes[0], /\[Vibe64: Continue Security pass: step 3 of 4 \(vibe64-helper pass status\)\.\]$/u, "as its pass run's step");
  assert.equal((await routing.resumeAfterLimit("s1", {})).reason, "not-waiting");
  assert.deepEqual(delivered, ["s1"]);
});
