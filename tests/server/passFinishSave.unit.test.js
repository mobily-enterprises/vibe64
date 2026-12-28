import assert from "node:assert/strict";
import { mkdtemp, rm, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createAssistantRoutingPlanFinish } from "../../packages/vibe64-terminals/src/server/assistantRoutingPlanFinish.js";
import { createAssistantRoutingRecords } from "../../packages/vibe64-terminals/src/server/assistantRoutingRecords.js";
import { ASSISTANT_ROUTING_REQUEST_SCHEMA } from "../../packages/vibe64-terminals/src/server/assistantRoutingRequests.js";
import { createMasterPassNextPass } from "../../packages/vibe64-terminals/src/server/masterPassNextPass.js";
import { automaticSaveWait } from "../../packages/vibe64-terminals/src/server/automaticSaveWait.js";
import { passLedgerDirectory, writePlanState } from "../../packages/vibe64-terminals/src/server/assistantWorkPlan.js";
import { passRunFrom } from "../../packages/vibe64-terminals/src/server/passRequests.js";
import { planWaiting } from "../../packages/vibe64-terminals/src/shared/planState.js";
import { createFakeGenesisPassRun } from "./fakeGenesisPassRun.js";

// Passes come out of plans (the owner, 26 Dec 2026). A pass request's run, its final check passed, is finished by
// Genesis (`finish --no-next`: the record commit), then saved by automatic save (Save keeps the record commit as a commit
// of its own), and only then does a pass of a Genesis queue start the queue's next pass, as a request of its own whose
// first turn is Genesis's request for it. A save that waits or doesn't run starts nothing and says why; a request under
// way owes the start to its turn's end; Genesis's refusal of the finish leaves the pass waiting for the person.

const REQUEST = "Master pass the whole app.";
const PERSON = { username: "developer", role: "owner" };

/**
 * One session's routing pieces around the fake Genesis: real records, plan finish and queue start over a store in a
 * folder of the test's own; the save, the request under way, Vibe64's own request and the delivery are stand-ins that
 * record what happened, in order (`events`).
 */
async function world(t, { autoSave = true, save = () => "Saved automatically.", keepsPassState = false } = {}) {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-pass-finish-save-"));
  t.after(() => rm(root, { force: true, recursive: true }));
  const sessionRoot = path.join(root, "sessions", "session-1");
  const metadata = { assistant_routing: JSON.stringify({ mode: "auto", autoSave }) };
  // keepsPassState: the session has a managed source and a pass state folder, so whether a run is open is Genesis's
  // status (the fake's), as automatic save reads it.
  if (keepsPassState) {
    Object.assign(metadata, { source_path: path.join(root, "managed", "sessions", "active", "session-1", "source"),
      source_path_authority: "managed_session_source", source_kind: "session_clone" });
  }
  const notices = [];
  const noticeIds = [];
  const events = [];
  // What the routing logged: a start that failed says why here, and no test expects one.
  const warnings = [];
  const store = {
    paths: () => ({ sessionRoot, conversationsRoot: path.join(sessionRoot, "conversations"), trustedRecordsRoot: path.join(root, "trusted") }),
    readMetadataValue: async (_id, name) => metadata[name] || "",
    writeMetadataValue: async (_id, name, value) => { metadata[name] = value; return { revision: 1 }; },
    listSessionConversations: async () => [],
    readConversationTail: async () => [],
    writeConversationSystemMessage: async (_scope, notice) => {
      notices.push(notice.text);
      noticeIds.push(notice.messageId);
      return null;
    }
  };
  const context = { runtime: { store, stateRoot: root }, session: { sessionId: "session-1", metadata } };
  const fake = createFakeGenesisPassRun({ files: ["src/a.js"], titles: { "security-pass": "Security pass", "data-pass": "Data pass" },
    masterOrder: ["security-pass", "data-pass"] });
  const records = createAssistantRoutingRecords({
    routingState: { timings: new Map(), cancelling: new Set(), stopping: new Set() },
    agent: {},
    publish: async () => {},
    listPasses: async () => ({ passes: [] })
  });
  const under = { busy: false };
  const delivered = [];
  const refused = [];
  const own = { fails: null, made: [] };
  // Genesis's finish and queue start join the events, so their order against the save and the delivery shows.
  const counted = (name) => async (...args) => {
    events.push(name);
    return fake[name](...args);
  };
  const passRun = { ...fake, finish: counted("finish"), queueNext: counted("queueNext"),
    ...(keepsPassState ? { stateDir: () => root } : {}) };
  const next = createMasterPassNextPass({
    records,
    delivery: { deliver: async (_sessionId, _context, state, followup) => {
      events.push("deliver");
      delivered.push({ state: structuredClone(state), followup });
    } },
    routingState: { allowAuto: true },
    passRun,
    exclusiveAtTurnEnd: (_sessionId, _options, operation) => operation(context),
    requestUnderWay: async () => ({ busy: under.busy }),
    ownRequest: async (_context, mode, fields) => {
      if (own.fails) throw own.fails;
      const state = { schemaVersion: ASSISTANT_ROUTING_REQUEST_SCHEMA, messageId: `own-${own.made.length + 1}`, mode, workPlan: null, status: "working", delivery: "pending", steering: [], ...fields };
      own.made.push(state);
      return state;
    },
    refusedStep: async (_context, state, error) => { refused.push([state.messageId, error.message]); },
    logger: { warn: (fields, message) => { warnings.push(`${message} ${fields?.error || ""}`); } }
  });
  const planFinish = createAssistantRoutingPlanFinish({
    records,
    publish: async () => {},
    onPlanCompleted: (sessionId, details) => {
      events.push(`save ${details.submittedBy?.username}`);
      return save(sessionId, details);
    },
    passRun,
    logger: { warn: (fields, message) => { warnings.push(`${message} ${fields?.error || ""}`); } },
    startPassQueueNext: (sessionId, finished) => next.startAfterFinish(sessionId, finished)
  });
  return { root, context, metadata, notices, noticeIds, events, warnings, fake, records, next, planFinish, under, delivered, refused, own };
}

