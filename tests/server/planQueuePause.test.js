import assert from "node:assert/strict";
import { mkdtemp, rm, symlink } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { configureIsolatedStudioProjectContext } from "./isolatedStudioContext.js";
import { silentLogger } from "@jskit-ai/kernel/server/runtime/logger";
import { createVibe64SessionStore } from "@local/vibe64-runtime/server/sessionStore";
import { fixture, publishPlanFixture } from "../fixtures/assistantRouting.js";
import { completePlan, end, finish, noticeTexts, planWith, request } from "../fixtures/assistantPlanFlow.js";
import { terminalsServiceCollaborators } from "../fixtures/terminalsServiceCollaborators.js";
import {
  __testables, manageWorkPlan, queueList, queuePause, readPlanState, readWorkPlan, writePlanState
} from "../../packages/vibe64-terminals/src/server/assistantWorkPlan.js";
import { eventually } from "./eventually.js";
import { createService } from "../../packages/vibe64-terminals/src/server/service.js";
import { createAssistantRoutingPlanQueue } from "../../packages/vibe64-terminals/src/server/assistantRoutingPlanQueue.js";
import { planWaiting } from "../../packages/vibe64-terminals/src/shared/planState.js";
import { queuePlanEntry } from "../../packages/vibe64-terminals/src/server/planQueueQueuers.js";

// The server configures the Studio project context before any feature reads it.
await configureIsolatedStudioProjectContext();

// The queue pauses, with its reason shown, when the person Stops or Pauses a plan, or when the finished plan's automatic
// save waited or a turn was running as it ended; nothing queued starts until the person presses Resume queue, which
// starts the first queued plan if nothing is building, and only unpauses beside a plan that is. Archiving the plan by
// hand neither starts nor pauses the queue. Through the real routing service, whose host check runner passes.

const ANA = Object.freeze({ role: "owner", username: "ana", preferredName: "Ana" });
const KATIA = Object.freeze({ id: "katia", name: "Katia", username: "katia", role: "owner" });
const OWNER = Object.freeze({ id: "owner", name: "Owner", username: "owner", role: "owner" });
const queuedText = (title) => `# ${title}\n\nWhat it does.\n\n- [ ] 1. First part\n  Depends on: none\n  Tests: \`tests/server/a.test.js\`\n`;
// A plan with one item still to build, which Implement plan starts.
const OPEN_PLAN = "Status: active\n# Contact threads\n\nOne thread per contact.\n\n- [ ] Store threads in the database\n\n" +
  "## Technical details\nGroup messages by contact id.\n";

/** Ana, the person, presses Pause or Resume on the chat's plan. */
const control = (f, planAction) => f.service.send("session-1", { messageId: `${planAction}-${f.sends.length}-${Math.random()}`,
  message: planAction === "pause" ? "Pause" : "Resume", planAction, submissionKind: "send" }, { ...f.context, vibe64User: ANA });
/** Ana presses Resume queue. */
const resumeQueue = (f) => f.service.resumeQueue("session-1", { ...f.context, vibe64User: ANA });
const queued = async (f) => {
  const { entries, paused, reason } = await queueList(f.context);
  return { titles: entries.map((entry) => entry.title), paused, reason };
};

/** Katia's plan, then the owner's after it. */
async function queueTwo(context) {
  await queuePlanEntry(context, { text: queuedText("Registers, part 2"), queuedBy: KATIA });
  await queuePlanEntry(context, { text: queuedText("Registers, part 3"), queuedBy: OWNER });
}

/**
 * Auto builds the plan and reports it finished: its Review and Deslop is the next turn. `onSave` answers each save;
 * `options` are the fixture's.
 */
