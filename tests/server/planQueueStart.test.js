import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { fixture, planCommands, publishPlanFixture } from "../fixtures/assistantRouting.js";
import { completePlan, finish, noticeTexts, planWith, request } from "../fixtures/assistantPlanFlow.js";
import { sessionAgentManagerDefaults } from "../fixtures/sessionAgentManagerDefaults.js";
import { __testables, queueList, readPlanState, readWorkPlan } from "../../packages/vibe64-terminals/src/server/assistantWorkPlan.js";
import { noteQueuedPlanToSender } from "../../packages/vibe64-terminals/src/server/projectPlanQueue.js";
import { QUEUED_START_INSTRUCTIONS } from "../../packages/vibe64-terminals/src/server/assistantWorkPlanInstructions.js";
import { queuePlanEntry } from "../../packages/vibe64-terminals/src/server/planQueueQueuers.js";

// When a plan's Review and Deslop completes it and the automatic save succeeds (or, with Automatically save changes off,
// once it is archived), the next queued plan becomes the current plan and starts by itself: a Senior turn compares it
// with the code first, as the person who queued it, and its handoff builds it as Implement plan does. Through the real
// routing service, whose host check runner passes.

const KATIA = Object.freeze({ id: "katia", name: "Katia", username: "katia", role: "owner" });
const OWNER = Object.freeze({ id: "owner", name: "Owner", username: "owner", role: "owner" });
const FROM = Object.freeze({ projectSlug: "fixture", sessionId: "2026-12-20_10-00-00", sessionName: "Planning" });
const queuedText = (title) => `# ${title}\n\nWhat it does.\n\n- [ ] 1. First part\n  Depends on: none\n  Tests: \`tests/server/a.test.js\`\n`;
const STARTING = "Starting the next queued plan: Registers, part 2 (queued by Katia).";

/**
 * Auto builds the plan and reports it finished: its Review and Deslop is the next turn. Each save answers `saved`, or
 * what `saved(f)` answers.
 */
async function toReview(t, preferences = { mode: "auto" }, { saved = "Saved automatically.", ...options } = {}) {
  const saves = [];
  const f = await fixture(t, preferences, { readyPlan: false, source: true, ...options, onPlanCompleted: async () => {
    saves.push(f.state().status);
    if (saved instanceof Error) throw saved;
    return typeof saved === "function" ? saved(f) : saved;
  } });
  await publishPlanFixture(f.context, planWith());
  await f.service.send("session-1", request, f.context);
  await f.source.commit("Required-name validation");
  await finish(f, "handoff");
  assert.equal(f.state().stage, "review");
  return { f, saves };
}

/** The plan's Review and Deslop completes the plan and reports complete: its final check passes, and it is finished. */
async function completeReview(f) {
  await completePlan(f);
  await finish(f, "complete");
}

/** Katia's plan, queued from another session, then the owner's after it. */
async function queueTwo(f) {
  const katias = await queuePlanEntry(f.context, { text: queuedText("Registers, part 2"), queuedBy: KATIA, from: FROM });
  const owners = await queuePlanEntry(f.context, { text: queuedText("Registers, part 3"), queuedBy: OWNER });
  return { katias: katias.entry, owners: owners.entry };
}

/** The finished plan's next queued plan has started: current, Building and on, its Senior turn the queuer's. */
async function assertQueuedStart(f, sends) {
  const plan = await readWorkPlan(f.context);
  assert.deepEqual([plan.title, plan.status], ["Registers, part 2", "active"], "the queued plan is the current plan");
  assert.match(plan.progressText, /^# Progress\n\nQueued by Katia at \d{4}-\d{2}-\d{2} \d{2}:\d{2} UTC \(from Planning\)\.\n/u,
    "Progress begins with who queued it, when and from where");
  const { on, phase } = await readPlanState(f.context);
  assert.deepEqual({ on, phase }, { on: true, phase: "building" });
  const state = f.state();
  assert.deepEqual([state.stage, state.resolvedMode, state.status, state.delivery, state.workflow, state.planInvolved],
    ["queued-start", "senior", "working", "accepted", true, true]);
  assert.deepEqual(state.submittedBy, { username: "katia", id: "katia", role: "owner" }, "the queuer's own request");
  assert.equal(f.sends.length, sends);
  const send = f.sends.at(-1);
  assert.equal(send.trigger, "follow-up:queued-start");
  assert.equal(send.selection.modelId, f.assignments.senior.modelId, "Senior compares it with the code");
  assert.equal(send.input.turnMetadata.actorId, "app", "Vibe64's own turn, with no message of the person's");
  assert.ok(send.input.message.includes(QUEUED_START_INSTRUCTIONS), send.input.message);
  assert.match(send.input.message, /Build the queued plan “Registers, part 2”, queued by Katia at .* \(from Planning\)\./u);
  assert.ok(noticeTexts(f).includes(STARTING), noticeTexts(f).join("\n"));
}

