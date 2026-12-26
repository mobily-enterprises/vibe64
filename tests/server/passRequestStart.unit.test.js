import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fixture } from "../fixtures/assistantRouting.js";
import { GENESIS_MASTER_PASS, GENESIS_PASSES, deepPassRuns } from "../fixtures/genesisPasses.js";
import { createFakeGenesisPassRun } from "./fakeGenesisPassRun.js";
import { manageWorkPlan } from "../../packages/vibe64-terminals/src/server/assistantWorkPlan.js";
import { passRunFrom } from "../../packages/vibe64-terminals/src/server/passRequests.js";

// Passes come out of plans (the owner, 26 Dec 2026): a pass request starts its Genesis run before its first prompt is
// sent, through the pass-run adapter, and keeps only which run it drives (`passRun`). A Master pass or several ticked
// passes is Genesis's queue, verified at its end, whose first item is the request; a run Genesis refuses is refused
// unsent with Genesis's words; a pass request makes no plan; and the person's next message while the run is open
// carries the pass on.

const TITLES = Object.fromEntries(GENESIS_PASSES.map(({ id, title }) => [id, title]));
const message = (messageId, text, extra = {}) => ({ messageId, message: text, submissionKind: "send", ...extra });

/**
 * A Senior chat whose Genesis pass runs are a stand-in; each start and queue next notes how many prompts had been sent
 * when it ran (`sentAtStart`).
 */
async function passFixture(t, { preferences = { mode: "senior" }, ...options } = {}) {
  const fake = createFakeGenesisPassRun({ titles: TITLES, masterOrder: GENESIS_MASTER_PASS.passes });
  const sentAtStart = [];
  let f;
  const passRun = Object.freeze({ ...fake,
    start: async (...args) => { sentAtStart.push(f.sends.length); return fake.start(...args); },
    queueNext: async (...args) => { sentAtStart.push(f.sends.length); return fake.queueNext(...args); } });
  f = await fixture(t, preferences, { readyPlan: false, ...options, passRun });
  return { f, fake, sentAtStart };
}

/** The pass request as admitted: it drives `run`, has no plan, and is its pass's Senior implementation turn. */
function assertPassRequest(f, task, run, label) {
  const state = f.state();
  assert.deepEqual(state.passRun, run, `${label}: its run`);
  assert.equal(state.task, task, `${label}: its pass`);
  assert.deepEqual([state.planInvolved, state.workPlan, state.reviewsPlan], [false, null, false], `${label}: no plan`);
  assert.deepEqual([state.workflow, state.stage, state.resolvedMode], [true, "implementation", "senior"], `${label}: its turn`);
}

const calls = (fake, name) => fake.calls.filter(([call]) => call === name).map(([, input]) => input);

test("Run in Passes starts its Genesis run before its first prompt, whole or since it last ran, and records the run", async (t) => {
  const { f, fake, sentAtStart } = await passFixture(t);
  await f.service.send("session-1", message("pass-1", "Quality pass the whole app.", { genesisTask: "quality-pass", passRun: "whole" }), f.context);
  assert.deepEqual(calls(fake, "start"), [{ pass: "quality-pass", scope: { kind: "whole" }, request: "Quality pass the whole app." }]);
  assert.deepEqual(sentAtStart, [0], "the run started before any prompt was sent");
  assert.equal(f.sends.length, 1);
  assertPassRequest(f, "quality-pass", { ...passRunFrom({ run: fake.sessions.get("session-1").run.record }) }, "whole");
  assert.equal(f.state().passRun.master, false);
  assert.equal(f.sends[0].input.genesisTask, "quality-pass");
  assert.doesNotMatch(f.sends[0].input.message, /--every-file/u, "Genesis's start reads every file: the message adds nothing");

  // Since it last ran: Genesis's own since-last run, never a since <sha>, also when no run is named but Genesis offers it.
  const since = await passFixture(t);
  since.f.genesis.passes = since.f.genesis.passes.map((pass) => pass.id === "security-pass"
    ? { ...pass, lastRun: "2026-12-01T10:00:00Z", runs: deepPassRuns(pass, { commit: "abc1234", commitsSince: 4 }) } : pass);
  const request = "Security pass: the changes since commit abc1234, judged against the whole app.";
  await since.f.service.send("session-1", message("pass-1", request, { genesisTask: "security-pass" }), since.f.context);
  assert.deepEqual(calls(since.fake, "start"), [{ pass: "security-pass", scope: { kind: "since-last" }, request }]);
  // A pass Genesis offers no since-last run reads the whole app, even when Since it last ran was asked.
  const never = await passFixture(t);
  await never.f.service.send("session-1", message("pass-1", "Deslop the whole app.", { genesisTask: "deslop", passRun: "since-last" }), never.f.context);
  assert.deepEqual(calls(never.fake, "start")[0].scope, { kind: "whole" });
});