async function toReview(t, { onSave = async () => "Saved automatically.", ...options } = {}) {
  const saves = [];
  const f = await fixture(t, { mode: "auto" }, { readyPlan: false, source: true, ...options, onPlanCompleted: async () => {
    saves.push(f.state().status);
    return onSave(f);
  } });
  await publishPlanFixture(f.context, planWith());
  await f.service.send("session-1", request, f.context);
  await f.source.commit("Required-name validation");
  await finish(f, "handoff");
  assert.equal(f.state().stage, "review");
  await queueTwo(f.context);
  return { f, saves };
}

/** The plan's Review and Deslop completes the plan and reports complete: its final check passes, and it is finished. */
async function completeReview(f) {
  await completePlan(f);
  await finish(f, "complete");
}

test("Stop of the plan's turn pauses the queue naming who stopped which plan, with or without the lock", async (t) => {
  for (const saveHoldsLock of [false, true]) {
    const f = await fixture(t, { mode: "auto" }, { readyPlan: false });
    await publishPlanFixture(f.context, OPEN_PLAN);
    const plan = await readWorkPlan(f.context);
    await f.service.send("session-1", { messageId: "implement-1", message: "Implement the plan.", submissionKind: "send",
      planRevision: plan.revision }, f.context);
    await queueTwo(f.context);
    const running = f.state();
    const save = saveHoldsLock ? f.holdLock({ whileAssistantWorks: true }) : null;
    await save?.started;
    await f.service.stop("session-1", { ...f.context, vibe64User: ANA });
    save?.release();
    await save?.ended;
    await f.service.afterTurn("session-1", end(running, "interrupted"), f.context);
    assert.deepEqual(await queued(f), { titles: ["Registers, part 2", "Registers, part 3"], paused: true,
      reason: "Ana stopped Contact threads" }, `the queue pauses (Save holds the lock: ${saveHoldsLock})`);
    assert.equal((await readPlanState(f.context)).waiting.kind, "ended", "the plan waits for the person, as Stop leaves it");
    assert.equal(f.sends.length, 1);
  }
});

test("a Stop no person made pauses the queue naming what stopped the plan, and a stopper with no name is Someone", async (t) => {
  for (const [stopped, reason] of [
    [{ by: "application" }, "The application stopped Contact threads"],
    [{ by: "shutdown" }, "The application's shutdown stopped Contact threads"],
    [{ by: "timeLimit" }, "The time limit stopped Contact threads"],
    [{ by: "person" }, "Someone stopped Contact threads"]
  ]) {
    const f = await fixture(t, { mode: "auto" }, { readyPlan: false });
    await publishPlanFixture(f.context, OPEN_PLAN);
    const plan = await readWorkPlan(f.context);
    await f.service.send("session-1", { messageId: "implement-1", message: "Implement the plan.", submissionKind: "send",
      planRevision: plan.revision }, f.context);
    await queueTwo(f.context);
    const running = f.state();
    await f.service.stop("session-1", { ...f.context, conversationStop: { stopped: { ...stopped, at: new Date().toISOString() } } });
    await f.service.afterTurn("session-1", end(running, "interrupted"), f.context);
    assert.deepEqual(await queued(f), { titles: ["Registers, part 2", "Registers, part 3"], paused: true, reason },
      `the queue pauses for ${JSON.stringify(stopped)}`);
  }
});

test("a queue folder Vibe64 can't read never fails a Stop: the request is saved, and a read of the plan names the folder", async (t) => {
  const f = await fixture(t, { mode: "auto" }, { readyPlan: false });
  await publishPlanFixture(f.context, OPEN_PLAN);
  const plan = await readWorkPlan(f.context);
  await f.service.send("session-1", { messageId: "implement-1", message: "Implement the plan.", submissionKind: "send",
    planRevision: plan.revision }, f.context);
  const elsewhere = await mkdtemp(path.join(os.tmpdir(), "vibe64-plan-queue-elsewhere-"));
  t.after(() => rm(elsewhere, { recursive: true, force: true }));
  const folder = path.join(path.dirname(__testables.workPlanPath(f.context)), "queue");
  await symlink(elsewhere, folder);
  await f.service.stop("session-1", { ...f.context, vibe64User: ANA });
  assert.deepEqual([f.state().stopped, f.state().status], [true, "complete"], "the Stop is saved");
  const read = await manageWorkPlan(f.context, { operation: "read" }, "junior");
  assert.deepEqual(read.planFileProblems.map((problem) => problem.path), [folder]);
});

