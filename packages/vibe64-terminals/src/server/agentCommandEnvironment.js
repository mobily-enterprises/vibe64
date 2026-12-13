import { genesisParserEnvironment, withGenesisCommandShim } from "@local/vibe64-genesis/server";
import { requestUnixJsonCommand } from "./unixJsonCommand.js";
import { codexTerminalNamespace, openCodeError } from "./terminalShared.js";
import { loadProjectExecutionEnv } from "./projectExecutionEnv.js";
import { prepareAgentHelperCommand } from "./agentHelperCommand.js";
import { NO_HELPER_COMMAND_GROUPS } from "./helperCommandGroups.js";
import { learningSessionExecutionRoot } from "./mainConversationContext.js";
import {
  prepareAgentDatabaseCommand
} from "./agentDatabaseCommand.js";
import {
  prepareAgentEnvCommand
} from "./agentEnvCommand.js";
import {
  prepareAgentPagesCommand
} from "./agentPagesCommand.js";
import {
  prepareAgentPreviewCommand
} from "./agentPreviewCommand.js";
import {
  prepareAgentSessionCommand
} from "./agentSessionCommand.js";
import {
  prepareCodexGitCommand
} from "./codexGitCommand.js";
import { createKeyedQueue, createSharedOperations } from "@local/vibe64-core/server/keyedOperations";
import { sessionSourcePath } from "@local/vibe64-core/server/sessionSourcePath";
import { normalizeObject, toText } from "@jskit-ai/kernel/shared/support/normalize";

/** @typedef {import("@jskit-ai/kernel/server/types").RuntimeEnv} RuntimeEnv */

const preparations = createKeyedQueue();
const closures = createSharedOperations();

function commandBoundaryError(name = "") {
  const error = new Error(`Vibe64 could not prepare the session-scoped ${toText(name) || "command"} boundary.`);
  error.code = "vibe64_agent_command_boundary_unavailable";
  error.boundary = toText(name);
  return error;
}

async function agentSessionCommandEnvironmentIsHealthy(env = {}) {
  const names = Object.keys(env);
  const controls = [
    ["VIBE64_CODEX_GIT_COMMAND", "codex-git-command"],
    ["VIBE64_AGENT_SESSION_COMMAND", "agent-session-command"],
    ["VIBE64_AGENT_PREVIEW_COMMAND", "agent-preview-command"],
    ["VIBE64_AGENT_ENV_COMMAND", "agent-env-command"],
    ["VIBE64_AGENT_DATABASE_COMMAND", "agent-database-command"],
    ["VIBE64_AGENT_PAGES_COMMAND", "agent-pages-command"]
  ].filter(([prefix]) => names.some((key) => key.startsWith(`${prefix}_`)));
  const results = await Promise.all(controls.map(async ([prefix, route]) => {
    const socketPath = toText(env[`${prefix}_SOCKET`]);
    const sessionId = toText(env[`${prefix}_SESSION_ID`]);
    const generationId = toText(env[`${prefix}_GENERATION`]);
    const token = toText(env[`${prefix}_TOKEN`]);
    if (!socketPath || !sessionId || !generationId || !token) return false;
    try {
      const result = await requestUnixJsonCommand({
        socketPath,
        path: `/${route}/health`,
        body: { sessionId, generationId, token }
      });
      return result.statusCode === 200 && result.payload?.ok === true &&
        result.payload.sessionId === sessionId && result.payload.generationId === generationId;
    } catch {
      return false;
    }
  }));
  return results.every(Boolean);
}

async function prepareOpenCodeSessionCommandEnvironment(context, {
  agentDatabaseCommand,
  agentEnvCommand,
  agentPagesCommand,
  agentPreviewCommand,
  agentSessionCommand,
  codexGitCommand,
  env,
  prepareCommandEnvironment,
  project
}) {
  if (context.assistantScope) {
    return {
      env: context.assistantScope.environment || {},
      shimDirs: []
    };
  }
  if (await learningSessionExecutionRoot(context.runtime, context.sessionId)) {
    return { env: {}, shimDirs: [] };
  }
  if (!codexGitCommand) {
    return { env: {}, shimDirs: [] };
  }
  const projectRecord = await project.readCurrentProject();
  const prepared = await prepareCommandEnvironment({
    agentDatabaseCommand,
    agentEnvCommand,
    agentPagesCommand,
    agentPreviewCommand,
    agentSessionCommand,
    env,
    gitCommand: codexGitCommand,
    project: projectRecord,
    runtime: context.runtime,
    sessionId: context.sessionId,
    worktreePath: context.workdir
  });
  if (prepared?.ok !== true) {
    throw openCodeError(
      "vibe64_opencode_command_boundary_unavailable",
      "Vibe64 could not prepare session-scoped Git commands for OpenCode.",
      {},
      503
    );
  }
  return {
    env: {
      ...await loadProjectExecutionEnv({ project, session: context.session, target: "opencode" }),
      ...normalizeObject(prepared.env)
    },
    shimDirs: prepared.shimDirs
  };
}