test("a typed Deslop and a typed UI pass are pass requests too, each starting its run with the person's request", async (t) => {
  const deslop = await passFixture(t);
  await deslop.f.service.send("session-1", message("deslop-1", "Deslop"), deslop.f.context);
  assert.deepEqual(calls(deslop.fake, "start"), [{ pass: "deslop", scope: { kind: "whole" }, request: "Deslop" }]);
  assertPassRequest(deslop.f, "deslop", deslop.f.state().passRun, "Deslop");
  assert.equal(deslop.f.state().passRun.pass, "deslop");
  const ui = await passFixture(t);
  await ui.f.service.send("session-1", message("ui-1", "UI pass: the bookings pages"), ui.f.context);
  assert.deepEqual(calls(ui.fake, "start"), [{ pass: "ui-pass", scope: { kind: "whole" },
    request: "Run the UI pass on this section of the app: the bookings pages." }]);
  assertPassRequest(ui.f, "ui-pass", ui.f.state().passRun, "UI pass");
});

test("ticked passes and a Master pass are Genesis's queue, verified at its end, whose first pass is the request", async (t) => {
  const { f, fake, sentAtStart } = await passFixture(t);
  const words = "Run Security pass and Deslop since their last completed run.";
  await f.service.send("session-1", message("passes-1", words, { passes: ["deslop", "security-pass"], passRun: "since-last" }), f.context);
  assert.deepEqual(calls(fake, "queueAdd"), [{ passes: ["security-pass", "deslop"], scope: "since-last", verify: "end", request: words }]);
  assert.equal(calls(fake, "queueNext").length, 1);
  assert.equal(calls(fake, "start").length, 0, "the queue starts its first pass");
  assert.deepEqual(sentAtStart, [0], "the queue's first pass started before any prompt was sent");
  const run = fake.sessions.get("session-1").run.record;
  assertPassRequest(f, "security-pass", passRunFrom({ run }, { master: true }), "ticked");
  assert.equal(f.state().passRun.queueId, "queue-1");
  assert.deepEqual([f.state().input.genesisTask, f.state().input.message, f.state().input.displayMessage],
    ["security-pass", run.request, words], "the first pass's request, the chat showing the person's words");
  assert.equal(f.sends.length, 1, "one pass, one request: the next starts after this one's finish");
  assert.doesNotMatch(f.sends[0].input.message, /one after another/u);

  // One pass ticked is that pass's own run.
  const one = await passFixture(t);
  await one.f.service.send("session-1", message("passes-1", "Run Deslop on the whole app.", { passes: ["deslop"], passRun: "whole" }), one.f.context);
  assert.deepEqual(calls(one.fake, "start"), [{ pass: "deslop", scope: { kind: "whole" }, request: "Deslop the whole app." }]);
  assert.equal(calls(one.fake, "queueAdd").length, 0);
  assert.equal(one.f.state().passRun.master, false);

  // A typed Master pass queues every pass the Master pass runs; Passes' Master pass of named passes queues those.
  const typed = await passFixture(t);
  await typed.f.service.send("session-1", message("master-1", "Master pass"), typed.f.context);
  assert.deepEqual(calls(typed.fake, "queueAdd"), [{ passes: [...GENESIS_MASTER_PASS.passes], scope: "whole", verify: "end",
    request: "Master pass the whole app." }]);
  assertPassRequest(typed.f, "review", typed.f.state().passRun, "typed Master pass");
  assert.equal(typed.f.state().passRun.master, true);
  assert.equal(typed.f.sends[0].input.displayMessage, "Master pass");
  const named = await passFixture(t);
  const request = "Master pass (Security pass, Deslop) the whole app.";
  await named.f.service.send("session-1", message("master-1", request, { genesisTask: "master-pass" }), named.f.context);
  assert.deepEqual(calls(named.fake, "queueAdd"), [{ passes: ["security-pass", "deslop"], scope: "whole", verify: "end", request }]);
  assert.equal(named.f.state().task, "security-pass");
});

