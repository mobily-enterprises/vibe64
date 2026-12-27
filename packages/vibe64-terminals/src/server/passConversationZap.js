// A pass never waits for a person at the conversation size limit (F50, 26 Dec 2026): a UX pass on a user project stopped
// with "this AI conversation reached 2 GB… press Zap context" and sat idle for an hour until a person pressed Zap context
// and wrote a brief to carry it on. A session whose Genesis pass run is open (the same status the pass commands read,
// passRequestAdmission.js carriedPassRun) is zapped by Vibe64 itself, at a turn's end and never during one, once its
// conversation reaches CONVERSATION_SIZE_ZAP_BYTES (75% of the limit, F96): the pass's next step is not sent into the full
// conversation (dueBeforeNextStep), and a turn the size watch stopped at the limit ends the same way. The zap is Zap
// context's own (serviceAgentConversations.js zapAgentConversation, its operation id making a retry the same zap), and
// the fresh conversation gets one brief as the pass's next request, carrying the open run on as the person's message
// does: a request of Vibe64's own acting as the person whose request it follows (assistantRoutingPlanQueue.js
// ownRequest, as masterPassNextPass.js and passCheckWake.js start theirs). Its delivery renders the pass's own Genesis
// task, so the fresh conversation reads the pass's procedure as a pass start gives it; the brief adds where the pass got
// (`vibe64-helper pass status`, bounded: STATUS_BYTES) and what the last turn was doing.
//
// Each crossing zaps once: the claim is recorded in the session's store (`pass_conversation_zap`, a trusted record: it
// decides that Vibe64 starts a turn as the person) under its lock before anything is zapped, keyed by the conversation,
// so a second editor serving the session, or one after a restart, never zaps it again; a claim whose editor ended before
// it was carried on is taken over with the same operation id, which only finishes that zap. A person's message comes
// first: one already sent, or waiting for the zap at the size gate (the sessions owner's messageWaiting), carries the
// pass on itself, and no brief follows. Nothing is zapped with no pass run open: the chat keeps today's Zap context
// message. A zap that fails leaves the chat's message as it was, with the reason, for the person's Zap context.
import { randomUUID } from "node:crypto";
import { moveRequest } from "@local/vibe64-runtime/shared/assistantRequestState";
import { assistantRoutingFromMetadata } from "@local/vibe64-runtime/shared/assistantRouting";
import {
  CONVERSATION_SIZE_ZAP_BYTES,
  conversationSizeText,
  passZapCarriedNotice,
  passZapFailedNotice
} from "../shared/conversationZap.js";
import { read } from "./assistantRoutingRequests.js";
import { continuedConversation } from "./nativeConversationRetirement.js";
import { WAITING_NOTE, passCommandText } from "./passLedgerCommands.js";
import { plural } from "./readCoverage/agentCoverageCommand.js";
import { carriedPassRun } from "./passRequestAdmission.js";
import { PASS_COMMAND, passContinueLine } from "./passRequests.js";

const PASS_CONVERSATION_ZAP_KEY = "pass_conversation_zap";
const SCHEMA_VERSION = 1;
// How much of the last turn's own words the brief carries.
const DOING_CHARS = 1500;
// How much of the pass's status the brief quotes (F71, 27 Dec 2026): a whole-app UX pass's status quoted whole, with its
// findings and the files waiting for the person, took the brief past the 64 KiB Genesis composes a prompt from
// (genesis-compiler's requestText, PROMPT_REQUEST_INVALID), so the fresh conversation got the brief as written, without
// the pass's procedure. The status is the one part the AI can read again (`vibe64-helper pass status`): its run and
// ledger lines and its open findings come first, each line cut at LINE_BYTES, and the brief says where the rest is.
const STATUS_BYTES = 16 * 1024;
const LINE_BYTES = 2 * 1024;
// The step a held-back automatic step leaves next (passRunSteps.js heldForZap): the brief's turn only reports the run
// finished, and Vibe64 then runs that step in the fresh conversation.
const NEXT_STEPS = Object.freeze({
  review: "its Review and Deslop of the run's own changes, as Vibe64's own turn",
  check: "its final check"
});

/**
 * A routing that measures no conversation (a temporary chat's, a test's): nothing reaches the limit, so nothing is zapped.
 * @type {{ measure: Function, messageWaiting: Function, zap: Function }}
 */
const NO_CONVERSATION_LIMIT = Object.freeze({
  measure: async () => null,
  messageWaiting: async () => false,
  zap: async () => ({ ok: false, error: "This chat can't zap its conversation." })
});

