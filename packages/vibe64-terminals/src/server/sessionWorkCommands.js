// Runs session work commands: Git in the session's repository and save operations scoped to its project.

import crypto from "node:crypto";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { PROJECT_REPOSITORY_MODE_LOCAL_SOURCE } from "@local/vibe64-core/server/projectRepository";
import { AppError } from "@jskit-ai/kernel/server/runtime/errors";
import { normalizeText } from "@jskit-ai/kernel/shared/support/normalize";
import {
  GIT_REPOSITORY_CONFIG_REFUSED_CODE,
  refuseEditorProgramGitRepositoryConfig
} from "@local/vibe64-execution/server/gitRepositoryConfigCheck";
import { GITHUB_TOKEN_COMMAND_ENV, githubTokenConfigRefusal } from "./githubTokenGit.js";

const SAVE_TIMEOUT_MS = 120_000;
// The transports that give a command the person's GitHub credential: the token
// in its environment, or the person's own helper on a computer signed in to
// GitHub itself.
const GITHUB_CREDENTIAL_TRANSPORTS = new Set(["github-https", "github-token"]);
const SESSION_WORK_COMMAND_SCOPE = Symbol("vibe64-session-work-command-scope");
const SESSION_WORK_GIT_CONFIG_REFUSED_CODE = "vibe64_session_work_git_config_refused";

/**
 * A session work refusal: an AppError, a 409 conflict unless `options.status` names another. Its `details` are
 * copied onto the error and into `error.details`; `options.messageCode` and `options.messageParams` name the
 * sentence of a refusal that keeps a code callers branch on.
 * @param {string} message
 * @param {string} code
 * @param {Record<string, unknown>} [details]
 * @param {{ status?: number, messageCode?: string, messageParams?: Record<string, unknown> }} [options]
 */
function saveError(message, code, details = {}, options = {}) {
  const { status = 409, ...messageFields } = options;
  const fields = details && typeof details === "object" && !Array.isArray(details)
    ? { ...details }
    : {};
  const error = new AppError(status, message || "Vibe64 could not save this session.", { ...messageFields, code, details: fields });
  Object.assign(error, fields);
  return error;
}

function commandProject(context = {}, project = {}) {
  return {
    ownerUserKey: normalizeText(project.ownerUserKey || project.githubRepository?.owner),
    projectRoot: context.worktreePath,
    repositoryMode: context.mode,
    sessionId: context.sessionId
  };
}

function scopedSessionWorkCommand(runCommand, context = {}, project = {}, options = {}) {
  const {
    label = "Session repository work",
    operationId = crypto.randomUUID()
  } = options;
  if (runCommand?.[SESSION_WORK_COMMAND_SCOPE]) {
    return runCommand;
  }
  const projectSlug = normalizeText(project.slug || project.projectSlug);
  let commandTail = Promise.resolve();
  const scoped = (request = {}) => {
    const command = commandTail.then(() => runCommand({
      ...request,
      execution: {
        ...(request.execution || {}),
        kind: "job",
        label,
        lifecycle: "finite",
        operationId: normalizeText(operationId),
        ownerId: context.sessionId,
        projectSlug,
        sessionId: context.sessionId
      },
      project: {
        ...(request.project || {}),
        ...(projectSlug ? { slug: projectSlug } : {})
      },
      session: {
        ...(request.session || {}),
        sessionId: context.sessionId
      }
    }));
    commandTail = command.then(() => undefined, () => undefined);
    return command;
  };
  Object.defineProperty(scoped, SESSION_WORK_COMMAND_SCOPE, { value: true });
  return scoped;
}