test("a run Genesis refuses refuses the pass request unsent, with Genesis's words; a pass Genesis can't run is refused too", async (t) => {
  const fake = createFakeGenesisPassRun({ titles: TITLES, masterOrder: GENESIS_MASTER_PASS.passes });
  const refusing = Object.freeze({ ...fake, start: async () => {
    throw Object.assign(new Error("The source has uncommitted changes: commit them first."), { code: "PASS_DIRTY", statusCode: 409 });
  } });
  const f = await fixture(t, { mode: "senior" }, { readyPlan: false, passRun: refusing });
  await assert.rejects(f.service.send("session-1", message("pass-1", "Deslop"), f.context), {
    code: "vibe64_assistant_routing_pass_run_refused", delivery: "not-sent", genesisCode: "PASS_DIRTY",
    message: "The source has uncommitted changes: commit them first."
  });
  assert.equal(f.sends.length, 0, "nothing was sent");
  assert.equal(f.state(), null, "no request was admitted");

  const unavailable = await passFixture(t);
  const reason = "This Genesis source (genesis-compiler 1.10.15) cannot run passes.";
  unavailable.f.genesis.passes = unavailable.f.genesis.passes.map((pass) => ({ ...pass, unavailable: reason, runs: [] }));
  await assert.rejects(unavailable.f.service.send("session-1", message("deslop-1", "Deslop"), unavailable.f.context), {
    code: "vibe64_assistant_routing_pass_unavailable", delivery: "not-sent", message: reason
  });
  assert.equal(calls(unavailable.fake, "start").length, 0);

  // A routing with no Genesis pass runs refuses every pass request, unsent.
  const none = await fixture(t, { mode: "senior" }, { readyPlan: false, passRun: null });
  await assert.rejects(none.service.send("session-1", message("deslop-1", "Deslop"), none.context),
    { code: "vibe64_assistant_routing_pass_runs_unavailable", delivery: "not-sent" });
  assert.equal(none.sends.length, 0);
});

test("a pass request makes no plan: plan new is refused, naming the pass's status", async (t) => {
  const { f } = await passFixture(t);
  await f.service.send("session-1", message("pass-1", "Quality pass the whole app.", { genesisTask: "quality-pass" }), f.context);
  for (const role of ["senior", "junior", "review"]) {
    await assert.rejects(manageWorkPlan(f.context, { operation: "new", text: "# Contact threads\n\n- [ ] Store contact threads\n" }, role), (error) => {
      assert.equal(error.code, "vibe64_work_plan_pass_runs_no_plan", role);
      assert.match(error.message, /vibe64-helper pass status/u, role);
      return true;
    });
  }
});

