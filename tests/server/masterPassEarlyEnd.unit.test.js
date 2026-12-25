import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { vibe64Error } from "@local/vibe64-core/server/core";
import { createAssistantRoutingPlanFinish } from "../../packages/vibe64-terminals/src/server/assistantRoutingPlanFinish.js";
import { createAssistantRoutingRecords } from "../../packages/vibe64-terminals/src/server/assistantRoutingRecords.js";
import { masterPassFinishId, recordMasterPass } from "../../packages/vibe64-terminals/src/server/masterPassRecord.js";
import { sessionMasterPassRunning } from "../../packages/vibe64-terminals/src/server/serviceSessionRecords.js";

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

/**
 * The routing's plan finish over a stand-in store. `request`: the session's saved request, as Retry reads it;
 * `noticeFails`: the chat's line can't be written; `sessionRoot`: the session's folder, where an ended Master pass
 * looks for plans queued during it (none there: an empty queue starts nothing).
 */
function routing({ finishMasterPass, request = null, noticeFails = false, sessionRoot = null }) {
  const notices = [];
  const ended = [];
  const warnings = [];
  const records = createAssistantRoutingRecords({
    routingState: { timings: new Map(), cancelling: new Set(), stopping: new Set() },
    agent: {},
    publish: async () => {},
    listPasses: async () => ({ passes: [] }),
    onMasterPassEnded: async (context, state) => ended.push(state)
  });
  const planFinish = createAssistantRoutingPlanFinish({
    records, publish: async () => {}, onPlanCompleted: () => "", finishPlanPass: async () => null, finishMasterPass,
    logger: { warn: (_fields, message) => warnings.push(message) }
  });
  const context = {
    session: { sessionId: "s1" },
    runtime: { stateRoot: "/state", store: {
      ...(sessionRoot ? { paths: () => ({ sessionRoot, conversationsRoot: path.join(sessionRoot, "conversations") }) } : {}),
      writeMetadataValue: async () => ({ revision: 1 }),
      readMetadataValue: async (_sessionId, key) => (key === "assistant_routing_request" && request ? JSON.stringify(request) : ""),
      writeConversationSystemMessage: async (_scope, notice) => {
        if (noticeFails) throw new Error("The chat could not be written.");
        notices.push(notice.text);
        return null;
      }
    } }
  };
  return { records, planFinish, context, notices, ended, warnings };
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

// The session's request as it is saved: an ended Master pass, which Retry reads.
const savedMasterPass = () => ({ ...masterPass(), schemaVersion: 8, delivery: "accepted" });

test("a Retry whose record fails says why, never that it is being made now; one beside a record being made is refused as such", async () => {
  const failing = routing({ request: savedMasterPass(), finishMasterPass: async () => {
    throw new Error("The finish record could not be read.");
  } });
  await assert.rejects(failing.planFinish.retryMasterPassRecord(failing.context), (error) => {
    assert.equal(error.code, "vibe64_master_pass_record_failed");
    assert.match(error.message, /The finish record could not be read\./u);
    return true;
  });

  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const busy = routing({ request: savedMasterPass(), finishMasterPass: async () => {
    await gate;
    return { recorded: ["review"], commit: "d".repeat(40) };
  } });
  const first = busy.planFinish.masterPassEnded(busy.context, masterPass());
  await assert.rejects(busy.planFinish.retryMasterPassRecord(busy.context), { code: "vibe64_master_pass_record_running" });
  release();
  await first;
});

test("a Retry the record's own refusal stops keeps that refusal's code and status", async () => {
  const refusal = vibe64Error("Genesis refused: the pass record changed under it.", "genesis_record_conflict", { status: 409 });
  const refused = routing({ request: savedMasterPass(), finishMasterPass: async () => { throw refusal; } });
  await assert.rejects(refused.planFinish.retryMasterPassRecord(refused.context), (error) => {
    assert.equal(error.code, "genesis_record_conflict");
    assert.equal(error.status, 409);
    assert.match(error.message, /Genesis refused: the pass record changed under it\./u);
    return true;
  });
  const fault = routing({ request: savedMasterPass(), finishMasterPass: async () => { throw vibe64Error("It broke.", "genesis_down", { status: 503 }); } });
  await assert.rejects(fault.planFinish.retryMasterPassRecord(fault.context), { code: "vibe64_master_pass_record_failed", status: 500 });
});

test("a Retry whose record is made answers it, even when the chat's line about it can't be written", async (t) => {
  // A session folder of its own: since 3d4a21c2 an ended Master pass starts the plans queued during it, and without one
  // that look fails beside the warning this test is about.
  const sessionRoot = await mkdtemp(path.join(os.tmpdir(), "vibe64-master-pass-retry-notice-"));
  t.after(() => rm(sessionRoot, { force: true, recursive: true }));
  const w = routing({ request: savedMasterPass(), noticeFails: true, sessionRoot,
    finishMasterPass: async () => ({ recorded: ["review"], commit: "e".repeat(40) }) });
  const retried = await w.planFinish.retryMasterPassRecord(w.context);
  assert.deepEqual(retried.recorded, ["review"]);
  assert.match(retried.note, /^Master pass ended: Genesis recorded review/u);
  assert.deepEqual(w.warnings, ["An ended Master pass was recorded, but the chat could not say so."]);
});

test("a host that records no Master pass refuses its Retry as nothing to record", async () => {
  const w = routing({ request: savedMasterPass(), finishMasterPass: async () => null });
  await assert.rejects(w.planFinish.retryMasterPassRecord(w.context), { code: "vibe64_master_pass_record_none" });
});

// The owner, 22 Dec 2026: a Master pass's passes commit, and a Save or Update would rewrite their commit ids, so its
// pass plans save nothing and Vibe64 saves its work once, when the request ends: after Genesis's record (whose record
// commit the save keeps), with automatic save's own Update then Save (sessions' saveAfterCompletedPlan), and with the
// request already saved as ended, so Save's own Master pass refusal no longer applies.
test("every way a Master pass request ends saves its work once, after Genesis's record", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-master-pass-save-"));
  t.after(() => rm(root, { force: true, recursive: true }));
  for (const [name, state] of [
    ["finished", masterPass()],
    ["stopped", masterPass({ stopped: true })],
    ["failed", masterPass({ error: "The turn failed." })]
  ]) {
    const events = [];
    const planFinish = createAssistantRoutingPlanFinish({
      records: { writeNotice: async (_context, _state, notice) => { events.push(`notice ${notice.messageId.split(":")[0]}`); } },
      publish: async () => {},
      onPlanCompleted: (sessionId, details) => {
        events.push(`save ${sessionId} ${details.submittedBy.username}`);
        return "Saved automatically.";
      },
      finishPlanPass: async () => null,
      finishMasterPass: async () => {
        events.push("record");
        return { recorded: ["review"], commit: "d".repeat(40) };
      },
      logger: { warn: () => {} }
    });
    const sessionRoot = path.join(root, name);
    const context = {
      session: { sessionId: "s1", metadata: { assistant_routing: JSON.stringify({ mode: "auto", autoSave: true }) } },
      runtime: { stateRoot: "/state", store: {
        paths: () => ({ sessionRoot, conversationsRoot: path.join(sessionRoot, "conversations") }),
        listSessionConversations: async () => [],
        readMetadataValue: async () => JSON.stringify(state)
      } }
    };
    const ended = { ...state, submittedBy: { username: "developer" } };
    await planFinish.masterPassEnded(context, ended);
    assert.deepEqual(events, [
      "record",
      "notice assistant-master-pass-recorded",
      "notice assistant-finishing",
      "save s1 developer",
      "notice assistant-plan-saved"
    ], name);
  }
});