/** Drives Genesis's open run through its steps to Finish (read, reviewed), as the pass driver does. */
async function stepTo(w) {
  await w.fake.tick(w.context, { files: ["src/a.js"], by: "host:vibe64" });
  await w.fake.step(w.context, { step: "reviewed", through: w.fake.head });
}

/** The pass request a Master pass's first pass runs in (PB-1's admission makes it), saved as the chat's request. */
async function masterPassRequest(w) {
  await w.fake.queueAdd(w.context, { passes: ["data-pass", "security-pass"], scope: "whole", request: REQUEST });
  const answer = await w.fake.queueNext(w.context);
  const state = { schemaVersion: ASSISTANT_ROUTING_REQUEST_SCHEMA, messageId: "pass-1", turnId: "turn-1", task: answer.run.pass, status: "working", delivery: "accepted",
    input: { message: answer.run.request, genesisTask: answer.run.pass }, submittedBy: PERSON, planInvolved: false, workPlan: null,
    passRun: passRunFrom(answer, { master: true }) };
  await w.records.save(w.context, state);
  return state;
}

/** A single pass's request, started over `scope`. */
async function singlePassRequest(w, scope = { kind: "whole" }) {
  const answer = await w.fake.start(w.context, { pass: "security-pass", scope, request: "Security pass the whole app." });
  const state = { schemaVersion: ASSISTANT_ROUTING_REQUEST_SCHEMA, messageId: "pass-1", turnId: "turn-1", task: "security-pass", status: "working", delivery: "accepted",
    input: { message: answer.run.request, genesisTask: "security-pass" }, submittedBy: PERSON, planInvolved: false, workPlan: null,
    passRun: passRunFrom(answer) };
  await w.records.save(w.context, state);
  return state;
}

