import { mkdir, realpath } from "node:fs/promises";
import path from "node:path";
import { claudeModelConfiguration } from "@jskit-ai/assistant-core/server/claude-process";
import { codexAppServerRuntimeBaseDir } from "@local/vibe64-runtime/server/codexAppServerAgent";
import { vibe64AgentExecutionProfileAuditSnapshot } from "@local/vibe64-runtime/shared";
import {
  vibe64HostContextEnvironment,
  vibe64HostContextRegistry,
  withGenesisCommandShim
} from "@local/vibe64-genesis/server";
import { AI_PURPOSE_AGENT_TURN, AI_PURPOSE_HELPER_SHARED, aiHelperPurpose } from "@local/vibe64-execution/shared/aiPurpose";
import { readFileBeneath, realPathBeneath, writeFileBeneath } from "@local/vibe64-execution/server/filesBeneath";
import { claudeFlagSettings } from "./claudeCodeProcess.js";
import { loadProjectExecutionEnv } from "./projectExecutionEnv.js";
import { terminalInputGitActor } from "./sessionGitCommandActor.js";
import {
  readTestMachineChecks, reportGenesisGuidanceUnavailable, reportHostGuidanceCut, sessionGuidanceInput, withTestMachineChecks
} from "./sessionGuidanceInput.js";
import { NO_CHECK_RUNNER } from "./planItemChecks.js";
import { settledSessionGuidance } from "./settledSessionGuidance.js";
import { claudeConversationError, claudeTerminalNamespace } from "./terminalShared.js";
import { sessionIsClosing } from "@local/vibe64-runtime/server/sessionLifecycle";
import { learningSessionExecutionRoot } from "./mainConversationContext.js";
import {
  closeTerminalSession, readTerminalSession, resizeTerminalSession,
  subscribeTerminalSession, writeTerminalSessionText
} from "@local/vibe64-execution/server/terminalSessions";

/** @typedef {import("@jskit-ai/kernel/server/types").RuntimeEnv} RuntimeEnv */
/** @typedef {import("@jskit-ai/kernel/server/types").RuntimeLogger} RuntimeLogger */
/** @typedef {import("@local/vibe64-project/server/types").ProjectService} ProjectService */
/** @typedef {import("@local/vibe64-core/server/types").CodexProviderConnectionStore} CodexProviderConnectionStore */
/** @typedef {import("./types.js").AgentDatabaseCommandService} AgentDatabaseCommandService */
/** @typedef {import("./types.js").AgentPagesCommandService} AgentPagesCommandService */
/** @typedef {import("./types.js").AgentEnvCommandService} AgentEnvCommandService */
/** @typedef {import("./types.js").AgentPreviewCommandService} AgentPreviewCommandService */
/** @typedef {import("./types.js").AgentSessionCommandService} AgentSessionCommandService */
/** @typedef {import("./types.js").CodexGitCommandService} CodexGitCommandService */
/** @typedef {typeof import("./agentCommandEnvironment.js").prepareAgentSessionCommandEnvironment} PrepareAgentSessionCommandEnvironment */
/** @typedef {typeof import("@local/vibe64-execution/server").runVibe64Command} RunVibe64Command */
/** @typedef {typeof import("@local/vibe64-execution/server").stopVibe64RestoredService} StopVibe64RestoredService */

const ENGINE = "claude";

/**
 * What a Claude process is for: a helper's workload ("helper:prompt_hint"), a helper scope's feature by its name
 * ("hints_<id>"), or a chat's agent turn.
 * @param {{ workloadId?: string } | null} profile
 * @param {{ assistantScope?: { id?: string } | null }} context
 */
function claudeAiPurpose(profile, context) {
  if (profile?.workloadId) return aiHelperPurpose(profile.workloadId);
  const feature = /^([a-z][a-z0-9-]{0,40})_/u.exec(String(context.assistantScope?.id || ""))?.[1];
  if (context.assistantScope) return feature ? aiHelperPurpose(feature) : AI_PURPOSE_HELPER_SHARED;
  return AI_PURPOSE_AGENT_TURN;
}

/** Claude's settings, read from the file's text: a file that is not a JSON object is refused in words that name it and say what to do. */
function claudeSettingsRecord(source) {
  let settings = null;
  try {
    settings = JSON.parse(source);
  } catch {
    settings = null;
  }
  if (settings === null || typeof settings !== "object" || Array.isArray(settings)) {
    throw claudeConversationError(
      "Claude's settings file (.claude.json) is damaged. Repair or remove it, then open the terminal again.",
      { code: "vibe64_claude_settings_unreadable" }
    );
  }
  return settings;
}

