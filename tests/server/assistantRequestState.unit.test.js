import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  REQUEST_ENDED, REQUEST_MOVES, REQUEST_OPEN, REQUEST_STATES, moveRequest, requestView
} from "@local/vibe64-runtime/shared/assistantRequestState";
import { readPlanState, readWorkPlan } from "../../packages/vibe64-terminals/src/server/assistantWorkPlan.js";
import { assistantPlanRole } from "../../packages/vibe64-terminals/src/server/assistantRoutingRequests.js";
import { createServerRun } from "../../packages/vibe64-terminals/src/server/turnInterruptions.js";
import { assistantNextStep } from "../../packages/vibe64-terminals/src/shared/assistantNextStep.js";
import { sessionWaitsForPerson, workPlanStep } from "../../packages/vibe64-terminals/src/shared/assistantWorkPlan.js";
import { end, planWith } from "../fixtures/assistantPlanFlow.js";
import { fixture, publishPlanFixture, reportOutcome } from "../fixtures/assistantRouting.js";

// A chat's request moves only on an explicit act, each a row of one table (assistantRequestState.js REQUEST_MOVES; the
// owner, 22 Dec 2026), and whether the AI is busy is its engine's, read live. Each row is walked here through the real
// routing; a row without its walk, or a state written outside the table, fails.

const PUBLIC = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const QUESTION = "I need one thing from you.\n\n[1] Should the surname be required too?";
// The conversation since the person's latest message, as the store keeps it: their message, then the AI's replies.
const tail = (...texts) => async () => [{ user: { messageId: "request-1", text: "Go." }, assistant: { messageId: "reply", text: texts.at(-1) },
  messages: [{ role: "user", messageId: "request-1", text: "Go." },
    ...texts.map((text, index) => ({ role: "assistant", messageId: `reply-${index}`, text }))] }];
const turnRuns = (turnId) => async () => ({ turn: { active: true, id: turnId } });
const idle = async () => ({ turn: { active: false } });
const session = (f) => ({ status: "active", metadata: f.metadata });

/** Auto's request that works no plan: its first turn runs (turn-1). */
async function autoRequest(t, message = "Add validation to the form.") {
  const f = await fixture(t, { mode: "auto" }, { readyPlan: false });
  await f.service.send("session-1", { messageId: "request-1", message, submissionKind: "send" }, f.context);
  return f;
}
/** A plan Building in Auto: Implement plan sent the implementation of its one open item (turn-1). */
async function building(t, options = {}) {
  const f = await fixture(t, { mode: "auto" }, { readyPlan: false, ...options });
  await publishPlanFixture(f.context, planWith().replace("- [x] Required", "- [ ] Required"));
  const { revision } = await readWorkPlan(f.context);
  await f.service.send("session-1", { messageId: "request-1", message: "Execute the plan", submissionKind: "send", planRevision: revision }, f.context);
  return f;
}