/** @param {Parameters<typeof prepareAgentSessionCommandEnvironmentUnlocked>[0]} options */
async function prepareAgentSessionCommandEnvironment(options) {
  const key = codexTerminalNamespace(toText(options.sessionId));
  if (closures.has(key)) throw commandBoundaryError("closing session");
  return preparations.run(key, () => {
    if (closures.has(key)) throw commandBoundaryError("closing session");
    return prepareAgentSessionCommandEnvironmentUnlocked(options);
  });
}

async function closeAgentSessionCommandEnvironment(sessionId, operation) {
  const key = codexTerminalNamespace(toText(sessionId));
  return closures.run(key, async () => {
    await preparations.settled(key);
    return operation();
  });
}

/**
 * Prepares every managed command a session's agent reaches, after its Git command.
 * @param {object} options
 * @param {RuntimeEnv} options.env the command environment the helper and Preview commands start from
 */
async function prepareAgentSessionCommandEnvironmentUnlocked({
  agentDatabaseCommand = null,
  agentEnvCommand = null,
  agentPagesCommand = null,
  agentPreviewCommand = null,
  agentSessionCommand = null,
  env,
  gitCommand = null,
  gitEnvironment = env,
  prepareDatabaseCommand = prepareAgentDatabaseCommand,
  prepareEnvironmentCommand = prepareAgentEnvCommand,
  prepareGitCommand = prepareCodexGitCommand,
  prepareHelperCommand = prepareAgentHelperCommand,
  preparePagesCommand = prepareAgentPagesCommand,
  preparePreviewCommand = prepareAgentPreviewCommand,
  prepareSessionCommand = prepareAgentSessionCommand,
  project = {},
  runtime = null,
  sessionId = "",
  worktreePath = ""
}) {
  const normalizedSessionId = toText(sessionId);
  if (!gitCommand || !normalizedSessionId) {
    return {
      env: {},
      hostWrapperDir: "",
      ok: false,
      shimDirs: []
    };
  }
  const git = await prepareGitCommand({
    commandService: gitCommand,
    env: gitEnvironment,
    sessionId: normalizedSessionId,
    stateRoot: toText(runtime?.stateRoot)
  });
  if (git?.ok !== true || !toText(git.hostWrapperDir)) {
    throw commandBoundaryError("Git");
  }
  const steps = [{ name: "Git", result: git }];
  const optionalSteps = await Promise.all([
    agentSessionCommand ? prepareSessionCommand({
      commandService: agentSessionCommand,
      sessionId: normalizedSessionId,
      wrapperHostDir: git.hostWrapperDir
    }).then((result) => ({
      name: "shell execution",
      result
    })) : null,
    agentPreviewCommand ? preparePreviewCommand({
      commandService: agentPreviewCommand,
      env,
      project: normalizeObject(project),
      sessionId: normalizedSessionId,
      worktreePath,
      wrapperHostDir: git.hostWrapperDir
    }).then((result) => ({
      name: "preview",
      result
    })) : null,
    agentEnvCommand ? prepareEnvironmentCommand({
      commandService: agentEnvCommand,
      sessionId: normalizedSessionId,
      wrapperHostDir: git.hostWrapperDir
    }).then((result) => ({
      name: "environment",
      result
    })) : null,
    agentDatabaseCommand ? prepareDatabaseCommand({
      commandService: agentDatabaseCommand,
      sessionId: normalizedSessionId,
      wrapperHostDir: git.hostWrapperDir
    }).then((result) => ({
      name: "database",
      result
    })) : null,
    agentPagesCommand ? preparePagesCommand({
      commandService: agentPagesCommand,
      sessionId: normalizedSessionId,
      wrapperHostDir: git.hostWrapperDir
    }).then((result) => ({
      name: "pages",
      result
    })) : null
  ].filter(Boolean));
  steps.push(...optionalSteps);
  const unavailable = steps.find((step) => step.result?.ok !== true);
  if (unavailable) {
    throw commandBoundaryError(unavailable.name);
  }
  const hostWrapperDir = toText(git.hostWrapperDir);
  // vibe64-helper's services, its own groups other packages registered and a host's own groups run through the session
  // command, so they are listed only beside it.
  const sessionGroups = agentSessionCommand ? agentSessionCommand.helperGroups : NO_HELPER_COMMAND_GROUPS;
  const helper = await prepareHelperCommand({ wrapperHostDir: hostWrapperDir, env, sessionGroups });
  if (helper?.ok !== true) {
    throw commandBoundaryError("helper");
  }
  const filePaths = runtime ? runtime.store.paths(normalizedSessionId) : null;
  const dropZoneRoot = toText(filePaths?.dropZoneRoot);
  const projectBackupsRoot = toText(filePaths?.projectBackupsRoot);
  const projectDropZoneRoot = toText(filePaths?.projectDropZoneRoot);
  if (projectBackupsRoot || projectDropZoneRoot) await runtime.store.prepareProjectFileAreas();
  // Which project and session a command runs in, for tools that name what they make by it (a host's sign-ins, say).
  const { slug, name } = normalizeObject(project);
  const projectSlug = toText(slug || name);
  return {
    env: Object.assign(
      {},
      genesisParserEnvironment({ environment: env }),
      ...steps.map((step) => normalizeObject(step.result?.env)),
      dropZoneRoot ? {
        VIBE64_DROP_ZONE: dropZoneRoot
      } : {},
      projectDropZoneRoot ? { VIBE64_PROJECT_DROP_ZONE: projectDropZoneRoot } : {},
      projectBackupsRoot ? { VIBE64_PROJECT_BACKUPS: projectBackupsRoot } : {},
      projectSlug ? { VIBE64_PROJECT: projectSlug } : {},
      { VIBE64_SESSION_ID: normalizedSessionId }
    ),
    hostWrapperDir,
    ok: true,
    shimDirs: withGenesisCommandShim([hostWrapperDir])
  };
}