test("an ended Master pass saves nothing more when its kept record is answered again, or Automatically save changes is off", async () => {
  const saves = [];
  const make = (metadata, finish) => createAssistantRoutingPlanFinish({
    records: { writeNotice: async () => {} },
    publish: async () => {},
    onPlanCompleted: (sessionId) => { saves.push(sessionId); return "Saved automatically."; },
    finishPlanPass: async () => null,
    finishMasterPass: async () => finish,
    logger: { warn: () => {} }
  }).masterPassEnded({
    session: { sessionId: "s1", metadata },
    runtime: { stateRoot: "/state", store: { readMetadataValue: async () => "", listSessionConversations: async () => [] } }
  }, masterPass());
  // Every save of the ended request starts its end again, and its kept record is answered again: no second save.
  await make({ assistant_routing: JSON.stringify({ mode: "auto", autoSave: true }) }, { recorded: ["review"], commit: "d".repeat(40), again: true });
  await make({ assistant_routing: JSON.stringify({ mode: "auto", autoSave: false }) }, { recorded: ["review"], commit: "d".repeat(40) });
  assert.deepEqual(saves, []);
});

// Pass to pass inside a Master pass: each pass's turn makes and builds its own plan, its review completes it, and the
// request goes on to the next pass by itself, without the person's OK; it ends only when Genesis's Master pass reports
// its end. A completed plan the next plan new finds still current is archived by that new plan, with no question.
import { fixture, planCommands, planDocument, publishPlanFixture } from "../fixtures/assistantRouting.js";
import { completePlan, end, finish, planHistory } from "../fixtures/assistantPlanFlow.js";
import { readPlanState, readWorkPlan, writePlanState } from "../../packages/vibe64-terminals/src/server/assistantWorkPlan.js";
import { planWaiting } from "../../packages/vibe64-terminals/src/shared/planState.js";
import { automaticSaveWait } from "../../packages/vibe64-terminals/src/server/automaticSaveWait.js";

