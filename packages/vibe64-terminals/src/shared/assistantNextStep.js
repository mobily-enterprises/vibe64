import { assistantRoutingRequestCanBeReplaced, assistantRoutingStatusLabel } from "@local/vibe64-runtime/shared/assistantRouting";
import { assistantRunsWholeChecks } from "@local/vibe64-runtime/shared/assistantWholeChecks";
import { workPlanCurrent, workPlanStatusLine, workPlanTitles, workPlanWaitingWork, workPlanWork } from "./assistantWorkPlan.js";
import { planActionJoinsTurn, planStopFailed, planStopLine, planStopWhy, workPlanState } from "./planState.js";

// When an action held by other work becomes available: during the assistant's turn, while the person's message is
// sent, or while their spoken message is taken. A stopped plan's card shows it only as the held action's tooltip and
// accessible description, never as a line of its own.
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
  fix: "Starting…",
  retry: "Retrying…"
});
// The secondary action that stops what runs: the composer's Stop while an answer runs, else the running card's (the
// chat's pressNextStepSecondary); both are the server's one Stop (stopSessionWork).
const STOP = Object.freeze({ kind: "stop", label: "Stop" });
// The one line of a plan a message paused.
const MESSAGE_PAUSE = "Plan is paused. A message was received. Press 'Resume'.";
// Under a plan's wait for something outside the chat ("Waiting for: <what>", planWaitStop): how it goes on.
const PLAN_WAIT_GOES_ON = "The next message carries the plan on, yours or another session's.";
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
 * What a request's step does, in words: the plan's change, the item, its Review and Deslop (as the plan names it,
 * workPlanWork), the plan's full test suite in an AI turn, or the person's own request in a plain chat.
 * @param {object | null} step the plan's step (workPlanStep)
 * @param {object | null} request the saved routing request
 */
function stepWork(step, request) {
  if (assistantRunsWholeChecks(request)) return "the plan's full test suite";
  if (request?.stage === "planning") return workPlanWork(step, request);
  if (!step || step.step === "completed" || !request?.stage) return request?.stage === "review" ? "Senior review" : "your request";
  return workPlanWork(step, request);
}

/**
 * The saved request's own state: whether it shows, the action it takes (Implement plan, or Check delivery, with whether
 * it can be pressed now), and the delivery it was left in. A request never waits for a Continue (10 Dec 2026): it runs or
 * it ends, and the person's next message goes on; a plan waits in its own record (shared/planState.js).
 */
