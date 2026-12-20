import { workPlanTitleInText } from "../shared/assistantWorkPlan.js";
import { PLAN_STATE_CHANGED, readWorkPlan, manageWorkPlan } from "./assistantWorkPlan.js";
import { rememberAfterPlanBase } from "./afterPlanBase.js";
import { assistantAutoSaveNotice } from "@local/vibe64-runtime/shared/assistantFinishing";
import { automaticSaveWait } from "./automaticSaveWait.js";
import { endWithPlan, noticeKey, read, savesAutomatically, wasPlanStep } from "./assistantRoutingRequests.js";
import { endedMasterPass, MASTER_PASS_TASK, masterPassPageNote, masterPassRecordNote } from "./masterPassRecord.js";
import { vibe64Error } from "@local/vibe64-core/server/core";

/** @typedef {import("@local/vibe64-core/server/types").PublishSessionChanged} PublishSessionChanged */
/** @typedef {import("./types.js").AssistantRoutingRecords} AssistantRoutingRecords */

/**
 * What an archived plan's notice adds about the pass it ran: that Genesis recorded it finished, in a commit of its own
 * that Save keeps, or why it could not; nothing for a plan that ran no pass.
 * @param {{ recorded: string[], commit: string | null, error?: string } | null} finish
 */
function passFinishedNote(finish) {
  if (finish?.error) return ` Genesis could not record the pass it ran as finished: ${finish.error}`;
  if (!finish?.commit) return "";
  return " Pass finished: Genesis recorded it in a commit of its own, and Save keeps the pass's work, ending with that " +
    "record, as a commit of its own on main.";
}

/**
 * How a plan finishes, decided in one place: its Review and Deslop completes it, and Vibe64 archives it, declares
 * finished the pass it ran when it ran one (Genesis records it in a commit of its own), moves the next plan's base to
 * the session's HEAD and saves the work when Automatically save changes is on. The plan's Review and Deslop never count
 * as Genesis's Review or Deslop pass: nothing records either, and their marks move only when the passes themselves run.
 * Nothing asks the person anything. A request whose step belongs to the plan ends with it, however the plan ends:
 * finished here, ended by its own turn (endedWithPlan), or archived by the person (planEnded).
 * @param {object} dependencies
 * @param {AssistantRoutingRecords} dependencies.records
 * @param {PublishSessionChanged} dependencies.publish
 * @param {(sessionId: string, details: object) => unknown} dependencies.onPlanCompleted Automatically save changes'
 *   save of the finished work, answering with its chat note.
 * @param {(context: object, archivedPlan: object) => Promise<{ recorded: string[], commit: string | null,
 *   error?: string } | null>} dependencies.finishPlanPass declares finished the pass the archived plan ran, if any
 * @param {(context: object, masterPass: { messageId: string, request: string }) => Promise<object | null>}
 *   dependencies.finishMasterPass records in its passes what an ended Master pass request did (masterPassRecord.js)
 * @param {{ warn: Function }} dependencies.logger
 */
function createAssistantRoutingPlanFinish({ records, publish, onPlanCompleted, finishPlanPass, finishMasterPass, logger }) {
  // Master pass requests whose record is being made now: one at a time each, however many saves end them.
  const recording = new Set();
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
    // The record commit names the person whose request the plan was, as their Save's commits do.
    const finish = await finishPlanPass({ ...context, vibe64User: state.submittedBy || null }, archived.archivedPlan);
    await records.writeNotice(context, state, {
      messageId: `assistant-plan-archived:${noticeKey(state)}`,
      text: `Completed plan archived: ${workPlanTitleInText(plan.title)}.${passFinishedNote(finish)}\n\n[View plan history](#vibe64-plan-history)`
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
   * The plan's Review and Deslop completed it (`plan`, completed): Vibe64 archives it, moves the next plan's base to the
   * session's HEAD, and saves the finished work when Automatically save changes is on. `saves` false: `state` is the
   * check's own request as it was, which a message has replaced since (E81), so it is never written over the message's.
   */
  async function finishPlan(context, state, plan, { saves = true } = {}) {
    if (!await archiveCompletedPlan(context, state, plan, saves)) return null;
    await rememberAfterPlanBase(context.runtime.store, context.session);
    endWithPlan(state);
    if (saves) await records.save(context, state);
    return { context, state, save: savesAutomatically(context.session.metadata) };
  }

  /**
   * After the lock: finished work's automatic save runs last, once the turn has ended; its start notice and short
   * result note join the chat. While a plan in the session (Main chat's or an open temporary chat's) is Checking or
   * Stopped it saves nothing, whatever finished, and the chat says why instead (automaticSaveWait.js).
   * @param {string} sessionId
   * @param {{ context: object, state: object, save?: boolean } | null} finished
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

  /**
   * An ended Master pass request (endedMasterPass): Genesis records what it did in its passes, once, and the chat says
   * what was recorded, or why not, with Retry when Genesis failed. Never fails its caller; a failure is logged.
   * @returns {Promise<object | null>} the finish, or null when another call is making it
   */
  async function masterPassEnded(context, state) {
    if (!endedMasterPass(state) || recording.has(state.messageId)) return null;
    recording.add(state.messageId);
    try {
      const request = String(state.input?.message || "");
      const finish = await finishMasterPass({ ...context, vibe64User: state.submittedBy || null }, { messageId: state.messageId, request });
      if (finish && !finish.again) {
        await records.writeNotice(context, state, {
          messageId: `assistant-master-pass-recorded:${noticeKey(state)}:${Date.now()}`,
          text: masterPassRecordNote(finish, state)
        });
      }
      return finish;
    } catch (error) {
      logger.warn({ sessionId: context.session.sessionId, error: error?.message }, "An ended Master pass could not be recorded.");
      return null;
    } finally {
      recording.delete(state.messageId);
    }
  }

  /**
   * The person's Retry of an ended Master pass's record that failed: the session's request, as it is now, recorded again.
   * @param {object} context the session's context
   */
  async function retryMasterPassRecord(context) {
    const state = await read(context.runtime.store, context.session.sessionId);
    if (!endedMasterPass(state)) {
      throw vibe64Error("This session's request is no ended Master pass: there is nothing to record.", "vibe64_master_pass_record_none", { status: 409 });
    }
    const finish = await masterPassEnded(context, state);
    if (!finish) throw vibe64Error("The Master pass's record is being made now.", "vibe64_master_pass_record_running", { status: 409 });
    return { ...finish, note: masterPassRecordNote(finish, state) };
  }

  /**
   * A Master pass's live page, published as it started (passRunPage.js's deepRunPlanChanged): its link joins the chat of
   * the session's request while that request is still the Master pass.
   * @param {object} context the session's context
   * @param {{ title: string, link: string }} page
   */
  async function masterPassPageShown(context, page) {
    const state = await read(context.runtime.store, context.session.sessionId);
    if (state?.task !== MASTER_PASS_TASK) return;
    await records.writeNotice(context, state, { messageId: `assistant-master-pass-page:${noticeKey(state)}`, text: masterPassPageNote(page) });
  }

  return Object.freeze({
    masterPassEnded,
    masterPassPageShown,
    retryMasterPassRecord,
    archiveCompletedPlan,
    finishPlan,
    saveFinished,
    endedWithPlan,
    planEnded
  });
}

export { createAssistantRoutingPlanFinish, passFinishedNote };
