// A pass request's way through its run's six steps, as Vibe64 hosts it (passes out of plans, the owner, 26 Dec 2026):
// Genesis owns the steps and their proofs (genesisPassRun.js), and Vibe64 reads where the run got from Genesis's
// `status` and drives what only it has. The AI reports the pass finished from its implementation (complete or handoff):
// refused while a ledger file is unread, a file the AI left out waits for the person, Genesis never wrote `read`, a
// finding is open, naming the missing marker, or a tracked file holds uncommitted changes; otherwise Vibe64 writes
// `fixed`, sends the run's Review and Deslop of its own changes (startCommit..HEAD) as its own Senior turn, writes
// `reviewed` through HEAD once that review reports complete, and begins the final check (assistantRoutingPlanChecks.js
// beginPassCheck), whose pass writes `verified` and finishes the run. A run small or large goes the same way: one file
// and no finding is no exception. A step Genesis refuses after the report gets one automatic turn of the implementation
// for the run's step; a refusal at the same step again ends the request waiting for the person, in Genesis's words,
// never another turn (26 Dec 2026: a run that never reached `read` looped implementation turns on
// PASS_STEP_OUT_OF_ORDER).
import { assistantGoalIsActive, assistantRoutingOutcomeNotice } from "@local/vibe64-runtime/shared/assistantRouting";
import { moveRequest } from "@local/vibe64-runtime/shared/assistantRequestState";
import { sessionSourcePath } from "@local/vibe64-core/server/sessionSourcePath";
import { commitNamed } from "./afterPlanBase.js";
import { failure, noticeKey } from "./assistantRoutingRequests.js";
import { uncommittedRefusal, uncommittedTracked } from "./passFinalCheck.js";
import { PASS_COMMAND, isPassRequest, passMarkers, passRunOf } from "./passRequests.js";

const NAMED = 10;
const listed = (paths, count = paths.length) => `${paths.slice(0, NAMED).join(", ")}${count > NAMED ? `, and ${count - NAMED} more` : ""}`;
const files = (count) => `${count} file${count === 1 ? "" : "s"}`;

/**
 * Why a pass's run can't be reported finished yet, from Genesis's status, or null when it can: a ledger file unread
 * (step 2, read), a file the AI left out that waits for the person (still step 2), a run still at step 2 or before with
 * neither (Genesis never wrote `read`, so `fixed` would only be refused), or a finding not proven or dismissed (step 3,
 * fixed), each named with how to go on.
 * @param {object} status Genesis's `pass status` answer
 * @returns {{ message: string, code: string } | null}
 */
function unfinishedRun(status) {
  const title = status.run?.title || status.run?.pass || "The pass";
  const step = status.step?.n ? ` (step ${status.step.n} of 6)` : "";
  const ledger = status.ledger || {};
  const unread = Number(ledger.unreadCount) || 0;
  // Genesis names each file waiting for the person with why it was left out: `{ path, reason }`.
  const waiting = (Array.isArray(ledger.waiting) ? ledger.waiting : []).map((entry) => entry.path);
  if (unread) {
    return {
      code: "vibe64_assistant_workflow_pass_unread",
      message: `${title} isn't read yet${step}: its marker read is missing, with ${files(unread)} unread on its ledger: ` +
        `${listed(ledger.unread || [], unread)}. Read each in full, then tick it with ${PASS_COMMAND} tick <file>...; or ` +
        `leave one out with ${PASS_COMMAND} leave-out --reason <why> <file>..., which waits for the person. Report this ` +
        `outcome again once ${PASS_COMMAND} status shows none unread.`
    };
  }
  if (waiting.length) {
    return {
      code: "vibe64_assistant_workflow_pass_waiting",
      message: `${title} isn't read yet${step}: its marker read is missing while ${files(waiting.length)} you left out ` +
        `wait for the person: ${listed(waiting)}. Only the person leaves a file out of a pass: tell them, and they Leave ` +
        `out or Add each in the chat's Passes; or put one back with ${PASS_COMMAND} add <file>... and read it.`
    };
  }
  if (Number(status.step?.n) <= 2) {
    return {
      code: "vibe64_assistant_workflow_pass_not_read",
      message: `${title} isn't read yet${step}: Genesis never wrote its marker read, though nothing is unread on its ledger ` +
        `and nothing waits for the person, so its next step would only be refused. Read ${PASS_COMMAND} status, tell the ` +
        "person where the pass got in your reply, and report wait: Vibe64 can't carry this run on by itself."
    };
  }
  const open = (status.findings || []).filter((finding) => finding.state === "open");
  if (open.length) {
    const named = open.slice(0, NAMED).map((finding) => `${finding.n}, “${finding.summary}”`).join("; ");
    return {
      code: "vibe64_assistant_workflow_pass_findings_open",
      message: `${title}'s fixes aren't proven yet${step}: its marker fixed is missing while ${open.length === 1 ? "a finding is" : `${open.length} findings are`} ` +
        `open: ${named}${open.length > NAMED ? `, and ${open.length - NAMED} more` : ""}. Prove each one (its test passes ` +
        `on HEAD and fails there with its commit reverted) with ${PASS_COMMAND} fix check <n> --commit <sha>, or dismiss it with ` +
        `${PASS_COMMAND} fix dismiss <n> --reason <why>; then report this outcome again.`
    };
  }
  return null;
}