function requestState(request, { mode, selection, busy, pendingAction, step }) {
  const previousAttempt = Boolean(request.stopped && request.delivery === "uncertain" &&
    assistantRoutingRequestCanBeReplaced(request, selection));
  const label = previousAttempt ? "Previous assistant delivery unconfirmed" : assistantRoutingStatusLabel(request);
  // A plan the person hasn't approved (Plan ready, nothing built: shared/planState.js), once what answered since has
  // ended or they stopped it: Implement plan is its next step.
  const approves = mode === "auto" && step?.step === "implementation" && !step.built && workPlanState(step).state === "ready" &&
    !request.helper && (request.status === "complete" || request.stopped) && ["pending", "accepted"].includes(request.delivery);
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
 * action for one waiting thing. Precedence, top wins: a decision (questions, Implement plan); a stopped plan, with
 * Fix it (`fix`) and Retry (`retry`); a delivery left unconfirmed (Check delivery); a request's error, which only says
 * what went wrong (a request never waits: the person's next message goes on, 10 Dec 2026); a goal waiting for Continue;
 * what runs; the progress Vibe64 lost track of; the plan's line. Continue carries on a goal (`goal`) or a turn whose
 * progress was lost (`lost`, which sends "Continue."). Whatever runs has Stop as its secondary action, as the
 * composer's Stop stops the answer itself.
 * @param {object} input
 * @param {object | null} [input.request] the saved routing request
 * @param {object | null} [input.step] the open plan's step (workPlanStep)
 * @param {boolean} [input.planContinues] Main chat may go on with a plan now: a stopped plan offers Fix it and Retry, and
 *   one not running with items built offers Retry
 * @param {{ status: string, objective?: string, resumesAt?: number, outOfCredit?: boolean } | null} [input.goal] the
 *   chat's goal, when Continue can resume it
 * @param {boolean} [input.goalNeedsRole] the goal can't be resumed in Auto: Senior or Junior is chosen first
 * @param {boolean} [input.running] the assistant's turn runs (a plan whose full test suite runs shows as running too)
 * @param {boolean} [input.observationLost] Vibe64 lost track of the turn's progress, and it ended
 * @param {number} [input.questions] the questions the chat offers answers for
 * @param {"" | "turn" | "message" | "voice"} [input.busy] what holds the chat
 * @param {string} [input.pendingAction] the action being submitted: implement, continue, fix, retry, goal, lost or check
 * @param {string} [input.mode] the chat's mode
 * @param {object | null} [input.selection] the chat's AI selection
 * @param {{ behind: boolean, changed: string } | null} [input.freshness] the plan's (workPlanFreshness)
 * @param {(at: string | number, options?: { date?: boolean }) => string} [input.clock] a time (ISO text or milliseconds)
 *   as the person reads it, with its day when `date`
 * @returns {{ state: string, icon: string, headline: string, supporting: string, next: string,
 *   primary: { kind: string, label: string, enabled: boolean, waits: string, progress: string } | null,
 *   secondary: { kind: "stop" | "view-plan" | "retry", label: string, enabled?: boolean, waits?: string, progress?: string } | null,
 *   label: string, details: string, report: boolean,
 *   stopped?: { part: string } } | null}
 */
function assistantNextStep({
  request = null, step = null, planContinues = false, goal = null, goalNeedsRole = false, running = false, observationLost = false,
  questions = 0, busy = "", pendingAction = "", mode = "", selection = null, freshness = null,
  clock = localClock
} = {}) {
  const options = { busy, pendingAction };
  const own = request ? requestState(request, { mode, selection, busy, pendingAction, step }) : null;
  // A headline leads with its status ("Paused: 2 of 6 built, 1 tested · …"), as the plan's status line does: the card is one row
  // whose headline a phone cuts with an ellipsis, so a long title is what is cut, never what waits or runs.
  const work = stepWork(step, request);
  // What waits on the person, as the plan's own line reads, naming each item blocked on them (workPlanWaitingWork).
  const waitsOn = request?.stage === "implementation" && workPlanWaitingWork(step) || "";
  const facts = (state, icon, headline, supporting, next = "") =>
    ({ state, icon, headline, supporting, next, primary: null, secondary: null, label: "", details: "", report: false });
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

  // A stopped plan's card is the chat's one card: where the AI asked something, it says to reply, then press Retry, and
  // the question stays in the message box (11 Dec 2026: the question's card said "your reply goes back to it" over a
  // plan only Retry carries on).
  const planNow = step ? workPlanState(step) : null;
  // A decision: the person's answer, or Implement plan.
  if (planNow?.state !== "stopped" &&
      (questions > 0 && step && step.step !== "completed" || request?.awaitingAnswer && !request.stopped && own?.action?.kind !== "implement")) {
    const asked = questions > 0 ? `It asked ${questions} ${questions === 1 ? "question" : "questions"}. Answer below` : "It asked you something. Reply below";
    // Nothing runs or waits but the person: their reply, or any message, goes on, so the card has no Stop.
    return facts("needs-you", "$info", request?.stage ? `Needs you: ${waitsOn || work}` : "The assistant needs you", `${asked}; your reply goes back to it.`);
  }
  if (own?.action?.kind === "implement") {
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
  // The plan stopped (shared/planState.js): one compact row, its headline and the person's actions: Fix it (Building,
  // the AI told what stopped it) where something failed, and Retry (the state it stopped in). Whatever stopped it, the
  // headline says it in short plain words; under it, the stop's message says why where no AI explains it (planStopWhy),
  // cut to a few lines so the message box stays in view (the owner, 8 Dec 2026: "I just want to be able to *talk* about
  // shit"). A final check's stop is explained in the AI's report turn's reply, never on the card (the owner, 9 Dec 2026):
  // its commands, check ids, file lists and error lines stay in the plan's record, for the AI. Nothing goes on by itself
  // (a failed check's one automatic fix starts before the card shows a stop); where Main chat can't go on with a plan (a
  // goal holds it, or a team member's chat) it only says so.
  if (planNow?.state === "stopped") {
    const { reason, part = "" } = planNow.stopped;
    // While an answer runs, Fix it and Retry join its turn where that turn can carry the plan on (planActionJoinsTurn),
    // and are held until it ends everywhere else.
    const joins = (kind) => busy === "turn" && planActionJoinsTurn(request, step, kind === "fix" ? "fix" : "continue");
    const planAction = (kind, label) => hold(kind, label, { ...options, holds: !joins(kind) });
    // A message paused it (the owner, 8 Dec 2026: one line and Resume, which goes on as Retry does). A held Resume has no
    // line saying so.
    if (reason === "message") {
      return {
        ...facts("stopped", "$pending", MESSAGE_PAUSE, ""),
        primary: planContinues ? { ...planAction("retry", "Resume"), waits: "" } : null,
        stopped: { part: "" }
      };
    }
    // The AI waits for something outside the chat: what, in its words, and no button (the owner, 14 Dec 2026: "It's
    // insane that it asks me to retry"): the next message the session receives carries the plan on.
    if (reason === "wait") {
      return { ...facts("stopped", "$pending", planStopLine(planNow.stopped), PLAN_WAIT_GOES_ON, behindLine(freshness)), stopped: { part } };
    }
    // Where something failed for the AI to fix (planStopFailed): Fix it first, with Retry beside it, and the stop circle;
    // for every other reason (the person's Stop, a turn that ended or was interrupted) Retry alone, and the clock: it
    // only waits for them.
    const fixable = planStopFailed(planNow.stopped);
    return {
      ...facts("stopped", fixable ? "$stopCircle" : "$pending", planStopLine(planNow.stopped), planStopWhy(planNow.stopped), behindLine(freshness)),
      primary: planContinues ? planAction(fixable ? "fix" : "retry", fixable ? "Fix it" : "Retry") : null,
      secondary: planContinues && fixable ? planAction("retry", "Retry") : null,
      stopped: { part }
    };
  }
  if (own?.shown) {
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
    const resumes = goal.status === "usageLimited" && !goal.outOfCredit && Number(goal.resumesAt) > 0 ? clock(goal.resumesAt * 1000) : "";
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
  // runner, and right after Retry), which Stop stops too.
  if (running || planNow?.state === "checking") {
    const line = workPlanStatusLine(step, { request, freshness, running: true });
    return line && planNow?.state !== "done" ? { ...facts("running", "$playCircle", line, ""), secondary: STOP } : null;
  }
  if (observationLost) {
    const lost = facts("lost", "$linkOff", "Vibe64 lost track of the assistant", "Continue sends “Continue.” as your message.");
    return { ...lost, primary: hold("lost", "Continue", options) };
  }
  const line = workPlanStatusLine(step, { request, freshness });
  if (!line) return null;
  // A plan not running with items built (an earlier editor's half-built plan, or one whose record a failed archive
  // cleared) goes on with Retry, as a stopped one does; one with nothing built waits for Implement plan.
  const resumable = planNow?.state === "ready" && (step.step === "review" || step.built > 0);
  if (resumable) return { ...facts("plan", "$checklist", line, ""), primary: planContinues ? hold("retry", "Retry", options) : null };
  if (planNow?.state !== "done") return facts("plan", "$checklist", line, "");
  return facts("finished", "$checkCircleFilled", "Plan done", "");
}

/**
 * The stopped or paused plan's action a message names, when the whole message is a button's words (Resume, Fix it or
 * Retry, any case, quoted or ending in a full stop or "!"): the person typed the button instead of pressing it (E68,
 * 8 Dec 2026: a typed "Fix it" went to the AI, which said typing doesn't press it, and once started building the wrong
 * thing). "" for any other message, or a button that can't be pressed now.
 * @param {string} message the whole message
 * @param {ReturnType<typeof assistantNextStep>} step the next step the chat shows
 * @returns {"" | "fix" | "retry"}
 */
function typedNextStepAction(message, step) {
  const words = String(message || "").trim().replace(/^["'“‘]+|["'”’.!]+$/gu, "").replace(/\s+/gu, " ").toLowerCase();
  if (!words || step?.state !== "stopped") return "";
  const button = [step.primary, step.secondary].find((action) => ["fix", "retry"].includes(action?.kind)
    && action.label.toLowerCase() === words);
  return button && button.enabled !== false ? button.kind : "";
}

export { assistantGoalWaits, assistantNextStep, typedNextStepAction };
