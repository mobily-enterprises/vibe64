import assert from "node:assert/strict";
import test from "node:test";

import {
  __testables,
  codexAppServerResultDeliveryFailureMessage,
  CODEX_TURN_OUTCOME,
  writeCodexTurnOutcomeNotice
} from "../../packages/vibe64-terminals/src/server/codexTurnOutcomeNotice.js";

const { codexTurnOutcomeNoticeMessage, codexTurnOutcomeNoticeMessageId } = __testables;

test("Codex turn outcome notices distinguish terminal outcomes", () => {
  assert.equal(
    codexTurnOutcomeNoticeMessage(CODEX_TURN_OUTCOME.USER_CANCELLED),
    "Codex was stopped before it finished. Saved file changes remain; send a message to continue."
  );
  assert.match(
    codexTurnOutcomeNoticeMessage(CODEX_TURN_OUTCOME.SERVICE_RESTART),
    /Vibe64 restart/u
  );
  assert.match(
    codexTurnOutcomeNoticeMessage(CODEX_TURN_OUTCOME.PROVIDER_FAILURE),
    /provider failed/u
  );
  assert.match(
    codexTurnOutcomeNoticeMessage(CODEX_TURN_OUTCOME.RESPONSE_DELIVERY_FAILURE),
    /could not recover its final response/u
  );
  assert.match(
    codexTurnOutcomeNoticeMessage(
      CODEX_TURN_OUTCOME.PROVIDER_FAILURE,
      "You've hit your usage limit. Try again tomorrow."
    ),
    /^Codex could not finish: You've hit your usage limit\. Try again tomorrow\. Saved file changes remain\.$/u
  );
  assert.equal(
    codexTurnOutcomeNoticeMessage(
      CODEX_TURN_OUTCOME.PROVIDER_FAILURE,
      "You've hit your usage limit. Try again tomorrow.",
      { usageLimitExceeded: true }
    ),
    "Codex could not finish: You've hit your usage limit. Try again tomorrow. Saved file changes remain. " +
      "[View Codex usage & billing](https://chatgpt.com/codex/settings/usage)"
  );
});

// A provider's detail without end punctuation ran into the next sentence ("…: stream disconnected Saved file changes
// remain."); it ends its own sentence, as the response-delivery failure's detail does.
test("a provider failure's detail ends its own sentence before the saved-changes sentence", () => {
  assert.equal(codexTurnOutcomeNoticeMessage(CODEX_TURN_OUTCOME.PROVIDER_FAILURE, "stream disconnected"),
    "Codex could not finish: stream disconnected. Saved file changes remain.");
  assert.equal(codexTurnOutcomeNoticeMessage("", "Rate limited!"), "Codex could not finish: Rate limited! Saved file changes remain.");
  assert.equal(codexAppServerResultDeliveryFailureMessage({ error: "bad frame" }),
    "Codex completed, but Vibe64 could not process its response: bad frame.");
});

test("Codex turn outcome notice ids are stable per provider thread and turn", () => {
  const first = codexTurnOutcomeNoticeMessageId("thread-1", "turn-1");
  assert.equal(first, codexTurnOutcomeNoticeMessageId("thread-1", "turn-1"));
  assert.notEqual(first, codexTurnOutcomeNoticeMessageId("thread-1", "turn-2"));
  assert.notEqual(first, codexTurnOutcomeNoticeMessageId("thread-2", "turn-1"));
  assert.equal(codexTurnOutcomeNoticeMessageId("", "turn-1"), "");
});

test("Codex turn outcome notices publish only newly persisted entries", async () => {
  const writes = [];
  const published = [];
  const storedTurn = {
    system: {
      text: "Codex was interrupted."
    },
    turnId: "000002"
  };
  const store = {
    async writeConversationSystemMessage(sessionId, message) {
      writes.push({ message, sessionId });
      return writes.length === 1 ? storedTurn : null;
    }
  };
  const input = {
    detail: "Provider quota exhausted.",
    outcome: CODEX_TURN_OUTCOME.SERVICE_RESTART,
    publishSessionChanged: async (...args) => published.push(args),
    sessionId: "session-1",
    store,
    threadId: "thread-1",
    turnId: "turn-1",
    usageLimitExceeded: true
  };

  const first = await writeCodexTurnOutcomeNotice(input);
  const duplicate = await writeCodexTurnOutcomeNotice(input);

  assert.equal(first.written, true);
  assert.equal(duplicate.reason, "already_written");
  assert.equal(writes[0].message.messageId, writes[1].message.messageId);
  assert.match(writes[0].message.text, /Vibe64 restart/u);
  assert.match(writes[0].message.text, /Provider quota exhausted/u);
  assert.match(writes[0].message.text, /chatgpt\.com\/codex\/settings\/usage/u);
  assert.deepEqual(published, [["session-1", {
    payload: {
      conversationLogPatch: {
        turn: storedTurn,
        type: "upsert-turn"
      }
    },
    reason: "codex-turn-outcome"
  }]]);
});

