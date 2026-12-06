import assert from "node:assert/strict";
import test from "node:test";
import { assistantNextStep } from "../../packages/vibe64-terminals/src/shared/assistantNextStep.js";

const request = (stage, delivery, fields = {}) => ({ messageId: "workflow", status: "waiting", stage, workflow: true, delivery,
  resolvedMode: "senior", followup: { messageId: "followup" }, assignments: {}, ...fields });
const plannedPlan = { status: "active", revision: "saved-plan" };
const implementing = { step: "implementation", items: 3, built: 1, tested: 0, working: [], ready: [{ item: 2, title: "Replies join their thread" }],
  blocked: [], waiting: [{ item: 3, title: "Old messages move over" }] };
const built = { step: "review" };
// Times as the person reads them, fixed for the test: "13:32" for any time.
const clock = () => "13:32";
const next = (input) => assistantNextStep({ clock, ...input });
const continueAction = (fields = {}) => ({ kind: "continue", label: "Continue", enabled: true, waits: "", progress: "", ...fields });

test("a waiting request's one action is Continue at every stage; only Check delivery works while other work holds the chat", () => {
  for (const stage of ["planning", "implementation", "review", "pass"]) {
    assert.deepEqual(next({ request: request(stage, "pending") }).primary, continueAction(), stage);
  }
  const held = (busy) => next({ request: request("implementation", "pending"), busy }).primary;
  assert.deepEqual(held("turn"), continueAction({ enabled: false, waits: "available when this answer ends" }));
  assert.equal(held("message").waits, "available once your message is sent");
  assert.equal(held("voice").waits, "available once your spoken message is sent");
  assert.deepEqual(next({ request: request("implementation", "uncertain"), busy: "turn" }).primary,
    { kind: "check", label: "Check delivery", enabled: true, waits: "", progress: "" });
  const planning = request("planning", "pending", { workPlan: plannedPlan });
  assert.deepEqual(next({ request: planning, mode: "auto", busy: "turn" }).primary,
    { kind: "implement", label: "Implement plan", enabled: false, waits: "available when this answer ends", progress: "" });
  assert.equal(next({ request: planning, mode: "senior" }).primary.label, "Continue");
  // A pressed action shows its own progress, not a wait.
  assert.deepEqual(next({ request: request("implementation", "pending"), busy: "turn", pendingAction: "continue" }).primary,
    continueAction({ enabled: false, progress: "Continuing…" }));
  assert.equal(next({ request: planning, mode: "auto", pendingAction: "implement" }).primary.progress, "Starting…");
  assert.equal(next({ request: request("review", "uncertain"), pendingAction: "continue" }).primary.progress, "Checking…");
  // Stop shows for a follow-up not yet sent; nothing shows for an unsent first message, whose bubble has its controls.
  assert.deepEqual(next({ request: request("implementation", "pending") }).secondary, { kind: "stop", label: "Stop" });
  assert.equal(next({ request: request("implementation", "uncertain") }).secondary, null);
  assert.equal(next({ request: request(null, "failed", { followup: null, workflow: false, error: "Reconnect the AI" }) }), null);
  assert.equal(next({}), null);
});

test("every waiting state offers at most one action, pressable only when nothing holds it, and Stop only for unsent work", () => {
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
      for (const pendingAction of ["", "continue"]) {
        for (const mode of ["auto", "senior"]) {
          const step = next({ request: state, step: implementing, mode, busy, pendingAction });
          const where = JSON.stringify({ state, busy, pendingAction, mode, step });
          if (!step) continue;
          // Only the person's Stop pauses; a request they stopped offers no Stop again.
          if (step.state === "paused") assert.equal(state.stopped, true, where);
          if (state.stopped) assert.notEqual(step.secondary?.kind, "stop", where);
          if (!step.primary) continue;
          assert.ok(["Continue", "Implement plan", "Check delivery"].includes(step.primary.label), where);
          assert.equal(step.primary.enabled, !step.primary.waits && !step.primary.progress, where);
          if (!step.primary.enabled) assert.ok(step.primary.waits || step.primary.progress, where);
        }
      }
    }
  }
});

