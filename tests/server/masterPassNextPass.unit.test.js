import assert from "node:assert/strict";
import { access } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { fixture, publishPlanFixture } from "../fixtures/assistantRouting.js";
import { completePlan, finish, noticeTexts, planWith, startPlan, tickItems } from "../fixtures/assistantPlanFlow.js";
import { planDirectory, readWorkPlan } from "../../packages/vibe64-terminals/src/server/assistantWorkPlan.js";
import { runningMasterPass } from "../../packages/vibe64-terminals/src/server/masterPassRecord.js";
import { nextMasterPass } from "../../packages/vibe64-terminals/src/server/masterPassNextPass.js";
import { eventually } from "./eventually.js";

// The owner, 24 Dec 2026: "When a pass of a Master pass finishes (its ledger all ticked, its fixes proven, its Review
// and Deslop done, saved and recorded), the Master pass's next pass starts by itself, with no message from the person
// or the operator." Live sessions went idle after each pass: the person had typed "start the next pass", an ordinary
// request, so the pass's plan completed, was saved and its pass recorded, and nothing started the next one until
// someone typed it again. A fake Master pass of two passes, Review then the Test pass, as Genesis's run status (`inspect
// run`) shows it; the Review's plan finishes in the person's own request.

const MASTER_PASS = "Master pass the whole app.";
const NEXT_LINE = "Starting the Master pass's next pass: Test pass.";
const at = "2026-12-24T01:00:00.000Z";
/** Genesis's Master pass run status, with each pass's state in its order. */
const runStatus = (states, state = "running") => ({
  schema: "genesis.pass-run.v1", run: "master-pass", request: MASTER_PASS, startedAt: at, state,
  passes: [["review", "Review"], ["test-pass", "Test pass"]].map(([id, title], index) => ({ id, title, state: states[index] }))
});
const message = (messageId, text) => ({ messageId, message: text, submissionKind: "send" });

/**
 * A session whose Master pass runs in Genesis while the person's own request ("Start the next pass.") builds the
 * Review's plan, which the passing final check finishes: its archive records the Review (item 8's `passes done <pass>
 * --commit`) and automatic save saves it. `status` is the Master pass's run status as the save ends; `save` the save.
 */
async function reviewPlanOfMasterPass(t, { status = runStatus(["settled", "to-do"]), save = async () => "Saved." } = {}) {
  const saves = [];
  const recorded = [];
  const asked = [];
  const f = await fixture(t, { mode: "senior" }, { readyPlan: false, source: true,
    onPlanCompleted: async () => { saves.push("saved"); return save(); },
    finishPlanPass: async (_context, archivedPlan) => { recorded.push(archivedPlan.id); return { recorded: ["review"], commit: "c".repeat(40) }; },
    inspectMasterPass: async (context) => { asked.push(context.session.sessionId); return typeof status === "function" ? status() : status; } });
  await f.service.send("session-1", message("person-1", "Start the next pass."), f.context);
  assert.equal(runningMasterPass(f.state()), false, "the person's request is no Master pass request");
  await publishPlanFixture(f.context, planWith());
  await startPlan(f);
  await f.source.commit("Required-name validation");
  await finish(f, "handoff");
  await tickItems(f);
  await completePlan(f);
  return { f, saves, recorded, asked };
}

test("the next pass is the first still to do once the finished passes are settled in a running Master pass", () => {
  const two = (states, state) => nextMasterPass(runStatus(states, state), ["review"]);
  assert.deepEqual(two(["settled", "to-do"]), { id: "test-pass", title: "Test pass" });
  assert.equal(two(["settled", "to-do"], "stopped"), null, "a stopped Master pass starts nothing");
  assert.equal(two(["settled", "to-do"], "finished"), null);
  assert.equal(two(["settled", "to-do"], "waiting-for-person"), null, "nor one that waits for the person");
  assert.equal(nextMasterPass({ state: "none" }, ["review"]), null, "nor a session with no Master pass logged");
  assert.equal(two(["running", "to-do"]), null, "a pass the Master pass has not settled is not recorded as it records it");
  assert.equal(two(["settled", "running"]), null, "nothing starts beside a pass still running");
  assert.equal(nextMasterPass(runStatus(["settled", "to-do"]), ["security-pass"]), null, "a pass the Master pass doesn't run");
  assert.equal(nextMasterPass(runStatus(["settled", "to-do"]), []), null, "a plan that recorded no pass");
  assert.equal(nextMasterPass(runStatus(["skipped", "settled"]), ["test-pass"]), null, "no pass left: the Master pass ends as today");
});