/** The record as the store keeps it, or null. */
async function readZapRecord(store, sessionId) {
  try {
    const record = JSON.parse(await store.readMetadataValue(sessionId, PASS_CONVERSATION_ZAP_KEY) || "null");
    return record?.schemaVersion === SCHEMA_VERSION && typeof record.conversation === "string" ? record : null;
  } catch {
    return null;
  }
}

/** Changes the record under the session's lock; `change` answers what to keep, or undefined to leave it as it is. */
async function changeZapRecord(store, sessionId, change) {
  let kept;
  await store.mutateSession(sessionId, async () => {
    const next = await change(await readZapRecord(store, sessionId));
    if (next === undefined) return;
    kept = next;
    await store.writeMetadataValue(sessionId, PASS_CONVERSATION_ZAP_KEY, JSON.stringify({ schemaVersion: SCHEMA_VERSION, ...next }));
  }, { changed: () => false });
  return kept;
}

const conversationKey = (conversation) => `${conversation.engineId}-${conversation.conversationId}`;

/** An error's or refusal's words, without a closing stop. */
const reasonOf = (value) => String(value?.error || value?.message || "").trim().replace(/[.\s]+$/u, "");

/**
 * What the last turn was doing, in its own words: the request's reported outcome, else the AI's last words in the chat,
 * bounded.
 * @param {object} context
 * @param {object | null} current the request the turn ran
 */
async function lastWords(context, current) {
  let words = current?.outcome?.explanation || "";
  if (!words) {
    const tail = await context.runtime.store.readConversationTail(context.session.sessionId, { userLimit: 1 }).catch(() => []);
    const messages = (tail || []).flatMap((turn) => turn.messages || []);
    words = messages.findLast((message) => message.role === "assistant" && message.text)?.text || "";
  }
  words = String(words).trim();
  return words.length > DOING_CHARS ? `${words.slice(0, DOING_CHARS)}…` : words;
}

const utf8 = new TextEncoder();
const byteLength = (text) => Buffer.byteLength(text, "utf8");

/** `text` cut to at most `bytes` UTF-8 bytes, whole characters only, marked when cut. */
function cutToBytes(text, bytes) {
  if (byteLength(text) <= bytes) return text;
  const { read } = utf8.encodeInto(text, new Uint8Array(bytes - byteLength("…")));
  return `${text.slice(0, read)}…`;
}

/**
 * The pass's status as `vibe64-helper pass status` prints it, within STATUS_BYTES: whole when it fits, else its run and
 * ledger lines, the files waiting for the person, its open findings, then its other lines while they fit, each cut at
 * LINE_BYTES, in the status's own order, and a last line naming the command that prints the rest.
 * @param {object} status Genesis's status of the run
 */