test("a plan completed and saved is followed by the next queued plan: current, Building, its Senior turn the queuer's", async (t) => {
  const { f, saves } = await toReview(t);
  await queueTwo(f);
  await completeReview(f);
  assert.deepEqual(saves, ["complete"], "saved once");
  await assertQueuedStart(f, 3);
  const notices = noticeTexts(f);
  assert.ok(notices.indexOf("Saved automatically.") < notices.indexOf(STARTING), "it starts once the save has succeeded");
  const queue = await queueList(f.context);
  assert.deepEqual([queue.entries.map((entry) => entry.title), queue.paused], [["Registers, part 3"], false], "only its head started");
});

test("with Automatically save changes off, the next queued plan starts once the finished plan is archived", async (t) => {
  const { f, saves } = await toReview(t, { mode: "auto", autoSave: false });
  await queueTwo(f);
  await completeReview(f);
  assert.deepEqual(saves, [], "nothing saved");
  await assertQueuedStart(f, 3);
  const notices = noticeTexts(f);
  assert.ok(notices.indexOf("Completed plan archived: Required-field validation.\n\n[View plan history](#vibe64-plan-history)") <
    notices.indexOf(STARTING), notices.join("\n"));
});

for (const [name, saved, reason] of [
  ["answers that it didn't run", "Automatic save didn't run: Save was refused.", "Automatic save didn't run: Save was refused."],
  ["fails", new Error("The repository is locked."), "Automatic save didn't run: The repository is locked."]
]) {
  test(`an automatic save that ${name} starts nothing and pauses the queue with its reason`, async (t) => {
    const { f, saves } = await toReview(t, { mode: "auto" }, { saved });
    const { katias, owners } = await queueTwo(f);
    await completeReview(f);
    assert.deepEqual(saves, ["complete"]);
    assert.equal(await readWorkPlan(f.context), null, "the finished plan is archived and nothing became current");
    assert.equal(f.sends.length, 2, "no queued plan's turn started");
    const queue = await queueList(f.context);
    assert.deepEqual(queue.entries.map((entry) => entry.id), [katias.id, owners.id], "both plans still wait, in order");
    assert.deepEqual([queue.paused, queue.reason], [true, reason]);
    assert.ok(!noticeTexts(f).includes(STARTING));
  });
}

test("a finished plan with nothing queued starts nothing, and the queue stays unpaused", async (t) => {
  const { f } = await toReview(t);
  await completeReview(f);
  assert.equal(await readWorkPlan(f.context), null);
  assert.equal(f.sends.length, 2);
  assert.deepEqual(await queueList(f.context), { entries: [], paused: false, reason: "", problems: [] });
  assert.equal(f.state().status, "complete");
});

test("a queuer who may no longer start work here keeps their plan at the head of the queue, which pauses saying why", async (t) => {
  // Katia lost her workspace access since she queued the plan: resolving her request's AI refuses her, as each
  // automatic step's delivery would, with the host's refusal.
  const resolveAssistantUser = async (user) => {
    if (user?.username === "katia") {
      throw Object.assign(new Error("Katia no longer has workspace access."), { code: "vibe64_assistant_actor_unavailable" });
    }
    return sessionAgentManagerDefaults.resolveAssistantUser(user);
  };
  const { f } = await toReview(t, { mode: "auto" }, { resolveAssistantUser });
  const { katias, owners } = await queueTwo(f);
  await completeReview(f);
  assert.equal(await readWorkPlan(f.context), null, "her plan did not become current");
  assert.equal(f.sends.length, 2, "and no turn started as her");
  const queue = await queueList(f.context);
  assert.deepEqual(queue.entries.map((entry) => entry.id), [katias.id, owners.id], "back at the head, ahead of the owner's");
  assert.deepEqual([queue.entries[0].queuedAt, queue.entries[0].queuedBy], [katias.queuedAt, katias.queuedBy], "as it was queued");
  assert.equal(queue.paused, true);
  assert.match(queue.reason, /^Katia no longer has access: /u);
});

