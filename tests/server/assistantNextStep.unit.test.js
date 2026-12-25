import assert from "node:assert/strict";
import test from "node:test";
import { assistantRoutingStatusLabel } from "@local/vibe64-runtime/shared/assistantRouting";
import { assistantNextStep } from "../../packages/vibe64-terminals/src/shared/assistantNextStep.js";
import { CHECK_FAILED_AFTER_FIX, planWaiting } from "../../packages/vibe64-terminals/src/shared/planState.js";
import { turnStopSentence } from "../../packages/vibe64-terminals/src/shared/turnStopText.js";

// A saved request that ended (a request never waits, 10 Dec 2026): it runs or it ended.
const request = (stage, delivery, fields = {}) => ({ messageId: "workflow", status: "complete", stage, workflow: true, delivery,
  resolvedMode: "senior", followup: { messageId: "followup" }, assignments: {}, ...fields });
const plannedPlan = { status: "active", revision: "saved-plan" };
const implementing = { step: "implementation", items: 3, built: 1, tested: 0, working: [], ready: [{ item: 2, title: "Replies join their thread" }],
  blocked: [], waiting: [{ item: 3, title: "Old messages move over" }] };
const built = { step: "review", items: 3 };
// Times as the person reads them, fixed for the test: "13:32" for any time.
const clock = () => "13:32";
const next = (input) => assistantNextStep({ clock, ...input });
const checkAction = (fields = {}) => ({ kind: "check", label: "Check delivery", enabled: true, waits: "", progress: "", ...fields });
// A plan's v2 record (shared/planState.js): on until the person pauses it, its phase, and why it waits, when it does.
const record = (fields = {}) => ({ schemaVersion: 2, on: true, phase: "building", at: "2026-12-15T09:00:00.000Z", ...fields });
const waits = (waiting, fields = {}) => record({ waiting: planWaiting(waiting), ...fields });
const PAUSE = { kind: "pause", label: "Pause", progress: "" };
const RETRY = { kind: "retry", label: "Retry", enabled: true, waits: "", progress: "" };
const STOP = { kind: "stop", label: "Stop" };

// A request never waits for a Continue (10 Dec 2026): one that ended says what went wrong and the person's next message
// goes on; its only actions are Implement plan (a plan not yet approved) and Check delivery (a step that may have left).
test("a request that ended has no Continue at any stage: Check delivery and Implement plan are its only actions", () => {
  for (const stage of ["planning", "implementation", "review", "pass"]) {
    assert.equal(next({ request: request(stage, "pending") }), null, `${stage}: nothing to say, no card`);
    const ended = next({ request: request(stage, "pending", { error: "The AI ended its turn without reporting. Send a message to go on." }) });
    assert.deepEqual([ended.state, ended.primary, ended.secondary], ["notice", null, null], stage);
    assert.equal(ended.supporting, "The AI ended its turn without reporting. Send a message to go on.");
  }
  // Check delivery only reads the saved attempt, so it works while other work holds the chat.
  assert.deepEqual(next({ request: request("implementation", "uncertain"), busy: "turn" }).primary, checkAction());
  const planning = request("planning", "pending", { workPlan: plannedPlan });
  const unapproved = { ...implementing, built: 0 };
  assert.deepEqual(next({ request: planning, step: unapproved, mode: "auto", busy: "turn" }).primary,
    { kind: "implement", label: "Implement plan", enabled: false, waits: "available when this answer ends", progress: "" });
  // A Senior or Junior chat's plan is approved the same way (21 Dec 2026, mobilynet: its approval was only a message).
  assert.equal(next({ request: planning, step: unapproved, mode: "senior" }).primary?.kind, "implement", "a direct chat's plan has Implement plan too");
  // A pressed action shows its own progress, not a wait.
  assert.equal(next({ request: planning, step: unapproved, mode: "auto", pendingAction: "implement" }).primary.progress, "Starting…");
  assert.equal(next({ request: request("review", "uncertain"), pendingAction: "check" }).primary.progress, "Checking…");
  // Nothing of a request that ended runs, so no card of its has a Stop.
  assert.equal(next({ request: request("implementation", "uncertain") }).secondary, null);
  assert.equal(next({ request: request(null, "failed", { followup: null, workflow: false, error: "Reconnect the AI" }) }), null);
  assert.equal(next({}), null);
});

test("every request state offers at most one action, pressable only when nothing holds it, and never a Stop: nothing of it runs", () => {
  const states = [
    request("implementation", "pending"),
    request("implementation", "pending", { stopped: true }),
    request("implementation", "accepted", { stopped: true, followup: null, error: "Paused at your request." }),
    request("review", "pending"),
    request("pass", "accepted", { followup: null, pass: { title: "Security pass", item: "- [ ] Security pass" },
      error: "Security pass can't run: Genesis is too old." }),
    request("implementation", "uncertain"),
    request("planning", "pending", { workPlan: plannedPlan }),
    request("planning", "pending"),
    request(null, "accepted", { workflow: false, followup: null, error: "The implementation turn interrupted. Resume when ready." }),
    request("implementation", "pending", { stopped: true, followup: null }),
    request(null, "failed", { workflow: false, followup: null, error: "Reconnect the AI" })
  ];
  for (const state of states) {
    for (const busy of ["", "turn", "message", "voice"]) {
      for (const pendingAction of ["", "check", "implement"]) {
        for (const mode of ["auto", "senior"]) {
          const step = next({ request: state, step: implementing, mode, busy, pendingAction });
          const where = JSON.stringify({ state, busy, pendingAction, mode, step });
          if (!step) continue;
          assert.notEqual(step.secondary?.kind, "stop", where);
          assert.ok(!["paused", "waiting"].includes(step.state), where);
          if (!step.primary) continue;
          assert.ok(["Implement plan", "Check delivery"].includes(step.primary.label), where);
          assert.equal(step.primary.enabled, !step.primary.waits && !step.primary.progress, where);
          if (!step.primary.enabled) assert.ok(step.primary.waits || step.primary.progress, where);
        }
      }
    }
  }
});

