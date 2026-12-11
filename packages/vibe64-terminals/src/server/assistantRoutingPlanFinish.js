import { workPlanTitleInText } from "../shared/assistantWorkPlan.js";
import { PLAN_STATE_CHANGED, readWorkPlan, manageWorkPlan } from "./assistantWorkPlan.js";
import { afterPlanBase, rememberAfterPlanBase } from "./afterPlanBase.js";
import { PLAN_REVIEW_PASSES, assistantAutoSaveNotice } from "@local/vibe64-runtime/shared/assistantFinishing";
import { COVERAGE_METADATA, recordCoveredPasses, rememberCleanHead, rememberCoverage } from "./planReviewCoverage.js";
import { listSessionPasses } from "./planPasses.js";
import { automaticSaveWait } from "./automaticSaveWait.js";
import { endWithPlan, noticeKey, read, savesAutomatically, wasPlanStep } from "./assistantRoutingRequests.js";

/** @typedef {import("@local/vibe64-core/server/types").PublishSessionChanged} PublishSessionChanged */
/** @typedef {import("./types.js").AssistantRoutingRecords} AssistantRoutingRecords */

/**
 * How a plan finishes, decided in one place: its Review and Deslop completes it, and Vibe64 archives it, moves the
 * next plan's base to the session's HEAD, saves the work when Automatically save changes is on and, when the plan's
 * Verification passed on the host's check runner, records its Review and Deslop as completed through Genesis where
 * Git proves they covered every change since their last recorded run. Nothing asks the person anything. A request
 * whose step belongs to the plan ends with it, however the plan ends:
 * finished here, ended by its own turn (endedWithPlan), or archived by the person (planEnded).
 * @param {object} dependencies
 * @param {AssistantRoutingRecords} dependencies.records
 * @param {PublishSessionChanged} dependencies.publish
 * @param {(sessionId: string, details: object) => unknown} dependencies.onPlanCompleted Automatically save changes'
 *   save of the finished work, answering with its chat note.
 * @param {typeof import("@local/vibe64-genesis/server").listGenesisPasses} dependencies.listPasses Genesis's passes
 * @param {typeof import("@local/vibe64-genesis/server").recordGenesisPassDone} dependencies.recordPass Records one done.
 */
function createAssistantRoutingPlanFinish({ records, publish, onPlanCompleted, listPasses, recordPass }) {
  /**
   * Archives the completed plan once its work is finished, with a notice and a plan change; a plan
   * that cannot be archived leaves the request waiting with the reason.
   * @returns {Promise<boolean>} whether the work may finish
   */
  async function archiveCompletedPlan(context, state, plan, saves = true) {
    let archived;
    try {
      archived = await manageWorkPlan(context, {
        operation: "archive",
        expectedRevision: plan.revision,
        expectedProgressRevision: plan.progressRevision || ""
      }, "review");
    } catch (error) {
      state.status = "complete";
      state.error = `The work finished, but the plan could not be archived: ${error.message}. Use Plan history recovery after inspecting the saved pair.`;
      if (saves) await records.save(context, state);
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
    // Done: the plan's state went with it, and the session list reads it again.
    await publish(context.session.sessionId, { reason: PLAN_STATE_CHANGED });
    return true;
  }

  /**
   * The plan's Review and Deslop completed it (`plan`, completed): Vibe64 archives it, keeps where its changes started
   * and the commit it left (planReviewCoverage.js), moves the next plan's base to the session's HEAD, and saves the
   * finished work when Automatically save changes is on; the passes its Verification earned are recorded after that.
   * `saves` false: `state` is the check's own request as it was, which a message has replaced since (E81), so it is
   * never written over the message's.
   */
  async function finishPlan(context, state, plan, { saves = true } = {}) {
    if (!await archiveCompletedPlan(context, state, plan, saves)) return null;
    const base = await afterPlanBase(context.session);
    await rememberCoverage(context.runtime.store, context.session, base);
    await rememberAfterPlanBase(context.runtime.store, context.session);
    endWithPlan(state);
    if (saves) await records.save(context, state);
    const passes = base && state.planVerification?.status === "passed" ? [...PLAN_REVIEW_PASSES] : [];
    return { context, state, save: savesAutomatically(context.session.metadata), passes };
  }

  /**
   * The plan's Verification passed on the host's check runner: Vibe64 records the finished plan's Review and Deslop as
   * completed when it can still prove they cover the changes since their last recorded run (planReviewCoverage.js),
   * and says which stay unrecorded, and why, otherwise.
   */
  async function recordPasses(context, state, passes) {
    const store = context.runtime.store;
    const coverage = await store.readMetadataValue(context.session.sessionId, COVERAGE_METADATA);
    const session = { ...context.session, metadata: { ...context.session.metadata, [COVERAGE_METADATA]: coverage } };
    let text;
    try {
      const listing = await listSessionPasses(listPasses, session);
      await recordCoveredPasses(store, session, listing, passes, { recordPass });
      text = "Review and Deslop recorded as completed: the plan's Review and Deslop covered every change since their last recorded run, and the plan's Verification passed.";
    } catch (error) {
      text = `Review and Deslop stay unrecorded: ${error.message}`;
    }
    await records.writeNotice(context, state, { messageId: `assistant-plan-review-recorded:${noticeKey(state)}`, text });
  }

  /**
   * After the lock: finished work's automatic save runs last, once the turn has ended; its start notice and short
   * result note join the chat. While a plan in the session (Main chat's or an open temporary chat's) is Checking or
   * Stopped it saves nothing, whatever finished, and the chat says why instead (automaticSaveWait.js). A finished
   * plan's passes its Verification earned are recorded after it.
   * @param {string} sessionId
   * @param {{ context: object, state: object, save?: boolean, passes?: string[] } | null} finished
   */
  async function saveFinished(sessionId, finished) {
    if (!finished) return;
    const { context, state } = finished;
    const waits = finished.save ? await automaticSaveWait(context) : null;
    if (waits) {
      await records.writeNotice(context, state, { messageId: `assistant-plan-save-waits:${noticeKey(state)}`, text: waits.notice });
    } else if (finished.save) {
      await records.writeNotice(context, state, assistantAutoSaveNotice(noticeKey(state)));
      let note;
      try {
        note = await onPlanCompleted(sessionId, { submittedBy: state.submittedBy });
      } catch (error) {
        note = `Automatic save didn't run: ${error.message}`;
      }
      if (note) await records.writeNotice(context, state, { messageId: `assistant-plan-saved:${noticeKey(state)}`, text: note });
    }
    if (finished.passes?.length) {
      // The commit the saved work left, which the plan's Review and Deslop's coverage is proven against.
      await rememberCleanHead(context.runtime.store, context.session).catch(() => {});
      await recordPasses(context, state, finished.passes);
    }
  }

  /**
   * At the end of a turn, a request whose step belongs to a plan that turn ended (it archived the plan, as the person
   * asked, say) ends with it, whatever ended the turn. A plan that can't be read is not taken for ended.
   * @returns {Promise<boolean>} whether the request ended
   */
  async function endedWithPlan(context, state) {
    if (!wasPlanStep(state) || await readWorkPlan(context).catch(() => undefined) !== null) return false;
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
    if (!wasPlanStep(state) || state.status === "working") return;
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
