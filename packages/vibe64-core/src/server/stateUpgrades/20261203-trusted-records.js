import { moveTrustedRecords } from "../privateStores.js";

// Until this release, the editor kept below the state root, where the session's AI, its commands and its Preview
// write as the editor's own account, records it trusts to pick a person, a credential or a permission. This release
// keeps them in the editor's private state (trustedSessionRecords.js). Any of them an AI could have forged before the
// release, so this upgrade takes in only what a forged copy cannot turn into another person's authority, by rename,
// never by copy (privateStores.js, moveTrustedRecords), and leaves the rest where it was, unread:
//
// - moved: each session's AI and Codex provider (assistant_selection, codex_routing_home_provider), since whether the
//   person may use that AI is checked again against them at each use; ai-connections/routing.json, for the same reason
//   (a team member is refused a personal connection whatever the setup names); each project's release history
//   (publishing/releases), which only shows what was released; and each page's refresh, which the editor shows paused
//   until a person resumes it, as themselves (Pages' pageRefreshRecords.js).
// - left, unread: the GitHub actor (session_git_command_actor_*), recorded again when a person next speaks, and until
//   then a GitHub command is refused, naming why; the people the session's commits may name (session_git_identities),
//   whose commits its push with the token may publish, recorded again by the next speaker's first Git command; the
//   routed request, the pinned goal and a held goal
//   (assistant_routing_request, assistant_routing_goal, assistant_goal_intent), which name the person they act as, so a
//   person sends or sets them again; who made the session (created_by), so preparing connected copies waits for a
//   person; the owner's approval queue (main_chat_approvals), whose sender and text a person sends again; a host's
//   consent questions (problem_consents), which the host asks again; each temporary chat's and AI task's record, which
//   names the person its turns, Save and Update act as, so a person starts them again; and a project's publishing
//   targets, confirmations, checks and built packages (publishing/targets.json, confirmations.json, verification.json,
//   results/), which name the account and registry a person's token goes to, so a person adds the targets again, and
//   checks and builds run again.
//
// Nothing is changed in place, so no backup is needed; the runner's begun entry keeps every earlier release off the
// state from the first rename, and a retry moves what is left. The session metadata names are this script's own.
const MOVED_RECORDS = Object.freeze([
  "assistant_selection",
  "codex_routing_home_provider"
]);

export default {
  id: "20261203-trusted-records",
  async run({ systemRoot, apply, report }) {
    await moveTrustedRecords(systemRoot, { names: MOVED_RECORDS, apply, report });
  }
};