test("a Stop with no plan at work leaves the queue as it is", async (t) => {
  const f = await fixture(t, { mode: "senior" }, { readyPlan: false });
  await queueTwo(f.context);
  await f.service.send("session-1", { messageId: "chat-1", message: "What does the form check?", submissionKind: "send" }, f.context);
  await f.service.stop("session-1", { ...f.context, vibe64User: ANA });
  assert.deepEqual(await queued(f), { titles: ["Registers, part 2", "Registers, part 3"], paused: false, reason: "" });
});

test("Pause pauses the queue; the plan's Resume leaves it paused, so nothing starts after the plan completes until Resume queue", async (t) => {
  const { f, saves } = await toReview(t);
  // The plan was started with Implement plan, which records it Building: Pause turns that record off.
  await writePlanState(f.context, { on: true, phase: "building", at: new Date().toISOString() });
  await control(f, "pause");
  const pausedBy = { titles: ["Registers, part 2", "Registers, part 3"], paused: true, reason: "Ana paused Required-field validation" };
  assert.deepEqual(await queued(f), pausedBy);
  // The plan's own Resume, while its review turn runs (as its engine says), only turns the plan on: the queue stays
  // paused.
  f.turnRuns();
  await control(f, "resume");
  assert.deepEqual(await queued(f), pausedBy);
  f.turnIdle();
  await completeReview(f);
  assert.deepEqual(saves, ["complete"], "the finished plan was saved");
  assert.equal(await readWorkPlan(f.context), null, "and archived");
  assert.equal(f.sends.length, 2, "no queued plan started after it");
  assert.deepEqual(await queued(f), pausedBy);
  assert.ok(!noticeTexts(f).some((text) => text.startsWith("Starting the next queued plan")), noticeTexts(f).join("\n"));
  // Resume queue with nothing building starts the first queued plan, as its queuer.
  const resumed = await resumeQueue(f);
  assert.deepEqual([resumed.ok, resumed.started, resumed.entry.title, resumed.paused, resumed.reason], [true, true, "Registers, part 2", false, ""]);
  assert.equal(f.sends.length, 3);
  assert.deepEqual([f.state().stage, f.state().submittedBy.username], ["queued-start", "katia"]);
  assert.equal((await readWorkPlan(f.context)).title, "Registers, part 2");
  assert.deepEqual(await queued(f), { titles: ["Registers, part 3"], paused: false, reason: "" });
});

test("Resume queue beside a building plan only unpauses: it starts nothing and never resumes the paused plan", async (t) => {
  const { f } = await toReview(t);
  await completeReview(f);
  assert.equal((await readWorkPlan(f.context)).title, "Registers, part 2", "the next queued plan started by itself");
  await control(f, "pause");
  assert.deepEqual(await queued(f), { titles: ["Registers, part 3"], paused: true, reason: "Ana paused Registers, part 2" });
  const sent = f.sends.length;
  assert.deepEqual(await queued(f), { titles: ["Registers, part 3"], paused: true, reason: "Ana paused Registers, part 2" });
  const resumed = await resumeQueue(f);
  assert.deepEqual([resumed.started, resumed.entry, resumed.paused], [false, undefined, false]);
  assert.deepEqual(await queued(f), { titles: ["Registers, part 3"], paused: false, reason: "" });
  assert.equal(f.sends.length, sent, "nothing started");
  assert.equal((await readWorkPlan(f.context)).title, "Registers, part 2");
  assert.equal((await readPlanState(f.context)).on, false, "the plan stays paused: only its own Resume turns it on");
});

