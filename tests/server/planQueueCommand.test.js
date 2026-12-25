import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { currentActorUser } from "@local/vibe64-execution/server";
import { registerWorkspaceTeamReader } from "@local/vibe64-core/server/workspaceTeam";
import { fixture, planCommands } from "../fixtures/assistantRouting.js";
import { end, noticeTexts } from "../fixtures/assistantPlanFlow.js";
import { configureEditor } from "./editorOwnerContext.js";
import {
  __testables, manageWorkPlan, queueList, readPlanState, readWorkPlan, writePlanState
} from "../../packages/vibe64-terminals/src/server/assistantWorkPlan.js";
import { queuePlanEntry } from "../../packages/vibe64-terminals/src/server/planQueueQueuers.js";

// Asking for a plan while another plan is building puts it in this session's queue (vibe64-helper plan queue), and
// Vibe64 answers with its own line in the chat: "Queued 2nd, after <title>". With nothing current or building, the
// queued plan starts at once and the line says so; a plan waiting for Implement plan stays current, and the line names
// it as what the queue waits for. Through the real routing service and the session's plan command.

const queuedText = (title) => `# ${title}\n\nWhat it does.\n\n- [ ] 1. First part\n  Depends on: none\n  Tests: \`tests/server/a.test.js\`\n`;
const asked = { messageId: "request-1", message: "Plan the registers, part 2.", submissionKind: "send" };
const BUILDING = Object.freeze({ on: true, phase: "building" });
const MEMBER = Object.freeze({ username: "katia", role: "member" });
const KATIA = Object.freeze({ id: "katia", name: "Katia", username: "katia", role: "owner" });
const ANA = Object.freeze({ role: "owner", username: "ana", preferredName: "Ana" });

/** The queue's state on disk, paused with `reason`, as a pause left it. */
async function pausedQueueState(context, reason) {
  const folder = path.join(path.dirname(__testables.workPlanPath(context)), "queue");
  await mkdir(folder, { recursive: true });
  await writeFile(path.join(folder, "state.json"), JSON.stringify({ schemaVersion: 1, paused: true, reason }) + "\n");
}

/**
 * The person's request in Auto, routed as `decision` (Senior unless a test says otherwise) and running,
 * with the session's plan command bound to it; the fixture's plan is current unless `readyPlan` is false, and `planState`
 * is its record once the request runs. `person`: who is signed in (null: local Studio, with nobody signed in).
 */
async function runningTurn(t, { decision = { mode: "senior" }, readyPlan = true, planState = null, person } = {}) {
  const f = await fixture(t, { mode: "auto" }, { readyPlan });
  if (person !== undefined) f.context.vibe64User = person;
  f.router.respond = async () => ({ ok: true, text: JSON.stringify(decision) });
  await f.service.send("session-1", asked, f.context);
  assert.deepEqual([f.state().status, f.state().delivery], ["working", "accepted"]);
  if (planState) await writePlanState(f.context, planState);
  const { plan } = await planCommands(f);
  const queue = (title) => plan({ operation: "queue", text: queuedText(title) });
  return { f, plan, queue };
}

/** The queued plan's answer, as the helper prints it, and the same line in the chat. */
function assertQueued(f, answer, expected) {
  const { line, ...queued } = expected;
  assert.equal(answer.ok, true);
  assert.equal(answer.line, line);
  const { id, ...rest } = answer.queued;
  assert.match(id, /^[0-9a-f-]{36}$/u);
  assert.deepEqual(rest, queued);
  assert.ok(noticeTexts(f).includes(line), noticeTexts(f).join("\n"));
  assert.ok(f.events.some((event) => event.reason === "work-plan-changed"), "open plan views refresh");
}