test("a pass of a Master pass finished, saved and recorded starts the Master pass's next pass with no message", async (t) => {
  const { f, saves, recorded } = await reviewPlanOfMasterPass(t);
  const sent = f.sends.length;
  await finish(f, "complete");
  await eventually(() => f.sends.length === sent + 1, "the next pass's turn starts by itself");
  assert.equal(await readWorkPlan(f.context), null, "the Review's plan is archived");
  assert.equal(recorded.length, 1, "its pass was recorded");
  assert.deepEqual(saves, ["saved"], "and saved, before the next pass started");
  const state = f.state();
  assert.notEqual(state.messageId, "person-1", "a request of Vibe64's own, no message of the person's");
  assert.deepEqual([state.task, state.input.message, runningMasterPass(state)], ["master-pass", MASTER_PASS, true],
    "the Master pass's own request goes on");
  assert.deepEqual(state.submittedBy, { role: "owner", username: "owner" }, "as the person whose request finished the pass");
  const next = f.sends.at(-1);
  assert.equal(next.input.genesisTask, "master-pass");
  assert.equal(next.input.displayMessage, "Start the Master pass's next pass: Test pass.");
  assert.match(next.input.message, /its next pass is Test pass/u);
  assert.equal(next.input.turnMetadata.assistantRouting.parentMessageId, state.messageId);
  assert.ok(noticeTexts(f).includes(NEXT_LINE), noticeTexts(f).join("\n"));
});

test("a stopped or paused Master pass, a failed save and the last pass start nothing", async (t) => {
  const cases = [
    ["stopped", { status: runStatus(["settled", "to-do"], "stopped") }],
    ["paused for the person", { status: runStatus(["settled", "to-do"], "waiting-for-person") }],
    ["failed save", { save: async () => { throw new Error("the remote refused the push"); } }],
    ["last pass", { status: runStatus(["settled", "settled"]) }]
  ];
  for (const [label, options] of cases) {
    await t.test(label, async (t) => {
      const { f, saves } = await reviewPlanOfMasterPass(t, options);
      const sent = f.sends.length;
      await finish(f, "complete");
      await eventually(() => saves.length === 1, "the finished plan's save ran");
      assert.equal(await readWorkPlan(f.context), null, "the Review's plan is archived");
      assert.equal(f.sends.length, sent, "nothing started");
      assert.equal(f.state().messageId, "person-1", "the person's request is the chat's last");
      assert.ok(!noticeTexts(f).includes(NEXT_LINE));
    });
  }
});

test("a request of the person's under way as the pass is saved: the next pass starts once that request ends", async (t) => {
  let f;
  const { f: session } = await reviewPlanOfMasterPass(t, {
    // The person asks something while the finished plan is being saved: their request's turn runs as the save ends.
    save: async () => {
      await f.service.send("session-1", message("person-2", "What did the Review find?"), f.context);
      const turnId = f.state().turnId;
      f.agent.sessionState = async () => ({ turn: { active: true, id: turnId } });
      return "Saved.";
    }
  });
  f = session;
  const sent = f.sends.length;
  await finish(f, "complete");
  await eventually(() => f.state().messageId === "person-2" && f.sends.length === sent + 1, "the person's message was sent");
  assert.equal(runningMasterPass(f.state()), false, "nothing started beside the person's request");
  assert.ok(!noticeTexts(f).includes(NEXT_LINE));
  f.agent.sessionState = async () => ({ turn: { active: false } });
  await finish(f, "complete", { involved: false });
  await eventually(() => f.sends.length === sent + 2, "the next pass starts as the person's request ends");
  assert.deepEqual([f.state().task, runningMasterPass(f.state())], ["master-pass", true]);
  assert.equal(f.sends.at(-1).input.displayMessage, "Start the Master pass's next pass: Test pass.");
  assert.ok(noticeTexts(f).includes(NEXT_LINE), noticeTexts(f).join("\n"));
});

test("a Master pass's next pass that could not start says so in the chat and stays owed for the next turn end", async (t) => {
  let broken = false;
  const { f, saves } = await reviewPlanOfMasterPass(t, {
    status: () => {
      if (broken) throw new Error("Genesis did not answer in time.");
      return runStatus(["settled", "to-do"]);
    }
  });
  const sent = f.sends.length;
  broken = true;
  await finish(f, "complete");
  await eventually(() => saves.length === 1 && noticeTexts(f).some((text) => /could not start/u.test(text)),
    "the chat says the next pass did not start");
  assert.ok(noticeTexts(f).includes(
    "The Master pass's next pass could not start: Genesis did not answer in time. It is tried again when the next turn ends."
  ), noticeTexts(f).join("\n"));
  assert.equal(f.sends.length, sent, "nothing started");
  await access(path.join(planDirectory(f.context), "master-pass-next.json"));
});
