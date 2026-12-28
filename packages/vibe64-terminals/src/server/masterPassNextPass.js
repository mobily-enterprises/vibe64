// A pass queue goes on by itself between its passes (the owner, 24 Dec 2026): "When a pass of a Master pass finishes
// (its ledger all ticked, its fixes proven, its Review and Deslop done, saved and recorded), the Master pass's next pass
// starts by itself, with no message from the person or the operator." Since 26 Dec 2026 (passes come out of plans) the
// queue is Genesis's (pass-contract.md section 6: `queue add`, `queue next`): a Master pass, or several passes ticked
// together, is one queue, and each of its passes is a pass request of its own (passRequests.js). Vibe64 finishes each
// pass with `finish --no-next`, saves it, and only then asks Genesis for the next (assistantRoutingPlanFinish.js
// finishPass and saveFinished), so the next pass starts after the save, as the contract's host side says.
//
// The start is the plan queue's way (assistantRoutingPlanQueue.js): a request of Vibe64's own in Main chat, under the
// lock that follows a turn, acting as the person whose request finished the pass before it, whose first turn is
// Genesis's request for the next pass. A request under way then owes the start to its end, kept in the editor's private
// pass folder (`pass-queue-next.json`, beside Genesis's own state), so a restart keeps it and no AI can write a start
// that acts as someone.
import { readFile, rm } from "node:fs/promises";
import path from "node:path";
import { moveRequest } from "@local/vibe64-runtime/shared/assistantRequestState";
import { assistantRoutingFromMetadata } from "@local/vibe64-runtime/shared/assistantRouting";
import { writeFileAtomic } from "@local/vibe64-core/server/atomicFile";
import { passLedgerDirectory } from "./assistantWorkPlan.js";
import { read } from "./assistantRoutingRequests.js";
import { takeQueueLater } from "./passLater.js";
import { PASS_COMMAND, passRunFrom } from "./passRequests.js";

// The start a request under way owes to its end, in the editor's private pass folder.
const OWED = "pass-queue-next.json";

/** Whether an error is Genesis's refusal (exit 2, a `PASS_…` code), which changes nothing and is never retried. */
const refusedByGenesis = (error) => error?.statusCode === 409 && String(error?.code || "").startsWith("PASS_");

/** An error's words, without a closing stop, to follow a colon. */
const reasonOf = (error) => String(error?.message || "").trim().replace(/[.\s]+$/u, "");

/** The start Main chat owes the queue, or null. @param {object} context */
async function readOwed(context) {
  try {
    const owed = JSON.parse(await readFile(path.join(passLedgerDirectory(context), OWED), "utf8"));
    return typeof owed?.queueId === "string" && owed.queueId ? owed : null;
  } catch (error) {
    if (error.code === "ENOENT" || error instanceof SyntaxError) return null;
    throw error;
  }
}

