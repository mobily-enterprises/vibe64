// A plan's Checking (shared/planState.js), its one final check: once its Review and Deslop has completed the plan,
// the project's whole Verification runs once, part by part, and stops at its first failing part. The host's check
// runner runs it after the turn's lock (runWhole); a host without one gives it to one AI turn, which runs it and
// reports pass or fail: the same state. A pass is Done (the plan is archived and the work saved, as
// assistantRoutingPlanFinish.js does); a failure, or a check that couldn't run, stops the plan with one message: the
// failing part, its first error lines and where its full log is. Nothing reruns a part or hands the failure to the AI
// by itself: the person's Fix it or Retry does (assistantRoutingAdmission.js). Replaced 7 Dec 2026: per-item reruns
// and attribution after a failed run, and the automatic hand-back, which the owner found too complicated.
import { assistantRoutingOutcomeNotice } from "@local/vibe64-runtime/shared/assistantRouting";
import { ASSISTANT_PLAN_CHECK_MESSAGE } from "@local/vibe64-runtime/shared/assistantWholeChecks";
import { readPlanState, readWorkPlan } from "./assistantWorkPlan.js";
import { endWithPlan, noticeKey, read } from "./assistantRoutingRequests.js";

/** A part of a run, as the plan keeps it. */
const partFacts = ({ label, command, exit, runId }) => ({ label: label || "", command: command || "", exit: exit ?? null, runId: runId || "" });

/** What a run says of itself, as the request keeps it once it passed. @param {object} run the runner's answer */
const runFacts = (run) => ({
  command: run.command || "",
  counts: run.counts ?? null,
  exit: run.exit ?? null,
  runId: run.runId || "",
  ...(Array.isArray(run.parts) ? { parts: run.parts.map(partFacts) } : {})
});

/**
 * Why a final check stopped the plan, from the runner's answer: its first failing part (or the run, from a host that
 * names no parts), the files its output named, its first error lines, the parts it never ran and the run to follow
 * for the full log; or, for a refusal, why it couldn't run. Null when it passed.
 * @param {{ refusal?: { reason: string, part?: string, runId?: string }, command?: string, exit?: number, runId?: string,
 *   parts?: object[], notRun?: string[] }} answer
 * @returns {{ reason: string, message: string, part?: string, firstLines?: string[], checkId?: string } | null}
 */
function checkStop(answer) {
  if (answer?.refusal) {
    const { reason, part = "", runId = "" } = answer.refusal;
    return { reason: "check-not-run", part, checkId: runId, message: `The plan's final check couldn't run${part ? ` (${part})` : ""}: ${reason}.` };
  }
  if (answer?.exit === 0) return null;
  const part = (Array.isArray(answer?.parts) ? answer.parts : []).find((entry) => entry.exit !== 0) || null;
  const failed = part?.failedFiles?.length ? ` Its output names ${part.failedFiles.join(", ")}.` : "";
  const notRun = Array.isArray(answer?.notRun) && answer.notRun.length ? ` Not run: ${answer.notRun.join(", ")}.` : "";
  const ran = part ? `stopped at its first failing part: ${part.label} (${part.command}) exited ${part.exit}`
    : `failed: ${answer?.command || "its Verification"} exited ${answer?.exit ?? "without an exit status"}`;
  return {
    reason: "check-failed",
    message: `The plan's final check ${ran}.${failed}${notRun}`,
    ...(part?.label ? { part: part.label } : {}),
    firstLines: Array.isArray(part?.firstLines) ? part.firstLines : [],
    checkId: part?.runId || String(answer?.runId || "").split(" ").at(-1) || ""
  };
}

/**
 * @param {object} dependencies
 * @param {import("./types.js").AssistantRoutingRecords} dependencies.records
 * @param {import("./types.js").AssistantRoutingDelivery} dependencies.delivery
 * @param {import("./types.js").AssistantRoutingPlanFinish} dependencies.planFinish
 * @param {(sessionId: string, options: object, operation: (context: object) => Promise<unknown>) => Promise<unknown>}
 *   dependencies.exclusiveAtTurnEnd the lock for what follows a turn
 * @param {import("./types.js").CheckRunner | null} dependencies.checkRunner the host's, or null: an AI turn runs it
 * @param {(context: object, state: object, error: Error) => Promise<void>} dependencies.settleRefusedStep a refused
 *   step whose message may have left: it waits for Check delivery
 * @param {import("./types.js").ServerRun} dependencies.serverRun this editor process's run, which a final check on the
 *   host's runner names, so the next run tells an orderly restart from a crash (outcomes' reconcile)
 * @param {(context: object, state: object, plan: object) => Promise<void>} dependencies.reviewFirst the plan's Review
 *   and Deslop, for a plan an earlier editor sent to its check before that review completed it
 */