test("an implementation stopped by its AI account: it waits for an account, then Continue once the account can be used", () => {
  const owner = request("implementation", "pending", { followup: { messageId: "resume" }, error: "The AI account needs signing in again: Claude isn't connected.",
    interruptions: [{ at: "2026-11-29T13:32:00.000Z", cause: "account", awaitsAccount: "resume" }] });
  const signedOut = next({ request: owner, step: implementing, accountUsable: false });
  assert.equal(signedOut.state, "account");
  assert.equal(signedOut.headline, "Waits for an AI account: 1 of 3 built, 0 tested · Replies join their thread");
  assert.equal(signedOut.supporting, "It continues by itself once an AI account you can use is set in AI Accounts.");
  // Go to AI Accounts is the chat's own while the account can't be used; the step offers Stop.
  assert.equal(signedOut.primary, null);
  assert.deepEqual(signedOut.secondary, { kind: "stop", label: "Stop" });
  assert.equal(signedOut.details, owner.error);
  const back = next({ request: owner, step: implementing });
  assert.deepEqual([back.state, back.headline, back.supporting],
    ["account-usable", "Stopped at 13:32: 1 of 3 built, 0 tested · Replies join their thread", "The AI account can be used again."]);
  assert.deepEqual(back.primary, continueAction());
  assert.deepEqual(back.secondary, { kind: "stop", label: "Stop" });
});

test("each state says what waits and when it goes on: interrupted, resuming by itself, paused, owed, unconfirmed", () => {
  const interrupted = request("implementation", "pending", { error: "The connection to the AI was lost.",
    interruptions: [{ at: "2026-11-29T13:32:00.000Z", cause: "connection" }] });
  const stopped = next({ request: interrupted, step: implementing });
  assert.deepEqual([stopped.state, stopped.headline, stopped.supporting],
    ["waiting", "Stopped at 13:32: 1 of 3 built, 0 tested · Replies join their thread", "The connection to the AI was lost."]);
  assert.equal(stopped.details, "", "its error is its reason, not repeated under Details");
  // Vibe64 resumes it by itself shortly: plain Continue, and the line says when.
  const resuming = next({ request: { ...interrupted, resumeAt: "2026-11-29T13:35:00.000Z" }, step: implementing });
  assert.deepEqual([resuming.state, resuming.supporting, resuming.primary.label], ["resuming", "Vibe64 continues it at 13:32.", "Continue"]);
  const paused = next({ request: request("review", "pending", { stopped: true }), step: built });
  assert.deepEqual([paused.state, paused.headline, paused.primary.label, paused.secondary], ["paused", "Paused: Review and Deslop", "Continue", null]);
  // A step a planned restart paused starts by itself after the restart: no Continue, and its own word for not starting it.
  const owed = next({ request: request("review", "pending", { followup: { messageId: "f", owed: true } }), step: built, running: true });
  assert.deepEqual([owed.state, owed.headline, owed.supporting, owed.next, owed.primary, owed.secondary],
    ["owed", "After the restart: Review and Deslop", "It starts by itself.", "", null, { kind: "skip", label: "Don't start it" }]);
  const unconfirmed = next({ request: request("review", "uncertain"), step: built });
  assert.deepEqual([unconfirmed.state, unconfirmed.headline, unconfirmed.primary.label],
    ["unconfirmed", "Did the AI get Review and Deslop?", "Check delivery"]);
  const plain = next({ request: request(null, "uncertain", { workflow: false }) });
  assert.equal(plain.headline, "Did the AI get your request?");
});

