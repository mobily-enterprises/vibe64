// A session's trusted records: the values of its metadata the editor trusts to pick a person (whose GitHub sign-in, Git
// name and role a command takes), a credential, a permission or an approval. Every session's AI, its commands and its
// Preview run as the editor's own account, so whatever the editor keeps in a session's own folder below the state root
// (projects/<key>/sessions/active/<id>/metadata/) any of them can rewrite, and until 3 Dec 2026 these records were
// kept there: an AI could name another person of the workspace as the session's GitHub actor and push with their sign-in.
// They are kept since in the editor's private state, which every execution, agent and Preview has hidden
// (Execution's editorPrivateState.js), below the project's private folder (privateStores.js's privateProjectRoot), one
// file per record as the session's metadata folder keeps the rest:
//
//   <state root>/editor-private/projects/<key>/sessions/<session id>/<name>
//
// The session store reads and writes these names there alone, for an open, closing or archived session alike, and
// never reads one from the session's own folder, whatever a session leaves there (Runtime's sessionStoreLayout.js,
// metadataFilePath). A project's archive keeps them with its other private state, and deleting the project deletes
// them. 20261203-trusted-records moves the values earlier editors kept in each open or closing session's
// metadata folder here, by rename (privateStores.js, moveTrustedRecords); a session archived before it keeps
// its old copy inside its archive, which nothing reads, and its next speaker records them again. So does a session
// that came without them (restored from such an archive, or copied without its private records): it opens with no AI
// started, and its first Main chat message chooses the AI a new session would, for its own chat mode and the
// workspace's routing, and records it (Terminals' assistantRoutingAdmission.js, through Sessions' resolveSessionStart).
//
// Two kinds of store keep them in the session's own folder still: one whose runtime root has no private state (not
// below a state root's projects folder: a test's, a fixture's; a managed host's projects all are), and the upgrades
// ordered before that move, which run on state that kept them there (inTrustedRecordsFormerPlace, which the upgrade
// command wraps them in, as it keeps their backups where their time kept them).
//
// Each temporary chat's and AI task's record is a trusted record too, kept beside them as conversations/<id>.json
// (trustedConversationRecordPath): it carries the chat's own routing request and goal, and the AI task's startedBy,
// the person its Save, Update and setup run as.
//
// So are a session's passes' ledgers (Terminals' passLedger.js), which a pass's plan completes only once they are
// through: plans/passes/ here, and a chat's in conversations/<id>/plans/passes/ (trustedConversationFolder).
// 20261225-pass-ledgers-private moved those an earlier release kept beside the session's plan.
//
// A record joins by adding its name here: the store then keeps it in the private state, and the store's ordinary
// readMetadataValue, writeMetadataValue and deleteMetadataValue reach it there. A record with values on hosts already
// also needs an upgrade that moves them, as this one does.

import path from "node:path";
import { privateProjectRoot, privateStatePath } from "./privateStores.js";

/** Who a session's GitHub and Git commands run as (Terminals' sessionGitCommandActor.js): the person who last spoke. */
const SESSION_GIT_COMMAND_ACTOR_RECORDS = Object.freeze([
  "session_git_command_actor_reason",
  "session_git_command_actor_scope",
  "session_git_command_actor_session_id",
  "session_git_command_actor_source_root",
  "session_git_command_actor_thread_id",
  "session_git_command_actor_updated_at",
  "session_git_command_actor_user_key",
  "session_git_command_actor_workdir"
]);

