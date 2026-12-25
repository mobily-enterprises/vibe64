import { moveRequest, requestInFlight } from "@local/vibe64-runtime/shared/assistantRequestState";
import { workPlanTitleInText } from "../shared/assistantWorkPlan.js";
import { PLAN_STATE_CHANGED, readWorkPlan, manageWorkPlan, queueHead } from "./assistantWorkPlan.js";
import { rememberAfterPlanBase } from "./afterPlanBase.js";
import { assistantAutoSaveNotice } from "@local/vibe64-runtime/shared/assistantFinishing";
import { automaticSaveWait } from "./automaticSaveWait.js";
import { endWithPlan, noticeKey, read, savesAutomatically, wasPlanStep } from "./assistantRoutingRequests.js";
import { endedMasterPass, MASTER_PASS_TASK, masterPassPageNote, masterPassRecordNote, runningMasterPass } from "./masterPassRecord.js";
import { vibe64Error } from "@local/vibe64-core/server/core";
import { pauseQueue } from "./assistantRoutingPlanQueue.js";
import { doNothing } from "@local/vibe64-core/shared/doNothing";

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

// How automatic save's note begins when Save didn't run (sessions' saveAfterCompletedPlan, or its error here).
const SAVE_DIDNT_RUN = "Automatic save didn't run";

/** Without a plan queue (a routing that keeps none), a finished plan starts nothing after it. */
async function startNoQueuedPlan() {
  return { started: false };
}

/** A routing that starts no Master pass's next pass after a pass plan of another request (masterPassNextPass.js). */
async function startNoMasterPassNext() {
  return { started: false };
}

/**
 * How a plan finishes, decided in one place: its Review and Deslop completes it, and Vibe64 archives it, declares
 * finished the pass it ran when it ran one (Genesis records it in a commit of its own), moves the next plan's base to
 * the session's HEAD and saves the work when Automatically save changes is on. The plan's Review and Deslop never count
 * as Genesis's Review or Deslop pass: nothing records either, and their marks move only when the passes themselves run.
 * Nothing asks the person anything. A request whose step belongs to the plan ends with it, however the plan ends:
 * finished here, ended by its own turn (endedWithPlan), or archived by the person (planEnded). Once the finished plan is
 * saved (or archived, with Automatically save changes off), the next queued plan starts (startQueuedPlan); a save that
 * didn't run or waited, or a request under way that keeps the next plan from starting, pauses the queue with why. A
 * pass of a running Master pass, its pass recorded, starts the Master pass's next pass first (startMasterPassNext).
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
 * @param {(sessionId: string, context: object) => Promise<{ started: boolean, busy?: boolean }>} [dependencies.startQueuedPlan]
 *   starts the chat's next queued plan once the lock is free, waiting for it while anything else holds it
 *   (assistantRoutingPlanQueue.js's startAfterFinish); busy: a request of the chat was under way, so nothing started
 * @param {import("./assistantRoutingPlanQueue.js").NoteSender} [dependencies.noteSender] the note to the session a
 *   finished plan was queued from, once its save ended (completedNote)
 * @param {(sessionId: string, finished: { passes: string[], submittedBy: object | null }) => Promise<{ started: boolean }>}
 *   [dependencies.startMasterPassNext] starts the Master pass's next pass once a pass plan of another request is saved
 *   and its pass recorded (masterPassNextPass.js's startAfterFinish), before the queue
 */