/**
 * @param {object} dependencies
 * @param {object} dependencies.passRun Genesis's pass runs (genesisPassRun.js), or NO_PASS_RUNS
 * @param {import("./types.js").AssistantRoutingRecords} dependencies.records
 * @param {import("./types.js").AssistantRoutingDelivery} dependencies.delivery
 * @param {{ beginPassCheck: Function, refusedStep: Function }} dependencies.planChecks the final check
 * @param {{ allowAuto: boolean }} dependencies.routingState whether this chat takes Vibe64's own turns
 * @param {(context: object) => Promise<boolean>} [dependencies.zapDue] whether the conversation has reached the zap's
 *   size (passConversationZap.js): the run's next automatic step is then held back for the fresh conversation
 */
function createPassRunSteps({ passRun, records, delivery, planChecks, routingState, zapDue = async () => false }) {
  /**
   * Holds the run's next automatic step (its Review and Deslop, or its final check) back from a conversation at the
   * zap's size: the request ends naming the step (`zapNext`), and the turn's end zaps the conversation and sends the
   * brief, which says that step comes next (passConversationZap.js). Answers whether it held the step.
   * @param {"review" | "check"} next
   */
  async function heldForZap(context, state, next) {
    if (!await zapDue(context)) return false;
    Object.assign(moveRequest(state, "finish"), { zapNext: next });
    await records.save(context, state);
    return true;
  }

  /** Genesis's status of the request's run, refused when the run it drives is no longer open. */
  async function openStatus(context, state) {
    const run = passRunOf(state);
    const status = await passRun.status(context, { pass: run.pass });
    if (status?.run?.runId !== run.runId) {
      throw failure(`${run.title}'s run (${run.runId}) is no longer open: read ${PASS_COMMAND} status, and tell the person ` +
        "where the pass got.", "vibe64_assistant_workflow_pass_run_closed");
    }
    return status;
  }

  /**
   * Refuses a pass request's report that its run is finished (complete or handoff, from its implementation or its
   * Review and Deslop) while Genesis's status says a file is unread or waits for the person, the run never reached
   * `read`, or a finding is open, and while a tracked file holds uncommitted changes, before Vibe64 writes `fixed` or
   * `reviewed`: Genesis finishes only a clean tree, and the review and the whole Verification would run again once
   * they were committed. Other reports (continue, wait) go through: they say the run isn't finished.
   */
  async function refuseReport(context, state, decision) {
    if (!["complete", "handoff"].includes(decision) || !["implementation", "review"].includes(state.stage)) return;
    // A review's handoff sends rework back to the implementation: it reports nothing finished.
    if (state.stage === "review" && decision === "handoff") return;
    // Genesis's status and Git's both take seconds on a loaded host: read together, the report's answer waits for one.
    const [status, tracked] = await Promise.all([openStatus(context, state), uncommittedTracked(context.session)]);
    const unfinished = unfinishedRun(status);
    if (unfinished) throw failure(unfinished.message, unfinished.code);
    const uncommitted = uncommittedRefusal(tracked);
    if (uncommitted) throw failure(`${uncommitted}, then report this outcome again.`, "vibe64_assistant_workflow_pass_uncommitted");
  }

  /**
   * A step Genesis refused as the run went on (a finding opened since the report, say): the run's next turn hears
   * Genesis's words and goes on with the implementation, once for the run's step (`passGoOn`, the run and the step it
   * was at). Refused again at that step, the request ends waiting for the person, in Genesis's words: another turn would
   * only hear the same refusal.
   * @param {string} at the run and its step as Genesis's status gave them before the refusal ("" when unread)
   */
  async function goOnAfterRefusal(context, state, error, at) {
    if (at && state.passGoOn === at) {
      const run = passRunOf(state);
      Object.assign(moveRequest(state, "planEnd"), { awaitingAnswer: true });
      await records.save(context, state);
      await records.writeNotice(context, state, {
        messageId: `assistant-pass-step-refused:${noticeKey(state)}`,
        text: `${run.title} waits for you: Genesis refused its next step again: ${String(error.message || "").trim()} Its ` +
          `state: ${PASS_COMMAND} status. Your next message carries it on.`
      });
      return null;
    }
    state.passGoOn = at;
    state.outcome = { ...state.outcome, explanation: `${state.outcome?.explanation || ""}\n\nGenesis refused the next step: ${error.message}`.trim() };
    Object.assign(state, { planReview: false, reason: "implementation" });
    await records.prepareFollowup(context, state, "implementation");
    await records.save(context, moveRequest(state, "nextStep"));
    try {
      await delivery.deliver(context.session.sessionId, { ...context, vibe64User: state.submittedBy }, state, true);
    } catch (deliveryError) {
      await planChecks.refusedStep(context, state, deliveryError);
    }
    return null;
  }

  /**
   * The run's Review and Deslop of its own changes, Vibe64's own Senior turn (as a plan's is): its message holds
   * Genesis's requests over startCommit..HEAD (assistantRoutingRecords.js planReviewMessage). A chat that takes no
   * automatic turns can't run it: the request ends saying so.
   */
  async function startReview(context, state) {
    if (!routingState.allowAuto || assistantGoalIsActive((await records.currentGoal(context.session.sessionId, context)).goal)) {
      moveRequest(state, "finish");
      state.error = `${passRunOf(state).title}'s Review and Deslop runs as Vibe64's own turn, which this chat doesn't take: ` +
        "carry the pass on in Main chat.";
      await records.save(context, state);
      return null;
    }
    Object.assign(state, { planReview: true, planInvolved: false, workPlan: null, reason: "review" });
    if (!["custom", "fix"].includes(state.mode)) state.resolvedMode = "senior";
    await records.prepareFollowup(context, state, "review");
    await records.save(context, moveRequest(state, "nextStep"));
    await records.writeNotice(context, state, assistantRoutingOutcomeNotice(state));
    try {
      await delivery.deliver(context.session.sessionId, { ...context, vibe64User: state.submittedBy }, state, true);
    } catch (error) {
      await planChecks.refusedStep(context, state, error);
    }
    return null;
  }

  /**
   * The AI reported the run finished (recordOutcome refused it while anything was missing): from its implementation,
   * Vibe64 writes `fixed` (once) and sends the Review and Deslop, unless `reviewed` still counts (nothing was committed
   * since it, as after an automatic fix that changed nothing), when the final check begins; from its Review and Deslop,
   * Vibe64 writes `reviewed` through HEAD and the final check begins. Answers what beginPassCheck answers, for the
   * turn's end to run.
   * @returns {Promise<object | null>}
   */
  async function afterFinishedReport(context, state) {
    let at = "";
    // A question the turn asked holds nothing once the run moves on.
    delete state.awaitingAnswer;
    try {
      const status = await openStatus(context, state);
      at = `${status.run.runId}:${status.step?.n ?? ""}`;
      let markers = passMarkers(status);
      if (state.stage === "review") {
        const head = await commitNamed(sessionSourcePath(context.session), "HEAD");
        if (!head) throw failure("The session source has no HEAD to record the review through.", "vibe64_assistant_workflow_pass_no_head");
        await passRun.step(context, { step: "reviewed", through: head });
        Object.assign(state, { planReview: false });
        if (await heldForZap(context, state, "check")) return null;
        return planChecks.beginPassCheck(context, state);
      }
      if (!markers.has("fixed")) {
        await passRun.step(context, { step: "fixed" });
        markers = passMarkers(await openStatus(context, state));
      }
      const next = markers.has("reviewed") ? "check" : "review";
      if (await heldForZap(context, state, next)) return null;
      return next === "check" ? planChecks.beginPassCheck(context, state) : startReview(context, state);
    } catch (error) {
      // Genesis's refusal (exit 2) changed nothing, and the run goes on; anything else ends the request, saying why.
      if (error?.statusCode === 409 && String(error.code || "").startsWith("PASS_")) return goOnAfterRefusal(context, state, error, at);
      moveRequest(state, "finish");
      state.error = `${passRunOf(state).title} couldn't go on: ${error?.message || "Genesis failed"}`;
      await records.save(context, state);
      return null;
    }
  }

  /**
   * Whether a pass's implementation turn ended with its run's facts holding, as Genesis's status and Git say: every
   * ledger file read, none waiting for the person, `read` written, no finding open, and a clean tree, the checks
   * refuseReport makes of a report. Every pass turn's end asks, whatever the turn reported or asked (the owner, 28 Dec
   * 2026), and Vibe64 then carries the run on (afterFinishedReport). A status Genesis or Git can't give, or a run no
   * longer the request's, moves nothing.
   */
  async function settledAtTurnEnd(context, state, run) {
    if (!isPassRequest(state) || state.stopped || run?.state !== "completed" || state.stage !== "implementation" ||
        state.planReview) return false;
    const own = passRunOf(state);
    const [status, tracked] = await Promise.all([
      passRun.status(context, { pass: own.pass }).catch(() => null),
      uncommittedTracked(context.session).catch(() => null)
    ]);
    if (status?.run?.runId !== own.runId || !passMarkers(status).has("read") || unfinishedRun(status) || !tracked ||
        uncommittedRefusal(tracked)) return false;
    return true;
  }

  /**
   * At every pass turn's end, whatever the turn reported or asked, its run moves on when Genesis's facts hold
   * (settledAtTurnEnd): a pass's numbered question never holds the run (the owner, 28 Dec 2026, Mobilynet: the facts
   * held at 23:49, but the step moved only at 00:01, once the turn's questions were answered). Answers null when it
   * moved nothing, else `{ checking }`, what afterFinishedReport answered, for the turn's end to run.
   */
  async function movedAtTurnEnd(context, state, run) {
    if (!await settledAtTurnEnd(context, state, run)) return null;
    return { checking: await afterFinishedReport(context, state) };
  }

  return Object.freeze({
    refuseReport,
    afterFinishedReport,
    movedAtTurnEnd
  });
}

export { createPassRunSteps, unfinishedRun };