const passPlan = (title) => `Status: active\n# ${title}\n\n- [ ] Close the open route\n\n## Technical details\nGuard the route.\n`;
const provenPassPlan = (title) => passPlan(title)
  .replace("- [ ] Close the open route", "- [x] Close the open route\n  Checked: by hand — shown on screen only: checked it there");

test("inside a running Master pass, a pass plan completing leaves the request running, and the next pass's plan new is accepted", async (t) => {
  const f = await fixture(t, { mode: "senior" }, { readyPlan: false, source: true });
  await f.service.send("session-1", { messageId: "master-1", submissionKind: "send", genesisTask: "master-pass", message: REQUEST }, f.context);
  assert.deepEqual([f.state().task, f.state().reviewsPlan, f.state().stage], ["master-pass", true, "implementation"]);
  const { plan, revisions } = await planCommands(f);
  await plan({ operation: "new", text: passPlan("Security pass") });
  await plan({ operation: "write", ...await revisions(), text: provenPassPlan("Security pass") });
  await f.source.commit("Close the open route");
  await finish(f, "handoff");
  assert.deepEqual([f.state().stage, f.state().planReview], ["review", true], "the pass plan goes to its review");
  assert.equal(f.sends.at(-1).input.genesisTask, "review", "its review is Genesis's review, never the Master pass again");
  await completePlan(f);
  await finish(f, "complete");
  assert.equal(await readWorkPlan(f.context), null, "the completed pass plan is archived");
  assert.equal(f.state().status, "working", "the Master pass request goes on");
  assert.equal(f.sends.length, 3, "the next pass's turn is sent by itself");
  assert.deepEqual([f.sends.at(-1).input.genesisTask, f.state().stage, f.state().planReview],
    ["master-pass", "implementation", false]);
  await plan({ operation: "new", text: passPlan("Test pass") });
  assert.match((await readWorkPlan(f.context)).text, /^# Test pass$/mu, "the next pass's plan is made");
  assert.equal((await readPlanState(f.context))?.phase, "building");

  // A completed plan still current (its archive had not run) is archived by the next plan new, with no question.
  await publishPlanFixture(f.context, planDocument("completed"));
  const archived = (await planHistory(f)).length;
  await plan({ operation: "new", text: passPlan("Quality pass"), ...await revisions() });
  assert.match((await readWorkPlan(f.context)).text, /^# Quality pass$/mu);
  assert.equal((await planHistory(f)).length, archived + 1, "the completed plan went to the history");
});

// Item 53: the Master pass's work is saved only once Genesis recorded it. A record that failed saves nothing, so the
// passes' commits are never saved without their record; its Retry records, then saves once.
test("a failed record saves nothing, and its Retry records and then saves once", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-master-pass-retry-"));
  t.after(() => rm(root, { force: true, recursive: true }));
  const saves = [];
  let fail = true;
  const state = masterPass({ schemaVersion: 8, delivery: "accepted", submittedBy: { username: "developer" } });
  const planFinish = createAssistantRoutingPlanFinish({
    records: { writeNotice: async () => {} },
    publish: async () => {},
    onPlanCompleted: (sessionId) => { saves.push(sessionId); return "Saved automatically."; },
    finishPlanPass: async () => null,
    finishMasterPass: async () => fail ? { recorded: [], commit: null, error: "Genesis failed." }
      : { recorded: ["review"], commit: "e".repeat(40) },
    logger: { warn: () => {} }
  });
  const context = {
    session: { sessionId: "s1", metadata: { assistant_routing: JSON.stringify({ mode: "auto", autoSave: true }) } },
    runtime: { stateRoot: "/state", store: {
      paths: () => ({ sessionRoot: root, conversationsRoot: path.join(root, "conversations") }),
      listSessionConversations: async () => [],
      readMetadataValue: async () => JSON.stringify(state)
    } }
  };
  const failed = await planFinish.masterPassEnded(context, state);
  assert.equal(failed.error, "Genesis failed.");
  assert.deepEqual(saves, [], "a failed record saves nothing");
  fail = false;
  const retried = await planFinish.retryMasterPassRecord(context);
  assert.deepEqual(retried.recorded, ["review"]);
  assert.deepEqual(saves, ["s1"], "Retry records, then saves once");
});

// Item 54: a wait, question or stall inside a running Master pass keeps the request the Master pass: nothing records or
// saves it, Save and Update stay held, and the person's reply carries the Master pass on, with its task.
test("a pass review that waits for the person keeps the Master pass running, and the person's reply carries it on", async (t) => {
  const f = await fixture(t, { mode: "senior" }, { readyPlan: false, source: true });
  const ended = [];
  const saves = [];
  f.service = f.restart({
    finishMasterPass: async (_context, input) => { ended.push(input.messageId); return { recorded: ["review"], commit: "f".repeat(40) }; },
    onPlanCompleted: (sessionId) => { saves.push(sessionId); return "Saved automatically."; }
  });
  await f.service.send("session-1", { messageId: "master-1", submissionKind: "send", genesisTask: "master-pass", message: REQUEST }, f.context);
  const { plan, revisions } = await planCommands(f);
  await plan({ operation: "new", text: passPlan("Security pass") });
  await plan({ operation: "write", ...await revisions(), text: provenPassPlan("Security pass") });
  await f.source.commit("Close the open route");
  await finish(f, "handoff");
  assert.equal(f.state().stage, "review");
  await finish(f, "wait", { explanation: "Should the admin route stay open to support staff?" });
  assert.deepEqual([f.state().messageId, f.state().task, f.state().status], ["master-1", "master-pass", "working"],
    "the request is still the running Master pass");
  assert.equal(f.state().awaitingAnswer, true, "it waits for the person's answer");
  assert.ok(await sessionMasterPassRunning(f.context.runtime, { sessionId: "session-1", metadata: f.metadata }),
    "Save and Update stay held");
  assert.deepEqual([ended, saves], [[], []], "nothing records or saves the Master pass mid-run");

  const sent = f.sends.length;
  await f.service.send("session-1", { messageId: "reply-1", submissionKind: "send", message: "Keep it closed." }, f.context);
  assert.deepEqual([f.state().messageId, f.state().task, f.state().status], ["master-1", "master-pass", "working"],
    "the reply carries the Master pass on");
  assert.equal(f.state().awaitingAnswer, undefined);
  assert.equal(f.sends.length, sent + 1, "the Master pass's next turn is sent");
  assert.match(f.sends.at(-1).input.message, /Keep it closed\./u, "with the person's words");
  assert.deepEqual([ended, saves], [[], []]);
});

// Item 54, a failed final check: inside a running Master pass, a pass plan's final check that leaves the plan waiting
// gets its report turn as a turn of the Master pass's own request, whose end leaves it waiting for the person, still the
// Master pass; their reply carries it on.
test("a pass plan's failed final check and its report turn keep the Master pass running, and the reply carries it on", async (t) => {
  const checkRunner = {
    runWhole: async () => ({ refusal: { reason: "the test machine is down" } }),
    runNamedFiles: async ({ runArgv }) => ({ command: runArgv.join(" "), counts: { passed: 1, failed: 0 }, exit: 0, runId: "named-run" })
  };
  const f = await fixture(t, { mode: "senior" }, { readyPlan: false, source: true, checkRunner });
  const ended = [];
  const saves = [];
  f.service = f.restart({
    finishMasterPass: async (_context, input) => { ended.push(input.messageId); return { recorded: ["review"], commit: "f".repeat(40) }; },
    onPlanCompleted: (sessionId) => { saves.push(sessionId); return "Saved automatically."; }
  });
  await f.service.send("session-1", { messageId: "master-1", submissionKind: "send", genesisTask: "master-pass", message: REQUEST }, f.context);
  const { plan, revisions } = await planCommands(f);
  await plan({ operation: "new", text: passPlan("Security pass") });
  await plan({ operation: "write", ...await revisions(), text: provenPassPlan("Security pass") });
  await f.source.commit("Close the open route");
  await finish(f, "handoff");
  await completePlan(f);
  await finish(f, "complete");
  assert.equal(f.sends.at(-1).input.displayMessage, "Why couldn't the final check run?", "the report turn is sent");
  assert.deepEqual([f.state().messageId, f.state().task, f.state().status], ["master-1", "master-pass", "working"],
    "the report turn is the Master pass's own");
  assert.deepEqual([ended, saves], [[], []], "nothing records or saves the Master pass mid-run");

  await f.service.afterTurn("session-1", end(f.state()), f.context);
  assert.deepEqual([f.state().messageId, f.state().task, f.state().status], ["master-1", "master-pass", "working"],
    "the report turn's end leaves the Master pass running");
  assert.equal(f.state().awaitingAnswer, true, "it waits for the person's reply");
  assert.ok(await sessionMasterPassRunning(f.context.runtime, { sessionId: "session-1", metadata: f.metadata }),
    "Save and Update stay held");
  assert.deepEqual([ended, saves], [[], []]);

  const sent = f.sends.length;
  await f.service.send("session-1", { messageId: "reply-1", submissionKind: "send", message: "The machine is back." }, f.context);
  assert.deepEqual([f.state().messageId, f.state().task, f.state().status], ["master-1", "master-pass", "working"]);
  assert.equal(f.sends.length, sent + 1, "the Master pass's next turn is sent");
  assert.match(f.sends.at(-1).input.message, /The machine is back\./u);
  assert.deepEqual([ended, saves], [[], []]);
});

/** Counts the fixture's store calls still running, so a test can wait for the work a save started and never waited for. */
const storeWork = new WeakMap();
function trackStoreWork(f) {
  const store = f.context.runtime.store;
  const work = { running: 0 };
  storeWork.set(f, work);
  for (const [name, method] of Object.entries(store)) {
    if (typeof method !== "function") continue;
    store[name] = function (...args) {
      const result = method.apply(this, args);
      if (typeof result?.then !== "function") return result;
      work.running += 1;
      const done = () => { work.running -= 1; };
      result.then(done, done);
      return result;
    };
  }
  return f;
}

/**
 * Lets the work a save started without waiting for it (onMasterPassEnded) run: waits, one event-loop turn at a time, for
 * every store call the routing made to end, so a "nothing records it" check is made after the work that could record it,
 * and fails naming what it waited for when that work never ends.
 */
async function settle(f) {
  const work = storeWork.get(f);
  assert.ok(work, "the fixture's store work is tracked (trackStoreWork)");
  const deadline = Date.now() + 5_000;
  do {
    await new Promise(setImmediate);
    assert.ok(Date.now() < deadline, `${work.running} store call(s) of the routing never ended`);
  } while (work.running > 0);
}

// The plan's review, second round (23 Dec 2026): Cancel of a running Master pass's message ends it as Stop does, so its
// record starts, once, as every other end's does.
test("Cancel of a running Master pass's message starts its record once", async (t) => {
  const f = trackStoreWork(await fixture(t, { mode: "senior" }, { readyPlan: false, source: true }));
  const ended = [];
  f.service = f.restart({
    finishMasterPass: async (_context, input) => { ended.push(input.messageId); return { recorded: ["review"], commit: "f".repeat(40) }; },
    onPlanCompleted: () => "Saved automatically."
  });
  await f.service.send("session-1", { messageId: "master-1", submissionKind: "send", genesisTask: "master-pass", message: REQUEST }, f.context);
  await f.service.cancelMessage("session-1", { messageId: "master-1" }, f.context);
  await settle(f);
  assert.deepEqual([f.state().stopped, f.state().cancelled], [true, true]);
  assert.deepEqual(ended, ["master-1"], "its record starts once");
});

// The plan's review, second round (23 Dec 2026): a Master pass stopped mid pass leaves its pass plan waiting for the
// person; that plan is the Master pass's own (its record names the request, as startPassPlan records it), so its end's
// save never waits for it (nothing would save later).
test("a Master pass stopped while its pass plan waits saves its work once", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-master-pass-stopped-plan-"));
  t.after(() => rm(root, { force: true, recursive: true }));
  const saves = [];
  const notices = [];
  const state = masterPass({ stopped: true, submittedBy: { username: "developer" } });
  const planFinish = createAssistantRoutingPlanFinish({
    records: { writeNotice: async (_context, _state, notice) => { notices.push(notice.text); } },
    publish: async () => {},
    onPlanCompleted: (sessionId) => { saves.push(sessionId); return "Saved automatically."; },
    finishPlanPass: async () => null,
    finishMasterPass: async () => ({ recorded: ["review"], commit: "d".repeat(40) }),
    logger: { warn: () => {} }
  });
  const context = {
    session: { sessionId: "s1", metadata: { assistant_routing: JSON.stringify({ mode: "auto", autoSave: true }) } },
    runtime: { stateRoot: "/state", store: {
      paths: () => ({ sessionRoot: root, conversationsRoot: path.join(root, "conversations") }),
      listSessionConversations: async () => [],
      readMetadataValue: async () => JSON.stringify(state)
    } }
  };
  await writePlanState(context, { on: true, phase: "building", masterPass: "m1", waiting: planWaiting({ kind: "ended", why: "you stopped the AI's turn" }) });
  assert.equal((await readPlanState(context)).waiting.kind, "ended", "Main chat's pass plan waits");
  await planFinish.masterPassEnded(context, state);
  assert.deepEqual(saves, ["s1"], "saved once");
  assert.ok(!notices.some((text) => /Automatic save waits/u.test(text)), notices.join("\n"));
});