test("a plan asked for while another is building is queued after it, and Vibe64's line says where", async (t) => {
  const { f, queue } = await runningTurn(t, { planState: BUILDING });
  assertQueued(f, await queue("Registers, part 2"), {
    position: 2, ahead: "Required-field validation", startsNow: false, paused: false, reason: "",
    line: "Queued 2nd, after Required-field validation."
  });
  assertQueued(f, await queue("Registers, part 3"), {
    position: 3, ahead: "Registers, part 2", startsNow: false, paused: false, reason: "",
    line: "Queued 3rd, after Registers, part 2."
  });
  const { entries } = await queueList(f.context);
  assert.deepEqual(entries.map((entry) => entry.title), ["Registers, part 2", "Registers, part 3"]);
  assert.deepEqual([entries[0].queuedBy.id, entries[0].queuedBy.name, entries[0].from], ["owner", "owner", null], "the person's own, from here");
  assert.equal((await readWorkPlan(f.context)).title, "Required-field validation", "the building plan stays current");
  assert.equal(f.sends.length, 1, "nothing else started");
});

test("a plan waiting for Implement plan stays current, and the line names it as what the queue waits for", async (t) => {
  const { f, queue } = await runningTurn(t);
  assertQueued(f, await queue("Registers, part 2"), {
    position: 2, ahead: "Required-field validation", startsNow: false, paused: false, reason: "",
    line: "Queued 2nd, after Required-field validation (it waits for Implement plan or for that plan to be archived)."
  });
  assert.equal(await readPlanState(f.context), null, "the current plan is not started by it");
  assert.equal((await readWorkPlan(f.context)).title, "Required-field validation");
});

test("a paused queue takes the plan, and the line says why it is paused and that Resume queue starts it", async (t) => {
  const { f, queue } = await runningTurn(t, { planState: BUILDING });
  await pausedQueueState(f.context, "Katia stopped Required-field validation.");
  assertQueued(f, await queue("Registers, part 2"), {
    position: 2, ahead: "Required-field validation", startsNow: false, paused: true, reason: "Katia stopped Required-field validation.",
    line: "Queued 2nd, after Required-field validation. The queue is paused: Katia stopped Required-field validation. Resume queue starts it."
  });
});

