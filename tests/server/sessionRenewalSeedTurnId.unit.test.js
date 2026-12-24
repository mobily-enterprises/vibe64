import assert from "node:assert/strict";
import test from "node:test";

import { __testables, completeClaudeSessionRenewalHandover } from "../../packages/vibe64-terminals/src/server/sessionRenewalReceipts.js";

const { sessionRenewalSeedTurnId } = __testables;

const stored = {
  metadata: {
    agent_renewal_seed_operation_id: "seed-1",
    agent_renewal_seed_thread_id: "successor",
    agent_renewal_seed_turn_id: "turn-1"
  }
};

test("seed turn id reuses only the stored turn of the same operation and thread", () => {
  assert.equal(sessionRenewalSeedTurnId({}, stored, "seed-1", "successor"), "turn-1");
  assert.equal(sessionRenewalSeedTurnId({}, stored, "seed-2", "successor"), "",
    "a retried seed with a new operation starts fresh");
  assert.equal(sessionRenewalSeedTurnId({}, stored, "seed-1", "other-thread"), "",
    "a different successor thread starts fresh");
  assert.equal(sessionRenewalSeedTurnId({}, { metadata: {} }, "seed-1", "successor"), "");
  assert.equal(sessionRenewalSeedTurnId({ expectedTurnId: "explicit" }, stored, "seed-2", "x"), "explicit");
});

const source = Object.freeze({
  authority: "github",
  commit: "a".repeat(40),
  ref: "refs/heads/main",
  repository: "https://github.com/example/project.git"
});

// The generated handover is the person's starting point when it fails its checks: the error keeps it as `rawOutput`,
// which Renew turns into the draft to correct, with the turn that wrote it. Claude's handover once dropped both, so
// the person got the blank template instead, as Codex's never did.
test("a Claude handover that fails its checks keeps the generated text and its turn for the person to correct", async () => {
  const text = [
    "# Session handover", "## Objective", "Finish the project safely.", "## Decisions", "Keep the architecture.",
    "## Saved source", "- Authority: github", "- Repository: https://github.com/example/project.git",
    "- Ref: refs/heads/main", `- Commit: ${"a".repeat(40)}`, "## Touched areas", "The server.",
    "## Unresolved work", "One follow-up remains.", "## Next action", "Implement that follow-up."
  ].join("\n");
  const written = [];
  await assert.rejects(completeClaudeSessionRenewalHandover({
    context: {},
    contextFor: async (context) => context,
    input: { source },
    metadata: async (_context, values) => { written.push(values); },
    prepared: { operationId: "renewal-1" }
  }, { clientMessageId: "client-1", text, threadId: "thread-1", turnId: "turn-1" }), (error) => {
    assert.equal(error.code, "vibe64_session_renewal_handover_invalid");
    assert.equal(error.details.rawOutput, text);
    assert.deepEqual(
      [error.details.clientMessageId, error.details.operationId, error.details.threadId, error.details.turnId],
      ["client-1", "renewal-1", "thread-1", "turn-1"]
    );
    return true;
  });
  assert.deepEqual(written, [], "a refused handover records no hash");
});