// One walk per row: it drives the act through the real routing and checks where the request is afterwards.
const WALKS = {
  async admit(t) {
    const f = await building(t);
    assert.deepEqual([f.state().status, f.state().messageId, f.sends.length], [REQUEST_OPEN, "request-1", 1]);
  },
  async send(t) {
    const f = await building(t);
    assert.deepEqual([f.state().status, f.state().delivery, f.state().turnId], [REQUEST_OPEN, "accepted", "turn-1"]);
  },
  async nextStep(t) {
    const f = await building(t);
    await reportOutcome(f, "continue", { involved: true });
    await f.service.afterTurn("session-1", end(f.state()), f.context);
    assert.deepEqual([f.state().status, f.sends.length, f.state().turnId], [REQUEST_OPEN, 2, "turn-2"]);
  },
  async continue(t) {
    const f = await building(t);
    await f.service.afterTurn("session-1", end(f.state()), f.context);
    assert.equal(requestView(f.state()), "unreported");
    const { messageId, input } = f.state();
    await f.service.send("session-1", { messageId, message: input.message, reviewAction: "retry" }, f.context);
    assert.deepEqual([f.state().status, f.sends.length], [REQUEST_OPEN, 2], "Continue sends the step again");
  },
  async resume(t) {
    const root = await mkdtemp(path.join(os.tmpdir(), "v64-request-state-"));
    t.after(() => rm(root, { recursive: true, force: true }));
    const first = createServerRun({ systemRoot: root });
    await first.started;
    const f = await building(t, { serverRun: first });
    await first.recordPlannedStop("server-shutdown");
    const next = createServerRun({ systemRoot: root });
    await next.started;
    await f.restart({ serverRun: next }).reconcile("session-1", f.context);
    assert.deepEqual([f.state().status, f.sends.length], [REQUEST_OPEN, 2]);
    assert.match(f.sends.at(-1).input.message, /your previous turn was interrupted/u);
  },
  async steer(t) {
    const f = await building(t);
    f.agent.sessionState = turnRuns("turn-1");
    f.deliverNextAs({ deliveryMode: "new_turn" });
    await f.service.send("session-1", { messageId: "steer-1", message: "Also the surname.", submissionKind: "steer" }, f.context);
    assert.deepEqual([f.state().status, f.state().messageId, f.state().turnId], [REQUEST_OPEN, "request-1", "turn-2"]);
  },
  async reply(t) {
    const f = await fixture(t, { mode: "senior" }, { readyPlan: false });
    await f.service.send("session-1", { messageId: "request-1", message: "What does the form check?", submissionKind: "send" }, f.context);
    await f.service.afterTurn("session-1", end(f.state()), f.context);
    assert.deepEqual([f.state().status, requestView(f.state(), { reports: false })], [REQUEST_ENDED, "ended"]);
  },
  async ask(t) {
    const f = await autoRequest(t);
    f.context.runtime.store.readConversationTail = tail(QUESTION);
    await f.service.afterTurn("session-1", end(f.state()), f.context);
    assert.deepEqual([f.state().status, f.state().awaitingAnswer, requestView(f.state())], [REQUEST_ENDED, true, "asked"]);
    assert.equal(sessionWaitsForPerson(session(f)).needsPerson, true);
  },
  async pastQuestion(t) {
    const f = await autoRequest(t);
    f.context.runtime.store.readConversationTail = tail(QUESTION);
    await f.service.afterTurn("session-1", end(f.state()), f.context);
    // The same end read again (a later recovery, say) finds no new word: still asked.
    await f.service.afterTurn("session-1", end(f.state()), f.context);
    assert.deepEqual([f.state().status, f.state().awaitingAnswer], [REQUEST_ENDED, true]);
    // Its engine starts the same turn again (a background task's notice): working, not the person's, while it runs.
    assert.equal(sessionWaitsForPerson({ ...session(f), agentSession: { turn: { active: true } } }).needsPerson, false);
    // The AI goes past its question: its words after it, and its report that the work goes on. (A request that works no
    // plan reports only by its own word since the owner's 22 Dec 2026 decision: Auto's is its level's own.)
    f.context.runtime.store.readConversationTail = tail(QUESTION, "I found it in the spec: the surname stays optional. Carrying on.");
    await reportOutcome(f, "continue");
    assert.deepEqual([f.state().status, f.state().awaitingAnswer], [REQUEST_OPEN, undefined]);
    assert.equal(sessionWaitsForPerson(session(f)).needsPerson, false, "no one is asked any more");
  },
  async finish(t) {
    const f = await autoRequest(t);
    await reportOutcome(f, "wait", { waitsFor: "the design" });
    await f.service.afterTurn("session-1", end(f.state()), f.context);
    assert.equal(f.state().status, REQUEST_ENDED);
  },
  async planEnd(t) {
    const f = await building(t);
    f.context.runtime.store.readConversationTail = tail(QUESTION);
    await f.service.afterTurn("session-1", end(f.state()), f.context);
    assert.deepEqual([f.state().status, (await readPlanState(f.context)).waiting?.kind], [REQUEST_ENDED, "question"]);
  },
  async refuse(t) {
    const f = await fixture(t, { mode: "auto" }, { readyPlan: false });
    f.rejectAdmission({ ok: false, delivered: false, code: "conversation_invalid_message", error: "Refused." });
    await assert.rejects(f.service.send("session-1", { messageId: "request-1", message: "Go.", submissionKind: "send" }, f.context));
    assert.deepEqual([f.state().status, f.state().delivery], [REQUEST_ENDED, "failed"]);
  },
  async stop(t) {
    const f = await building(t);
    await f.service.stop("session-1", f.context);
    assert.deepEqual([f.state().status, f.state().stopped], [REQUEST_ENDED, true]);
  }
};

