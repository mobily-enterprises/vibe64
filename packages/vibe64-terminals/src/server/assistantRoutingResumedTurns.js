// A Main chat turn its engine starts again by itself after its request ended: Claude Code answers a background task's
// notice in the same turn, seconds after that turn finished. The request's end was decided on the turn that finished
// ("the AI ended its turn without reporting", or a reply), so the AI then worked with no request: its plan acts were
// refused ("the turn no longer belonged to a running request"), and a planned restart that cut it resumed nothing,
// since nothing was working (22 Dec 2026, two sessions stuck after a 12:04 UTC update). Such a
// turn is its request's again: the request works on with it, as a steer's own turn makes it (joinSteering), so its
// end is decided as any turn's, its plan acts count and a restart resumes it.

import { logOperationalEvent } from "@local/vibe64-core/server/logging";
import { assistantTaskPurpose } from "@local/vibe64-runtime/shared/assistantExplicitTask";
import { readPlanState } from "./assistantWorkPlan.js";
import { read, wasPlanStep } from "./assistantRoutingRequests.js";

// Each Main turn seen running, so a turn's first report of running after it ended is told from its progress reports.
const RUNNING_TURNS_KEPT = 1000;

/**
 * Whether the plan lets the request take its turn again: no plan, a plan the request isn't a step of, or a plan that
 * waits for the person because its turn ended unfinished. A plan the person paused, one waiting for their answer, and a
 * step of a plan that is gone (completed, archived) stay as they are.
 * @param {object} context
 * @param {object} request
 * @returns {Promise<{ adopt: boolean, plan: object | null }>} plan: the record whose wait goes
 */
async function planAllows(context, request) {
  const plan = await readPlanState(context).catch(() => null);
  const planStep = request.planInvolved === true || wasPlanStep(request);
  if (!plan) return { adopt: !planStep, plan: null };
  if (plan.on === false || plan.waiting?.kind === "question") return { adopt: false, plan: null };
  return { adopt: true, plan: plan.waiting ? plan : null };
}

/**
 * @param {object} dependencies
 * @param {(sessionId: string, options: object, operation: (context: object) => Promise<unknown>) => Promise<unknown>}
 *   dependencies.exclusiveAtTurnEnd the lock what follows a Main chat turn takes
 * @param {{ save: Function, recordPhase: Function }} dependencies.records
 * @param {{ id: string }} dependencies.serverRun
 * @param {import("@jskit-ai/kernel/server/types").RuntimeLogger} dependencies.logger
 */
function createAssistantRoutingResumedTurns({ exclusiveAtTurnEnd, records, serverRun, logger }) {
  const running = new Set();

  /**
   * A Main chat turn's change: a turn that runs again after its request ended takes that request back. Reads nothing
   * for a turn's repeated progress reports, only for its first report of running.
   * @param {string} sessionId
   * @param {{ reason?: string, payload?: { agentRun?: Record<string, any> } }} change
   */
  async function noteTurnChange(sessionId, change = {}) {
    const reason = String(change.reason || "");
    const run = change.payload?.agentRun;
    const turnId = String(run?.providerTurnId || run?.turnId || "");
    if (!turnId || reason.startsWith("temporary-") || !/-turn-(active|idle)$/u.test(reason)) return false;
    const key = `${sessionId}\n${turnId}`;
    if (run.active !== true) {
      running.delete(key);
      return false;
    }
    if (running.has(key)) return false;
    running.add(key);
    if (running.size > RUNNING_TURNS_KEPT) running.delete(running.values().next().value);
    let adopted = false;
    await exclusiveAtTurnEnd(sessionId, {}, async context => {
      const request = await read(context.runtime.store, sessionId);
      if (!request || request.status !== "complete" || !["accepted", "pending"].includes(request.delivery) ||
          request.turnId !== turnId || request.stopped || request.cancelled || request.awaitingAnswer ||
          assistantTaskPurpose(request.task)) return;
      const { adopt, plan } = await planAllows(context, request);
      if (!adopt) return;
      // Its turn's end without a newer report goes on with its step, or keeps the report it made (afterTurn).
      const kept = request.outcome?.turnId === turnId ? { steeredOutcome: request.outcome } : {};
      Object.assign(request, { status: "working", delivery: "accepted", serverRunId: serverRun.id, reportSteered: turnId, ...kept });
      for (const field of ["error", "followup", "awaitingAnswer", "outcome", "recoveryStopped"]) delete request[field];
      // The plan's wait for the person goes: its turn works on it again.
      if (plan) await records.recordPhase(context, plan.phase || "building");
      await records.save(context, request);
      adopted = true;
      logOperationalEvent(logger, "warn", {
        component: "vibe64.assistant_routing",
        event: "vibe64.assistant_routing.turn_resumed_by_engine",
        sessionId,
        messageId: request.messageId,
        turnId
      }, "The AI's engine started its ended turn again by itself; the request works on with it.");
    });
    return adopted;
  }

  return Object.freeze({ noteTurnChange });
}

export {
  createAssistantRoutingResumedTurns
};
