import { workPlanAtPasses, workPlanTitleInText } from "../shared/assistantWorkPlan.js";
import { readWorkPlan, manageWorkPlan } from "./assistantWorkPlan.js";
import { rememberAfterPlanBase } from "./afterPlanBase.js";
import { nextPlanPass } from "./planPasses.js";
import { assistantAutoSaveNotice, planPassNotice } from "@local/vibe64-runtime/shared/assistantFinishing";
import { endWithPlan, failure, noticeKey, planBound, read, savesAutomatically } from "./assistantRoutingRequests.js";
import { askWholeChecks, writeWholeChecksQuestion } from "./assistantWholeChecks.js";

/** @typedef {import("@local/vibe64-core/server/types").PublishSessionChanged} PublishSessionChanged */
/** @typedef {import("./types.js").AssistantRoutingRecords} AssistantRoutingRecords */

// Whether a plan completed during a request asks only for a readable plan: an
// unreadable one is none, so a request that never used the plan finishes as it did.
const readablePlan = context => readWorkPlan(context).catch(() => null);

/** The answer to the person's Continue when it sends nothing: the request finished its plan, or ended with it. */
const settled = (state) => ({ ok: true, delivered: false, messageId: state.messageId, status: state.status });

/**
 * What goes on from a plan, decided in one place. The end of a turn (assistantRoutingOutcomes.js), the person's
 * Continue of a request waiting at one of the plan's steps (assistantRoutingContinue.js) and a new message's plan
 * Continue (assistantRoutingAdmission.js) all go on from the plan through continuePlanPasses, and a message that runs
 * a pass reads its pass from nextFromPlan, so they never disagree: its next pass, its finish, a pass that can't run, or a plan that
 * changed under the request. A request whose step belongs to the plan ends with it, however the plan ends: finished
 * here, ended by its own turn (endedWithPlan), or archived by the person (planEnded).
 * @param {object} dependencies
 * @param {AssistantRoutingRecords} dependencies.records
 * @param {PublishSessionChanged} dependencies.publish
 * @param {(sessionId: string, details: object) => unknown} dependencies.onPlanCompleted
 * @param {typeof import("@local/vibe64-genesis/server").listGenesisPasses} dependencies.listPasses The passes
 *   Genesis offers for the session's source, read as each of a plan's passes starts.
 */