/**
 * The terminals service's `prepareSessionCommandEnvironment`: a session's managed commands for a command a host runs in
 * that session for itself (a check, say), as the session's AI engines get them. It answers the env that names the
 * session's controls, and the folder of its wrappers (vibe64-helper among them), first in `shimDirs`, which
 * runVibe64Command puts first on the command's PATH. The session's close releases them, as it does an engine's
 * (closeAgentSessionCommandEnvironment).
 * @param {object} services
 * @param {object} services.commands the terminals' command services (serviceCommandServices.js)
 * @param {RuntimeEnv} services.env the terminals' env, which an engine's commands start from too
 * @param {{ readCurrentProject: () => Promise<object> }} services.project
 */
function createSessionCommandEnvironment({ commands, env, project }) {
  /**
   * @param {{ runtime: object, session: object, sessionId: string }} input the session's project runtime, its record
   *   (whose source the commands work in) and its id
   * @returns {Promise<{ env: Record<string, string>, hostWrapperDir: string, shimDirs: string[] }>}
   */
  return async function prepareSessionCommandEnvironment({ runtime, session, sessionId }) {
    const prepared = await prepareAgentSessionCommandEnvironment({
      agentDatabaseCommand: commands.agentDatabaseCommand,
      agentEnvCommand: commands.agentEnvCommand,
      agentPagesCommand: commands.agentPagesCommand,
      agentPreviewCommand: commands.agentPreviewCommand,
      agentSessionCommand: commands.agentSessionCommand,
      env,
      gitCommand: commands.codexGitCommand,
      project: await project.readCurrentProject(),
      runtime,
      sessionId,
      worktreePath: sessionSourcePath(session)
    });
    if (prepared?.ok !== true) throw commandBoundaryError("session");
    return { env: prepared.env, hostWrapperDir: prepared.hostWrapperDir, shimDirs: prepared.shimDirs };
  };
}

export {
  agentSessionCommandEnvironmentIsHealthy,
  closeAgentSessionCommandEnvironment,
  createSessionCommandEnvironment,
  prepareAgentSessionCommandEnvironment,
  prepareOpenCodeSessionCommandEnvironment
};