function createAssistantRoutingPlanFinish({
  records, publish, onPlanCompleted, finishPlanPass, finishMasterPass, logger, startQueuedPlan = startNoQueuedPlan,
  noteSender = doNothing, startMasterPassNext = startNoMasterPassNext
}) {
  // Master pass requests whose record is being made now: one at a time each, however many saves end them.
  const recording = new Set();
  // Where each archived plan another session queued came from, by the request that finished it, until its save ends
  // and that session is told (completedNote).
  const archivedOrigins = new WeakMap();
  // The record of the pass each archived plan ran, by the request that finished it, until its save ends (followQueue).
  const passFinishes = new WeakMap();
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
      moveRequest(state, "finish");
      state.error = `The work finished, but the plan could not be archived: ${error.message}. Use Plan history recovery after inspecting the saved pair.`;
      if (saves) await records.save(context, state);
      // The plan view shows the completed plan, which stays current, and whatever the archive left.
      await publish(context.session.sessionId, { reason: "work-plan-changed" });
      return false;
    }
    if (archived.archivedPlan?.queuedOrigin) archivedOrigins.set(state, archived.archivedPlan.queuedOrigin);
    // The record commit names the person whose request the plan was, as their Save's commits do. Inside a running
    // Master pass nothing is recorded: Genesis records the Master pass's passes itself at its end.
    const finish = runningMasterPass(state) ? null
      : await finishPlanPass({ ...context, vibe64User: state.submittedBy || null }, archived.archivedPlan);
    if (finish) passFinishes.set(state, finish);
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
   * A pass plan inside a running Master pass is not saved: the Master pass's work is saved at its end. Nor does it end
   * the request, which goes on to the Master pass's next pass (its caller sends that turn) and ends only when Genesis's
   * Master pass reports its end: the request is no longer the plan's.
   */
  async function finishPlan(context, state, plan, { saves = true } = {}) {
    const masterPass = runningMasterPass(state);
    if (!await archiveCompletedPlan(context, state, plan, saves)) return null;
    await rememberAfterPlanBase(context.runtime.store, context.session);
    if (!masterPass) endWithPlan(state);
    else Object.assign(state, { planReview: false, planInvolved: false, workPlan: null, planVerification: undefined });
    if (saves) await records.save(context, state);
    return { context, state, save: !masterPass && savesAutomatically(context.session.metadata), planFinished: true, planTitle: plan.title };
  }

  /**
   * After the lock: finished work's automatic save runs last, once the turn has ended; its start notice and short
   * result note join the chat. While a plan in the session (Main chat's or an open temporary chat's) is Checking or
   * Stopped it saves nothing, whatever finished, and the chat says why instead (automaticSaveWait.js). A finished plan
   * (`planFinished`, finishPlan's) is followed by the queue: saved, or not saved because automatic save is off, its next
   * queued plan starts; a save that didn't run, or that waited, pauses the queue with why (followQueue).
   * An ended Master pass's own save (`masterPass`) never waits for its own pass plan, which its end left waiting; a plan of
   * the person's from before the Master pass still holds it (automaticSaveWait.js). It is followed by the queue as a
   * finished plan is, since a plan queued during it waited behind it (the plan queue's startNext).
   * @param {string} sessionId
   * @param {{ context: object, state: object, save?: boolean, planFinished?: boolean, planTitle?: string, masterPass?: boolean } | null} finished
   */
  async function saveFinished(sessionId, finished) {
    if (!finished) return;
    const { context, state } = finished;
    const waits = finished.save ? await automaticSaveWait(context, { masterPass: finished.masterPass === true ? state : null }) : null;
    let saving = { saved: false, note: "" };
    if (waits) {
      await records.writeNotice(context, state, { messageId: `assistant-plan-save-waits:${noticeKey(state)}`, text: waits.notice });
      saving = { saved: false, note: waits.notice };
    } else if (finished.save) {
      await records.writeNotice(context, state, assistantAutoSaveNotice(noticeKey(state)));
      let note;
      try {
        note = await onPlanCompleted(sessionId, { submittedBy: state.submittedBy });
      } catch (error) {
        note = `${SAVE_DIDNT_RUN}: ${error.message}`;
      }
      if (note) await records.writeNotice(context, state, { messageId: `assistant-plan-saved:${noticeKey(state)}`, text: note });
      saving = { saved: Boolean(note) && !note.startsWith(SAVE_DIDNT_RUN), note: note || "" };
    }
    await completedNote(finished, saving, waits);
    if (finished.planFinished || finished.masterPass === true) await followQueue(sessionId, finished, saving, waits);
  }

  /**
   * A finished plan another session queued tells that session it is done, once its save ended: completed and saved;
   * completed and archived, with Automatically save changes off (or no save to run); or completed but not saved, and
   * why (the save didn't run, or waits for another plan).
   * @param {{ context: object, state: object, save?: boolean }} finished
   * @param {{ saved: boolean, note: string }} saving
   * @param {{ plan: string } | null} waits automaticSaveWait's hold, or null
   */
  async function completedNote({ context, state, save }, saving, waits) {
    const origin = archivedOrigins.get(state);
    if (!origin) return;
    archivedOrigins.delete(state);
    const unsaved = !save || saving.saved ? "" : waits ? `automatic save waits for ${waits.plan}` : saving.note;
    await noteSender(context, origin, "completed", { saved: saving.saved, ...(unsaved ? { reason: unsaved } : {}) });
  }

  /**
   * A finished plan's save ended: the pass its archive recorded starts its Master pass's next pass, when the save ran (or
   * Automatically save changes is off) and Genesis recorded the pass (startMasterPassNext). A save that didn't run or
   * waited, a record that failed, and a plan that ran no pass start nothing.
   * @returns {Promise<boolean>} whether the next pass started
   */
  async function followMasterPass(sessionId, state, saving, waits) {
    const finish = passFinishes.get(state);
    passFinishes.delete(state);
    if (!finish?.recorded?.length || finish.error || waits || saving.note.startsWith(SAVE_DIDNT_RUN)) return false;
    return (await startMasterPassNext(sessionId, { passes: finish.recorded, submittedBy: state.submittedBy || null })).started;
  }

  /**
   * What the queue does once a finished plan's save ended: a save that didn't run pauses it with its note, and a save
   * automaticSaveWait held, which saved nothing, pauses it naming the plan it waits for; otherwise its next plan starts.
   * A request of the chat under way then (a turn the person started meanwhile) starts nothing, and nothing would start
   * the queue after it, so the queue pauses saying so: only a completed plan or the person's Resume queue starts it.
   * An empty queue is left as it is, without taking the routing lock. An ended Master pass (`masterPass`) that was stopped
   * or failed starts nothing: the queue pauses, saying so, as a stopped plan's Stop pauses it. A pass of a Master pass that
   * goes on starts the Master pass's next pass first (followMasterPass), and the queue then waits behind the Master
   * pass. Never fails the finish: a failure is logged.
   * @param {string} sessionId
   * @param {{ context: object, state: object, planTitle?: string, masterPass?: boolean }} finished the finished plan's
   *   (finishPlan's), or the ended Master pass's
   * @param {{ saved: boolean, note: string }} saving
   * @param {{ plan: string } | null} waits automaticSaveWait's hold, or null
   */
  async function followQueue(sessionId, { context, state, planTitle, masterPass }, saving, waits) {
    try {
      if (await followMasterPass(sessionId, state, saving, waits)) return;
      if (!(await queueHead(context)).size) return;
      const title = planTitle ? workPlanTitleInText(planTitle) : masterPass ? "the Master pass" : "the finished plan";
      let reason = masterPass && (state.stopped || state.error) ? "The Master pass ended before it finished"
        : waits ? `${title} isn't saved: automatic save waits for ${waits.plan}`
          : saving.note.startsWith(SAVE_DIDNT_RUN) ? saving.note : "";
      if (!reason && (await startQueuedPlan(sessionId, context)).busy) {
        reason = `A turn was running when ${title} was ${saving.saved ? "saved" : masterPass ? "ended" : "archived"}`;
      }
      if (reason) await pauseQueue(context, reason, publish);
    } catch (error) {
      logger.warn({ sessionId, error: error?.message }, "The next queued plan could not start after the finished plan.");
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
   * The person archived the session's plan, under the session's lock, which the caller holds, with no turn running
   * (serviceAgentConversations.js): a request at one of its steps, stopped or not, ends with it. One Vibe64 still sends
   * or acts on is left to that, which ends it the same way (endedWithPlan); any other request stays as it is.
   * @param {object} context the caller's context under the session's lock
   */
  async function planEnded(context) {
    const state = await read(context.runtime.store, context.session.sessionId);
    if (!wasPlanStep(state) || requestInFlight(state)) return;
    endWithPlan(state);
    await records.save(context, state);
  }

  /**
   * Records an ended Master pass request in its passes (finishMasterPass), one call at a time each, and the chat says
   * what was recorded, or why not. Then the Master pass's work is saved once, as automatic save saves a finished plan's
   * (saveFinished: Update then Save when Save needs it), its pass plans having saved nothing: after the record, whose
   * commit Save keeps, and with the request already saved as ended, so Save's own Master pass refusal no longer applies.
   * A record that failed saves nothing (its Retry records, then saves), and a kept record answered again saves nothing
   * more. A chat line or save that can't be made is logged: the record stands. Fails when the record does.
   * @returns {Promise<{ running: true } | { finish: object | null }>} running: another call is making it now
   */
  async function recordEnded(context, state) {
    if (recording.has(state.messageId)) return { running: true };
    recording.add(state.messageId);
    try {
      const request = String(state.input?.message || "");
      const finish = await finishMasterPass({ ...context, vibe64User: state.submittedBy || null }, { messageId: state.messageId, request });
      if (finish && !finish.again) {
        await records.writeNotice(context, state, {
          messageId: `assistant-master-pass-recorded:${noticeKey(state)}:${Date.now()}`,
          text: masterPassRecordNote(finish, state)
        }).catch((error) => {
          logger.warn({ sessionId: context.session.sessionId, error: error?.message }, "An ended Master pass was recorded, but the chat could not say so.");
        });
        const save = savesAutomatically(context.session.metadata);
        if (!finish.error) {
          await saveFinished(context.session.sessionId, { context, state, save, masterPass: true }).catch((error) => {
            logger.warn({ sessionId: context.session.sessionId, error: error?.message }, "An ended Master pass was recorded, but its save failed.");
          });
        }
      }
      return { finish };
    } finally {
      recording.delete(state.messageId);
    }
  }

  /**
   * An ended Master pass request (endedMasterPass): Genesis records what it did in its passes, once, and the chat says
   * what was recorded, or why not, with Retry when Genesis failed, and its work is saved once (recordEnded). Never fails
   * its caller; a failure is logged.
   * @returns {Promise<object | null>} the finish, or null when another call is making it or it failed
   */
  async function masterPassEnded(context, state) {
    if (!endedMasterPass(state)) return null;
    try {
      return (await recordEnded(context, state)).finish ?? null;
    } catch (error) {
      logger.warn({ sessionId: context.session.sessionId, error: error?.message }, "An ended Master pass could not be recorded.");
      return null;
    }
  }

  /**
   * The person's Retry of an ended Master pass's record that failed: the session's request, as it is now, recorded again.
   * Refused, saying why: while another call makes the record, and when this one fails (never "being made now" then).
   * @param {object} context the session's context
   */
  async function retryMasterPassRecord(context) {
    const state = await read(context.runtime.store, context.session.sessionId);
    if (!endedMasterPass(state)) {
      throw vibe64Error("This session's request is no ended Master pass: there is nothing to record.", "vibe64_master_pass_record_none", { status: 409 });
    }
    let made;
    try {
      made = await recordEnded(context, state);
    } catch (error) {
      // A refusal (its own code, a status below 500) stays that refusal; only an unexpected failure is a fault.
      if (error?.code && Number.isInteger(error.status) && error.status >= 400 && error.status < 500) throw error;
      throw vibe64Error(`The Master pass's record could not be made: ${error?.message || "it failed"}`, "vibe64_master_pass_record_failed", { status: 500 });
    }
    if (made.running) throw vibe64Error("The Master pass's record is being made now.", "vibe64_master_pass_record_running", { status: 409 });
    if (!made.finish) {
      throw vibe64Error("This editor records no Master pass in its passes: there is nothing to record.", "vibe64_master_pass_record_none", { status: 409 });
    }
    return { ...made.finish, note: masterPassRecordNote(made.finish, state) };
  }

  /**
   * A Master pass's live page, published as it started (passRunPage.js's passPlanChanged): its link joins the chat of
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