test("a queue's pass finishes in Genesis's record commit, is saved, and only then starts the next pass's own request with its prompt", async (t) => {
  const w = await world(t);
  const { planFinish } = w;
  const state = await masterPassRequest(w);
  assert.equal(state.passRun.pass, "security-pass", "Genesis's master order puts the Security pass first");
  await stepTo(w);
  const finished = await planFinish.finishPass(w.context, state);
  assert.deepEqual(w.fake.calls.find(([name]) => name === "finish"), ["finish", { next: false }], "finish --no-next");
  assert.deepEqual(finished.passFinished, { pass: "security-pass", title: "Security pass", recordCommit: `s${"0".repeat(39)}`, queueId: "queue-1" });
  assert.equal(finished.save, true);
  assert.equal(state.status, "complete", "the request ends");
  assert.match(w.notices.at(-1), /^Security pass finished: Genesis recorded it in a commit of its own \(s00000000000\), which Save keeps as a commit of its own on main\.$/u);
  assert.deepEqual(w.events, ["finish"], "nothing saved or started before the lock is let go");

  await planFinish.saveFinished("session-1", finished);
  assert.deepEqual(w.warnings, []);
  assert.deepEqual(w.events, ["finish", "save developer", "queueNext", "deliver"], "the save comes before the queue's next pass");
  assert.equal(w.delivered.length, 1, "the next pass's first turn is sent");
  const [{ state: nextPass, followup }] = w.delivered;
  assert.equal(followup, true, "Vibe64's own turn, with no message of the person's");
  assert.deepEqual([nextPass.task, nextPass.input.genesisTask, nextPass.input.message, nextPass.submittedBy],
    ["data-pass", "data-pass", REQUEST, PERSON], "a request of its own, for the next pass, as the person whose request finished");
  assert.deepEqual(nextPass.passRun, { pass: "data-pass", title: "Data pass", runId: nextPass.passRun.runId, startCommit: `s${"0".repeat(39)}`,
    queueId: "queue-1", master: true }, "it drives the run Genesis started, from the record commit");
  assert.equal(nextPass.planInvolved, false);
  assert.equal(nextPass.followup.displayMessage, "Start the queue's next pass: Data pass.");
  assert.ok(nextPass.followup.message.endsWith(`\n\n${REQUEST}`), "its prompt ends with Genesis's request for the pass");
  assert.match(nextPass.followup.message, /Genesis started its next pass, Data pass\. Run it now; its state: vibe64-helper pass status\./u);
  assert.equal(JSON.parse(w.metadata.assistant_routing_request).messageId, nextPass.messageId, "saved as the chat's request");
  assert.ok(w.notices.includes("Starting the queue's next pass: Data pass."));

  // The last pass's finish and save find nothing queued: the queue is done, and nothing more starts.
  w.events.length = 0;
  const last = JSON.parse(w.metadata.assistant_routing_request);
  await stepTo(w);
  await planFinish.saveFinished("session-1", await planFinish.finishPass(w.context, last));
  assert.deepEqual(w.events, ["finish", "save developer"]);
  assert.equal(w.delivered.length, 1);
  assert.ok(w.notices.includes("The pass queue is done: every pass in it has finished."));
});

// The review of the later items (28 Dec 2026): a queue asks once. Each pass's finish lists what it left for later and
// the decisions it took, with no question; when the queue's last pass finishes and saves, the queue's end lists every
// pass's, and asks the one question, as a finished pass's notice, which the chat's answer controls answer.
test("a queue's passes list their later items without asking, and the queue's end asks once for all of them", async (t) => {
  const w = await world(t);
  const { planFinish } = w;
  const later = { "security-pass": ["- Rotate the key — deferred because only the person holds it — src/pay.js:12 (security pass, 2026-12-28)"],
    "data-pass": ["- Index the orders table — deferred because it needs real sizes — src/orders.js:3 (data pass, 2026-12-28)"] };
  const finish = w.fake.finish;
  w.fake.finish = async (...args) => {
    const pass = w.fake.sessions.get("session-1").run?.record.pass;
    return { ...await finish(...args), later: later[pass] };
  };
  const first = await masterPassRequest(w);
  await stepTo(w);
  await planFinish.saveFinished("session-1", await planFinish.finishPass(w.context, first, { decisions: ["Kept the old export."] }));
  const firstFinish = w.notices.find((text) => text.startsWith("Security pass finished"));
  assert.ok(firstFinish.includes(later["security-pass"][0]), "the pass's finish lists its later items");
  assert.match(firstFinish, /Decisions taken:\n- Kept the old export\./u);
  assert.doesNotMatch(firstFinish, /\[1\]/u, "and asks nothing: the queue goes on");

  const last = JSON.parse(w.metadata.assistant_routing_request);
  await stepTo(w);
  await planFinish.saveFinished("session-1", await planFinish.finishPass(w.context, last, { decisions: ["Left the orders index."] }));
  assert.doesNotMatch(w.notices.find((text) => text.startsWith("Data pass finished")), /\[1\]/u);
  const end = w.notices.findIndex((text) => text.startsWith("The pass queue is done"));
  const done = w.notices[end];
  assert.ok(w.noticeIds[end].startsWith("assistant-pass-finished:"), "a finished pass's notice, which the answer controls read");
  for (const line of [...later["security-pass"], ...later["data-pass"]]) assert.ok(done.includes(line), `the queue's end lists ${line}`);
  assert.match(done, /Decisions taken:\n- Security pass: Kept the old export\.\n- Data pass: Left the orders index\./u);
  assert.equal(done.match(/\[1\] Make a plan for these later items\?/gu)?.length, 1, "asked once");
  assert.equal(w.notices.filter((text) => text.includes("[1]")).length, 1, "and nowhere else");
});

