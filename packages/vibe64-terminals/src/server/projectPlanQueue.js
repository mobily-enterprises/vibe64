// A plan queued in another session of the same project (vibe64-helper plan queue with session): the queue, not a
// message, carries it, so the other session's AI is told nothing and the plan starts there by itself, as one queued
// there would (assistantRoutingPlanQueue.js). Only the person who may start work in that session's main chat queues
// one, and only from their own request; both chats get Vibe64's line of where it stands. The session it came from is
// then told, in a line of Vibe64's, each time that plan starts, completes, pauses, is removed or is archived by hand
// (noteQueuedPlanToSender).
import { randomUUID } from "node:crypto";
import { AppError } from "@jskit-ai/kernel/server/runtime";
import { addressedSession, sessionReceivesMessages } from "./projectMessage.js";
import { queuerOf, refuseQueueingForOthers } from "./assistantRoutingPlanQueue.js";
import { trustedQueueEntry } from "./planQueueQueuers.js";
import { workPlanTitleInText } from "../shared/assistantWorkPlan.js";
import { writeSessionSystemTurn } from "./sessionSystemTurn.js";
import { trimSentenceEnd } from "../shared/turnInterruptionText.js";

/** @typedef {import("@local/vibe64-project/server/types").ProjectService} ProjectService */
/** @typedef {import("@local/vibe64-core/server/types").PublishSessionChanged} PublishSessionChanged */

/** A session as its chat and the plan view name it: its name, else its ID. */
const sessionLabel = (session) => session.sessionName || session.sessionId;

/**
 * One session of the project, read by its ID (never a listing of every session), or null when it can't be read: it is
 * gone, archived away or unavailable.
 * @param {{ getSessionWithoutSource: (sessionId: string) => Promise<object> }} runtime
 * @param {string} sessionId
 */
const sessionById = (runtime, sessionId) => runtime.getSessionWithoutSource(sessionId).catch(() => null);

/**
 * Queues the running turn's plan in another session of its project, addressed by ID or unique name (addressedSession):
 * once the turn may queue a plan at all (its routing's queueingTurn: the person's own request, never another session's
 * message or Colleague's), the person it acts for may still open the project (`authorize`), the session is another
 * active one, and that person may start work in its main chat: its owner's (a member's main-chat messages wait for the
 * owner's approval, and a queued plan starts work without it), or a learner in their own practice project. The plan
 * goes in that session's queue, from this one (`queueInto`, which writes its line there and starts it when nothing is
 * current or building there); this chat gets the same line, prefixed "In <session>: ", which the answer carries for
 * the AI to repeat.
 * @param {{ projectSlug: string, address: string, text: string, sourceSession: string, actor: object | null,
 *   turn: { messageId?: string, turnId?: string } }} input
 * @param {object} dependencies
 * @param {ProjectService} dependencies.project
 * @param {(actor: object | null, projectSlug: string) => Promise<object>} dependencies.authorize the host's project check
 * @param {(projectRecord: object, refusal: () => Error) => void} dependencies.assertOpen refuses, with `refusal()`,
 *   while the project's services are closing
 * @param {PublishSessionChanged} dependencies.publish
 * @param {(sessionId: string, turn: object, options: object) => Promise<{ submittedBy: object | null }>}
 *   dependencies.checkTurn routing's queueingTurn
 * @param {(sessionId: string, entry: object, options: object) => Promise<{ queued: object, line: string }>}
 *   dependencies.queueInto routing's queueFrom
 */
async function queueProjectPlan(input, { project, authorize, assertOpen, publish, checkTurn, queueInto }) {
  const { projectSlug, address, sourceSession } = input;
  if (!address.trim()) {
    throw new AppError(400, "plan queue's session names no session: nothing changed. Pass a session's ID or name, or leave " +
      "session out to queue the plan here.", { code: "vibe64_plan_queue_session_required" });
  }
  const { submittedBy } = await checkTurn(sourceSession, input.turn, { vibe64User: input.actor });
  const actor = await authorize(submittedBy || input.actor, projectSlug);
  return project.runInProjectContext(projectSlug, async () => {
    const projectRecord = await project.readCurrentProject();
    const closed = (state) => new AppError(
      409,
      `${projectSlug} is ${state}, so none of its sessions takes a queued plan: nothing changed.`,
      { code: "vibe64_plan_queue_project_closed", params: { projectSlug } }
    );
    if (projectRecord?.runtime?.open !== true) throw closed("closed");
    assertOpen(projectRecord, () => closed("closing"));
    const runtime = await project.createRuntimeWithoutSource();
    const target = await addressedSession(runtime, projectSlug, address, sourceSession);
    if (target.sessionId === sourceSession) {
      throw new AppError(409, `Not queued: session ${address} names your own session. To queue the plan here, run ` +
        "vibe64-helper plan queue without session.", { code: "vibe64_plan_queue_own_session", params: { projectSlug } });
    }
    const name = sessionLabel(target);
    if (!sessionReceivesMessages(target)) {
      throw new AppError(409, `Not queued: ${name} is not active, so it takes no queued plan. Choose an active session; ` +
        "no other session will be substituted.", { code: "vibe64_plan_queue_session_unavailable", params: { projectSlug } });
    }
    await refuseQueueingForOthers(actor, name, runtime);
    // Only an address that may be a name needs the project's sessions listed (addressedSession); the sender is read by ID.
    const sender = await sessionById(runtime, sourceSession);
    const from = { projectSlug, sessionId: sourceSession, sessionName: sender ? sessionLabel(sender) : sourceSession };
    const { queued, line: targetLine } = await queueInto(target.sessionId, {
      text: input.text,
      queuedBy: queuerOf(actor || submittedBy || input.actor),
      from
    }, { runtime, vibe64User: actor });
    const line = `In ${name}: ${targetLine}`;
    await writeSessionSystemTurn({ project, publish }, {
      projectSlug,
      sessionId: sourceSession,
      messageId: `plan-queued-in:${target.sessionId}:${queued.id}`,
      reason: "plan-queued-in-session",
      vibe64User: actor
    }, (previous) => previous ? null : { text: line });
    return { ok: true, queued: { ...queued, sessionId: target.sessionId, sessionName: name }, line };
  }, { vibe64User: actor });
}

