// A plan's record, kept simple (the owner, 7 Dec 2026: "We need to keep the state machine SIMPLE. Really, really
// SIMPLE."), and since 15 Dec 2026 on until the person pauses it. The record beside the plan (the server's
// assistantWorkPlan.js, plans/state.json, schemaVersion 2) holds one on/off flag that only the person sets (Implement
// plan and Resume turn it on, Pause turns it off), the plan's phase (Building: its items, then its Review and Deslop;
// Checking: the project's whole Verification, once), and, only when the plan can't go on by itself, why it waits for
// the person (`waiting`: a question, a turn that ended or was interrupted, a final check that failed again after its one
// automatic fix, the AI's wait for something outside the chat). The person's next message carries a waiting plan on.
// There is no Stopped state: the view reads Working, Checking, Waiting for you, Paused or Done (workPlanState). No
// record is a plan not running: Plan ready, or Done once it is archived.

/** The phases a plan's record holds. */
const PLAN_STATES = Object.freeze(["building", "checking"]);

/** Why a plan waits, in the words after "Waiting for you: ", by its kind (`outside` names its own: the AI's waitsFor). */
const PLAN_WAITING_WHY = Object.freeze({
  question: "the AI asked you something",
  ended: "the AI ended its turn without finishing",
  stalled: "2 turns without progress",
  interrupted: "the AI's turn was interrupted",
  "check-failed": "the final check failed",
  "check-not-run": "the final check couldn't run",
  "check-stopped": "the final check was stopped",
  "check-stale": "the code changed while the final check ran"
});

/** The words after "Waiting for you: " when the final check failed again after its one automatic fix. */
const CHECK_FAILED_AFTER_FIX = "the final check still fails after one fix";

/** Where a host's check log is followed: the run's id, as its `vibe64-helper check` names it. */
const checkLog = (checkId) => checkId ? `vibe64-helper check follow ${checkId}` : "";

/**
 * A plan's `waiting`: its kind, the words after "Waiting for you: " (the wait's own short plain words, or its kind's:
 * never a part's internal label, which the AI names in its reply, the owner, 9 Dec 2026), the one message the AI reads,
 * and for a final check the part, its first error lines, where its full log is and what it still owes the person
 * (`owed`: its automatic fix or report turn, once their own turn ends).
 * @param {{ kind: string, why?: string, message?: string, part?: string, firstLines?: string[], checkId?: string,
 *   owed?: string }} wait
 */
function planWaiting({ kind, why = "", message = "", part = "", firstLines = [], checkId = "", owed = "" }) {
  const lines = Array.isArray(firstLines) ? firstLines.filter((line) => typeof line === "string").slice(0, 20) : [];
  return {
    kind,
    why: String(why || "").trim() || PLAN_WAITING_WHY[kind] || PLAN_WAITING_WHY.ended,
    message: String(message || "").trim(),
    ...(part ? { part } : {}),
    ...(lines.length ? { firstLines: lines } : {}),
    ...(checkId ? { checkId, log: checkLog(checkId) } : {}),
    // A final check's wait that a turn of the person's ran beside: the automatic fix or report turn its end starts.
    ...(["fix", "report"].includes(owed) ? { owed } : {})
  };
}

/**
 * A waiting plan's one line: "Waiting for: <what>" for the AI's wait for something outside the chat, in its words,
 * else "Waiting for you: <why>".
 * @param {{ kind?: string, why?: string } | null | undefined} waiting the plan's `waiting`
 */
const planWaitingLine = (waiting) => waiting?.kind === "outside" ? `Waiting for: ${waiting.why}`
  : `Waiting for you: ${waiting?.why || PLAN_WAITING_WHY.ended}`;

/**
 * Where a plan's record leaves it: "paused" (off), "waiting" (on, waiting for the person), "checking" (its final check)
 * or "working"; null without a record. Server code that has the record but no plan step reads it here.
 * @param {{ on?: boolean, phase?: string, waiting?: object } | null | undefined} record the plan's record
 * @returns {"working" | "checking" | "waiting" | "paused" | null}
 */
function planRunState(record) {
  if (!record) return null;
  if (record.on === false) return "paused";
  if (record.waiting) return "waiting";
  return record.phase === "checking" ? "checking" : "working";
}

/**
 * The plan's view: "done" once completed with no record, else its record's run state (planRunState: "paused" hides why
 * it waits, which shows again on Resume; "checking" carries its part, "waiting" its `waiting`), else "ready", a plan not
 * running. Null without a plan step.
 * @param {{ step: string, planState?: object | null } | null} step the plan's step (workPlanStep), with its record
 * @returns {{ state: "ready" | "working" | "checking" | "waiting" | "paused" | "done", part?: object,
 *   waiting?: object } | null}
 */
function workPlanState(step) {
  if (!step) return null;
  const record = step.planState && PLAN_STATES.includes(step.planState.phase) ? step.planState : null;
  if (!record) return { state: step.step === "completed" ? "done" : "ready" };
  const state = planRunState(record);
  if (state === "waiting") return { state, waiting: record.waiting };
  if (state === "checking") return { state, ...(record.part ? { part: record.part } : {}) };
  return { state };
}

export {
  CHECK_FAILED_AFTER_FIX, PLAN_STATES, PLAN_WAITING_WHY, checkLog, planRunState, planWaiting,
  planWaitingLine, workPlanState
};
