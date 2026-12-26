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

// Session metadata only the server reads, from the store, never a page. Each grows with use or holds a record of its
// own; the server's readers are named beside it.
const SERVER_ONLY_METADATA = new Set([
  // What each AI engine has received of the conversation, a fingerprint for every message, so it grows with the
  // conversation, past a megabyte for a session open for months (vibe64-terminals' mainConversationContext.js).
  "assistant_changeover",
  // A team's main-chat messages waiting for the owner, up to 200 with their texts: pages read them from their own
  // answer, GET .../main-chat-approvals (mainChatApprovals.js).
  "main_chat_approvals",
  // The Preview's launch baseline, every changed server-side file with a digest of its content, which only the
  // restart check reads (vibe64-terminals' launchRestart.js and outputTargetMetadata.js).
  "output_target_restart_baseline",
  // A browser test's restore of the person's Preview after a restart (outputTargetMetadata.js).
  "output_target_preview_restore",
  // Delivery records of held and cancelled messages, up to 50 each, read by the delivery checks (heldMessageRecords.js,
  // vibe64-terminals' assistantRoutingRequests.js).
  "held_agent_messages",
  "assistant_cancelled_messages",
  // The session's connected copies and what recovery saved of them, read by Save, Update, recovery and session status
  // (vibe64-core's projectRepository.js, vibe64-runtime's sessionSourceRecovery.js).
  "connected_copies",
  "connected_copies_recovery",
  // Vibe64's note for the main chat's next message, which the send reads (vibe64-terminals' mainChatNote.js).
  "main_chat_note",
  // Who queued each plan and the session it came from, up to 100 with each queuer's email, which only a plan's start
  // and its notes read (vibe64-terminals' planQueueQueuers.js).
  "plan_queue_queuers"
]);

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

const PASS_RUN_HOLD = (title) => `${title}'s run is open in this session. Its steps keep commit ids that a Save or ` +
  "Update would rewrite, so the AI's Save and Update wait until it finishes";
// What happens at its end: Vibe64 saves its work only when Main chat has Automatically save changes on.
const PASS_RUN_OPEN = (title) => `${PASS_RUN_HOLD(title)}; Vibe64 saves its work then.`;
const PASS_RUN_OPEN_UNSAVED = (title) => `${PASS_RUN_HOLD(title)}. Automatically save changes is off, so nothing saves ` +
  "its work then: the person chooses Save once it finishes.";

/**
 * The AI's own Save and Update (`requestedByAgent`) wait while a pass run is open in the session, as Genesis's status
 * says: they would rewrite the commits its steps are recorded at. The refusal says whether its finish saves the work
 * (the catch-up review, 23 Dec 2026: the Master pass's hold promised a save with Automatically save changes off, when
 * nothing saves then). The person's own Save and Update stay theirs to choose (masterPassRecord.js).
 * @param {(runtime: object, session: object) => Promise<{ title?: string, autoSave?: boolean } | null>} passRunOpen the
 *   pass run open in the session, with whether Main chat saves automatically, or null
 * @param {{ store: object }} runtime
 * @param {object} session the session as its records read now
 * @param {{ requestedByAgent?: boolean }} input the Save or Update asked for
 */
async function refuseDuringPassRun(passRunOpen, runtime, session, input) {
  if (input?.requestedByAgent !== true) return;
  const open = await passRunOpen(runtime, session);
  if (!open) return;
  const title = open.title || "A pass";
  throw vibe64Error(open.autoSave === true ? PASS_RUN_OPEN(title) : PASS_RUN_OPEN_UNSAVED(title), "vibe64_pass_run_open");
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

export {
  publicSession,
  publicSessionSummary,
  refuseDuringPassRun,
  refuseDuringRepositoryAiTask,
  runningRepositoryAiTask,
  sessionResult
};