/**
 * @param {object} dependencies
 * @param {import("./types.js").AssistantRoutingRecords} dependencies.records
 * @param {import("./types.js").AssistantRoutingDelivery} dependencies.delivery
 * @param {{ allowAuto: boolean }} dependencies.routingState only Main chat starts a queue's next pass
 * @param {{ queue: Function, queueNext: Function }} dependencies.passRun Genesis's pass runs (genesisPassRun.js's
 *   adapter): the queue as it stands, and the start of its next item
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
  records, delivery, routingState, passRun, exclusiveAtTurnEnd, requestUnderWay, ownRequest, refusedStep, logger
}) {
  /**
   * The queue's next pass starts now, as a pass request of its own, acting as the person whose request finished the
   * pass before it. Its request is made first, from the queue's first queued item, so a person who may no longer start
   * work here starts nothing in Genesis either; then Genesis starts the item (`queue next`), and the request takes the
   * run it answered (`passRun`, master) and Genesis's request for it as its input. Its first turn, Vibe64's with no
   * message of the person's, sends that request with the pass's own Genesis task, and the chat says which pass started.
   * A queue with nothing left starts nothing and says the queue is done, with what its passes left for later and its
   * one question (passLater.js). Genesis's refusal (an open run, uncommitted changes) starts nothing and says why in
   * Genesis's words; a refused delivery waits as a plan's next turn does (refusedStep).
   * @param {object} context under the lock
   * @param {{ queueId: string, submittedBy: object | null }} owed
   * @returns {Promise<{ started: boolean, done?: boolean, refused?: string }>}
   */
  async function startNow(context, owed) {
    const current = await read(context.runtime.store, context.session.sessionId);
    const notice = (key, text) => records.writeNotice(context, current, { messageId: `assistant-pass-queue:${owed.queueId}:${key}`, text });
    const queue = (await passRun.queue(context))?.queue || null;
    const item = queue?.id === owed.queueId ? queue.items?.find((entry) => entry.state === "queued") : null;
    if (!item) {
      // The queue's end lists what its passes left for later and asks once, as a finished pass's notice (passLater.js).
      const later = await takeQueueLater(context, owed.queueId);
      if (queue?.id === owed.queueId) {
        await records.writeNotice(context, current, {
          messageId: `assistant-pass-finished:queue:${owed.queueId}`,
          text: ["The pass queue is done: every pass in it has finished.", later].filter(Boolean).join("\n\n")
        });
      }
      return { started: false, done: true };
    }
    const mode = assistantRoutingFromMetadata(context.session.metadata)?.mode || "auto";
    let state;
    try {
      state = await ownRequest(context, mode, {
        input: { message: queue.request || "", displayMessage: `Start the queue's next pass: ${item.pass}.`, genesisTask: item.pass },
        task: item.pass,
        reason: "review",
        stage: "implementation",
        planInvolved: false,
        submittedBy: owed.submittedBy
      });
    } catch (error) {
      await notice(`refused:${item.pass}`, `The queue's next pass, ${item.pass}, couldn't start: ${error.message}`);
      return { started: false, refused: error.message };
    }
    let answer;
    try {
      answer = await passRun.queueNext(context);
    } catch (error) {
      if (!refusedByGenesis(error)) throw error;
      await notice(`refused:${item.pass}`, `The queue's next pass, ${item.pass}, couldn't start: Genesis refused it: ${reasonOf(error)}. ` +
        `Its state: ${PASS_COMMAND} status.`);
      return { started: false, refused: error.message };
    }
    const run = passRunFrom(answer, { master: true });
    if (!run) return { started: false, done: true };
    Object.assign(state, {
      task: run.pass,
      passRun: run,
      input: {
        ...state.input,
        message: answer.run.request || queue.request || "",
        genesisTask: run.pass,
        displayMessage: `Start the queue's next pass: ${run.title}.`
      }
    });
    await records.prepareFollowup(context, state, "implementation");
    Object.assign(state.followup, {
      displayMessage: state.input.displayMessage,
      message: `[Vibe64: The pass queue goes on by itself: its last pass is finished and saved, and Genesis started its next ` +
        `pass, ${run.title}. Run it now; its state: ${PASS_COMMAND} status.]\n\n${state.input.message}`
    });
    Object.assign(moveRequest(state, "nextStep"), { delivery: "pending" });
    await records.save(context, state);
    await records.writeNotice(context, state, {
      messageId: `assistant-pass-queue:${owed.queueId}:started:${run.runId}`,
      text: `Starting the queue's next pass: ${run.title}.`
    });
    try {
      await delivery.deliver(context.session.sessionId, { ...context, vibe64User: state.submittedBy }, state, true);
    } catch (error) {
      await refusedStep(context, state, error);
    }
    return { started: true };
  }

  /**
   * Under the lock: a request of the chat under way owes the start to its end (kept in the private pass folder);
   * otherwise the next pass starts now (startNow), and the owed start, if any, is dropped once that has returned. A
   * start that threw (Genesis failing, a save failing) is kept owed, so the next turn end tries it again, and the chat
   * says it did not start; Genesis's refusal is answered, never retried.
   * @param {object} context under the lock
   * @param {{ queueId: string, submittedBy: object | null }} owed
   * @returns {Promise<{ started: boolean, owed?: boolean }>}
   */
  async function startOrOwe(context, owed) {
    const owedPath = path.join(passLedgerDirectory(context), OWED);
    const keepOwed = () => writeFileAtomic(
      owedPath,
      JSON.stringify({ schemaVersion: 1, queueId: owed.queueId, submittedBy: owed.submittedBy, at: new Date().toISOString() }) + "\n",
      { directoryMode: 0o700, fileMode: 0o600 }
    );
    if ((await requestUnderWay(context, await read(context.runtime.store, context.session.sessionId))).busy) {
      await keepOwed();
      return { started: false, owed: true };
    }
    let started;
    try {
      started = await startNow(context, owed);
    } catch (error) {
      logger.warn({ sessionId: context.session.sessionId, error: error?.message }, "The pass queue's next pass could not start.");
      await keepOwed();
      const reason = reasonOf(error);
      await records.writeNotice(context, await read(context.runtime.store, context.session.sessionId), {
        messageId: `assistant-pass-queue-next-failed:${owed.queueId}:${Date.now()}`,
        text: `The pass queue's next pass could not start${reason ? `: ${reason}` : ""}. It is tried again when the next turn ends.`
      });
      return { started: false, owed: true };
    }
    await rm(owedPath, { force: true });
    return started;
  }

  /**
   * A finished pass's save ended (assistantRoutingPlanFinish.js's saveFinished): the queue it ran in starts its next pass,
   * under Main chat's turn-end lock. A temporary chat starts none. Never fails its caller: a failure is logged, and
   * nothing starts.
   * @param {string} sessionId
   * @param {{ queueId: string, submittedBy: object | null }} finished the queue, and whose request the pass was
   * @returns {Promise<{ started: boolean, owed?: boolean }>}
   */
  async function startAfterFinish(sessionId, finished) {
    if (!routingState.allowAuto) return { started: false };
    try {
      return await exclusiveAtTurnEnd(sessionId, {}, (context) => startOrOwe(context, finished));
    } catch (error) {
      logger.warn({ sessionId, error: error?.message }, "The pass queue's next pass could not start after its pass finished.");
      return { started: false };
    }
  }

  /**
   * At the end of each Main chat turn, under its lock: a start the queue is owed starts once no request of the chat is
   * under way (startOrOwe). Cheap: one read of a file that is mostly absent. Never fails its caller.
   * @param {object} context under the lock
   */
  async function owedAtTurnEnd(context) {
    if (!routingState.allowAuto) return;
    try {
      const owed = await readOwed(context);
      if (owed) await startOrOwe(context, owed);
    } catch (error) {
      logger.warn({ sessionId: context.session.sessionId, error: error?.message }, "The pass queue's owed next pass could not start.");
    }
  }

  return Object.freeze({
    owedAtTurnEnd,
    startAfterFinish
  });
}

export { createMasterPassNextPass };