test("a request waiting for its AI account's usage limit to reset says so and when it continues, with the day when it is not soon", () => {
  // The clock gives the day too when asked.
  const dayClock = (at, { date = false } = {}) => date ? "Dec 4, 08:01" : "15:31";
  const limited = request("implementation", "pending", {
    error: "The AI account reached its usage limit. Vibe64 continues this turn once it resets: choose Continue to try sooner, or Stop to leave it.",
    interruptions: [{ key: "m:t", at: "2026-11-30T14:39:10.000Z", cause: "usage-limit", resumedAt: "2026-11-30T14:39:10.000Z",
      resetAt: "2026-11-30T15:30:00.000Z" }],
    resumeAt: "2026-11-30T15:31:00.000Z"
  });
  const soon = assistantNextStep({ clock: dayClock, request: limited, step: implementing });
  assert.deepEqual([soon.state, soon.headline, soon.supporting, soon.primary.label, soon.secondary],
    ["resuming", "Waits for the usage limit: 1 of 3 built, 0 tested · Replies join their thread", "Vibe64 continues it at 15:31, once the limit resets.",
      "Continue", { kind: "stop", label: "Stop" }]);
  const weekly = assistantNextStep({ clock: dayClock, request: { ...limited, resumeAt: "2026-12-04T08:01:00.000Z" }, step: implementing });
  assert.equal(weekly.supporting, "Vibe64 continues it at Dec 4, 08:01, once the limit resets.");
});

test("decisions come first: questions and Implement plan; a finished plan asks nothing", () => {
  const questions = next({ request: request("implementation", "pending"), step: implementing, questions: 2 });
  assert.deepEqual([questions.state, questions.headline, questions.primary], ["needs-you", "Needs you: 1 of 3 built, 0 tested · Replies join their thread", null]);
  assert.match(questions.supporting, /^It asked 2 questions\. Answer below/u);
  const ready = next({ request: request("planning", "pending", { workPlan: plannedPlan }), step: { ...implementing, built: 0 }, mode: "auto" });
  // The headline carries the item count, so the card closed to its one line still says what Implement plan starts.
  assert.deepEqual([ready.state, ready.headline, ready.supporting, ready.primary.label, ready.secondary],
    ["plan-ready", "Plan ready: 3 items", "Implement plan starts Replies join their thread.", "Implement plan", { kind: "view-plan", label: "View plan" }]);
  // Independent items start together: Implement plan names every ready one, and a plan partly built says how far it is.
  const together = next({ request: request("planning", "pending", { workPlan: plannedPlan }), mode: "auto",
    step: { ...implementing, ready: [{ item: 2, title: "Console message" }, { item: 4, title: "Credit grants" }] } });
  assert.deepEqual([together.headline, together.supporting], ["Plan ready: 1 of 3 built", "Implement plan starts Console message and Credit grants."]);
  // A plan the person hasn't approved, once what answered since has ended or they stopped it: Implement plan, in Auto.
  const unstarted = { ...implementing, built: 0 };
  const awaiting = { ...request("implementation", "accepted", { status: "complete", followup: null, planAwaitsApproval: { revision: "saved-plan" } }) };
  for (const [label, saved] of [["answered", awaiting], ["stopped", { ...awaiting, status: "waiting", stopped: true }]]) {
    const card = next({ request: saved, step: unstarted, mode: "auto" });
    assert.deepEqual([card.state, card.supporting, card.primary?.kind, card.primary?.enabled], ["plan-ready",
      "Implement plan starts Replies join their thread.", "implement", true], label);
  }
  // Not while that answer runs, nor in a direct chat (whose approval is a message), nor once the plan is finished.
  assert.notEqual(next({ request: { ...awaiting, status: "working" }, step: unstarted, mode: "auto", busy: "turn" })?.state, "plan-ready");
  assert.notEqual(next({ request: awaiting, step: unstarted, mode: "senior" })?.state, "plan-ready");
  assert.notEqual(next({ request: awaiting, step: { step: "completed" }, mode: "auto" })?.state, "plan-ready");
  const asked = { messageId: "finished-plan", status: "complete", stage: "review", workflow: true, delivery: "accepted",
    resolvedMode: "senior", wholeChecks: { status: "asked", plan: "Threads" } };
  // A request an earlier release left asking about the full test suite shows no question any more.
  for (const status of ["asked", "declined", "offered"]) {
    const card = next({ request: { ...asked, wholeChecks: { status, plan: "Threads" } }, step: { step: "completed" } });
    assert.ok(!card?.primary && !JSON.stringify(card || {}).includes("full test suite"), status);
  }
});

