import {
  applyGitSafeDirectoriesToEnv,
  editorGitProgramsOffEnv,
  gitCredentialHelpersClearedEnv,
  githubGitNonInteractiveEnv,
  githubHttpsGitTransportEnv,
  githubTokenGitTransportEnv
} from "./gitConfigEnv.js";

const VIBE64_GIT_AUTH_TOKEN_ENV = "VIBE64_GIT_AUTH_TOKEN";
// The purposes of the editor's own commands on a project's or session's repository, whose Git runs no program the
// repository's own files name (editorGitProgramsOffEnv, and gitRepositoryConfigCheck.js for what no environment can
// switch off). An AI's own Git (purpose codex) runs the session's hooks, with only what the session's own commands hold.
const EDITOR_GIT_PURPOSES = new Set(["github", "source"]);

function githubTokenTransportEnv(request = {}) {
  if (!request.gitAuthToken) {
    const error = new Error("Token-backed GitHub transport requires a gitAuthToken.");
    error.code = "vibe64_command_git_auth_token_required";
    throw error;
  }
  return githubTokenGitTransportEnv({
    ...githubGitNonInteractiveEnv(),
    GIT_TERMINAL_PROMPT: "0",
    [VIBE64_GIT_AUTH_TOKEN_ENV]: request.gitAuthToken
  });
}

function gitEnv({ request = {} } = {}) {
  const base = {
    GIT_TERMINAL_PROMPT: "0"
  };
  let transportEnv = base;
  if (request.gitTransport === "anonymous") {
    // Plain local Git: a remote is reached with no credential at all.
    transportEnv = gitCredentialHelpersClearedEnv(base);
  } else if (request.gitTransport === "github-token") {
    transportEnv = githubTokenTransportEnv(request);
  } else if (request.gitTransport === "github-https" || request.purpose === "github") {
    transportEnv = githubHttpsGitTransportEnv({
      ...base,
      ...githubGitNonInteractiveEnv()
    });
  }
  if (EDITOR_GIT_PURPOSES.has(request.purpose)) transportEnv = editorGitProgramsOffEnv(transportEnv);
  return applyGitSafeDirectoriesToEnv(transportEnv, request.gitSafeDirectories || []);
}

export {
  EDITOR_GIT_PURPOSES,
  gitEnv
};
