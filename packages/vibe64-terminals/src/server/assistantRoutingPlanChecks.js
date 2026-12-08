// A plan's Checking (shared/planState.js), its one final check: once its Review and Deslop has completed the plan,
// the project's whole Verification runs once, every part of it, and reports every failing part (E80, 8 Dec 2026: it
// stopped at the first, so each Fix it found only the next failure and the whole check ran again). The host's check
// runner runs it after the turn's lock (runWhole); a host without one gives it to one AI turn, which runs it and
// reports pass or fail: the same state. A pass is Done (the plan is archived and the work saved, as
// assistantRoutingPlanFinish.js does); a failure, or a check that couldn't run, stops the plan with one message: the
// failing parts, their first error lines and where their full logs are. Nothing reruns a part or hands the failure to the AI
// by itself: the person's Fix it or Retry does (assistantRoutingAdmission.js). Replaced 7 Dec 2026: per-item reruns
// and attribution after a failed run, and the automatic hand-back, which the owner found too complicated.
import { assistantRoutingOutcomeNotice } from "@local/vibe64-runtime/shared/assistantRouting";
import { ASSISTANT_PLAN_CHECK_MESSAGE } from "@local/vibe64-runtime/shared/assistantWholeChecks";
import { readPlanState, readWorkPlan } from "./assistantWorkPlan.js";
import { treeIdentity } from "./planItemChecks.js";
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

/** Labels as words read them: "a", "a and b", "a, b and c". */
const joined = (labels) => (labels.length < 2 ? labels.join("") : `${labels.slice(0, -1).join(", ")} and ${labels.at(-1)}`);

/**
 * Why a final check stopped the plan, from the runner's answer: every failing part (or the run, from a host that names
 * no parts), each with its command and exit, the files its output named and the run to follow for its full log, their
 * first error lines (each part's under its label when several failed), and any parts a host never ran; or, for a
 * refusal, why it couldn't run. Null when it passed.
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
  const failing = (Array.isArray(answer?.parts) ? answer.parts : []).filter((entry) => entry.exit !== 0);
  const notRun = Array.isArray(answer?.notRun) && answer.notRun.length ? ` Not run: ${answer.notRun.join(", ")}.` : "";
  if (failing.length === 0) {
    const message = `The plan's final check failed: ${answer?.command || "its Verification"} exited ${answer?.exit ?? "without an exit status"}.${notRun}`;
    return { reason: "check-failed", message, firstLines: [], checkId: String(answer?.runId || "").split(" ").at(-1) || "" };
  }
  const each = failing.map((part) => `${part.label} (${part.command}) exited ${part.exit}`
    + (part.failedFiles?.length ? `, its output naming ${part.failedFiles.join(", ")}` : "")
    + (part.runId ? `; its log: vibe64-helper check follow ${part.runId}` : ""));
  const lines = (part) => (Array.isArray(part.firstLines) ? part.firstLines : []);
  return {
    reason: "check-failed",
    message: `The plan's final check failed in ${failing.length === 1 ? "one part" : `${failing.length} parts`}: ${each.join(". ")}.${notRun}`,
    part: joined(failing.map((part) => part.label)),
    firstLines: failing.length === 1 ? lines(failing[0]) : failing.flatMap((part) => [`${part.label}:`, ...lines(part)]),
    checkId: failing[0].runId || ""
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
      // The request as it is now: the check's end uses it if a message replaced the request meanwhile (E81).
      return { messageId: state.messageId, request: { ...state }, session: context.session, running: records.startCheck(context) };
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
   * After the lock: the host's runner runs the whole Verification, every part, then, under the
   * lock, the plan is Done or Stopped. A plan stopped meanwhile (the person's message or Stop, which also abort the
   * runner's signal) or a request replaced is left as it is.
   * @param {string} sessionId
   * @param {{ messageId: string, session: object, running: { signal: AbortSignal, end: () => void } } | null} pending
   */
  async function runPlanCheck(sessionId, pending) {
    if (!pending || typeof pending !== "object") return;
    let answer;
    // The session's tree: a part that passed on the same tree doesn't run again, so Retry or Resume goes on at the
    // part where the check stopped (E79, 8 Dec 2026).
    const tree = await treeIdentity(pending.session).catch(() => "");
    try {
      answer = await checkRunner.runWhole({
        session: pending.session,
        signal: pending.running.signal,
        tree,
        onPart: (part) => void reportPart(sessionId, part).catch(() => {})
      });
    } catch (error) {
      answer = { refusal: { reason: error.message } };
    } finally {
      pending.running.end();
    }
    let finished = null;
    await exclusiveAtTurnEnd(sessionId, {}, async context => {
      // The check's end is the plan's while the plan is still Checking (only Stop stops it). A message may have replaced
      // the check's request meanwhile (E81): then the plan ends with the check's own request as it was, and the
      // message's request goes on untouched.
      if ((await readPlanState(context))?.state !== "checking") return;
      const state = await read(context.runtime.store, sessionId);
      const own = state?.messageId === pending.messageId && state.planVerification?.status === "running" && !state.stopped;
      const request = own ? state : pending.request;
      try {
        // A pass on a tree a message's answer has changed since counts for the tree it ran on only: Resume runs what
        // the new tree needs.
        const changed = !own && !checkStop(answer) && tree && await treeIdentity(pending.session).catch(() => "") !== tree;
        if (changed) {
          const message = "The code changed while the plan's final check ran: Resume runs it on the new code.";
          await records.stopPlan(context, { reason: "message", stoppedIn: "checking", message });
        } else {
          finished = await checkEnded(context, request, checkStop(answer), answer, { saves: own });
        }
      } catch (error) {
        // Whatever fails as the check ends (its notice, the plan's archive) stops the plan with why: never Checking
        // with nothing running.
        const message = `The plan's final check ended, but Vibe64 couldn't finish it: ${error.message}`;
        if (own) await stopWithRequest(context, state, { reason: "check-not-run", stoppedIn: "checking", message });
        else await records.stopPlan(context, { reason: "check-not-run", stoppedIn: "checking", message });
      }
    });
    await planFinish.saveFinished(sessionId, finished);
  }

  /**
   * The part the host starts now, for the plan bar: "Plan: final check · part N of M (name)", while the plan is
   * Checking, whatever request a message made meanwhile (8 Dec 2026: Katie's bar stayed at the part her message came
   * during, part 2 of 9, while the check ran on; E81 keeps a check running past a message).
   */
  async function reportPart(sessionId, { label, index, count }) {
    await exclusiveAtTurnEnd(sessionId, {}, async context => {
      if ((await readPlanState(context))?.state !== "checking") return;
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
  async function checkEnded(context, state, stop, run = null, { saves = true } = {}) {
    if (stop) {
      if (saves) await stopWithRequest(context, state, { ...stop, stoppedIn: "checking" });
      else await records.stopPlan(context, { ...stop, stoppedIn: "checking" });
      return null;
    }
    const plan = await readWorkPlan(context);
    if (!plan || !saves && plan.status === "active") {
      endWithPlan(state);
      if (saves) await records.save(context, state);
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
    const finished = await planFinish.finishPlan(context, state, plan, { saves });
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