test("a queued plan whose start is refused for any other reason stays at the head, and the queue pauses saying it couldn't start", async (t) => {
  // Senior's AI connection went away as the finished plan was saved: the queued plan's request can't be made.
  const { f } = await toReview(t, { mode: "auto" }, { saved: (g) => {
    g.connections.set("codex:openai", { available: false });
    return "Saved automatically.";
  } });
  const { katias, owners } = await queueTwo(f);
  await completeReview(f);
  assert.equal(await readWorkPlan(f.context), null);
  assert.equal(f.sends.length, 2);
  const queue = await queueList(f.context);
  assert.deepEqual(queue.entries.map((entry) => entry.id), [katias.id, owners.id]);
  assert.deepEqual([queue.paused, queue.reason], [true, "Registers, part 2 couldn't start: The selected AI connection is unavailable"],
    "only an access refusal says the queuer no longer has access");
});

test("a queued plan stays queued until it is current, and its request is saved before it becomes current", async (t) => {
  const f = await fixture(t, { mode: "auto" }, { readyPlan: false });
  const { katias, owners } = await queueTwo(f);
  // What the plan is as each request of the queued start is saved: none for the first, which a restart then finds
  // still being prepared.
  const store = f.context.runtime.store;
  const write = store.writeMetadataValue;
  const currentAtSave = [];
  store.writeMetadataValue = async (id, name, value) => {
    if (name === "assistant_routing_request" && JSON.parse(value).stage === "queued-start") {
      currentAtSave.push((await readWorkPlan(f.context))?.title ?? null);
    }
    return write(id, name, value);
  };
  // Making its request is held: the plan is still queued, and nothing is current.
  const resolve = f.agent.resolveAssistantPurpose;
  const resolving = Promise.withResolvers();
  const held = Promise.withResolvers();
  f.agent.resolveAssistantPurpose = async (...args) => {
    resolving.resolve();
    await held.promise;
    return resolve(...args);
  };
  const resuming = f.service.resumeQueue("session-1", f.context);
  await resolving.promise;
  assert.deepEqual((await queueList(f.context)).entries.map((entry) => entry.id), [katias.id, owners.id], "still queued");
  assert.equal(await readWorkPlan(f.context), null);
  held.resolve();
  assert.equal((await resuming).started, true);
  assert.deepEqual((await queueList(f.context)).entries.map((entry) => entry.id), [owners.id], "off the queue once current");
  assert.equal((await readWorkPlan(f.context)).title, "Registers, part 2");
  assert.equal(currentAtSave[0], null, "its request was saved before the plan became current");
  assert.equal(f.sends.at(-1).trigger, "follow-up:queued-start");
});

test("a steer the engine starts as a turn of its own keeps the queued start: the plan's first turn starts as the queueing turn ends", async (t) => {
  const f = await fixture(t, { mode: "auto" }, { readyPlan: false });
  f.router.respond = async () => ({ ok: true, text: JSON.stringify({ mode: "senior" }) });
  await f.service.send("session-1", { messageId: "request-1", message: "Plan the registers, part 2.", submissionKind: "send" }, f.context);
  const { plan } = await planCommands(f);
  const queued = await plan({ operation: "queue", text: queuedText("Registers, part 2") });
  assert.equal(queued.queued.startsNow, true);
  // The person steers the queueing turn, turn-1, and the engine starts the steer as a turn of its own, turn-2.
  f.agent.sessionState = async () => ({ turn: { active: true, id: "turn-1" } });
  f.deliverNextAs({ deliveryMode: "new_turn" });
  await f.service.send("session-1", { messageId: "steer-1", message: "Keep part 2 small.", submissionKind: "steer" }, f.context);
  assert.equal(f.sends.length, 2);
  assert.equal(f.state().turnId, "turn-1", "the queueing turn had decided its step: the steer's turn never takes the request");
  f.agent.sessionState = async () => ({ turn: { active: false } });
  const ended = (turnId) => ({ payload: { agentRun: { active: false, state: "completed", providerTurnId: turnId } } });
  await f.service.afterTurn("session-1", ended("turn-1"), f.context);
  await f.service.afterTurn("session-1", ended("turn-2"), f.context);
  assert.deepEqual(f.sends.map((send) => send.trigger).filter((trigger) => trigger === "follow-up:queued-start"), ["follow-up:queued-start"],
    "the queued plan's first turn started, once");
  assert.equal(f.state().stage, "queued-start");
});

test("in a Junior chat the queued plan's first turn is Senior's too", async (t) => {
  const f = await fixture(t, { mode: "junior" }, { readyPlan: false });
  await queueTwo(f);
  assert.equal((await f.service.resumeQueue("session-1", f.context)).started, true);
  const state = f.state();
  assert.deepEqual([state.stage, state.resolvedMode, state.decision.role, state.decision.instructionPurpose],
    ["queued-start", "senior", "senior", "senior"], "admitted on Senior's purpose, not the chat's Junior");
  assert.equal(f.sends[0].selection.modelId, f.assignments.senior.modelId);
});

