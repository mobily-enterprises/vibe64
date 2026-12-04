import {
  applyGitSafeDirectoriesToEnv,
  credentialedGitProgramsOffEnv,
  editorGitProgramsOffEnv,
  gitCredentialHelpersClearedEnv,
  githubGitNonInteractiveEnv,
  githubHttpsGitTransportEnv,
  githubHttpsOwnHelperGitTransportEnv,
  githubTokenGitTransportEnv
} from "./gitConfigEnv.js";

const VIBE64_GIT_AUTH_TOKEN_ENV = "VIBE64_GIT_AUTH_TOKEN";
// The purposes of the editor's own commands on a project's or session's repository, whose Git runs no hook and no
// fsmonitor (editorGitProgramsOffEnv), and, when it carries the person's GitHub credential, none of the other programs
// config the session's AI can write names (credentialedGitProgramsOffEnv). An AI's own Git (purpose codex) runs the
// session's hooks, with only what the session's own commands hold.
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
  const editorGit = EDITOR_GIT_PURPOSES.has(request.purpose);
  let transportEnv = base;
  let credentialed = false;
  if (request.gitTransport === "anonymous") {
    // Plain local Git: a remote is reached with no credential at all.
    transportEnv = gitCredentialHelpersClearedEnv(base);
  } else if (request.gitTransport === "github-token") {
    transportEnv = githubTokenTransportEnv(request);
    credentialed = true;
  } else if (request.gitTransport === "github-https" || request.purpose === "github") {
    // The editor's own Git hands the credential to the person's own GitHub helper alone; any other command (a
    // project's Staging build) keeps the person's helpers for other hosts, and runs the project's own code anyway.
    const httpsEnv = { ...base, ...githubGitNonInteractiveEnv() };
    transportEnv = editorGit ? githubHttpsOwnHelperGitTransportEnv(httpsEnv) : githubHttpsGitTransportEnv(httpsEnv);
    credentialed = true;
  }
  if (editorGit) transportEnv = editorGitProgramsOffEnv(transportEnv);
  if (editorGit && credentialed) transportEnv = credentialedGitProgramsOffEnv(transportEnv);
  return applyGitSafeDirectoriesToEnv(transportEnv, request.gitSafeDirectories || []);
}

export {
  gitEnv
};