test("each request that ended says what happened: interrupted, stopped, unconfirmed", () => {
  const interrupted = request("implementation", "pending", { error: "The connection to the AI was lost. Send a message to go on.",
    interruptions: [{ at: "2026-11-29T13:32:00.000Z", cause: "connection" }] });
  const ended = next({ request: interrupted, step: implementing });
  assert.deepEqual([ended.state, ended.headline, ended.supporting, ended.primary],
    ["notice", "Stopped before it finished.", "The connection to the AI was lost. Send a message to go on.", null]);
  assert.equal(ended.details, "", "its error is its reason, not repeated under Details");
  // The person's Stop ended it: nothing waits, so no card of its own (its chat's stop entry says who stopped it); a plan
  // it carried stays on and waits for them in its own record (planState.js): Retry, or their next message, carries it on.
  assert.equal(next({ request: request("review", "pending", { stopped: true }) }), null);
  const stoppedTurn = { ...built, planState: waits({ kind: "ended", why: "you stopped the AI's turn" }) };
  const plan = next({ request: request("review", "pending", { stopped: true }), step: stoppedTurn, planControls: true });
  assert.deepEqual([plan.state, plan.headline, plan.primary, plan.secondary?.kind], ["waiting", "Waiting for you: you stopped the AI's turn", RETRY, "pause"]);
  const unconfirmed = next({ request: request("review", "uncertain"), step: built });
  assert.deepEqual([unconfirmed.state, unconfirmed.headline, unconfirmed.primary.label],
    ["unconfirmed", "Did the AI get Review and Deslop?", "Check delivery"]);
  const plain = next({ request: request(null, "uncertain", { workflow: false }) });
  assert.equal(plain.headline, "Did the AI get your request?");
});

// Nothing resumes a request by itself (7 Dec 2026): whatever it saved (a resume time, a usage limit's reset, an AI
// account's wait, a step a planned restart owed), one that ended says what happened, with no action and nothing
// saying it starts by itself.
test("a request that ended never says it goes on by itself, whatever it saved", () => {
  const ended = (fields) => next({ request: request("implementation", "pending", { error: "The connection to the AI was lost. Send a message to go on.",
    interruptions: [{ at: "2026-11-29T13:32:00.000Z", cause: "connection" }], ...fields }), step: implementing });
  for (const [what, fields] of [
    ["a timed resume", { resumeAt: "2026-11-29T13:35:00.000Z" }],
    ["a usage limit's reset", { resumeAt: "2026-11-30T15:31:00.000Z",
      interruptions: [{ at: "2026-11-30T14:39:10.000Z", cause: "usage-limit", resetAt: "2026-11-30T15:30:00.000Z" }] }],
    ["an AI account's wait", { followup: { messageId: "resume", awaitsAccount: true },
      interruptions: [{ at: "2026-11-29T13:32:00.000Z", cause: "sign-in", awaitsAccount: "resume" }] }],
    ["a step a planned restart owed", { followup: { messageId: "f", owed: true } }]
  ]) {
    const card = ended(fields);
    assert.deepEqual([card.state, card.primary, card.secondary], ["notice", null, null], `${what}: ${JSON.stringify(card)}`);
    assert.doesNotMatch(JSON.stringify(card), /by itself|resumes it|Continue/u, what);
  }
});

test("decisions come first: questions and Implement plan; a finished plan asks nothing", () => {
  const questions = next({ request: request("implementation", "pending"), step: implementing, questions: 2 });
  assert.deepEqual([questions.state, questions.headline, questions.primary], ["needs-you", "Needs you: 1 of 3 built, 0 tested · Replies join their thread", null]);
  assert.match(questions.supporting, /^It asked 2 questions\. Answer below/u);
  const ready = next({ request: request("planning", "pending", { workPlan: plannedPlan }), step: { ...implementing, built: 0 }, mode: "auto" });
  // The headline carries the item count, so the card closed to its one line still says what Implement plan starts.
  assert.deepEqual([ready.state, ready.headline, ready.supporting, ready.primary.label, ready.secondary],
    ["plan-ready", "Plan ready: 3 items", "Implement plan starts Replies join their thread.", "Implement plan", { kind: "view-plan", label: "View plan" }]);
  // Independent items start together: Implement plan names every ready one.
  const together = next({ request: request("planning", "pending", { workPlan: plannedPlan }), mode: "auto",
    step: { ...implementing, built: 0, ready: [{ item: 2, title: "Console message" }, { item: 4, title: "Credit grants" }] } });
  assert.deepEqual([together.headline, together.supporting], ["Plan ready: 3 items", "Implement plan starts Console message and Credit grants."]);
  // A plan the person hasn't approved, once what answered since has ended or they stopped it: Implement plan, in Auto.
  const unstarted = { ...implementing, built: 0 };
  const awaiting = { ...request("implementation", "accepted", { status: "complete", followup: null, planAwaitsApproval: { revision: "saved-plan" } }) };
  for (const [label, saved] of [["answered", awaiting], ["stopped", { ...awaiting, stopped: true }]]) {
    const card = next({ request: saved, step: unstarted, mode: "auto" });
    assert.deepEqual([card.state, card.supporting, card.primary?.kind, card.primary?.enabled], ["plan-ready",
      "Implement plan starts Replies join their thread.", "implement", true], label);
  }
  // Not while that answer runs, nor in a Custom chat (where Vibe64 starts no building turn), nor once the plan is finished.
  assert.notEqual(next({ request: { ...awaiting, status: "working" }, step: unstarted, mode: "auto", busy: "turn" })?.state, "plan-ready");
  assert.equal(next({ request: awaiting, step: unstarted, mode: "custom", planControls: true })?.primary ?? null, null);
  // 21 Dec 2026, mobilynet: a plan saved in a Senior chat read "Plan ready: approve it to start …" with no Implement
  // anywhere. Every stop shows its action: a Senior or Junior chat's plan, one with no request of its own (or one that
  // isn't the plan's), and one whose AI asked a question beside it all offer Implement plan.
  for (const mode of ["senior", "junior"]) {
    assert.deepEqual([next({ request: awaiting, step: unstarted, mode }).state, next({ request: awaiting, step: unstarted, mode }).primary?.kind],
      ["plan-ready", "implement"], mode);
  }
  const bare = next({ step: unstarted, mode: "auto", planControls: true });
  assert.deepEqual([bare.headline, bare.primary?.kind, bare.primary?.enabled], ["Plan ready: approve it to start Replies join their thread", "implement", true]);
  const asking = next({ request: awaiting, step: unstarted, mode: "auto", planControls: true, questions: 1 });
  assert.deepEqual([asking.state, asking.primary?.kind], ["needs-you", "implement"]);
  assert.notEqual(next({ request: awaiting, step: { step: "completed" }, mode: "auto" })?.state, "plan-ready");
  const asked = { messageId: "finished-plan", status: "complete", stage: "review", workflow: true, delivery: "accepted",
    resolvedMode: "senior", wholeChecks: { status: "asked", plan: "Threads" } };
  // A request an earlier release left asking about the full test suite shows no question any more.
  for (const status of ["asked", "declined", "offered"]) {
    const card = next({ request: { ...asked, wholeChecks: { status, plan: "Threads" } }, step: { step: "completed" } });
    assert.ok(!card?.primary && !JSON.stringify(card || {}).includes("full test suite"), status);
  }
});