function boundedStatus(status) {
  const text = passCommandText("status", status);
  if (byteLength(text) <= STATUS_BYTES) return text;
  const lines = text.split("\n").map((line) => cutToBytes(line, LINE_BYTES));
  const rest = (left) => `(The status is cut to fit here: ${left ? `${plural(left, "line")} left out, ` : ""}long lines shortened. ` +
    `Run ${PASS_COMMAND} status for the whole of it.)`;
  let room = STATUS_BYTES - byteLength(rest(lines.length));
  // The run and ledger, then the files waiting for the person (the AI tells them), then the open findings.
  const rank = (line, index) => (index < 2 || line.startsWith("Waiting for the person: ") || line === WAITING_NOTE ? 0
    : /^Finding \d+ \(open\b/u.test(line) ? 1 : 2);
  const order = [...lines.keys()].sort((a, b) => rank(lines[a], a) - rank(lines[b], b) || a - b);
  const kept = new Set();
  for (const index of order) {
    const size = byteLength(lines[index]) + 1;
    if (size > room) continue;
    kept.add(index);
    room -= size;
  }
  const quoted = lines.filter((_, index) => kept.has(index));
  return [...quoted, rest(lines.length - quoted.length)].join("\n");
}

/**
 * The one brief the fresh conversation gets: why it is fresh, where the pass got (its status, as `vibe64-helper pass
 * status` prints it, bounded: boundedStatus), and what the last turn was doing. The pass's procedure comes with it: the
 * request renders the pass's own Genesis task, as its every turn does.
 * @param {{ run: object, status: object }} carried the pass it carries on (carriedPassRun)
 * @param {{ bytes: number, doing: string, next?: string }} facts `next`: the automatic step held back for the fresh
 *   conversation (NEXT_STEPS), which comes once the brief's turn reports the run finished
 */
function zappedPassInput({ run, status }, { bytes, doing, next = "" }) {
  const title = run.title || run.pass;
  const lines = [
    `[Vibe64: This AI conversation reached ${conversationSizeText(bytes)}, so Vibe64 zapped it and this is a fresh one: the ` +
      `chat above is history you can't see. Carry ${title}'s open run on from where it got; never start another run. ` +
      `${passContinueLine(status, run)}`,
    "",
    `${PASS_COMMAND} status:`,
    boundedStatus(status),
    "",
    `What the last turn was doing: ${doing || "it left no words."}`,
    ...(NEXT_STEPS[next] ? ["", `Next step: the run's report of itself finished went through, and Vibe64 runs ${NEXT_STEPS[next]} ` +
      `once you report complete. Read ${PASS_COMMAND} status, check nothing is unread and no finding is open, and report ` +
      "complete; do no other work in this turn."] : [])
  ];
  const displayMessage = `Carry on ${title} in a fresh conversation: this one reached ${conversationSizeText(bytes)}.`;
  return { message: `${lines.join("\n")}]`, displayMessage };
}

/**
 * @param {object} dependencies
 * @param {import("./types.js").AssistantRoutingRecords} dependencies.records
 * @param {import("./types.js").AssistantRoutingDelivery} dependencies.delivery
 * @param {{ allowAuto: boolean }} dependencies.routingState only Main chat runs passes
 * @param {object} dependencies.passRun Genesis's pass runs (genesisPassRun.js's adapter), whose status says which run is open
 * @param {(sessionId: string, options: object, operation: (context: object) => Promise<unknown>) => Promise<any>}
 *   dependencies.exclusiveAtTurnEnd Main chat's lock for what follows a turn
 * @param {(sessionId: string, options: object) => Promise<object>} dependencies.open the chat's context without the lock
 * @param {(context: object, current: object | null) => Promise<{ busy: boolean }>} dependencies.requestUnderWay the plan
 *   queue's: whether a request of the chat is being prepared, under way or unsettled
 * @param {(context: object, mode: string, fields: object) => Promise<object>} dependencies.ownRequest the plan queue's
 *   request of Vibe64's own
 * @param {(context: object, state: object, error: Error) => Promise<void>} dependencies.refusedStep an automatic step its
 *   delivery refused (assistantRoutingPlanChecks.js)
 * @param {{ measure: Function, messageWaiting: Function, zap: Function }} dependencies.conversationLimit the host's
 *   measure of the conversation (the sessions owner's), whether a person's message waits at its size gate, and Zap context
 * @param {import("./types.js").ServerRun} dependencies.serverRun this editor process's run, which each claim names
 * @param {{ warn: Function }} dependencies.logger
 */
function createPassConversationZap({
  records, delivery, routingState, passRun, exclusiveAtTurnEnd, open, requestUnderWay, ownRequest, refusedStep,
  conversationLimit, serverRun, logger
}) {
  /** The conversation the chat continues and its size now, or null when there is none or it is below the zap's size. */
  async function full(session) {
    if (!routingState.allowAuto || conversationLimit === NO_CONVERSATION_LIMIT) return null;
    const conversation = continuedConversation(session);
    if (!conversation) return null;
    const bytes = await conversationLimit.measure(conversation, { fresh: true });
    return bytes >= CONVERSATION_SIZE_ZAP_BYTES ? { conversation, bytes } : null;
  }

  /**
   * Whether a pass request's next step goes to a fresh conversation instead (endOfTurn): its conversation has reached the
   * zap's size, so the step is not sent, the request ends, and the turn's end zaps (claimAtTurnEnd). A measure that fails
   * changes nothing: the step goes, and the size watch still stops a turn at the limit.
   * @param {object} context under the turn-end lock
   */
  async function dueBeforeNextStep(context) {
    try {
      return Boolean(await full(context.session));
    } catch (error) {
      logger.warn({ sessionId: context.session.sessionId, error: error?.message }, "The AI conversation's size could not be read at a pass turn's end.");
      return false;
    }
  }

  /**
   * At the end of each Main chat turn, under its lock: when the conversation has reached the zap's size, no request of
   * the chat is under way and Genesis's status shows a pass run open, the zap is claimed in the session's store, once
   * for the conversation, and answered for its caller to run after the lock (zapClaimed). A claim another editor holds
   * while it runs is left to it; one whose editor ended is taken over with its operation id. Never fails its caller.
   * @param {object} context
   * @returns {Promise<object | null>} the claim
   */
  async function claimAtTurnEnd(context) {
    const sessionId = context.session.sessionId;
    try {
      const reached = await full(context.session);
      if (!reached) return null;
      const store = context.runtime.store;
      const current = await read(store, sessionId);
      if ((await requestUnderWay(context, current)).busy) return null;
      const carried = await carriedPassRun(passRun, context, current, {});
      if (!carried) return null;
      const key = conversationKey(reached.conversation);
      const owned = async (record) => record.serverRunId === serverRun.id || await serverRun.isRunning(record.serverRunId || "");
      let claim = null;
      await changeZapRecord(store, sessionId, async (record) => {
        if (record?.conversation === key && (record.status !== "zapping" || await owned(record))) return undefined;
        claim = {
          conversation: key,
          operationId: record?.conversation === key ? record.operationId : randomUUID(),
          messageId: current?.messageId || "",
          runId: carried.run.runId,
          bytes: reached.bytes,
          submittedBy: current?.submittedBy || null,
          next: current?.zapNext || "",
          serverRunId: serverRun.id,
          status: "zapping",
          at: new Date().toISOString()
        };
        return claim;
      });
      return claim;
    } catch (error) {
      logger.warn({ sessionId, error: error?.message }, "Vibe64 could not decide whether to zap the pass's full AI conversation.");
      return null;
    }
  }

  /** Records how the claim ended, when it is still this claim. */
  const settle = (store, sessionId, claim, fields) => changeZapRecord(store, sessionId, (record) =>
    (record?.operationId === claim.operationId ? { ...record, ...fields } : undefined));

  /**
   * After the turn-end lock: Zap context, as the person whose request the turn ran, then, under the lock again, the
   * brief, unless a person's message came first. A zap that fails says why in the chat, beside its Zap context message,
   * and sends nothing. Never fails its caller.
   * @param {string} sessionId
   * @param {object} claim (claimAtTurnEnd)
   * @param {object} options the turn's routing options
   * @returns {Promise<{ zapped: boolean, carried: boolean }>}
   */
  async function zapClaimed(sessionId, claim, options = {}) {
    let context;
    try {
      context = await open(sessionId, options);
    } catch (error) {
      logger.warn({ sessionId, error: error?.message }, "The pass's full AI conversation could not be zapped.");
      return { zapped: false, carried: false };
    }
    const store = context.runtime.store;
    let zapped;
    try {
      const as = { runtime: context.runtime, vibe64User: claim.submittedBy };
      zapped = await conversationLimit.zap(sessionId, { operationId: claim.operationId }, as);
    } catch (error) {
      zapped = { ok: false, error: error?.message };
    }
    if (zapped?.ok === false || zapped?.zapped !== true) {
      const reason = reasonOf(zapped) || "there was no conversation to zap";
      await settle(store, sessionId, claim, { status: "failed", error: reason }).catch(() => null);
      await records.writeNotice(context, await read(store, sessionId).catch(() => null), {
        messageId: `assistant-pass-zap:${claim.operationId}:failed`,
        text: passZapFailedNotice(reason)
      }).catch(() => null);
      return { zapped: false, carried: false };
    }
    try {
      const carried = await exclusiveAtTurnEnd(sessionId, options, (locked) => carryOn(locked, claim));
      return { zapped: true, carried };
    } catch (error) {
      logger.warn({ sessionId, error: error?.message }, "The pass could not be carried on in its fresh AI conversation.");
      return { zapped: true, carried: false };
    }
  }

  /**
   * Under the turn-end lock, after the zap: the brief, as one request of Vibe64's own carrying the open run on, when no
   * person's message came first (a later request, one under way, or one waiting at the size gate) and the run is still
   * the one claimed. The claim is marked carried before anything is sent, so nothing sends it twice.
   * @returns {Promise<boolean>} whether the brief went
   */
  async function carryOn(context, claim) {
    const store = context.runtime.store;
    const sessionId = context.session.sessionId;
    const current = await read(store, sessionId);
    const personFirst = (current?.messageId || "") !== claim.messageId || (await requestUnderWay(context, current)).busy ||
      await conversationLimit.messageWaiting(sessionId, store);
    const carried = personFirst ? null : await carriedPassRun(passRun, context, current, {});
    if (carried?.run.runId !== claim.runId) {
      await settle(store, sessionId, claim, { status: personFirst ? "person" : "ended" });
      return false;
    }
    const taken = await settle(store, sessionId, claim, { status: "carried" });
    if (!taken || taken.status !== "carried") return false;
    const words = zappedPassInput(carried, { bytes: claim.bytes, doing: await lastWords(context, current), next: claim.next });
    const mode = assistantRoutingFromMetadata(context.session.metadata)?.mode || "auto";
    const notice = (key, text) => records.writeNotice(context, current, { messageId: `assistant-pass-zap:${claim.operationId}:${key}`, text });
    let state;
    try {
      state = await ownRequest(context, mode, {
        input: words,
        task: carried.run.pass,
        passRun: carried.run,
        reason: "review",
        stage: "implementation",
        planInvolved: false,
        reviewsPlan: false,
        review: false,
        submittedBy: claim.submittedBy
      });
    } catch (error) {
      await notice("refused", `Vibe64 zapped the full AI conversation, but couldn't carry ${carried.run.title} on: ${error.message} ` +
        "Send a message to carry it on.");
      return false;
    }
    await records.prepareFollowup(context, state, "implementation");
    Object.assign(state.followup, { displayMessage: words.displayMessage, message: words.message });
    Object.assign(moveRequest(state, "nextStep"), { delivery: "pending" });
    await records.save(context, state);
    await notice("carried", passZapCarriedNotice(carried.run.title, claim.bytes));
    try {
      await delivery.deliver(sessionId, { ...context, vibe64User: state.submittedBy }, state, true);
    } catch (error) {
      await refusedStep(context, state, error);
    }
    return true;
  }

  /**
   * After a restart (the chat's reconcile, which startup recovery runs for a session whose record holds a claim,
   * passZapClaimed): a claim whose editor ended before it was carried on is taken over under the chat's lock, as it was
   * claimed (its operation id, so the zap it may have done is only finished, never done again), and run (zapClaimed).
   * A claim another running editor holds is left to it. Never fails its caller.
   * @param {string} sessionId
   * @param {object} options the reconcile's routing options
   * @returns {Promise<{ zapped: boolean, carried: boolean } | null>}
   */
  async function resumeAfterRestart(sessionId, options = {}) {
    if (!routingState.allowAuto || conversationLimit === NO_CONVERSATION_LIMIT) return null;
    try {
      const unlocked = await open(sessionId, options);
      if ((await readZapRecord(unlocked.runtime.store, sessionId))?.status !== "zapping") return null;
      let claim = null;
      await exclusiveAtTurnEnd(sessionId, options, (context) => changeZapRecord(context.runtime.store, sessionId, async (record) => {
        if (record?.status !== "zapping" || record.serverRunId === serverRun.id || await serverRun.isRunning(record.serverRunId || "")) {
          return undefined;
        }
        claim = { ...record, serverRunId: serverRun.id, at: new Date().toISOString() };
        delete claim.schemaVersion;
        return claim;
      }));
      return claim ? await zapClaimed(sessionId, claim, options) : null;
    } catch (error) {
      logger.warn({ sessionId, error: error?.message }, "The pass's zap left by an earlier editor could not be resumed.");
      return null;
    }
  }

  return Object.freeze({
    claimAtTurnEnd,
    dueBeforeNextStep,
    resumeAfterRestart,
    zapClaimed
  });
}

// A routing that zaps no full conversation (a test's own outcomes) sends every next step and claims nothing.
const NO_PASS_CONVERSATION_ZAP = Object.freeze({
  dueBeforeNextStep: async () => false,
  claimAtTurnEnd: async () => null,
  resumeAfterRestart: async () => null,
  zapClaimed: async () => {}
});

/**
 * Whether the session's record holds a pass's zap claimed but not yet carried on, which the restart's recovery
 * reconciles (serviceTurnRecovery.js), so a zap an editor left half done is finished and the pass carried on.
 * @param {{ metadata?: Record<string, string> }} session
 */
function passZapClaimed(session) {
  try {
    return JSON.parse(session?.metadata?.[PASS_CONVERSATION_ZAP_KEY] || "null")?.status === "zapping";
  } catch {
    return false;
  }
}

export {
  NO_CONVERSATION_LIMIT, NO_PASS_CONVERSATION_ZAP, PASS_CONVERSATION_ZAP_KEY, createPassConversationZap, passZapClaimed, readZapRecord,
  zappedPassInput
};
