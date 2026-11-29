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

// Workspace preparation's record of what a successful run prepared, which only the next preparation reads, to skip the
// steps it finds already prepared (packages/vibe64-runtime/src/server/workspaceSetupState.js): its recipe's digest, the
// session's and each connected copy's commit and changes, each step's digests and the managed resources' identity.
// Pages show the preparation's status, step, diagnostic and output.
const SERVER_ONLY_WORKSPACE_SETUP = new Set(["preparedSteps", "preparedTree", "recipeHash", "resourceIdentity"]);
// A listed session's preparation also leaves out its output, up to 32 KB of what its steps printed: a page shows it
// only for the session it shows (its Preparing workspace panel and Fix it with AI task), from that session's own read.
const UNLISTED_WORKSPACE_SETUP = new Set([...SERVER_ONLY_WORKSPACE_SETUP, "transcript"]);

/** The entries of `record` whose names `hidden` does not hold. */
function withoutNames(record, hidden) {
  return Object.fromEntries(Object.entries(record).filter(([name]) => !hidden.has(name)));
}

/**
 * A session without the metadata and workspace preparation values `hiddenSetup` names.
 * @param {object} session
 * @param {Set<string>} hiddenSetup
 */
function shownSession(session, hiddenSetup) {
  return {
    ...session,
    ...(isPlainObject(session.metadata) ? { metadata: withoutNames(session.metadata, SERVER_ONLY_METADATA) } : {}),
    ...(isPlainObject(session.workspaceSetup) ? { workspaceSetup: withoutNames(session.workspaceSetup, hiddenSetup) } : {})
  };
}

/**
 * A listed session as pages and the assistant's tools receive it: its metadata and workspace preparation without the
 * values only the server reads, and its preparation without its output, so every list refresh carries what pages show.
 */
function publicSessionSummary(session = {}) {
  return shownSession(session, UNLISTED_WORKSPACE_SETUP);
}

/**
 * A session as pages and the assistant's tools receive it, without its runs' events or the metadata and workspace
 * preparation only the server reads, so a page's open or reload carries what it shows.
 */
function publicSession(session = {}, extra = {}) {
  return {
    ...shownSession(session, SERVER_ONLY_WORKSPACE_SETUP),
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
