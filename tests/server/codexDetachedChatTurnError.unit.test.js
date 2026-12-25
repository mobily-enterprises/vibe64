import assert from "node:assert/strict";
import test from "node:test";
import { AppError } from "@jskit-ai/kernel/server/runtime";

import { CODEX_APP_SERVER_DETACHED_TURN_TIMEOUT_MS } from "../../packages/vibe64-terminals/src/server/codexAssistantCatalog.js";
import { codexDetachedChatTurnError } from "../../packages/vibe64-terminals/src/server/codexScopedConversationPreparation.js";

// The detached-turn fixture (tests/fixtures/codexDetachedConversation.js) runs this function, so every detached-turn
// test reads what a caller of the product gets; here is where that answer is asserted.
const executionProfile = { model: "gpt-test", thinking: "high" };

test("a failed detached turn names the request that failed and keeps the failure's code and status", () => {
  const failure = Object.assign(new Error("The turn crashed."), { code: "turn_crashed", statusCode: 502 });

  const contextual = codexDetachedChatTurnError(failure, { executionProfile, status: "failed" });

  assert.equal(
    contextual.message,
    "The turn crashed.\n\nRequest details: model gpt-test; reasoning effort high; turn status failed."
  );
  assert.equal(contextual.code, "turn_crashed");
  assert.equal(contextual.statusCode, 502);
  assert.equal(contextual.cause, failure);
});

test("request details name only what is known and are never added twice", () => {
  assert.equal(
    codexDetachedChatTurnError(new Error("Stopped."), { executionProfile, status: "interrupted" }).message,
    "Stopped.\n\nRequest details: model gpt-test; reasoning effort high; turn status interrupted."
  );
  // A status that is not a failure is not a detail, and a request without reasoning names no effort.
  assert.equal(
    codexDetachedChatTurnError(new Error("Slow."), {
      executionProfile: { model: "gpt-test", thinking: "high", request: { reasoning: false } },
      status: "completed"
    }).message,
    "Slow.\n\nRequest details: model gpt-test."
  );
  const already = new Error("Failed.\n\nRequest details: model other.");
  assert.equal(codexDetachedChatTurnError(already, { executionProfile, status: "failed" }).message, already.message);
});

test("a refusal keeps its status, code and message code, with the request details in its message", () => {
  const refusal = new AppError(429, "Too many turns.", {
    code: "turn_limit",
    details: { limit: 2 },
    messageCode: "turn_limit.detached",
    messageParams: { limit: 2 }
  });

  const contextual = codexDetachedChatTurnError(refusal, { executionProfile, status: "failed" });

  assert.ok(contextual instanceof AppError);
  assert.equal(contextual.status, 429);
  assert.equal(contextual.code, "turn_limit");
  assert.equal(contextual.messageCode, "turn_limit.detached");
  assert.deepEqual(contextual.messageParams, { limit: 2 });
  assert.deepEqual(contextual.details, { limit: 2 });
  assert.equal(
    contextual.message,
    "Too many turns.\n\nRequest details: model gpt-test; reasoning effort high; turn status failed."
  );
  assert.equal(contextual.cause, refusal);
});

test("a detached chat turn is bounded at three minutes", () => {
  assert.equal(CODEX_APP_SERVER_DETACHED_TURN_TIMEOUT_MS, 180_000);
});

test("a failure that is not a refusal keeps what says whether and how it can be retried", () => {
  const failure = Object.assign(new Error("The session's working folder is closing."), {
    code: "vibe64_session_worktree_unavailable",
    details: { reason: "closing" },
    retryable: false,
    status: 409,
    workdir: "/srv/shop/source"
  });

  const contextual = codexDetachedChatTurnError(failure, { executionProfile, status: "failed" });

  assert.equal(contextual.code, "vibe64_session_worktree_unavailable");
  assert.equal(contextual.retryable, false, "a failure that no retry repairs is not offered again");
  assert.equal(contextual.status, 409);
  assert.deepEqual(contextual.details, { reason: "closing" });
  assert.equal(contextual.workdir, "/srv/shop/source");
  assert.equal(contextual.cause, failure);
});