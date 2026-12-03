import { moveTrustedSessionRecords } from "../privateStores.js";

// Until this release, the editor kept the records of a session it trusts to pick a person, a credential or a
// permission in the session's own folder below the state root, which the session's AI, its commands and its Preview
// write as the editor's own account: the person whose GitHub sign-in its commands take, its routed request and goal
// with the person they act as, a held goal's actor, who made the session, the owner's approval queue, a host's consent
// questions, and each temporary chat's and AI task's record. This release keeps them in the editor's private state
// (trustedSessionRecords.js), and here each one an earlier release left in an open or closing session moves there by
// rename, file by file, never by copy (privateStores.js, moveTrustedSessionRecords). Nothing is changed in place, so no
// backup is needed; the runner's begun entry keeps every earlier release off the state from the first rename, and a
// retry moves what is left. The names are this script's own, as published.
const MOVED_RECORDS = Object.freeze([
  "assistant_goal_intent",
  "assistant_routing_goal",
  "assistant_routing_request",
  "created_by",
  "main_chat_approvals",
  "problem_consents",
  "session_git_command_actor_reason",
  "session_git_command_actor_scope",
  "session_git_command_actor_session_id",
  "session_git_command_actor_source_root",
  "session_git_command_actor_thread_id",
  "session_git_command_actor_updated_at",
  "session_git_command_actor_user_key",
  "session_git_command_actor_workdir"
]);

export default {
  id: "20261203-trusted-session-records",
  async run({ systemRoot, apply, report }) {
    await moveTrustedSessionRecords(systemRoot, { names: MOVED_RECORDS, apply, report });
  }
};
