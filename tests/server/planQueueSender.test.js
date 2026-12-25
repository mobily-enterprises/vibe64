import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { silentLogger } from "@jskit-ai/kernel/server/runtime/logger";
import { createVibe64SessionStore } from "@local/vibe64-runtime/server/sessionStore";
import { sessionClosingMetadata } from "@local/vibe64-runtime/server/sessionLifecycle";
import { fixture, planCommands, publishPlanFixture } from "../fixtures/assistantRouting.js";
import { completePlan, end, finish, planWith, request } from "../fixtures/assistantPlanFlow.js";
import {
  manageWorkPlan, queueList, readPlanState, readQueuedOrigin, readWorkPlan
} from "../../packages/vibe64-terminals/src/server/assistantWorkPlan.js";
import { createService } from "../../packages/vibe64-terminals/src/server/service.js";
import { terminalsServiceCollaborators } from "../fixtures/terminalsServiceCollaborators.js";
import { sessionAgentManagerDefaults } from "../fixtures/sessionAgentManagerDefaults.js";
import { noteQueuedPlanToSender } from "../../packages/vibe64-terminals/src/server/projectPlanQueue.js";
import { queuePlanEntry } from "../../packages/vibe64-terminals/src/server/planQueueQueuers.js";

// The session a plan was queued from gets a line of Vibe64's in its chat each time that plan starts, finishes
// (completed and saved), pauses or is removed, naming the session it is in. A plan queued in its own session tells no
// other chat, and a sender that is no longer active is skipped without failing the plan's own step. Through the real
// routing service of the session the plan is in (Shop, the fixture's session-1), whose note writes into the
// sender's chat as the project's session store keeps it.

const SENDER = "2026-12-20_10-00-00";
const HERE = "session-1"; // the fixture's session, where the plans are queued
const FROM = Object.freeze({ projectSlug: "fixture", sessionId: SENDER, sessionName: "Planning" });
const ANA = Object.freeze({ role: "owner", username: "ana", preferredName: "Ana" });
const KATIA = Object.freeze({ id: "katia", name: "Katia", username: "katia", role: "owner" });
const OWNER = Object.freeze({ id: "owner", name: "Owner", username: "owner", role: "owner" });
// A plan whose one item is already built and proven, so its queued start goes on to its Review and Deslop.
const queuedText = (title) => `# ${title}\n\nWhat it does.\n\n- [x] Required-name validation\n\n## Technical details\nAdd the check to src/form.js.\n`;

/**
 * The sender's chat, Planning, as the project's session store keeps it, and the note the host gives routing
 * (noteQueuedPlanToSender). `sender`: Planning's session record; null: it is archived, so it is no longer found.
 */
