import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createVibe64SessionStore } from "@local/vibe64-runtime/server/sessionStore";
import { sessionClosingMetadata } from "@local/vibe64-runtime/server/sessionLifecycle";
import { registerWorkspaceTeamReader } from "@local/vibe64-core/server/workspaceTeam";
import { fixture, planCommands } from "../fixtures/assistantRouting.js";
import { noticeTexts } from "../fixtures/assistantPlanFlow.js";
import { queueList, readPlanState, readWorkPlan, writePlanState } from "../../packages/vibe64-terminals/src/server/assistantWorkPlan.js";
import { queueProjectPlan } from "../../packages/vibe64-terminals/src/server/projectPlanQueue.js";
import { createProjectServices } from "../../packages/vibe64-terminals/src/server/projectServices.js";

// A plan can be queued in another session of the same project (vibe64-helper plan queue with session). Only the person
// who may start work in that session's main chat can do it, and only from their own request, never from another
// session's message or Colleague. That session's chat gets Vibe64's "Queued Nth, after …" line, the sender's chat the
// same line for that session, and the other session's AI gets no message. Through the real routing of both sessions,
// the session's plan command and the host's plan queue across sessions.

const SENDER = "session-1"; // the session the plan command is bound to (planCommands)
const TARGET = "2026-09-26_13-48-46";
const queuedText = (title) => `# ${title}\n\nWhat it does.\n\n- [ ] 1. First part\n  Depends on: none\n  Tests: \`tests/server/a.test.js\`\n`;
const asked = { messageId: "request-1", message: "Plan the registers, part 2, for Shop.", submissionKind: "send" };
const BUILDING = Object.freeze({ on: true, phase: "building" });
const MEMBER = Object.freeze({ username: "katia", role: "member" });

/**
 * The sender's Senior planning turn running, with the plan command bound to it; the project's other session, Shop,
 * building its plan (`target`: "building") or idle with no plan ("idle"). `actor`: the person the host's project
 * check answers with (the request's own by default); `targetSession`: Shop's listing; `projectOpen`: whether the
 * project's record says it is open; `servicesClosing`: the project's services are closing (its Close has begun), as the
 * host's project services (projectServices.js) tell it.
 */