test("a single pass is finished and saved and starts nothing; a run Genesis records nothing for says it finished without a record", async (t) => {
  const w = await world(t);
  const { planFinish } = w;
  const state = await singlePassRequest(w);
  await stepTo(w);
  await planFinish.saveFinished("session-1", await planFinish.finishPass(w.context, state));
  assert.deepEqual(w.events, ["finish", "save developer"], "no queue: nothing starts after the save");
  assert.equal(w.delivered.length, 0);

  const since = await world(t, { autoSave: false });
  const sinceFinish = since.planFinish;
  const run = await singlePassRequest(since, { kind: "since", since: "b".repeat(40) });
  await stepTo(since);
  const finished = await sinceFinish.finishPass(since.context, run);
  assert.equal(finished.passFinished.recordCommit, null);
  assert.equal(finished.save, false, "Automatically save changes is off");
  assert.match(since.notices.at(-1), /^Security pass finished without a record: Genesis records a pass only for a whole run or a run since its last record/u);
  await sinceFinish.saveFinished("session-1", finished);
  assert.deepEqual(since.events, ["finish"], "nothing saves with Automatically save changes off");
});

// The review of passes out of plans (26 Dec 2026, M6): with Automatically save changes off, the queue's next pass
// started on its pass's unsaved work. It starts only once that work is saved; otherwise the chat says why.
test("with Automatically save changes off, a queue's next pass doesn't start on its pass's unsaved work, and the chat says why", async (t) => {
  const w = await world(t, { autoSave: false });
  const { planFinish } = w;
  const state = await masterPassRequest(w);
  await stepTo(w);
  await planFinish.saveFinished("session-1", await planFinish.finishPass(w.context, state));
  assert.deepEqual(w.events, ["finish"], "nothing saves, and nothing starts");
  assert.equal(w.delivered.length, 0);
  assert.ok(w.notices.includes("The pass queue's next pass doesn't start: Security pass isn't saved (Automatically save changes " +
    "is off, so nothing saved it). Save it, then start the queue again from Passes."), w.notices.join("\n"));
});