test("a finished plan whose automatic save waits for another chat's plan pauses the queue, naming that plan", async (t) => {
  const { f, saves } = await toReview(t);
  // A temporary chat's plan waits for the person: automatic save waits for it (automaticSaveWait.js).
  f.conversations.push({ conversationId: "chat-2", number: 2, status: "ready", title: "Try the menu" });
  const chat = { ...f.context, routingConversationId: "chat-2" };
  await publishPlanFixture(chat, planWith());
  await writePlanState(chat, { on: true, phase: "building", at: new Date().toISOString(), waiting: planWaiting({ kind: "ended",
    why: "its Review and Deslop needs your message to start", message: "Every item is proven." }) });
  await completeReview(f);
  assert.deepEqual(saves, [], "nothing was saved");
  assert.equal(await readWorkPlan(f.context), null, "the finished plan is archived");
  assert.equal(f.sends.length, 2, "no queued plan started");
  assert.deepEqual(await queued(f), { titles: ["Registers, part 2", "Registers, part 3"], paused: true,
    reason: "Required-field validation isn't saved: automatic save waits for the plan in the chat \"Try the menu\"" });
});

test("a turn running when the finished plan is saved pauses the queue saying so; Resume queue waits for that turn", async (t) => {
  const idle = async () => ({ turn: { active: false } });
  // The person's next message started a turn while the finished plan was being saved.
  const { f } = await toReview(t, { onSave: async (g) => {
    g.agent.sessionState = async () => ({ turn: { active: true, id: "turn-person" } });
    return "Saved automatically.";
  } });
  await completeReview(f);
  assert.equal(await readWorkPlan(f.context), null);
  assert.equal(f.sends.length, 2, "nothing started beside that turn");
  const busy = { titles: ["Registers, part 2", "Registers, part 3"], paused: true,
    reason: "A turn was running when Required-field validation was saved" };
  assert.deepEqual(await queued(f), busy);
  await assert.rejects(resumeQueue(f), (error) => {
    assert.equal(error.code, "vibe64_assistant_plan_queue_resume_busy");
    assert.equal(error.message, "A request of this chat is under way: choose Resume queue once it ends. Nothing changed.");
    return true;
  });
  assert.deepEqual(await queued(f), busy, "refused, the queue stays paused with its reason");
  f.agent.sessionState = idle;
  const resumed = await resumeQueue(f);
  assert.deepEqual([resumed.started, resumed.entry.title], [true, "Registers, part 2"]);
  assert.equal(f.state().stage, "queued-start");
});

test("archiving the plan by hand neither starts nor pauses the queue, and its notice names the next queued plan", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-plan-queue-pause-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const store = createVibe64SessionStore({ projectContextRoot: root, projectRuntimeRoot: path.join(root, "runtime") });
  const sessionId = "plan-session";
  await store.createSession({ sessionId, runtimeKind: "genesis" });
  const runtime = { stateRoot: root, store, getSession: (id) => store.readSession(id), getSessionWithoutSource(id) { return this.getSession(id); } };
  const unused = () => assert.fail("Archiving a plan must not inspect or change project configuration.");
  const service = createService(terminalsServiceCollaborators({ env: {}, logger: silentLogger, project: { createRuntime: async () => runtime,
    createRuntimeWithoutSource(options) { return this.createRuntime(options); }, createSessionStore: async () => store, readCurrentProject: unused,
    readEnv: unused, runInProjectContext: unused, saveEnvUserValues: unused },
    codexTerminalController: { codexAppServerProviderFactory() { assert.fail("Archiving a plan must not start AI."); } } }));
  const context = { runtime, session: await store.readSession(sessionId) };
  const archive = async () => {
    const plan = await readWorkPlan(context);
    return service.archiveSessionWorkPlan(sessionId, { expectedRevision: plan.revision, expectedProgressRevision: plan.progressRevision || "" });
  };
  // With nothing queued, the notice is as it was.
  await publishPlanFixture(context, OPEN_PLAN);
  const alone = await archive();
  assert.equal(alone.ok, true, alone.error);
  assert.ok(alone.notice.startsWith("Archived “Contact threads”."), alone.notice);
  assert.ok(!alone.notice.includes("Next queued"), alone.notice);
  await publishPlanFixture(context, OPEN_PLAN);
  await queueTwo(context);
  const archived = await archive();
  assert.equal(archived.ok, true, archived.error);
  assert.ok(archived.notice.startsWith("Archived “Contact threads”."), archived.notice);
  assert.ok(archived.notice.endsWith(" Next queued: Registers, part 2. Resume queue starts it."), archived.notice);
  assert.equal(await readWorkPlan(context), null, "no queued plan became current");
  const { entries, paused, reason } = await queueList(context);
  assert.deepEqual([entries.map((entry) => entry.title), paused, reason], [["Registers, part 2", "Registers, part 3"], false, ""]);
});