test("every move of the table has its walk, and every move leaves one of the table's states", () => {
  assert.deepEqual(Object.keys(WALKS).sort(), Object.keys(REQUEST_MOVES).sort());
  for (const [act, move] of Object.entries(REQUEST_MOVES)) {
    assert.ok(REQUEST_STATES.includes(move.to), act);
    assert.ok(["person", "ai", "vibe64"].includes(move.by), act);
    assert.equal(moveRequest({}, act).status, move.to, act);
  }
  assert.throws(() => moveRequest({}, "turnEnded"), /no move "turnEnded"/u);
});

for (const [act, walk] of Object.entries(WALKS)) test(`the table's "${act}" move: ${REQUEST_MOVES[act].when}`, walk);

// The owner's cases, each a turn's end or the engine's own doing, never an act of the request's.
test("a plan turn that ends without reporting moves nothing: it reads stopped, offers one Continue, and nothing retries it", async (t) => {
  const f = await building(t);
  await f.service.afterTurn("session-1", end(f.state()), f.context);
  const plan = await readPlanState(f.context);
  assert.deepEqual([f.state().status, plan.on, plan.phase, plan.waiting], [REQUEST_OPEN, true, "building", undefined]);
  assert.equal(f.sends.length, 1, "nothing goes on by itself");
  const card = assistantNextStep({ request: f.state(), step: { ...workPlanStep(await readWorkPlan(f.context)), planState: plan } });
  assert.deepEqual([card.headline, card.primary?.kind, card.primary?.label], ["The AI stopped without saying where it got", "continue", "Continue"]);
  assert.equal(sessionWaitsForPerson({ ...session(f), planWaiting: plan.waiting }).needsPerson, false, "not waiting for the person");
  await f.service.reconcile("session-1", f.context);
  assert.equal(f.sends.length, 1, "a later recovery retries nothing either");
});

test("the engine starting the plan's turn again after it ended is working again, and the plan's acts in it still count", async (t) => {
  const f = await building(t);
  await f.service.afterTurn("session-1", end(f.state()), f.context);
  f.agent.sessionState = turnRuns(f.state().turnId);
  // Busy is the engine's: the same stored request reads as working while the turn runs.
  assert.equal(requestView(f.state(), { busy: true }), "working");
  assert.equal(assistantPlanRole(f.state()), "junior", "its plan commands act as the turn's own role");
  await reportOutcome(f, "continue", { involved: true });
  f.agent.sessionState = idle;
  await f.service.afterTurn("session-1", end(f.state()), f.context);
  assert.deepEqual([f.sends.length, f.state().turnId], [2, "turn-2"], "its report, once it ends, starts the next turn");
});

test("a report after the question that ended its request, in that same turn, is the AI's word after it: the plan goes on", async (t) => {
  const f = await building(t);
  f.context.runtime.store.readConversationTail = tail(QUESTION);
  await f.service.afterTurn("session-1", end(f.state()), f.context);
  assert.equal((await readPlanState(f.context)).waiting?.kind, "question");
  await reportOutcome(f, "continue", { involved: true });
  assert.equal((await readPlanState(f.context)).waiting, undefined, "the plan no longer waits for an answer");
  f.context.runtime.store.readConversationTail = tail(QUESTION, "Carrying on with the next item.");
  await f.service.afterTurn("session-1", end(f.state()), f.context);
  assert.deepEqual([f.state().status, f.sends.length], [REQUEST_OPEN, 2]);
});

