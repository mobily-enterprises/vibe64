import assert from "node:assert/strict";
import test from "node:test";
import { assistantNextStep } from "../../packages/vibe64-terminals/src/shared/assistantNextStep.js";

const request = (stage, delivery, fields = {}) => ({ messageId: "workflow", status: "waiting", stage, workflow: true, delivery,
  resolvedMode: "senior", followup: { messageId: "followup" }, assignments: {}, ...fields });
const plannedPlan = { status: "active", revision: "saved-plan" };
const implementing = { step: "implementation", item: 2, items: 3, title: "Replies join their thread" };
const reviewPass = { step: "pass", item: 1, items: 9, title: "Review", scope: "deep" };
const NONE = { done: 0, total: 9 };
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

test("the owner's Review pass, stopped by its AI account: it waits for an account, then Continue once the account can be used", () => {
  // Seen on 29 Nov 2026: Claude signed out during the Review pass of a plan's nine passes; once Claude was back nothing
  // continued it, and Main chat showed two Continues for it.
  const owner = request("pass", "pending", { pass: { id: "review", title: "Review", scope: "deep" },
    followup: { messageId: "review-resume" }, error: "The AI account needs signing in again: Claude isn't connected.",
    interruptions: [{ at: "2026-11-29T13:32:00.000Z", cause: "account", awaitsAccount: "review-resume" }] });
  const signedOut = next({ request: owner, step: reviewPass, passes: NONE, accountUsable: false });
  assert.equal(signedOut.state, "account");
  assert.equal(signedOut.headline, "Review (deep) waits for an AI account");
  assert.equal(signedOut.supporting, "It continues by itself once an AI account you can use is set in AI Accounts.");
  assert.equal(signedOut.next, "Next: Review (deep), then 8 more passes · 0 of 9 done");
  // Go to AI Accounts is the chat's own while the account can't be used; the step offers Stop.
  assert.equal(signedOut.primary, null);
  assert.deepEqual(signedOut.secondary, { kind: "stop", label: "Stop" });
  assert.equal(signedOut.details, owner.error);
  const back = next({ request: owner, step: reviewPass, passes: NONE });
  assert.deepEqual([back.state, back.headline, back.supporting], ["account-usable", "Review (deep) stopped at 13:32", "The AI account can be used again."]);
  assert.deepEqual(back.primary, continueAction());
  assert.deepEqual(back.secondary, { kind: "stop", label: "Stop" });
  assert.equal(back.next, "Next: Review (deep), then 8 more passes · 0 of 9 done");
});

test("each state says what waits and when it goes on: interrupted, resuming by itself, paused, owed, unconfirmed", () => {
  const interrupted = request("implementation", "pending", { error: "The connection to the AI was lost.",
    interruptions: [{ at: "2026-11-29T13:32:00.000Z", cause: "connection" }] });
  const stopped = next({ request: interrupted, step: implementing });
  assert.deepEqual([stopped.state, stopped.headline, stopped.supporting],
    ["waiting", "Item 2 of 3, Replies join their thread stopped at 13:32", "The connection to the AI was lost."]);
  assert.equal(stopped.details, "", "its error is its reason, not repeated under Details");
  // Vibe64 resumes it by itself shortly: plain Continue, and the line says when.
  const resuming = next({ request: { ...interrupted, resumeAt: "2026-11-29T13:35:00.000Z" }, step: implementing });
  assert.deepEqual([resuming.state, resuming.supporting, resuming.primary.label], ["resuming", "Vibe64 continues it at 13:32.", "Continue"]);
  const paused = next({ request: request("review", "pending", { stopped: true }), step: { step: "review" } });
  assert.deepEqual([paused.state, paused.headline, paused.primary.label, paused.secondary], ["paused", "Senior review paused", "Continue", null]);
  // A step owed once the answer running now ends starts by itself: no Continue, and its own word for not starting it.
  const owed = next({ request: request("pass", "pending", { pass: { title: "Review" }, followup: { messageId: "f", owed: true } }),
    step: reviewPass, passes: NONE, running: true });
  assert.deepEqual([owed.state, owed.headline, owed.supporting, owed.next, owed.primary, owed.secondary],
    ["owed", "Next: Review (deep), when this answer ends", "It starts by itself. Then 8 more passes.", "0 of 9 done", null,
      { kind: "skip", label: "Don't start it" }]);
  const unconfirmed = next({ request: request("review", "uncertain"), step: { step: "review" } });
  assert.deepEqual([unconfirmed.state, unconfirmed.headline, unconfirmed.primary.label],
    ["unconfirmed", "Did the AI get Senior review?", "Check delivery"]);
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
    ["resuming", "Item 2 of 3, Replies join their thread waits for the usage limit", "Vibe64 continues it at 15:31, once the limit resets.",
      "Continue", { kind: "stop", label: "Stop" }]);
  const weekly = assistantNextStep({ clock: dayClock, request: { ...limited, resumeAt: "2026-12-04T08:01:00.000Z" }, step: implementing });
  assert.equal(weekly.supporting, "Vibe64 continues it at Dec 4, 08:01, once the limit resets.");
});