async function senderChat(t, { sender = {} } = {}) {
  const root = await mkdtemp(path.join(os.tmpdir(), "plan-queue-sender-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const chats = createVibe64SessionStore({ projectContextRoot: root, projectRuntimeRoot: path.join(root, "runtime") });
  await chats.createSession({ runtimeKind: "genesis", sessionId: SENDER });
  const sessions = [
    ...(sender ? [{ sessionId: SENDER, sessionName: "Planning", status: "active", metadata: {}, ...sender }] : []),
    { sessionId: HERE, sessionName: "Shop", status: "active", metadata: {} }
  ];
  const asked = { projects: 0, stores: 0 };
  const project = {
    runInProjectContext: async (slug, operation) => {
      asked.projects += 1;
      assert.equal(slug, "fixture", "only the plan's own project");
      return operation();
    },
    // The note reads the two sessions it names by their IDs, never a listing of every session.
    createRuntimeWithoutSource: async () => ({
      listSessionSummaries: async () => assert.fail("A sender note lists no sessions: it reads the two it names by ID."),
      getSessionWithoutSource: async (id) => sessions.find((session) => session.sessionId === id) ??
        Promise.reject(Object.assign(new Error(`Session ${id} was not found.`), { code: "vibe64_session_not_found" }))
    }),
    createSessionStore: async ({ sessionId }) => {
      asked.stores += 1;
      assert.equal(sessionId, SENDER, "only the sender's chat is written");
      return chats;
    }
  };
  const published = [];
  const skipped = [];
  const note = noteQueuedPlanToSender({
    project,
    publish: async (sessionId, change) => { published.push({ sessionId, ...change }); },
    logger: { debug: (fields) => skipped.push(fields) }
  });
  const lines = async () => (await chats.readConversationLog(SENDER)).map((turn) => turn.system?.text).filter(Boolean);
  return { note, lines, published, skipped, asked };
}

/**
 * Shop's own plan, built and reported finished: its Review and Deslop is the next turn. Katia's plan from
 * Planning waits in its queue, then the owner's, queued here. Each save answers what `saved(f)` answers; `options` are
 * the fixture's.
 */
async function toReview(t, chat, { saved = () => "Saved automatically.", ...options } = {}) {
  const f = await fixture(t, { mode: "auto" }, { readyPlan: false, source: true, noteQueuedPlanSender: chat.note,
    ...options, onPlanCompleted: async () => saved(f) });
  await publishPlanFixture(f.context, planWith());
  await f.service.send(HERE, request, f.context);
  await f.source.commit("Required-name validation");
  await finish(f, "handoff");
  assert.equal(f.state().stage, "review");
  const katias = (await queuePlanEntry(f.context, { text: queuedText("Registers, part 2"), queuedBy: KATIA, from: FROM })).entry;
  const owners = (await queuePlanEntry(f.context, { text: queuedText("Registers, part 3"), queuedBy: OWNER })).entry;
  return { f, katias, owners };
}

/** The current plan's Review and Deslop completes it and reports complete: its final check passes, and it is saved. */
async function completeReview(f) {
  await completePlan(f);
  await finish(f, "complete");
}

/** Shop's plan completes and is saved: Katia's plan from Planning starts by itself. */
async function katiasStarted(t, options, review) {
  const chat = await senderChat(t, options);
  const s = await toReview(t, chat, review);
  await completeReview(s.f);
  const plan = await readWorkPlan(s.f.context);
  assert.deepEqual([plan.title, plan.status], ["Registers, part 2", "active"], "Katia's plan is current");
  assert.equal(s.f.state().stage, "queued-start");
  return { ...s, chat };
}

const STARTED = "Registers, part 2 started building in Shop.";

test("a plan from another session that starts here writes that it started building here, in the sender's chat", async (t) => {
  const { f, chat, katias } = await katiasStarted(t);
  assert.deepEqual(await chat.lines(), [STARTED], "Shop's own plan, which was no queued plan, told nobody");
  const change = chat.published.find((published) => published.sessionId === SENDER);
  assert.equal(change.payload.conversationLogPatch.type, "upsert-turn", "the sender's open chat gets its line");
  assert.deepEqual(await readQueuedOrigin(f.context), { id: katias.id, title: "Registers, part 2", from: FROM },
    "the current plan keeps where it came from, for its pause and completion");
});

test("a plan from another session completed and saved here writes so in the sender's chat; one queued here tells nobody", async (t) => {
  const { f, chat, owners } = await katiasStarted(t);
  // Its first turn compares it with the code and hands on; Junior builds it and reports it finished; its Review and
  // Deslop completes it, and the final check passes.
  await finish(f, "handoff", { explanation: "Item 1 is built already; Progress says so." });
  assert.equal(f.state().stage, "implementation");
  await f.source.commit("Registers, part 2");
  await finish(f, "handoff");
  assert.equal(f.state().stage, "review");
  await completeReview(f);
  assert.deepEqual(await chat.lines(), [STARTED, "Registers, part 2 was completed and saved in Shop."]);
  // The owner's plan, queued here, started after it and writes nothing to Planning.
  const plan = await readWorkPlan(f.context);
  assert.equal(plan.title, "Registers, part 3");
  assert.equal(await readQueuedOrigin(f.context), null, "a plan queued here keeps no origin");
  assert.equal((await queueList(f.context)).entries.some((entry) => entry.id === owners.id), false, "taken off the queue");
  assert.deepEqual(await chat.lines(), [STARTED, "Registers, part 2 was completed and saved in Shop."]);
});

test("a plan from another session paused or stopped here writes why, in the sender's chat", async (t) => {
  const paused = await katiasStarted(t);
  await paused.f.service.send(HERE, { messageId: "pause-1", message: "Pause", planAction: "pause", submissionKind: "send" },
    { ...paused.f.context, vibe64User: ANA });
  assert.deepEqual(await paused.chat.lines(), [STARTED, "Registers, part 2 is paused in Shop: Ana paused it."]);

  const stopped = await katiasStarted(t);
  await stopped.f.service.stop(HERE, { ...stopped.f.context, vibe64User: ANA });
  assert.deepEqual(await stopped.chat.lines(), [STARTED, "Registers, part 2 is paused in Shop: Ana stopped it."]);
});

test("a plan from another session removed from the queue here writes who removed it, in the sender's chat", async (t) => {
  const chat = await senderChat(t);
  const f = await fixture(t, { mode: "auto" }, { readyPlan: false, noteQueuedPlanSender: chat.note });
  const katias = (await queuePlanEntry(f.context, { text: queuedText("Registers, part 2"), queuedBy: KATIA, from: FROM })).entry;
  const owners = (await queuePlanEntry(f.context, { text: queuedText("Registers, part 3"), queuedBy: OWNER })).entry;
  assert.equal((await queueList(f.context)).entries.length, 2);
  const removed = await f.service.removeQueued(HERE, katias.id, { ...f.context, vibe64User: ANA });
  assert.deepEqual(removed, { ok: true, removed: { id: katias.id, title: "Registers, part 2" } });
  assert.deepEqual((await queueList(f.context)).entries.map((entry) => entry.id), [owners.id]);
  assert.ok(f.events.some((event) => event.reason === "work-plan-changed"), "the plan view reads the queue again");
  assert.deepEqual(await chat.lines(), ["Registers, part 2 was removed from Shop's queue by Ana."]);
  // The owner's plan, queued here, has no other session to tell: the project is not even asked.
  const asked = { ...chat.asked };
  await f.service.removeQueued(HERE, owners.id, { ...f.context, vibe64User: ANA });
  assert.deepEqual(chat.asked, asked);
  assert.deepEqual(await chat.lines(), ["Registers, part 2 was removed from Shop's queue by Ana."]);
});

test("a plan from another session archived here by hand writes who archived it, in the sender's chat", async (t) => {
  // The whole editor service, whose hand archive is the plan view's, over a project store holding both sessions.
  const root = await mkdtemp(path.join(os.tmpdir(), "plan-queue-sender-archive-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const store = createVibe64SessionStore({ projectContextRoot: root, projectRuntimeRoot: path.join(root, "runtime") });
  for (const sessionId of [SENDER, HERE]) await store.createSession({ sessionId, runtimeKind: "genesis" });
  const runtime = { stateRoot: root, store, getSession: (id) => store.readSession(id), getSessionWithoutSource(id) { return this.getSession(id); } };
  const unused = () => assert.fail("Archiving a plan must not inspect or change project configuration.");
  const service = createService(terminalsServiceCollaborators({ env: {}, logger: silentLogger, project: {
    createRuntime: async () => runtime, createRuntimeWithoutSource(options) { return this.createRuntime(options); },
    createSessionStore: async () => store, runInProjectContext: async (_slug, operation) => operation(),
    readCurrentProject: unused, readEnv: unused, saveEnvUserValues: unused },
  codexTerminalController: { codexAppServerProviderFactory() { assert.fail("Archiving a plan must not start AI."); } } }));
  const context = { runtime, session: await store.readSession(HERE) };
  // Katia's plan from Planning, queued here through Vibe64 and current as its queued start makes it.
  const text = queuedText("Registers, part 2").replace("- [x] Required-name", "- [ ] Required-name");
  const { entry } = await queuePlanEntry(context, { text, queuedBy: KATIA, from: FROM });
  const plan = await manageWorkPlan(context, { operation: "new", text }, "queue",
    { queuedOrigin: { id: entry.id, title: "Registers, part 2", from: FROM } });
  const archived = await service.archiveSessionWorkPlan(HERE, { expectedRevision: plan.revision,
    expectedProgressRevision: plan.progressRevision || "", vibe64User: ANA });
  assert.equal(archived.ok, true, archived.error);
  const here = (await store.readSession(HERE)).sessionName || HERE;
  const lines = (await store.readConversationLog(SENDER)).map((turn) => turn.system?.text).filter(Boolean);
  assert.deepEqual(lines, [`Registers, part 2 was archived in ${here} by Ana.`]);
});

for (const [name, sender] of [["archived", null], ["closing", { metadata: sessionClosingMetadata("closing") }]]) {
  test(`a sender session that is ${name} is skipped: the plan starts and pauses here all the same`, async (t) => {
    const { f, chat } = await katiasStarted(t, { sender });
    await f.service.send(HERE, { messageId: "pause-1", message: "Pause", planAction: "pause", submissionKind: "send" },
      { ...f.context, vibe64User: ANA });
    assert.equal(f.state().stage, "queued-start", "its first turn started as it would have");
    assert.equal(chat.asked.stores, 0, "the sender's chat is never written");
    assert.deepEqual(await chat.lines(), []);
    assert.deepEqual(chat.skipped.map(({ sessionId, senderSessionId, event, why }) => ({ sessionId, senderSessionId, event, why })), [
      { sessionId: HERE, senderSessionId: SENDER, event: "started", why: "it is no longer active" },
      { sessionId: HERE, senderSessionId: SENDER, event: "paused", why: "it is no longer active" }
    ]);
  });
}

test("a plan from another session completed here but not saved writes why, in the sender's chat", async (t) => {
  const answers = ["Saved automatically.", "Automatic save didn't run: Save was refused."];
  const { f, chat } = await katiasStarted(t, {}, { saved: () => answers.shift() });
  await finish(f, "handoff", { explanation: "Item 1 is built already; Progress says so." });
  await f.source.commit("Registers, part 2");
  await finish(f, "handoff");
  assert.equal(f.state().stage, "review");
  await completeReview(f);
  assert.deepEqual(await chat.lines(), [STARTED,
    "Registers, part 2 was completed in Shop, but isn't saved: Automatic save didn't run: Save was refused."]);
});

for (const [name, review, line] of [
  ["couldn't start", {
    // Senior's AI connection went away as Shop's plan was saved: Katia's plan's request can't be made.
    saved: (f) => {
      f.connections.set("codex:openai", { available: false });
      return "Saved automatically.";
    }
  }, "Registers, part 2 is paused in Shop: it couldn't start: The selected AI connection is unavailable."],
  ["no longer has access", {
    resolveAssistantUser: async (user) => {
      if (user?.username === "katia") {
        throw Object.assign(new Error("Katia no longer has workspace access."), { code: "vibe64_assistant_actor_unavailable" });
      }
      return sessionAgentManagerDefaults.resolveAssistantUser(user);
    }
  }, "Registers, part 2 is paused in Shop: Katia no longer has access: Katia no longer has workspace access."]
]) {
  test(`a plan from another session that ${name} after the plan before it completed writes why, in the sender's chat`, async (t) => {
    const chat = await senderChat(t);
    const { f, katias, owners } = await toReview(t, chat, review);
    await completeReview(f);
    assert.equal(await readWorkPlan(f.context), null, "it did not become current");
    assert.deepEqual((await queueList(f.context)).entries.map((entry) => entry.id), [katias.id, owners.id], "it waits at the head");
    assert.deepEqual(await chat.lines(), [line]);
  });
}

test("a plan that started at once whose first turn finds its queuer without access tells the sender note it is paused", async (t) => {
  // The routing's note to the session a plan came from, as it is called: projectPlanQueue.js decides whom it tells.
  const notes = [];
  let revoked = false;
  const f = await fixture(t, { mode: "auto" }, { readyPlan: false,
    noteQueuedPlanSender: async (_context, entry, event, detail = {}) => { notes.push({ title: entry.title, event, ...detail }); },
    resolveAssistantUser: async (user) => {
      if (revoked && user?.username === "owner") {
        throw Object.assign(new Error("The owner no longer has workspace access."), { code: "vibe64_assistant_actor_unavailable" });
      }
      return sessionAgentManagerDefaults.resolveAssistantUser(user);
    } });
  f.router.respond = async () => ({ ok: true, text: JSON.stringify({ mode: "senior" }) });
  await f.service.send(HERE, { messageId: "request-1", message: "Plan the registers, part 2.", submissionKind: "send" }, f.context);
  const { plan } = await planCommands(f);
  // Queued unticked, as plan queue takes a plan.
  const text = queuedText("Registers, part 2").replace("- [x] Required-name", "- [ ] Required-name");
  assert.equal((await plan({ operation: "queue", text })).queued.startsNow, true);
  revoked = true;
  await f.service.afterTurn(HERE, end(f.state()), f.context);
  assert.equal(f.sends.length, 1, "no turn started as them");
  assert.equal((await readWorkPlan(f.context)).title, "Registers, part 2", "the plan stays current");
  assert.equal((await readPlanState(f.context)).waiting?.kind, "ended", "waiting for the person");
  assert.deepEqual(notes, [
    { title: "Registers, part 2", event: "started" },
    { title: "Registers, part 2", event: "paused", reason: "owner no longer has access: The owner no longer has workspace access" }
  ]);
});
