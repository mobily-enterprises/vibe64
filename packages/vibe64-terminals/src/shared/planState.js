// A plan's state, kept simple (the owner's words, 7 Dec 2026: "We need to keep the state machine SIMPLE. Really, really
// SIMPLE. A failure in the tests should stop things, with the correct message, and then the retry is up to the
// user."). An approved plan is Building (its items, then its Review and Deslop), then Checking (the project's whole
// Verification, once), then Done (archived); or Stopped, with one reason, until the person's Fix it or Retry. One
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
  message: "you sent a message",
  stop: "you pressed Stop",
  question: "the AI asked you something",
  ended: "the AI ended its turn without finishing",
  stalled: "2 turns without progress",
  interrupted: "the AI's turn was interrupted"
});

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
 * What an earlier editor's request says of its plan, which kept no plan state, read once as the states now: a request
 * working on the plan builds it (checks it while its Verification ran); one waiting at a step of it (the person's
 * Stop, a question, a turn that ended or waited) stopped it. Null when the request says nothing of a plan.
 * @param {object | null | undefined} request the saved routing request
 */
function earlierPlanState(request) {
  if (!request) return null;
  const stopped = (reason, stoppedIn = "building") =>
    ({ state: "stopped", stopped: planStopRecord({ reason, stoppedIn, message: request.error || "" }) });
  if (request.planPaused) return stopped("stop");
  if (request.planInvolved !== true || !["implementation", "review"].includes(request.stage)) return null;
  const checking = ["running", "pending", "ai"].includes(request.planVerification?.status) || request.wholeChecks?.status === "run";
  if (request.status === "working") return { state: checking ? "checking" : "building" };
  if (request.status !== "waiting") return null;
  if (request.stopped) return stopped("stop", checking ? "checking" : "building");
  return stopped(request.awaitingAnswer ? "question" : "ended", checking ? "checking" : "building");
}

/**
 * The plan's state: "done" once completed with nothing left to check, its record's state ("building", "checking" or
 * "stopped", with its part or why it stopped), or, without one, what an earlier editor's request says
 * (earlierPlanState); else "ready", a plan not running. Null without a plan step.
 * @param {{ step: string, planState?: object | null } | null} step the plan's step (workPlanStep), with its record
 * @param {object | null} [request] the saved routing request
 * @returns {{ state: "ready" | "building" | "checking" | "stopped" | "done", part?: object, stopped?: object } | null}
 */
function workPlanState(step, request = null) {
  if (!step) return null;
  if (step.planState && PLAN_STATES.includes(step.planState.state)) return step.planState;
  if (step.step === "completed") return { state: "done" };
  return earlierPlanState(request) || { state: "ready" };
}

/**
 * A stopped plan's one line: "Plan stopped: <why>", or "Plan waiting: the AI asked you something" where the AI's question
 * stopped it, since the person's answer carries it on (item 33, 8 Dec 2026).
 * @param {{ reason?: string, summary?: string } | null | undefined} stopped the plan's Stopped record
 */
const planStopLine = (stopped) =>
  `${stopped?.reason === "question" ? "Plan waiting" : "Plan stopped"}: ${stopped?.summary || PLAN_STOP_SUMMARIES.ended}`;

// The stops whose message the person doesn't read under the plan's line: a final check's, failed or not run, is the
// AI's to explain in its report turn's reply (the owner, 8 and 9 Dec 2026: "written in the ai message, not in a ...
// banner"), its message being the AI's facts (commands, check ids, file lists, error lines); a question's and a
// message's cards say what waits instead.
const STOPS_WITHOUT_WHY = Object.freeze(["check-failed", "check-not-run", "question", "message"]);

/**
 * Why a plan stopped, as the person reads it under its line ("Plan stopped: <why>"): the stop's own message, which
 * says what stopped it and what Retry does, where no AI explains it. "" for a final check's stop, a question or a
 * message (STOPS_WITHOUT_WHY).
 * @param {{ reason?: string, message?: string } | null | undefined} stopped the plan's Stopped record
 */
function planStopWhy(stopped) {
  if (!stopped || STOPS_WITHOUT_WHY.includes(stopped.reason)) return "";
  return String(stopped.message || "").trim();
}

export {
  PLAN_STATES, PLAN_STOP_AFTER_FIX, PLAN_STOP_SUMMARIES, checkLog, planStopFailed, planStopLine, planStopRecord, planStopWhy, workPlanState
};