test("with nothing waiting, a plan's line is a fact with no action; a goal waits for Continue; lost progress offers Continue", () => {
  const building = next({ step: { ...built, planState: record() }, planControls: true });
  assert.deepEqual([building.state, building.headline, building.primary], ["plan", "Plan: working · Review and Deslop", null]);
  const finished = next({ step: { step: "completed" } });
  assert.deepEqual([finished.state, finished.headline, finished.supporting, finished.primary], ["finished", "Plan done", "", null]);
  const goal = next({ goal: { status: "paused", objective: "Ship the threads report" } });
  assert.deepEqual([goal.state, goal.headline, goal.supporting, goal.next], ["goal", "Goal paused", "Continue starts its next turn.", "Goal: Ship the threads report"]);
  assert.deepEqual(goal.primary, { kind: "goal", label: "Continue", enabled: true, waits: "", progress: "" });
  // A goal's Continue is a goal command, so as the Goal menu's Resume goal did it goes while an answer runs (a Codex goal
  // paused mid-answer), and waits only for the person's message being sent.
  const midAnswer = next({ goal: { status: "paused" }, running: true, busy: "turn" });
  assert.deepEqual(midAnswer.primary, { kind: "goal", label: "Continue", enabled: true, waits: "", progress: "" });
  assert.deepEqual(next({ goal: { status: "paused" }, busy: "message" }).primary,
    { kind: "goal", label: "Continue", enabled: false, waits: "available once your message is sent", progress: "" });
  const limited = next({ goal: { status: "usageLimited", resumesAt: 1_800_000_000 } });
  assert.deepEqual([limited.headline, limited.supporting, limited.primary.label], ["Goal waits for the usage limit", "Vibe64 continues it at 13:32.", "Continue"]);
  assert.equal(next({ goal: { status: "usageLimited", outOfCredit: true } }).headline, "Goal out of credit");
  const role = next({ goal: { status: "blocked" }, goalNeedsRole: true });
  assert.deepEqual([role.headline, role.supporting, role.primary], ["Goal blocked", "Choose Senior or Junior to continue it.", null]);
  for (const status of ["active", "complete", "budgetLimited"]) assert.equal(next({ goal: { status } }), null, status);
  const lost = next({ observationLost: true });
  assert.deepEqual([lost.state, lost.primary.kind, lost.primary.label], ["lost", "lost", "Continue"]);
});

// 7 Dec 2026: a plan not running with items built (an older editor's half-built plan, or one whose record a failed
// archive cleared) showed no way on. Since 15 Dec 2026 it goes on with Implement plan, never Retry; and since 21 Dec 2026
// so does one nothing of which is built, whatever request came last (mobilynet: no Implement anywhere).
test("a plan not running and no record offers Implement plan, built or not", () => {
  for (const step of [{ ...implementing }, built]) {
    const ready = next({ step, planControls: true });
    assert.deepEqual([ready.state, ready.primary], ["plan", { kind: "implement", label: "Implement plan", enabled: true, waits: "", progress: "" }], step.step);
    assert.equal(next({ step, planControls: false }).primary, null, `${step.step}: not where the chat can't go on with it`);
    assert.equal(next({ step, planControls: true, busy: "message" }).primary.enabled, false);
  }
  assert.equal(next({ step: { ...implementing, built: 0 }, planControls: true }).primary?.kind, "implement");
});

