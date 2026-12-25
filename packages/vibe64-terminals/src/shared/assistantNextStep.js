import { assistantRoutingRequestCanBeReplaced, assistantRoutingStatusLabel } from "@local/vibe64-runtime/shared/assistantRouting";
import { REQUEST_ENDED, requestReports, requestView } from "@local/vibe64-runtime/shared/assistantRequestState";
import { assistantRunsWholeChecks } from "@local/vibe64-runtime/shared/assistantWholeChecks";
import {
  workPlanBackgroundWork, workPlanCurrent, workPlanStatusLine, workPlanTitles, workPlanWaitingWork, workPlanWork
} from "./assistantWorkPlan.js";
import { planWaitingLine, workPlanState } from "./planState.js";
import { turnInterruptionNamesDay } from "./turnInterruptionText.js";

// When an action held by other work becomes available: during the assistant's turn, while the person's message is
// sent, or while their spoken message is taken.
const HELD_UNTIL = Object.freeze({
  turn: "available when this answer ends",
  message: "available once your message is sent",
  voice: "available once your spoken message is sent"
});
// What the pressed action's button shows while it is submitted.
const PROGRESS = Object.freeze({
  implement: "Starting…",
  plan: "Continuing…",
  goal: "Continuing…",
  lost: "Continuing…",
  check: "Checking…",
  continue: "Continuing…",
  pause: "Pausing…",
  resume: "Resuming…",
  retry: "Retrying…"
});
// The secondary action that stops what runs: the composer's Stop while an answer runs, else the running card's (the
// chat's pressNextStepSecondary); both are the server's one Stop (stopSessionWork).
const STOP = Object.freeze({ kind: "stop", label: "Stop" });
// Under a plan that waits for the person (or for something outside the chat, "Waiting for: <what>"): how it goes on.
// Only the person's own messages carry it on (15 Dec 2026), never Colleague's or another session's.
const PLAN_GOES_ON = "Your next message carries the plan on.";
// Under a paused plan: only the person's Resume turns it back on.
const PLAN_PAUSED_GOES_ON = "Resume carries the plan on.";
// Under a running Master pass whose wait for the person carries an error: their reply carries it on (carryMasterPass).
const MASTER_PASS_GOES_ON = "Your next message carries the Master pass on.";
// The waits whose message the person doesn't read behind the card's Details: a final check's is the AI's to explain in
// its report turn's reply, a question's reply in chat says what, and a wait outside the chat's line says what it waits
// for. Every other wait's message (2 turns without progress, a turn that ended or was interrupted) is there, whole.
const WAITS_WITHOUT_WHY = Object.freeze(["check-failed", "check-not-run", "check-stale", "check-stopped", "question", "outside"]);
// A request whose turn, one that reports, ended without saying where it got (assistantRequestState.js requestView): the
// owner's words, 22 Dec 2026, and how it goes on. Nothing retries it by itself.
const UNREPORTED = "The AI stopped without saying where it got";
const UNREPORTED_GOES_ON = "Continue sends its step again; your next message goes on too.";
// The waits that still hold while the AI's engine runs a turn beside them: Vibe64's own refusals and the final check's
// outcome (the plan's explicit state), the AI's wait for something outside the chat and its reports of no progress. A
// question and an interrupted turn give way to the turn that runs.
const WAITS_WHILE_WORKING = Object.freeze(["ended", "outside", "stalled", "check-failed", "check-not-run", "check-stopped", "check-stale"]);
// The goal statuses that wait for Continue, which resumes them (the server's RESUMABLE_GOAL_STATUSES).
const GOAL_WAITS = Object.freeze(["paused", "blocked", "usageLimited"]);

/**
 * Whether a goal waits for Continue: paused, blocked, or at its usage limit.
 * @param {{ status?: string } | null} goal
 */
const assistantGoalWaits = (goal) => GOAL_WAITS.includes(goal?.status);

/** "13:32" in the viewer's own time, from ISO text or milliseconds. */
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

function localClock(at, { date: withDay = false } = {}) {
  const date = new Date(at);
  if (Number.isNaN(date.getTime())) return "";
  const time = `${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`;
  return withDay ? `${MONTHS[date.getMonth()]} ${date.getDate()}, ${time}` : time;
}

