import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";
import test, { after } from "node:test";
import { configureIsolatedStudioProjectContext } from "./isolatedStudioContext.js";
import { createActionCatalogue } from "@jskit-ai/kernel/server/actions";
import { registerVibe64ActionContext, createVibe64ActionPolicy } from "@local/vibe64-core/server/actionContext";
import { runWithPracticeProjectContext } from "../../packages/vibe64-core/src/server/practiceContext.js";
import { runWithProjectRequestContext } from "@local/vibe64-core/server/projectRequestContext";
import { fixture, publishPlanFixture } from "../fixtures/assistantRouting.js";
import {
  manageWorkPlan, queueList, queuePause, readWorkPlan, readWorkPlanPage
} from "../../packages/vibe64-terminals/src/server/assistantWorkPlan.js";
import { createServiceWorkPlanQueue } from "../../packages/vibe64-terminals/src/server/serviceWorkPlanQueue.js";
import { createTerminalActions } from "../../packages/vibe64-terminals/src/server/terminalActions.js";
import { registerRoutes } from "../../packages/vibe64-terminals/src/server/registerRoutes.js";
import { configureEditor } from "./editorOwnerContext.js";
import { findRegisteredRoute, routeProjectParams, testReply, testRouteApp, withRouteProject } from "./vibe64RouteTestHelpers.js";
import { queuePlanEntry } from "../../packages/vibe64-terminals/src/server/planQueueQueuers.js";

// The server configures the Studio project context before any feature reads it. A test that changes it puts the same
// back, in a folder of its own removed when the file's tests end.
await configureIsolatedStudioProjectContext();
const restoredContextRemovals = [];
after(() => Promise.all(restoredContextRemovals.map((remove) => remove())));

// The plan view's Queued tab reaches Main chat's plan queue through three routes of the person's own: Move up or down,
// Remove and Resume queue, which only the workspace owner may use (a member's main-chat messages wait for the owner, and
// a queued plan starts work without them), and which no assistant has as a tool. A queued plan's text is read through
// the plan's own read, with queueId. Through the real routes, actions, queue store and routing's Resume queue.

const OWNER = Object.freeze({ id: "owner", username: "owner", role: "owner", preferredName: "Ana" });
const MEMBER = Object.freeze({ id: "mia", username: "mia", role: "member", preferredName: "Mia" });
// Who queued each plan, as a queue entry keeps them: Katia, and the owner, Ana.
const KATIA = Object.freeze({ id: "katia", name: "Katia", username: "katia", role: "owner" });
const ANA = Object.freeze({ id: "owner", name: "Ana", username: "owner", role: "owner" });
const PLANNING = Object.freeze({ projectSlug: "shop", sessionId: "planning-1", sessionName: "Planning" });
const UNKNOWN = "00000000-0000-4000-8000-000000000000";
const queuedText = (title) => `# ${title}\n\nWhat it does.\n\n- [ ] 1. First part\n  Depends on: none\n  Tests: \`tests/server/a.test.js\`\n`;
// A plan with one item still to build: the current plan, active.
const OPEN_PLAN = "Status: active\n# Contact threads\n\nOne thread per contact.\n\n- [ ] Store threads in the database\n\n" +
  "## Technical details\nGroup messages by contact id.\n";

/**
 * Main chat's routes and actions over the routing fixture's chat: the queue's service, with the routing's own Remove
 * (its note to the session a plan came from recorded) and Resume queue, and the plan's read as the real one reads a
 * queued plan. `published`: what the service itself announced (a Move); the routing announces Remove and Resume.
 */
