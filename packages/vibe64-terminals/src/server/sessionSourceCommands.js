// Runs the Git and GitHub commands that create a session's source, with the project's GitHub credentials.

import { vibe64Error } from "@local/vibe64-core/server/core";
import {
  GITHUB_ACCOUNT_MODE_LOCAL,
  gitFailureError,
  VIBE64_GITHUB_ACCOUNT_MODE_ENV,
  githubCredentialContext,
  normalizeGithubAccountMode,
  runVibe64Command
} from "@local/vibe64-execution/server";
import { toText } from "@jskit-ai/kernel/shared/support/normalize";

/** @typedef {import("@jskit-ai/kernel/server/types").RuntimeEnv} RuntimeEnv */

// A quick read of a session source stops at a minute; cloning or repacking a project's history takes as long as the
// history is large, so those stop only when Git has hung.
const SOURCE_COMMAND_MS = 60_000;
const SOURCE_HISTORY_COMMAND_MS = 60 * 60_000;
const SOURCE_HISTORY_GIT_COMMANDS = new Set(["clone", "repack", "fsck"]);

function sourceCommandTimeout(command = "", args = []) {
  return command === "git" && SOURCE_HISTORY_GIT_COMMANDS.has(args[0]) ? SOURCE_HISTORY_COMMAND_MS : SOURCE_COMMAND_MS;
}

function sourceError(message = "", code = "vibe64_session_source_failed") {
  return vibe64Error(message || "Vibe64 could not create the session source.", code);
}

async function runSourceCommand(command = "", args = [], {
  actor = "daemon",
  allowedRoots = [],
  credentialHome = null,
  cwd = "",
  gitAuthToken = "",
  gitTransport = "none",
  runCommand = runVibe64Command,
  userKey = ""
} = {}) {
  const githubTransport = gitTransport === "github-https" || gitTransport === "github-token";
  const result = await runCommand({
    actor,
    allowedRoots,
    args,
    command,
    ...(credentialHome ? { credentialHome } : {}),
    cwd,
    envPolicy: "project",
    ...(gitAuthToken ? { gitAuthToken } : {}),
    gitSafeDirectories: allowedRoots,
    gitTransport,
    mode: "capture",
    purpose: githubTransport ? "github" : "source",
    runtimes: gitTransport === "github-https" ? ["git", "gh"] : ["git"],
    timeout: sourceCommandTimeout(command, args),
    ...(userKey ? { userKey } : {})
  });
  if (result?.ok !== true) {
    const gitFailure = command === "git" ? gitFailureError(result) : null;
    if (gitFailure) throw gitFailure;
    throw sourceError(
      toText(result?.stderr || result?.output || result?.error) || "A source command failed while creating the session source.",
      toText(result?.code) || "vibe64_session_source_git_failed"
    );
  }
  return toText(result.stdout || result.output);
}

function runGit(cwd = "", args = [], allowedRoots = [], options = {}) {
  return runSourceCommand("git", args, {
    ...options,
    allowedRoots,
    cwd
  });
}

/**
 * The GitHub credentials a session source command runs with, in the environment's account mode.
 * @param {object | null} vibe64User
 * @param {RuntimeEnv} env
 * @param {{ runCommand?: typeof runVibe64Command }} [commands]
 */
async function githubSourceCommandOptions(vibe64User, env, {
  runCommand = runVibe64Command
} = {}) {
  const accountMode = normalizeGithubAccountMode(
    env[VIBE64_GITHUB_ACCOUNT_MODE_ENV],
    GITHUB_ACCOUNT_MODE_LOCAL
  );
  const context = githubCredentialContext({
    vibe64User
  }, {
    accountMode
  });
  if (context?.ok === false) {
    throw sourceError(
      context.error || "Connect GitHub before creating a session from this project.",
      context.code || "vibe64_session_source_github_credentials_required"
    );
  }
  if (accountMode === GITHUB_ACCOUNT_MODE_LOCAL) {
    return {
      actor: "daemon",
      credentialHome: {
        gid: context.gid,
        home: context.home,
        scope: context.scope,
        uid: context.uid,
        username: context.username
      },
      gitTransport: "github-https"
    };
  }
  const tokenResult = await runCommand({
    actor: "named-user",
    allowedRoots: [context.home],
    args: ["auth", "token"],
    command: "gh",
    cwd: context.home,
    envPolicy: "auth",
    gitTransport: "none",
    mode: "capture",
    project: {
      ownerUserKey: context.username
    },
    purpose: "github-api",
    runtimes: ["gh"],
    timeout: 60_000,
    userKey: context.username
  });
  const token = tokenResult?.ok === true ? toText(tokenResult.stdout) : "";
  if (!token) {
    throw sourceError(
      toText(tokenResult?.stderr || tokenResult?.error) ||
        "GitHub authentication is not ready for this Vibe64 account.",
      "vibe64_session_source_github_credentials_required"
    );
  }
  return {
    actor: "daemon",
    gitAuthToken: token,
    gitTransport: "github-token"
  };
}

async function optionalGitOutput(cwd = "", args = [], allowedRoots = [], options = {}) {
  try {
    return await runGit(cwd, args, allowedRoots, options);
  } catch {
    return "";
  }
}

export {
  githubSourceCommandOptions,
  optionalGitOutput,
  runGit,
  runSourceCommand,
  sourceError
};