/**
 * The line the session a plan was queued from gets for what became of it in `target`, the session it is in.
 * @param {"started" | "completed" | "paused" | "removed" | "archived"} event
 * @param {string} title the plan's title, as the chat shows it
 * @param {string} target
 * @param {{ saved?: boolean, reason?: string, by?: string }} detail completed: whether it was saved, or why not; paused:
 *   why; removed, archived: who removed or archived it
 */
function senderLine(event, title, target, detail) {
  switch (event) {
    case "started": return `${title} started building in ${target}.`;
    case "completed":
      if (detail.saved) return `${title} was completed and saved in ${target}.`;
      return detail.reason ? `${title} was completed in ${target}, but isn't saved: ${trimSentenceEnd(detail.reason)}.`
        : `${title} was completed and archived in ${target}.`;
    case "paused": return `${title} is paused in ${target}: ${detail.reason || "it waits for the person"}.`;
    case "removed": return `${title} was removed from ${target}'s queue by ${detail.by || "someone"}.`;
    case "archived": return `${title} was archived in ${target} by ${detail.by || "someone"}.`;
    default: return "";
  }
}

/**
 * The note to the session a plan was queued from (routing's noteSender, assistantRoutingPlanQueue.js's NoteSender): a
 * line of Vibe64's in that session's chat, naming the session the plan is in, each time the plan starts there,
 * completes, pauses, is removed from its queue or is archived there by hand. Nothing for a plan queued in its own
 * session. The session told is the one Vibe64's record of the plan's queueing names (planQueueQueuers.js), never the
 * `from` its queue file or the current plan's origin file carries, which any session can write: a plan with no such
 * record tells nobody. A session that is no longer active (closed, closing or archived) has nobody to tell, so it is
 * skipped; a note that can't be written is logged, and never fails the plan's own step.
 * @param {object} dependencies
 * @param {ProjectService} dependencies.project
 * @param {PublishSessionChanged} dependencies.publish
 * @param {{ debug: Function }} dependencies.logger
 * @returns {import("./assistantRoutingPlanQueue.js").NoteSender}
 */
function noteQueuedPlanToSender({ project, publish, logger }) {
  return async (context, entry, event, detail = {}) => {
    const sessionId = context.session.sessionId;
    const from = (await trustedQueueEntry(context, entry).catch(() => null))?.from;
    if (!from?.projectSlug || !from.sessionId || from.sessionId === sessionId) return null;
    const skipped = (why, error) => {
      const fields = { sessionId, senderSessionId: from.sessionId, event, why, error: error?.message };
      logger.debug(fields, "The session a queued plan came from was not told what became of it.");
      return null;
    };
    try {
      return await project.runInProjectContext(from.projectSlug, async () => {
        const runtime = await project.createRuntimeWithoutSource();
        // The two sessions it names, each read by ID: never a listing of every session for one line.
        const [sender, here] = await Promise.all([sessionById(runtime, from.sessionId), sessionById(runtime, sessionId)]);
        if (!sender || !sessionReceivesMessages(sender)) return skipped("it is no longer active");
        const text = senderLine(event, workPlanTitleInText(entry.title), here ? sessionLabel(here) : sessionId, detail);
        // A pause is told each time; the plan starts, completes, is removed and is archived once.
        const messageId = `queued-plan-${event}:${sessionId}:${entry.id}${event === "paused" ? `:${randomUUID()}` : ""}`;
        return writeSessionSystemTurn({ project, publish }, {
          projectSlug: from.projectSlug,
          sessionId: from.sessionId,
          messageId,
          reason: "queued-plan-changed",
          vibe64User: context.vibe64User || null,
          onPublishFailure: (error) => skipped("its open chat was not refreshed", error)
        }, (previous) => previous || !text ? null : { text });
      }, { vibe64User: context.vibe64User || null });
    } catch (error) {
      return skipped("its chat could not be written", error);
    }
  };
}

export { noteQueuedPlanToSender, queueProjectPlan };