// The Master pass's review (23 Dec 2026): its end's save skips only its own pass plan. A person's own plan in the chat,
// left waiting or paused before the Master pass request was made, still holds it: nothing saves that plan's work
// unchecked, and the chat says why.
test("a Master pass's end never saves a plan of the person's left waiting or paused before it started", async (t) => {
  for (const planState of [
    { on: true, phase: "building", waiting: planWaiting({ kind: "question", why: "a question" }) },
    { on: false, phase: "building" }
  ]) {
    const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-master-pass-person-plan-"));
    t.after(() => rm(root, { force: true, recursive: true }));
    const saves = [];
    const notices = [];
    const state = masterPass({ stopped: true, createdAt: "2026-12-23T10:00:00.000Z", submittedBy: { username: "developer" } });
    const planFinish = createAssistantRoutingPlanFinish({
      records: { writeNotice: async (_context, _state, notice) => { notices.push(notice.text); } },
      publish: async () => {},
      onPlanCompleted: (sessionId) => { saves.push(sessionId); return "Saved automatically."; },
      finishPlanPass: async () => null,
      finishMasterPass: async () => ({ recorded: ["review"], commit: "d".repeat(40) }),
      logger: { warn: () => {} }
    });
    const context = {
      session: { sessionId: "s1", metadata: { assistant_routing: JSON.stringify({ mode: "auto", autoSave: true }) } },
      runtime: { stateRoot: "/state", store: {
        paths: () => ({ sessionRoot: root, conversationsRoot: path.join(root, "conversations") }),
        listSessionConversations: async () => [],
        readMetadataValue: async () => JSON.stringify(state)
      } }
    };
    await writePlanState(context, { ...planState, at: "2026-12-23T09:00:00.000Z" });
    await planFinish.masterPassEnded(context, state);
    assert.deepEqual(saves, [], `nothing saved (${planState.on ? "waiting" : "paused"})`);
    assert.ok(notices.some((text) => /^Automatic save waits: the plan is/u.test(text)), notices.join("\n"));
  }
});