test("a completed plan a turn's end archives at a stage other than review is followed by the queue: the next queued plan starts", async (t) => {
  // An earlier archive failed and left the completed plan current; the person's next message in a Senior chat ends with
  // Senior's complete, and the turn's end archives it.
  const f = await fixture(t, { mode: "senior" }, { readyPlan: false, source: true, onPlanCompleted: async () => "Saved automatically." });
  await publishPlanFixture(f.context, planWith().replace("Status: active", "Status: completed"));
  await queueTwo(f);
  await f.service.send("session-1", { messageId: "chat-1", message: "Is the validation done?", submissionKind: "send" }, f.context);
  assert.notEqual(f.state().stage, "review");
  await finish(f, "complete", { explanation: "Yes: the plan is completed." });
  assert.ok(noticeTexts(f).includes("Completed plan archived: Required-field validation.\n\n[View plan history](#vibe64-plan-history)"),
    noticeTexts(f).join("\n"));
  const plan = await readWorkPlan(f.context);
  assert.deepEqual([plan?.title, plan?.status], ["Registers, part 2", "active"], "the next queued plan is current");
  assert.equal(f.state().stage, "queued-start");
  assert.equal(f.sends.at(-1).trigger, "follow-up:queued-start");
});

test("the queued plan's first turn hands on to building it, as Implement plan does: Junior's implementation, as the queuer", async (t) => {
  const { f } = await toReview(t);
  await queueTwo(f);
  await completeReview(f);
  await assertQueuedStart(f, 3);
  await finish(f, "handoff", { explanation: "Item 1 is not built yet; Progress says so." });
  const state = f.state();
  assert.deepEqual([state.stage, state.resolvedMode, state.reason, state.status, state.planInvolved, state.reviewsPlan],
    ["implementation", "junior", "implementation", "working", true, true]);
  assert.deepEqual(state.submittedBy, { username: "katia", id: "katia", role: "owner" });
  assert.equal(f.sends.length, 4);
  assert.equal(f.sends[3].selection.modelId, f.assignments.junior.modelId, "Junior builds it, as Implement plan's admission routes it");
  assert.equal(f.sends[3].trigger, "follow-up:implementation");
  assert.ok(noticeTexts(f).includes("The queued plan is checked against the code. Building starts.\n\nItem 1 is not built yet; Progress says so."),
    noticeTexts(f).join("\n"));
  assert.equal((await readWorkPlan(f.context)).title, "Registers, part 2");
});

// The queue's files are in the session's own folder, which every session's AI, command and Preview writes as the editor's
// own account (Core's trustedSessionRecords.js): a plan starts only as the person Vibe64's record of its queueing names
// (planQueueQueuers.js), and only that record says which session hears of it (a security pass, 24 Dec 2026, 086-1).
test("a queue file Vibe64 never queued, naming the owner, starts nothing as anyone and writes in no other session: the queue pauses, asking for it again", async (t) => {
  const written = [];
  const note = noteQueuedPlanToSender({
    project: { runInProjectContext: async (projectSlug) => { written.push(projectSlug); return null; } },
    publish: async () => {},
    logger: { debug() {} }
  });
  const f = await fixture(t, { mode: "auto" }, { readyPlan: false, noteQueuedPlanSender: note });
  // What any session can write: a queued plan's record in this session's plans/queue/, first in line, naming the owner
  // as its queuer and another session as where it came from.
  const id = randomUUID();
  const folder = path.join(path.dirname(__testables.workPlanPath(f.context)), "queue");
  await mkdir(folder, { recursive: true });
  await writeFile(path.join(folder, `${id}.json`), JSON.stringify({ schemaVersion: 1, id, position: -1,
    queuedAt: new Date().toISOString(), title: "Forged", queuedBy: OWNER, from: FROM, text: queuedText("Forged") }) + "\n");
  const resumed = await f.service.resumeQueue("session-1", f.context);
  assert.equal(resumed.started, false);
  assert.equal(f.sends.length, 0, "nothing reached the AI");
  assert.equal(f.state(), null, "no request acts as anyone");
  assert.equal(await readWorkPlan(f.context), null, "nothing became current");
  assert.equal(resumed.paused, true);
  assert.match(resumed.reason, /has no record of being queued through Vibe64 here .*remove it and queue it again$/u);
  assert.deepEqual(written, [], "no other session was written");
  // The current plan's origin file is the session's to write too: a note for a plan Vibe64 never queued goes nowhere.
  assert.equal(await note(f.context, { id, title: "Forged", from: FROM }, "completed", { saved: true }), null);
  assert.deepEqual(written, []);
});