// The owner, 22 Dec 2026, case 6: "Any later words end it". A question counts only while nothing the AI wrote follows
// it, a short closing line included (superseding 96b12af22, which kept the question open past one).
test("a short closing line after the questions ends them; asked again after the wake they are open, and past them they no longer count", async (t) => {
  const f = await autoRequest(t);
  f.context.runtime.store.readConversationTail = tail(QUESTION, "I'll continue once you've answered.");
  await f.service.afterTurn("session-1", end(f.state()), f.context);
  // The AI said more: no one is asked, and the turn's end, with no report, ends the request as a reply: Auto's request
  // without a plan is its level's own (the owner, 22 Dec 2026).
  assert.deepEqual([f.state().status, f.state().awaitingAnswer, requestView(f.state())], [REQUEST_ENDED, undefined, "ended"],
    "the AI said more: no one is asked");
  const g = await autoRequest(t);
  g.context.runtime.store.readConversationTail = tail(QUESTION);
  await g.service.afterTurn("session-1", end(g.state()), g.context);
  g.context.runtime.store.readConversationTail = tail(QUESTION, "Still waiting:\n\n[1] Should the surname be required too?");
  await g.service.afterTurn("session-1", end(g.state()), g.context);
  assert.deepEqual([g.state().status, g.state().awaitingAnswer], [REQUEST_ENDED, true], "the AI asked again: still the person's");
  g.context.runtime.store.readConversationTail = tail(QUESTION, "Still waiting:\n\n[1] Should the surname be required too?",
    "Never mind: the spec says optional.");
  await g.service.afterTurn("session-1", end(g.state()), g.context);
  assert.deepEqual([g.state().status, g.state().awaitingAnswer], [REQUEST_ENDED, undefined], "past its newest asking, it is no longer the person's");
});

test("a restart after the request's turn ended resumes nothing; only the turn it cut goes on, once", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "v64-request-state-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const first = createServerRun({ systemRoot: root });
  await first.started;
  const f = await building(t, { serverRun: first });
  // The engine's record: the turn completed before the restart.
  f.context.session.agentRuns = [{ providerTurnId: f.state().turnId, state: "completed" }];
  await first.recordPlannedStop("server-shutdown");
  const next = createServerRun({ systemRoot: root });
  await next.started;
  const routing = f.restart({ serverRun: next });
  await routing.reconcile("session-1", f.context);
  await routing.reconcile("session-1", f.context);
  assert.equal(f.sends.length, 1, "nothing is resumed");
});

// 22 Dec 2026, a project's Senior chat: a request Vibe64 had closed kept its engine's turn alive (a background job's
// notice woke it again), and every message the person sent joined that turn as steering of the closed request: the AI's
// plan writes were judged on its Junior role while the chat said Senior, and its replies were refused. A message is an
// act that makes a request of its own, at the chat's mode: an ended request's turn is ended first.
test("a message beside an ended request's turn ends that turn and goes as a new request of its own, at the chat's mode", async (t) => {
  const f = await fixture(t, { mode: "junior" }, { readyPlan: false });
  await f.service.send("session-1", { messageId: "request-1", message: "What does the form check?", submissionKind: "send" }, f.context);
  await f.service.afterTurn("session-1", end(f.state()), f.context);
  assert.equal(f.state().status, REQUEST_ENDED);
  // The person makes the chat Senior; the closed request's turn runs again, until it is interrupted.
  f.metadata.assistant_routing = JSON.stringify({ ...JSON.parse(f.metadata.assistant_routing), mode: "senior" });
  const orphan = f.state().turnId;
  // Its reply written, it waits on a Monitor it armed again (live, 23 Dec 2026), which would hold any turn open.
  const monitor = { id: "monitor-2", label: "Monitor: tail -f /dev/null", status: "running" };
  f.agent.sessionState = async () => (f.interrupts.length ? { turn: { active: false } }
    : { turn: { active: true, id: orphan, phase: "background", backgroundItems: [monitor] } });
  // The composer sends it as a steer, as it does while the AI works.
  await f.service.send("session-1", { messageId: "m-2", message: "Add items 11 to 13 to the plan.", submissionKind: "steer" }, f.context);
  assert.equal(f.interrupts.length, 1, "the ended request's turn is ended");
  assert.deepEqual(f.agent.stoppedBackgroundItems, ["monitor-2"], "with the background task it left, which would hold the new turn open");
  assert.deepEqual([f.state().messageId, f.state().status, f.state().steering?.length || 0], ["m-2", REQUEST_OPEN, 0]);
  assert.deepEqual([f.sends.length, f.sends.at(-1).input.messageId], [2, "m-2"], "a turn of its own");
  assert.equal(f.sends.at(-1).selection.modelId, f.assignments.senior.modelId, "the level shown is the level used");
  assert.equal(assistantPlanRole(f.state()), "senior", "its plan acts are judged as Senior");
  // Its turn's own end: an ordinary reply, nothing left pending.
  f.agent.sessionState = idle;
  await f.service.afterTurn("session-1", end(f.state()), f.context);
  assert.deepEqual([f.state().status, f.state().delivery], [REQUEST_ENDED, "accepted"]);
});