// The Master pass's review, third round (23 Dec 2026): a plan's record changes whenever the plan does (its `at`), so a
// plan of the person's made before the Master pass and paused or resumed while it ran is still the person's: its end's
// save waits for it. Only a record naming the Master pass's request (startPassPlan records it) is its own.
test("a Master pass's end never saves a plan of the person's made before it and paused or resumed while it ran", async (t) => {
  const asked = planWaiting({ kind: "question", why: "a question" });
  for (const [name, before, on] of [
    ["paused", { on: true, phase: "building", waiting: asked }, false],
    ["resumed", { on: false, phase: "building", waiting: asked }, true]
  ]) {
    const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-master-pass-person-plan-changed-"));
    t.after(() => rm(root, { force: true, recursive: true }));
    const saves = [];
    const notices = [];
    const createdAt = new Date(Date.now() - 60_000).toISOString();
    const state = masterPass({ stopped: true, createdAt, submittedBy: { username: "developer" } });
    const planFinish = createAssistantRoutingPlanFinish({
      records: { writeNotice: async (_context, _state, notice) => { notices.push(notice.text); } },
      publish: async () => {},
      onPlanCompleted: (sessionId) => { saves.push(sessionId); return "Saved automatically."; },
      finishPlanPass: async () => null,
      finishMasterPass: async () => ({ recorded: ["review"], commit: "d".repeat(40) }),
      logger: { warn: () => {} }
    });
    const context = {
      session: { sessionId: "s1", metadata: { assistant_routing: JSON.stringify({ mode: "auto", autoSave: true }) } },
      runtime: { stateRoot: "/state", store: {
        paths: () => ({ sessionRoot: root, conversationsRoot: path.join(root, "conversations") }),
        listSessionConversations: async () => [],
        readMetadataValue: async () => JSON.stringify(state)
      } }
    };
    await writePlanState(context, { ...before, at: new Date(Date.now() - 120_000).toISOString() });
    // The person's Pause or Resume while the Master pass ran, through the routing's own writer of the plan's record.
    await routing({ finishMasterPass: async () => null }).records.setPlanOn(context, on);
    assert.ok(Date.parse((await readPlanState(context)).at) >= Date.parse(createdAt), `${name}: its record changed while the Master pass ran`);
    await planFinish.masterPassEnded(context, state);
    assert.deepEqual(saves, [], `${name}: nothing saved`);
    assert.ok(notices.some((text) => /^Automatic save waits: the plan is/u.test(text)), notices.join("\n"));
  }
});

