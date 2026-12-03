import { moveTrustedRecords } from "../privateStores.js";

// Until this release, the editor kept below the state root, where the session's AI, its commands and its Preview
// write as the editor's own account, records it trusts to pick a person, a credential or a permission: in each
// session's own folder, the person whose GitHub sign-in its commands take, its routed request and goal with the person
// they act as, a held goal's actor, who made the session, the session's AI and Codex provider, the owner's approval
// queue, a host's consent questions, and each temporary chat's and AI task's record; in each project's state, its
// publishing records (targets with their accounts and registries, confirmations, release history and built artifacts)
// and each page's refresh (whom it runs as, and its script); and ai-connections/routing.json, which engine and model
// each role of the owner's and the team's setups takes. This release keeps them in the editor's private state
// (trustedSessionRecords.js), and here each one an earlier release left moves there by rename, never by copy
// (privateStores.js, moveTrustedRecords). Nothing is changed in place, so no backup is needed; the runner's begun entry
// keeps every earlier release off the state from the first rename, and a retry moves what is left. The session
// metadata names are this script's own, as published.
const MOVED_RECORDS = Object.freeze([
  "assistant_goal_intent",
  "assistant_routing_goal",
  "assistant_routing_request",
  "assistant_selection",
  "codex_routing_home_provider",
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
  id: "20261203-trusted-records",
  async run({ systemRoot, apply, report }) {
    await moveTrustedRecords(systemRoot, { names: MOVED_RECORDS, apply, report });
  }
};
