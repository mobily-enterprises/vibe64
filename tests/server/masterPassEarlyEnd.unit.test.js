import assert from "node:assert/strict";
import test from "node:test";
import { createAssistantRoutingPlanFinish } from "../../packages/vibe64-terminals/src/server/assistantRoutingPlanFinish.js";
import { createAssistantRoutingRecords } from "../../packages/vibe64-terminals/src/server/assistantRoutingRecords.js";
import { masterPassFinishId, recordMasterPass } from "../../packages/vibe64-terminals/src/server/masterPassRecord.js";

// The owner's rule: "Interrupting a master pass has the duty of saving the pass, so that whatever was done is still
// logged in the individual passes." However a Master pass request ends (stopped, failed, its plan archived unfinished,
// replaced by a new request, or finished), Genesis records what it did in its passes, once, only from the Master pass's
// own run log; a failure says so in the chat with Retry.

const REQUEST = "Master pass the whole app.";

function recorder({ run = { state: "running", request: REQUEST }, record } = {}) {
  const finishes = new Map();
  const recorded = [];
  const dependencies = {
    readFinish: async (id) => finishes.get(id) || null,
    writeFinish: async (id, finish) => { finishes.set(id, finish); },
    inspectRun: async () => run,
    record: record || (async (request) => {
      recorded.push(request);
      return { recorded: ["review", "test-pass"], commit: "a".repeat(40) };
    })
  };
  return { dependencies, finishes, recorded };
}

test("an ended Master pass is recorded once, from its own run log, at the commit each settled pass had seen", async () => {
  const r = recorder();
  const first = await recordMasterPass(r.dependencies, { messageId: "m1", request: REQUEST });
  assert.deepEqual(first, { recorded: ["review", "test-pass"], commit: "a".repeat(40) });
  assert.deepEqual(r.recorded, [REQUEST]);
  assert.deepEqual(r.finishes.get(masterPassFinishId("m1")), first);
  const again = await recordMasterPass(r.dependencies, { messageId: "m1", request: REQUEST });
  assert.equal(again.again, true);
  assert.deepEqual(r.recorded, [REQUEST], "never recorded twice");
});

test("a missing run log, or another Master pass's, records nothing and says why", async () => {
  const none = recorder({ run: { state: "none" } });
  const refusedNone = await recordMasterPass(none.dependencies, { messageId: "m1", request: REQUEST });
  assert.match(refusedNone.refused, /logged no run/u);
  assert.deepEqual(none.recorded, []);
  const other = recorder({ run: { state: "stopped", request: "Master pass (security) the whole app." } });
  const refusedOther = await recordMasterPass(other.dependencies, { messageId: "m2", request: REQUEST });
  assert.match(refusedOther.refused, /another Master pass's/u);
  assert.deepEqual(other.recorded, []);
});

test("a failed record is kept with its error, and recording again records it", async () => {
  let fail = true;
  const r = recorder({ record: async () => {
    if (fail) throw new Error("Genesis could not commit the record.");
    return { recorded: ["review"], commit: "b".repeat(40) };
  } });
  const failed = await recordMasterPass(r.dependencies, { messageId: "m1", request: REQUEST });
  assert.equal(failed.error, "Genesis could not commit the record.");
  fail = false;
  const retried = await recordMasterPass(r.dependencies, { messageId: "m1", request: REQUEST });
  assert.deepEqual(retried.recorded, ["review"]);
});

function routing({ finishMasterPass }) {
  const notices = [];
  const ended = [];
  const records = createAssistantRoutingRecords({
    routingState: { timings: new Map(), cancelling: new Set(), stopping: new Set() },
    agent: {},
    publish: async () => {},
    listPasses: async () => ({ passes: [] }),
    onMasterPassEnded: async (context, state) => ended.push(state)
  });
  const planFinish = createAssistantRoutingPlanFinish({
    records, publish: async () => {}, onPlanCompleted: () => "", finishPlanPass: async () => null, finishMasterPass,
    logger: { warn: () => {} }
  });
  const context = {
    session: { sessionId: "s1" },
    runtime: { stateRoot: "/state", store: {
      writeMetadataValue: async () => ({ revision: 1 }),
      readMetadataValue: async () => "",
      writeConversationSystemMessage: async (_scope, notice) => { notices.push(notice.text); return null; }
    } }
  };
  return { records, planFinish, context, notices, ended };
}

const masterPass = (extra = {}) => ({ messageId: "m1", task: "master-pass", status: "complete", input: { message: REQUEST }, ...extra });

test("every way a Master pass request ends starts its record, and nothing else does", async () => {
  const w = routing({ finishMasterPass: async () => null });
  const ends = {
    stopped: masterPass({ stopped: true }),
    failed: masterPass({ error: "The turn failed." }),
    archived: masterPass({ planEnded: true }),
    replaced: masterPass({ messageId: "m2", replacedBy: "m3" }),
    finished: masterPass()
  };
  for (const state of Object.values(ends)) await w.records.save(w.context, state);
  assert.equal(w.ended.length, 5);
  await w.records.save(w.context, masterPass({ status: "working" }));
  await w.records.save(w.context, { ...masterPass(), task: "review" });
  assert.equal(w.ended.length, 5, "a working Master pass, or another request, records nothing");
});

test("the chat says what was recorded, once at a time, and a failure offers Retry", async () => {
  let calls = 0;
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const w = routing({ finishMasterPass: async (_context, input) => {
    calls += 1;
    assert.deepEqual(input, { messageId: "m1", request: REQUEST });
    await gate;
    return { recorded: ["review", "security-pass"], commit: "c".repeat(40) };
  } });
  const first = w.planFinish.masterPassEnded(w.context, masterPass({ stopped: true }));
  assert.equal(await w.planFinish.masterPassEnded(w.context, masterPass({ stopped: true })), null, "one record at a time");
  release();
  await first;
  assert.equal(calls, 1);
  assert.match(w.notices[0], /^Master pass stopped: Genesis recorded review, security-pass, each at the commit it had seen through/u);

  const failing = routing({ finishMasterPass: async () => ({ recorded: [], commit: null, error: "Genesis failed." }) });
  await failing.planFinish.masterPassEnded(failing.context, masterPass());
  assert.match(failing.notices[0], /could not record what it did in its passes: Genesis failed\. \[Retry\]\(#vibe64-master-pass-record-retry\)/u);
});

test("Retry is refused when the session's request is no ended Master pass", async () => {
  const w = routing({ finishMasterPass: async () => ({ recorded: [], commit: null }) });
  await assert.rejects(w.planFinish.retryMasterPassRecord(w.context), { code: "vibe64_master_pass_record_none" });
});
