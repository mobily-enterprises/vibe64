import { isPlainObject, vibe64Error } from "@local/vibe64-core/server/core";
import { vibe64Result } from "@local/vibe64-core/server/serverResponses";

/**
 * The session service's result envelope: a thrown error becomes { ok: false }.
 */
function sessionResult(operation, fallbackMessage = "Vibe64 session request failed.") {
  return vibe64Result(operation, {
    fallbackCode: "vibe64_session_request_failed",
    fallbackMessage
  });
}

/** A run as pages and the assistant's tools receive it: its events are the store's journal, which none of them reads. */
function publicAgentRun(run = {}) {
  const { events, ...shown } = run;
  void events;
  return shown;
}

// Session metadata only the server reads, from the store, never a page: assistant_changeover is the record of what
// each AI engine has received of the conversation (packages/vibe64-terminals/src/server/mainConversationContext.js),
// a fingerprint for every message, so it grows with the conversation, past a megabyte for a session open for months.
const SERVER_ONLY_METADATA = new Set(["assistant_changeover"]);

/**
 * A listed session as pages and the assistant's tools receive it: its metadata without the values only the server
 * reads, so every list refresh carries what pages show.
 */
function publicSessionSummary(session = {}) {
  if (!isPlainObject(session.metadata)) return session;
  return {
    ...session,
    metadata: Object.fromEntries(Object.entries(session.metadata).filter(([name]) => !SERVER_ONLY_METADATA.has(name)))
  };
}

/**
 * A session as pages and the assistant's tools receive it, without its runs' events or the metadata only the
 * server reads, so a page's open or reload carries what it shows.
 */
function publicSession(session = {}, extra = {}) {
  return {
    ...publicSessionSummary(session),
    ...(Array.isArray(session.agentRuns) ? { agentRuns: session.agentRuns.map(publicAgentRun) } : {}),
    ...extra,
    ok: true
  };
}

/**
 * An AI task that changes the repository runs its own Update, Save or preparation;
 * nothing else may run one meanwhile. The task's own check names itself.
 * @param {{ store: object }} runtime
 * @param {string} sessionId
 * @param {string} [aiTaskId]
 */
async function refuseDuringRepositoryAiTask(runtime, sessionId, aiTaskId = "") {
  const running = await runningRepositoryAiTask(runtime, sessionId, aiTaskId);
  if (running) throw vibe64Error(running.message, "vibe64_ai_task_active");
}

/**
 * The repository AI task that holds the session's Save and Update, with the reason they wait, or null.
 * @param {{ store: object }} runtime
 * @param {string} sessionId
 * @param {string} [aiTaskId] the task asking, which never holds itself
 * @returns {Promise<{ message: string, title: string } | null>}
 */
async function runningRepositoryAiTask(runtime, sessionId, aiTaskId = "") {
  const conversations = await runtime.store.listSessionConversations(sessionId);
  const running = conversations.find(({ conversationId, task }) => task?.active && task.repository && conversationId !== aiTaskId);
  return running ? { message: `${running.task.title} is still running. Wait for it to finish first.`, title: running.task.title } : null;
}

export { publicSession, publicSessionSummary, refuseDuringRepositoryAiTask, runningRepositoryAiTask, sessionResult };