/**
 * Every trusted record's name.
 * - session_git_command_actor_*: whose GitHub sign-in, tool home and Git name the session's commands take;
 * - assistant_routing_request, assistant_routing_goal: the routed request and the pinned goal, whose submittedBy is the
 *   person every follow-up delivery, Save and cross-project command of the request acts as, with their role;
 * - assistant_selection, codex_routing_home_provider: the session's AI, and the provider whose key and tool home its
 *   Codex takes;
 * - assistant_goal_intent: a held or continuing goal, whose actor (a person and their role) the goal resumes as;
 * - created_by: the person who made the session, whose GitHub sign-in prepares its connected copies when nobody else
 *   started that preparation, and who is then recorded as its Git actor;
 * - git_identity: the Git name and email a session's Save commits as, before the person's own;
 * - opencode_turn_people: the person behind each recent OpenCode turn, written when the editor sends its message, which
 *   a turn restored after a restart acts as (Terminals' openCodeTurnPeople.js);
 * - main_chat_approvals: a team member's main-chat messages waiting for the owner, each with its sender and the text
 *   the owner approves, which is then sent as the owner's;
 * - plan_queue_queuers: who queued each plan of the session's queue and the session it came from, as Vibe64 queued it,
 *   whom that plan starts and builds as and whose session its notes go to (Terminals' planQueueQueuers.js); a queued
 *   plan with none never starts, and asks to be queued again, so it needs no upgrade;
 * - pass_fix_checks: the fix checks Vibe64 runs for a pass and a pass's wait for them, on whose end Vibe64 carries the
 *   pass on as the person whose request waited, and a pass's final check that went stale, which Vibe64 runs again or
 *   carries the pass on after (Terminals' passCheckWake.js); new, so it needs no upgrade;
 * - pass_conversation_zap: Vibe64's own zap of a pass's full AI conversation, once per conversation, after which it
 *   carries the pass on as the person whose request it follows (Terminals' passConversationZap.js); new, so it needs no
 *   upgrade;
 * - problem_consents: a host's questions about a reported problem, each of which the person's allow grants the host;
 * - session_git_identities: everyone the session's commits named (Terminals' codexGitCommandIdentity.js), whose commits
 *   its pushes with the session's GitHub token may publish;
 * - session_git_commit_identity: the Git name and email every commit in the session's source names, the speaker's
 *   Account identity, written with the speaker (Terminals' sessionCommitIdentityRecord.js); new, so nothing moves;
 * - github_pull_request, source_remote_url, connected_copies: where the session's Save pushes (a pull request's head
 *   repository and branch), the repository its Git fetches from and whose sign-in it needs, and each connected copy's
 *   folder and repository its Save and Git commands act on (SESSION_REPOSITORY_RECORDS_MOVE);
 * - repository_mode, github_repository, source_recovery_remote_url, connected_copies_recovery: whether the session's
 *   Git needs the person's GitHub sign-in and for which repository, and where a recovered source and its connected
 *   copies fetch from (SESSION_REPOSITORY_AUTHORITY_MOVE).
 */
const TRUSTED_SESSION_RECORDS = Object.freeze([
  ...SESSION_GIT_COMMAND_ACTOR_RECORDS,
  "assistant_goal_intent",
  "assistant_routing_goal",
  "assistant_routing_request",
  "assistant_selection",
  "codex_routing_home_provider",
  "connected_copies",
  "connected_copies_recovery",
  "created_by",
  "git_identity",
  "github_pull_request",
  "github_repository",
  "main_chat_approvals",
  "opencode_turn_people",
  "pass_conversation_zap",
  "pass_fix_checks",
  "plan_queue_queuers",
  "problem_consents",
  "repository_mode",
  "session_git_commit_identity",
  "session_git_identities",
  "source_recovery_remote_url",
  "source_remote_url"
]);

/**
 * The session-renewal workflow's records (Runtime's sessionStorePaths.js), each naming the renewal's actor. It and the
 * moves below are the records that joined the private state after 20261203-trusted-records (LATER_RECORD_MOVES), each
 * moved there by an upgrade of its own, which names here what it moves: session metadata names, or a project's folders
 * or files (below <state root>/projects/<key>). While an upgrade ordered before one of these runs (the upgrade command's
 * inTrustedRecordsPlacesBefore), that move's records are where its time kept them, as for the first move.
 */
const SESSION_RENEWALS_MOVE = Object.freeze({ id: "20261224-session-renewal-records", projectFolders: ["session-renewals"] });
/** Where a session's Save pushes and its Git fetches, and its connected copies. */
const SESSION_REPOSITORY_RECORDS_MOVE = Object.freeze({
  id: "20261224-session-repository-records",
  sessionNames: ["connected_copies", "github_pull_request", "source_remote_url"]
});
/** Whether the session's Git needs a GitHub sign-in and for which repository, and where recovery fetches from. */
const SESSION_REPOSITORY_AUTHORITY_MOVE = Object.freeze({
  id: "20261224-session-repository-authority",
  sessionNames: ["connected_copies_recovery", "github_repository", "repository_mode", "source_recovery_remote_url"]
});
/**
 * A project's record (Core's projectState.js, project.json): its repository, the GitHub repository whose access decides
 * who may open the project, a practice project's learner, its development database and its deletion.
 */
