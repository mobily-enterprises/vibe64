import assert from "node:assert/strict";
import test from "node:test";
import { assistantRoutingStatusLabel } from "@local/vibe64-runtime/shared/assistantRouting";
import { assistantNextStep, typedNextStepAction } from "../../packages/vibe64-terminals/src/shared/assistantNextStep.js";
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
  assert.equal(next({ request: planning, step: unapproved, mode: "senior" }).primary, null, "a direct chat's approval is a message");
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
  // it carried says so in its own record (planState.js), with Retry.
  assert.equal(next({ request: request("review", "pending", { stopped: true }) }), null);
  const stoppedPlan = { ...built, planState: { state: "stopped", stopped: { reason: "stop", summary: "you pressed Stop", message: "" } } };
  const plan = next({ request: request("review", "pending", { stopped: true }), step: stoppedPlan, planContinues: true });
  assert.deepEqual([plan.state, plan.primary.label], ["stopped", "Retry"]);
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
  // Independent items start together: Implement plan names every ready one. (A plan partly built goes on with Retry.)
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

test("with nothing waiting, a plan's line is a fact with no action; a goal waits for Continue; lost progress offers Continue", () => {
  const building = next({ step: { ...built, planState: { state: "building" } }, planContinues: true });
  assert.deepEqual([building.state, building.headline, building.primary], ["plan", "Plan: building · Review and Deslop", null]);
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
// archive cleared) showed no way on.
test("a plan not running with items built offers Retry, which goes on with it; one nothing built waits for Implement plan", () => {
  for (const step of [{ ...implementing }, built]) {
    const ready = next({ step, planContinues: true });
    assert.deepEqual([ready.state, ready.primary], ["plan", { kind: "retry", label: "Retry", enabled: true, waits: "", progress: "" }], step.step);
    assert.equal(next({ step, planContinues: false }).primary, null, `${step.step}: not where the chat can't go on with it`);
    assert.equal(next({ step, planContinues: true, busy: "message" }).primary.enabled, false);
  }
  assert.equal(next({ step: { ...implementing, built: 0 }, planContinues: true }).primary, null);
});

test("what runs is a fact whose only action is Stop, and the precedence keeps one step: decision, request, goal, running, lost, plan", () => {
  const running = next({ request: { status: "working", stage: "review", planReview: true }, step: { ...built, planState: { state: "building" } }, running: true });
  assert.deepEqual([running.state, running.headline, running.supporting, running.primary, running.secondary],
    ["running", "Plan: building · Review and Deslop", "", null, { kind: "stop", label: "Stop" }]);
  assert.equal(next({ request: { status: "working", stage: "implementation" }, step: { ...implementing, planState: { state: "building" } }, running: true }).headline,
    "Plan: building · 1 of 3 built");
  assert.equal(next({ running: true }), null, "a plain chat's answer has the message box's own status");
  // A turn runs beside a plan nobody has started yet (Senior still writing it, say): the bar never asks to approve it
  // while its ▶ and Stop speak for the running turn (8 Dec 2026, the owner: "it says approve it to start but it has
  // already started").
  const writing = next({ step: { ...implementing, built: 0 }, running: true });
  assert.equal(writing.state, "running");
  assert.doesNotMatch(writing.headline, /approve it to start/u);
  assert.match(writing.headline, /^Plan not started yet: /u);
  // A plan whose full test suite runs in the background, with no AI turn (a host's check runner, or right after Retry):
  // the running card with Stop, with and without its part. Stopped and done keep their cards.
  const checking = (planState) => next({ step: { step: "completed", planState }, planContinues: true });
  for (const [planState, headline] of [
    [{ state: "checking" }, "Plan: waiting on background commands · the full test suite"],
    [{ state: "checking", part: { index: 2, count: 9, label: "lint" } }, "Plan: waiting on background commands · the full test suite, part 2 of 9 (lint)"]
  ]) {
    const card = checking(planState);
    assert.deepEqual([card.state, card.icon, card.headline, card.primary, card.secondary], ["running", "$playCircle", headline, null, { kind: "stop", label: "Stop" }]);
  }
  assert.equal(checking({ state: "stopped", stopped: { reason: "check-failed", summary: "lint failed", message: "" } }).state, "stopped");
  assert.equal(next({ step: { step: "completed" } }).state, "finished");
  // The AI's own turn that runs the suite (no host runner) names it in its words.
  assert.equal(next({ request: request("review", "uncertain", { wholeChecks: { status: "run" } }) }).headline, "Did the AI get the plan's full test suite?");
  const goal = { status: "paused" };
  assert.equal(next({ request: request("review", "pending"), step: implementing, questions: 1 }).state, "needs-you");
  assert.equal(next({ request: request("review", "pending", { error: "The AI ended its turn without reporting. Send a message to go on." }), goal }).state,
    "notice", "a request's error comes before a goal");
  assert.equal(next({ goal, running: true, observationLost: true, step: built, planContinues: true }).state, "goal");
  assert.equal(next({ running: true, observationLost: true, step: built, planContinues: true }).state, "running");
  assert.equal(next({ observationLost: true, step: built, planContinues: true }).state, "lost");
  // A plan behind its work says so on its next line.
  const behind = next({ step: built, planContinues: true, freshness: { behind: true, changed: "2 files changed since" } });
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
    "a built plan": next({ step: built, planContinues: true }),
    "the plan's step": next({ step: implementing }),
    "lost progress": next({ observationLost: true }),
    "questions with no request waiting": next({ step: implementing, questions: 2 })
  };
  for (const [what, card] of Object.entries(idle)) assert.notEqual(card?.secondary?.kind, "stop", `${what}: ${JSON.stringify(card)}`);
  assert.equal(idle["a review that ended asking the person"].state, "needs-you");
});

// The owner's simple model (7 Dec 2026): a plan stops with one message, and the person's Fix it or Retry goes on.
// E68, 8 Dec 2026: the person typed "Fix it" and the AI answered that typing doesn't press it; once, a typed "Fix it"
// started building the wrong thing. A message that is only a stopped plan's button's words presses that button.
test("a message that is only a stopped plan's button's words names that button; any other message names none", () => {
  const failed = next({ step: { ...built, planState: { state: "stopped", stopped: { reason: "check-failed", summary: "unit tests failed", message: "" } } },
    planContinues: true });
  const paused = next({ step: { ...built, planState: { state: "stopped", stopped: { reason: "message", summary: "you sent a message", message: "" } } },
    planContinues: true });
  assert.deepEqual(["Fix it", "fix it.", " FIX IT! ", "\"Fix it\"", "Retry", "retry."].map((typed) => typedNextStepAction(typed, failed)),
    ["fix", "fix", "fix", "fix", "retry", "retry"]);
  assert.deepEqual(["Resume", "resume.", "Retry", "Fix it"].map((typed) => typedNextStepAction(typed, paused)), ["retry", "retry", "", ""],
    "only the buttons shown");
  for (const typed of ["Fix it please", "fix the tests", "Retry it later", "", "Continue"]) assert.equal(typedNextStepAction(typed, failed), "", typed);
  const held = next({ step: { ...built, planState: { state: "stopped", stopped: { reason: "message", summary: "", message: "" } } },
    planContinues: true, running: true, busy: "turn" });
  assert.equal(typedNextStepAction("Resume", held), "", "a button that can't be pressed now is a message");
  assert.equal(typedNextStepAction("Retry", next({ step: built, planContinues: true })), "", "with no stopped plan, a message");
});

// The owner, 8 Dec 2026: a plan a message paused says so in one line and goes on with Resume, which does what Retry
// does; while the answer runs Resume is disabled with no line saying so. Nothing else of the card changes.
test("a plan a message paused is one line with Resume alone, disabled without a line while the answer runs", () => {
  const paused = { ...built, planState: { state: "stopped", stopped: { reason: "message", summary: "you sent a message",
    message: "Your message went to the AI at once." } } };
  const card = next({ step: paused, planContinues: true });
  assert.deepEqual([card.state, card.headline, card.supporting, card.next],
    ["stopped", "Plan is paused. A message was received. Press 'Resume'.", "", ""]);
  assert.deepEqual(card.primary, { kind: "retry", label: "Resume", enabled: true, waits: "", progress: "" });
  assert.equal(card.secondary, null);
  assert.deepEqual(card.stopped, { part: "" });
  const running = next({ step: paused, planContinues: true, running: true, busy: "turn" });
  assert.deepEqual([running.primary.label, running.primary.enabled, running.primary.waits], ["Resume", false, ""]);
  assert.equal(next({ step: paused }).primary, null, "where Main chat can't go on with a plan, it only says so");
});

// The stopped card is its headline and its actions (8 Dec 2026): a failed check's message, first error lines and log
// stay in the plan's record, for the AI, and never reach the card. A final check's stop, failed or not run, is explained
// in the AI's report turn's reply, never under its headline (the owner, 9 Dec 2026); every other stop says why under it.
test("a stopped plan offers Fix it and Retry under its headline, and why it stopped where no AI says it; nothing goes on by itself", () => {
  const message = "The plan's final check stopped at its first failing part: unit tests (npm test) exited 1.";
  const stopped = { ...built, planState: { state: "stopped", stopped: { reason: "check-failed", summary: "unit tests failed", message,
    stoppedIn: "checking", part: "unit tests", firstLines: ["✖ rejects a blank name"], checkId: "c-8", log: "vibe64-helper check follow c-8" } } };
  const card = next({ step: stopped, planContinues: true });
  assert.deepEqual([card.state, card.headline, card.supporting], ["stopped", "Plan stopped: unit tests failed", ""]);
  assert.deepEqual(card.primary, { kind: "fix", label: "Fix it", enabled: true, waits: "", progress: "" });
  assert.deepEqual(card.secondary, { kind: "retry", label: "Retry", enabled: true, waits: "", progress: "" });
  assert.deepEqual(card.stopped, { part: "unit tests" });
  assert.doesNotMatch(JSON.stringify(card), /vibe64-helper|rejects a blank name|npm test|c-8/u);
  // A check that couldn't run: its headline alone. Which check and why are the report turn's to say, in its reply.
  const refused = "The plan's final check couldn't run (jskit check): the test machine refused the check: its /dev/shm is 64 MB.";
  const notRun = next({ step: { ...built, planState: { state: "stopped", stopped: { reason: "check-not-run", summary: "the final check couldn't run",
    message: refused, stoppedIn: "checking", checkId: "c-9", log: "vibe64-helper check follow c-9" } } }, planContinues: true });
  assert.deepEqual([notRun.headline, notRun.supporting, notRun.stopped], ["Plan stopped: the final check couldn't run", "", { part: "" }]);
  assert.deepEqual([notRun.primary.label, notRun.secondary.label], ["Fix it", "Retry"]);
  const stalled = next({ step: { ...built, planState: { state: "stopped", stopped: { reason: "stalled", summary: "2 turns without progress",
    message: "Two turns reported no progress: the tests need a database." } } }, planContinues: true });
  assert.equal(stalled.supporting, "Two turns reported no progress: the tests need a database.");
  // So does a stop where nothing failed: what stopped it and what Retry does.
  const interrupted = next({ step: { ...built, planState: { state: "stopped", stopped: { reason: "interrupted", summary: "Vibe64 restarted during the final check",
    message: "The plan's final check stopped when Vibe64 restarted: Retry runs it again.", stoppedIn: "checking" } } }, planContinues: true });
  assert.equal(interrupted.supporting, "The plan's final check stopped when Vibe64 restarted: Retry runs it again.");
  // While the answer to the message that stopped it runs, both wait for it: the reason is each action's own (its tooltip
  // and accessible description), never a line of the card.
  const held = next({ step: stopped, planContinues: true, running: true, busy: "turn" });
  assert.deepEqual([held.primary.waits, held.secondary.waits, held.supporting, held.next],
    ["available when this answer ends", "available when this answer ends", "", ""]);
  assert.equal(next({ step: stopped, planContinues: true, pendingAction: "retry" }).secondary.progress, "Retrying…");
  // Where nothing failed for the AI to fix (the person's Stop, a turn that ended), Retry alone.
  for (const reason of ["stop", "ended", "interrupted"]) {
    const card = next({ step: { ...built, planState: { state: "stopped", stopped: { reason, summary: reason, message: "" } } }, planContinues: true });
    assert.deepEqual([card.primary.kind, card.primary.label, card.secondary], ["retry", "Retry", null], reason);
  }
  // Where the AI needs the person, the card says to reply, then press Retry, with Retry, and no second line (the owner,
  // 11 Dec 2026, retiring item 33's "Plan waiting" with no Retry): their reply, then Retry, carries the plan on.
  const question = next({ step: { ...built, planState: { state: "stopped", stopped: { reason: "question",
    summary: "the AI needs your answer: reply, then press Retry",
    message: "The AI needs your answer: reply in chat, then press Retry to carry the plan on." } } }, planContinues: true });
  assert.deepEqual([question.headline, question.supporting], ["Plan stopped: the AI needs your answer: reply, then press Retry", ""]);
  assert.deepEqual([question.primary.kind, question.primary.label, question.secondary], ["retry", "Retry", null]);
  // The AI's question waits in the message box, and the stopped plan's card stays the one card (11 Dec 2026, daniela: the
  // question's card, "your reply goes back to it", hid the plan's Retry until the reply came).
  for (const asked of [{ questions: 1 }, { request: request("implementation", "accepted", { awaitingAnswer: true }) }]) {
    const card = next({ step: { ...implementing, planState: { state: "stopped", stopped: { reason: "question",
      summary: "the AI needs your answer: reply, then press Retry", message: "" } } }, planContinues: true, ...asked });
    assert.deepEqual([card.state, card.headline, card.primary?.label], ["stopped", "Plan stopped: the AI needs your answer: reply, then press Retry", "Retry"],
      JSON.stringify(asked));
  }
  for (const reason of ["check-not-run", "stalled"]) {
    const card = next({ step: { ...built, planState: { state: "stopped", stopped: { reason, summary: reason, message: "" } } }, planContinues: true });
    assert.deepEqual([card.primary.kind, card.secondary.kind], ["fix", "retry"], reason);
  }
  // A stopped plan's card comes first, before the AI's questions (which wait in the message box, 11 Dec 2026: only Retry
  // carries a stopped plan on) and before a request's error.
  assert.equal(next({ step: stopped, planContinues: true, questions: 1 }).state, "stopped");
  assert.equal(next({ step: stopped, planContinues: true,
    request: request("implementation", "pending", { planInvolved: true, error: "The AI ended its turn without reporting." }) }).state, "stopped");
  // Where Main chat can't go on with a plan (a lesson, a goal), it only says so.
  const elsewhere = next({ step: stopped });
  assert.deepEqual([elsewhere.state, elsewhere.primary, elsewhere.secondary], ["stopped", null, null]);
});

// 12 Dec 2026: the AI engine stopped a building plan; the person's "Continue!" started a turn that went on with the plan's
// work, while Retry stayed greyed out ("available when this answer ends") and the bar said the plan was stopped. While a
// turn runs that can carry the plan (an implementation request that may report its plan finished), Fix it and Retry
// join it (planActionJoinsTurn); every other running turn holds them, and so does Retry whose next step is the final check.
test("a stopped plan's Fix it and Retry go while a turn that can carry the plan runs, and wait for any other", () => {
  const working = (fields = {}) => request("implementation", "accepted", { status: "working", mode: "auto", reviewsPlan: true, ...fields });
  const stoppedAt = (step, reason) => ({ ...step, planState: { state: "stopped", stopped: { reason, summary: reason, message: "" } } });
  const free = (kind, label) => ({ kind, label, enabled: true, waits: "", progress: "" });
  const held = (kind, label) => ({ kind, label, enabled: false, waits: "available when this answer ends", progress: "" });
  const during = (step, input = {}) => next({ step, planContinues: true, running: true, busy: "turn", request: working(), ...input });
  // The person's message after the stop: its turn builds, so Retry joins it.
  for (const step of [implementing, built]) {
    assert.deepEqual(during(stoppedAt(step, "interrupted")).primary, free("retry", "Retry"), step.step);
    const failed = during(stoppedAt(step, "check-failed"));
    assert.deepEqual([failed.primary, failed.secondary], [free("fix", "Fix it"), free("retry", "Retry")], step.step);
  }
  // A Senior chat's request that reviews its plan carries it too; a message's pause goes on with Resume.
  assert.deepEqual(during(stoppedAt(implementing, "stop"), { request: working({ mode: "senior" }) }).primary, free("retry", "Retry"));
  assert.deepEqual(during(stoppedAt(implementing, "message")).primary, free("retry", "Resume"));
  // A completed plan's Retry runs its final check, never beside a turn: it waits; its Fix it reopens the plan and joins.
  const completed = during(stoppedAt({ step: "completed" }, "check-failed"));
  assert.deepEqual([completed.primary, completed.secondary], [free("fix", "Fix it"), held("retry", "Retry")]);
  // A turn that can't carry the plan holds both: a pass, the report turn, a reply that may only answer, a lesson's Senior
  // turn that doesn't review its plan, a stopped request, one not yet accepted, and no request at all.
  for (const request of [working({ workflow: false, task: "deslop" }), working({ workflow: false, stage: null, reason: "conversation" }),
    working({ stage: "planning" }), working({ stage: "review" }), working({ mode: "senior", reviewsPlan: false }), working({ stopped: true }),
    working({ delivery: "sending" }), null]) {
    const card = during(stoppedAt(implementing, "check-failed"), { request });
    assert.deepEqual([card.primary, card.secondary], [held("fix", "Fix it"), held("retry", "Retry")], JSON.stringify(request));
  }
  // A message being sent holds them whatever runs.
  const sending = next({ step: stoppedAt(implementing, "interrupted"), planContinues: true, busy: "message", request: working() });
  assert.deepEqual(sending.primary, { ...held("retry", "Retry"), waits: "available once your message is sent" });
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