function createAssistantRoutingPlanPasses({ records, publish, onPlanCompleted, listPasses }) {
  /**
   * Archives the completed plan once its work is finished, with a notice and a plan change; a plan
   * that cannot be archived leaves the request waiting with the reason.
   * @returns {Promise<boolean>} whether the work may finish
   */
  async function archiveCompletedPlan(context, state, plan) {
    let archived;
    try {
      archived = await manageWorkPlan(context, {
        operation: "archive",
        expectedRevision: plan.revision,
        expectedProgressRevision: plan.progressRevision || ""
      }, "review");
    } catch (error) {
      state.status = "waiting";
      state.error = `The work finished, but the plan could not be archived: ${error.message}. Use Plan history recovery after inspecting the saved pair.`;
      await records.save(context, state);
      // The plan view shows the completed plan, which stays current, and whatever the archive left.
      await publish(context.session.sessionId, { reason: "work-plan-changed" });
      return false;
    }
    await records.writeNotice(context, state, {
      messageId: `assistant-plan-archived:${noticeKey(state)}`,
      text: `Completed plan archived: ${workPlanTitleInText(plan.title)}.\n\n[View plan history](#vibe64-plan-history)`
    });
    await publish(context.session.sessionId, {
      reason: "work-plan-changed",
      payload: { planNotice: archived.notice, assistantRoutingRequest: state }
    });
    return true;
  }

  /**
   * What comes next from the plan, decided only here: its next pass (`next`, the first Passes item not yet ticked once
   * the plan is at its Passes step, with the reason it can't run when it can't), or its finish (`finish`: at its
   * Passes step with every pass ticked, or completed). Neither is a plan not yet at its passes, or none.
   * @param {object} context
   * @param {{ status: string, text: string } | null} plan the current plan
   * @returns {Promise<{ next: object | null, finish: boolean }>}
   */
  async function nextFromPlan(context, plan) {
    const atPasses = workPlanAtPasses(plan);
    const next = atPasses ? await nextPlanPass(context, plan, listPasses) : null;
    return { next, finish: !next && (atPasses || plan?.status === "completed") };
  }

  /**
   * A plan that reached its Passes step, or whose pass is Done: Vibe64 starts its next pass, the first Passes item not
   * yet ticked, read from the plan, in a Senior turn of its own, announced once in the request. A pass the Genesis
   * serving this project cannot run, or the plan's changes without a start in the session's history, leaves the plan
   * waiting at that pass with the reason. With every pass ticked the plan is completed (finishPlan); a plan that changed
   * under the request (an item was unticked, say) or ended ends the request's work, and Senior or Passes takes it on
   * from what the plan now says.
   * @param {object} context
   * @param {object} state the saved routing request
   * @param {{ status: string, revision: string, text: string } | null} plan the current plan, as its caller read it
   * @param {(state: object) => Promise<unknown>} send sends the prepared pass: a turn's end as the person the request
   *   runs for, the person's Continue as their own
   * @returns {Promise<{ finished: object | null, sent?: unknown, blocked?: true }>} the finished work to save once the lock
   *   is free, what sending the next pass answered, and whether that pass can't run
   */
  async function continuePlanPasses(context, state, plan, send) {
    const { next, finish } = await nextFromPlan(context, plan);
    if (finish) return { finished: await finishPlan(context, state, plan) };
    if (!next) {
      endWithPlan(state);
      await records.save(context, state);
      return { finished: null };
    }
    // The passes are this request's workflow, whatever its own turn was.
    Object.assign(state, { workflow: true, stage: "pass", planInvolved: true, steps: 0, stalledTurns: 0 });
    for (const field of ["outcome", "awaitingAnswer", "passReply", "planPassNote", "reviewPass", "error"]) delete state[field];
    state.pass = { id: next.id, title: next.title, item: next.item, request: next.request };
    if (next.problem) {
      state.pass = { title: next.title, item: next.item };
      state.status = "waiting";
      state.error = `${next.title} can't run: ${next.problem} ${next.fix || "Change the plan's Passes, or put it right and choose Continue above the message box."}`;
      await records.save(context, state);
      await records.writeNotice(context, state, { messageId: `assistant-plan-pass-blocked:${state.turnId}:${next.item}`, text: state.error });
      return { finished: null, blocked: true };
    }
    await records.prepareFollowup(context, state, "pass");
    state.status = "working";
    await records.save(context, state);
    // Its start is announced once in the request, however many times Continue starts it again.
    await records.writeNotice(context, state, planPassNotice(state.pass, `${state.messageId}:${next.item}`));
    return { finished: null, sent: await send(state) };
  }

  /**
   * The plan's Continue in a new message, at a plan with every pass ticked: the message's request is the plan's, and
   * finishes it as its last pass's end would (continuePlanPasses), completed at once with no AI turn; its save and the
   * question about the whole-project checks follow once the lock is free (saveFinished). A finish that fails refuses
   * the message with the reason, which its request keeps.
   * @param {object} context
   * @param {object} state the message's new request, not yet saved
   * @param {{ status: string, revision: string, text: string }} plan the plan it finishes
   * @returns {Promise<{ response: object, finished: object | null }>}
   */
  async function finishByMessage(context, state, plan) {
    Object.assign(state, {
      reason: "review",
      review: false,
      workflow: true,
      stage: "pass",
      planInvolved: true,
      workPlan: plan,
      delivery: "pending"
    });
    const { finished } = await continuePlanPasses(context, state, plan, async () => null);
    if (state.status !== "complete") throw failure(state.error, "vibe64_assistant_routing_plan_not_finished");
    return { response: settled(state), finished };
  }

  /**
   * Every step of the plan is Done: Vibe64 completes it (Senior completed a plan without passes
   * already), archives it, moves the next passes' base to the session's HEAD, and saves the finished
   * work when Automatically save changes is on, then asks the person whether to run the whole-project checks.
   */
  async function finishPlan(context, state, plan) {
    let current = plan;
    if (current?.status === "active") {
      try {
        await manageWorkPlan(context, {
          operation: "complete",
          expectedRevision: current.revision,
          expectedProgressRevision: current.progressRevision || ""
        }, "review");
        current = await readWorkPlan(context);
      } catch (error) {
        state.status = "waiting";
        state.error = `The plan's steps are done, but the plan could not be completed: ${error.message}`;
        await records.save(context, state);
        return null;
      }
    }
    if (current?.status === "completed" && !await archiveCompletedPlan(context, state, current)) return null;
    await rememberAfterPlanBase(context.runtime.store, context.session);
    endWithPlan(state);
    askWholeChecks(state, current);
    await records.save(context, state);
    return { context, state, save: savesAutomatically(context.session.metadata), ask: true };
  }

  /**
   * After the lock: finished work's automatic save runs last, once the turn has ended or the person's Continue
   * finished the plan; its start notice and short result note join the chat. A finished plan's question about the
   * whole-project checks follows it.
   * @param {string} sessionId
   * @param {{ context: object, state: object, save?: boolean, ask?: boolean } | null} finished
   */
  async function saveFinished(sessionId, finished) {
    if (!finished) return;
    const { context, state } = finished;
    if (finished.save) {
      await records.writeNotice(context, state, assistantAutoSaveNotice(noticeKey(state)));
      let note;
      try {
        note = await onPlanCompleted(sessionId, { submittedBy: state.submittedBy });
      } catch (error) {
        note = `Automatic save didn't run: ${error.message}`;
      }
      if (note) await records.writeNotice(context, state, { messageId: `assistant-plan-saved:${noticeKey(state)}`, text: note });
    }
    if (finished.ask) await writeWholeChecksQuestion(records, context, state);
  }

  /**
   * At the end of a turn, a request whose step belongs to a plan that turn ended (it archived the plan, as the person
   * asked, say) ends with it, whatever ended the turn. A plan that can't be read is not taken for ended.
   * @returns {Promise<boolean>} whether the request ended
   */
  async function endedWithPlan(context, state) {
    if (!planBound(state) || await readWorkPlan(context).catch(() => undefined) !== null) return false;
    endWithPlan(state);
    await records.save(context, state);
    return true;
  }

  /**
   * The person archived the session's plan, under the session's lock, which the caller holds: a request waiting at one
   * of its steps, stopped or not, ends with it. A request whose turn is at work is left to that turn's end, which ends
   * it the same way (endedWithPlan); any other request stays as it is.
   * @param {object} context the caller's context under the session's lock
   */
  async function planEnded(context) {
    const state = await read(context.runtime.store, context.session.sessionId);
    if (!planBound(state) || state.status !== "waiting") return;
    endWithPlan(state);
    await records.save(context, state);
  }

  return Object.freeze({
    archiveCompletedPlan,
    nextFromPlan,
    continuePlanPasses,
    finishByMessage,
    saveFinished,
    endedWithPlan,
    planEnded
  });
}

export { createAssistantRoutingPlanPasses, readablePlan, settled };