// The Master pass's own pass plan names its request on its record from its start, so its end's save skips it whenever
// its record last changed; a record naming another Master pass's request is no plan of this one.
test("a Master pass's pass plan names its request on its record, which its end's save skips", async (t) => {
  const f = trackStoreWork(await fixture(t, { mode: "senior" }, { readyPlan: false, source: true }));
  f.service = f.restart({
    finishMasterPass: async () => ({ recorded: ["review"], commit: "f".repeat(40) }),
    onPlanCompleted: () => "Saved automatically."
  });
  await f.service.send("session-1", { messageId: "master-1", submissionKind: "send", genesisTask: "master-pass", message: REQUEST }, f.context);
  const { plan } = await planCommands(f);
  await plan({ operation: "new", text: passPlan("Security pass") });
  assert.equal((await readPlanState(f.context))?.masterPass, "master-1", "the pass plan's record names the Master pass's request");
  await f.service.cancelMessage("session-1", { messageId: "master-1" }, f.context);
  await settle(f);
  const ended = f.state();
  const record = await readPlanState(f.context);
  assert.equal(record?.masterPass, "master-1", "its stop keeps the name");
  const saveWait = () => automaticSaveWait({ runtime: f.context.runtime, session: { sessionId: "session-1" } }, { masterPass: ended });
  const waiting = { ...record, on: true, waiting: planWaiting({ kind: "ended", why: "you stopped the AI's turn" }) };
  await writePlanState(f.context, { ...waiting, at: "2000-01-01T00:00:00.000Z" });
  assert.equal(await saveWait(), null, "its own pass plan never holds its end's save, whenever its record changed");
  await writePlanState(f.context, { ...waiting, masterPass: "master-0", at: new Date().toISOString() });
  assert.equal((await saveWait())?.state, "waiting", "another Master pass's plan holds it");
});

