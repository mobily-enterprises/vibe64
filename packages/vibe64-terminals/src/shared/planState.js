// A plan's state, kept simple (the owner's words, 7 Dec 2026: "We need to keep the state machine SIMPLE. Really, really
// SIMPLE. A failure in the tests should stop things, with the correct message, and then the retry is up to the
// user."). An approved plan is Building (its items, then its Review and Deslop), then Checking (the project's whole
// Verification, once), then Done (archived); or Stopped, with one reason, until the person's Fix it or Retry, or, for
// the AI's wait for something outside the chat, the next message the session receives (planWaitStop). One
// record beside the plan keeps it (the server's assistantWorkPlan.js, plans/state.json); no record is a plan not
// running: Plan ready, or Done once it is archived. Nothing moves a Stopped plan on by itself but one thing: a failed
// final check gets one automatic Fix it, sent as the person's own (the owner, 9 Dec 2026: "AI fixes it, re-checks once,
// AND if it STILL fails, Stop"; the server's assistantRoutingPlanChecks.js).

/** The states a plan's record holds. */
const PLAN_STATES = Object.freeze(["building", "checking", "stopped"]);

/** Why a plan stopped, in the words after "Plan stopped: ". */
const PLAN_STOP_SUMMARIES = Object.freeze({
  "check-failed": "the final check failed",
  "check-not-run": "the final check couldn't run",
  "check-stopped": "the final check was stopped",
  message: "you sent a message",
  stop: "you pressed Stop",
  question: "the AI needs your answer: reply, then press Retry",
  ended: "the AI ended its turn without finishing",
  stalled: "2 turns without progress",
  interrupted: "the AI's turn was interrupted"
});

/**
 * The stop an AI's wait report makes: the plan waits for something outside the chat (another session's commit, a
 * deploy, a test machine, a release, a person outside the chat), which the report names in the AI's own words
 * (`waitsFor`), its line "Waiting for: <waitsFor>", never a question (14 Dec 2026: a plan waiting on another session's
 * commit said "the AI needs your answer", and nothing was asked). Its explanation is the message the AI reads. The next
 * message the session receives, the person's, Colleague's or another session's, carries it on as Retry would, with that
 * message's words (the owner: "It's insane that it asks me to retry"; the server's assistantRoutingAdmission.js). Every
 * other stop goes on only by the person's Retry or Fix it.
 * @param {{ waitsFor: string, explanation: string }} outcome the turn's wait report
 */
const planWaitStop = ({ waitsFor, explanation }) => ({ reason: "wait", summary: waitsFor, message: explanation });

/**
 * Whether a stopped plan waits for the person: every stop does, its Retry or Fix it being theirs, but a wait for
 * something outside the chat (planWaitStop), which a message carries on.
 * @param {{ reason?: string } | null | undefined} stopped the plan's Stopped record
 */
const planStopNeedsPerson = (stopped) => Boolean(stopped) && stopped.reason !== "wait";

// The stops where something failed for the AI to fix: Fix it is offered first, and the card and the plan view show an
// error (Material 3 review, 9 Dec 2026). Every other stop only waits for the person (their Stop, a message, a question,
// a turn that ended or was interrupted): it keeps the calm look, with the clock.
const PLAN_STOPS_FAILED = Object.freeze(["check-failed", "check-not-run", "stalled"]);

/**
 * Whether a stop is a real failure (PLAN_STOPS_FAILED), not one that only waits for the person.
 * @param {{ reason?: string } | null | undefined} stopped the plan's Stopped record
 */
const planStopFailed = (stopped) => PLAN_STOPS_FAILED.includes(stopped?.reason);

/** The words after "Plan stopped: " when the final check failed again after its one automatic fix. */
const PLAN_STOP_AFTER_FIX = "tests still failing after one fix";

/** Where a host's check log is followed: the run's id, as its `vibe64-helper check` names it. */
const checkLog = (checkId) => checkId ? `vibe64-helper check follow ${checkId}` : "";

/**
 * A Stopped record: its reason, the words after "Plan stopped: " (the stop's own short plain words, or the reason's:
 * never a part's internal label, which the AI names in its reply, the owner, 9 Dec 2026), the one message the AI reads,
 * the state Retry re-enters, and for a final check the part, its first error lines, where its full log is and what it
 * still owes the person (`owed`: its automatic fix or report turn, once their own turn ends).
 * @param {{ reason: string, message: string, stoppedIn?: "building" | "checking", summary?: string, part?: string,
 *   firstLines?: string[], checkId?: string }} stop
 */
