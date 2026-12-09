// A plan's state, kept simple (the owner's words, 7 Dec 2026: "We need to keep the state machine SIMPLE. Really, really
// SIMPLE. A failure in the tests should stop things, with the correct message, and then the retry is up to the
// user."). An approved plan is Building (its items, then its Review and Deslop), then Checking (the project's whole
// Verification, once), then Done (archived); or Stopped, with one reason, until the person's Fix it or Retry. One
// record beside the plan keeps it (the server's assistantWorkPlan.js, plans/state.json); no record is a plan not
// running: Plan ready, or Done once it is archived. Nothing moves a Stopped plan on by itself.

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

/** Where a host's check log is followed: the run's id, as its `vibe64-helper check` names it. */
const checkLog = (checkId) => checkId ? `vibe64-helper check follow ${checkId}` : "";

/**
 * A Stopped record: its reason, the words after "Plan stopped: " (a failed part's name, when known, or the reason's
 * own), the one message the person reads, the state Retry re-enters, and for a final check the part, its first error
 * lines and where its full log is.
 * @param {{ reason: string, message: string, stoppedIn?: "building" | "checking", summary?: string, part?: string,
 *   firstLines?: string[], checkId?: string }} stop
 */
function planStopRecord({ reason, message, stoppedIn = "building", summary = "", part = "", firstLines = [], checkId = "" }) {
  const lines = Array.isArray(firstLines) ? firstLines.filter((line) => typeof line === "string").slice(0, 20) : [];
  return {
    reason,
    summary: summary || (reason === "check-failed" && part ? `${part} failed` : PLAN_STOP_SUMMARIES[reason] || PLAN_STOP_SUMMARIES.ended),
    message: String(message || "").trim(),
    stoppedIn,
    ...(part ? { part } : {}),
    ...(lines.length ? { firstLines: lines } : {}),
    ...(checkId ? { checkId, log: checkLog(checkId) } : {})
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

// The stops whose message the person doesn't read under the plan's line: a failed check's is the AI's (its commands,
// check ids, file lists and error lines: the owner, 8 Dec 2026), as its line names the parts that failed and its
// report turn says why in words; a question's and a message's cards say what waits instead.
const STOPS_WITHOUT_WHY = Object.freeze(["check-failed", "question", "message"]);

/**
 * Why a plan stopped, as the person reads it under its line ("Plan stopped: <why>"): the stop's own message, which
 * says what stopped it and what Retry does; for a final check that couldn't run, which check and the reason its runner
 * gave (9 Dec 2026: a quick check a test machine refused read only "the final check couldn't run"). "" for a failed
 * check, a question or a message (STOPS_WITHOUT_WHY).
 * @param {{ reason?: string, message?: string } | null | undefined} stopped the plan's Stopped record
 */
function planStopWhy(stopped) {
  if (!stopped || STOPS_WITHOUT_WHY.includes(stopped.reason)) return "";
  return String(stopped.message || "").trim();
}

export { PLAN_STATES, PLAN_STOP_SUMMARIES, checkLog, planStopLine, planStopRecord, planStopWhy, workPlanState };
