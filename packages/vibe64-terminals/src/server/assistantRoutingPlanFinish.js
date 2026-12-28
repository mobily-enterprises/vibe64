import { moveRequest, requestInFlight } from "@local/vibe64-runtime/shared/assistantRequestState";
import { workPlanTitleInText } from "../shared/assistantWorkPlan.js";
import { PLAN_STATE_CHANGED, readWorkPlan, manageWorkPlan, queueHead } from "./assistantWorkPlan.js";
import { rememberAfterPlanBase } from "./afterPlanBase.js";
import { assistantAutoSaveNotice } from "@local/vibe64-runtime/shared/assistantFinishing";
import { automaticSaveWait } from "./automaticSaveWait.js";
import { endWithPlan, noticeKey, read, savesAutomatically, wasPlanStep } from "./assistantRoutingRequests.js";
import { masterPassPageNote } from "./masterPassRecord.js";
import { pauseQueue } from "./assistantRoutingPlanQueue.js";
import { PASS_COMMAND, passRunOf } from "./passRequests.js";
import { keepQueueLater, passFinishReport } from "./passLater.js";
import { doNothing } from "@local/vibe64-core/shared/doNothing";

/** @typedef {import("@local/vibe64-core/server/types").PublishSessionChanged} PublishSessionChanged */
/** @typedef {import("./types.js").AssistantRoutingRecords} AssistantRoutingRecords */

// How automatic save's note begins when Save didn't run (sessions' saveAfterCompletedPlan, or its error here).
const SAVE_DIDNT_RUN = "Automatic save didn't run";

/** Without a plan queue (a routing that keeps none), a finished plan starts nothing after it. */
async function startNoQueuedPlan() {
  return { started: false };
}

/** A routing that starts no pass queue's next pass after a finished pass (masterPassNextPass.js). */
async function startNoPassQueueNext() {
  return { started: false };
}

/** A finished pass's chat line: Genesis's record commit, which Save keeps as a commit of its own, or none. */
function passFinishedLine(title, recordCommit) {
  if (!recordCommit) {
    return `${title} finished without a record: Genesis records a pass only for a whole run or a run since its last ` +
      "record, and this run was neither.";
  }
  return `${title} finished: Genesis recorded it in a commit of its own (${String(recordCommit).slice(0, 12)}), which Save ` +
    "keeps as a commit of its own on main.";
}

/**
 * How a plan finishes, decided in one place: its Review and Deslop completes it, and Vibe64 archives it, moves the next
 * plan's base to the session's HEAD and saves the work when Automatically save changes is on. The plan's Review and
 * Deslop never count as Genesis's Review or Deslop pass, and since 26 Dec 2026 (passes come out of plans) an archive
 * records no pass at all. Nothing asks the person anything. A request whose step belongs to the plan ends with it,
 * however the plan ends: finished here, ended by its own turn (endedWithPlan), or archived by the person (planEnded).
 * Once the finished plan is saved (or archived, with Automatically save changes off), the next queued plan starts
 * (startQueuedPlan); a save that didn't run or waited, or a request under way that keeps the next plan from starting,
 * pauses the queue with why.
 * How a pass request finishes, too (finishPass): Genesis's finish writes its record commit, its request ends, its work
 * is saved, and a pass of a Genesis queue then starts the queue's next pass (startPassQueueNext) before any plan.
 * @param {object} dependencies
 * @param {AssistantRoutingRecords} dependencies.records
 * @param {PublishSessionChanged} dependencies.publish
 * @param {(sessionId: string, details: object) => unknown} dependencies.onPlanCompleted Automatically save changes'
 *   save of the finished work, answering with its chat note.
 * @param {{ finish: (context: object, input: { next: false }) => Promise<{ recordCommit: string | null }> }} [dependencies.passRun]
 *   Genesis's pass runs (genesisPassRun.js's adapter); a routing that drives no pass needs none
 * @param {{ warn: Function }} dependencies.logger
 * @param {(sessionId: string, context: object) => Promise<{ started: boolean, busy?: boolean }>} [dependencies.startQueuedPlan]
 *   starts the chat's next queued plan once the lock is free, waiting for it while anything else holds it
 *   (assistantRoutingPlanQueue.js's startAfterFinish); busy: a request of the chat was under way, so nothing started
 * @param {import("./assistantRoutingPlanQueue.js").NoteSender} [dependencies.noteSender] the note to the session a
 *   finished plan was queued from, once its save ended (completedNote)
 * @param {(sessionId: string, finished: { queueId: string, submittedBy: object | null }) => Promise<{ started: boolean }>}
 *   [dependencies.startPassQueueNext] starts the Genesis queue's next pass once a pass of it is finished and saved
 *   (masterPassNextPass.js's startAfterFinish), before the plan queue
 */