// The plan's review, second round (23 Dec 2026): a Master pass turn that reports the Master pass complete while its pass
// plan waits ends the Master pass, as reported; it never goes back to waiting for the person. The Master pass's review
// (23 Dec 2026): the failed final check's report turn is no such turn. Its message says to report wait, and a complete it
// reports anyway is a wait: the Master pass goes on, and only a later turn of it reporting complete ends it.
test("a Master pass turn reporting complete while its pass plan waits ends the Master pass, but its report turn's complete waits", async (t) => {
  const checkRunner = {
    runWhole: async () => ({ refusal: { reason: "the test machine is down" } }),
    runNamedFiles: async ({ runArgv }) => ({ command: runArgv.join(" "), counts: { passed: 1, failed: 0 }, exit: 0, runId: "named-run" })
  };
  const f = trackStoreWork(await fixture(t, { mode: "senior" }, { readyPlan: false, source: true, checkRunner }));
  const ended = [];
  f.service = f.restart({
    finishMasterPass: async (_context, input) => { ended.push(input.messageId); return { recorded: ["review"], commit: "f".repeat(40) }; },
    onPlanCompleted: () => "Saved automatically."
  });
  await f.service.send("session-1", { messageId: "master-1", submissionKind: "send", genesisTask: "master-pass", message: REQUEST }, f.context);
  const { plan, revisions } = await planCommands(f);
  await plan({ operation: "new", text: passPlan("Security pass") });
  await plan({ operation: "write", ...await revisions(), text: provenPassPlan("Security pass") });
  await f.source.commit("Close the open route");
  await finish(f, "handoff");
  await completePlan(f);
  await finish(f, "complete");
  assert.equal(f.sends.at(-1).input.displayMessage, "Why couldn't the final check run?", "the report turn is sent");
  assert.match(f.sends.at(-1).input.message, /report wait, with your explanation as the question the person answers\. Never report complete or handoff/u,
    "the report turn hears which outcome to report");
  assert.ok((await readPlanState(f.context))?.waiting, "the pass plan waits");
  // Its report names no plan revisions: the waiting plan refuses those (refuseHeldReport).
  await finish(f, "complete", { involved: false });
  assert.deepEqual([f.state().messageId, f.state().task, f.state().status, f.state().awaitingAnswer],
    ["master-1", "master-pass", "working", true], "the report turn's complete is a wait: the Master pass goes on");
  assert.ok(await sessionMasterPassRunning(f.context.runtime, { sessionId: "session-1", metadata: f.metadata }));
  await settle(f);
  assert.deepEqual(ended, [], "nothing records it");
  // The person's reply carries it on; that turn, a turn of the Master pass, reports it complete while the plan waits.
  await f.service.send("session-1", { messageId: "reply-1", submissionKind: "send", message: "Stop here." }, f.context);
  assert.equal(f.sends.at(-1).input.message.includes("Never report complete or handoff"), false, "no report turn now");
  await writePlanState(f.context, { on: true, phase: "building", waiting: planWaiting({ kind: "check-not-run", message: "It couldn't run." }) });
  await finish(f, "complete", { involved: false });
  assert.deepEqual([f.state().messageId, f.state().status, f.state().awaitingAnswer], ["master-1", "complete", undefined],
    "the reported complete ends the Master pass");
  await settle(f);
  assert.deepEqual(ended, ["master-1"], "its record starts once");
});