test("what runs is a fact with Stop, and Pause beside it while a plan works or checks; the precedence keeps one step", () => {
  const running = next({ request: { status: "working", stage: "review", planReview: true }, step: { ...built, planState: record() }, running: true });
  assert.deepEqual([running.state, running.headline, running.supporting, running.primary, running.secondary],
    ["running", "Plan: working · Review and Deslop", "", null, STOP], "a chat that can't control its plan has Stop alone");
  assert.equal(next({ request: { status: "working", stage: "implementation" }, step: { ...implementing, planState: record() }, running: true }).headline,
    "Plan: working · 1 of 3 built");
  // Pause beside Stop: Stop ends the turn now and leaves the plan on; Pause holds the plan once what runs finishes. It
  // never waits for that turn.
  const pausable = next({ request: { status: "working", stage: "implementation" }, step: { ...implementing, planState: record() }, running: true,
    busy: "turn", planControls: true });
  assert.deepEqual([pausable.primary, pausable.secondary], [{ kind: "pause", label: "Pause", enabled: true, waits: "", progress: "" }, STOP]);
  assert.equal(next({ step: { ...implementing, planState: record() }, running: true, planControls: true, pendingAction: "pause" }).primary.progress,
    "Pausing…");
  assert.equal(next({ running: true }), null, "a plain chat's answer has the message box's own status");
  assert.equal(next({ step: { ...implementing, built: 0 }, running: true, planControls: true }).primary, null, "no Pause for a plan not started");
  // A turn runs beside a plan nobody has started yet (Senior still writing it, say): the bar never asks to approve it
  // while its ▶ and Stop speak for the running turn (8 Dec 2026, the owner: "it says approve it to start but it has
  // already started").
  const writing = next({ step: { ...implementing, built: 0 }, running: true });
  assert.equal(writing.state, "running");
  assert.doesNotMatch(writing.headline, /approve it to start/u);
  assert.match(writing.headline, /^Plan not started yet: /u);
  // A plan whose full test suite runs in the background, with no AI turn (a host's check runner): the running card with
  // Stop and Pause, with and without its part. Waiting, paused and done keep their cards.
  const checking = (planState) => next({ step: { step: "completed", planState }, planControls: true });
  for (const [planState, headline] of [
    [record({ phase: "checking" }), "Plan: waiting on background commands · the full test suite"],
    [record({ phase: "checking", part: { index: 2, count: 9, label: "lint" } }), "Plan: waiting on background commands · the full test suite, part 2 of 9 (lint)"]
  ]) {
    const card = checking(planState);
    assert.deepEqual([card.state, card.icon, card.headline, card.primary?.kind, card.secondary], ["running", "$playCircle", headline, "pause", STOP]);
  }
  assert.equal(checking(waits({ kind: "check-failed" }, { phase: "checking" })).state, "waiting");
  assert.equal(checking(record({ phase: "checking", on: false })).state, "paused");
  assert.equal(next({ step: { step: "completed" } }).state, "finished");
  // The AI's own turn that runs the suite (no host runner) names it in its words.
  assert.equal(next({ request: request("review", "uncertain", { wholeChecks: { status: "run" } }) }).headline, "Did the AI get the plan's full test suite?");
  const goal = { status: "paused" };
  assert.equal(next({ request: request("review", "pending"), step: implementing, questions: 1 }).state, "needs-you");
  assert.equal(next({ request: request("review", "pending", { error: "The AI ended its turn without reporting. Send a message to go on." }), goal }).state,
    "notice", "a request's error comes before a goal");
  assert.equal(next({ goal, running: true, observationLost: true, step: built, planControls: true }).state, "goal");
  assert.equal(next({ running: true, observationLost: true, step: built, planControls: true }).state, "running");
  assert.equal(next({ observationLost: true, step: built, planControls: true }).state, "lost");
  // A plan behind its work says so on its next line.
  const behind = next({ step: built, planControls: true, freshness: { behind: true, changed: "2 files changed since" } });
  assert.match(behind.headline, / · 2 files changed since the plan's last update$/u);
});

// A request never waits (10 Dec 2026): Stop stops what runs, and a card where nothing runs has none.
test("every card that shows work running has a Stop: the plan's Review and Deslop, a plan step, a goal's turn, any running line; nothing else has one", () => {
  const STOP = { kind: "stop", label: "Stop" };
  const review = request("review", "accepted", { planReview: true, followup: null });
  const asked = { ...review, awaitingAnswer: true };
  const cards = {
    "the plan's Review and Deslop": next({ request: { ...review, status: "working" }, step: built, running: true }),
    "a plan step": next({ request: { status: "working", stage: "implementation" }, step: implementing, running: true }),
    "a goal's turn": next({ goal: { status: "active" }, step: implementing, running: true }),
    "any running line": next({ step: built, running: true })
  };
  for (const [what, card] of Object.entries(cards)) assert.deepEqual(card?.secondary, STOP, `${what}: ${JSON.stringify(card)}`);
  assert.equal(cards["the plan's Review and Deslop"].state, "running");
  // Nothing runs: no Stop. A request that ended asking the person (their reply, or any message, goes on), one stopped,
  // a step left unsent, questions with no request.
  const idle = {
    "a review that ended asking the person": next({ request: asked, step: built }),
    "stopped": next({ request: { ...asked, stopped: true, awaitingAnswer: undefined }, step: built }),
    "a step left unsent": next({ request: request("implementation", "pending", { error: "The AI ended its turn without reporting." }), step: implementing }),
    "a built plan": next({ step: built, planControls: true }),
    "a waiting plan": next({ step: { ...built, planState: waits({ kind: "question" }) }, planControls: true }),
    "a paused plan": next({ step: { ...built, planState: record({ on: false }) }, planControls: true }),
    "the plan's step": next({ step: implementing }),
    "lost progress": next({ observationLost: true }),
    "questions with no request waiting": next({ step: implementing, questions: 2 })
  };
  for (const [what, card] of Object.entries(idle)) assert.notEqual(card?.secondary?.kind, "stop", `${what}: ${JSON.stringify(card)}`);
  assert.equal(idle["a review that ended asking the person"].state, "needs-you");
});

// A plan is on until the person pauses it (15 Dec 2026). Paused shows its progress and Resume, which only the person
// presses; Paused hides why it waited, which shows again on Resume. Resume is never held by the turn Pause let finish.
test("a paused plan is its progress with Resume, never held by a turn, and Stop beside it while that turn runs", () => {
  const paused = { ...built, planState: waits({ kind: "question" }, { on: false }) };
  const card = next({ step: paused, planControls: true });
  assert.deepEqual([card.state, card.icon, card.headline, card.supporting, card.next],
    ["paused", "$pause", "Paused · 3 of 3 built", "Resume carries the plan on.", ""]);
  assert.deepEqual([card.primary, card.secondary], [{ kind: "resume", label: "Resume", enabled: true, waits: "", progress: "" }, null]);
  assert.ok(!("stopped" in card), "no Stopped card any more");
  const running = next({ step: paused, planControls: true, running: true, busy: "turn" });
  assert.deepEqual([running.primary.enabled, running.primary.waits, running.secondary], [true, "", STOP]);
  assert.deepEqual(next({ step: paused, planControls: true, busy: "message" }).primary.waits, "available once your message is sent");
  assert.equal(next({ step: paused, planControls: true, pendingAction: "resume" }).primary.progress, "Resuming…");
  // A completed plan paused before its final check passed has no items left to count.
  const pausedChecking = next({ step: { step: "completed", planState: record({ phase: "checking", on: false }) }, planControls: true });
  assert.equal(pausedChecking.headline, "Paused · every item built");
  // Paused during its final check, which still runs to its end with no AI turn: its Stop stays beside Resume, as the
  // running card's was, until the check records its result.
  assert.deepEqual([pausedChecking.primary?.kind, pausedChecking.secondary], ["resume", STOP]);
  assert.equal(next({ step: { step: "completed", planState: waits({ kind: "check-failed" }, { phase: "checking", on: false }) },
    planControls: true }).secondary, null, "a check that ended has nothing to stop");
  // A paused plan's card comes before the AI's questions (which wait in the message box) and a request's error.
  assert.equal(next({ step: paused, planControls: true, questions: 1 }).state, "paused");
  assert.equal(next({ step: paused, planControls: true,
    request: request("implementation", "pending", { planInvolved: true, error: "The AI ended its turn without reporting." }) }).state, "paused");
  assert.equal(next({ step: paused }).primary, null, "where Main chat can't go on with a plan, it only says so");
});

// The plan waits for the person, still on: "Waiting for you: <why>" (or, for the AI's wait for something outside the
// chat, "Waiting for: <what>", the owner's choice, 15 Dec 2026), and under it that their next message carries it on.
// Every stop shows its reason and Retry (the owner, 21 Dec 2026), which goes on with the plan's next step at once, as the
// person's next message does; Pause holds it. A failed check's message, first lines and log stay
// in the plan's record, for the AI, whose reply says why (the owner, 9 Dec 2026); a wait no AI explains keeps its
// message in Details.
test("a waiting plan says why with Retry and Pause, its next message carrying it on too; no Fix it, nothing goes on by itself", () => {
  const message = "The plan's final check stopped at its first failing part: unit tests (npm test) exited 1.";
  const failed = { ...built, planState: waits({ kind: "check-failed", why: CHECK_FAILED_AFTER_FIX, message, part: "unit tests",
    firstLines: ["✖ rejects a blank name"], checkId: "c-8" }, { phase: "checking", automaticFix: "used" }) };
  const card = next({ step: failed, planControls: true });
  assert.deepEqual([card.state, card.icon, card.headline, card.supporting, card.details],
    ["waiting", "$pending", "Waiting for you: the final check still fails after one fix", "Your next message carries the plan on.", ""]);
  assert.deepEqual([card.primary, card.secondary], [RETRY, PAUSE]);
  assert.doesNotMatch(JSON.stringify(card), /vibe64-helper|rejects a blank name|npm test|c-8|Fix it/u);
  assert.ok(!("stopped" in card), "no Stopped card any more");
  // Every wait reads its own line; only those no AI explains keep their message, in Details.
  for (const [waiting, headline, details] of [
    [{ kind: "question", message: "Which database?" }, "Waiting for you: the AI asked you something", ""],
    [{ kind: "ended", why: "you stopped the AI's turn", message: "Stopped at your request." }, "Waiting for you: you stopped the AI's turn",
      "Stopped at your request."],
    [{ kind: "stalled", message: "Two turns reported no progress: the tests need a database." }, "Waiting for you: 2 turns without progress",
      "Two turns reported no progress: the tests need a database."],
    [{ kind: "interrupted", message: "The AI's turn stopped when Vibe64 restarted." }, "Waiting for you: the AI's turn was interrupted",
      "The AI's turn stopped when Vibe64 restarted."],
    [{ kind: "check-not-run", message: "The test machine refused the check." }, "Waiting for you: the final check couldn't run", ""],
    [{ kind: "check-stopped" }, "Waiting for you: the final check was stopped", ""],
    [{ kind: "check-stale" }, "Waiting for you: the code changed while the final check ran", ""],
    [{ kind: "outside", why: "the DNS change to propagate", message: "Waiting for DNS." }, "Waiting for: the DNS change to propagate", ""]
  ]) {
    const waiting1 = next({ step: { ...built, planState: waits(waiting) }, planControls: true });
    assert.deepEqual([waiting1.state, waiting1.headline, waiting1.supporting, waiting1.details, waiting1.primary, waiting1.secondary],
      ["waiting", headline, "Your next message carries the plan on.", details, RETRY, PAUSE], waiting.kind);
  }
  assert.equal(next({ step: failed, planControls: true, pendingAction: "pause" }).secondary.progress, "Pausing…");
  assert.equal(next({ step: failed, planControls: true, pendingAction: "retry" }).primary.progress, "Retrying…");
  // 21 Dec 2026, mobilynet: while a turn still runs beside the wait (Vibe64's own explaining why the check couldn't run),
  // that turn is the state: Stop, and Retry held until it ends; never "Waiting for you" with nothing to press.
  const notRun = { ...built, planState: waits({ kind: "check-not-run", message: "No test machine can take it." }, { phase: "checking" }) };
  const explaining = next({ step: notRun, planControls: true, running: true, busy: "turn" });
  assert.deepEqual([explaining.state, explaining.headline, explaining.secondary],
    ["running", "Plan: working · the final check couldn't run", STOP]);
  assert.deepEqual(explaining.primary, { ...RETRY, enabled: false, waits: "available when this answer ends" });
  // The waiting card comes before a request's error; where Main chat can't control the plan (a lesson's goal, a team
  // member's chat), it only says so.
  assert.equal(next({ step: failed, planControls: true,
    request: request("implementation", "pending", { planInvolved: true, error: "The AI ended its turn without reporting." }) }).state, "waiting");
  const elsewhere = next({ step: failed });
  assert.deepEqual([elsewhere.state, elsewhere.primary, elsewhere.secondary], ["waiting", null, null]);
  assert.equal(next({ step: notRun, running: true }).primary, null, "where Main chat can't control the plan, no Retry");
});

// While the plan is on, the AI's questions are the plan's own wait: the person's reply is its next turn, which answers
// them first and then carries the plan on. Off (paused or no plan), a question is an ordinary request's.
test("a question asked while the plan is on reads Waiting for you, and the person's reply carries the plan on", () => {
  for (const asked of [{ questions: 1 }, { request: request("implementation", "accepted", { awaitingAnswer: true }) }]) {
    for (const planState of [record(), waits({ kind: "question" })]) {
      const card = next({ step: { ...implementing, planState }, planControls: true, ...asked });
      const label = JSON.stringify({ asked, planState });
      assert.equal(card.state, "needs-you", label);
      assert.match(card.headline, /^Waiting for you: /u, label);
      assert.match(card.supporting, /(Answer|Reply) below; your reply carries the plan on\.$/u, label);
      assert.deepEqual([card.primary, card.secondary], [null, PAUSE], label);
    }
  }
  const off = next({ step: implementing, questions: 1, request: request("implementation", "pending") });
  assert.deepEqual([off.headline, off.supporting], ["Needs you: 1 of 3 built, 0 tested · Replies join their thread",
    "It asked 1 question. Answer below; your reply goes back to it."]);
});

// Who or what stopped a request, and when, on the viewer's clock, for everyone who reads the chat: the person who pressed
// Stop by name, never "you"; a stop no person made says what made it. A request the person stopped has ended, so it has
// no card of its own (10 Dec 2026): its chat's stop entry and the snackbar say it, with these words, and its status says
// "Stopped." to everyone.
test("a stopped request has no card of its own; who or what stopped it is named, and when, never you", () => {
  const at = "2026-12-03T14:03:00.000Z";
  const stopped = (stoppedBy) => request("implementation", "accepted", { followup: null, stopped: true, stoppedBy });
  for (const by of ["person", "application", "shutdown", "timeLimit"]) {
    assert.equal(next({ request: stopped({ by, name: "Ana", at }) }), null, by);
    assert.equal(assistantRoutingStatusLabel(stopped({ by, name: "Ana", at })), "Stopped.", by);
  }
  assert.equal(turnStopSentence({ by: "person", name: "Ana", at }, clock), "Stopped by Ana at 13:32.");
  assert.equal(turnStopSentence({ by: "person", at }, clock), "Stopped by someone at 13:32.");
  assert.equal(turnStopSentence({ by: "application", at }, clock), "Stopped by the application at 13:32.");
  assert.equal(turnStopSentence({ by: "shutdown", at }, clock), "Stopped when the application shut down, at 13:32.");
  assert.equal(turnStopSentence({ by: "timeLimit", at }, clock), "The conversation request exceeded its time limit (at 13:32).");
  assert.equal(turnStopSentence({ by: "person", name: "Ana", at }, (value) => value === at ? "09:03" : "?"), "Stopped by Ana at 09:03.",
    "the viewer's own clock reads the stop's moment");
  for (const by of ["application", "shutdown", "timeLimit"]) assert.doesNotMatch(turnStopSentence({ by, at }, clock), /You stopped|Stopped by Ana/u);
});

// The card is one row: its headline is cut with an ellipsis on a phone, so the status comes first and a long item
// title is what is cut, never the word saying what waits or runs ("Item 3 of 6, Threads re…" said nothing).
test("a card's headline leads with its status, so a long item title is what the one-row card cuts", () => {
  const title = "Threads report: a panel beside the chats that lists every thread, its state and what it waits for, remembered paused";
  const long = { step: "implementation", items: 6, built: 2, tested: 1, working: [], ready: [{ item: 3, title }], blocked: [], waiting: [] };
  const work = `2 of 6 built, 1 tested · ${title}`;
  const cases = [
    ["Needs you", { request: request("implementation", "pending"), questions: 2 }],
    ["Needs you", { request: request("implementation", "accepted", { awaitingAnswer: true }) }]
  ];
  for (const [status, input] of cases) {
    const card = next({ step: long, ...input });
    assert.equal(card?.headline, `${status}: ${work}`, JSON.stringify({ status, card }));
  }
  // Without a stage there is no work to name: the assistant itself needs the person.
  assert.equal(next({ request: request(null, "pending", { workflow: false, awaitingAnswer: true }) }).headline, "The assistant needs you");
});

// A plan whose item 3 waited on the person showed "Waits for you: item undefined of 12," above the message box: a tab
// still running an older client, whose "item N of M" read a step the server no longer sends. What waits reads as the
// plan's own line does, "Plan: 11 of 12 built, … · waits for you on: …",
// naming each item that waits, whichever unbuilt items they are, never "item N of M", a missing value or a dangling comma.
test("what waits on the person reads as the plan's line does, naming each item that waits", () => {
  const blocked = { item: 3, title: "Staging has a shared files bucket", reason: "run npm run files:import on Staging's web" };
  const step = { step: "implementation", items: 12, built: 11, tested: 9, working: [],
    ready: [], blocked: [blocked], waiting: [] };
  const asked = next({ request: request("implementation", "pending"), step, questions: 1 });
  assert.equal(asked.headline, "Needs you: 11 of 12 built, 9 tested · waits for you on: Staging has a shared files bucket");
  // The items that wait are not the first unbuilt ones: item 1 is worked on, items 3 and 7 wait, each named.
  const several = { ...step, built: 9, working: [{ item: 1, title: "Onboarding's apps show their bot" }],
    blocked: [blocked, { item: 7, title: "Prices", reason: "" }] };
  assert.equal(next({ request: request("implementation", "pending"), step: several, questions: 1 }).headline,
    "Needs you: 9 of 12 built, 9 tested · working on: Onboarding's apps show their bot · waits for you on: Staging has a shared files bucket and Prices");
  // Nothing waits on the person: the card keeps its work.
  assert.equal(next({ request: request("implementation", "pending"), step: { ...step, blocked: [] }, questions: 1 }).headline,
    "Needs you: 11 of 12 built, 9 tested");
  assert.doesNotMatch(asked.headline, /undefined|item \d+ of|,\s*$/u);
});

// The line above the message box names the plan the queue starts next ("Next: <title>"), after the plan's own line or
// alone once no plan is current (a plan archived by hand leaves its queue waiting for Resume queue, which the line then
// says, as nothing starts it by itself), and says "(paused)" while the queue is paused.
test("the line above the message box names the next queued plan, and says when the queue is paused", () => {
  const queued = { title: "Registers, part 2.", paused: false };
  const pausedQueue = { title: "Registers, part 2", paused: true };
  const alone = next({ next: queued });
  assert.deepEqual([alone.state, alone.headline, alone.primary], ["plan", "Next: Registers, part 2 · Resume queue starts it", null]);
  assert.equal(next({ next: pausedQueue }).headline, "Next: Registers, part 2 (paused)");
  const working = next({ step: { ...implementing, planState: record() }, running: true, next: queued });
  assert.equal(working.headline, "Plan: working · 1 of 3 built · Next: Registers, part 2");
  const paused = next({ step: { ...implementing, planState: record({ on: false }) }, planControls: true, next: pausedQueue });
  assert.deepEqual([paused.state, paused.headline], ["paused", "Paused · 1 of 3 built · Next: Registers, part 2 (paused)"]);
  const ready = next({ step: implementing, planControls: true, next: queued });
  assert.deepEqual([ready.headline, ready.primary?.kind], ["Plan ready: 1 of 3 built · Next: Registers, part 2", "implement"]);
  const done = next({ step: { step: "completed" }, next: queued });
  assert.deepEqual([done.state, done.headline], ["finished", "Plan done · Next: Registers, part 2"]);
  // With nothing queued the line is as it was.
  assert.equal(next({ step: { ...implementing, planState: record() }, running: true, next: null }).headline, "Plan: working · 1 of 3 built");
  assert.equal(next({ next: null }), null);
});

// 22 Dec 2026, the owner, of the bar above the message box: "the least reliable in the universe" (digi/maxcast read
// "Plan: working · the AI ended its turn without reporting" while the AI worked). The bar is the engine's and the plan's:
// while a turn runs it is a pure function of the plan (its state, step and queue), nothing the request says (its error,
// its outcome, a question its AI may say more after, its delivery, a stop) changes it; and no line it shows, running
// or not, is one derived from a turn ending.
test("the bar while the engine runs is the plan's alone, and no line of it says a turn ended", () => {
  const plans = {
    none: null,
    building: { ...implementing, planState: record() },
    reviewing: { ...built, planState: record() },
    checking: { step: "completed", items: 3, planState: record({ phase: "checking" }) },
    "waiting (refused step)": { ...implementing, planState: waits({ kind: "ended", why: "the plan's next turn couldn't start" }) },
    "waiting (question)": { ...implementing, planState: waits({ kind: "question" }) },
    "waiting (no why)": { ...implementing, planState: waits({ kind: "ended" }) },
    paused: { ...implementing, planState: record({ on: false }) },
    ready: { ...implementing, built: 0 }
  };
  const requests = {
    none: null,
    unreported: { ...request("implementation", "accepted"), status: "working" },
    "ended with an error": request("implementation", "pending", { error: "The AI ended its turn without reporting. Send a message to go on." }),
    asked: request("implementation", "accepted", { awaitingAnswer: true }),
    unconfirmed: request("implementation", "uncertain", { attemptedMessageId: "followup" }),
    stopped: request("implementation", "accepted", { stopped: true, turnId: "turn-1" }),
    reported: { ...request("implementation", "accepted"), status: "working",
      outcome: { decision: "continue", explanation: "Two more items to go.", turnId: "turn-1" } }
  };
  const turnEnd = /ended its turn|without reporting|without finishing|without saying where it got/iu;
  for (const [planName, step] of Object.entries(plans)) {
    const alone = next({ step, running: true, planControls: true });
    for (const [requestName, saved] of Object.entries(requests)) {
      const card = next({ step, request: saved, running: true, planControls: true, questions: requestName === "asked" ? 1 : 0 });
      assert.deepEqual(card, alone, `running, ${planName}, ${requestName}`);
      assert.doesNotMatch(card?.headline || "", turnEnd, `running, ${planName}, ${requestName}`);
      if (step) assert.notEqual(card?.state, "needs-you", `running, ${planName}, ${requestName}: work, not the person's`);
      const idle = next({ step, request: saved, planControls: true });
      assert.doesNotMatch(idle?.headline || "", /ended its turn|without reporting|without finishing/iu, `idle, ${planName}, ${requestName}`);
    }
  }
  // A question gives way to the turn that runs; Vibe64's refusal still holds beside it.
  assert.equal(next({ step: plans["waiting (question)"], running: true, planControls: true }).headline, "Plan: working · 1 of 3 built");
  assert.equal(next({ step: plans["waiting (refused step)"], running: true, planControls: true }).headline,
    "Plan: working · the plan's next turn couldn't start");
});

// A Master pass waiting for the person (waitInMasterPass) is still going on: Save and Update wait for its end, so its
// "Needs you" card offers Stop, which ends it without a reply (the plan's review, second round, 23 Dec 2026).
test("a Master pass waiting for the person offers Stop beside the question", () => {
  const waiting = { messageId: "master-1", task: "master-pass", status: "working", delivery: "accepted", awaitingAnswer: true };
  const card = next({ request: waiting, questions: 1 });
  assert.deepEqual([card.state, card.secondary], ["needs-you", STOP]);
  assert.equal(next({ request: { ...waiting, task: "review" } }).secondary, null, "another request's question has no Stop");
});

// A running Master pass asks the person (waitInMasterPass: awaitingAnswer, its outcome and error cleared) whatever it
// waits for, so with no pass plan waiting for something else the card can't tell its AI's question from its AI's own
// wait: only an error the wait carries (2 turns without progress, a refused next pass or step) tells it apart. The
// catch-up reviews, 23 Dec 2026: one card read "It asked you something" and hid the stall's error; its fix then read
// "Waiting for you: the Master pass" for real questions the card's count can't see (answer choices, a question only in
// the turn's commentary, numbered questions the person dismissed). A wait with no error is a question, with Stop; one
// with an error says the Master pass waits, the error in Details with Report a problem, and Stop.
test("a Master pass waiting for the person says it asked, unless its wait carries an error", () => {
  const waiting = { messageId: "master-1", task: "master-pass", status: "working", stage: "implementation", delivery: "accepted",
    awaitingAnswer: true };
  const asked = "It asked you something. Reply below; your reply goes back to it.";
  // The card's `questions` counts only the numbered questions the chat offers, so each of these reaches it as 0.
  const questionsCases = {
    "answer choices offered, no plan": null,
    "a question only in the turn's commentary, no plan": null,
    "numbered questions the person dismissed, its pass plan completed": { step: "completed" },
    "the AI's own wait, no plan": null
  };
  for (const [name, step] of Object.entries(questionsCases)) {
    const card = next({ request: waiting, step, planControls: true });
    assert.deepEqual([card.state, card.supporting, card.primary, card.secondary], ["needs-you", asked, null, STOP], name);
  }
  for (const step of [null, { step: "completed" }]) {
    const numbered = next({ request: waiting, step, questions: 2 });
    assert.deepEqual([numbered.state, numbered.supporting, numbered.secondary],
      ["needs-you", "It asked 2 questions. Answer below; your reply goes back to it.", STOP]);
  }
  const stalled = "Two turns reported no progress. Send a message to go on.";
  const errorCases = {
    "2 turns without progress, no plan": [stalled, null],
    "a next pass refused": ["The AI is offline.", null],
    "a next pass refused after its pass plan completed": ["The AI is offline.", { step: "completed" }],
    "a refused step while its plan works": ["The AI is offline.", { ...implementing, planState: record() }]
  };
  for (const [name, [error, step]] of Object.entries(errorCases)) {
    const card = next({ request: { ...waiting, error }, step, planControls: true });
    assert.equal(card.state, "waiting", name);
    assert.match(card.headline, /^Waiting for you: /u, name);
    assert.doesNotMatch(`${card.headline} ${card.supporting}`, /asked/u, name);
    assert.equal(card.supporting, "Your next message carries the Master pass on.", name);
    assert.deepEqual([card.details, card.report], [error, true], `${name}: the error in Details, with Report a problem`);
    assert.deepEqual([card.primary, card.secondary], [null, STOP], `${name}: Stop ends the Master pass`);
  }
  // The error came back after the wait, so it is the latest word: numbered questions still in the chat never hide it.
  for (const step of [null, { step: "completed" }]) {
    const card = next({ request: { ...waiting, error: stalled }, step, questions: 2 });
    assert.deepEqual([card.state, card.supporting, card.details, card.secondary],
      ["waiting", "Your next message carries the Master pass on.", stalled, STOP], `an error beats numbered questions, ${step?.step || "no plan"}`);
  }
});

// The Master pass's review (23 Dec 2026): with its pass plan on and waiting for the person, the card is the plan's
// "Waiting for you", and its Stop still comes before Pause: Stop is how the person ends the Master pass without replying.
test("a Master pass waiting with its pass plan waiting offers Stop, not Pause", () => {
  const waiting = { messageId: "master-1", task: "master-pass", status: "working", delivery: "accepted", awaitingAnswer: true };
  const step = { ...implementing, planState: waits({ kind: "question", why: "a question" }) };
  const card = next({ request: waiting, step, planControls: true });
  assert.deepEqual([card.state, card.secondary], ["needs-you", STOP]);
  assert.match(card.supporting, /your reply carries the plan on/u);
  assert.deepEqual(next({ request: { ...waiting, task: "review" }, step, planControls: true }).secondary, PAUSE,
    "another request's waiting plan keeps Pause");
});

// A running Master pass waits asking the person (waitInMasterPass sets awaitingAnswer) whatever its plan waits for, but
// only a question is the AI's: a final check that was stopped or ran on stale code, a plan turn that couldn't start, or
// 2 turns without progress is the plan's own wait (the catch-up review, 23 Dec 2026: such a card read "It asked you
// something", and nothing had). Its card is the plan's waiting card, with its reason, its Details and Retry as anywhere
// else, and Stop, which ends the Master pass, in Pause's place.
test("a Master pass whose plan waits for something other than a question shows the plan's wait, with Retry and Stop", () => {
  const waiting = { messageId: "master-1", task: "master-pass", status: "working", delivery: "accepted", awaitingAnswer: true };
  const waits_ = {
    "check-stopped": { kind: "check-stopped", message: "The plan's final check was stopped before it finished." },
    "check-stale": { kind: "check-stale", message: "The code changed while the final check ran." },
    ended: { kind: "ended", why: "the plan's next turn couldn't start", message: "Implement plan was refused: the AI is offline." },
    stalled: { kind: "stalled", message: "Two turns made no progress on item 3." },
    outside: { kind: "outside", why: "the staging database to come back" }
  };
  for (const [name, wait] of Object.entries(waits_)) {
    const planWait = planWaiting(wait);
    const step = { ...implementing, planState: record({ waiting: planWait }) };
    const card = next({ request: waiting, step, planControls: true });
    const line = name === "outside" ? `Waiting for: ${planWait.why}` : `Waiting for you: ${planWait.why}`;
    assert.deepEqual([card.state, card.headline], ["waiting", line], name);
    assert.doesNotMatch(card.supporting, /asked you something/u, name);
    assert.deepEqual([card.primary, card.secondary], [RETRY, STOP], `${name}: Retry, and Stop in Pause's place`);
    const why = ["check-stopped", "check-stale", "outside"].includes(name) ? "" : planWait.message;
    assert.equal(card.details, why, `${name}: the wait's own message where no AI explains it`);
  }
  // The question the Master pass asked keeps its "needs-you" card.
  const asked = next({ request: waiting, step: { ...implementing, planState: waits({ kind: "question" }) }, planControls: true });
  assert.deepEqual([asked.state, asked.secondary], ["needs-you", STOP]);
});

// A usage limit's reset days away (a weekly limit) is read with its day; one a few hours away is a bare time.
test("a goal at its usage limit says on which day Vibe64 continues it when the reset is not today", () => {
  const seen = [];
  const dated = (at, { date = false } = {}) => { seen.push(date); return date ? `Jan 3, ${clock()}` : clock(); };
  const inSeconds = seconds => Math.floor(Date.now() / 1000) + seconds;
  const soon = assistantNextStep({ goal: { status: "usageLimited", resumesAt: inSeconds(3600) }, clock: dated });
  const weekly = assistantNextStep({ goal: { status: "usageLimited", resumesAt: inSeconds(5 * 86_400) }, clock: dated });
  assert.deepEqual(seen, [false, true]);
  assert.equal(soon.supporting, "Vibe64 continues it at 13:32.");
  assert.equal(weekly.supporting, "Vibe64 continues it at Jan 3, 13:32.");
});
