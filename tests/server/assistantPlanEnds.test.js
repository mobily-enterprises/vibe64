import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import test from "node:test";
import { silentLogger } from "@jskit-ai/kernel/server/runtime/logger";
import { configureStudioProjectContext } from "@local/vibe64-core/server/studioProjectContext";
import { createVibe64SessionStore } from "@local/vibe64-runtime/server/sessionStore";
import { fixture, planCommands, publishPlanFixture, reportOutcome } from "../fixtures/assistantRouting.js";
import { end, implement, implementAndReview, noticeTexts, planWith, tickPass } from "../fixtures/assistantPlanFlow.js";
import { terminalsServiceCollaborators } from "../fixtures/terminalsServiceCollaborators.js";
import { manageWorkPlan, readWorkPlan } from "../../packages/vibe64-terminals/src/server/assistantWorkPlan.js";
import { createService } from "../../packages/vibe64-terminals/src/server/service.js";
import { assistantNextStep } from "../../packages/vibe64-terminals/src/shared/assistantNextStep.js";

// The server configures the Studio project context before any feature reads it.
configureStudioProjectContext({ env: process.env });

// A request whose step belongs to a plan (a plan's pass, Senior's review of it, an implementation from it) can't outlive
// that plan. The owner's screen of 1 Dec: after Continue was refused at their plan's last pass they pressed Stop, then
// archived the plan, and the chat still said "Deslop paused. You stopped it. Continue carries it on", with Continue,
// for a pass of a plan that was gone. However the plan ends, the request waiting at its step ends too, with nothing
// left to continue, so the next step shows nothing for it, and a Continue of one an older release left never revives
// a step of a plan that is gone.

const idle = async () => ({ turn: { active: false } });
/** What the request's next step shows above the message box, read from the request alone, as with no plan. */
const nextStep = (request) => assistantNextStep({ request });

/** The request ended with its plan: complete, nothing to continue and nothing shown for it. */
function assertEnded(request, label) {
  assert.equal(request.status, "complete", `${label}: ${request.error}`);
  for (const field of ["followup", "outcome", "error", "awaitingAnswer", "resumeAt"]) {
    assert.equal(request[field], undefined, `${label}: no ${field} is left`);
  }
  assert.equal(nextStep(request), null, `${label}: the next step shows nothing for it`);
}

/** The person steers a question into the running turn, which answers it and ends without reporting: it waits. */
async function steeredAndEnded(f) {
  const { turnId } = f.state();
  f.agent.sessionState = async () => ({ turn: { active: true, id: turnId } });
  try {
    await f.service.send("session-1", { messageId: `steer-${f.sends.length}`, message: "Why did that change?", submissionKind: "steer" }, f.context);
  } finally {
    f.agent.sessionState = idle;
  }
  await f.service.afterTurn("session-1", end(f.state()), f.context);
  assert.equal(f.state().status, "waiting");
  assert.ok(f.state().followup);
}

/** Stop pauses the running step: it waits, stopped, for Continue. */
async function stopped(f) {
  const running = f.state();
  await f.service.stop("session-1", f.context);
  await f.service.afterTurn("session-1", end(running, "interrupted"), f.context);
  assert.deepEqual([f.state().status, f.state().stopped], ["waiting", true]);
}

/** The plan is archived the way an older release left it: by the person, with the request still waiting at its step. */
async function archivedUnderTheRequest(f) {
  const plan = await readWorkPlan(f.context);
  await manageWorkPlan(f.context, { operation: "archive", expectedRevision: plan.revision, expectedProgressRevision: plan.progressRevision || "" }, "user");
  assert.equal(await readWorkPlan(f.context), null);
}

// Each kind of step a plan's request can wait at, stopped or not.
const WAITING = {
  "a pass, stopped": async (f) => { await implementAndReview(f, ["Security pass: whole app", "Deslop: whole app"]); await stopped(f); },
  "a pass, after its turn ended without a confirmed outcome": async (f) => {
    await implementAndReview(f, ["Security pass: whole app", "Deslop: whole app"]);
    await tickPass(f);
    await reportOutcome(f, "complete", { involved: true });
    await steeredAndEnded(f);
  },
  "Senior's review of the plan, stopped": async (f) => { await implement(f, ["Deslop: whole app"]); await stopped(f); },
  "Senior's review of the plan, after its turn ended without a confirmed outcome": async (f) => {
    await implement(f, ["Deslop: whole app"]);
    await steeredAndEnded(f);
  },
  "Auto's implementation of the plan, stopped": async (f) => {
    await publishPlanFixture(f.context, planWith(["Deslop: whole app"]));
    // Implement plan: the request implements the plan at the revision the person approved.
    const { revision } = await readWorkPlan(f.context);
    await f.service.send("session-1", { messageId: "request-1", message: "Execute the plan", submissionKind: "send", planRevision: revision }, f.context);
    await stopped(f);
  }
};