test("a turn its open request owns still takes the person's steer, and Vibe64's own note never ends a turn", async (t) => {
  const f = await building(t);
  f.agent.sessionState = turnRuns("turn-1");
  await f.service.send("session-1", { messageId: "steer-1", message: "Also the surname.", submissionKind: "steer" }, f.context);
  assert.deepEqual([f.interrupts.length, f.state().messageId, f.state().steering.map(({ messageId }) => messageId)], [0, "request-1", ["steer-1"]]);
  // Ended, its turn woken again: a note from Vibe64 (generated work) still steers it, ending nothing.
  const g = await fixture(t, { mode: "senior" }, { readyPlan: false });
  await g.service.send("session-1", { messageId: "request-1", message: "What does the form check?", submissionKind: "send" }, g.context);
  await g.service.afterTurn("session-1", end(g.state()), g.context);
  g.agent.sessionState = turnRuns(g.state().turnId);
  await g.service.send("session-1", { messageId: "note-1", message: "Vibe64 updated the source.", submissionKind: "steer",
    turnMetadata: { vibe64Note: true } }, { ...g.context, purpose: "junior" });
  assert.equal(g.interrupts.length, 0);
});

// The guard: the request's state is written only by moveRequest, by a row of the table.
const GUARDED = [
  "packages/vibe64-runtime/src/shared/assistantRouting.js",
  "packages/vibe64-terminals/src/shared/assistantNextStep.js",
  "packages/vibe64-terminals/src/server/serviceTurnPublication.js"
];
test("no routing code writes a request's state but the table's moves", async () => {
  const server = path.join(PUBLIC, "packages/vibe64-terminals/src/server");
  const files = [...GUARDED, ...(await readdir(server)).filter((name) => /^assistantRouting.*\.js$/u.test(name))
    .map((name) => `packages/vibe64-terminals/src/server/${name}`)];
  const problems = [];
  for (const file of files) {
    const text = await readFile(path.join(PUBLIC, file), "utf8");
    for (const [line, at] of text.split("\n").map((value, index) => [value, index + 1])) {
      if (/\.status\s*=[^=]/u.test(line)) problems.push(`${file}:${at} assigns a status: ${line.trim()}`);
      if (/\bstatus:\s*["'](?:working|complete)["']/u.test(line)) problems.push(`${file}:${at} writes a status word: ${line.trim()}`);
      for (const [, act] of line.matchAll(/moveRequest\([^,]+,\s*["']([^"']+)["']\)/gu)) {
        if (!Object.hasOwn(REQUEST_MOVES, act)) problems.push(`${file}:${at} moves by "${act}", no row of the table`);
      }
    }
  }
  assert.deepEqual(problems, []);
});
