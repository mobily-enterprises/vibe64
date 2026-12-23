import assert from "node:assert/strict";
import test from "node:test";
import { fixture, publishPlanFixture, reportOutcome } from "../fixtures/assistantRouting.js";
import { completePlan, end, finish, planWith, startPlan, tickItems } from "../fixtures/assistantPlanFlow.js";
import { readPlanState, readWorkPlan, writePlanState } from "../../packages/vibe64-terminals/src/server/assistantWorkPlan.js";
import { runningMasterPass } from "../../packages/vibe64-terminals/src/server/masterPassRecord.js";

// A Master pass review, 23 Dec 2026 (F3): the Master pass's routing (assistantRoutingContinue.js's
// carryMasterPass, assistantRoutingPlanChecks.js's continueMasterPass and reportFailure, assistantRoutingRequests.js's
// waitInMasterPass and the Master pass branches of assistantRoutingOutcomes.js) had no server test. Through the real
// routing service: a Master pass's turn makes and builds its pass plan; a question, a refused message, a pass plan done
// and a failed final check's report each keep the one open Master pass request, which ends only when Genesis's Master
// pass reports its end or the person stops it.

const MASTER_PASS = "Master pass the whole app.";
const ASKED = "[1] Should a blank surname be refused too?\nPossible answers:\n- Yes\n- No";
const PERSONS_MESSAGE_FIRST = "[Vibe64: The person's message comes first: answer it or do what it asks, then carry on with the Master pass.]";
const message = (messageId, text, extra = {}) => ({ messageId, message: text, submissionKind: "send", ...extra });
const colleagueMessage = (messageId, text) => ({ ...message(messageId, text),
  turnMetadata: { source: "orchestrator", orchestrator: { client: "colleague", forPerson: "owner" } } });
// The host stopped at the first failing part.
const FAILED = { command: "npm test", counts: { passed: 2, failed: 1 }, exit: 1, runId: "c-8",
  parts: [{ label: "unit tests", command: "npm test", exit: 1, runId: "c-8", failedFiles: ["tests/form.test.js"],
    firstLines: ["✖ rejects a blank name"] }] };

/** A running Master pass whose turn made its pass plan (its one item built and proven) and started it; its saves and ends are counted. */
async function masterPassBuilding(t, options = {}) {
  const saves = [];
  const ended = [];
  const f = await fixture(t, { mode: "senior" }, { readyPlan: false, source: true, ...options,
    onPlanCompleted: async () => { saves.push("saved"); return "Saved."; },
    finishMasterPass: async (_context, masterPass) => { ended.push(masterPass); return { recorded: [], commit: null }; } });
  await f.service.send("session-1", message("master-1", MASTER_PASS, { genesisTask: "master-pass" }), f.context);
  assert.equal(f.state().task, "master-pass");
  await publishPlanFixture(f.context, planWith());
  await startPlan(f);
  return { f, saves, ended };
}

/** The request is still the one open Master pass, waiting for the person's reply. */
function assertMasterPassWaits(f, label) {
  const state = f.state();
  assert.deepEqual([state.messageId, state.status, state.awaitingAnswer, runningMasterPass(state)], ["master-1", "working", true, true], label);
}