/**
 * Interactive Claude asks first-run setup (including a login choice) and
 * whether to trust the folder until its settings record both. Headless chat
 * never records them, so a signed-in session would otherwise open the terminal
 * at those prompts instead of the conversation. Vibe64 already admitted the
 * session's folder, so the terminal records the same decisions. Claude runs as
 * the session and can write its home, so the file is read and written only
 * inside that folder: a link to a place outside it (the editor's own state,
 * another project) is refused rather than read and written back into the home.
 * A link to a file inside the home (a person's dotfiles kept there) stays: the
 * marks are written to the file it names.
 */
async function markClaudeTerminalReady(env, credentialHome, workdir) {
  const home = env?.CLAUDE_CONFIG_DIR || credentialHome.home;
  const area = "Claude's settings folder";
  // Where the settings are kept below the home: .claude.json, or the file inside the home a link there names.
  let kept = ".claude.json";
  let source = null;
  try {
    kept = path.relative(await realpath(home), await realPathBeneath(home, kept, { area }));
    source = await readFileBeneath(home, kept, { area, encoding: "utf8" });
  } catch (cause) {
    if (cause.code !== "ENOENT") throw cause;
  }
  const settings = source === null ? {} : claudeSettingsRecord(source);
  const folders = [...new Set([path.resolve(workdir), await realpath(workdir).catch(() => path.resolve(workdir))])];
  const projects = settings.projects || {};
  if (settings.hasCompletedOnboarding === true &&
      folders.every(folder => projects[folder]?.hasTrustDialogAccepted === true)) return;
  for (const folder of folders) projects[folder] = { ...projects[folder], hasTrustDialogAccepted: true };
  await mkdir(home, { recursive: true, mode: 0o700 });
  await writeFileBeneath(home, kept, `${JSON.stringify({ ...settings, hasCompletedOnboarding: true, projects }, null, 2)}\n`, {
    area,
    directoryMode: 0o700,
    fileMode: 0o600
  });
}

/**
 * Vibe64's selected settings, managed command environment and Genesis host facts.
 * @param {object} dependencies
 * @param {RuntimeEnv} dependencies.env
 * @param {RuntimeLogger} dependencies.logger
 * @param {ProjectService} dependencies.project
 * @param {() => string} dependencies.command
 * @param {object} dependencies.credentialHome
 * @param {RunVibe64Command} dependencies.commandRunner
 * @param {StopVibe64RestoredService} dependencies.stopExecution
 * @param {CodexProviderConnectionStore} dependencies.providerConnections
 * @param {PrepareAgentSessionCommandEnvironment} dependencies.prepareCommandEnvironment
 * @param {CodexGitCommandService} dependencies.codexGitCommand
 * @param {AgentDatabaseCommandService} dependencies.agentDatabaseCommand
 * @param {AgentEnvCommandService} dependencies.agentEnvCommand
 * @param {AgentPagesCommandService} dependencies.agentPagesCommand
 * @param {AgentPreviewCommandService} dependencies.agentPreviewCommand
 * @param {AgentSessionCommandService} dependencies.agentSessionCommand
 * @param {import("./types.js").CheckRunner | null} [dependencies.checkRunner] the host's, asked as each chat's guidance is
 *   built whether a test machine takes the workspace's checks (sessionGuidanceInput.js)
 */
