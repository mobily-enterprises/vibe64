import { workPlanTitleInText } from "../shared/assistantWorkPlan.js";
import { readWorkPlan, manageWorkPlan } from "./assistantWorkPlan.js";
import { afterPlanBase, rememberAfterPlanBase } from "./afterPlanBase.js";
import { PLAN_REVIEW_PASSES, assistantAutoSaveNotice } from "@local/vibe64-runtime/shared/assistantFinishing";
import { rememberCleanHead, rememberCoverage } from "./planReviewCoverage.js";
import { endWithPlan, noticeKey, planBound, read, savesAutomatically } from "./assistantRoutingRequests.js";
import { askWholeChecks, writeWholeChecksQuestion } from "./assistantWholeChecks.js";

/** @typedef {import("@local/vibe64-core/server/types").PublishSessionChanged} PublishSessionChanged */
/** @typedef {import("./types.js").AssistantRoutingRecords} AssistantRoutingRecords */

/**
 * How a plan finishes, decided in one place: its Review and Deslop completes it, and Vibe64 archives it, moves the
 * next plan's base to the session's HEAD, saves the work when Automatically save changes is on and asks the person
 * about the whole-project checks. A request whose step belongs to the plan ends with it, however the plan ends:
 * finished here, ended by its own turn (endedWithPlan), or archived by the person (planEnded).
 * @param {object} dependencies
 * @param {AssistantRoutingRecords} dependencies.records
 * @param {PublishSessionChanged} dependencies.publish
 * @param {(sessionId: string, details: object) => unknown} dependencies.onPlanCompleted Automatically save changes'
 *   save of the finished work, answering with its chat note.
 */
function createAssistantRoutingPlanFinish({ records, publish, onPlanCompleted }) {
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
   * The plan's Review and Deslop completed it (`plan`, completed): Vibe64 archives it, keeps where its changes started
   * and the commit it left (planReviewCoverage.js), moves the next plan's base to the session's HEAD, and saves the
   * finished work when Automatically save changes is on, then asks the person whether to run the whole-project checks,
   * whose passing run records Review and Deslop when that proof still holds.
   */
  async function finishPlan(context, state, plan) {
    if (!await archiveCompletedPlan(context, state, plan)) return null;
    const base = await afterPlanBase(context.session);
    await rememberCoverage(context.runtime.store, context.session, base);
    await rememberAfterPlanBase(context.runtime.store, context.session);
    endWithPlan(state);
    askWholeChecks(state, plan, base ? [...PLAN_REVIEW_PASSES] : []);
    await records.save(context, state);
    return { context, state, save: savesAutomatically(context.session.metadata), ask: true };
  }

  /**
   * After the lock: finished work's automatic save runs last, once the turn has ended; its start notice and short
   * result note join the chat. A finished plan's question about the whole-project checks follows it.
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
    if (finished.ask) {
      // The commit the saved work left, which the plan's Review and Deslop's coverage is proven against.
      await rememberCleanHead(context.runtime.store, context.session).catch(() => {});
      await writeWholeChecksQuestion(records, context, state);
    }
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
    finishPlan,
    saveFinished,
    endedWithPlan,
    planEnded
  });
}

export { createAssistantRoutingPlanFinish };
