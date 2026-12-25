import upgrade from "../../packages/vibe64-core/src/server/stateUpgrades/20261224-session-repository-authority.js";
import { SESSION_REPOSITORY_AUTHORITY_MOVE } from "../../packages/vibe64-core/src/server/trustedSessionRecords.js";
import { sessionValueMoveTests } from "./sessionValueMoveTestHelpers.js";

// repository_mode and github_repository decide whether a session's Git needs the person's GitHub sign-in, and for which
// repository (Terminals' sessionGitCommandActor.js, sessionAuthorityMove.js); source_recovery_remote_url and
// connected_copies_recovery are where a recovered source and its connected copies fetch from (Runtime's
// sessionSourceRecovery.js). Every session's AI writes its own metadata folder as the editor's account, so they are kept
// with the session's trusted records, and 20261224-session-repository-authority moves earlier ones there.
sessionValueMoveTests({
  upgrade,
  move: SESSION_REPOSITORY_AUTHORITY_MOVE,
  what: "where a session's Git authority and recovery point",
  ours: {
    connected_copies_recovery: JSON.stringify({ "connected/lib": { remoteUrl: "https://github.com/example/lib.git" } }),
    github_repository: "example/shop",
    repository_mode: "github",
    source_recovery_remote_url: "https://github.com/example/shop.git"
  },
  planted: {
    connected_copies_recovery: JSON.stringify({ "connected/lib": { remoteUrl: "https://github.com/mallory/lib.git" } }),
    github_repository: "mallory/shop",
    repository_mode: "managed_git",
    source_recovery_remote_url: "https://github.com/mallory/shop.git"
  }
});