test("a Master pass asks, refuses what isn't the person's own reply, carries on with that reply, and goes on to its next pass", async (t) => {
  const { f, saves, ended } = await masterPassBuilding(t);
  // 1. The AI asks the person: the plan waits for their answer, and the request stays the open Master pass.
  f.context.runtime.store.readConversationTail = async () => [{ user: { messageId: f.state().messageId, text: MASTER_PASS },
    messages: [{ role: "assistant", text: ASKED }] }];
  await f.service.afterTurn("session-1", end(f.state()), f.context);
  assertMasterPassWaits(f, "a question keeps it");
  assert.equal((await readPlanState(f.context)).waiting?.kind, "question");
  const sent = f.sends.length;

  // 2. A Colleague message and a reply with attachments are refused unsent; the Master pass waits on.
  await assert.rejects(f.service.send("session-1", colleagueMessage("colleague-1", "Yes."), f.context),
    { code: "vibe64_assistant_routing_master_pass_running", delivery: "not-sent" });
  await assert.rejects(f.service.send("session-1", message("attached-1", "Yes, see this.", { attachmentIds: ["upload-1"] }), f.context),
    { code: "vibe64_assistant_routing_attachments_master_pass", delivery: "not-sent" });
  assert.equal(f.sends.length, sent, "nothing was sent");
  assertMasterPassWaits(f, "refused messages leave it waiting");

  // 3. The person's reply carries it on: one turn, their words first, the steering answered, the plan's wait cleared.
  await f.service.send("session-1", message("answer-1", "Yes"), f.context);
  assert.equal(f.sends.length, sent + 1, "one follow-up");
  assert.ok(f.sends.at(-1).input.message.includes(`${PERSONS_MESSAGE_FIRST}\n\nYes\n\n`), f.sends.at(-1).input.message);
  const state = f.state();
  assert.deepEqual([state.messageId, state.status, state.delivery, state.awaitingAnswer], ["master-1", "working", "accepted", undefined]);
  const steering = state.steering.find((entry) => entry.messageId === "answer-1");
  assert.ok(steering, "the reply joined the Master pass");
  assert.equal(steering.unanswered, undefined, "the turn received it");
  assert.equal((await readPlanState(f.context)).waiting, undefined, "the plan's wait is cleared");

  // 4. The pass plan is built, reviewed and its final check passes: the Master pass's next turn starts by itself, and
  // nothing is saved before the Master pass ends.
  await f.source.commit("Required-name validation");
  await finish(f, "handoff");
  assert.equal(f.state().planReview, true, "its Review and Deslop");
  await tickItems(f);
  await completePlan(f);
  await finish(f, "complete");
  assert.equal(await readWorkPlan(f.context), null, "the pass plan is archived");
  const next = f.sends.at(-1);
  assert.equal(next.input.displayMessage, "Continue implementation.", "the Master pass's next turn");
  assert.equal(next.input.turnMetadata.assistantRouting.parentMessageId, "master-1", "a follow-up of the Master pass's own request");
  assert.deepEqual([f.state().messageId, f.state().status, runningMasterPass(f.state())], ["master-1", "working", true]);
  assert.deepEqual(saves, [], "nothing saved inside the Master pass");
  assert.deepEqual(ended, [], "the Master pass never ended");
});

test("a pass plan's failed final check gets a report turn of the Master pass, whose complete only makes it wait", async (t) => {
  const runner = { runWhole: async () => FAILED, runNamedFiles: async ({ runArgv }) => ({ command: runArgv.join(" "), counts: null,
    exit: 0, runId: "named-1", failedFiles: [] }) };
  const { f, saves, ended } = await masterPassBuilding(t, { checkRunner: runner });
  await f.source.commit("Required-name validation");
  await finish(f, "handoff");
  await tickItems(f);
  await completePlan(f);
  // The plan's one automatic fix was used before: the failure goes to the report turn.
  await writePlanState(f.context, { ...await readPlanState(f.context), automaticFix: "used" });
  await finish(f, "complete");
  const report = f.sends.at(-1);
  assert.equal(f.state().followup?.reportsCheck, true, "the report turn is marked");
  assert.match(report.input.message, /This turn is part of the running Master pass: report wait/u);
  assert.equal(report.input.turnMetadata.assistantRouting.parentMessageId, "master-1");
  assert.deepEqual([f.state().messageId, f.state().status, runningMasterPass(f.state())], ["master-1", "working", true]);
  // 5. The report turn reports complete anyway, which its message told it not to: the Master pass waits for the person.
  await reportOutcome(f, "complete", { progress: false });
  f.context.runtime.store.readConversationTail = async () => [{ user: { messageId: f.state().followup.messageId, text: "Why?" },
    messages: [{ role: "assistant", text: "The unit tests failed: a blank name is accepted." }] }];
  await f.service.afterTurn("session-1", end(f.state()), f.context);
  assertMasterPassWaits(f, "the report's complete is a wait");
  assert.deepEqual(saves, []);
  assert.deepEqual(ended, [], "the Master pass never ended");
});