async function acrossSessions(t, { target: targetPlan = "building", actor, targetSession = {}, projectOpen = true, servicesClosing = false } = {}) {
  const sender = await fixture(t, { mode: "auto" }, { readyPlan: false });
  sender.router.respond = async () => ({ ok: true, text: JSON.stringify({ mode: "senior" }) });
  await sender.service.send(SENDER, asked, sender.context);
  assert.deepEqual([sender.state().status, sender.state().delivery], ["working", "accepted"]);
  const target = await fixture(t, { mode: "auto" }, { readyPlan: targetPlan !== "idle" });
  if (targetPlan === "building") await writePlanState(target.context, BUILDING);
  // The sender's chat, as the project's session store keeps it.
  const root = await mkdtemp(path.join(os.tmpdir(), "plan-queue-across-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const chats = createVibe64SessionStore({ projectContextRoot: root, projectRuntimeRoot: path.join(root, "runtime") });
  await chats.createSession({ runtimeKind: "genesis", sessionId: SENDER });
  const sessions = [
    { sessionId: SENDER, sessionName: "Planning", status: "active", metadata: {} },
    { sessionId: TARGET, sessionName: "Shop", status: "active", metadata: {}, ...targetSession }
  ];
  // Each listing of the project's open sessions: only an address that may be a name needs one.
  const listings = [];
  const runtime = {
    listSessionSummaries: async (options) => { listings.push(options); return sessions; },
    getSessionWithoutSource: async (id) => {
      const session = sessions.find((listed) => listed.sessionId === id);
      if (!session) throw Object.assign(new Error(`Session ${id} was not found.`), { code: "vibe64_session_not_found" });
      return session;
    }
  };
  const project = {
    runInProjectContext: async (slug, operation) => { assert.equal(slug, "fixture", "only the sender's own project"); return operation(); },
    readCurrentProject: async () => ({ slug: "fixture", runtime: { open: projectOpen } }),
    createRuntimeWithoutSource: async () => runtime,
    createSessionStore: async ({ sessionId }) => { assert.equal(sessionId, SENDER); return chats; }
  };
  const authorized = [];
  const published = [];
  const into = [];
  // The host's project services, wired as serviceCommandServices.js wires them.
  const services = createProjectServices();
  const servicesContext = { projectContextRoot: root };
  if (servicesClosing) services.beginClose(servicesContext);
  const queuePlanInSession = (input) => queueProjectPlan(input, {
    project,
    authorize: async (person, slug) => { authorized.push([person.username, slug]); return actor ?? person; },
    assertOpen: (_projectRecord, refusal) => services.assertOpen(servicesContext, refusal),
    publish: async (sessionId, change) => { published.push({ sessionId, ...change }); },
    checkTurn: (_id, turn) => sender.service.queueingTurn(SENDER, turn, sender.context),
    queueInto: (sessionId, entry) => { into.push(sessionId); return target.service.queueFrom(sessionId, entry, target.context); }
  });
  const { plan } = await planCommands(sender, { queuePlanInSession });
  const queue = (title, session = "Shop") => plan({ operation: "queue", text: queuedText(title), session });
  const senderLines = async () => (await chats.readConversationLog(SENDER)).map((turn) => turn.system?.text).filter(Boolean);
  return { sender, target, queue, senderLines, into, authorized, published, listings };
}

/** Nothing was queued anywhere, and neither chat got a line. */
async function assertNothingQueued(s) {
  assert.deepEqual((await queueList(s.target.context)).entries, []);
  assert.deepEqual((await queueList(s.sender.context)).entries, []);
  assert.deepEqual(s.into, []);
  assert.ok(!noticeTexts(s.target).some((text) => text.startsWith("Queued")));
  assert.ok(!noticeTexts(s.sender).some((text) => text.startsWith("Queued")));
  assert.deepEqual(await s.senderLines(), []);
}

test("a plan queued in another session goes in its queue, from this one, with Vibe64's line in both chats", async (t) => {
  const s = await acrossSessions(t);
  const answer = await s.queue("Registers, part 2");
  const { id, ...queued } = answer.queued;
  assert.match(id, /^[0-9a-f-]{36}$/u);
  assert.deepEqual({ ok: answer.ok, queued, line: answer.line }, {
    ok: true,
    queued: { position: 2, ahead: "Required-field validation", startsNow: false, paused: false, reason: "", sessionId: TARGET, sessionName: "Shop" },
    line: "In Shop: Queued 2nd, after Required-field validation."
  });
  assert.deepEqual(s.into, [TARGET], "Shop's own queue");
  assert.deepEqual(s.authorized, [["owner", "fixture"]], "the host's project check, for the request's person");
  const [entry] = (await queueList(s.target.context)).entries;
  assert.equal(entry.id, id);
  assert.equal(entry.title, "Registers, part 2");
  assert.deepEqual([entry.queuedBy.id, entry.queuedBy.name], ["owner", "owner"]);
  assert.deepEqual(entry.from, { projectSlug: "fixture", sessionId: SENDER, sessionName: "Planning" });
  assert.deepEqual((await queueList(s.sender.context)).entries, [], "the sender's own queue is untouched");
  assert.deepEqual(noticeTexts(s.target).filter((text) => text.startsWith("Queued")), ["Queued 2nd, after Required-field validation."]);
  assert.deepEqual(await s.senderLines(), ["In Shop: Queued 2nd, after Required-field validation."]);
  const senderChange = s.published.find((change) => change.sessionId === SENDER);
  assert.equal(senderChange.payload.conversationLogPatch.type, "upsert-turn", "the sender's open chat gets its line");
  assert.ok(s.target.events.some((event) => event.reason === "work-plan-changed"), "Shop's plan view refreshes");
  // Its AI is told nothing: the queue carries the plan. Its building plan stays current.
  assert.equal(s.target.sends.length, 0);
  assert.equal(s.target.receipts.size, 0);
  assert.equal((await readWorkPlan(s.target.context)).title, "Required-field validation");
  assert.equal(s.sender.sends.length, 1, "nothing else started in the sender's chat");
  assert.equal(s.listings.length, 1, "the sessions are listed once, to find the one named; the sender's is read by its ID");

  // Addressed by its exact ID, the next one goes after it, and the line says so in both chats.
  const next = await s.queue("Registers, part 3", TARGET);
  assert.equal(next.line, "In Shop: Queued 3rd, after Registers, part 2.");
  assert.deepEqual(noticeTexts(s.target).filter((text) => text.startsWith("Queued")),
    ["Queued 2nd, after Required-field validation.", "Queued 3rd, after Registers, part 2."]);
  assert.deepEqual(await s.senderLines(),
    ["In Shop: Queued 2nd, after Required-field validation.", "In Shop: Queued 3rd, after Registers, part 2."]);
});

test("an idle session with no current plan starts the plan queued in it at once", async (t) => {
  const s = await acrossSessions(t, { target: "idle" });
  const answer = await s.queue("Registers, part 2");
  assert.equal(answer.line, "In Shop: Queued: Registers, part 2 starts now.");
  assert.equal(answer.queued.startsNow, true);
  const plan = await readWorkPlan(s.target.context);
  assert.deepEqual([plan.title, plan.status], ["Registers, part 2", "active"]);
  assert.match(plan.progressText, /^# Progress\n\nQueued by owner at \d{4}-\d{2}-\d{2} \d{2}:\d{2} UTC \(from Planning\)\.\n/u);
  const { on, phase } = await readPlanState(s.target.context);
  assert.deepEqual({ on, phase }, BUILDING);
  assert.deepEqual((await queueList(s.target.context)).entries, [], "taken off the queue");
  assert.equal(s.target.sends.length, 1, "its first turn, Vibe64's own");
  assert.equal(s.target.sends[0].trigger, "follow-up:queued-start");
  assert.ok(noticeTexts(s.target).includes("Queued: Registers, part 2 starts now."), noticeTexts(s.target).join("\n"));
  assert.deepEqual(await s.senderLines(), ["In Shop: Queued: Registers, part 2 starts now."]);
});

test("a plan is not queued in the sender's own session through session", async (t) => {
  const s = await acrossSessions(t);
  for (const session of [SENDER, "Planning"]) {
    await assert.rejects(s.queue("Registers, part 2", session), {
      code: "vibe64_plan_queue_own_session",
      message: `Not queued: session ${session} names your own session. To queue the plan here, run vibe64-helper plan queue without session.`
    });
  }
  await assertNothingQueued(s);
});

test("a session of another project is not found: plans are queued only in the sender's own project", async (t) => {
  const s = await acrossSessions(t);
  await assert.rejects(s.queue("Registers, part 2", "2026-11-01_09-00-00"), (error) => {
    assert.equal(error.code, "vibe64_project_session_not_found");
    assert.match(error.message, /^fixture has no active session with the ID or name "2026-11-01_09-00-00"\./u);
    return true;
  });
  await assertNothingQueued(s);
});

test("an empty session names no session: nothing is queued anywhere", async (t) => {
  const s = await acrossSessions(t);
  await assert.rejects(s.queue("Registers, part 2", "  "), {
    code: "vibe64_plan_queue_session_required",
    message: "plan queue's session names no session: nothing changed. Pass a session's ID or name, or leave session out " +
      "to queue the plan here."
  });
  assert.deepEqual(s.authorized, [], "refused before the project is read");
  await assertNothingQueued(s);
});

for (const [state, options] of [["closed", { projectOpen: false }], ["closing", { servicesClosing: true }]]) {
  test(`a ${state} project takes no queued plan, refused as the plan queue's own`, async (t) => {
    const s = await acrossSessions(t, options);
    await assert.rejects(s.queue("Registers, part 2"), {
      code: "vibe64_plan_queue_project_closed",
      message: `fixture is ${state}, so none of its sessions takes a queued plan: nothing changed.`
    });
    assert.deepEqual(s.listings, [], "no session of it is read");
    await assertNothingQueued(s);
  });
}

for (const [name, targetSession] of [
  ["closing", { metadata: sessionClosingMetadata("closing") }],
  ["not active", { status: "blocked" }]
]) {
  test(`a session that is ${name} takes no queued plan`, async (t) => {
    const s = await acrossSessions(t, { targetSession });
    await assert.rejects(s.queue("Registers, part 2", TARGET), {
      code: "vibe64_plan_queue_session_unavailable",
      message: "Not queued: Shop is not active, so it takes no queued plan. Choose an active session; no other session will be substituted."
    });
    await assertNothingQueued(s);
  });
}

test("only the person who may start work in that session's main chat queues a plan there", async (t) => {
  t.after(registerWorkspaceTeamReader(async () => ({ available: true, ownerName: "Kim", memberCount: 1 })));
  const s = await acrossSessions(t, { actor: MEMBER });
  await assert.rejects(s.queue("Registers, part 2"), {
    code: "vibe64_plan_queue_owner_only",
    message: "Only Kim can queue plans in Shop: a queued plan starts work there without Kim's approval, so nothing " +
      "changed. Say the plan was not queued."
  });
  await assertNothingQueued(s);
  assert.equal(s.target.sends.length, 0);
});

for (const [name, turnMetadata, code] of [
  ["another session's message", { projectMessage: { sourceProject: "fixture", sourceSession: "2026-12-01_00-23-54" } },
    "vibe64_assistant_plan_queue_project_message"],
  ["Colleague's message", { orchestrator: "colleague" }, "vibe64_assistant_plan_queue_colleague"]
]) {
  test(`a turn that answers ${name} queues no plan in another session`, async (t) => {
    const s = await acrossSessions(t);
    const state = s.sender.state();
    s.sender.metadata.assistant_routing_request = JSON.stringify({ ...state, input: { ...state.input, turnMetadata } });
    await assert.rejects(s.queue("Registers, part 2"), (error) => {
      assert.equal(error.code, code);
      assert.match(error.message, /queues a plan.*nothing changed\. Say the plan was not queued\.$/u);
      return true;
    });
    assert.deepEqual(s.authorized, [], "refused before anything of the other session is read");
    await assertNothingQueued(s);
  });
}

test("a plan queued into a session running its own turn waits: that turn and its plan are untouched, and the queue pauses saying why", async (t) => {
  const s = await acrossSessions(t, { target: "idle" });
  // Shop's person asked something of their own, and its turn is running.
  s.target.router.respond = async () => ({ ok: true, text: JSON.stringify({ mode: "senior" }) });
  await s.target.service.send("session-1", { messageId: "shop-1", message: "What does the form check?", submissionKind: "send" }, s.target.context);
  const running = s.target.state();
  assert.deepEqual([running.status, running.delivery], ["working", "accepted"]);
  s.target.agent.sessionState = async () => ({ turn: { active: true, id: running.turnId } });
  const reason = "A turn was running when Registers, part 2 was queued";
  const answer = await s.queue("Registers, part 2");
  const { id, ...queued } = answer.queued;
  assert.deepEqual({ queued, line: answer.line }, {
    queued: { position: 1, ahead: null, startsNow: false, paused: true, reason, sessionId: TARGET, sessionName: "Shop" },
    line: `In Shop: Queued 1st. The queue is paused: ${reason}. Resume queue starts it.`
  });
  assert.equal(await readWorkPlan(s.target.context), null, "no plan became current beside the running turn");
  assert.equal(await readPlanState(s.target.context), null);
  const after = s.target.state();
  assert.equal(after.queuedStart, undefined, "the running turn's own request carries no queued start");
  assert.deepEqual([after.messageId, after.status, after.turnId], ["shop-1", "working", running.turnId]);
  const queue = await queueList(s.target.context);
  assert.deepEqual([queue.entries.map((entry) => entry.id), queue.paused, queue.reason], [[id], true, reason]);
  assert.equal(s.target.sends.length, 1, "only its own turn");
});
