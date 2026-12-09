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
 * - problem_consents: a host's questions about a reported problem, each of which the person's allow grants the host;
 * - session_git_identities: everyone the session's commits named (Terminals' codexGitCommandIdentity.js), whose commits
 *   its pushes with the session's GitHub token may publish.
 */
const TRUSTED_SESSION_RECORDS = Object.freeze([
  ...SESSION_GIT_COMMAND_ACTOR_RECORDS,
  "assistant_goal_intent",
  "assistant_routing_goal",
  "assistant_routing_request",
  "assistant_selection",
  "codex_routing_home_provider",
  "created_by",
  "git_identity",
  "main_chat_approvals",
  "opencode_turn_people",
  "problem_consents",
  "session_git_identities"
]);

const TRUSTED_NAMES = new Set(TRUSTED_SESSION_RECORDS);
const SESSIONS_FOLDER = "sessions";
const CONVERSATIONS_FOLDER = "conversations";
// How many upgrades ordered before the records' move are running in this process (the upgrade command's, with every
// writer stopped): while any is, the records are where that upgrade's time kept them.
let formerPlaceRuns = 0;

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
 * Whether the session store keeps the metadata value `name` in the editor's private state.
 * @param {string} name
 */
function isTrustedSessionRecord(name) {
  return TRUSTED_NAMES.has(String(name || ""));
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

export {
  enterTrustedRecordsFormerPlace,
  inTrustedRecordsFormerPlace,
  isTrustedSessionRecord,
  SESSION_GIT_COMMAND_ACTOR_RECORDS,
  TRUSTED_SESSION_RECORDS,
  trustedConversationRecordPath,
  trustedProjectRoot,
  trustedSessionRecordsRoot,
  trustedStatePath
};
