import { assistantRoutingRequestCanBeReplaced, assistantRoutingStatusLabel } from "@local/vibe64-runtime/shared/assistantRouting";
import { WHOLE_CHECKS_QUESTION, assistantAsksWholeChecks, assistantRunsWholeChecks } from "@local/vibe64-runtime/shared/assistantWholeChecks";
import { workPlanCurrent, workPlanPausedAt, workPlanStatusLine, workPlanTitles, workPlanWork } from "./assistantWorkPlan.js";
import { TURN_INTERRUPTION_CAUSES, turnInterruptionNamesDay } from "./turnInterruptionText.js";
import { turnStopSentence } from "./turnStopText.js";

// When an action held by other work becomes available: during the assistant's turn, while the person's message is
// sent, or while their spoken message is taken.
const HELD_UNTIL = Object.freeze({
  turn: "available when this answer ends",
  message: "available once your message is sent",
  voice: "available once your spoken message is sent"
});
// What the pressed action's button shows while it is submitted; the whole-project checks' Yes is "run-checks".
const PROGRESS = Object.freeze({
  implement: "Starting…",
  continue: "Continuing…",
  plan: "Continuing…",
  goal: "Continuing…",
  lost: "Continuing…",
  check: "Checking…",
  "run-checks": "Starting…"
});
// The secondary action that stops what runs or waits: the composer's Stop while an answer runs, else the stop of the
// work that waits (the chat's pressNextStepSecondary); both are the server's one Stop (stopSessionWork).
const STOP = Object.freeze({ kind: "stop", label: "Stop" });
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
 * workPlanWork), the full test suite, or the person's own request in a plain chat.
 * @param {object | null} step the plan's step (workPlanStep)
 * @param {object | null} request the saved routing request
 */
function stepWork(step, request) {
  if (assistantRunsWholeChecks(request)) return "the full test suite";
  if (request?.stage === "planning") return workPlanWork(step, request);
  if (!step || step.step === "completed" || !request?.stage) return request?.stage === "review" ? "Senior review" : "your request";
  return workPlanWork(step, request);
}

/**
 * Whether the saved request is a turn its AI account stopped, waiting for an account its person can use
 * (assistantRoutingInterruptions.js): its latest interruption is marked with the resume it prepared, or its automatic
 * step was refused by the account (`followup.awaitsAccount`, assistantRoutingOwedSteps.js), still unsent, and the
 * person has not stopped or cancelled it. Setting an account continues it, once; a Continue, a new message or a Stop
 * leaves nothing marked. The server's waitsForAccount, and what the next step says while it waits.
 * @param {object | null} request the saved routing request
 */
const assistantAwaitsAccount = (request) => Boolean(request?.followup) && (Boolean(request.followup.messageId) &&
  Array.isArray(request.interruptions) && request.interruptions.at(-1)?.awaitsAccount === request.followup.messageId ||
  request.followup.awaitsAccount === true) && request.status === "waiting" && request.delivery === "pending" &&
  !request.attemptedMessageId && !request.stopped && !request.cancelled && !request.followup.owed;

/**
 * The saved request's own state: whether it shows, the action it takes (Implement plan, Continue, or Check delivery,
 * with whether it can be pressed now), and the delivery it was left in.
 */