test("decisions come first: questions, Implement plan, and the full test suite's Yes and No", () => {
  const questions = next({ request: request("implementation", "pending"), step: implementing, questions: 2 });
  assert.deepEqual([questions.state, questions.headline, questions.primary], ["needs-you", "Item 2 of 3, Replies join their thread needs you", null]);
  assert.match(questions.supporting, /^It asked 2 questions\. Answer below/u);
  const ready = next({ request: request("planning", "pending", { workPlan: plannedPlan }), step: { ...implementing, item: 1 }, mode: "auto" });
  assert.deepEqual([ready.state, ready.headline, ready.supporting, ready.primary.label, ready.secondary],
    ["plan-ready", "Plan ready", "Implement plan starts item 1 of 3, Replies join their thread.", "Implement plan", { kind: "view-plan", label: "View plan" }]);
  // A plan the person hasn't approved, once what answered since has ended or they stopped it: Implement plan, in Auto.
  const unstarted = { ...implementing, item: 1 };
  const awaiting = { ...request("implementation", "accepted", { status: "complete", followup: null, planAwaitsApproval: { revision: "saved-plan" } }) };
  for (const [label, saved] of [["answered", awaiting], ["stopped", { ...awaiting, status: "waiting", stopped: true }]]) {
    const card = next({ request: saved, step: unstarted, mode: "auto" });
    assert.deepEqual([card.state, card.supporting, card.primary?.kind, card.primary?.enabled], ["plan-ready",
      "Implement plan starts item 1 of 3, Replies join their thread.", "implement", true], label);
  }
  // Not while that answer runs, nor in a direct chat (whose approval is a message), nor once the plan is finished.
  assert.notEqual(next({ request: { ...awaiting, status: "working" }, step: unstarted, mode: "auto", busy: "turn" })?.state, "plan-ready");
  assert.notEqual(next({ request: awaiting, step: unstarted, mode: "senior" })?.state, "plan-ready");
  assert.notEqual(next({ request: awaiting, step: { step: "completed" }, mode: "auto" })?.state, "plan-ready");
  const asked = { messageId: "finished-plan", status: "complete", stage: "pass", workflow: true, delivery: "accepted",
    resolvedMode: "senior", wholeChecks: { status: "asked", plan: "Threads" } };
  const checks = next({ request: asked, step: { step: "completed" } });
  assert.deepEqual([checks.state, checks.headline, checks.primary.label, checks.secondary], ["checks", "Run the full test suite?", "Yes", { kind: "no", label: "No" }]);
  assert.equal(next({ request: asked, busy: "turn" }).primary.waits, "available when this answer ends");
  assert.equal(next({ request: asked, pendingAction: "run-checks" }).primary.progress, "Starting…");
  for (const status of ["declined", "run", "offered"]) {
    assert.notEqual(next({ request: { ...asked, wholeChecks: { status, plan: "Threads" } } })?.state, "checks", status);
  }
});