async function saveCommand(runCommand, context, command, args, options = {}) {
  const {
    additionalAllowedRoots = [],
    commandOptions = {},
    cwd = context.worktreePath,
    env = {},
    input,
    project = {}
  } = options;
  const allowedRoots = [
    context.worktreePath,
    path.dirname(context.worktreePath),
    ...(context.mode === PROJECT_REPOSITORY_MODE_LOCAL_SOURCE
      ? [context.standaloneSourceRoot, path.dirname(context.standaloneSourceRoot)]
      : []),
    ...(path.isAbsolute(context.remoteUrl) ? [context.remoteUrl, path.dirname(context.remoteUrl)] : []),
    ...additionalAllowedRoots.flatMap((root) => {
      const normalized = normalizeText(root);
      return normalized ? [normalized, path.dirname(normalized)] : [];
    })
  ];
  const request = {
    actor: "daemon",
    allowedRoots,
    args,
    command,
    cwd,
    env,
    envPolicy: "session",
    gitSafeDirectories: allowedRoots,
    input,
    mode: "capture",
    project: commandProject(context, project),
    purpose: commandOptions.gitTransport?.startsWith("github") ? "github" : "source",
    runtimes: commandOptions.gitTransport === "github-https" ? ["git", "gh"] : ["git"],
    timeout: SAVE_TIMEOUT_MS,
    ...commandOptions
  };
  const credentialed = GITHUB_CREDENTIAL_TRANSPORTS.has(commandOptions.gitTransport);
  // The gateway reads the repository's config, and where Git finds it, before the editor's own git command
  // (gitRepositoryConfigCheck.js). A program that runs Git itself where it starts (Save's operation, a shell) never
  // reaches that read, so it is read for it here, whatever its transport.
  if (command !== "git") {
    try {
      await refuseEditorProgramGitRepositoryConfig({
        cwd,
        gitTransport: request.gitTransport,
        httpsOnly: credentialed,
        purpose: request.purpose
      });
    } catch (error) {
      if (error?.code === GIT_REPOSITORY_CONFIG_REFUSED_CODE) throw saveError(error.message, SESSION_WORK_GIT_CONFIG_REFUSED_CODE);
      throw error;
    }
  }
  if (!credentialed) return runCommand(request);
  // Git with the credential, or Save's operation that runs it and passes what
  // it runs with to every Git it starts, runs no program the repository's own
  // config names (githubTokenGit.js).
  const configRefusal = await githubTokenConfigRefusal({
    args,
    command,
    readConfig: (configArgs) => runCommand({
      ...request,
      args: configArgs,
      command: "git",
      gitAuthToken: "",
      gitTransport: "none",
      input: undefined,
      purpose: "source",
      runtimes: ["git"]
    })
  });
  if (configRefusal?.timedOut) return configRefusal;
  if (configRefusal) throw saveError(configRefusal.error, SESSION_WORK_GIT_CONFIG_REFUSED_CODE);
  return runCommand({ ...request, env: { ...env, ...GITHUB_TOKEN_COMMAND_ENV } });
}

// Git refuses at once while another git command holds the session's index, as the session's AI's own `git status`
// or `git add` does for a moment, so a refused command waits and runs again, for ten seconds at most.
const INDEX_LOCK_RETRIES = 100;
const INDEX_LOCK_RETRY_MS = 100;

function indexLocked(result) {
  return result?.ok !== true && /index\.lock'?: File exists/u.test(String(result?.stderr || result?.output || ""));
}

async function git(runCommand, context, args, options = {}) {
  const {
    required = true,
    ...commandOptions
  } = options;
  let result = await saveCommand(runCommand, context, "git", args, commandOptions);
  for (let retry = 0; retry < INDEX_LOCK_RETRIES && indexLocked(result); retry += 1) {
    await delay(INDEX_LOCK_RETRY_MS);
    result = await saveCommand(runCommand, context, "git", args, commandOptions);
  }
  if (required && result?.ok !== true) {
    throw saveError(
      normalizeText(result?.stderr || result?.stdout || result?.output || result?.error) || "Git Save command failed.",
      normalizeText(result?.code) || "vibe64_session_save_git_failed",
      { gitArgs: args },
      { status: 500 }
    );
  }
  return result;
}

function output(result = {}) {
  return normalizeText(result.stdout || result.output);
}

async function gitOutput(runCommand, context, args, options = {}) {
  return output(await git(runCommand, context, args, options));
}

async function optionalGitOutput(runCommand, context, args, options = {}) {
  const result = await git(runCommand, context, args, {
    ...options,
    required: false
  });
  return result?.ok === true ? output(result) : "";
}

export {
  commandProject,
  git,
  gitOutput,
  optionalGitOutput,
  output,
  SAVE_TIMEOUT_MS,
  saveCommand,
  saveError,
  scopedSessionWorkCommand
};
