import crypto from "node:crypto";
import { normalizeText } from "@jskit-ai/kernel/shared/support/normalize";
import { utcClock } from "../shared/turnInterruptionText.js";
import { turnStopNoticeText } from "../shared/turnStopText.js";

const CODEX_TURN_OUTCOME = Object.freeze({
  PROVIDER_FAILURE: "provider_failure",
  RESPONSE_DELIVERY_FAILURE: "response_delivery_failure",
  SERVICE_RESTART: "service_restart",
  USER_CANCELLED: "user_cancelled",
  CONTROL_RECONFIGURATION: "control_reconfiguration",
  INTERRUPTED: "interrupted"
});

const CODEX_TURN_OUTCOME_MESSAGES = Object.freeze({
  [CODEX_TURN_OUTCOME.PROVIDER_FAILURE]:
    "Codex could not finish because its provider failed. Saved file changes remain; send a message to continue.",
  [CODEX_TURN_OUTCOME.RESPONSE_DELIVERY_FAILURE]:
    "Codex finished, but Vibe64 could not recover its final response. Saved file changes remain; send a message to continue.",
  [CODEX_TURN_OUTCOME.SERVICE_RESTART]:
    "Codex was interrupted by a Vibe64 restart before it could finish. Saved file changes remain; send a message to continue.",
  [CODEX_TURN_OUTCOME.USER_CANCELLED]:
    "Codex was stopped before it finished. Saved file changes remain; send a message to continue.",
  [CODEX_TURN_OUTCOME.CONTROL_RECONFIGURATION]:
    "Codex was interrupted while Vibe64 restored its controls. Saved file changes remain; send a message to continue.",
  [CODEX_TURN_OUTCOME.INTERRUPTED]:
    "Codex was interrupted before it finished. Saved file changes remain; send a message to continue."
});
const CODEX_USAGE_BILLING_LINK =
  "[View Codex usage & billing](https://chatgpt.com/codex/settings/usage)";

const CODEX_APP_SERVER_RESULT_DELIVERY_FAILURE_MESSAGE =
  "Codex app-server finished this turn, but Vibe64 did not receive the assistant result text.";

function codexAppServerResultDeliveryFailureMessage({
  error = ""
} = {}) {
  const normalizedError = normalizeText(error);
  if (!normalizedError) {
    return CODEX_APP_SERVER_RESULT_DELIVERY_FAILURE_MESSAGE;
  }
  const punctuation = [".", "!", "?"].some((character) => normalizedError.endsWith(character)) ? "" : ".";
  return `Codex completed, but Vibe64 could not process its response: ${normalizedError}${punctuation}`;
}

// What JSKIT's stop says (its conversationStop), by the turn outcome it gives that stop's kind: a person's Stop ends the
// turn user_cancelled, the application's or its time limit interrupted, the application's shutdown service_restart. A
// stopped turn's detail is that stop's sentence alone; who and when are the notice's fields (vibe64TurnStop).
const STOP_SENTENCES = Object.freeze({
  [CODEX_TURN_OUTCOME.USER_CANCELLED]: { "Stopped by someone.": { by: "person" } },
  [CODEX_TURN_OUTCOME.INTERRUPTED]: {
    "Stopped by the application.": { by: "application" },
    "The conversation request exceeded its time limit.": { by: "timeLimit" }
  },
  [CODEX_TURN_OUTCOME.SERVICE_RESTART]: { "Stopped when the application shut down.": { by: "shutdown" } }
});

/**
 * The stop a turn's outcome and detail say, with when the notice records it, or null when the turn ended otherwise.
 * @param {string} outcome
 * @param {string} detail
 * @param {string} at
 * @returns {{ by: string, name?: string, at: string } | null}
 */
function codexTurnStop(outcome = "", detail = "", at = new Date().toISOString()) {
  const sentence = normalizeText(detail);
  const known = STOP_SENTENCES[normalizeText(outcome)]?.[sentence];
  if (known) return { ...known, at };
  const named = normalizeText(outcome) === CODEX_TURN_OUTCOME.USER_CANCELLED ? /^Stopped by (.+)\.$/u.exec(sentence) : null;
  return named && !named[1].includes("@") ? { by: "person", name: named[1], at } : null;
}

function codexTurnOutcomeNoticeMessage(outcome = "", detail = "", options = {}) {
  const {
    usageLimitExceeded = false
  } = options;
  const stop = codexTurnStop(outcome, detail, options.at);
  if (stop) return turnStopNoticeText(stop, utcClock);
  const normalizedOutcome = normalizeText(outcome);
  const message = CODEX_TURN_OUTCOME_MESSAGES[normalizedOutcome] ||
    "Codex could not finish. Saved file changes remain; send a message to continue.";
  const normalizedDetail = normalizeText(detail);
  let notice = message;
  if (normalizedDetail) {
    notice = !normalizedOutcome || normalizedOutcome === CODEX_TURN_OUTCOME.PROVIDER_FAILURE
      ? `Codex could not finish: ${normalizedDetail} Saved file changes remain.`
      : `${message} Details: ${normalizedDetail}`;
  }
  return usageLimitExceeded === true
    ? `${notice} ${CODEX_USAGE_BILLING_LINK}`
    : notice;
}

function codexTurnOutcomeNoticeMessageId(threadId = "", turnId = "") {
  const normalizedThreadId = normalizeText(threadId);
  const normalizedTurnId = normalizeText(turnId);
  if (!normalizedThreadId || !normalizedTurnId) {
    return "";
  }
  const digest = crypto.createHash("sha256")
    .update([normalizedThreadId, normalizedTurnId, "turn-outcome"].join("\u0000"))
    .digest("hex");
  return `codex-turn-outcome-${digest}`;
}

async function writeCodexTurnOutcomeNotice({
  detail = "",
  outcome = CODEX_TURN_OUTCOME.PROVIDER_FAILURE,
  publishSessionChanged,
  sessionId = "",
  store,
  threadId = "",
  turnId = "",
  usageLimitExceeded = false
} = {}) {
  const normalizedSessionId = normalizeText(sessionId);
  const messageId = codexTurnOutcomeNoticeMessageId(threadId, turnId);
  if (
    !normalizedSessionId ||
    !messageId ||
    !store
  ) {
    return {
      reason: "unavailable",
      written: false
    };
  }
  // A stop's notice keeps who and when as its fields, which the chat words again on the viewer's own clock.
  const at = new Date().toISOString();
  const stop = codexTurnStop(outcome, detail, at);
  const turn = await store.writeConversationSystemMessage(normalizedSessionId, {
    messageId,
    text: codexTurnOutcomeNoticeMessage(outcome, detail, { usageLimitExceeded, at }),
    ...(stop ? { data: { vibe64TurnStop: stop } } : {})
  });
  if (!turn) {
    return {
      messageId,
      reason: "already_written",
      written: false
    };
  }
  await publishSessionChanged(normalizedSessionId, {
    payload: {
      conversationLogPatch: {
        turn,
        type: "upsert-turn"
      }
    },
    reason: "codex-turn-outcome"
  });
  return {
    messageId,
    reason: "written",
    turn,
    written: true
  };
}

const __testables = Object.freeze({ codexTurnOutcomeNoticeMessage, codexTurnOutcomeNoticeMessageId, codexTurnStop });

export {
  codexAppServerResultDeliveryFailureMessage,
  CODEX_TURN_OUTCOME,
  writeCodexTurnOutcomeNotice,
  __testables
};