function createAssistantRoutingPlanFinish({
  records, publish, onPlanCompleted, passRun, logger, startQueuedPlan = startNoQueuedPlan, noteSender = doNothing,
  startPassQueueNext = startNoPassQueueNext
}) {
  // Where each archived plan another session queued came from, by the request that finished it, until its save ends
  // and that session is told (completedNote).
  const archivedOrigins = new WeakMap();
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
   * The plan's Review and Deslop completed it (`plan`, completed): Vibe64 archives it, moves the next plan's base to the
   * session's HEAD, and saves the finished work when Automatically save changes is on. `saves` false: `state` is the
   * check's own request as it was, which a message has replaced since (E81), so it is never written over the message's.
   */
  async function finishPlan(context, state, plan, { saves = true } = {}) {
    if (!await archiveCompletedPlan(context, state, plan, saves)) return null;
    await rememberAfterPlanBase(context.runtime.store, context.session);
    endWithPlan(state);
    if (saves) await records.save(context, state);
    return { context, state, save: savesAutomatically(context.session.metadata), planFinished: true, planTitle: plan.title };
  }

  /**
   * A pass request's run is reviewed (passRunSteps.js): Genesis finishes it with no next start (`finish --no-next`),
   * which writes the pass's record commit, or none for a run Genesis records nothing for; the chat says which, and the
   * request ends. Its save and its queue's next pass follow after the lock (saveFinished), so the next pass starts after
   * the save. Genesis's refusal (a step missing, a run that changed
   * since its review) or failure finishes nothing: the request ends waiting for the person, with Genesis's words, and the
   * person's next message carries the pass on. `saves` false: `state` is the check's own request as it was, which a
   * message has replaced since (E81), so it is never written over the message's.
   * @param {object} context under the session's lock
   * @param {object} state the pass request
   * @param {{ saves?: boolean, decisions?: string[] }} [options] `decisions`: the pass report's "Decisions taken",
   *   which the finish lists with the run's later items Genesis answers, and its question, a queue's at its end (passLater.js)
   * @returns {Promise<{ context: object, state: object, save: boolean, passFinished: { pass: string, title: string,
   *   recordCommit: string | null, queueId: string | null } } | null>} saveFinished's input, or null when it waits for the person
   */
  async function finishPass(context, state, { saves = true, decisions = [] } = {}) {
    const run = passRunOf(state);
    if (!run) return null;
    let finish;
    try {
      finish = await passRun.finish(context, { next: false });
    } catch (error) {
      const reason = String(error?.message || "Genesis could not finish it.").trim();
      const refused = error?.statusCode === 409 ? "Genesis refused to finish it" : "Genesis could not finish it";
      Object.assign(moveRequest(state, "planEnd"), { awaitingAnswer: true });
      if (saves) await records.save(context, state);
      await records.writeNotice(context, state, {
        messageId: `assistant-pass-finish-refused:${noticeKey(state)}`,
        text: `${run.title} isn't finished: ${refused}: ${reason} Its state: ${PASS_COMMAND} status. Your next message carries it on.`
      });
      return null;
    }
    const recordCommit = finish?.recordCommit || null;
    moveRequest(state, "finish");
    if (saves) await records.save(context, state);
    // A queue's pass lists its later items and decisions and asks nothing: its queue's end asks once (passLater.js).
    const later = finish?.later;
    if (run.queueId) await keepQueueLater(context, { queueId: run.queueId, title: run.title, later, decisions });
    await records.writeNotice(context, state, {
      messageId: `assistant-pass-finished:${noticeKey(state)}`,
      text: [passFinishedLine(run.title, recordCommit), passFinishReport({ later, decisions, ask: !run.queueId })]
        .filter(Boolean).join("\n\n")
    });
    return {
      context,
      state,
      save: savesAutomatically(context.session.metadata),
      passFinished: { pass: run.pass, title: run.title, recordCommit, queueId: run.queueId || null }
    };
  }

  /**
   * After the lock: finished work's automatic save runs last, once the turn has ended; its start notice and short
   * result note join the chat. While a plan in the session (Main chat's or an open temporary chat's) is Checking or
   * Stopped it saves nothing, whatever finished, and the chat says why instead (automaticSaveWait.js). A finished plan
   * (`planFinished`, finishPlan's) is followed by the queue: saved, or not saved because automatic save is off, its next
   * queued plan starts; a save that didn't run, or that waited, pauses the queue with why (followQueue).
   * A finished pass (`passFinished`, finishPass's) is saved the same way, its record commit last, which Save keeps as a
   * commit of its own; then a pass of a Genesis queue starts the queue's next pass (followPassQueue), and the plan queue
   * follows only when none started.
   * @param {string} sessionId
   * @param {{ context: object, state: object, save?: boolean, planFinished?: boolean, planTitle?: string,
   *   passFinished?: { pass: string, title: string, recordCommit: string | null, queueId: string | null } } | null} finished
   */
  async function saveFinished(sessionId, finished) {
    if (!finished) return;
    const { context, state } = finished;
    const waits = finished.save ? await automaticSaveWait(context, passRun ? { passRun } : {}) : null;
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
    if (finished.passFinished && await followPassQueue(sessionId, finished, saving, waits)) return;
    if (finished.planFinished || finished.passFinished) await followQueue(sessionId, finished, saving, waits);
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
   * A finished pass's save ended: a pass of a Genesis queue starts the queue's next pass (startPassQueueNext) only once
   * the save saved it. A save that didn't run, waited, or wasn't asked for (Automatically save changes off) starts
   * nothing, and the chat says why: the pass's work and record commit are not saved, and the next pass would build on
   * them. Never fails the finish.
   * @param {string} sessionId
   * @param {{ context: object, state: object, passFinished: { title: string, queueId: string | null } }} finished
   * @param {{ saved: boolean, note: string }} saving
   * @param {{ plan: string } | null} waits automaticSaveWait's hold, or null
   * @returns {Promise<boolean>} whether the queue's next pass started (or is owed to the request under way)
   */
  async function followPassQueue(sessionId, { context, state, passFinished }, saving, waits) {
    if (!passFinished.queueId) return false;
    const unsaved = saving.saved ? "" : waits ? `automatic save waits for ${waits.plan}`
      : saving.note.startsWith(SAVE_DIDNT_RUN) ? saving.note
        : saving.note || "Automatically save changes is off, so nothing saved it";
    try {
      if (unsaved) {
        await records.writeNotice(context, state, {
          messageId: `assistant-pass-queue-held:${noticeKey(state)}`,
          text: `The pass queue's next pass doesn't start: ${passFinished.title} isn't saved (${unsaved.replace(/[.\s]+$/u, "")}). ` +
            "Save it, then start the queue again from Passes."
        });
        return false;
      }
      const started = await startPassQueueNext(sessionId, { queueId: passFinished.queueId, submittedBy: state.submittedBy || null });
      return started.started || started.owed === true;
    } catch (error) {
      logger.warn({ sessionId, error: error?.message }, "The pass queue's next pass could not start after its pass finished.");
      return false;
    }
  }

  /**
   * What the queue does once a finished plan's save ended: a save that didn't run pauses it with its note, and a save
   * automaticSaveWait held, which saved nothing, pauses it naming the plan it waits for; otherwise its next plan starts.
   * A request of the chat under way then (a turn the person started meanwhile) starts nothing, and nothing would start
   * the queue after it, so the queue pauses saying so: only a completed plan or the person's Resume queue starts it.
   * An empty queue is left as it is, without taking the routing lock. Never fails the finish: a failure is logged.
   * @param {string} sessionId
   * @param {{ context: object, state: object, planTitle?: string, passFinished?: { title: string } }} finished the
   *   finished plan's (finishPlan's), or the finished pass's (finishPass's)
   * @param {{ saved: boolean, note: string }} saving
   * @param {{ plan: string } | null} waits automaticSaveWait's hold, or null
   */
  async function followQueue(sessionId, { context, planTitle, passFinished }, saving, waits) {
    try {
      if (!(await queueHead(context)).size) return;
      const title = planTitle ? workPlanTitleInText(planTitle) : passFinished ? passFinished.title : "the finished plan";
      let reason = waits ? `${title} isn't saved: automatic save waits for ${waits.plan}`
        : saving.note.startsWith(SAVE_DIDNT_RUN) ? saving.note : "";
      if (!reason && (await startQueuedPlan(sessionId, context)).busy) {
        reason = `A turn was running when ${title} was ${saving.saved ? "saved" : passFinished ? "finished" : "archived"}`;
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
   * A Master pass's live page, published as it started (passRunPage.js's passPlanChanged): its link joins the chat of
   * the request that started it, the one being admitted (not saved yet) when one is given, else the session's saved
   * request while that request still drives a Master pass's run.
   * @param {object} context the session's context
   * @param {{ title: string, link: string }} page
   * @param {object | null} [admitted] the request whose start published the page, as it is being admitted
   */
  async function masterPassPageShown(context, page, admitted = null) {
    const state = admitted || await read(context.runtime.store, context.session.sessionId);
    if (!admitted && !passRunOf(state)?.master) return;
    await records.writeNotice(context, state, { messageId: `assistant-master-pass-page:${noticeKey(state)}`, text: masterPassPageNote(page) });
  }

  return Object.freeze({
    masterPassPageShown,
    archiveCompletedPlan,
    finishPlan,
    finishPass,
    saveFinished,
    endedWithPlan,
    planEnded
  });
}

export { createAssistantRoutingPlanFinish };