function createAssistantRoutingPlanChecks({
  records, delivery, planFinish, exclusiveAtTurnEnd, checkRunner, settleRefusedStep, serverRun, reviewFirst
}) {
  /**
   * Stops the plan (records.stopPlan) and ends the request that worked it: nothing is left to continue or wait for,
   * so only the person's Fix it or Retry goes on.
   */
  async function stopWithRequest(context, state, stop) {
    await records.stopPlan(context, stop);
    endWithPlan(state);
    delete state.planVerification;
    await records.save(context, state);
  }

  /**
   * A plan's next turn the delivery refused: one whose message may have left waits for Check delivery
   * (settleRefusedStep), as it may be running; one that never left stops the plan with why.
   */
  async function refusedStep(context, state, error) {
    if (state.attemptedMessageId) return settleRefusedStep(context, state, error);
    await stopWithRequest(context, state, { reason: "ended", message: `The plan's next turn couldn't start: ${error.message}` });
  }

  /**
   * The plan's reviewed end: Checking begins. With the host's runner the check runs after the lock (runPlanCheck,
   * given what this answers); without one, one AI turn runs it now (null), as a plan not reviewed yet goes to its
   * Review and Deslop instead (null).
   * @returns {Promise<{ messageId: string, session: object, running: { signal: AbortSignal, end: () => void } } | null>}
   */
  async function beginPlanCheck(context, state) {
    // Only a plan its Review and Deslop completed is checked: an earlier editor checked a plan before that review, and
    // the check after an update must never archive code no review saw (7 Dec 2026). Its review comes first.
    const plan = await readWorkPlan(context);
    if (plan?.status === "active") {
      await reviewFirst(context, state, plan);
      return null;
    }
    await records.recordPlanState(context, { state: "checking" });
    state.planVerification = { status: "running", startedAt: new Date().toISOString() };
    state.status = "working";
    if (checkRunner) {
      // The host runs it, not an AI turn: nothing is left to deliver for this request, and this run runs it.
      state.delivery = "accepted";
      state.serverRunId = serverRun.id;
      await records.save(context, state);
      await records.writeNotice(context, state, {
        messageId: `assistant-plan-check:${noticeKey(state)}:${state.planVerification.startedAt}`,
        text: "The plan is built and reviewed: Vibe64 runs its final check, the project's whole Verification, once."
      });
      // Its signal aborts when the plan stops while it runs.
      return { messageId: state.messageId, session: context.session, running: records.startCheck(context) };
    }
    Object.assign(state, {
      wholeChecks: { status: "run" },
      planReview: false,
      planInvolved: true,
      resolvedMode: ["custom", "fix"].includes(state.mode) ? state.mode : "senior"
    });
    await records.prepareFollowup(context, state, "implementation");
    state.followup = { ...state.followup, displayMessage: "Run the plan's final check.", message: `${ASSISTANT_PLAN_CHECK_MESSAGE}\n\n${state.followup.message}` };
    await records.save(context, state);
    await records.writeNotice(context, state, assistantRoutingOutcomeNotice(state));
    try {
      await delivery.deliver(context.session.sessionId, { ...context, vibe64User: state.submittedBy }, state, true);
    } catch (error) {
      if (state.attemptedMessageId) await settleRefusedStep(context, state, error);
      else await stopWithRequest(context, state, { reason: "check-not-run", message: `The plan's final check couldn't start: ${error.message}` });
    }
    return null;
  }

  /**
   * After the lock: the host's runner runs the whole Verification, stopping at its first failing part, then, under the
   * lock, the plan is Done or Stopped. A plan stopped meanwhile (the person's message or Stop, which also abort the
   * runner's signal) or a request replaced is left as it is.
   * @param {string} sessionId
   * @param {{ messageId: string, session: object, running: { signal: AbortSignal, end: () => void } } | null} pending
   */
  async function runPlanCheck(sessionId, pending) {
    if (!pending || typeof pending !== "object") return;
    let answer;
    try {
      answer = await checkRunner.runWhole({
        session: pending.session,
        signal: pending.running.signal,
        onPart: (part) => void reportPart(sessionId, pending, part).catch(() => {})
      });
    } catch (error) {
      answer = { refusal: { reason: error.message } };
    } finally {
      pending.running.end();
    }
    let finished = null;
    await exclusiveAtTurnEnd(sessionId, {}, async context => {
      const state = await read(context.runtime.store, sessionId);
      if (state?.messageId !== pending.messageId || state.planVerification?.status !== "running" || state.stopped) return;
      if ((await readPlanState(context))?.state !== "checking") return;
      try {
        finished = await checkEnded(context, state, checkStop(answer), answer);
      } catch (error) {
        // Whatever fails as the check ends (its notice, the plan's archive) stops the plan with why: never Checking
        // with nothing running.
        const message = `The plan's final check ended, but Vibe64 couldn't finish it: ${error.message}`;
        await stopWithRequest(context, state, { reason: "check-not-run", stoppedIn: "checking", message });
      }
    });
    await planFinish.saveFinished(sessionId, finished);
  }

  /** The part the host starts now, for the plan bar: "Plan: final check · part N of M (name)". */
  async function reportPart(sessionId, pending, { label, index, count }) {
    await exclusiveAtTurnEnd(sessionId, {}, async context => {
      const state = await read(context.runtime.store, sessionId);
      if (state?.messageId !== pending.messageId || (await readPlanState(context))?.state !== "checking") return;
      if (Number.isSafeInteger(index) && Number.isSafeInteger(count) && typeof label === "string") {
        await records.recordPlanState(context, { state: "checking", part: { index, count, label } });
      }
    });
  }

  /**
   * The final check ended: passed, the plan is Done (finishPlan; its passes are recorded only for a host's own run,
   * `run`); otherwise it stops with why.
   * @returns {Promise<object | null>} what saveFinished does after the lock
   */
  async function checkEnded(context, state, stop, run = null) {
    if (stop) {
      await stopWithRequest(context, state, { ...stop, stoppedIn: "checking" });
      return null;
    }
    const plan = await readWorkPlan(context);
    if (!plan) {
      endWithPlan(state);
      await records.save(context, state);
      return null;
    }
    // An earlier editor's AI turn checked a plan its Review and Deslop hadn't completed: that review comes first.
    if (plan.status === "active") {
      await reviewFirst(context, state, plan);
      return null;
    }
    if (run) state.planVerification = { status: "passed", run: runFacts(run) };
    else delete state.planVerification;
    delete state.wholeChecks;
    if (run) {
      await records.writeNotice(context, state, {
        messageId: `assistant-plan-check-passed:${noticeKey(state)}`,
        text: `The plan's final check passed: ${run.command} (run ${run.runId}).`
      });
    }
    const finished = await planFinish.finishPlan(context, state, plan);
    // A plan its archive left completed (the request says why) is done all the same: nothing checks it again.
    if (!finished) await records.recordPlanState(context, null);
    return finished;
  }

  /**
   * The AI turn that ran the final check, without a host runner, ended: complete is its pass; any other report, or
   * none, stops the plan with what it said.
   * @param {{ decision: string, explanation: string } | null} outcome its report, when it made one for this turn
   */
  function checkTurnEnded(context, state, outcome) {
    if (outcome?.decision === "complete") return checkEnded(context, state, null);
    const stop = outcome ? { reason: "check-failed", message: outcome.explanation }
      : { reason: "check-not-run", message: "The AI's turn that ran the plan's final check ended without reporting how it went." };
    return checkEnded(context, state, stop);
  }

  return Object.freeze({
    beginPlanCheck,
    runPlanCheck,
    checkTurnEnded,
    refusedStep,
    stopWithRequest
  });
}

export { checkStop, createAssistantRoutingPlanChecks, runFacts };