test("with nothing current or building, the queued plan starts at once: current and Building now, its first turn once this one ends", async (t) => {
  const { f, queue } = await runningTurn(t, { readyPlan: false });
  assertQueued(f, await queue("Registers, part 2"), {
    position: 1, ahead: null, startsNow: true, paused: false, reason: "", line: "Queued: Registers, part 2 starts now."
  });
  const plan = await readWorkPlan(f.context);
  assert.deepEqual([plan.title, plan.status], ["Registers, part 2", "active"]);
  assert.match(plan.progressText, /^# Progress\n\nQueued by owner at \d{4}-\d{2}-\d{2} \d{2}:\d{2} UTC\.\n/u);
  const { on, phase } = await readPlanState(f.context);
  assert.deepEqual({ on, phase }, BUILDING);
  assert.deepEqual((await queueList(f.context)).entries, [], "taken off the queue");
  assert.equal(f.sends.length, 1, "no turn starts beside the running one");
  // The turn that queued it ends: the queued plan's first turn, Senior's, starts.
  await f.service.afterTurn("session-1", end(f.state()), f.context);
  assert.equal(f.sends.length, 2);
  assert.equal(f.sends[1].trigger, "follow-up:queued-start");
  assert.equal(f.sends[1].selection.modelId, f.assignments.senior.modelId);
  assert.deepEqual([f.state().stage, f.state().status, f.state().messageId === asked.messageId], ["queued-start", "working", false]);
  assert.ok(noticeTexts(f).includes("Starting the next queued plan: Registers, part 2 (queued by owner)."), noticeTexts(f).join("\n"));
});

test("a plan the person pauses during the turn that queued it waits for their Resume: its first turn doesn't start", async (t) => {
  const { f, queue } = await runningTurn(t, { readyPlan: false });
  assert.equal((await queue("Registers, part 2")).queued.startsNow, true);
  const queueing = f.state();
  await f.service.send("session-1", { messageId: "pause-1", message: "Pause", planAction: "pause", submissionKind: "send" },
    { ...f.context, vibe64User: ANA });
  assert.equal((await readPlanState(f.context)).on, false);
  await f.service.afterTurn("session-1", end(queueing), f.context);
  assert.equal(f.sends.length, 1, "nothing was delivered");
  assert.equal((await readWorkPlan(f.context)).title, "Registers, part 2");
  assert.equal((await readPlanState(f.context)).on, false, "the plan stays paused");
  assert.ok(!noticeTexts(f).some((text) => text.startsWith("Starting the next queued plan")), noticeTexts(f).join("\n"));
});

test("plans a hand archive left queued wait for Resume queue: queueing another starts none of them", async (t) => {
  const { f, queue } = await runningTurn(t);
  await queuePlanEntry(f.context, { text: queuedText("Registers, part 2"), queuedBy: KATIA });
  // The person archives the current plan by hand, which leaves the queue as it is.
  const current = await readWorkPlan(f.context);
  await manageWorkPlan(f.context, { operation: "archive", expectedRevision: current.revision,
    expectedProgressRevision: current.progressRevision || "" }, "user");
  assertQueued(f, await queue("Registers, part 3"), {
    position: 2, ahead: "Registers, part 2", startsNow: false, paused: false, reason: "",
    line: "Queued 2nd, after Registers, part 2."
  });
  assert.equal(await readWorkPlan(f.context), null, "nothing became current");
  assert.deepEqual((await queueList(f.context)).entries.map((entry) => entry.title), ["Registers, part 2", "Registers, part 3"]);
  assert.equal(f.sends.length, 1);
});

// The owner, 22 Dec 2026: a level is only a choice of model, so Junior's turn queues a plan as Senior's does, also one
// that only answers.
for (const [name, decision] of [
  ["Junior's turn", { mode: "junior" }],
  ["Senior's turn that only answers", { mode: "senior" }]
]) {
  test(`${name} queues a plan as Senior's does`, async (t) => {
    const { f, queue } = await runningTurn(t, { decision, planState: BUILDING });
    assertQueued(f, await queue("Registers, part 2"), {
      position: 2, ahead: "Required-field validation", startsNow: false, paused: false, reason: "",
      line: "Queued 2nd, after Required-field validation."
    });
    assert.deepEqual((await queueList(f.context)).entries.map((entry) => entry.title), ["Registers, part 2"]);
  });
}

for (const [name, turnMetadata, code] of [
  ["another session's message", { projectMessage: { sourceProject: "fixture", sourceSession: "2026-12-01_00-23-54" } },
    "vibe64_assistant_plan_queue_project_message"],
  ["Colleague's message", { orchestrator: "colleague" }, "vibe64_assistant_plan_queue_colleague"]
]) {
  test(`a turn that answers ${name} queues no plan, even on Senior`, async (t) => {
    const { f, queue } = await runningTurn(t, { planState: BUILDING });
    const state = f.state();
    f.metadata.assistant_routing_request = JSON.stringify({ ...state, input: { ...state.input, turnMetadata } });
    await assert.rejects(queue("Registers, part 2"), (error) => {
      assert.equal(error.code, code);
      assert.match(error.message, /queues a plan.*nothing changed\. Say the plan was not queued\.$/u);
      return true;
    });
    assert.deepEqual((await queueList(f.context)).entries, []);
  });
}

// Only the running request's own native turn queues a plan: a stopped, finished or unsent request, another message's or
// turn's id and a native turn that is not running are each refused, and the queue stays as it was.
test("a turn that is not the running request's own native turn queues no plan, and the queue stays empty", async (t) => {
  const { f, queue } = await runningTurn(t, { planState: BUILDING });
  const state = f.state();
  const saved = f.metadata.assistant_routing_request;
  const inactive = { code: "vibe64_assistant_plan_queue_turn_inactive", message: "Only the running request's turn queues a plan: nothing changed." };
  const direct = (ids = {}) => f.service.queuePlan("session-1", { messageId: state.messageId, turnId: state.turnId,
    text: queuedText("Registers, part 2"), ...ids }, f.context);
  for (const [name, change] of [["stopped", { stopped: true }], ["ended", { status: "complete" }], ["not accepted", { delivery: "uncertain" }]]) {
    f.metadata.assistant_routing_request = JSON.stringify({ ...state, ...change });
    await assert.rejects(queue("Registers, part 2"), inactive, `a request that is ${name}`);
  }
  f.metadata.assistant_routing_request = saved;
  f.turnRuns();
  await assert.rejects(direct({ messageId: "another-message" }), inactive, "another message's id");
  await assert.rejects(direct({ turnId: "another-turn" }), inactive, "another turn's id");
  f.turnIdle();
  await assert.rejects(direct(), inactive, "a native turn that is not running");
  f.agent.sessionState = async () => ({ turn: { active: true, id: "another-turn" } });
  await assert.rejects(direct(), inactive, "a native turn that is another one");
  assert.deepEqual((await queueList(f.context)).entries, []);
  assert.ok(!noticeTexts(f).some((line) => line.startsWith("Queued")));
  f.turnRuns();
  assert.equal((await direct()).ok, true, "the running turn itself still queues it");
});

for (const [name, change] of [
  ["Deslop the person typed on its own", { task: "deslop" }],
  ["the UI pass the person typed on its own", { task: "ui-pass" }],
  ["the plan's Review and Deslop", { stage: "review", planReview: true }],
  ["a repair chat", { mode: "fix", resolvedMode: "fix" }]
]) {
  test(`a turn that runs ${name} queues no plan`, async (t) => {
    const { f, queue } = await runningTurn(t, { planState: BUILDING });
    f.metadata.assistant_routing_request = JSON.stringify({ ...f.state(), ...change });
    await assert.rejects(queue("Registers, part 2"), (error) => {
      assert.equal(error.code, "vibe64_assistant_plan_queue_task");
      assert.match(error.message, /queue no plan: nothing changed\.$/u);
      return true;
    });
    assert.deepEqual((await queueList(f.context)).entries, []);
    assert.ok(!noticeTexts(f).some((line) => line.startsWith("Queued")));
  });
}

test("Resume queue in a temporary chat is refused, saying only Main chat's queue is resumed, and the queue is not changed", async (t) => {
  const f = await fixture(t, { mode: "senior" }, { readyPlan: false, allowAuto: false });
  await queuePlanEntry(f.context, { text: queuedText("Registers, part 2"), queuedBy: KATIA });
  await assert.rejects(f.service.resumeQueue("session-1", f.context), (error) => {
    assert.equal(error.code, "vibe64_assistant_plan_queue_resume_main_chat_only");
    assert.match(error.message, /^Only Main chat's queue is resumed: nothing changed\. /u);
    return true;
  });
  const { entries, paused } = await queueList(f.context);
  assert.deepEqual([entries.map((entry) => entry.title), paused], [["Registers, part 2"], false]);
  assert.equal(await readWorkPlan(f.context), null, "nothing started");
});

test("plan queue refuses a field it does not read and a missing text, changing nothing", async (t) => {
  const { f, plan } = await runningTurn(t, { planState: BUILDING });
  await assert.rejects(plan({ operation: "queue", text: queuedText("Registers, part 2"), archiveCurrent: true }), {
    code: "vibe64_command_input_unread",
    message: "plan queue does not read archiveCurrent: nothing changed. It takes text, session."
  });
  await assert.rejects(plan({ operation: "queue" }), {
    code: "vibe64_command_input_missing",
    message: "plan queue needs text: nothing changed. It takes text, session."
  });
  assert.deepEqual((await queueList(f.context)).entries, []);
  assert.ok(!noticeTexts(f).some((text) => text.startsWith("Queued")));
});

// A queued plan passes the checks plan new runs on the AI's plan: it was built and proven nowhere yet, so no item is
// ticked and no Checked line claims a pass. A pass's plan queues like any other (24 Dec 2026: its files are its ledger's).
const unbuilt = (item, extra = "") => `# Registers, part 2\n\nWhat it does.\n${extra}\n${item}\n  Depends on: none\n  Tests: \`tests/server/a.test.js\`\n`;
for (const [name, text, code, words] of [
  ["an item ticked proven", unbuilt("- [x] 1. First part"), "vibe64_work_plan_tick_unproven", /item 1, “1\. First part” is ticked/u],
  ["an item ticked built", unbuilt("- [~] 1. First part"), "vibe64_work_plan_tick_unproven", /item 1, “1\. First part” is ticked/u],
  ["a Checked line", unbuilt("- [ ] 1. First part\n  Checked: npm test passed"), "vibe64_work_plan_check_unrecorded", /Item 1 /u],
  ["a by-hand Checked line", unbuilt("- [ ] 1. First part\n  Checked: by hand — looked at the form"), "vibe64_work_plan_check_unrecorded", /Item 1 /u]
]) {
  test(`a plan with ${name} is not queued, as plan new refuses it, and nothing changes`, async (t) => {
    const { f, plan } = await runningTurn(t, { planState: BUILDING });
    await assert.rejects(plan({ operation: "queue", text }), (error) => {
      assert.equal(error.code, code);
      assert.match(error.message, words);
      assert.match(error.message, /Nothing (changed|was queued)\./u);
      return true;
    });
    assert.deepEqual((await queueList(f.context)).entries, []);
    assert.ok(!noticeTexts(f).some((line) => line.startsWith("Queued")));
  });
}

test("in local Studio, with nobody signed in, the plan is queued as its local owner and starts as nobody's request", async (t) => {
  // The standalone editor: no sign-in, so the request with no person is its owner's (actsAsWorkspaceOwner).
  configureEditor(path.join(os.tmpdir(), "plan-queue-command-standalone"), { standalone: true });
  const { f, queue } = await runningTurn(t, { readyPlan: false, person: null });
  assert.equal(f.state().submittedBy ?? null, null, "local Studio's request names no person");
  const local = currentActorUser();
  const name = local.displayName || local.username;
  assertQueued(f, await queue("Registers, part 2"), {
    position: 1, ahead: null, startsNow: true, paused: false, reason: "", line: "Queued: Registers, part 2 starts now."
  });
  const { progressText } = await readWorkPlan(f.context);
  assert.ok(progressText.startsWith(`# Progress\n\nQueued by ${name} at `), progressText);
  await f.service.afterTurn("session-1", end(f.state()), f.context);
  assert.equal(f.sends[1].trigger, "follow-up:queued-start");
  assert.equal(f.state().stage, "queued-start");
  assert.equal(f.state().submittedBy, null, "its turns act as local Studio's own, as the person's own requests there do");
  assert.ok(noticeTexts(f).includes(`Starting the next queued plan: Registers, part 2 (queued by ${name}).`), noticeTexts(f).join("\n"));
});

test("on a host with people, a request with no person queues nothing: nobody is not the owner there", async (t) => {
  configureEditor(path.join(os.tmpdir(), "plan-queue-command-hosted"), { standalone: false });
  // Such a request waits for the owner's approval before it runs: nobody's message is not the owner's there.
  await assert.rejects(runningTurn(t, { planState: BUILDING, person: null }), { code: "vibe64_main_chat_approval_required" });
  // A running turn whose recorded request names no person (and whose call carries none) still queues nothing.
  const { f, queue } = await runningTurn(t, { planState: BUILDING });
  f.metadata.assistant_routing_request = JSON.stringify({ ...f.state(), submittedBy: null });
  f.context.vibe64User = null;
  assert.equal(f.state().submittedBy ?? null, null, "the request names no person");
  await assert.rejects(queue("Registers, part 2"), {
    code: "vibe64_plan_queue_owner_only",
    message: "Only the owner can queue plans in session-1: a queued plan starts work there without the owner's approval, " +
      "so nothing changed. Say the plan was not queued."
  });
  assert.deepEqual((await queueList(f.context)).entries, []);
  assert.ok(!noticeTexts(f).some((line) => line.startsWith("Queued")));
});

test("a member's plan queue in this session is refused when queued, as across sessions: only the owner starts work here", async (t) => {
  t.after(registerWorkspaceTeamReader(async () => ({ available: true, ownerName: "Kim", memberCount: 1 })));
  const { f, queue } = await runningTurn(t, { planState: BUILDING });
  f.metadata.assistant_routing_request = JSON.stringify({ ...f.state(), submittedBy: MEMBER });
  await assert.rejects(queue("Registers, part 2"), {
    code: "vibe64_plan_queue_owner_only",
    message: "Only Kim can queue plans in session-1: a queued plan starts work there without Kim's approval, so nothing " +
      "changed. Say the plan was not queued."
  });
  assert.deepEqual((await queueList(f.context)).entries, []);
  assert.ok(!noticeTexts(f).some((line) => line.startsWith("Queued")));
});