async function harness(t, { apiRouteBase, projectContext }) {
  const notes = [];
  const f = await fixture(t, { mode: "auto" }, { readyPlan: false,
    noteQueuedPlanSender: async (_context, entry, event, detail) => { notes.push({ title: entry.title, event, detail }); } });
  const published = [];
  const reads = [];
  const terminals = {
    ...createServiceWorkPlanQueue({
      assistantContext: { assistantSessionOptions: async () => f.context },
      publishAgentSessionChanged: async (_sessionId, payload) => { published.push(payload.reason); },
      planQueue: { removeQueued: f.service.removeQueued, resumeQueue: f.service.resumeQueue }
    }),
    async readSessionWorkPlan(sessionId, input) {
      reads.push(input);
      return { ok: true, sessionId, ...await readWorkPlanPage(f.context, input) };
    }
  };
  const person = { current: OWNER };
  const actions = createActionCatalogue({ policy: createVibe64ActionPolicy({ localhostCheckBypassed: false }) });
  actions.register({ contributorId: "terminals", domain: "terminals", actions: createTerminalActions({ terminals }).map((action) => ({
    channels: ["api", "automation"], surfaces: ["app"], ...action
  })) });
  registerVibe64ActionContext(actions, { projectContext, resolveUser: async () => person.current, authorizeProject: async () => {} });
  const app = testRouteApp();
  registerRoutes(app.http, { localhostCheckBypassed: true, fastify: { get() {} }, projectContext, terminals });
  /** The page's request to one route, as the person it is made by: the reply's status and body. */
  async function call(method, suffix, { params = {}, body, query } = {}) {
    const route = findRegisteredRoute(app, { method, path: `${apiRouteBase}/vibe64${suffix}` });
    assert.ok(route, `${method} ${suffix}`);
    const request = {
      method,
      headers: { host: "owner.example.test", "x-forwarded-proto": "https" },
      params: routeProjectParams({ sessionId: "session-1", ...params }),
      input: { ...(body ? { body } : {}), ...(query ? { query } : {}) },
      executeAction: ({ actionId, input }) => actions.execute({ actionId, input, context: { channel: "api", surface: "app", requestMeta: { request } } })
    };
    const reply = testReply();
    await route.handler(request, reply);
    return { status: reply.statusCode, body: reply.payload };
  }
  const move = (entryId, direction) => call("POST", "/sessions/:sessionId/work-plan/queue/:entryId/move", { params: { entryId }, body: { direction } });
  const remove = (entryId) => call("DELETE", "/sessions/:sessionId/work-plan/queue/:entryId", { params: { entryId } });
  const resume = () => call("POST", "/sessions/:sessionId/work-plan/queue/resume", { body: {} });
  const titles = async () => (await queueList(f.context)).entries.map((entry) => entry.title);
  return { f, actions, person, published, notes, reads, call, move, remove, resume, terminals, titles };
}

/** Katia's plan from the Planning session, then two of the owner's own. */
async function queueThree(context) {
  const first = await queuePlanEntry(context, { text: queuedText("Registers, part 2"), queuedBy: KATIA, from: PLANNING });
  const second = await queuePlanEntry(context, { text: queuedText("Registers, part 3"), queuedBy: ANA });
  const third = await queuePlanEntry(context, { text: queuedText("Registers, part 4"), queuedBy: ANA });
  return [first.entry, second.entry, third.entry];
}