for (const [label, waitAt] of Object.entries(WAITING)) {
  test(`Continue after the plan ended under ${label} ends that request, never refused and never reviving its step`, async (t) => {
    const f = await fixture(t, { mode: "auto" }, { readyPlan: false, source: true });
    await waitAt(f);
    assert.equal(f.state().planInvolved, true, "its step belongs to the plan");
    await archivedUnderTheRequest(f);
    const sent = f.sends.length;
    const answer = await f.service.send("session-1", { messageId: f.state().messageId, message: f.state().input.message, reviewAction: "retry" }, f.context);
    assert.equal(answer.ok, true);
    assert.equal(f.sends.length, sent, "nothing of the plan that is gone runs");
    assertEnded(f.state(), label);
  });
}

test("a request whose own turn archived its plan ends at that turn's end, with nothing to continue", async (t) => {
  const f = await fixture(t, { mode: "auto" }, { readyPlan: false, source: true });
  await implement(f, ["Deslop: whole app"]);
  // Senior's review archives the plan itself, as the person asked in a steer, so no outcome can be reported on it.
  const { plan, revisions } = await planCommands(f);
  await plan({ operation: "archive", ...await revisions() });
  assert.equal(await readWorkPlan(f.context), null);
  await f.service.afterTurn("session-1", end(f.state()), f.context);
  assertEnded(f.state(), "its own turn archived it");
  assert.equal(noticeTexts(f).some((text) => text.includes("can't run")), false);
});

/** The owner's request, as saved: the plan's last pass, Deslop, waiting for Continue, stopped or not. */
function savedRequest(plan, fields) {
  return {
    schemaVersion: 7, messageId: "request-1", input: { message: "Execute the plan" }, mode: "senior", resolvedMode: "senior",
    reason: "implementation", stage: "pass", workflow: true, review: false, planReview: true, planInvolved: true,
    pass: { id: "deslop", title: "Deslop", item: "Deslop: whole app", request: "Deslop the whole app." },
    steering: [{ messageId: "steer-1", text: "Why did the header change?" }], turnId: "turn-7", status: "waiting",
    delivery: "pending", workPlan: plan, afterPlan: { planAtAdmission: null },
    followup: { messageId: "followup-1", planRevision: plan.revision, messages: [], lastUserMessageId: "steer-1",
      displayMessage: "Deslop the whole app.", message: "Deslop the whole app." },
    ...fields
  };
}

test("the person's Archive plan ends the request waiting at one of its steps, stopped or not; another request stays as it was", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-plan-ends-"));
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
  const request = async () => JSON.parse(await store.readMetadataValue(sessionId, "assistant_routing_request"));
  const cases = {
    "stopped at its pass": { stopped: true },
    "waiting at its pass for Continue": { error: "The turn ended without a confirmed workflow outcome. Resume the retained stage to finish it." },
    "waiting at Senior's review of the plan": { stage: "review", pass: undefined, error: "The review turn interrupted. Resume when ready." }
  };
  for (const [label, fields] of Object.entries(cases)) {
    await publishPlanFixture(context, planWith(["Deslop: whole app"]));
    const plan = await readWorkPlan(context);
    await store.writeMetadataValue(sessionId, "assistant_routing_request", JSON.stringify(savedRequest(plan, fields)));
    assert.notEqual(nextStep(await request()), null, `${label}: it waits for Continue before the plan ends`);
    const archived = await service.archiveSessionWorkPlan(sessionId, { expectedRevision: plan.revision, expectedProgressRevision: plan.progressRevision || "" });
    assert.equal(archived.ok, true, archived.error);
    assertEnded(await request(), label);
  }
  // A request whose step is not the plan's (an answer that waits for the person) is the next message's to replace.
  await publishPlanFixture(context, planWith(["Deslop: whole app"]));
  const plan = await readWorkPlan(context);
  const answer = { schemaVersion: 7, messageId: "question-1", input: { message: "What does this do?" }, mode: "senior", resolvedMode: "senior",
    reason: "conversation", stage: null, workflow: false, status: "waiting", delivery: "accepted", steering: [], turnId: "turn-9",
    error: "Waiting for your answer. Reply in chat to continue.", awaitingAnswer: true };
  await store.writeMetadataValue(sessionId, "assistant_routing_request", JSON.stringify(answer));
  const archived = await service.archiveSessionWorkPlan(sessionId, { expectedRevision: plan.revision, expectedProgressRevision: plan.progressRevision || "" });
  assert.equal(archived.ok, true, archived.error);
  assert.deepEqual(await request(), answer);
});