/**
 * What a request's step does, in words: the item, its Review and Deslop (as the plan names it, workPlanWork), the
 * plan's full test suite in an AI turn, or the person's own request in a plain chat.
 * @param {object | null} step the plan's step (workPlanStep)
 * @param {object | null} request the saved routing request
 */
function stepWork(step, request) {
  if (assistantRunsWholeChecks(request)) return "the plan's full test suite";
  if (!step || step.step === "completed" || !request?.stage) return request?.stage === "review" ? "Senior review" : "your request";
  return workPlanWork(step);
}

/**
 * The saved request's own state: whether it shows, the action it takes (Implement plan, or Check delivery, with whether
 * it can be pressed now), and the delivery it was left in. A request never waits for the person (10 Dec 2026): it is
 * open or it ended, and the person's next message goes on; a plan waits in its own record (shared/planState.js).
 * `view` is what the request is now, read with its engine (assistantRequestState.js requestView).
 */
function requestState(request, { mode, selection, busy, pendingAction, step, view }) {
  const previousAttempt = Boolean(request.stopped && request.delivery === "uncertain" &&
    assistantRoutingRequestCanBeReplaced(request, selection));
  const label = previousAttempt ? "Previous assistant delivery unconfirmed" : assistantRoutingStatusLabel(request);
  // A plan the person hasn't approved (Plan ready, nothing built: shared/planState.js), once what answered since has
  // ended, stopped without saying where it got, or they stopped it: Implement plan is its next step, in every role's
  // chat but Custom's (approvable).
  const approves = approvable(step, mode) && !request.helper &&
    (request.status === REQUEST_ENDED || request.stopped || view === "unreported") && ["pending", "accepted"].includes(request.delivery);
  const needsAction = approves || request.delivery === "uncertain" && Boolean(request.followup || previousAttempt);
  // The original unsent message's delivery controls stay on its bubble.
  const hidden = request.stopped && !request.followup && !request.attemptedMessageId && !request.helper && !needsAction ||
    !request.followup && !request.helper && !previousAttempt && ["failed", "uncertain"].includes(request.delivery);
  const shown = !hidden && Boolean(label && (request.error || needsAction));
  let action = null;
  if (shown && needsAction) {
    const kind = approves ? "implement" : "check";
    // Checking delivery only reads the saved attempt, so it works during a turn; Implement plan waits for it.
    const held = kind === "check" ? "" : HELD_UNTIL[busy] || "";
    action = {
      kind,
      label: kind === "implement" ? "Implement plan" : "Check delivery",
      enabled: !pendingAction && !held,
      waits: pendingAction ? "" : held,
      progress: pendingAction ? PROGRESS[kind] : ""
    };
  }
  return { shown, label, previousAttempt, action };
}

/**
 * Whether Implement plan starts the chat's plan: one nothing of which is built and nothing runs (Plan ready), in an Auto,
 * Senior or Junior chat, whose role implements it (21 Dec 2026, mobilynet: a plan saved in a Senior chat read "Plan
 * ready: approve it to start …" with no Implement anywhere). Vibe64 starts no building turn in a Custom chat, so it offers
 * none there (a turn asked there to build the plan still builds it, plan start).
 * @param {object | null} step the plan's step (workPlanStep)
 * @param {string} mode the chat's mode
 */
const approvable = (step, mode) => step?.step === "implementation" && !step.built && workPlanState(step).state === "ready" &&
  !["custom", "fix"].includes(mode);

/** The action a primary button takes, held while other work holds the chat and labelled while it is submitted. */
function hold(kind, label, { busy, pendingAction, holds = true }) {
  const held = holds ? HELD_UNTIL[busy] || "" : "";
  return { kind, label, enabled: !pendingAction && !held, waits: pendingAction ? "" : held, progress: pendingAction ? PROGRESS[kind] || "" : "" };
}

/** The plan's freshness when it is behind its work: how many files changed since its last update. */
const behindLine = (freshness) => freshness?.behind ? freshness.changed.replace(/ since$/u, " since the plan's last update") : "";