test("known control recovery and unknown interruptions never claim a provider failure", () => {
  assert.match(codexTurnOutcomeNoticeMessage(CODEX_TURN_OUTCOME.CONTROL_RECONFIGURATION), /while Vibe64 restored its controls/u);
  assert.equal(codexTurnOutcomeNoticeMessage(CODEX_TURN_OUTCOME.INTERRUPTED),
    "Codex was interrupted before it finished. Saved file changes remain; send a message to continue.");
  for (const outcome of ["", "unknown-native-cause"]) {
    assert.equal(codexTurnOutcomeNoticeMessage(outcome),
      "Codex could not finish. Saved file changes remain; send a message to continue.");
    assert.doesNotMatch(codexTurnOutcomeNoticeMessage(outcome), /was interrupted/u);
  }
  for (const outcome of ["", "unknown-native-cause", CODEX_TURN_OUTCOME.INTERRUPTED, CODEX_TURN_OUTCOME.CONTROL_RECONFIGURATION]) {
    assert.doesNotMatch(codexTurnOutcomeNoticeMessage(outcome), /provider failed|You stopped|Vibe64 restart/u);
  }
  assert.match(codexTurnOutcomeNoticeMessage(CODEX_TURN_OUTCOME.CONTROL_RECONFIGURATION, "Managed controls changed."),
    /restored its controls.*Details: Managed controls changed\./u);
  assert.match(codexTurnOutcomeNoticeMessage(CODEX_TURN_OUTCOME.PROVIDER_FAILURE), /provider failed/u);
  assert.doesNotMatch(codexTurnOutcomeNoticeMessage(CODEX_TURN_OUTCOME.USER_CANCELLED), /You stopped/u);
  assert.match(codexTurnOutcomeNoticeMessage(CODEX_TURN_OUTCOME.SERVICE_RESTART), /Vibe64 restart/u);
  assert.match(codexTurnOutcomeNoticeMessage(CODEX_TURN_OUTCOME.RESPONSE_DELIVERY_FAILURE), /could not recover its final response/u);
});

// JSKIT gives a Codex turn a Stop ended the outcome of the stop's kind (a person's user_cancelled, the application's or
// its time limit's interrupted, the shutdown's service_restart) and the stop's sentence as its detail. The notice says
// that stop, with who and when as fields the chat words again on the viewer's clock: never "You stopped".
test("a stopped Codex turn's notice names who or what stopped it and when, never you", async () => {
  const at = "2026-12-03T14:03:00.000Z";
  const cases = [
    [CODEX_TURN_OUTCOME.USER_CANCELLED, "Stopped by Ana.", { by: "person", name: "Ana", at },
      "Stopped by Ana at 14:03 UTC. Saved file changes remain; send a message to continue."],
    [CODEX_TURN_OUTCOME.USER_CANCELLED, "Stopped by someone.", { by: "person", at },
      "Stopped by someone at 14:03 UTC. Saved file changes remain; send a message to continue."],
    [CODEX_TURN_OUTCOME.INTERRUPTED, "Stopped by the application.", { by: "application", at },
      "Stopped by the application at 14:03 UTC. Saved file changes remain; send a message to continue."],
    [CODEX_TURN_OUTCOME.INTERRUPTED, "The conversation request exceeded its time limit.", { by: "timeLimit", at },
      "The conversation request exceeded its time limit (at 14:03 UTC). Saved file changes remain; send a message to continue."],
    [CODEX_TURN_OUTCOME.SERVICE_RESTART, "Stopped when the application shut down.", { by: "shutdown", at },
      "Stopped when the application shut down, at 14:03 UTC. Saved file changes remain; send a message to continue."]
  ];
  for (const [outcome, detail, stopped, text] of cases) {
    assert.equal(codexTurnOutcomeNoticeMessage(outcome, detail, { at }), text);
    const writes = [];
    const store = { async writeConversationSystemMessage(sessionId, message) { writes.push(message); return { turnId: "000009" }; } };
    await writeCodexTurnOutcomeNotice({ outcome, detail, store, sessionId: "session-1", threadId: "thread-1", turnId: "turn-1",
      publishSessionChanged: async () => {} });
    const recorded = writes[0].data.vibe64TurnStop;
    assert.deepEqual({ ...recorded, at }, stopped, outcome);
    assert.ok(!Number.isNaN(Date.parse(recorded.at)));
    assert.doesNotMatch(writes[0].text, /You stopped|Details:/u);
  }
  // A time limit or a shutdown is never worded as a person's Stop, nor a person's Stop as an interruption.
  assert.equal(__testables.codexTurnStop(CODEX_TURN_OUTCOME.INTERRUPTED, "Stopped by Ana."), null);
  assert.equal(__testables.codexTurnStop(CODEX_TURN_OUTCOME.USER_CANCELLED, "Stopped when the application shut down."), null);
  // An email is never a name.
  assert.equal(__testables.codexTurnStop(CODEX_TURN_OUTCOME.USER_CANCELLED, "Stopped by ana@example.test."), null);
});