test("the person's next message while the pass's run is open carries the pass on, with the same run; once it ends it is ordinary", async (t) => {
  const { f, fake } = await passFixture(t);
  await f.service.send("session-1", message("pass-1", "Quality pass the whole app.", { genesisTask: "quality-pass" }), f.context);
  const run = f.state().passRun;
  // The pass's turn ended asking the person.
  f.metadata.assistant_routing_request = JSON.stringify({ ...f.state(), status: "complete", awaitingAnswer: true });
  await f.service.send("session-1", message("answer-1", "Yes, refuse blank surnames too."), f.context);
  assert.equal(calls(fake, "start").length, 1, "no new run");
  assert.equal(f.state().messageId, "answer-1", "a request of its own");
  assertPassRequest(f, "quality-pass", run, "carried on");
  const sent = f.sends.at(-1).input;
  assert.equal(sent.displayMessage, "Yes, refuse blank surnames too.");
  assert.ok(sent.message.includes("Yes, refuse blank surnames too."), sent.message);
  assert.ok(sent.message.includes("Continue Quality pass"), sent.message);

  // Colleague's message, sent for the person through its MCP connector, carries it on as the person's own does (F30,
  // 26 Dec 2026: in six sessions every carry-on sent through Colleague became an ordinary request beside the open run).
  f.metadata.assistant_routing_request = JSON.stringify({ ...f.state(), status: "complete", awaitingAnswer: true });
  await f.service.send("session-1", message("colleague-1", "Carry the pass on.",
    { turnMetadata: { source: "orchestrator", orchestrator: { client: "colleague", forPerson: "owner" } } }), f.context);
  assert.equal(calls(fake, "start").length, 1, "no new run");
  assert.equal(f.state().messageId, "colleague-1");
  assertPassRequest(f, "quality-pass", run, "carried on from Colleague");
  assert.ok(f.sends.at(-1).input.message.includes("Continue Quality pass"), f.sends.at(-1).input.message);

  // Another session's message never carries it on: another session's AI writing to this chat isn't this chat's person
  // directing its work, and its request must not write the run's steps or start its review.
  f.metadata.assistant_routing_request = JSON.stringify({ ...f.state(), status: "complete", awaitingAnswer: true });
  await f.service.send("session-1", message("project-1", "A note from another session.",
    { turnMetadata: { projectMessage: { sourceProject: "shop", sourceSession: "other", messageId: "project-1",
      body: "A note from another session.", direction: "received" } } }), f.context);
  assert.equal(f.state().passRun, undefined, "another session's message is a request of its own");

  // Once Genesis's run is no longer open (abandoned, finished), the next message is an ordinary request.
  const ended = await passFixture(t);
  await ended.f.service.send("session-1", message("pass-1", "Deslop"), ended.f.context);
  ended.f.metadata.assistant_routing_request = JSON.stringify({ ...ended.f.state(), status: "complete", awaitingAnswer: true });
  await ended.fake.abandon(ended.f.context, { pass: "deslop", reason: "The person stopped it." });
  await ended.f.service.send("session-1", message("next-1", "What changed?"), ended.f.context);
  assert.equal(ended.f.state().passRun, undefined);
  assert.equal(ended.f.state().task, undefined);
});

// The review of passes out of plans (26 Dec 2026, M5): a run could be left open with no request driving it (after Stop;
// after a message replaced the pass's request while the host checked it; after a first prompt that never left, whose
// next start Genesis refused PASS_RUN_OPEN), and a second pass could start while another's run was open (Genesis keeps
// one run per pass). The person's message, or Resume, carries the open run on from Genesis's status, whatever request
// came before; a new pass is refused unsent while another's run is open; and a run whose first prompt never left is the
// person's to take again, reused as it is or abandoned first.

/** A session that keeps pass state (its pass-run folder exists), so a message with no pass request before it asks Genesis. */
async function keptState(t, fake) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "vibe64-pass-state-"));
  t.after(() => rm(dir, { force: true, recursive: true }));
  return Object.freeze({ ...fake, stateDir: () => dir });
}