test("the owner moves a queued plan up or down, reads it, and removes it; the session it came from is told", (t) => withRouteProject(async (route) => {
  const h = await harness(t, route);
  const [first, second, third] = await queueThree(h.f.context);
  const moved = await h.move(third.id, "up");
  assert.equal(moved.body.ok, true, moved.body.error);
  assert.equal(moved.body.moved, true);
  assert.deepEqual(moved.body.queue.entries.map((entry) => entry.title), ["Registers, part 2", "Registers, part 4", "Registers, part 3"]);
  assert.equal(moved.body.queue.entries.some((entry) => Object.hasOwn(entry, "text")), false, "the list leaves each plan's text out");
  assert.deepEqual(await h.titles(), ["Registers, part 2", "Registers, part 4", "Registers, part 3"]);
  assert.deepEqual(h.published, ["work-plan-changed"], "open plan views read the queue again");
  // One already first stays where it is, and nothing is announced.
  const atTop = await h.move(first.id, "up");
  assert.deepEqual([atTop.body.ok, atTop.body.moved], [true, false]);
  const down = await h.move(third.id, "down");
  assert.deepEqual([down.body.ok, down.body.moved], [true, true]);
  assert.deepEqual(await h.titles(), ["Registers, part 2", "Registers, part 3", "Registers, part 4"]);
  // Read: the plan's own read, with queueId, gives that plan's whole text.
  const read = await h.call("GET", "/sessions/:sessionId/work-plan", { query: { queueId: second.id } });
  assert.equal(read.body.ok, true, read.body.error);
  assert.equal(h.reads.at(-1).queueId, second.id, "the route passes queueId through");
  assert.equal(read.body.queued.title, "Registers, part 3");
  assert.match(read.body.queued.text, /^# Registers, part 3\n[\s\S]*- \[ \] 1\. First part/u);
  // Remove: the plan leaves the queue, and the session it was queued from is told who removed it.
  const removed = await h.remove(first.id);
  assert.equal(removed.body.ok, true, removed.body.error);
  assert.deepEqual(removed.body.removed, { id: first.id, title: "Registers, part 2" });
  assert.equal(removed.body.notice, "Removed “Registers, part 2” from the queue.");
  assert.deepEqual(await h.titles(), ["Registers, part 3", "Registers, part 4"]);
  assert.deepEqual(h.notes, [{ title: "Registers, part 2", event: "removed", detail: { by: "Ana" } }]);
  assert.ok(h.f.events.some((event) => event.reason === "work-plan-changed"), "open plan views read the queue again");
}));

test("a plan no longer in the queue is refused by name, and nothing changes", (t) => withRouteProject(async (route) => {
  const h = await harness(t, route);
  await queueThree(h.f.context);
  for (const refused of [await h.move(UNKNOWN, "down"), await h.remove(UNKNOWN)]) {
    assert.equal(refused.body.ok, false);
    assert.equal(refused.body.code, "vibe64_work_plan_queue_entry_missing");
    assert.equal(refused.body.error, "That plan is no longer in the queue: it has started or was removed. Read the plan again.");
    assert.ok(refused.status >= 400, String(refused.status));
  }
  assert.deepEqual(await h.titles(), ["Registers, part 2", "Registers, part 3", "Registers, part 4"]);
  assert.deepEqual(h.notes, []);
}));

test("a member's Move, Remove and Resume queue are refused: only the owner changes the queue", (t) => withRouteProject(async (route) => {
  const h = await harness(t, route);
  const [first, second] = await queueThree(h.f.context);
  await queuePause(h.f.context, "Ana paused Contact threads");
  h.person.current = MEMBER;
  for (const refused of [await h.move(second.id, "up"), await h.remove(first.id), await h.resume()]) {
    assert.equal(refused.body.ok, false);
    assert.equal(refused.body.code, "vibe64_work_plan_queue_owner_only");
    assert.equal(refused.body.error, "Only the workspace owner changes this chat's plan queue: nothing changed.");
  }
  const { entries, paused, reason } = await queueList(h.f.context);
  assert.deepEqual([entries.map((entry) => entry.title), paused, reason],
    [["Registers, part 2", "Registers, part 3", "Registers, part 4"], true, "Ana paused Contact threads"]);
  assert.deepEqual([h.notes, h.published], [[], []]);
  // A member still reads the queue, and a queued plan's text.
  const read = await h.call("GET", "/sessions/:sessionId/work-plan", { query: { queueId: first.id } });
  assert.equal(read.body.queued.title, "Registers, part 2");
}));

// A learner's own practice project is theirs to drive, as Main chat is (direct-chat.md, queueChanger): a member there
// moves, removes and resumes its queue. The standalone editor, which has no person, changes it too; on a host with
// people a request with no person is nobody's.
test("a learner in their own practice project, and the standalone editor without a person, change the queue; a member elsewhere, or no person on a host, is refused", (t) => withRouteProject(async (route) => {
  const h = await harness(t, route);
  // A plan builds, so Resume queue only unpauses the queue.
  await publishPlanFixture(h.f.context, OPEN_PLAN);
  const [first, second, third] = await queueThree(h.f.context);
  await queuePause(h.f.context, "Mia paused Contact threads");
  // As the practice admission opens it to its learner: with write (projectRequestContext.js, admitPracticeRequest).
  const lesson = { slug: `training-${"b".repeat(32)}`, vibe64User: MEMBER, access: "write" };
  await runWithPracticeProjectContext("lesson-test", lesson, async () => {
    const moved = await h.terminals.moveSessionQueuedPlan("session-1", { entryId: third.id, direction: "up" });
    assert.deepEqual([moved.ok, moved.moved, moved.error], [true, true, undefined]);
    const removed = await h.terminals.removeSessionQueuedPlan("session-1", { entryId: first.id });
    assert.deepEqual([removed.ok, removed.removed?.title, removed.error], [true, "Registers, part 2", undefined]);
    const resumed = await h.terminals.resumeSessionWorkPlanQueue("session-1");
    assert.deepEqual([resumed.ok, resumed.started, resumed.paused, resumed.error], [true, false, false, undefined]);
  });
  assert.deepEqual(h.notes, [{ title: "Registers, part 2", event: "removed", detail: { by: "Mia" } }], "the learner is named");
  assert.deepEqual(await h.titles(), ["Registers, part 4", "Registers, part 3"]);
  assert.equal(h.f.sends.length, 0, "nothing started beside the building plan");

  // Outside a practice project, the same member is refused, and so, on a host with people, is a request with no person:
  // nobody is not the owner there (actsAsWorkspaceOwner), for Move, Remove and Resume queue alike.
  await runWithProjectRequestContext({ slug: "shop", vibe64User: MEMBER }, async () => {
    const refused = await h.terminals.moveSessionQueuedPlan("session-1", { entryId: second.id, direction: "down" });
    assert.deepEqual([refused.ok, refused.code], [false, "vibe64_work_plan_queue_owner_only"]);
  });
  await runWithProjectRequestContext({ slug: "shop" }, async () => {
    const refusals = [
      await h.terminals.moveSessionQueuedPlan("session-1", { entryId: second.id, direction: "up" }),
      await h.terminals.removeSessionQueuedPlan("session-1", { entryId: second.id }),
      await h.terminals.resumeSessionWorkPlanQueue("session-1")
    ];
    assert.deepEqual(refusals.map(({ ok, code }) => [ok, code]), Array(3).fill([false, "vibe64_work_plan_queue_owner_only"]));
  });
  assert.deepEqual(await h.titles(), ["Registers, part 4", "Registers, part 3"], "nothing changed");
  // The standalone editor has no sign-in: there the request with no person is its owner's, and changes the queue.
  configureEditor(path.join(os.tmpdir(), "plan-queue-routes-standalone"), { standalone: true });
  try {
    await runWithProjectRequestContext({ slug: "shop" }, async () => {
      const local = await h.terminals.moveSessionQueuedPlan("session-1", { entryId: second.id, direction: "up" });
      assert.deepEqual([local.ok, local.moved, local.error], [true, true, undefined]);
    });
  } finally {
    await configureIsolatedStudioProjectContext({ cleanup: (remove) => restoredContextRemovals.push(remove) });
  }
}));

test("Resume queue beside a building plan unpauses it; with a request under way it is refused, saying why", (t) => withRouteProject(async (route) => {
  const h = await harness(t, route);
  await publishPlanFixture(h.f.context, OPEN_PLAN);
  await queueThree(h.f.context);
  await queuePause(h.f.context, "Ana paused Contact threads");
  const resumed = await h.resume();
  assert.equal(resumed.body.ok, true, resumed.body.error);
  assert.deepEqual([resumed.body.started, resumed.body.paused, resumed.body.reason], [false, false, ""]);
  assert.equal(resumed.body.notice, "The queue runs again: its next plan starts once the current plan is completed.");
  assert.deepEqual(await queueList(h.f.context).then(({ paused, reason }) => [paused, reason]), [false, ""]);
  assert.equal(h.f.sends.length, 0, "nothing started beside the building plan");

  // No plan current and the person's own turn running: Resume queue is refused and the queue stays paused, as it was.
  const busy = await harness(t, route);
  await queueThree(busy.f.context);
  await queuePause(busy.f.context, "A turn was running when Contact threads was saved");
  busy.f.agent.sessionState = async () => ({ turn: { active: true, id: "turn-person" } });
  const refused = await busy.resume();
  assert.equal(refused.body.ok, false);
  assert.equal(refused.body.code, "vibe64_assistant_plan_queue_resume_busy");
  assert.equal(refused.body.error, "A request of this chat is under way: choose Resume queue once it ends. Nothing changed.");
  const { entries, paused, reason } = await queueList(busy.f.context);
  assert.deepEqual([entries.length, paused, reason], [3, true, "A turn was running when Contact threads was saved"]);
  assert.equal(busy.f.sends.length, 0);
}));

// A plan archived by hand leaves its queue waiting, unpaused, with nothing current (R12): the Queued tab offers Resume
// queue there too, and it starts the first queued plan.
test("after the current plan is archived by hand, Resume queue starts the first queued plan", (t) => withRouteProject(async (route) => {
  const h = await harness(t, route);
  await publishPlanFixture(h.f.context, OPEN_PLAN);
  await queueThree(h.f.context);
  const current = await readWorkPlan(h.f.context);
  await manageWorkPlan(h.f.context, { operation: "archive", expectedRevision: current.revision,
    expectedProgressRevision: current.progressRevision || "" }, "user");
  assert.equal(await readWorkPlan(h.f.context), null);
  assert.deepEqual(await queueList(h.f.context).then(({ paused }) => paused), false, "the hand archive leaves the queue running");
  const resumed = await h.resume();
  assert.equal(resumed.body.ok, true, resumed.body.error);
  assert.deepEqual([resumed.body.started, resumed.body.entry?.title], [true, "Registers, part 2"]);
  assert.deepEqual(await h.titles(), ["Registers, part 3", "Registers, part 4"]);
  assert.match(String((await readWorkPlan(h.f.context))?.text || ""), /^# Registers, part 2$/mu, "it is the current plan");
}));

test("only the queue's read is an assistant tool: Move, Remove and Resume queue are the person's alone", (t) => withRouteProject(async (route) => {
  const h = await harness(t, route);
  const definition = (operation) => h.actions.getDefinition(`vibe64.terminals.work-plan-queue.${operation}`);
  for (const operation of ["move", "remove", "resume"]) {
    assert.equal(definition(operation).extensions.assistant.exclude, true, operation);
  }
  const read = definition("read").extensions.assistant;
  assert.notEqual(read.exclude, true);
  assert.match(read.description, /^Read Main chat's plan queue without starting AI/u);
  assert.match(read.description, /Only the person moves, removes or resumes queued plans/u);
  // The tool's answer names who queued each plan and where from, never a plan's text in the list.
  const [first] = await queueThree(h.f.context);
  const execute = (input) => h.actions.execute({ actionId: "vibe64.terminals.work-plan-queue.read",
    input: { projectSlug: route.slug, sessionId: "session-1", ...input }, context: { channel: "automation", surface: "app" } });
  const listed = read.transformResult(await execute({}));
  assert.deepEqual(listed.entries.map(({ title, queuedBy, from }) => ({ title, queuedBy, from })), [
    { title: "Registers, part 2", queuedBy: "Katia", from: "Planning" },
    { title: "Registers, part 3", queuedBy: "Ana", from: "" },
    { title: "Registers, part 4", queuedBy: "Ana", from: "" }
  ]);
  assert.deepEqual([listed.ok, listed.paused, listed.reason, Object.hasOwn(listed, "queued")], [true, false, "", false]);
  const one = read.transformResult(await execute({ queueId: first.id }));
  assert.deepEqual([one.queued.title, one.queued.queuedBy, one.queued.from], ["Registers, part 2", "Katia", "Planning"]);
  assert.match(one.queued.text, /- \[ \] 1\. First part/u);
}));