function createClaudeConversationEnvironment({
  env,
  logger,
  project,
  command,
  credentialHome,
  commandRunner,
  stopExecution,
  providerConnections,
  prepareCommandEnvironment,
  codexGitCommand,
  agentDatabaseCommand,
  agentEnvCommand,
  agentPagesCommand,
  agentPreviewCommand,
  agentSessionCommand,
  checkRunner = NO_CHECK_RUNNER
}) {
  async function guidanceInstructions(entry, workdir) {
    return settledSessionGuidance({ workdir, promptContext: await sessionGuidance(entry) }, {
      onGenesisUnavailable: reportGenesisGuidanceUnavailable(logger, { engineId: ENGINE, sessionId: entry.context.sessionId }),
      onHostGuidanceCut: reportHostGuidanceCut(logger, { engineId: ENGINE, sessionId: entry.context.sessionId })
    });
  }

  async function sessionGuidance(entry) {
    return withTestMachineChecks(sessionGuidanceInput({
      conversationKind: entry.main ? "main" : "temporary",
      env,
      commands: { agentDatabaseCommand, agentEnvCommand, agentPagesCommand, agentPreviewCommand, codexGitCommand }
    }), await readTestMachineChecks(checkRunner));
  }

  async function sessionGuidanceEnvironment(entry) {
    if (await learningSessionExecutionRoot(entry.context.runtime, entry.context.sessionId)) return {};
    const runtimeRoot = codexAppServerRuntimeBaseDir({ env });
    const registry = await vibe64HostContextRegistry(runtimeRoot);
    await registry.register(entry.id, await sessionGuidance(entry), entry.context.workdir);
    return vibe64HostContextEnvironment(runtimeRoot);
  }

  async function prepareSessionEnvironment(context, projectRecord) {
    if (await learningSessionExecutionRoot(context.runtime, context.sessionId)) {
      return { env: {}, shimDirs: [] };
    }
    const prepared = await prepareCommandEnvironment({
      env,
      gitCommand: codexGitCommand,
      agentDatabaseCommand,
      agentEnvCommand,
      agentPagesCommand,
      agentPreviewCommand,
      agentSessionCommand,
      project: projectRecord,
      runtime: context.runtime,
      sessionId: context.sessionId,
      worktreePath: context.workdir
    });
    if (prepared.ok !== true) throw claudeConversationError("Claude's session command environment could not be prepared.", { code: "vibe64_claude_command_environment_failed" });
    // The project's Env goes to the gateway as the project's, never in the
    // editor's own env, where its AUTH_* and NODE_ENV would not pass.
    return {
      ...prepared,
      projectEnv: await loadProjectExecutionEnv({ project, session: context.session, target: "claude" })
    };
  }

  async function prepareConfiguration(entry, input = {}) {
    const selection = entry.context.selection;
    const profile = input.executionProfile ? vibe64AgentExecutionProfileAuditSnapshot(input.executionProfile) : null;
    const external = await providerConnections.claudeProviderSettings(selection.modelProviderId);
    const configuration = claudeModelConfiguration({
      providerId: selection.modelProviderId,
      model: profile?.model || selection.modelId
    }, external);
    const flagSettings = claudeFlagSettings({
      toolFree: Boolean(profile || entry.context.assistantScope),
      effort: profile ? profile.thinking : selection.variantId,
      providerEnv: configuration.env
    });
    // Goal Set/Resume can prepare the native process before an authored turn.
    // Retain the same discovery protocol; execution still requires that turn's
    // admitted native tool identity and freshly authorized action catalogue.
    const schemas = entry.command?.tools?.schemas || (entry.main && !profile && !entry.context.assistantScope
      ? entry.context.applicationTools?.schemas : undefined);
    const applicationTools = Boolean(schemas);
    if (applicationTools) entry.toolSchemas = schemas;
    const identity = JSON.stringify(applicationTools
      ? [selection, profile, input.outputSchema, entry.accountIdentity, entry.toolSchemas]
      : [selection, profile, input.outputSchema, entry.accountIdentity]);
    // A source-less learning root has no project guidance to read.
    const learningRoot = await learningSessionExecutionRoot(entry.context.runtime, entry.context.sessionId);
    let systemPrompt = entry.context.assistantScope?.stableContext || (profile
      ? "Complete only the supplied task."
      : learningRoot ? ""
        : await guidanceInstructions(entry, entry.context.workdir));
    if (applicationTools && entry.main && !entry.context.runtime.learningScope && !profile && !entry.context.assistantScope) {
      systemPrompt += "\n\nYou cannot create a goal through Claude's application tools. When the human asks you to create or set a goal, explain that they need to use the chat UI: choose Set goal, enter the objective, then choose Start goal. Offer a concise objective they can paste. If an unfinished goal already exists, explain Continue above the message box for continuing it or Cancel goal before setting a different one. Do not claim that stating an objective creates a goal.";
      systemPrompt += "\n\nWhen the human explicitly asks to pause the goal, finish any requested checkpoint and drain delegated work, then use the application action vibe64.terminals.main-goal.pause through the application tools. Saying paused does not pause the goal. Do not invoke Pause merely because work is unfinished, delegated work is running, or prerequisites are missing. When the human explicitly asks to resume or continue a paused, blocked or waiting goal (for example \"continue\" after asking you to pause it), use the application action vibe64.terminals.main-goal.resume through the application tools, then end your reply briefly: the goal continues once this turn ends. Saying resumed does not resume the goal. Do not invoke Resume merely because work is unfinished. When a concrete external prerequisite prevents all useful work, use vibe64.terminals.main-goal.block with a short reason explaining what must change before Resume. Do not mark a goal blocked while delegated/background agents or checks are still working; wait for their results. Do not repeatedly answer that you are waiting for missing human input.";
    }
    return {
      systemPrompt,
      contextIdentity: identity,
      settings: flagSettings,
      model: configuration.model,
      instructionMode: entry.context.assistantScope || profile ? "replace" : "append",
      liveUpdateIdentity: profile ? undefined : JSON.stringify(applicationTools
        ? [input.outputSchema ?? null, entry.toolSchemas] : input.outputSchema ?? null),
      profile,
      external,
      outputSchema: input.outputSchema,
      selection,
      ...(applicationTools ? { applicationTools: true } : {})
    };
  }

  /**
   * A finished turn renders the guidance its changes need while the person reads its answer, so the next idle
   * admission takes it (prepareConfiguration's guidance, for the conversations that carry the project's).
   * @param {object} entry
   */
  async function refreshGuidance(entry) {
    if (entry.profile || entry.context.assistantScope || sessionIsClosing(entry.context.session)) return;
    if (await learningSessionExecutionRoot(entry.context.runtime, entry.context.sessionId)) return;
    await guidanceInstructions(entry, entry.context.workdir);
  }

  async function prepareProcess(_entry, { profile }, ctx) {
    // A session's process belongs to its project; Resources show it there.
    const projectRecord = ctx.assistantScope ? null : await project.readCurrentProject();
    let prepared = { env: ctx.assistantScope?.environment || {}, shimDirs: [] };
    if (!ctx.assistantScope && !profile && codexGitCommand) {
      prepared = await prepareSessionEnvironment(ctx, projectRecord);
    }
    return {
      ...prepared,
      projectSlug: projectRecord?.slug || "",
      workdir: profile || ctx.assistantScope ? credentialHome.home : ctx.workdir
    };
  }

  async function configureProcess(entry, {
    instructionArguments,
    model,
    profile,
    external,
    outputSchema,
    selection,
    applicationTools
  }, {
    context: ctx,
    prepared
  }) {
    const guidanceEnvironment = !profile && !ctx.assistantScope ? await sessionGuidanceEnvironment(entry) : {};
    return {
      command: command(),
      commandRunner,
      stopExecution,
      credentialHome,
      env: { ...env, ...prepared.env, ...guidanceEnvironment },
      projectEnv: prepared.projectEnv || {},
      shimDirs: !profile && !ctx.assistantScope && ctx.runtime?.learningScope?.noExercise !== true
        ? withGenesisCommandShim(prepared.shimDirs)
        : prepared.shimDirs,
      model: external ? "" : model,
      effort: profile ? profile.thinking : selection.variantId,
      toolFree: Boolean(profile || ctx.assistantScope),
      outputSchema,
      ...(applicationTools ? { applicationTools: true } : {}),
      instructionArguments,
      execution: {
        ownerId: entry.id,
        sessionId: ctx.sessionId,
        projectSlug: prepared.projectSlug,
        aiPurpose: claudeAiPurpose(profile, ctx)
      }
    };
  }

  async function configureTerminal(entry, ctx) {
    const guidanceEnvironment = await sessionGuidanceEnvironment(entry);
    const external = await providerConnections.claudeProviderSettings(ctx.selection.modelProviderId);
    const configuration = claudeModelConfiguration({ providerId: ctx.selection.modelProviderId, model: ctx.selection.modelId }, external);
    return {
      get systemPrompt() {
        return guidanceInstructions(entry, ctx.workdir);
      },
      get model() {
        return configuration.model;
      },
      get effort() {
        return ctx.selection.variantId;
      },
      /**
       * The terminal opens in Vibe64's bypass mode; skip Claude's warning for it.
       */
      get settings() {
        return { ...claudeFlagSettings({ terminal: true }), skipDangerousModePermissionPrompt: true };
      },
      permissionMode: "bypassPermissions",
      get env() {
        return { ...guidanceEnvironment, ...configuration.env };
      }
    };
  }

  function createTerminalAccess(conversations, recordGitActor) {
    async function startTerminal(context, input = {}) {
      const entry = await conversations.acquire(context);
      await conversations.stopForTerminal(entry, {
        get sessionClosing() {
          return sessionIsClosing(entry.context.session);
        }
      });
      const ctx = entry.context;
      let prepared = { env: {}, shimDirs: [] };
      if (codexGitCommand) {
        // The terminal's commands belong to its project, as the chat's do (prepareProcess).
        prepared = await prepareSessionEnvironment(ctx, await project.readCurrentProject());
      }
      const actor = await recordGitActor({
        env,
        overwrite: true,
        reason: "agent-terminal",
        runtime: ctx.runtime,
        session: ctx.session,
        sourceRoot: ctx.workdir,
        threadId: entry.id,
        vibe64User: ctx.vibe64User,
        workdir: ctx.workdir
      });
      if (actor?.ok === false) throw claudeConversationError(actor.error, { code: actor.code });
      const terminal = await conversations.prepareTerminal(entry, ctx);
      await markClaudeTerminalReady(env, credentialHome, ctx.workdir);
      return commandRunner({
        actor: "app",
        command: command(),
        args: terminal.args,
        baseEnv: { ...env, ...prepared.env, ...terminal.env },
        credentialHome,
        inheritProcessEnv: false,
        cwd: ctx.workdir,
        allowedRoots: [ctx.workdir],
        envPolicy: "auth",
        project: { runtimeConfigEnv: prepared.projectEnv || {} },
        purpose: "assistant",
        mode: "pty",
        execution: { aiPurpose: AI_PURPOSE_AGENT_TURN, label: `Claude Code terminal (${AI_PURPOSE_AGENT_TURN})` },
        shimDirs: withGenesisCommandShim(prepared.shimDirs),
        runtimes: ["operator-clis", "node26"],
        session: ctx.session,
        terminal: {
          namespace: claudeTerminalNamespace(ctx.sessionId),
          maxRunning: 1,
          reuseRunning: true,
          commandPreview: "claude",
          metadata: { engineId: ENGINE, sessionId: ctx.sessionId },
          ...input.size
        }
      });
    }

    function readTerminal(
      context,
      input
    ) {
      return readTerminalSession(input.terminalSessionId, { namespace: claudeTerminalNamespace(context.sessionId) });
    }

    function closeTerminal(
      context,
      input
    ) {
      return closeTerminalSession(input.terminalSessionId, { namespace: claudeTerminalNamespace(context.sessionId) });
    }

    function resizeTerminal(
      context,
      input
    ) {
      return resizeTerminalSession(input.terminalSessionId, input.size, { namespace: claudeTerminalNamespace(context.sessionId) });
    }

    function subscribeTerminal(
      context,
      input
    ) {
      return subscribeTerminalSession(
        input.terminalSessionId,
        input.subscriber,
        { namespace: claudeTerminalNamespace(context.sessionId) }
      );
    }

    /**
     * Typed input is its person's instruction, so its Git and gh commands run as them, as a new turn's do; never as
     * whoever opened the terminal (sessionGitCommandActor.js, terminalInputGitActor).
     */
    async function writeTerminal(
      context,
      input
    ) {
      if (input.input?.trackGitActor) {
        const entry = await conversations.acquire(context);
        const ctx = entry.context;
        const actor = await recordGitActor({
          env,
          ...terminalInputGitActor(ctx.vibe64User),
          reason: "claude-terminal-input",
          runtime: ctx.runtime,
          session: ctx.session,
          sourceRoot: ctx.workdir,
          threadId: entry.id,
          workdir: ctx.workdir
        });
        if (actor?.ok === false) return actor;
      }
      return writeTerminalSessionText(input.terminalSessionId, input.data, { namespace: claudeTerminalNamespace(context.sessionId) });
    }

    return Object.freeze({
      startTerminal,
      readTerminal,
      closeTerminal,
      resizeTerminal,
      subscribeTerminal,
      writeTerminal
    });
  }

  return Object.freeze({
    prepareConfiguration,
    refreshGuidance,
    prepareProcess,
    configureProcess,
    configureTerminal,
    createTerminalAccess
  });
}

export { claudeAiPurpose, createClaudeConversationEnvironment, markClaudeTerminalReady };
