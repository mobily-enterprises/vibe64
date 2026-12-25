import assert from "node:assert/strict";
import test from "node:test";
import {
  agentWriteBusyError,
  runVibe64AgentWriteExclusive,
  runVibe64RenewalAgentWriteExclusive,
  throwIfAgentWriteBusy
} from "@local/vibe64-runtime/server/agentWriteLock";

// A store whose agent-write lock a holder of this operation already has.
function busyRuntime(blockingOperation) {
  const busy = async () => ({ acquired: false, blockingOperation });
  return { store: { runSessionExclusive: busy, runSessionExclusiveForRenewal: busy } };
}

const HOLDERS = [
  ["create-pull-request", "A pull request is being created for this session. Try again when it is ready."],
  ["prepare-agent-session", "The assistant is still reconnecting. Wait until it is ready, then try again."],
  ["prepare-renewal-workspace", "The workspace is being prepared. Try again when it is ready."],
  ["prepare-workspace", "The workspace is being prepared. Try again when it is ready."],
  ["read-session-source", "This session's saved source is being read. Try again in a moment."],
  ["recover-session-save", "An interrupted Save is being recovered. Try again when it finishes."],
  ["recover-session-update", "An interrupted Update is being recovered. Try again when it finishes."],
  // 25 Dec 2026: a message refused behind these three said only "Another assistant operation is starting".
  ["replace-agent-conversation", "This chat's conversation is being replaced. Try again when the new one is ready."],
  ["repository-write", "This session's repository is being changed. Try again when that finishes."],
  ["retire-native-history", "An old conversation's history is being retired. Try again in a moment."],
  ["retire-session-save", "A finished Save is being tidied up. Try again in a moment."],
  ["save-session-work", "This session is being saved. Try again when Save finishes."],
  ["update-session-work", "This session is being updated. Try again when Update finishes."]
];

test("a busy agent-write lock tells the person what its holder is doing, and a retryable 409 reaches HTTP callers", async () => {
  for (const [holder, message] of HOLDERS) {
    for (const run of [runVibe64AgentWriteExclusive, runVibe64RenewalAgentWriteExclusive]) {
      const { acquired, value } = await run(busyRuntime(holder), "session-1", async () => "never");
      assert.equal(acquired, false);
      assert.equal(value.ok, false);
      assert.equal(value.code, "vibe64_agent_write_mode_busy");
      assert.equal(value.retryable, true);
      assert.equal(value.error, message, holder);
      assert.deepEqual(value.details, { blockingOperation: holder });

      assert.throws(() => throwIfAgentWriteBusy(value), (error) => {
        assert.equal(error.message, message);
        assert.equal(error.code, "vibe64_agent_write_mode_busy");
        assert.equal(error.status, 409);
        assert.equal(error.retryable, true);
        assert.deepEqual(error.details, { blockingOperation: holder });
        return true;
      });
    }
  }
});

test("a busy agent-write lock held by an unnamed operation gets the generic message and no holder details", async () => {
  for (const holder of ["something-new", ""]) {
    const { value } = await runVibe64AgentWriteExclusive(busyRuntime(holder), "session-1", async () => "never");
    assert.equal(value.error, "Another assistant operation is starting. Try again in a moment.");
    assert.equal(value.details, undefined);
    assert.equal(value.code, "vibe64_agent_write_mode_busy");
    assert.equal(value.retryable, true);
    assert.throws(() => throwIfAgentWriteBusy(value), (error) => error.status === 409 && error.retryable === true);
  }
});

test("agentWriteBusyError is a retryable 409 with the busy code, whatever it is given", () => {
  const defaulted = agentWriteBusyError();
  assert.equal(defaulted.status, 409);
  assert.equal(defaulted.retryable, true);
  assert.equal(defaulted.code, "vibe64_agent_write_mode_busy");
  assert.equal(defaulted.message, "Another assistant operation is starting. Try again in a moment.");

  const extra = agentWriteBusyError({ code: "vibe64_agent_write_mode_busy", error: "Held.", ok: false, retryable: false, note: "kept" });
  assert.equal(extra.message, "Held.");
  assert.equal(extra.status, 409);
  assert.equal(extra.retryable, true);
  assert.equal(extra.note, "kept");
});

test("a result that is not the busy refusal passes through throwIfAgentWriteBusy untouched", () => {
  const ok = { ok: true };
  assert.equal(throwIfAgentWriteBusy(ok), ok);
  const other = { ok: false, code: "something_else" };
  assert.equal(throwIfAgentWriteBusy(other), other);
});