const PROJECT_RECORDS_MOVE = Object.freeze({ id: "20261224-project-records-private", projectFiles: ["project.json"] });
const LATER_RECORD_MOVES = Object.freeze([
  SESSION_RENEWALS_MOVE,
  SESSION_REPOSITORY_RECORDS_MOVE,
  SESSION_REPOSITORY_AUTHORITY_MOVE,
  PROJECT_RECORDS_MOVE
]);

const TRUSTED_NAMES = new Set(TRUSTED_SESSION_RECORDS);
const SESSIONS_FOLDER = "sessions";
const CONVERSATIONS_FOLDER = "conversations";
// How many upgrades ordered before the records' move are running in this process (the upgrade command's, with every
// writer stopped): while any is, the records are where that upgrade's time kept them.
let formerPlaceRuns = 0;
// For each later move, how many upgrades ordered before it are running in this process.
// readable-check: allow no-process-state - per-process: the upgrade command's own runs in this process, with every writer stopped
const laterMovesPending = new Map();

function laterMovePending(move) {
  return formerPlaceRuns > 0 || (laterMovesPending.get(move.id) || 0) > 0;
}

/** The later move that took the session metadata value `name` into the private state, if any. */
function laterMoveOfName(name) {
  return LATER_RECORD_MOVES.find((move) => move.sessionNames?.includes(name)) || null;
}

/**
 * Runs an upgrade ordered before the records' move with the store keeping them in each session's own folder, where they
 * were when it was published.
 * @template T
 * @param {() => Promise<T>} operation
 * @returns {Promise<T>}
 */
async function inTrustedRecordsFormerPlace(operation) {
  const leave = enterTrustedRecordsFormerPlace();
  try {
    return await operation();
  } finally {
    leave();
  }
}

/**
 * inTrustedRecordsFormerPlace for work that has no single operation, such as a test file of an upgrade ordered before
 * the records' move, which makes its state as that upgrade's time did: returns what leaves the former place again.
 * @returns {() => void}
 */
function enterTrustedRecordsFormerPlace() {
  formerPlaceRuns += 1;
  let left = false;
  return () => {
    if (left) return;
    left = true;
    formerPlaceRuns -= 1;
  };
}

/**
 * Runs an upgrade with each later move it is ordered before (moveIds, LATER_RECORD_MOVES' ids) keeping its records
 * where they were when that upgrade was published.
 * @template T
 * @param {readonly string[]} moveIds
 * @param {() => Promise<T>} operation
 * @returns {Promise<T>}
 */
async function inTrustedRecordsPlacesBefore(moveIds, operation) {
  const ids = [...new Set(moveIds)].filter((id) => LATER_RECORD_MOVES.some((move) => move.id === id));
  for (const id of ids) laterMovesPending.set(id, (laterMovesPending.get(id) || 0) + 1);
  try {
    return await operation();
  } finally {
    for (const id of ids) laterMovesPending.set(id, laterMovesPending.get(id) - 1);
  }
}

/**
 * Whether the session store keeps the metadata value `name` in the editor's private state.
 * @param {string} name
 */
function isTrustedSessionRecord(name) {
  const safeName = String(name || "");
  if (!TRUSTED_NAMES.has(safeName)) return false;
  const move = laterMoveOfName(safeName);
  return !move || !laterMovePending(move);
}

/**
 * Where a record of the workspace's that the editor trusts is kept, given its path below the state root: the same path
 * in the editor's private state (privateStores.js's privateStatePath), or below the state root for an upgrade ordered
 * before the records' move. ai-connections/routing.json, which engine and model each role of the owner's and the
 * team's setups takes, is one.
 * @param {string} systemRoot
 * @param {...string} parts
 */
function trustedStatePath(systemRoot, ...parts) {
  return formerPlaceRuns > 0 ? path.join(systemRoot, ...parts) : privateStatePath(systemRoot, ...parts);
}

/**
 * A project's private folder for the records the editor trusts that are the project's own (its publishing records,
 * each page's refresh schedule), for a project runtime root <state root>/projects/<key>; "" where they are in the
 * project's own state, as for a session's (this file's header).
 * @param {string} projectRuntimeRoot
 */