test("a save that doesn't run, or waits for a plan, starts no next pass, and the chat says why", async (t) => {
  const failing = await world(t, { save: () => { throw new Error("the remote refused the push"); } });
  const failingFinish = failing.planFinish;
  const state = await masterPassRequest(failing);
  await stepTo(failing);
  await failingFinish.saveFinished("session-1", await failingFinish.finishPass(failing.context, state));
  assert.deepEqual(failing.events, ["finish", "save developer"], "nothing starts after a save that didn't run");
  assert.ok(failing.notices.includes("Automatic save didn't run: the remote refused the push"), failing.notices.join("\n"));
  assert.ok(failing.notices.includes("The pass queue's next pass doesn't start: Security pass isn't saved (Automatic save didn't run: " +
    "the remote refused the push). Save it, then start the queue again from Passes."), failing.notices.join("\n"));

  const held = await world(t);
  const heldFinish = held.planFinish;
  const heldState = await masterPassRequest(held);
  await writePlanState(held.context, { on: true, phase: "building", at: new Date().toISOString(),
    waiting: planWaiting({ kind: "question", why: "a question" }) });
  await stepTo(held);
  await heldFinish.saveFinished("session-1", await heldFinish.finishPass(held.context, heldState));
  assert.deepEqual(held.events, ["finish"], "a plan waiting in the session holds the save, and nothing starts");
  assert.ok(held.notices.some((text) => /^Automatic save waits: the plan is waiting for you/u.test(text)), held.notices.join("\n"));
  assert.ok(held.notices.some((text) => /^The pass queue's next pass doesn't start: Security pass isn't saved \(automatic save waits for the plan\)/u.test(text)),
    held.notices.join("\n"));
  assert.equal(held.delivered.length, 0);
});

test("a request under way owes the next pass to its turn's end, kept in the private pass folder", async (t) => {
  const w = await world(t);
  const { planFinish, next } = w;
  const state = await masterPassRequest(w);
  await stepTo(w);
  w.under.busy = true;
  await planFinish.saveFinished("session-1", await planFinish.finishPass(w.context, state));
  assert.deepEqual(w.events, ["finish", "save developer"], "nothing starts beside the request under way");
  const owed = path.join(passLedgerDirectory(w.context), "pass-queue-next.json");
  assert.ok(owed.startsWith(path.join(w.root, "trusted")), "the owed start is in the editor's trusted records, never the plan folder");
  assert.equal((await stat(owed)).mode & 0o777, 0o600);
  await next.owedAtTurnEnd(w.context);
  assert.deepEqual(w.events, ["finish", "save developer"], "still under way at this turn's end");
  w.under.busy = false;
  await next.owedAtTurnEnd(w.context);
  assert.deepEqual(w.events, ["finish", "save developer", "queueNext", "deliver"], "the turn's end starts it once nothing is under way");
  assert.equal(w.delivered[0].state.task, "data-pass");
  assert.equal(w.delivered[0].state.submittedBy.username, "developer", "as the person whose request finished the pass");
  await assert.rejects(stat(owed), { code: "ENOENT" }, "the owed start is dropped once it started");
  await next.owedAtTurnEnd(w.context);
  assert.equal(w.delivered.length, 1, "it starts once");
});

test("Genesis refusing the finish leaves the pass waiting for the person, with Genesis's words, and nothing saved", async (t) => {
  const w = await world(t);
  const { planFinish } = w;
  const state = await masterPassRequest(w);
  await w.fake.tick(w.context, { files: ["src/a.js"], by: "host:vibe64" });
  const finished = await planFinish.finishPass(w.context, state);
  assert.equal(finished, null);
  assert.deepEqual([state.status, state.awaitingAnswer], ["complete", true], "the request ends waiting for the person");
  assert.equal(JSON.parse(w.metadata.assistant_routing_request).awaitingAnswer, true, "and is saved so");
  assert.equal(w.notices.at(-1), "Security pass isn't finished: Genesis refused to finish it: The run can't finish: missing reviewed. " +
    "Its state: vibe64-helper pass status. Your next message carries it on.");
  await planFinish.saveFinished("session-1", finished);
  assert.deepEqual(w.events, ["finish"], "nothing saves or starts");
  assert.ok((await w.fake.status(w.context)).run, "the run stays open in Genesis");
});

test("Genesis refusing the queue's next pass, or the person no longer allowed, starts nothing and says why", async (t) => {
  const w = await world(t);
  const { planFinish } = w;
  const state = await masterPassRequest(w);
  await stepTo(w);
  const finished = await planFinish.finishPass(w.context, state);
  // Another run opened in the session meanwhile: Genesis refuses to start the next (PASS_RUN_OPEN).
  await w.fake.start(w.context, { pass: "review", scope: { kind: "whole" } });
  await planFinish.saveFinished("session-1", finished);
  assert.deepEqual(w.events, ["finish", "save developer", "queueNext"]);
  assert.equal(w.delivered.length, 0);
  assert.ok(w.notices.some((text) => text.startsWith("The queue's next pass, data-pass, couldn't start: Genesis refused it: review is open")),
    w.notices.join("\n"));
  await assert.rejects(stat(path.join(passLedgerDirectory(w.context), "pass-queue-next.json")), { code: "ENOENT" },
    "a refusal is not retried at each turn end");

  const denied = await world(t);
  const deniedFinish = denied.planFinish;
  const deniedState = await masterPassRequest(denied);
  await stepTo(denied);
  denied.own.fails = new Error("This person may no longer start work here.");
  await deniedFinish.saveFinished("session-1", await deniedFinish.finishPass(denied.context, deniedState));
  assert.deepEqual(denied.events, ["finish", "save developer"], "Genesis starts nothing for a request that can't be made");
  assert.ok(denied.notices.includes("The queue's next pass, data-pass, couldn't start: This person may no longer start work here."));
});

// The review of passes out of plans (26 Dec 2026, H4): no save waited while a pass run was open. While Genesis's status
// shows the run open, every save the person didn't choose waits; the pass's own save after its finish runs, Genesis
// having closed the run by then.
test("an open pass run holds automatic saves, and the pass's own save after its finish runs", async (t) => {
  const w = await world(t, { keepsPassState: true });
  const { planFinish } = w;
  const state = await singlePassRequest(w);
  assert.deepEqual(await automaticSaveWait(w.context, { passRun: { ...w.fake, stateDir: () => w.root } }), {
    state: "pass-run",
    plan: "Security pass's open run",
    notice: "Automatic save waits: Security pass's run is open. Vibe64 saves its work once, when it finishes."
  }, "the run is open");
  await stepTo(w);
  await planFinish.saveFinished("session-1", await planFinish.finishPass(w.context, state));
  assert.deepEqual(w.events, ["finish", "save developer"], "the finish closed the run, so its own save runs");
  assert.ok(!w.notices.some((text) => text.startsWith("Automatic save waits")), w.notices.join("\n"));
});