test("with nothing waiting, a built plan has one Continue for its Review and Deslop; a goal waits for Continue; lost progress offers Continue", () => {
  const ready = next({ step: built, planContinues: true });
  assert.deepEqual([ready.state, ready.headline, ready.supporting], ["review", "Plan built: ready for Review and Deslop", "Continue starts it."]);
  assert.deepEqual(ready.primary, { kind: "plan", label: "Continue", enabled: true, waits: "", progress: "" });
  assert.equal(next({ step: built, planContinues: true, pendingAction: "plan" }).primary.progress, "Continuing…");
  const finished = next({ step: { step: "completed" } });
  assert.deepEqual([finished.state, finished.headline, finished.supporting, finished.primary], ["finished", "Plan finished", "", null]);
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

test("what runs is a fact whose only action is Stop, and the precedence keeps one step: decision, owed, request, goal, running, lost, plan", () => {
  const running = next({ request: { status: "working", stage: "review", planReview: true }, step: built, running: true });
  assert.deepEqual([running.state, running.headline, running.supporting, running.primary, running.secondary],
    ["running", "Plan: Review and Deslop", "", null, { kind: "stop", label: "Stop" }]);
  assert.equal(next({ request: { status: "working", stage: "implementation" }, step: implementing, running: true }).headline,
    "Plan: 1 of 3 built, 0 tested · working on: Replies join their thread");
  assert.equal(next({ running: true }), null, "a plain chat's answer has the message box's own status");
  const goal = { status: "paused" };
  const owed = request("review", "pending", { followup: { messageId: "f", owed: true } });
  assert.equal(next({ request: owed, step: implementing, questions: 1 }).state, "needs-you");
  assert.equal(next({ request: owed, goal, running: true }).state, "owed");
  assert.equal(next({ request: request("review", "pending"), goal }).state, "waiting");
  assert.equal(next({ goal, running: true, observationLost: true, step: built, planContinues: true }).state, "goal");
  assert.equal(next({ running: true, observationLost: true, step: built, planContinues: true }).state, "running");
  assert.equal(next({ observationLost: true, step: built, planContinues: true }).state, "lost");
  // A plan behind its work says so on its next line.
  const behind = next({ step: built, planContinues: true, freshness: { behind: true, changed: "2 files changed since" } });
  assert.equal(behind.next, "2 files changed since the plan's last update");
});

test("every card that shows work running or waiting has a Stop: the plan's Review and Deslop, a plan step, a goal's turn, any running line, and work waiting for the person's reply", () => {
  const STOP = { kind: "stop", label: "Stop" };
  const review = request("review", "accepted", { planReview: true, followup: null });
  const asked = { ...review, awaitingAnswer: true, error: "Waiting for your answer. Reply in chat to continue." };
  const cards = {
    "the plan's Review and Deslop": next({ request: { ...review, status: "working" }, step: built, running: true }),
    "a plan step": next({ request: { status: "working", stage: "implementation" }, step: implementing, running: true }),
    "a goal's turn": next({ goal: { status: "active" }, step: implementing, running: true }),
    "any running line": next({ step: built, running: true }),
    "a review waiting for the person's reply": next({ request: asked, step: built }),
    "a step not yet sent": next({ request: request("implementation", "pending"), step: implementing }),
    "a step waiting for an AI account": next({ request: request("review", "pending", { followup: { messageId: "f", awaitsAccount: true } }),
      step: built, accountUsable: false })
  };
  for (const [what, card] of Object.entries(cards)) assert.deepEqual(card?.secondary, STOP, `${what}: ${JSON.stringify(card)}`);
  assert.equal(cards["the plan's Review and Deslop"].state, "running");
  assert.equal(cards["a review waiting for the person's reply"].state, "needs-you");
  // A step a planned restart owes has its own word for it; the composer's Stop stops the answer.
  const owed = next({ request: request("review", "pending", { followup: { messageId: "f", owed: true } }), step: built, running: true });
  assert.deepEqual(owed.secondary, { kind: "skip", label: "Don't start it" });
  // Nothing runs or waits to go on by itself: no Stop. A request already stopped, or questions with no request waiting.
  const idle = {
    "stopped": next({ request: { ...asked, stopped: true, awaitingAnswer: undefined, error: undefined }, step: built }),
    "a built plan": next({ step: built, planContinues: true }),
    "the plan's step": next({ step: implementing }),
    "lost progress": next({ observationLost: true }),
    "questions with no request waiting": next({ step: implementing, questions: 2 })
  };
  for (const [what, card] of Object.entries(idle)) assert.notEqual(card?.secondary?.kind, "stop", `${what}: ${JSON.stringify(card)}`);
});

// A built plan with nothing running or waiting for it (the turn that built it ended without reporting it finished, or a
// new message replaced it) has the plan's one Continue: it starts the plan's Review and Deslop. Nothing starts it by
// itself.
test("a built plan with nothing running or waiting has the plan's Continue, which starts its Review and Deslop; a review the person stopped keeps its own Continue", () => {
  const started = { kind: "plan", label: "Continue", enabled: true, waits: "", progress: "" };
  for (const [label, saved] of [["no request", null], ["a request that ended", { messageId: "m", status: "complete", stage: "implementation", workflow: true }]]) {
    const ready = next({ request: saved, step: built, planContinues: true });
    assert.deepEqual([ready.state, ready.headline, ready.supporting, ready.primary, ready.secondary],
      ["review", "Plan built: ready for Review and Deslop", "Continue starts it.", started, null], label);
  }
  assert.equal(next({ step: built, planContinues: true, busy: "turn" }).primary.waits, "available when this answer ends");
  // Where Main chat doesn't start it (a goal holds it, a lesson), the card only says where the plan is.
  const elsewhere = next({ step: built });
  assert.deepEqual([elsewhere.headline, elsewhere.primary], ["Plan: built, ready for Review and Deslop", null]);
  // The review running, or being prepared, is a fact; the person's Stop of it keeps the review's own Continue.
  assert.equal(next({ request: { status: "working", stage: "review" }, step: built, planContinues: true, running: true }).headline,
    "Plan: Review and Deslop");
  assert.equal(next({ request: { status: "working", stage: "review" }, step: built, planContinues: true }).primary, null);
  const stopped = next({ request: request("review", "accepted", { followup: null, stopped: true, error: "Paused at your request." }), step: built, planContinues: true });
  assert.deepEqual([stopped.state, stopped.headline, stopped.supporting, stopped.primary],
    ["paused", "Paused: Review and Deslop", "It was stopped. Continue carries it on, or send a message to do something else.", continueAction()]);
});

// The owner, 1 Dec 2026: "if I STOP a pass, it should only be started if I PRESS a button." After Stop at a pass, the
// person sent an unrelated message and the bar went back to "Plan: pass Security (2 of 5)" while its answer ran. A
// request that replaced the person's stopped plan step keeps it paused (planPaused): the bar says so while that answer
// runs and after it, with the plan's Continue, which waits for the answer to end; Stop stops the answer.
test("a plan the person stopped stays paused through a message they send, while its answer runs and after it, with the plan's Continue", () => {
  const planPaused = { stage: "review" };
  const message = { messageId: "message-2", status: "working", stage: "implementation", workflow: true, delivery: "accepted", turnId: "turn-2", planPaused };
  const plansContinue = (fields = {}) => ({ kind: "plan", label: "Continue", enabled: true, waits: "", progress: "", ...fields });
  const running = next({ request: message, step: built, running: true, busy: "turn" });
  assert.deepEqual([running.state, running.headline, running.supporting, running.primary, running.secondary],
    ["paused", "Paused: Review and Deslop", "It was stopped. Continue carries it on.",
      plansContinue({ enabled: false, waits: "available when this answer ends" }), { kind: "stop", label: "Stop" }]);
  const answered = next({ request: { ...message, status: "complete" }, step: built });
  assert.deepEqual([answered.state, answered.primary, answered.secondary], ["paused", plansContinue(), null]);
  assert.equal(next({ request: { ...message, status: "complete" }, step: built, pendingAction: "plan" }).primary.progress, "Continuing…");
  // The message's own waiting state and decisions come first; a goal that waits holds the plan.
  assert.equal(next({ request: { ...message, status: "waiting", delivery: "pending", followup: { messageId: "f" } }, step: built }).state, "waiting");
  assert.equal(next({ request: { ...message, status: "complete" }, step: built, goal: { status: "paused", objective: "Ship" } }).state, "goal");
  // A plan no longer at the step the person stopped (its items reopened) is not paused there.
  assert.equal(next({ request: message, step: implementing, running: true }).headline, "Plan: 1 of 3 built, 0 tested · working on: Replies join their thread");
  // An item the person stopped: paused until the plan's Continue, while the message's answer runs too.
  const item = next({ request: { ...message, planPaused: { stage: "implementation" } }, step: implementing, running: true, busy: "turn" });
  assert.deepEqual([item.state, item.headline, item.supporting, item.primary, item.secondary], ["paused",
    "Paused: 1 of 3 built, 0 tested · Replies join their thread", "It was stopped. Continue carries it on.",
    plansContinue({ enabled: false, waits: "available when this answer ends" }), { kind: "stop", label: "Stop" }]);
});

// A stopped request's card says who or what stopped it and when, on the viewer's clock, for everyone who reads the
// chat: the person who pressed Stop by name, never "you"; a stop no person made says what made it.
test("a stopped request's card names who or what stopped it, and when, never you", () => {
  const at = "2026-12-03T14:03:00.000Z";
  const stopped = stoppedBy => next({ request: request("implementation", "accepted", { followup: null, stopped: true, stoppedBy }) });
  const continues = " Continue carries it on, or send a message to do something else.";
  assert.equal(stopped({ by: "person", name: "Ana", at }).supporting, `Stopped by Ana at 13:32.${continues}`);
  assert.equal(stopped({ by: "person", at }).supporting, `Stopped by someone at 13:32.${continues}`);
  assert.equal(stopped({ by: "application", at }).supporting, `Stopped by the application at 13:32.${continues}`);
  assert.equal(stopped({ by: "shutdown", at }).supporting, `Stopped when the application shut down, at 13:32.${continues}`);
  assert.equal(stopped({ by: "timeLimit", at }).supporting, `The conversation request exceeded its time limit (at 13:32).${continues}`);
  for (const by of ["application", "shutdown", "timeLimit"]) assert.doesNotMatch(stopped({ by, at }).supporting, /You stopped|Stopped by Ana/u);
  // The viewer's own clock reads the stop's moment.
  const viewer = assistantNextStep({ clock: value => value === at ? "09:03" : "?",
    request: request("implementation", "accepted", { followup: null, stopped: true, stoppedBy: { by: "person", name: "Ana", at } }) });
  assert.equal(viewer.supporting, `Stopped by Ana at 09:03.${continues}`);
  // A plan's pause keeps who stopped it, through the message that replaced the stopped step.
  const item = next({ request: { messageId: "m", status: "working", stage: "implementation", workflow: true, delivery: "accepted", turnId: "t",
    planPaused: { stage: "implementation", stoppedBy: { by: "person", name: "Ben", at } } }, step: implementing, running: true, busy: "turn" });
  assert.equal(item.supporting, "Stopped by Ben at 13:32. Continue carries it on.");
});

// The card is one row: its headline is cut with an ellipsis on a phone, so the status comes first and a long item
// title is what is cut, never the word saying what waits or runs ("Item 3 of 6, Threads re…" said nothing).
test("each waiting card's headline leads with its status, so a long item title is what the one-row card cuts", () => {
  const title = "Threads report: a panel beside the chats that lists every thread, its state and what it waits for, remembered paused";
  const long = { step: "implementation", items: 6, built: 2, tested: 1, working: [], ready: [{ item: 3, title }], blocked: [], waiting: [] };
  const work = `2 of 6 built, 1 tested · ${title}`;
  const awaiting = { followup: { messageId: "resume" }, interruptions: [{ at: "2026-11-29T13:32:00.000Z", cause: "account", awaitsAccount: "resume" }] };
  const limited = { resumeAt: "2026-11-30T15:31:00.000Z",
    interruptions: [{ at: "2026-11-30T14:39:10.000Z", cause: "usage-limit", resumedAt: "2026-11-30T14:39:10.000Z" }] };
  const cases = [
    ["Needs you", { request: request("implementation", "pending"), questions: 2 }],
    ["After the restart", { request: request("implementation", "pending", { followup: { messageId: "f", owed: true } }) }],
    ["Waits for an AI account", { request: request("implementation", "pending", awaiting), accountUsable: false }],
    ["Stopped at 13:32", { request: request("implementation", "pending", awaiting) }],
    ["Stopped", { request: request("implementation", "pending", { followup: { messageId: "resume", awaitsAccount: true } }) }],
    ["Paused", { request: request("implementation", "pending", { stopped: true }) }],
    ["Waits for the usage limit", { request: request("implementation", "pending", limited) }],
    ["Stopped", { request: request("implementation", "pending", { resumeAt: "2026-11-29T13:35:00.000Z",
      interruptions: [{ at: "2026-11-29T13:32:00.000Z", cause: "connection" }] }) }],
    ["Stopped at 13:32", { request: request("implementation", "pending", { interruptions: [{ at: "2026-11-29T13:32:00.000Z", cause: "connection" }] }) }],
    ["Waits for you", { request: request("implementation", "pending") }],
    ["Paused", { request: { messageId: "m", status: "complete", stage: "implementation", workflow: true, delivery: "accepted",
      planPaused: { stage: "implementation" } } }]
  ];
  for (const [status, input] of cases) {
    const card = next({ step: long, ...input });
    assert.equal(card?.headline, `${status}: ${work}`, JSON.stringify({ status, card }));
  }
  // Without a stage there is no work to name: the assistant itself needs the person.
  assert.equal(next({ request: request(null, "pending", { workflow: false, awaitingAnswer: true }) }).headline, "The assistant needs you");
});

// Release 27, Mercbot Online's session: its plan's item 3 waited on the person, and the line above the message box read
// "Waits for you: item undefined of 12," (a tab running release 26's client, whose "item N of M" read a step release
// 27 no longer sends). What waits reads as the plan's own line does, "Plan: 11 of 12 built, … · waits for you on: …",
// naming each item that waits, whichever unbuilt items they are, never "item N of M", a missing value or a dangling comma.
test("what waits on the person reads as the plan's line, naming each item that waits", () => {
  const blocked = { item: 3, title: "Staging has a shared files bucket", reason: "run npm run files:import on Staging's web" };
  const step = { step: "implementation", items: 12, built: 11, tested: 9, working: [],
    ready: [], blocked: [blocked], waiting: [] };
  const waiting = next({ request: request("implementation", "pending"), step });
  assert.deepEqual([waiting.state, waiting.headline],
    ["waiting", "Plan: 11 of 12 built, 9 tested · waits for you on: Staging has a shared files bucket"]);
  const asked = next({ request: request("implementation", "pending"), step, questions: 1 });
  assert.equal(asked.headline, "Needs you: 11 of 12 built, 9 tested · waits for you on: Staging has a shared files bucket");
  // The items that wait are not the first unbuilt ones: item 1 is worked on, items 3 and 7 wait, each named.
  const several = { ...step, built: 9, working: [{ item: 1, title: "Onboarding's apps show their bot" }],
    blocked: [blocked, { item: 7, title: "Prices", reason: "" }] };
  assert.equal(next({ request: request("implementation", "pending"), step: several }).headline,
    "Plan: 9 of 12 built, 9 tested · working on: Onboarding's apps show their bot · waits for you on: Staging has a shared files bucket and Prices");
  // Nothing waits on the person: the waiting card keeps its work.
  assert.equal(next({ request: request("implementation", "pending"), step: { ...step, blocked: [] } }).headline,
    "Waits for you: 11 of 12 built, 9 tested");
  for (const shown of [waiting, asked]) assert.doesNotMatch(shown.headline, /undefined|item \d+ of|,\s*$/u);
});