test("after Stop, the person's next message carries the open pass run on, with the same run", async (t) => {
  const { f, fake } = await passFixture(t);
  await f.service.send("session-1", message("pass-1", "Quality pass the whole app.", { genesisTask: "quality-pass" }), f.context);
  const run = f.state().passRun;
  f.metadata.assistant_routing_request = JSON.stringify({ ...f.state(), status: "complete", stopped: true, review: false });
  await f.service.send("session-1", message("after-stop-1", "Go on, but skip the docs folder."), f.context);
  assert.equal(calls(fake, "start").length, 1, "no new run");
  assert.equal(f.state().messageId, "after-stop-1");
  assertPassRequest(f, "quality-pass", run, "carried on after Stop");
  assert.ok(f.sends.at(-1).input.message.includes("Continue Quality pass"), f.sends.at(-1).input.message);
});

test("a run whose request a message replaced is carried on from Genesis's status, and Resume carries it on with no words", async (t) => {
  const fake = createFakeGenesisPassRun({ titles: TITLES, masterOrder: GENESIS_MASTER_PASS.passes });
  const f = await fixture(t, { mode: "senior" }, { readyPlan: false, passRun: await keptState(t, fake) });
  // The run is open in Genesis; the chat's request is an ordinary one that replaced the pass's.
  const started = await fake.start(f.context, { pass: "security-pass", scope: { kind: "whole" }, request: "Security pass the whole app." });
  f.metadata.assistant_routing_request = JSON.stringify({ messageId: "other-1", status: "complete", delivery: "accepted",
    input: { message: "What changed?" }, mode: "senior", steering: [], schemaVersion: 8 });
  await f.service.send("session-1", message("carry-1", "Carry on, please."), f.context);
  assertPassRequest(f, "security-pass", passRunFrom(started), "carried on from Genesis's status");

  // The person's Resume, with no plan to resume, carries the open run on too, its turn told only where the pass got.
  f.metadata.assistant_routing_request = JSON.stringify({ ...f.state(), status: "complete", stopped: true });
  await f.service.send("session-1", message("resume-1", "Resume", { planAction: "resume" }), f.context);
  assert.equal(f.state().messageId, "resume-1");
  assertPassRequest(f, "security-pass", passRunFrom(started), "Resume");
  const sent = f.sends.at(-1).input;
  assert.match(sent.message, /\n\n\[Vibe64: The person chose Resume: carry on with the pass\. Continue Security pass: step 2 of 6 \(vibe64-helper pass status\)\.\]$/u);
  assert.equal(sent.displayMessage, "Resume");
  // With no run open, Resume with no plan is refused as before.
  await fake.abandon(f.context, { pass: "security-pass", reason: "Stopped." });
  f.metadata.assistant_routing_request = JSON.stringify({ ...f.state(), status: "complete", stopped: true });
  await assert.rejects(f.service.send("session-1", message("resume-2", "Resume", { planAction: "resume" }), f.context),
    { code: "vibe64_assistant_routing_plan_not_running" });
});