// A completed plan an earlier archive left current.
const COMPLETED_PLAN = planWith().replace("Status: active", "Status: completed");

for (const [name, record] of [["still Checking", { on: true, phase: "checking" }], ["paused", { on: false, phase: "building" }]]) {
  test(`Resume queue beside a completed plan ${name} only unpauses: it never archives that plan, and starts nothing`, async (t) => {
    const f = await fixture(t, { mode: "auto" }, { readyPlan: false });
    await publishPlanFixture(f.context, COMPLETED_PLAN);
    await writePlanState(f.context, { ...record, at: new Date().toISOString() });
    await queueTwo(f.context);
    await queuePause(f.context, "Ana stopped Required-field validation");
    const resumed = await resumeQueue(f);
    assert.deepEqual([resumed.started, resumed.paused, resumed.reason], [false, false, ""]);
    const plan = await readWorkPlan(f.context);
    assert.deepEqual([plan?.title, plan?.status], ["Required-field validation", "completed"], "the plan stays current, unarchived");
    assert.deepEqual(await queued(f), { titles: ["Registers, part 2", "Registers, part 3"], paused: false, reason: "" });
    assert.equal(f.sends.length, 0);
  });
}

for (const [name, preferences, hold, reason] of [
  ["a goal running", { mode: "auto" }, (f) => { f.agent.readGoal = async () => ({ status: "available", goal: { status: "active" } }); },
    "A goal is running in this chat: queued plans start once it ends and you resume the queue"],
  ["a chat mode that builds no plan", { mode: "custom", override: null }, (f) => {
    f.metadata.assistant_routing = JSON.stringify({ mode: "custom", override: f.assignments.senior });
  },
    "Queued plans build in Auto, Senior or Junior: choose one in Chat mode, then resume the queue"]
]) {
  test(`${name} holds the queue: Resume queue pauses it again saying why, and starts nothing`, async (t) => {
    const f = await fixture(t, preferences, { readyPlan: false });
    await queueTwo(f.context);
    hold(f);
    const resumed = await resumeQueue(f);
    assert.deepEqual([resumed.started, resumed.paused, resumed.reason], [false, true, reason]);
    assert.equal(await readWorkPlan(f.context), null);
    assert.deepEqual(await queued(f), { titles: ["Registers, part 2", "Registers, part 3"], paused: true, reason });
    assert.equal(f.sends.length, 0);
  });
}