/**
 * The one next step above Main chat's message box: what waits, why, and the one action that continues it, or what
 * runs. It is the only place that decides whether something waits and what continues it, so the chat shows one
 * action for one waiting thing. Precedence, top wins: a decision (questions, Implement plan); a running Master pass's
 * wait for the person that carries an error, with Stop; a paused plan, with
 * Resume; a plan waiting for the person, with Retry and Pause (their next message carries it on too), or, while a turn
 * still runs beside it, that turn with Stop and Retry held until it ends; a turn that ended without saying where it got,
 * with Continue (the owner, 22 Dec 2026: read from the request and the engine, never stored); a delivery left unconfirmed
 * (Check delivery); a request's error, which only says what went wrong (a request never waits: the person's next message
 * goes on, 10 Dec 2026); a goal waiting for Continue; what runs, with Stop, and Pause beside it while a plan works or
 * checks; the progress Vibe64 lost track of; the plan's line. Continue carries on a goal (`goal`) or a turn whose
 * progress was lost (`lost`, which sends "Continue."). A plan is on until the person pauses it (shared/planState.js).
 * @param {object} input
 * @param {object | null} [input.request] the saved routing request
 * @param {object | null} [input.step] the open plan's step (workPlanStep)
 * @param {boolean} [input.planControls] the person may pause, resume or implement this chat's plan now (the owner's Main
 *   chat, a lesson's and Fix it with AI's too, with no goal holding it)
 * @param {{ status: string, objective?: string, resumesAt?: number, outOfCredit?: boolean } | null} [input.goal] the
 *   chat's goal, when Continue can resume it
 * @param {boolean} [input.goalNeedsRole] the goal can't be resumed in Auto: Senior or Junior is chosen first
 * @param {boolean} [input.running] the assistant's turn runs (a plan whose full test suite runs shows as running too)
 * @param {boolean} [input.observationLost] Vibe64 lost track of the turn's progress, and it ended
 * @param {number} [input.questions] the questions the chat offers answers for
 * @param {"" | "turn" | "message" | "voice"} [input.busy] what holds the chat
 * @param {string} [input.pendingAction] the action being submitted: implement, pause, resume, goal, lost or check
 * @param {string} [input.mode] the chat's mode
 * @param {object | null} [input.selection] the chat's AI selection
 * @param {{ behind: boolean, changed: string } | null} [input.freshness] the plan's (workPlanFreshness)
 * @param {{ title: string, paused: boolean } | null} [input.next] the plan the session's queue starts next, which the
 *   plan's line names after it ("Next: <title>", alone once no plan is current, then saying that Resume queue starts
 *   it), and whether the queue is paused
 * @param {(at: string | number, options?: { date?: boolean }) => string} [input.clock] a time (ISO text or milliseconds)
 *   as the person reads it, with its day when `date`
 * @returns {{ state: string, icon: string, headline: string, supporting: string, next: string,
 *   primary: { kind: string, label: string, enabled: boolean, waits: string, progress: string } | null,
 *   secondary: { kind: "stop" | "view-plan" | "pause", label: string, progress?: string } | null,
 *   label: string, details: string, report: boolean } | null}
 */