function planStopRecord({ reason, message, stoppedIn = "building", summary = "", part = "", firstLines = [], checkId = "", owed = "" }) {
  const lines = Array.isArray(firstLines) ? firstLines.filter((line) => typeof line === "string").slice(0, 20) : [];
  return {
    reason,
    summary: summary || PLAN_STOP_SUMMARIES[reason] || PLAN_STOP_SUMMARIES.ended,
    message: String(message || "").trim(),
    stoppedIn,
    ...(part ? { part } : {}),
    ...(lines.length ? { firstLines: lines } : {}),
    ...(checkId ? { checkId, log: checkLog(checkId) } : {}),
    // A final check's stop that a turn of the person's ran beside: the automatic fix or report turn its end starts.
    ...(["fix", "report"].includes(owed) ? { owed } : {})
  };
}

/**
 * The plan's state: "done" once completed with nothing left to check, its record's state ("building", "checking" or
 * "stopped", with its part or why it stopped), else "ready", a plan not running. Null without a plan step.
 * @param {{ step: string, planState?: object | null } | null} step the plan's step (workPlanStep), with its record
 * @returns {{ state: "ready" | "building" | "checking" | "stopped" | "done", part?: object, stopped?: object } | null}
 */
function workPlanState(step) {
  if (!step) return null;
  if (step.planState && PLAN_STATES.includes(step.planState.state)) return step.planState;
  if (step.step === "completed") return { state: "done" };
  return { state: "ready" };
}

/**
 * A stopped plan's one line: "Plan stopped: <why>". Every stop goes on the same way, by the person's Retry (or Fix it):
 * where the AI needs their answer, they reply, then press Retry (the owner, 11 Dec 2026: "if keeping the structure simple
 * means answering and then clicking a button, be it. But it should say 'retry'"). A wait (planWaitStop) is "Waiting for:
 * <what>", in the AI's words, and the next message carries it on.
 * @param {{ reason?: string, summary?: string } | null | undefined} stopped the plan's Stopped record
 */
const planStopLine = (stopped) => stopped?.reason === "wait" ? `Waiting for: ${stopped.summary}`
  : `Plan stopped: ${stopped?.summary || PLAN_STOP_SUMMARIES.ended}`;

// The stops whose message the person doesn't read under the plan's line: a final check's, failed or not run, is the
// AI's to explain in its report turn's reply (the owner, 8 and 9 Dec 2026: "written in the ai message, not in a ...
// banner"), its message being the AI's facts (commands, check ids, file lists, error lines); where the AI needs the
// person, its reply in chat says what, a wait's line says what it waits for, and a message's card says what waits instead.
const STOPS_WITHOUT_WHY = Object.freeze(["check-failed", "check-not-run", "question", "wait", "message"]);

/**
 * Why a plan stopped, as the person reads it under its line ("Plan stopped: <why>"): the stop's own message, which
 * says what stopped it and what Retry does, where no AI explains it. "" for a final check's stop, a question, a wait or
 * a message (STOPS_WITHOUT_WHY).
 * @param {{ reason?: string, message?: string } | null | undefined} stopped the plan's Stopped record
 */
function planStopWhy(stopped) {
  if (!stopped || STOPS_WITHOUT_WHY.includes(stopped.reason)) return "";
  return String(stopped.message || "").trim();
}

/**
 * Whether the person's Retry or Fix it at a stopped plan joins the chat's running turn instead of waiting for it to end
 * (12 Dec 2026: the AI engine stopped a plan to change the signed-in account; the person's "Continue!" started a turn
 * that went on with the plan's work for hours, while Retry waited for it and the bar said the plan was stopped). It joins
 * as their message does (item 31): the plan is Building again with that turn's request, whose next report moves it on,
 * so nothing second starts. Only a turn that builds a plan's items can carry it: Main chat's implementation request that
 * may report its plan finished (Auto's, or one that reviews its plan), never a pass, the final check's report, another
 * session's message or a reply that may only answer. Retry at a plan whose next step is its final check waits for the
 * turn to end: the check never runs beside one.
 * @param {object | null} request the saved routing request, whose turn runs
 * @param {{ step: string } | null} step the plan's step (workPlanStep)
 * @param {"continue" | "fix"} action Retry (`continue`) or Fix it (`fix`)
 */
function planActionJoinsTurn(request, step, action) {
  if (!request || !step || action === "continue" && step.step === "completed") return false;
  return !request.stopped && request.status === "working" && request.delivery === "accepted" && request.workflow === true &&
    request.stage === "implementation" && (request.mode === "auto" || request.reviewsPlan === true);
}

export {
  PLAN_STATES, PLAN_STOP_AFTER_FIX, PLAN_STOP_SUMMARIES, checkLog, planActionJoinsTurn, planStopFailed, planStopLine, planStopNeedsPerson,
  planStopRecord, planStopWhy, planWaitStop, workPlanState
};
