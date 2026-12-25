import { vibe64Error } from "@local/vibe64-core/server/core";

/** @typedef {import("./runtime.js").Vibe64SessionRuntime} Vibe64SessionRuntime */

const VIBE64_AGENT_WRITE_LOCK = "agent-write-mode";
// A session's repository writes (Save, Update, their recoveries, a pull request's creation, the retirement of a Save's
// prepared ref, committed source reads) and what must not run beside them (workspace setup's start, renewal). Taken
// before the agent-write lock, never while holding it: a repository write holds the agent-write lock only for its start
// check, so a message reaches the assistant while a Save pushes.
const VIBE64_SESSION_REPOSITORY_LOCK = "session-repository-write";

const VIBE64_AGENT_WRITE_BUSY_RESULT = Object.freeze({
  code: "vibe64_agent_write_mode_busy",
  error: "Another assistant operation is starting. Try again in a moment.",
  ok: false,
  retryable: true
});

// What a refusal of either lock says is running, by the operation its holder recorded on the lock. A holder not named
// here is "another assistant operation".
const AGENT_WRITE_HOLDERS = new Map([
  ["create-pull-request", "A pull request is being created for this session. Try again when it is ready."],
  ["prepare-agent-session", "The assistant is still reconnecting. Wait until it is ready, then try again."],
  ["prepare-renewal-workspace", "The workspace is being prepared. Try again when it is ready."],
  ["prepare-workspace", "The workspace is being prepared. Try again when it is ready."],
  ["read-session-source", "This session's saved source is being read. Try again in a moment."],
  ["recover-session-save", "An interrupted Save is being recovered. Try again when it finishes."],
  ["recover-session-update", "An interrupted Update is being recovered. Try again when it finishes."],
  ["replace-agent-conversation", "This chat's conversation is being replaced. Try again when the new one is ready."],
  ["repository-write", "This session's repository is being changed. Try again when that finishes."],
  ["retire-native-history", "An old conversation's history is being retired. Try again in a moment."],
  ["retire-session-save", "A finished Save is being tidied up. Try again in a moment."],
  ["save-session-work", "This session is being saved. Try again when Save finishes."],
  ["update-session-work", "This session is being updated. Try again when Update finishes."]
]);

/** The refusal of a lock that `blockingOperation` holds, naming what it is doing when it says. */
function agentWriteBusyResult(blockingOperation = "") {
  const error = AGENT_WRITE_HOLDERS.get(blockingOperation);
  return error
    ? { ...VIBE64_AGENT_WRITE_BUSY_RESULT, error, details: { blockingOperation } }
    : VIBE64_AGENT_WRITE_BUSY_RESULT;
}

/**
 * @param {Vibe64SessionRuntime} runtime
 * @param {string} [sessionId]
 * @param {(context?: object) => Promise<unknown>} operation
 * @param {object} [options]
 */
async function runVibe64AgentWriteExclusive(runtime, sessionId, operation, options = {}) {
  const exclusive = await runtime.store.runSessionExclusive(
    sessionId,
    VIBE64_AGENT_WRITE_LOCK,
    operation,
    { ...options, operation: options.operation || "assistant-operation" }
  );
  return exclusive.acquired ? exclusive : { acquired: false, value: agentWriteBusyResult(exclusive.blockingOperation) };
}

/**
 * @param {Vibe64SessionRuntime} runtime
 * @param {string} [sessionId]
 * @param {(context?: object) => Promise<unknown>} operation
 * @param {object} [options]
 */
async function runVibe64RenewalAgentWriteExclusive(runtime, sessionId, operation, options = {}) {
  const exclusive = await runtime.store.runSessionExclusiveForRenewal(
    sessionId,
    VIBE64_AGENT_WRITE_LOCK,
    operation,
    { ...options, operation: options.operation || "session-renewal" }
  );
  return exclusive.acquired ? exclusive : { acquired: false, value: agentWriteBusyResult(exclusive.blockingOperation) };
}

/**
 * Runs `operation` under the session's repository lock (VIBE64_SESSION_REPOSITORY_LOCK). Busy, it refuses as a busy
 * agent-write lock does (the same retryable code, naming the holder), so every caller that waits and retries on that
 * refusal does the same here.
 * @param {Vibe64SessionRuntime} runtime
 * @param {string} [sessionId]
 * @param {(context?: object) => Promise<unknown>} operation
 * @param {object} [options] runSessionExclusive's: `operation` names the holder, `waitMs` how long to wait;
 *   `renewal` takes it on a session a renewal holds, as runVibe64RenewalAgentWriteExclusive does
 */
async function runVibe64SessionRepositoryExclusive(runtime, sessionId, operation, options = {}) {
  const { renewal = false, ...lockOptions } = options;
  const run = renewal ? runtime.store.runSessionExclusiveForRenewal : runtime.store.runSessionExclusive;
  const exclusive = await run(
    sessionId,
    VIBE64_SESSION_REPOSITORY_LOCK,
    operation,
    { ...lockOptions, operation: lockOptions.operation || "repository-write" }
  );
  return exclusive.acquired ? exclusive : { acquired: false, value: agentWriteBusyResult(exclusive.blockingOperation) };
}

/**
 * Runs `operation` under the session's repository lock and then its agent-write lock, in that order, with the same
 * options for both: for what neither a repository write nor an assistant operation may run beside (a session's
 * archive, a renewal's confirmation and quiescing, workspace setup's start). Answers as runVibe64AgentWriteExclusive
 * does; a busy repository lock refuses the same way, naming its holder.
 * @param {Vibe64SessionRuntime} runtime
 * @param {string} [sessionId]
 * @param {(context?: object) => Promise<unknown>} operation
 * @param {object} [options] `renewal` takes both on a session a renewal holds
 */
async function runVibe64RepositoryAndAgentWriteExclusive(runtime, sessionId, operation, options = {}) {
  const { renewal = false, ...lockOptions } = options;
  const agentWrite = renewal ? runVibe64RenewalAgentWriteExclusive : runVibe64AgentWriteExclusive;
  const underRepository = () => agentWrite(runtime, sessionId, operation, lockOptions);
  const repository = await runVibe64SessionRepositoryExclusive(runtime, sessionId, underRepository, options);
  return repository.acquired ? repository.value : repository;
}

/**
 * A busy agent-write lock refuses the caller with a retryable 409 conflict.
 * HTTP callers show its message; without a status it would be a server error.
 */
function agentWriteBusyError(result = VIBE64_AGENT_WRITE_BUSY_RESULT) {
  const { code, details, error, ok: _ok, retryable: _retryable, ...fields } = { ...VIBE64_AGENT_WRITE_BUSY_RESULT, ...result };
  const message = error || VIBE64_AGENT_WRITE_BUSY_RESULT.error;
  return Object.assign(vibe64Error(message, code, { status: 409, details }), fields, { retryable: true });
}

function throwIfAgentWriteBusy(result) {
  if (result?.ok === false && result.code === VIBE64_AGENT_WRITE_BUSY_RESULT.code) {
    throw agentWriteBusyError(result);
  }
  return result;
}

export {
  agentWriteBusyError,
  runVibe64AgentWriteExclusive,
  runVibe64RenewalAgentWriteExclusive,
  runVibe64RepositoryAndAgentWriteExclusive,
  runVibe64SessionRepositoryExclusive,
  throwIfAgentWriteBusy
};
