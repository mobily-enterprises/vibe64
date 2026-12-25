// A Master pass goes on by itself between its passes (the owner, 24 Dec 2026): "When a pass of a Master pass finishes
// (its ledger all ticked, its fixes proven, its Review and Deslop done, saved and recorded), the Master pass's next pass
// starts by itself, with no message from the person or the operator." Live sessions went idle after each pass: once the
// Master pass's own request had ended, the person typed "start the next pass", an ordinary request, so the pass's plan
// completed, was saved and its pass recorded (passLedgerDone.js, sessionPassRecords.js), and nothing started the next
// pass until someone typed it again. Inside the Master pass's own request its next turn already follows a pass plan
// done (assistantRoutingPlanChecks.js's continueMasterPass); this is the start after a pass plan of another request.
//
// Genesis's Master pass run status (`inspect run`, genesis.pass-run.v1) is the Master pass's record of its passes: a
// pass is recorded as the Master pass records it once it is settled there (its seen-through commit, from which Genesis
// records each pass at the Master pass's end), and its next pass is the first still to do. The start is the plan
// queue's way (assistantRoutingPlanQueue.js): a request of Vibe64's own in Main chat, under the lock that follows a
// turn, here the Master pass's own request again, whose first turn names the pass it starts, in the chat too. A request
// under way then owes the start to its end, kept beside the plan (`master-pass-next.json`), so a restart keeps it.
import { readFile, rm } from "node:fs/promises";
import path from "node:path";
import { moveRequest } from "@local/vibe64-runtime/shared/assistantRequestState";
import { assistantRoutingFromMetadata } from "@local/vibe64-runtime/shared/assistantRouting";
import { writeFileAtomic } from "@local/vibe64-core/server/atomicFile";
import { planDirectory } from "./assistantWorkPlan.js";
import { read } from "./assistantRoutingRequests.js";
import { MASTER_PASS_TASK } from "./masterPassRecord.js";

// The run states of a pass the Master pass is still working: nothing starts beside it. A Master pass has no catch-ups
// (the owner, 24 Dec 2026: running it again runs each pass since its own done commit), so the next pass starts once the
// finished one settles; a catch-up an earlier Genesis logged reads as its pass running.
const MID_PASS = Object.freeze(["running", "questions"]);
// The start a request under way owes to its end, beside Main chat's plan.
const OWED = "master-pass-next.json";

/**
 * The pass a running Master pass starts next once the passes a finished plan recorded (`finished`) are done, from
 * Genesis's Master pass run status, or null: the Master pass is not running (none logged, stopped, finished, or waiting
 * for the person), a finished pass is not one of its passes or is not settled there, another pass is still running or
 * asking, or no pass is left to do: the Master pass's own request then goes on to its end, where Genesis's Master pass
 * asks the person once about the whole suite.
 * @param {{ state?: string, request?: string, passes?: { id: string, title?: string, state: string }[] } | null} status
 * @param {string[]} finished the pass ids the finished plan's record names
 * @returns {{ id: string, title: string } | null}
 */
function nextMasterPass(status, finished) {
  if (status?.state !== "running" || !String(status.request || "").trim() || !Array.isArray(status.passes)) return null;
  const ran = status.passes.filter(({ id }) => finished.includes(id));
  if (!ran.length || ran.some(({ state }) => state !== "settled")) return null;
  if (status.passes.some(({ state }) => MID_PASS.includes(state))) return null;
  const next = status.passes.find(({ state }) => state === "to-do");
  return next ? { id: next.id, title: next.title || next.id } : null;
}

/** The start Main chat owes the Master pass, or null. @param {object} context */
async function readOwed(context) {
  try {
    const owed = JSON.parse(await readFile(path.join(planDirectory(context), OWED), "utf8"));
    return Array.isArray(owed?.passes) ? owed : null;
  } catch (error) {
    if (error.code === "ENOENT" || error instanceof SyntaxError) return null;
    throw error;
  }
}

/**
 * @param {object} dependencies
 * @param {import("./types.js").AssistantRoutingRecords} dependencies.records
 * @param {import("./types.js").AssistantRoutingDelivery} dependencies.delivery
 * @param {{ allowAuto: boolean }} dependencies.routingState only Main chat starts a Master pass's next pass
 * @param {(context: object) => Promise<object>} dependencies.inspectRun Genesis's Master pass run status for the
 *   session's source
 * @param {(sessionId: string, options: object, operation: (context: object) => Promise<unknown>) => Promise<any>}
 *   dependencies.exclusiveAtTurnEnd Main chat's lock for what follows a turn
 * @param {(context: object, current: object | null) => Promise<{ busy: boolean }>} dependencies.requestUnderWay the plan
 *   queue's: whether a request of the chat is being prepared, under way or unsettled
 * @param {(context: object, mode: string, fields: object) => Promise<object>} dependencies.ownRequest the plan queue's
 *   request of Vibe64's own
 * @param {(context: object, state: object, error: Error) => Promise<void>} dependencies.refusedStep an automatic step its
 *   delivery refused (assistantRoutingPlanChecks.js)
 * @param {{ warn: Function }} dependencies.logger
 */
