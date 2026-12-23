import assert from "node:assert/strict";
import test from "node:test";
import { fixture, planCommands } from "../fixtures/assistantRouting.js";
import { end, finish, noticeTexts } from "../fixtures/assistantPlanFlow.js";
import { queueList, readWorkPlan } from "../../packages/vibe64-terminals/src/server/assistantWorkPlan.js";
import { runningMasterPass } from "../../packages/vibe64-terminals/src/server/masterPassRecord.js";
import { eventually } from "./eventually.js";

// A Master pass review, 23 Dec 2026 (F4): a Master pass turn acts on plans as Senior, so it may queue a
// plan; one queued while nothing was current became the turn's queued start at once, and that turn's end ended the
// request with it (continueQueuedStart's endWithPlan), ending the whole Master pass mid-run. A running Master pass ends
// only when Genesis's Master pass reports its end or the person stops it: a plan queued during it waits in the queue
// behind it, and starts once it ends.

const MASTER_PASS = "Master pass the whole app.";
const queuedText = (title) => `# ${title}\n\nWhat it does.\n\n- [ ] 1. First part\n  Depends on: none\n  Tests: \`tests/server/a.test.js\`\n`;

/** A running Master pass, nothing current and an empty queue; its ends are counted (masterPassRecord.js). */
async function runningMasterPassTurn(t) {
  const ended = [];
  const f = await fixture(t, { mode: "senior" }, { readyPlan: false, finishMasterPass: async (_context, masterPass) => {
    ended.push(masterPass);
    return { recorded: [], commit: null };
  } });
  await f.service.send("session-1", { messageId: "master-1", message: MASTER_PASS, genesisTask: "master-pass", submissionKind: "send" }, f.context);
  assert.deepEqual([f.state().status, f.state().delivery, runningMasterPass(f.state())], ["working", "accepted", true]);
  const { plan } = await planCommands(f);
  return { f, ended, plan };
}

test("a plan a Master pass turn queues with nothing current waits behind the Master pass, which that turn's end never ends", async (t) => {
  const { f, ended, plan } = await runningMasterPassTurn(t);
  const answer = await plan({ operation: "queue", text: queuedText("Registers, part 2") });
  assert.equal(answer.queued.startsNow, false, "it doesn't start beside the Master pass");
  assert.equal(answer.line, "Queued 1st. It waits for the Master pass to end.");
  assert.ok(noticeTexts(f).includes(answer.line), noticeTexts(f).join("\n"));
  assert.equal(f.state().queuedStart, undefined, "the Master pass's request never becomes the queued plan's start");
  // The turn reports continue and ends, completed: the Master pass's own next turn follows.
  await finish(f, "continue", { involved: false });
  assert.equal(runningMasterPass(f.state()), true, "the Master pass still runs");
  assert.equal(f.state().messageId, "master-1");
  assert.deepEqual(ended, [], "nothing ended it, so nothing recorded it");
  assert.equal(await readWorkPlan(f.context), null, "the queued plan is not current");
  assert.deepEqual((await queueList(f.context)).entries.map((entry) => entry.title), ["Registers, part 2"], "it waits in the queue");
  assert.equal((await queueList(f.context)).paused, false, "the queue is not paused: it only waits");
  assert.equal(f.sends.length, 2, "only the Master pass's next turn started");
  assert.notEqual(f.sends[1].trigger, "follow-up:queued-start", "never the queued plan's");
});

test("once the Master pass reports its end, the plan queued during it starts", async (t) => {
  const { f, ended, plan } = await runningMasterPassTurn(t);
  await plan({ operation: "queue", text: queuedText("Registers, part 2") });
  await finish(f, "complete", { involved: false });
  assert.equal(runningMasterPass(f.state()) && f.state().messageId === "master-1", false, "the Master pass ended");
  await eventually(() => f.sends.length === 2, "the queued plan's first turn starts once the Master pass ended");
  assert.equal(ended.length, 1, "recorded once");
  assert.equal(f.sends[1].trigger, "follow-up:queued-start");
  assert.equal((await readWorkPlan(f.context)).title, "Registers, part 2", "the queued plan is current");
  assert.deepEqual((await queueList(f.context)).entries, [], "taken off the queue");
});

test("a stopped Master pass starts nothing queued during it: the queue pauses, saying why", async (t) => {
  const { f, ended, plan } = await runningMasterPassTurn(t);
  await plan({ operation: "queue", text: queuedText("Registers, part 2") });
  const running = f.state();
  await f.service.stop("session-1", f.context);
  await f.service.afterTurn("session-1", end(running, "interrupted"), f.context);
  assert.deepEqual([f.state().status, f.state().stopped], ["complete", true], "Stop ended the Master pass");
  await eventually(async () => (await queueList(f.context)).paused, "the queue pauses");
  assert.match((await queueList(f.context)).reason, /^The Master pass ended before it finished/u);
  assert.equal(ended.length, 1, "recorded once");
  assert.equal(f.sends.length, 1, "nothing queued started");
  assert.equal(await readWorkPlan(f.context), null);
});

// A Review reread, 23 Dec 2026: the Master pass's hold skipped startNext, the only place that writes "Queued plans
// start in the main chat only.", so a temporary chat's plan said it waited for the Master pass to end, which never
// starts it. A temporary chat's queue never starts, whatever a Master pass does.
test("a plan queued in a temporary chat during a Master pass says queued plans start in the main chat only", async (t) => {
  const f = await fixture(t, { mode: "senior" }, { readyPlan: false, allowAuto: false });
  await f.service.send("session-1", { messageId: "master-1", message: MASTER_PASS, genesisTask: "master-pass", submissionKind: "send" }, f.context);
  assert.equal(runningMasterPass(f.state()), true, "the Master pass runs in the temporary chat");
  const { plan } = await planCommands(f);
  const answer = await plan({ operation: "queue", text: queuedText("Registers, part 2") });
  assert.equal(answer.queued.startsNow, false);
  assert.doesNotMatch(answer.line, /Master pass/u, "it never waits for the Master pass, whose end wouldn't start it");
  assert.ok(noticeTexts(f).includes("Queued plans start in the main chat only."), noticeTexts(f).join("\n"));
  assert.equal(f.state().queuedStart, undefined);
  assert.deepEqual((await queueList(f.context)).entries.map((entry) => entry.title), ["Registers, part 2"], "it stays queued");
});