test("a new pass is refused unsent while another pass's run is open, naming it and what carries it on", async (t) => {
  const fake = createFakeGenesisPassRun({ titles: TITLES, masterOrder: GENESIS_MASTER_PASS.passes });
  // Genesis keeps one run per pass: another pass's start would succeed beside the open run.
  const perPass = Object.freeze({ ...fake, start: async (context, input) => {
    fake.calls.push(["start", input]);
    return { run: { pass: input.pass, title: TITLES[input.pass], runId: `${input.pass}-2`, startCommit: fake.head, request: input.request, queueId: null } };
  } });
  const f = await fixture(t, { mode: "senior" }, { readyPlan: false, passRun: perPass });
  await fake.start(f.context, { pass: "security-pass", scope: { kind: "whole" }, request: "Security pass the whole app." });
  const before = calls(fake, "start").length;
  await assert.rejects(f.service.send("session-1", message("pass-1", "Deslop"), f.context), {
    code: "vibe64_assistant_routing_pass_run_open", delivery: "not-sent",
    message: "Security pass's run is still open, and Deslop would start beside it. Send a message to carry Security pass " +
      "on, or Abandon it in Passes to start Deslop; vibe64-helper pass status shows where it got."
  });
  await assert.rejects(f.service.send("session-1", message("passes-1", "Run them.", { passes: ["deslop", "security-pass"], passRun: "whole" }), f.context),
    { code: "vibe64_assistant_routing_pass_run_open", delivery: "not-sent" });
  assert.equal(calls(fake, "start").length, before, "no second run started");
  assert.equal(calls(fake, "queueAdd").length, 0);
  assert.deepEqual([f.sends.length, f.state()], [0, null], "nothing sent or admitted");
});

// F30 (live, 26 Dec 2026): a Data pass's report never landed under load, the person's next message became an ordinary
// request (Genesis's status, read under load, failed and was taken for no run open), its complete took the plain path,
// and the Passes page's Data pass since it last ran was then refused for Data pass's own open run.
test("a status Genesis can't read is read again once; still unreadable, the message is refused unsent, never sent beside the run", async (t) => {
  const fake = createFakeGenesisPassRun({ titles: TITLES, masterOrder: GENESIS_MASTER_PASS.passes });
  let failures = 0;
  const flaky = Object.freeze({ ...await keptState(t, fake), status: async (...args) => {
    if (failures > 0) {
      failures -= 1;
      throw new Error("git rev-parse HEAD timed out");
    }
    return fake.status(...args);
  } });
  const f = await fixture(t, { mode: "senior" }, { readyPlan: false, passRun: flaky });
  const started = await fake.start(f.context, { pass: "data-pass", scope: { kind: "whole" }, request: "Data pass the whole app." });
  const ordinary = { messageId: "other-1", status: "complete", delivery: "accepted", input: { message: "What changed?" },
    mode: "senior", steering: [], schemaVersion: 8 };
  f.metadata.assistant_routing_request = JSON.stringify(ordinary);
  // Unreadable once: read again, and the message carries the run on.
  failures = 1;
  await f.service.send("session-1", message("carry-1", "Carry on, please."), f.context);
  assertPassRequest(f, "data-pass", passRunFrom(started), "carried on after one failed read");
  // Unreadable twice: refused unsent, saying why; nothing is admitted or sent.
  f.metadata.assistant_routing_request = JSON.stringify(ordinary);
  const sends = f.sends.length;
  failures = 2;
  await assert.rejects(f.service.send("session-1", message("carry-2", "Carry on, please."), f.context), {
    code: "vibe64_assistant_routing_pass_status_unreadable", delivery: "not-sent",
    message: "Vibe64 couldn't read the open pass run's state: git rev-parse HEAD timed out; send again."
  });
  assert.equal(f.state().messageId, "other-1", "no ordinary request beside the open run");
  assert.equal(f.sends.length, sends);
  // The person's Resume is refused the same way, never told there's nothing to resume.
  failures = 2;
  await assert.rejects(f.service.send("session-1", message("resume-1", "Resume", { planAction: "resume" }), f.context),
    { code: "vibe64_assistant_routing_pass_status_unreadable", delivery: "not-sent" });
  // And so is a pass request, which would otherwise start beside a run it couldn't see.
  failures = 2;
  await assert.rejects(f.service.send("session-1", message("pass-1", "Deslop"), f.context),
    { code: "vibe64_assistant_routing_pass_status_unreadable", delivery: "not-sent" });
  assert.equal(calls(fake, "start").length, 1, "no second run started");
});