function assistantNextStep({
  request = null, step = null, planControls = false, goal = null, goalNeedsRole = false, running = false, observationLost = false,
  questions = 0, busy = "", pendingAction = "", mode = "", selection = null, freshness = null, next = null,
  clock = localClock
} = {}) {
  const options = { busy, pendingAction };
  // Whether the request's turn reports where it got: Auto's workflow, or the plan's own turn while the plan builds.
  const planBuilds = step?.planState?.on !== false && step?.planState?.phase === "building" && !step.planState.waiting;
  const view = requestView(request, { busy: running, reports: requestReports(request, planBuilds) });
  const own = request ? requestState(request, { mode, selection, busy, pendingAction, step, view }) : null;
  // A headline leads with its status ("Waiting for you: 2 of 6 built, 1 tested · …"), as the plan's status line does: the
  // card is one row whose headline a phone cuts with an ellipsis, so a long title is what is cut, never what waits or runs.
  const work = stepWork(step, request);
  // What waits on the person, as the plan's own line reads, naming each item blocked on them (workPlanWaitingWork).
  const waitsOn = request?.stage === "implementation" && workPlanWaitingWork(step) || "";
  const facts = (state, icon, headline, supporting, nextLine = "") =>
    ({ state, icon, headline, supporting, next: nextLine, primary: null, secondary: null, label: "", details: "", report: false });
  // A request's error, unless the conversation shows it already as the outcome's explanation.
  const error = request?.error && request.error !== request.outcome?.explanation ? request.error : "";
  // A request's card: its Details are its status (who it is for) and its error, unless the error is its reason here.
  const card = (state, icon, headline, supporting, primary, secondary = null, { reason = false } = {}) => ({
    ...facts(state, icon, headline, reason && error || supporting, behindLine(freshness)),
    primary,
    secondary,
    label: own?.label || "",
    details: reason ? "" : error,
    report: Boolean(request?.error)
  });

  const planNow = step ? workPlanState(step) : null;
  // The plan is on (the person's flag): it works, checks, or waits for them, and Pause holds it.
  const planOn = ["working", "checking", "waiting"].includes(planNow?.state);
  // Pause never waits for the turn it holds the plan after: it interrupts nothing (the server's controlPlan).
  const pause = (place) => planControls && planOn
    ? place === "primary" ? hold("pause", "Pause", { ...options, holds: false })
      : { kind: "pause", label: "Pause", progress: pendingAction === "pause" ? PROGRESS.pause : "" }
    : null;
  // A Master pass waiting for the person is still going on (Save and Update wait for its end), and Stop is how the
  // person ends it without replying (the server's Stop of a request that asked, markStopped), which records and saves it:
  // its waiting cards offer Stop in Pause's place.
  const masterPass = request?.task === "master-pass" && request.status !== "complete" && !request.stopped ? STOP : null;
  // A running Master pass asks the person (waitInMasterPass sets awaitingAnswer) whatever its plan waits for; a plan wait
  // that is no question (a final check stopped or run on stale code, a turn that couldn't start, no progress) is the
  // plan's own, whose card below says why (the catch-up review, 23 Dec 2026: it read "It asked you something").
  const planWaitsOtherwise = planNow?.state === "waiting" && planNow.waiting?.kind !== "question";
  // The request waits for the person's reply. Outside a running Master pass only a question leaves it asking; a running
  // Master pass asks whatever it waits for (waitInMasterPass clears its outcome and error), so the card can't tell its
  // AI's question (numbered, answer choices, in its commentary, dismissed) from its AI's own wait: both read as a
  // question. Only an error the wait carries again (2 turns without progress, a refused next pass or step) tells it
  // apart, and its card says so (the catch-up reviews, 23 Dec 2026: "It asked you something" hid a stall's error, then
  // "Waiting for you: the Master pass" stood for real questions the chat's count can't see).
  const waitsForReply = !running && planNow?.state !== "paused" && request?.awaitingAnswer && !request.stopped &&
    own?.action?.kind !== "implement" && !planWaitsOtherwise;
  const asksQuestion = !masterPass || !request.error;
  // A decision: the person's answer, or Implement plan. A paused plan's card comes first: the question waits in the
  // message box, and while the plan is on the person's reply is its next turn, which answers them first and carries it on.
  // While the engine runs a turn, it is work, never a question (the AI may say more), whatever the request says.
  if ((!running && planNow?.state !== "paused" && questions > 0 && step && step.step !== "completed") || (waitsForReply && asksQuestion)) {
    const asked = questions > 0 ? `It asked ${questions} ${questions === 1 ? "question" : "questions"}. Answer below` : "It asked you something. Reply below";
    // Nothing runs or waits but the person: their reply, or any message, goes on, so the card has no Stop, but for a
    // Master pass waiting for them (masterPass).
    if (planOn) {
      const waitingCard = facts("needs-you", "$info", `Waiting for you: ${waitsOn || work}`, `${asked}; your reply carries the plan on.`);
      return { ...waitingCard, secondary: masterPass || pause("secondary") };
    }
    // A plan waiting for approval keeps Implement plan beside the question (every stop shows its action, 21 Dec 2026).
    return {
      ...facts("needs-you", "$info", request?.stage ? `Needs you: ${waitsOn || work}` : "The assistant needs you", `${asked}; your reply goes back to it.`),
      primary: planControls && approvable(step, mode) ? hold("implement", "Implement plan", options) : null,
      secondary: masterPass
    };
  }
  // A running Master pass whose wait carries an error (2 turns without progress, a refused next pass or step): it waits
  // for the person's next message, its error in Details, and Stop.
  if (waitsForReply) {
    return {
      ...facts("waiting", "$pending", `Waiting for you: ${waitsOn || "the Master pass"}`, MASTER_PASS_GOES_ON, behindLine(freshness)),
      secondary: masterPass,
      label: own?.label || "",
      details: error,
      report: Boolean(request.error)
    };
  }
  if (!running && own?.action?.kind === "implement") {
    // The headline carries what matters, so the card closed to its one line still says it: the items' titles are behind
    // More. Implement plan starts every ready item together.
    const implementing = step?.step === "implementation";
    const count = implementing && (step.built ? `${step.built} of ${step.items} built` : `${step.items} ${step.items === 1 ? "item" : "items"}`);
    const titles = implementing ? workPlanTitles(workPlanCurrent(step)) : "";
    const at = count ? `: ${count}` : "";
    const starts = titles ? `Implement plan starts ${titles}.` : "Implement plan starts it.";
    const viewPlan = { kind: "view-plan", label: "View plan" };
    return { ...card("plan-ready", "$checklist", `Plan ready${at}`, starts, own.action, viewPlan), next: "" };
  }
  // The person paused the plan: its progress and Resume, never held by a turn. The turn or final check Pause let finish
  // keeps its Stop beside it until it ends (workPlanBackgroundWork: a check runs with no turn). Paused hides why it
  // waited; Resume shows it again. Where Main chat can't go on with a plan (a goal holds it, or a team member's chat) it
  // only says so.
  if (planNow?.state === "paused") {
    return {
      ...facts("paused", "$pause", workPlanStatusLine(step, { request, freshness, next }), PLAN_PAUSED_GOES_ON),
      primary: planControls ? hold("resume", "Resume", { ...options, holds: busy !== "turn" }) : null,
      secondary: running || workPlanBackgroundWork(step) ? STOP : null
    };
  }
  // The plan waits for the person (shared/planState.js), still on: its line, in short plain words ("Waiting for you:
  // <why>", or "Waiting for: <what>" for the AI's wait for something outside the chat, the owner's choice, 15 Dec 2026),
  // and that their next message carries it on. Every stop shows its reason and Retry (the owner, 21 Dec 2026), which
  // goes on with the plan's next step at once (the server's Resume of a waiting plan); Pause holds it instead. While a
  // turn still runs beside the wait (Vibe64's own turn explaining a final check that couldn't run, or one the person
  // steered), that turn is the state (one truth, 21 Dec 2026: mobilynet read "Waiting for you" while its turn ran, and a
  // typed "retry" only steered it): the card shows it with Stop, and Retry is held until it ends.
  // The wait's own message (2 turns without progress, say) is behind More, in Details, where no AI explains it
  // (WAITS_WITHOUT_WHY); a final check's commands, check ids, file lists and error lines stay in the plan's record, for
  // the AI, whose reply says why (the owner, 9 Dec 2026).
  if (planNow?.state === "waiting") {
    const { waiting } = planNow;
    const why = WAITS_WITHOUT_WHY.includes(waiting.kind) ? "" : String(waiting.message || "").trim();
    const retry = (held) => planControls ? hold("retry", "Retry", held ? { ...options, busy: options.busy || "turn" } : options) : null;
    // A turn running beside the wait is the plan at work. A wait that no longer holds while the AI works (its question,
    // which it may say more after; its turn's interruption) gives way to the plan's own working line, never its why
    // (22 Dec 2026, the owner: "Plan: working · the AI ended its turn without reporting" read while the AI worked).
    if (running) {
      const working = WAITS_WHILE_WORKING.includes(waiting.kind) ? `Plan: working · ${waiting.why}`
        : workPlanStatusLine({ ...step, planState: { ...step.planState, waiting: null } }, { request, freshness, running: true, next });
      return { ...facts("running", "$playCircle", working, `Retry is ${HELD_UNTIL.turn}.`), primary: retry(true), secondary: STOP };
    }
    // A Master pass's plan keeps Retry, which goes on as the person's reply to the Master pass would, and Stop in Pause's
    // place.
    return {
      ...facts("waiting", "$pending", planWaitingLine(waiting), PLAN_GOES_ON, behindLine(freshness)),
      primary: retry(false),
      secondary: masterPass || pause("secondary"),
      details: why
    };
  }
  // The request's turn ended without saying where it got, and nothing runs: one Continue, and Pause beside it while the
  // plan is on. If the engine wakes again, this reads as running again.
  if (view === "unreported") {
    return {
      ...facts("stopped", "$pending", UNREPORTED, UNREPORTED_GOES_ON, behindLine(freshness)),
      primary: hold("continue", "Continue", options),
      secondary: pause("secondary")
    };
  }
  // The request's own card (its unconfirmed delivery, its error) is never the bar while the engine runs: one truth,
  // the engine's (22 Dec 2026).
  if (own?.shown && !running) {
    if (own.action?.kind === "check") {
      const supporting = own.previousAttempt
        ? "Send a new message to continue with your selected assistant. Check delivery only checks the previous attempt."
        : "Vibe64 couldn't confirm the AI got it. Check delivery asks again without sending it twice.";
      return card("unconfirmed", "$warning", own.previousAttempt ? own.label : `Did the AI get ${work}?`, supporting, own.action);
    }
    // Shown for its error alone (a turn that ended unreported, say): no action, its Details say what went wrong, and the
    // person's next message goes on.
    return card("notice", "$errorFilled", own.label, "", null, null, { reason: true });
  }
  // A goal waiting for Continue: paused, blocked, or at its usage limit.
  if (assistantGoalWaits(goal)) {
    // resumesAt, in epoch seconds, is when Vibe64 continues it by itself once the limit has reset.
    const resumes = goal.status === "usageLimited" && !goal.outOfCredit && Number(goal.resumesAt) > 0
      ? clock(goal.resumesAt * 1000, { date: turnInterruptionNamesDay(Date.now(), goal.resumesAt * 1000) })
      : "";
    const headline = { paused: "Goal paused", blocked: "Goal blocked" }[goal.status] || (goal.outOfCredit ? "Goal out of credit" : "Goal waits for the usage limit");
    let supporting = resumes ? `Vibe64 continues it at ${resumes}.` : "Continue starts its next turn.";
    if (goalNeedsRole) supporting = "Choose Senior or Junior to continue it.";
    const objective = String(goal.objective || "").trim();
    const shown = objective.length > 140 ? `${objective.slice(0, 140).trimEnd()}…` : objective;
    return {
      ...facts("goal", "$autorenew", headline, supporting, shown ? `Goal: ${shown}` : ""),
      // A goal command: it goes while an answer runs, as the Goal menu's own resume did, and waits only for a message sent.
      primary: goalNeedsRole ? null : hold("goal", "Continue", { ...options, holds: options.busy !== "turn" })
    };
  }
  // What runs: the assistant's turn, or the plan's full test suite in the background with no turn (a host's check
  // runner), which Stop stops too: Stop ends it now, and leaves the plan on. Beside it, while the plan works or checks,
  // Pause holds the plan once what runs finishes.
  if (running || planNow?.state === "checking") {
    // With no plan, an unrelated turn's Stop is the message box's: the queue's next plan waits for the plan line.
    const line = step ? workPlanStatusLine(step, { request, freshness, running: true, next }) : "";
    return line && planNow?.state !== "done" ? { ...facts("running", "$playCircle", line, ""), primary: pause("primary"), secondary: STOP } : null;
  }
  if (observationLost) {
    const lost = facts("lost", "$linkOff", "Vibe64 lost track of the assistant", "Continue sends “Continue.” as your message.");
    return { ...lost, primary: hold("lost", "Continue", options) };
  }
  const line = workPlanStatusLine(step, { request, freshness, next });
  if (!line) return null;
  // A plan not running with items built and no record (an earlier editor's half-built plan, or one whose record a failed
  // archive cleared) goes on with Implement plan, and so does one nothing of which is built, whatever request came last
  // or none (21 Dec 2026: every stop shows its action).
  const resumable = planNow?.state === "ready" && (step.step === "review" || step.built > 0 || approvable(step, mode));
  if (resumable) return { ...facts("plan", "$checklist", line, ""), primary: planControls ? hold("implement", "Implement plan", options) : null };
  if (planNow?.state !== "done") return facts("plan", "$checklist", line, "");
  return facts("finished", "$checkCircleFilled", line, "");
}

export { assistantGoalWaits, assistantNextStep };