function trustedProjectRoot(projectRuntimeRoot) {
  if (formerPlaceRuns > 0 || !projectRuntimeRoot) return "";
  try {
    return privateProjectRoot(projectRuntimeRoot);
  } catch (error) {
    if (error?.code === "vibe64_project_private_root_invalid") return "";
    throw error;
  }
}

/**
 * Where a project keeps the session-renewal workflow's records, for a project runtime root <state root>/projects/<key>:
 * its private folder's session-renewals/, or the project's own session-renewals/ where it has no private state, or for
 * an upgrade ordered before their move (SESSION_RENEWALS_MOVE).
 * @param {string} projectRuntimeRoot
 */
function trustedSessionRenewalsRoot(projectRuntimeRoot) {
  const [folder] = SESSION_RENEWALS_MOVE.projectFolders;
  const privateRoot = laterMovePending(SESSION_RENEWALS_MOVE) ? "" : trustedProjectRoot(projectRuntimeRoot);
  return path.join(privateRoot || projectRuntimeRoot, folder);
}

/**
 * Where a project keeps its record (PROJECT_RECORDS_MOVE), for a project runtime root <state root>/projects/<key>: its
 * private folder, or "" where it is in the project's own folder (a runtime root with no private state, or an upgrade
 * ordered before the record's move).
 * @param {string} projectRuntimeRoot
 */
function trustedProjectRecordRoot(projectRuntimeRoot) {
  return laterMovePending(PROJECT_RECORDS_MOVE) ? "" : trustedProjectRoot(projectRuntimeRoot);
}

/**
 * The folder of one session's trusted records, for a project runtime root <state root>/projects/<key>; "" where they
 * are in the session's own folder (this file's header): a runtime root that is not below a state root's projects
 * folder, or an upgrade ordered before their move.
 * @param {string} projectRuntimeRoot
 * @param {string} sessionId
 */
function trustedSessionRecordsRoot(projectRuntimeRoot, sessionId) {
  const id = String(sessionId || "");
  if (formerPlaceRuns > 0 || !projectRuntimeRoot || !id || id.includes("/") || id === "." || id === "..") return "";
  try {
    return path.join(privateProjectRoot(projectRuntimeRoot), SESSIONS_FOLDER, id);
  } catch (error) {
    if (error?.code === "vibe64_project_private_root_invalid") return "";
    throw error;
  }
}

/**
 * Where a session's temporary chat or AI task keeps its record (conversation.json in its conversation's folder until
 * 3 Dec 2026), in the folder of the session's trusted records: its routing request and goal, and the AI task's
 * startedBy, pick the person its turns, Save, Update and setup act as.
 * @param {string} recordsRoot the session's trusted records' folder (trustedSessionRecordsRoot)
 * @param {string} conversationId
 */
function trustedConversationRecordPath(recordsRoot, conversationId) {
  return path.join(recordsRoot, CONVERSATIONS_FOLDER, `${conversationId}.json`);
}

/**
 * A session's temporary chat's or AI task's own folder beside its record, in the folder of the session's trusted
 * records: its passes' ledgers (Terminals' assistantWorkPlan.js, passLedgerDirectory). Deleting the chat deletes it.
 * @param {string} recordsRoot the session's trusted records' folder (trustedSessionRecordsRoot)
 * @param {string} conversationId
 */
function trustedConversationFolder(recordsRoot, conversationId) {
  return path.join(recordsRoot, CONVERSATIONS_FOLDER, conversationId);
}

export {
  enterTrustedRecordsFormerPlace,
  inTrustedRecordsFormerPlace,
  inTrustedRecordsPlacesBefore,
  isTrustedSessionRecord,
  LATER_RECORD_MOVES,
  PROJECT_RECORDS_MOVE,
  SESSION_GIT_COMMAND_ACTOR_RECORDS,
  SESSION_RENEWALS_MOVE,
  SESSION_REPOSITORY_AUTHORITY_MOVE,
  SESSION_REPOSITORY_RECORDS_MOVE,
  TRUSTED_SESSION_RECORDS,
  trustedConversationFolder,
  trustedConversationRecordPath,
  trustedProjectRecordRoot,
  trustedProjectRoot,
  trustedSessionRecordsRoot,
  trustedSessionRenewalsRoot,
  trustedStatePath
};