test("the same pass asked again while its run is open carries that run on, with the person's words shown", async (t) => {
  const { f, fake } = await passFixture(t);
  await f.service.send("session-1", message("pass-1", "Quality pass the whole app.", { genesisTask: "quality-pass" }), f.context);
  const run = f.state().passRun;
  // Its turn ended without its report landing; the person's Run in Passes, since it last ran, comes next.
  f.metadata.assistant_routing_request = JSON.stringify({ ...f.state(), status: "complete", stopped: true, review: false });
  const words = "Quality pass: the changes since it last completed.";
  await f.service.send("session-1", message("pass-2", words, { genesisTask: "quality-pass", passRun: "since-last" }), f.context);
  assert.equal(calls(fake, "start").length, 1, "no second run");
  assert.equal(f.state().messageId, "pass-2");
  assertPassRequest(f, "quality-pass", run, "carried on");
  const sent = f.sends.at(-1).input;
  assert.equal(sent.displayMessage, words);
  assert.match(sent.message, /^\[Vibe64: The person asked for Quality pass again while its run is open: carry that run on, never start another\. Continue Quality pass: step \d of 6 \(vibe64-helper pass status\)\.\]$/mu);
});

test("a run whose first prompt never left is reused for the same pass, and abandoned for another", async (t) => {
  const neverSent = (f) => {
    const { turnId: _turnId, attemptedMessageId: _attempted, ...state } = f.state();
    f.metadata.assistant_routing_request = JSON.stringify({ ...state, status: "complete", delivery: "failed" });
  };
  const same = await passFixture(t);
  await same.f.service.send("session-1", message("pass-1", "Deslop"), same.f.context);
  const run = same.f.state().passRun;
  neverSent(same.f);
  await same.f.service.send("session-1", message("pass-2", "Deslop"), same.f.context);
  assert.equal(calls(same.fake, "start").length, 1, "the run Genesis keeps is reused");
  assertPassRequest(same.f, "deslop", run, "reused");

  const other = await passFixture(t);
  await other.f.service.send("session-1", message("pass-1", "Deslop"), other.f.context);
  const unsent = other.f.state().passRun;
  neverSent(other.f);
  await other.f.service.send("session-1", message("pass-2", "Quality pass the whole app.", { genesisTask: "quality-pass" }), other.f.context);
  assert.deepEqual(calls(other.fake, "abandon"), [{ pass: "deslop",
    reason: "Its first prompt never reached the AI; the person asked for the pass again." }]);
  assert.equal(other.f.state().passRun.pass, "quality-pass");
  assert.notEqual(other.f.state().passRun.runId, unsent.runId);
});

// The review of passes out of plans (26 Dec 2026, L9): the pass-run pages followed the saved request during a start,
// which is still the one before it, so a Master pass after a single pass's request published no page and the chat had
// no link. The start's own answer names the Master pass's queue, and the link joins the chat of the request being admitted.
test("a Master pass started after another pass's request publishes its page, and the chat shows its link", async (t) => {
  const pages = [];
  const page = { title: "Master pass", link: "https://pages.example/master" };
  const { f, fake } = await passFixture(t, { passRunChanged: async (change) => {
    pages.push(change);
    return change.request?.task === "master-pass" ? page : null;
  } });
  await f.service.send("session-1", message("pass-1", "Deslop"), f.context);
  await fake.abandon(f.context, { pass: "deslop", reason: "Done with it." });
  f.metadata.assistant_routing_request = JSON.stringify({ ...f.state(), status: "complete" });
  await f.service.send("session-1", message("master-1", "Master pass"), f.context);
  assert.ok(pages.some((change) => change.request?.task === "master-pass" && change.request.messageId === "queue-1"),
    JSON.stringify(pages.map((change) => change.request?.task)));
  const link = [...f.notices.values()].map((turn) => turn.system.text).find((text) => text?.startsWith("Master pass started."));
  assert.ok(link?.includes(page.link), "the chat shows the page's link");
});