test("with nothing waiting, the plan's passes left have one Continue; a goal waits for Continue; lost progress offers Continue", () => {
  const passes = next({ step: reviewPass, passes: NONE });
  assert.deepEqual([passes.state, passes.headline, passes.supporting], ["passes", "Plan: 0 of 9 passes done", "Next: Review (deep), then 8 more passes."]);
  assert.deepEqual(passes.primary, { kind: "passes", label: "Continue", enabled: true, waits: "", progress: "" });
  assert.equal(next({ step: { ...reviewPass, item: 9 }, passes: { done: 8, total: 9 } }).supporting, "Next: Review (deep), the plan's last pass.");
  assert.equal(next({ step: reviewPass, passes: NONE, pendingAction: "passes" }).primary.progress, "Continuing…");
  const finished = next({ step: { step: "completed" }, passes: { done: 9, total: 9 } });
  assert.deepEqual([finished.state, finished.headline, finished.supporting, finished.primary], ["finished", "Plan finished", "9 of 9 passes done.", null]);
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

test("what runs is a fact whose only action is Stop, and the precedence keeps one step: decision, owed, request, goal, running, lost, passes", () => {
  const running = next({ request: { ...request("pass", "accepted", { pass: { title: "Review" } }), status: "working" },
    step: reviewPass, passes: NONE, running: true });
  assert.deepEqual([running.state, running.headline, running.supporting, running.primary, running.secondary],
    ["running", "Running Review (deep)", "Pass 1 of 9, then 8 more passes.", null, { kind: "stop", label: "Stop" }]);
  assert.equal(next({ request: { status: "working", stage: "implementation" }, step: implementing, running: true }).headline,
    "Plan: implementing item 2 of 3, Replies join their thread");
  assert.equal(next({ running: true }), null, "a plain chat's answer has the message box's own status");
  const goal = { status: "paused" };
  const owed = request("review", "pending", { followup: { messageId: "f", owed: true } });
  assert.equal(next({ request: owed, step: implementing, questions: 1 }).state, "needs-you");
  assert.equal(next({ request: owed, goal, running: true }).state, "owed");
  assert.equal(next({ request: request("review", "pending"), goal }).state, "waiting");
  assert.equal(next({ goal, running: true, observationLost: true, step: reviewPass, passes: NONE }).state, "goal");
  assert.equal(next({ running: true, observationLost: true, step: reviewPass, passes: NONE }).state, "running");
  assert.equal(next({ observationLost: true, step: reviewPass, passes: NONE }).state, "lost");
  // A plan behind its work says so on its next line.
  const behind = next({ step: reviewPass, passes: NONE, freshness: { behind: true, changed: "2 files changed since" } });
  assert.equal(behind.next, "2 files changed since the plan's last update");
});

test("every card that shows work running or waiting has a Stop: a plan's pass, a plan step, a goal's turn, any running line, and work waiting for the person's reply", () => {
  const STOP = { kind: "stop", label: "Stop" };
  const pass = request("pass", "accepted", { pass: { title: "Review" }, followup: null });
  const asked = { ...pass, awaitingAnswer: true, error: "Waiting for your answer. Reply in chat to continue." };
  const cards = {
    "a plan's pass": next({ request: { ...pass, status: "working" }, step: reviewPass, passes: NONE, running: true }),
    "a plan step": next({ request: { status: "working", stage: "implementation" }, step: implementing, running: true }),
    "a goal's turn": next({ goal: { status: "active" }, step: implementing, running: true }),
    "any running line": next({ step: { step: "review" }, running: true }),
    "a pass waiting for the person's reply": next({ request: asked, step: reviewPass, passes: NONE }),
    "a request waiting for the person's reply": next({ request: { ...asked, stage: "review", pass: undefined }, step: { step: "review" } }),
    "a step not yet sent": next({ request: request("implementation", "pending"), step: implementing }),
    "a step waiting for an AI account": next({ request: request("pass", "pending", { followup: { messageId: "f", awaitsAccount: true } }),
      step: reviewPass, passes: NONE, accountUsable: false })
  };
  for (const [what, card] of Object.entries(cards)) assert.deepEqual(card?.secondary, STOP, `${what}: ${JSON.stringify(card)}`);
  assert.equal(cards["a plan's pass"].state, "running");
  assert.equal(cards["a pass waiting for the person's reply"].state, "needs-you");
  // A step owed once the running answer ends has its own word for it; the composer's Stop stops the answer.
  const owed = next({ request: request("pass", "pending", { pass: { title: "Review" }, followup: { messageId: "f", owed: true } }),
    step: reviewPass, passes: NONE, running: true });
  assert.deepEqual(owed.secondary, { kind: "skip", label: "Don't start it" });
  // Nothing runs or waits to go on by itself: no Stop. A request already stopped, or questions with no request waiting.
  const idle = {
    "stopped": next({ request: { ...asked, stopped: true, awaitingAnswer: undefined, error: undefined }, step: reviewPass, passes: NONE }),
    "the passes left": next({ step: reviewPass, passes: NONE }),
    "the plan's step": next({ step: implementing }),
    "lost progress": next({ observationLost: true }),
    "questions with no request waiting": next({ step: implementing, questions: 2 })
  };
  for (const [what, card] of Object.entries(idle)) assert.notEqual(card?.secondary?.kind, "stop", `${what}: ${JSON.stringify(card)}`);
});

test("a plan's passes stopped at a pass say where and how many are left, and Continue restarts them from that pass", () => {
  const stopped = request("pass", "accepted", { pass: { title: "Review" }, followup: null, stopped: true });
  const at = next({ request: stopped, step: { ...reviewPass, item: 3 }, passes: { done: 2, total: 9 } });
  assert.deepEqual([at.state, at.headline, at.supporting, at.next, at.primary, at.secondary],
    ["passes-stopped", "Passes stopped at Review (deep)", "7 passes left. Continue restarts the passes from Review (deep).",
      "2 of 9 done", continueAction(), null]);
  assert.equal(next({ request: stopped, step: { ...reviewPass, item: 9 }, passes: { done: 8, total: 9 } }).supporting,
    "1 pass left. Continue restarts the passes from Review (deep).");
  assert.equal(next({ request: stopped, step: reviewPass, passes: NONE, busy: "turn" }).primary.waits, "available when this answer ends");
  // Where Main chat doesn't run the plan's passes (a goal holds them), the count is the plan's to show.
  const held = next({ request: stopped, step: reviewPass });
  assert.deepEqual([held.headline, held.supporting, held.next], ["Passes stopped at Review (deep)", "Continue restarts the passes from Review (deep).", ""]);
});

// The owner, 29 Nov 2026: "I realise that it should start automatically but I still think we need a 'start' button
// there -- what if the user stops it?" Senior's review as the plan's next step, with nothing running or waiting for
// it (the request that built the plan ended, after a Junior chat or a review ended unfinished, or a new message
// replaced it), has the plan's one Continue, the one its passes have: it starts the review.
test("Senior's review as the plan's next step, with nothing running or waiting, has the plan's Continue, which starts it; a review the person stopped keeps its own Continue", () => {
  const review = { step: "review" };
  const withPass = { step: "review", pass: { title: "Review", scope: "the plan's changes", item: 1, items: 5 } };
  const passes = { done: 0, total: 5 };
  const started = { kind: "passes", label: "Continue", enabled: true, waits: "", progress: "" };
  for (const [label, request] of [["no request", null], ["a request that ended", { messageId: "m", status: "complete", stage: "implementation", workflow: true }]]) {
    const ready = next({ request, step: withPass, passes });
    assert.deepEqual([ready.state, ready.headline, ready.supporting, ready.primary, ready.secondary],
      ["review", "Plan: ready for Senior review and Review pass", "Continue starts it.", started, null], label);
    // A plan without passes has its review alone.
    const alone = next({ request, step: review, passes: { done: 0, total: 0 } });
    assert.deepEqual([alone.headline, alone.supporting, alone.primary], ["Plan: ready for Senior review", "Continue starts it.", started], label);
  }
  assert.equal(next({ step: withPass, passes, busy: "turn" }).primary.waits, "available when this answer ends");
  assert.equal(next({ step: withPass, passes, pendingAction: "passes" }).primary.progress, "Continuing…");
  assert.equal(next({ step: withPass, passes, freshness: { behind: true, changed: "2 files changed since" } }).next,
    "2 files changed since the plan's last update");
  // Where Main chat doesn't run the plan's steps (a goal holds them, a lesson), nothing here starts it.
  const elsewhere = next({ step: review });
  assert.deepEqual([elsewhere.headline, elsewhere.primary], ["Plan: ready for Senior review, ask Senior to start it", null]);
  // The review running, or being prepared, is a fact; the person's Stop of it keeps the review's own Continue.
  assert.equal(next({ request: { status: "working", stage: "review" }, step: withPass, passes, running: true }).headline,
    "Plan: Senior review and Review pass");
  assert.equal(next({ request: { status: "working", stage: "review" }, step: withPass, passes }).primary, null);
  const stopped = next({ request: request("review", "accepted", { followup: null, stopped: true, error: "Paused at your request." }), step: withPass, passes });
  assert.deepEqual([stopped.state, stopped.headline, stopped.supporting, stopped.primary],
    ["paused", "Senior review and Review pass paused", "It was stopped. Continue carries it on, or send a message to do something else.", continueAction()]);
});

// The owner, 1 Dec 2026: "if I STOP a pass, it should only be started if I PRESS a button." After Stop at a pass, the
// person sent an unrelated message and the bar went back to "Plan: pass Security (2 of 5)" while its answer ran. A
// request that replaced the person's stopped plan step keeps it paused (planPaused): the bar says so while that answer
// runs and after it, with the plan's Continue, which waits for the answer to end; Stop stops the answer.
test("a plan the person stopped stays paused through a message they send, while its answer runs and after it, with the plan's Continue", () => {
  const security = { step: "pass", item: 2, items: 5, title: "Security pass", scope: "whole app" };
  const planPaused = { stage: "pass", title: "Security pass", item: "Security pass: whole app" };
  const message = { messageId: "message-2", status: "working", stage: "implementation", workflow: true, delivery: "accepted", turnId: "turn-2", planPaused };
  const passes = { done: 1, total: 5 };
  const plansContinue = (fields = {}) => ({ kind: "passes", label: "Continue", enabled: true, waits: "", progress: "", ...fields });
  const running = next({ request: message, step: security, passes, running: true, busy: "turn" });
  assert.deepEqual([running.state, running.headline, running.supporting, running.next, running.primary, running.secondary],
    ["passes-stopped", "Passes stopped at Security pass (whole app)", "4 passes left. Continue restarts the passes from Security pass (whole app).",
      "1 of 5 done", plansContinue({ enabled: false, waits: "available when this answer ends" }), { kind: "stop", label: "Stop" }]);
  const answered = next({ request: { ...message, status: "complete" }, step: security, passes });
  assert.deepEqual([answered.state, answered.primary, answered.secondary], ["passes-stopped", plansContinue(), null]);
  assert.equal(next({ request: { ...message, status: "complete" }, step: security, passes, pendingAction: "passes" }).primary.progress, "Continuing…");
  // Senior's review of the plan the person stopped: paused until the plan's Continue too.
  const review = next({ request: { ...message, status: "complete", planPaused: { stage: "review" } }, step: { step: "review" }, passes });
  assert.deepEqual([review.state, review.headline, review.supporting, review.primary], ["paused", "Senior review paused",
    "It was stopped. Continue carries it on.", plansContinue()]);
  // The message's own waiting state and decisions come first; a goal that waits holds the plan's passes.
  assert.equal(next({ request: { ...message, status: "waiting", delivery: "pending", followup: { messageId: "f" } }, step: security, passes }).state, "waiting");
  assert.equal(next({ request: { ...message, status: "complete" }, step: security, passes, goal: { status: "paused", objective: "Ship" } }).state, "goal");
  // A plan no longer at the step the person stopped (its items reopened) is not paused there.
  assert.equal(next({ request: message, step: implementing, running: true }).headline, "Plan: implementing item 2 of 3, Replies join their thread");
  // An item the person stopped: paused until the plan's Continue, while the message's answer runs too.
  const item = next({ request: { ...message, planPaused: { stage: "implementation" } }, step: implementing, running: true, busy: "turn" });
  assert.deepEqual([item.state, item.headline, item.supporting, item.primary, item.secondary], ["paused",
    "Item 2 of 3, Replies join their thread paused", "It was stopped. Continue carries it on.",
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
