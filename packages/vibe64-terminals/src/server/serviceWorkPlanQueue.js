// Main chat's plan queue for the person and for tools: a tool reads it; only the person who may start work in Main chat
// moves, removes or resumes it (the plan view's Queued tab), as a queued plan starts work as the person who queued it.
import { AppError } from "@jskit-ai/kernel/server/runtime";
import { actsAsWorkspaceOwner } from "@local/vibe64-core/server/actionContext";
import { currentProjectRequestContext, currentRequestIsPracticeProject } from "@local/vibe64-core/server/projectRequestContext";
import { workPlanTitleInText } from "../shared/assistantWorkPlan.js";
import { trimSentenceEnd } from "../shared/turnInterruptionText.js";
import { queueList, queueMove, readWorkPlanPage } from "./assistantWorkPlan.js";
import { vibe64Result } from "./terminalShared.js";
import { queueView } from "./workPlanQueue.js";

/** @typedef {import("./types.js").ServiceAssistantContext} ServiceAssistantContext */
/** @typedef {import("./types.js").PublishAgentSessionChanged} PublishAgentSessionChanged */

/**
 * Who changes Main chat's plan queue (Move up, Move down, Remove, Resume queue): the person who may start work in that
 * chat, the workspace owner, or a learner in their own practice project. A member's main-chat messages wait for the
 * owner's approval, and a queued plan starts work without one, so a member reads the queue but never changes it. A
 * request with no person is the owner's only on the standalone editor (actsAsWorkspaceOwner); on a host with people it
 * is nobody's, and refused.
 * @returns {{ vibe64User?: object }} the routing lock's options for them: the person, who a removal names
 */
function queueChanger() {
  const person = currentProjectRequestContext()?.vibe64User || null;
  if (!actsAsWorkspaceOwner(person) && !currentRequestIsPracticeProject()) {
    throw new AppError(403, "Only the workspace owner changes this chat's plan queue: nothing changed.", {
      code: "vibe64_work_plan_queue_owner_only"
    });
  }
  return person ? { vibe64User: person } : {};
}

/**
 * What Resume queue did, in the plan view's words.
 * @param {{ started: boolean, entry?: { title: string }, paused: boolean, reason: string }} resumed
 */
function resumedNotice({ started, entry, paused, reason }) {
  if (started) return `Starting the next queued plan: ${workPlanTitleInText(entry.title)}.`;
  if (paused) return `The queue is still paused: ${trimSentenceEnd(reason)}.`;
  return "The queue runs again: its next plan starts once the current plan is completed.";
}

/**
 * @param {object} dependencies
 * @param {ServiceAssistantContext} dependencies.assistantContext
 * @param {PublishAgentSessionChanged} dependencies.publishAgentSessionChanged
 * @param {{ removeQueued: (sessionId: string, entryId: string, options?: object) =>
 *   Promise<{ ok: true, removed: { id: string, title: string } }>,
 *   resumeQueue: (sessionId: string, options?: object) => Promise<{ ok: true, started: boolean,
 *   entry?: { id: string, title: string }, paused: boolean, reason: string }> }} dependencies.planQueue Main chat's plan
 *   queue at work (assistantRoutingPlanQueue.js): the person's Remove, which tells the session a plan came from, and
 *   Resume queue, which starts its next plan when nothing is building.
 */
function createServiceWorkPlanQueue({ assistantContext, publishAgentSessionChanged, planQueue }) {
  /**
   * Main chat's plan queue for a tool: its plans in order without their text, whether it is paused and why, or, with
   * queueId, one queued plan with its text. Read only.
   * @param {string} sessionId
   * @param {{ queueId?: string }} [input]
   */
  function readSessionWorkPlanQueue(sessionId, input = {}) {
    return vibe64Result(async () => {
      const context = await assistantContext.assistantSessionOptions(sessionId);
      if (input.queueId) return { ok: true, sessionId, ...await readWorkPlanPage(context, { queueId: input.queueId }) };
      return { ok: true, sessionId, queue: queueView(await queueList(context)) };
    });
  }

  /**
   * The person's Move up or Move down of a queued plan in Main chat's queue. One already first (up) or last (down)
   * stays where it is (moved: false).
   * @param {string} sessionId
   * @param {{ entryId: string, direction: "up" | "down" }} input
   */
  function moveSessionQueuedPlan(sessionId, input) {
    return vibe64Result(async () => {
      queueChanger();
      const context = await assistantContext.assistantSessionOptions(sessionId);
      const { moved, ...queue } = await queueMove(context, input.entryId, input.direction);
      if (moved) await publishAgentSessionChanged(sessionId, { reason: "work-plan-changed" });
      return { ok: true, sessionId, moved, queue: queueView(queue) };
    });
  }

  /**
   * The person's Remove of a queued plan, once they confirmed it: it leaves Main chat's queue, and the session it was
   * queued from is told who removed it.
   * @param {string} sessionId
   * @param {{ entryId: string }} input
   */
  function removeSessionQueuedPlan(sessionId, input) {
    return vibe64Result(async () => {
      const { removed } = await planQueue.removeQueued(sessionId, input.entryId, queueChanger());
      return { ok: true, sessionId, removed, notice: `Removed “${workPlanTitleInText(removed.title)}” from the queue.` };
    });
  }

  /**
   * The person's Resume queue: the queue's pause ends and, with nothing building, its first plan starts now, as its
   * queuer. Beside an active plan it only unpauses. Refused, saying why, while a request of the chat is under way.
   * @param {string} sessionId
   */
  function resumeSessionWorkPlanQueue(sessionId) {
    return vibe64Result(async () => {
      const resumed = await planQueue.resumeQueue(sessionId, queueChanger());
      return { ...resumed, sessionId, notice: resumedNotice(resumed) };
    });
  }

  return Object.freeze({
    readSessionWorkPlanQueue,
    moveSessionQueuedPlan,
    removeSessionQueuedPlan,
    resumeSessionWorkPlanQueue
  });
}

export { createServiceWorkPlanQueue };