test("a queued plan whose first turn is refused stays current, waiting for the person; the queue pauses and its sender is told", async (t) => {
  const notes = [];
  const { f } = await toReview(t, {
    onSave: async (g) => {
      g.rejectAdmission({ ok: false, delivered: false, code: "conversation_invalid_message", error: "Refused." });
      return "Saved automatically.";
    },
    noteQueuedPlanSender: async (_context, entry, event, detail = {}) => { notes.push({ title: entry.title, event, ...detail }); }
  });
  await completeReview(f);
  assert.equal(f.sends.length, 2, "its first turn never left");
  const plan = await readWorkPlan(f.context);
  assert.deepEqual([plan.title, plan.status], ["Registers, part 2", "active"], "it is the current plan");
  assert.equal((await readPlanState(f.context)).waiting?.kind, "ended", "waiting for the person");
  const queue = await queued(f);
  assert.deepEqual([queue.titles, queue.paused], [["Registers, part 3"], true]);
  assert.match(queue.reason, /^Registers, part 2 couldn't start: /u);
  const paused = notes.find((note) => note.event === "paused");
  assert.equal(paused?.title, "Registers, part 2", JSON.stringify(notes));
  assert.match(paused.reason, /^it couldn't start: /u);
});

test("a finished plan whose queue start finds the routing lock held waits for it, then starts the next queued plan", async (t) => {
  let hold;
  const { f } = await toReview(t, { onSave: async (g) => {
    // Another operation takes the lock as the save ends, for longer than a lock's usual wait.
    g.lockWait(20);
    hold = g.holdLock();
    await hold.started;
    return "Saved automatically.";
  } });
  const timers = t.mock.method(globalThis, "setTimeout");
  const lockWaits = () => timers.mock.calls.filter((call) => call.arguments[1] === 20).length;
  const finishing = completeReview(f);
  try {
    // The lock's own wait, the start's first wait, then its wait again once its usual wait ended.
    await eventually(() => lockWaits() >= 3, "the start waits for the lock again", { timeoutMs: 3000 });
  } finally {
    f.lockWait(Infinity);
    hold?.release();
    await finishing;
  }
  assert.equal((await readWorkPlan(f.context)).title, "Registers, part 2");
  assert.equal(f.state().stage, "queued-start");
  assert.deepEqual(await queued(f), { titles: ["Registers, part 3"], paused: false, reason: "" });
});

test("a temporary chat's finished plan leaves its queue as it is, and its chat says queued plans start in the main chat only", async () => {
  // The plan queue as a temporary chat's routing makes it: its lock needs the chat's id, which a finished plan's follow
  // has none of, so taking it fails.
  const notices = [];
  // Its store keeps the session's records as the fixture's does: Vibe64's record of each plan's queueing among them.
  const records = {};
  const context = { runtime: { store: {
    mutateSession: async (_id, operation) => operation(),
    readMetadataValue: async (_id, name) => records[name] ?? null,
    writeMetadataValue: async (_id, name, value) => { records[name] = value; }
  } }, session: { sessionId: "session-1" } };
  const queue = createAssistantRoutingPlanQueue({
    routingState: { allowAuto: false },
    records: { writeNotice: async (_context, _state, notice) => { notices.push(notice); } },
    exclusiveAtTurnEnd: async () => assert.fail("A temporary chat's queue takes no lock to start."),
    exclusiveAfterWrites: async () => assert.fail("A temporary chat's queue takes no lock to start.")
  });
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-plan-queue-temporary-"));
  try {
    const chat = { ...context, runtime: { ...context.runtime, stateRoot: root, store: { ...context.runtime.store,
      paths: () => ({ sessionRoot: path.join(root, "session-1"), conversationsRoot: path.join(root, "session-1", "conversations") }) } },
    routingConversationId: "chat-2" };
    assert.deepEqual(await queue.startAfterFinish("session-1", chat), { started: false, reason: "Queued plans start in the main chat only." });
    assert.deepEqual(notices, [], "an empty queue says nothing");
    await queueTwo(chat);
    assert.deepEqual(await queue.startAfterFinish("session-1", chat), { started: false, reason: "Queued plans start in the main chat only." });
    assert.deepEqual(notices.map((notice) => notice.text), ["Queued plans start in the main chat only."]);
    assert.deepEqual(await queued({ context: chat }), { titles: ["Registers, part 2", "Registers, part 3"], paused: false, reason: "" });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