function createMasterPassNextPass({
  records, delivery, routingState, inspectRun, exclusiveAtTurnEnd, requestUnderWay, ownRequest, refusedStep, logger
}) {
  /**
   * The Master pass's next pass starts now, as its own request again (task master-pass, Genesis's request of the run),
   * acting as the person whose request finished the pass before it: its first turn, Vibe64's with no message of the
   * person's, says which pass to run, and so does the chat. A person who may no longer start work here, or a delivery
   * refused, starts nothing: the chat says why, and a refused step waits as a plan's next turn does (refusedStep).
   * @param {object} context under the lock
   * @param {{ passes: string[], submittedBy: object | null }} owed
   * @returns {Promise<{ started: boolean }>}
   */
  async function startNow(context, owed) {
    const status = await inspectRun(context);
    const next = nextMasterPass(status, owed.passes);
    if (!next) return { started: false };
    const mode = assistantRoutingFromMetadata(context.session.metadata)?.mode || "auto";
    const current = await read(context.runtime.store, context.session.sessionId);
    const notice = (text) => ({ messageId: `assistant-master-pass-next:${status.startedAt}:${next.id}`, text });
    let state;
    try {
      state = await ownRequest(context, mode, {
        input: { message: status.request, displayMessage: `Start the Master pass's next pass: ${next.title}.`, genesisTask: MASTER_PASS_TASK },
        task: MASTER_PASS_TASK,
        reason: "review",
        stage: "implementation",
        planInvolved: false,
        submittedBy: owed.submittedBy
      });
    } catch (error) {
      await records.writeNotice(context, current, notice(`The Master pass's next pass, ${next.title}, couldn't start: ${error.message}`));
      return { started: false };
    }
    await records.prepareFollowup(context, state, "implementation");
    const finished = status.passes.filter(({ id }) => owed.passes.includes(id)).map(({ title, id }) => title || id).join(", ");
    Object.assign(state.followup, {
      displayMessage: state.input.displayMessage,
      message: `[Vibe64: The Master pass goes on by itself: ${finished} is finished, saved and recorded, and its next pass ` +
        `is ${next.title}. Carry the Master pass on from its ledger, as its prompt says, and run ${next.title} now.]\n\n` +
        `Original request: ${status.request}`
    });
    Object.assign(moveRequest(state, "nextStep"), { delivery: "pending" });
    await records.save(context, state);
    await records.writeNotice(context, state, notice(`Starting the Master pass's next pass: ${next.title}.`));
    try {
      await delivery.deliver(context.session.sessionId, { ...context, vibe64User: state.submittedBy }, state, true);
    } catch (error) {
      await refusedStep(context, state, error);
    }
    return { started: true };
  }

  /**
   * Under the lock: a request of the chat under way owes the start to its end (kept beside the plan); otherwise the next
   * pass starts now, if the Master pass still has one (startNow), and the owed start, if any, is dropped only once that
   * has returned. A start that threw (Genesis's run status unreadable, a save failing) is kept owed, so the next turn end
   * tries it again, and the chat says it did not start.
   * @param {object} context under the lock
   * @param {{ passes: string[], submittedBy: object | null }} owed
   * @returns {Promise<{ started: boolean, owed?: boolean }>}
   */
  async function startOrOwe(context, owed) {
    const owedPath = path.join(planDirectory(context), OWED);
    const keepOwed = () => writeFileAtomic(
      owedPath,
      JSON.stringify({ schemaVersion: 1, passes: owed.passes, submittedBy: owed.submittedBy, at: new Date().toISOString() }) + "\n",
      { fileMode: 0o600 }
    );
    if ((await requestUnderWay(context, await read(context.runtime.store, context.session.sessionId))).busy) {
      await keepOwed();
      return { started: false, owed: true };
    }
    let started;
    try {
      started = await startNow(context, owed);
    } catch (error) {
      logger.warn({ sessionId: context.session.sessionId, error: error?.message }, "The Master pass's next pass could not start.");
      await keepOwed();
      const reason = String(error?.message || "").trim().replace(/[.\s]+$/u, "");
      await records.writeNotice(context, await read(context.runtime.store, context.session.sessionId), {
        messageId: `assistant-master-pass-next-failed:${owed.passes.join(",")}`,
        text: `The Master pass's next pass could not start${reason ? `: ${reason}` : ""}. It is tried again when the next turn ends.`
      });
      return { started: false, owed: true };
    }
    await rm(owedPath, { force: true });
    return started;
  }

  /**
   * A finished plan's save ended (assistantRoutingPlanFinish.js's followQueue): the passes its archive recorded, saved,
   * start the Master pass's next pass, before the plan queue, under Main chat's turn-end lock. A temporary chat starts
   * none. Never fails its caller: a failure is logged, and nothing starts.
   * @param {string} sessionId
   * @param {{ passes: string[], submittedBy: object | null }} finished the passes recorded, and whose request it was
   * @returns {Promise<{ started: boolean, owed?: boolean }>}
   */
  async function startAfterFinish(sessionId, finished) {
    if (!routingState.allowAuto) return { started: false };
    try {
      return await exclusiveAtTurnEnd(sessionId, {}, (context) => startOrOwe(context, finished));
    } catch (error) {
      logger.warn({ sessionId, error: error?.message }, "The Master pass's next pass could not start after its pass finished.");
      return { started: false };
    }
  }

  /**
   * At the end of each Main chat turn, under its lock: a start the Master pass is owed starts once no request of the chat
   * is under way (startOrOwe). Cheap: one read of a file that is mostly absent. Never fails its caller.
   * @param {object} context under the lock
   */
  async function owedAtTurnEnd(context) {
    if (!routingState.allowAuto) return;
    try {
      const owed = await readOwed(context);
      if (owed) await startOrOwe(context, owed);
    } catch (error) {
      logger.warn({ sessionId: context.session.sessionId, error: error?.message }, "The Master pass's owed next pass could not start.");
    }
  }

  return Object.freeze({
    owedAtTurnEnd,
    startAfterFinish
  });
}

export { createMasterPassNextPass, nextMasterPass };