function requestState(request, { mode, selection, busy, pendingAction, step }) {
  const previousAttempt = Boolean(request.stopped && request.delivery === "uncertain" &&
    assistantRoutingRequestCanBeReplaced(request, selection));
  const label = previousAttempt ? "Previous assistant delivery unconfirmed" : assistantRoutingStatusLabel(request);
  const canImplement = mode === "auto" && request.stage === "planning" && request.status === "waiting" &&
    ["pending", "accepted"].includes(request.delivery) && !request.helper && request.workPlan?.status === "active" &&
    Boolean(request.workPlan.revision);
  // A plan the person hasn't approved (workPlanAwaitsApproval), once what answered since has ended or they stopped it:
  // Implement plan is its next step, never a Continue that would implement it.
  const approves = mode === "auto" && Boolean(request.planAwaitsApproval) && !request.helper && (request.status === "complete" || request.stopped) &&
    ["pending", "accepted"].includes(request.delivery) && Boolean(step) && step.step !== "completed";
  // While Auto waits for the person's answer only their reply (or Implement plan) moves on.
  const resumable = request.followup || request.delivery === "accepted" && (request.workflow || request.stage === "planning");
  const needsAction = approves || (request.awaitingAnswer ? canImplement : Boolean(request.status === "waiting" && resumable ||
    request.delivery === "uncertain" && (request.followup || previousAttempt)));
  // The original unsent message's delivery controls stay on its bubble.
  const hidden = request.stopped && !request.followup && !request.attemptedMessageId && !request.helper && !needsAction ||
    !request.followup && !request.helper && !previousAttempt && ["failed", "uncertain"].includes(request.delivery);
  const shown = !hidden && Boolean(label && (request.error || needsAction));
  let action = null;
  if (shown && needsAction) {
    let kind = "continue";
    if (canImplement || approves) kind = "implement";
    else if (request.delivery === "uncertain") kind = "check";
    // Checking delivery only reads the saved attempt, so it works during a turn; the others wait for it.
    const held = kind === "check" ? "" : HELD_UNTIL[busy] || "";
    action = {
      kind,
      label: { implement: "Implement plan", check: "Check delivery" }[kind] || "Continue",
      enabled: !pendingAction && !held,
      waits: pendingAction ? "" : held,
      progress: pendingAction ? PROGRESS[kind] : ""
    };
  }
  return { shown, label, previousAttempt, action, stop: shown && needsAction && request.delivery === "pending" && !request.stopped };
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
 * Continue for one waiting thing. Precedence, top wins: a decision (questions, Implement plan, the full test suite's
 * Yes or No); a step a planned restart owes; a delivery left unconfirmed; a request waiting for an AI account; a request
 * waiting to go on (stopped by the person, interrupted, or held); a goal waiting for Continue; a plan the person
 * stopped that a message since replaced, which only the plan's Continue starts again; what runs; the progress Vibe64
 * lost track of; a built plan's Review and Deslop ready; the plan's step. Continue always carries on the work that
 * waits: a waiting request (`continue`, the request's own Continue), a goal (`goal`), the plan's Review and Deslop
 * when nothing waits (`plan`), or a turn whose progress was lost (`lost`, which sends "Continue."). The secondary
 * action stops the waiting work starting by itself: Stop, or Don't start it for a step a planned restart owes, as the
 * composer's Stop stops the answer itself. Whatever runs, and work waiting for the person's reply, has Stop too, which
 * ends it instead of answering it.
 * @param {object} input
 * @param {object | null} [input.request] the saved routing request
 * @param {object | null} [input.step] the open plan's step (workPlanStep)
 * @param {boolean} [input.planContinues] Main chat may continue a plan now; at a built plan its Continue starts its Review and Deslop
 * @param {{ status: string, objective?: string, resumesAt?: number, outOfCredit?: boolean } | null} [input.goal] the
 *   chat's goal, when Continue can resume it
 * @param {boolean} [input.goalNeedsRole] the goal can't be resumed in Auto: Senior or Junior is chosen first
 * @param {boolean} [input.running] the assistant's turn runs
 * @param {boolean} [input.observationLost] Vibe64 lost track of the turn's progress, and it ended
 * @param {number} [input.questions] the questions the chat offers answers for
 * @param {"" | "turn" | "message" | "voice"} [input.busy] what holds the chat
 * @param {string} [input.pendingAction] the action being submitted: implement, continue, plan, goal, lost, check,
 *   run-checks or skip-checks
 * @param {string} [input.mode] the chat's mode
 * @param {object | null} [input.selection] the chat's AI selection
 * @param {boolean} [input.accountUsable] whether the chat's AI account can be used now
 * @param {{ behind: boolean, changed: string } | null} [input.freshness] the plan's (workPlanFreshness)
 * @param {(at: string | number, options?: { date?: boolean }) => string} [input.clock] a time (ISO text or milliseconds)
 *   as the person reads it, with its day when `date`
 * @returns {{ state: string, icon: string, headline: string, supporting: string, next: string,
 *   primary: { kind: string, label: string, enabled: boolean, waits: string, progress: string } | null,
 *   secondary: { kind: "stop" | "skip" | "no" | "view-plan", label: string } | null,
 *   label: string, details: string, report: boolean } | null}
 */
function assistantNextStep({
  request = null, step = null, planContinues = false, goal = null, goalNeedsRole = false, running = false, observationLost = false,
  questions = 0, busy = "", pendingAction = "", mode = "", selection = null, accountUsable = true, freshness = null,
  clock = localClock
} = {}) {
  const options = { busy, pendingAction };
  const own = request ? requestState(request, { mode, selection, busy, pendingAction, step }) : null;
  // A headline leads with its status ("Paused: 2 of 6 built, 1 tested · …"), as the plan's status line does: the card is one row
  // whose headline a phone cuts with an ellipsis, so a long title is what is cut, never what waits or runs.
  const work = stepWork(step, request);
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

  // A decision: the person's answer, Implement plan, or the full test suite's Yes and No.
  if (questions > 0 && step && step.step !== "completed" || request?.status === "waiting" && request.awaitingAnswer && own?.action?.kind !== "implement") {
    const asked = questions > 0 ? `It asked ${questions} ${questions === 1 ? "question" : "questions"}. Answer below` : "It asked you something. Reply below";
    // Work that waits for the reply, or to go on, has Stop, which ends it instead of answering it.
    const waits = request?.status === "waiting" && request.awaitingAnswer && !request.stopped || own?.stop;
    const needsYou = facts("needs-you", "$info", request?.stage ? `Needs you: ${work}` : "The assistant needs you", `${asked}; your reply goes back to it.`);
    return { ...needsYou, secondary: waits ? STOP : null };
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
  if (assistantAsksWholeChecks(request)) {
    const yes = { ...hold("checks", "Yes", options), progress: PROGRESS[pendingAction] || "" };
    const asked = card("checks", "$checklist", WHOLE_CHECKS_QUESTION, "The plan is finished. Yes runs the whole suite once.", yes, { kind: "no", label: "No" });
    return { ...asked, next: "", details: "", report: false };
  }
  // A step a planned restart paused: it starts by itself once the restart window ends.
  if (request?.status === "waiting" && request.followup?.owed && !request.stopped) {
    return card("owed", "$skipNext", `After the restart: ${work}`, "It starts by itself.", null, { kind: "skip", label: "Don't start it" });
  }
  if (own?.shown) {
    if (own.action?.kind === "check") {
      const supporting = own.previousAttempt
        ? "Send a new message to continue with your selected assistant. Check delivery only checks the previous attempt."
        : "Vibe64 couldn't confirm the AI got it. Check delivery asks again without sending it twice.";
      return card("unconfirmed", "$warning", own.previousAttempt ? own.label : `Did the AI get ${work}?`, supporting, own.action);
    }
    const stop = own.stop ? STOP : null;
    const interruption = Array.isArray(request.interruptions) ? request.interruptions.at(-1) : null;
    const at = interruption?.at && !interruption.resumedAt ? clock(interruption.at) : "";
    if (own.action && assistantAwaitsAccount(request)) {
      // Go to AI Accounts is the chat's own, beside the message box while the account can't be used.
      if (!accountUsable) {
        const continues = "It continues by itself once an AI account you can use is set in AI Accounts.";
        return card("account", "$switchAccount", `Waits for an AI account: ${work}`, continues, null, stop);
      }
      const stopped = at ? `Stopped at ${at}: ${work}` : `Stopped: ${work}`;
      return card("account-usable", "$personCheck", stopped, "The AI account can be used again.", own.action, stop);
    }
    if (own.action) {
      const resumeAt = Date.parse(request.resumeAt || "");
      if (request.stopped) {
        // Who or what stopped it, and when on the viewer's clock, for everyone who reads the chat: never "you".
        const who = turnStopSentence(request.stoppedBy, clock) || "It was stopped.";
        const paused = `${who} Continue carries it on, or send a message to do something else.`;
        return card("paused", "$pending", `Paused: ${work}`, paused, own.action);
      }
      if (Number.isFinite(resumeAt) && interruption?.cause === TURN_INTERRUPTION_CAUSES.USAGE_LIMIT) {
        // At its AI account's usage limit: it continues once the limit resets, days later for a weekly limit.
        const when = clock(request.resumeAt, { date: Boolean(interruption.at) && turnInterruptionNamesDay(interruption.at, resumeAt) });
        const waits = `Waits for the usage limit: ${work}`;
        return card("resuming", "$update", waits, `Vibe64 continues it at ${when}, once the limit resets.`, own.action, stop);
      }
      if (Number.isFinite(resumeAt)) {
        return card("resuming", "$update", `Stopped: ${work}`, `Vibe64 continues it at ${clock(request.resumeAt)}.`, own.action, stop);
      }
      const waits = at ? `Stopped at ${at}: ${work}` : `Waits for you: ${work}`;
      return card("waiting", "$replay", waits, "Continue carries it on.", own.action, stop, { reason: true });
    }
    // Shown for its error alone (a routing helper's cleanup, say): no action, its Details say what went wrong.
    return card("notice", "$errorFilled", own.label, "", null, null, { reason: true });
  }
  // A plan the person stopped at its Review and Deslop or at an item, that a message since replaced: it stays paused,
  // while that message's answer runs too, until the plan's Continue (workPlanPausedStep). Stop stops the answer.
  if (!assistantGoalWaits(goal) && request?.planPaused && workPlanPausedAt(step, request.planPaused)) {
    const who = turnStopSentence(request.planPaused.stoppedBy, clock) || "It was stopped.";
    const paused = facts("paused", "$pending", `Paused: ${workPlanWork(step)}`, `${who} Continue carries it on.`);
    return { ...paused, primary: hold("plan", "Continue", options), secondary: running ? STOP : null };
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
  if (running) {
    const line = workPlanStatusLine(step, { request, freshness });
    return line && step.step !== "completed" ? { ...facts("running", "$playCircle", line, ""), secondary: STOP } : null;
  }
  if (observationLost) {
    const lost = facts("lost", "$linkOff", "Vibe64 lost track of the assistant", "Continue sends “Continue.” as your message.");
    return { ...lost, primary: hold("lost", "Continue", options) };
  }
  // The plan is built and no request runs or waits (the one that built it ended without reporting it finished, or a
  // new message replaced it): the plan's Continue starts its Review and Deslop.
  if (planContinues && step?.step === "review" && !["working", "waiting"].includes(request?.status)) {
    const ready = facts("review", "$checklist", `Plan built: ready for ${workPlanWork(step)}`, "Continue starts it.", behindLine(freshness));
    return { ...ready, primary: hold("plan", "Continue", options) };
  }
  const line = workPlanStatusLine(step, { request, freshness });
  if (!line) return null;
  if (step.step !== "completed") return facts("plan", "$checklist", line, "");
  return facts("finished", "$checkCircleFilled", "Plan finished", "");
}

export { assistantAwaitsAccount, assistantGoalWaits, assistantNextStep };