// Item 54, a stall: inside a running Master pass, the stall rule (two turns reporting no progress) leaves the request
// the Master pass, waiting for the person, and a Master pass whose next pass's turn couldn't start (continueMasterPass
// refused) waits the same way: nothing records or saves it, and Save and Update stay held.
test("a stall inside a running Master pass, by the stall rule or a refused next pass, keeps it the Master pass", async (t) => {
  const watch = async (f) => {
    trackStoreWork(f);
    const ended = [];
    const saves = [];
    f.service = f.restart({
      finishMasterPass: async (_context, input) => { ended.push(input.messageId); return { recorded: ["review"], commit: "f".repeat(40) }; },
      onPlanCompleted: (sessionId) => { saves.push(sessionId); return "Saved automatically."; }
    });
    await f.service.send("session-1", { messageId: "master-1", submissionKind: "send", genesisTask: "master-pass", message: REQUEST }, f.context);
    return { ended, saves };
  };
  const stillRunning = async (f, { ended, saves }, why) => {
    assert.deepEqual([f.state().messageId, f.state().task, f.state().status, f.state().awaitingAnswer],
      ["master-1", "master-pass", "working", true], `${why}: still the running Master pass, waiting for the person`);
    assert.ok(await sessionMasterPassRunning(f.context.runtime, { sessionId: "session-1", metadata: f.metadata }),
      `${why}: Save and Update stay held`);
    await settle(f);
    assert.deepEqual([ended, saves], [[], []], `${why}: nothing records or saves it`);
  };

  const stalled = await fixture(t, { mode: "senior" }, { readyPlan: false, source: true });
  const stalledSeen = await watch(stalled);
  await finish(stalled, "continue", { progress: false, involved: false });
  assert.equal(stalled.state().stalledTurns, 1, "one turn without progress goes on");
  await finish(stalled, "continue", { progress: false, involved: false });
  assert.equal(stalled.state().error, "Two turns reported no progress. Send a message to go on.");
  await stillRunning(stalled, stalledSeen, "the stall rule");

  const refused = await fixture(t, { mode: "senior" }, { readyPlan: false, source: true });
  const refusedSeen = await watch(refused);
  const { plan, revisions } = await planCommands(refused);
  await plan({ operation: "new", text: passPlan("Security pass") });
  await plan({ operation: "write", ...await revisions(), text: provenPassPlan("Security pass") });
  await refused.source.commit("Close the open route");
  await finish(refused, "handoff");
  await completePlan(refused);
  const sent = refused.sends.length;
  refused.rejectAdmission({ ok: false, delivered: false, code: "conversation_invalid_message", error: "Refused." });
  await finish(refused, "complete");
  assert.equal(await readWorkPlan(refused.context), null, "the completed pass plan is archived");
  assert.equal(refused.sends.length, sent, "the next pass's turn never started");
  await stillRunning(refused, refusedSeen, "a refused next pass");
});
