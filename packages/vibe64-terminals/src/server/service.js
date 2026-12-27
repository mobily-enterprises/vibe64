import path from "node:path";
import { createGenesisPassRun } from "./genesisPassRun.js";
import { GENESIS_USER_PATH_TIMEOUT_MS, inspectGenesisSkills } from "@local/vibe64-genesis/server";
import { createCodexProviderConnectionStore } from "@local/vibe64-core/server/codexProviderConnections";
import { logOperationalEvent } from "@local/vibe64-core/server/logging";
import { studioAppVersion } from "@local/vibe64-core/server/studioRoots";
import { readClaudeCodeAuthStatus } from "@local/studio-terminal-core/server/claudeRuntime";
import { claudeConfigRoot } from "./claudeCodeProcess.js";
import { codexRuntimeContext } from "@local/studio-terminal-core/server/codexRuntimeContext";
import { throwIfAgentWriteBusy } from "@local/vibe64-runtime/server/agentWriteLock";
import { vibe64AssistantSelectionFromMetadata } from "@local/vibe64-runtime/shared";
import { createPreviewDiagnosticRecorder } from "./previewDiagnostics.js";
import { createAssistantRouting } from "./assistantRouting.js";
import { NO_CHECK_RUNNER, sweepPlanCheckCopies } from "./planItemChecks.js";
import { createTurnShellRuns } from "./wholeSuiteRuns.js";
import { createSessionConversations } from "./sessionConversations.js";
import { discardAssistantChangeoverMessage, requireCompletedConversationRewind, requireOwnDeliveryResult } from "./assistantChangeover.js";
import { createProviderUsage } from "./providerUsage.js";
import { createSessionNaming } from "./sessionNaming.js";
import { createTerminalControls } from "./terminalControls.js";
import { blockMainGoal, pauseMainGoal, resumeMainGoal } from "./mainGoalControl.js";
import { createWorkspaceSetupRunner } from "./workspaceSetup.js";
import { createSessionPromptHintsService } from "./sessionPromptHints.js";
import { AGENT_WRITE_WAIT_MS, createServiceSessionAccess } from "./serviceSessionAccess.js";
import { createServiceState } from "./serviceState.js";
import { createServerRun } from "./turnInterruptions.js";
import { createServiceTurnRecovery } from "./serviceTurnRecovery.js";
import { createServiceGoalsAfterAccountSet } from "./serviceGoalsAfterAccountSet.js";
import { createServiceTurnLimitResume } from "./serviceTurnLimitResume.js";
import { createServiceWorkspacePreparation } from "./serviceWorkspacePreparation.js";
import { createServiceAssistantContext } from "./serviceAssistantContext.js";
import { createServiceAssistantPreparation } from "./serviceAssistantPreparation.js";
import { createServiceSessionTerminals } from "./serviceSessionTerminals.js";
import { createServiceGoals } from "./serviceGoals.js";
import { createMainTurnAuthority } from "./mainTurnAuthority.js";
import { createServiceAssistant } from "./serviceAssistant.js";
import { createServiceMainConversationHost } from "./serviceMainConversationHost.js";
import { createServiceAgentConversations } from "./serviceAgentConversations.js";
import { createProblemReportSessionReader } from "./problemReport/problemReportSession.js";
import { createServiceSessionWork } from "./serviceSessionWork.js";
import { clearDeliveredMainChatNote, createMainChatNote, messageWithMainChatNote, pendingMainChatNote } from "./mainChatNote.js";
import { prepareConnectedRepositories } from "./serviceSessionConnectedCopies.js";
import { sendWithPersonActs } from "./personActs.js";
import { createServiceSessionWorkInspection } from "./serviceSessionWorkInspection.js";
import { createServiceProjectRuntime } from "./serviceProjectRuntime.js";
import { createServiceShutdown } from "./serviceShutdown.js";
import { createServiceHostSlots } from "./serviceHostSlots.js";
import { createServiceTurnPublication } from "./serviceTurnPublication.js";
import { createServiceCommandServices } from "./serviceCommandServices.js";
import { NO_PREVIEW_LAUNCH_HOST } from "./previewLaunchHost.js";
import { createSessionCommandEnvironment } from "./agentCommandEnvironment.js";
import { createServiceAgentProviders } from "./serviceAgentProviders.js";
import { sessionAssistantWorking } from "./serviceSessionRecords.js";
import { createProjectPasses } from "./projectPasses.js";
import { createHeldAgentSessionPreparation } from "./heldAgentSessionPreparation.js";
import { createRestartResumeQueue } from "./restartResumeQueue.js";
import { createHeldProjectRuntimeOpen } from "./heldProjectRuntimeOpen.js";
import { createServicePlannedRestart } from "./servicePlannedRestart.js";
import { readPlanState } from "./assistantWorkPlan.js";
import { noteQueuedPlanToSender } from "./projectPlanQueue.js";
import { configureSpeakerCommitIdentity } from "./sessionCommitIdentityRecord.js";
import { createAccountGitIdentityStore } from "@local/vibe64-core/server/accountGitIdentities";
import {
  GITHUB_ACCOUNT_MODE_LOCAL,
  normalizeGithubAccountMode,
  VIBE64_GITHUB_ACCOUNT_MODE_ENV
} from "@local/vibe64-execution/server";

/**
 * The session's Main chat plan's record (`{ on, phase, at, part?, waiting?, automaticFix? }`, null when the plan isn't
 * running), which the session list and sessions.inspect read once per session: whether it is Checking, waiting or paused.
 */
function sessionPlanState(sessionId, { runtime }) {
  return readPlanState({ runtime: { store: runtime.store }, session: { sessionId } });
}

/** @typedef {import("./types.js").ServiceGoals} ServiceGoals */
/** @typedef {import("./types.js").ServiceAssistant} ServiceAssistant */
/** @typedef {import("./types.js").ServiceMainConversationHost} ServiceMainConversationHost */
/** @typedef {import("./types.js").AssistantRouting} AssistantRouting */
/** @typedef {import("./types.js").SessionConversations} SessionConversations */
/** @typedef {import("./types.js").ConversationTurnPublishers} ConversationTurnPublishers */
/** @typedef {import("@jskit-ai/kernel/server/types").ActionCatalogue} ActionCatalogue */
/** @typedef {import("@jskit-ai/kernel/server/types").RuntimeEnv} RuntimeEnv */
/** @typedef {import("@jskit-ai/kernel/server/types").RuntimeLogger} RuntimeLogger */
/** @typedef {import("@local/vibe64-project/server/types").ProjectService} ProjectService */
/** @typedef {import("./types.js").ProjectRuntimeChangedPublisher} ProjectRuntimeChangedPublisher */
/** @typedef {import("./types.js").ProjectServices} ProjectServices */
/** @typedef {import("./types.js").StagingEnvironmentProvider} StagingEnvironmentProvider */
/** @typedef {import("./types.js").SavedEnvValueLinks} SavedEnvValueLinks */
/** @typedef {import("./types.js").RunVibe64Command} RunVibe64Command */
/** @typedef {import("./types.js").TerminalSessionChangedPublishers} TerminalSessionChangedPublishers */

/**
 * @param {object} input
 * @param {object} input.codexTerminalController a host's Codex terminal settings
 * @param {RuntimeEnv} input.env
 */
function selfTargetCodexAppServerProviderOptions({ codexTerminalController, env }) {
  const context = codexRuntimeContext({
    env,
    providerOptions: codexTerminalController.codexAppServerProviderOptions || {},
    toolHomeSource: codexTerminalController.codexToolHomeSource || ""
  });
  if (context?.ok === false) {
    throw new Error(context.error || "Codex runtime context could not be resolved.");
  }
  return context.providerOptions;
}

/**
 * Logs one step of a message's routing time.
 * @param {RuntimeLogger} logger
 * @param {{ elapsedMs: number }} event
 */
function logRoutingTiming(logger, event) {
  // Timing is diagnostic only; a failing log sink must not fail the send.
  try {
    logOperationalEvent(logger, event.elapsedMs >= 1000 ? "warn" : "info", {
      event: "vibe64.agent_message.routing_timing",
      component: "vibe64.agent_message",
      ...event
    }, "Assistant routing timing.");
  } catch {
    // Ignore: timing diagnostics are best-effort.
  }
}

/**
 * The chat's Passes list, read from the session's source.
 * @param {import("./types.js").ServiceSessionAccess} sessionAccess
 * @param {(change: { sessionId: string, sourceRoot: string }) => unknown} ledgerChanged updates the session's pass pages,
 *   which the command services built after it make
 */
function sessionPasses(sessionAccess, ledgerChanged) {
  return createProjectPasses({
    sessionContext: (sessionId) => sessionAccess.sessionContext(sessionId),
    ledgerChanged
  });
}

/**
 * The sessions owner's conversation size limit as routing reads it (its measure, a person's message waiting, filled at
 * its setup) with Zap context: a pass's full conversation is zapped at a turn's end and the pass carried on
 * (passConversationZap.js). Unfilled, nothing is measured.
 * @param {import("./types.js").ServiceState} state
 * @param {() => { zapAgentConversation: Function }} conversations the agent conversations, made after routing, whose
 *   zapAgentConversation is Zap context
 */
function routingConversationLimit(state, conversations) {
  return {
    // readable-check: allow optional-call - cycle: vibe64.sessions requires vibe64.terminals
    measure: async (binding, options) => await state.slots.conversationLimit?.measure(binding, options) ?? null,
    // readable-check: allow optional-call - cycle: vibe64.sessions requires vibe64.terminals
    messageWaiting: async (sessionId, store) => await state.slots.conversationLimit?.messageWaiting(sessionId, store) ?? false,
    zap: (...args) => conversations().zapAgentConversation(...args)
  };
}

/**
 * The host slots the service hands out as they are: the assistant runtime's configuration, the host's person lookups,
 * and the setter seams that break module cycles.
 * @param {ReturnType<typeof createServiceHostSlots>} hostSlots
 */
function hostSlotSurface(hostSlots) {
  return {
    configureAssistantRuntime: hostSlots.configureAssistantRuntime,
    personActionContext: hostSlots.personActionContext,
    resolvePerson: hostSlots.resolvePerson,
    // readable-check: allow setter-seam - cycle: vibe64.source-editor requires vibe64.terminals
    setSourceEditorProvider: hostSlots.setSourceEditorProvider,
    // readable-check: allow setter-seam - cycle: vibe64.sessions requires vibe64.terminals
    setConversationLimit: hostSlots.setConversationLimit,
    // readable-check: allow setter-seam - cycle: vibe64.sessions requires vibe64.terminals
    setPlanCompleted: hostSlots.setPlanCompleted,
    // readable-check: allow setter-seam - cycle: vibe64.sessions requires vibe64.terminals
    setSessionSave: hostSlots.setSessionSave,
    // readable-check: allow setter-seam - cycle: vibe64.sessions requires vibe64.terminals
    setSessionStart: hostSlots.setSessionStart,
    // readable-check: allow setter-seam - cycle: vibe64.sessions requires vibe64.terminals
    setSessionUpdate: hostSlots.setSessionUpdate,
    // readable-check: allow setter-seam - cycle: vibe64.colleague requires vibe64.terminals
    setColleagueTurnRunning: hostSlots.setColleagueTurnRunning,
    // readable-check: allow setter-seam - cycle: vibe64.database-tools requires vibe64.terminals
    setDatabaseToolsProvider: hostSlots.setDatabaseToolsProvider,
    // readable-check: allow setter-seam - cycle: vibe64.problem-reports requires vibe64.terminals
    setProblemReports: hostSlots.setProblemReports,
    // readable-check: allow setter-seam - cycle: vibe64.secret-questions requires vibe64.terminals
    setSecretQuestions: hostSlots.setSecretQuestions,
    // readable-check: allow setter-seam - cycle: vibe64.pages requires vibe64.terminals
    setPagesProvider: hostSlots.setPagesProvider,
    // readable-check: allow setter-seam - cycle: vibe64.browser-loan requires vibe64.terminals
    registerBuiltInHelperCommandGroup: hostSlots.registerBuiltInHelperCommandGroup
  };
}

/**
 * The balance and quota reads of the AI providers the service's turns use: an OpenCode selection's key from the
 * assistant runtime, any other from the Codex provider connections.
 * @param {object} parts
 * @param {import("./types.js").ServiceState} parts.state
 * @param {ReturnType<typeof createCodexProviderConnectionStore>} parts.codexProviderConnections
 * @param {RuntimeLogger} parts.logger
 * @param {typeof fetch} parts.fetchProviderUsage
 */
function serviceProviderUsage({ state, codexProviderConnections, logger, fetchProviderUsage }) {
  return createProviderUsage({
    resolveConnection: (selection) => selection.engineId === "opencode"
      ? state.assistantRuntime.resolveConnection(selection)
      : codexProviderConnections.read(selection.modelProviderId, selection.engineId),
    logger,
    fetchImpl: fetchProviderUsage
  });
}

/**
 * A host's periodic upkeep of a session: the sweep of its plan-check copies no running item check owns
 * (planItemChecks.js), whose (sessionId, { runtime?, session? }) answers { removed: [{ path, bytes }],
 * kept: [{ path, reason }], errors: [{ path, error }] } with the caller's runtime and session when given, else fresh
 * reads; and Git's upkeep of its repositories while it is idle (serviceSessionWork.js's upkeepIdleSessionRepositories).
 * @param {import("./types.js").ServiceSessionAccess} sessionAccess
 * @param {{ upkeepIdleSessionRepositories: Function }} sessionWork
 */
function sessionUpkeep(sessionAccess, sessionWork) {
  return {
    async sweepPlanCheckCopies(sessionId, options = {}) {
      const { session } = await sessionAccess.sessionContext(sessionId, options);
      return session ? sweepPlanCheckCopies(session) : { removed: [], kept: [], errors: [] };
    },
    upkeepIdleSessionRepositories: sessionWork.upkeepIdleSessionRepositories
  };
}

/**
 * A project runtime's opens (a page's answers while it waits), its recorded activity, idle cleanup, what keeps a
 * project in use, and the Previews idle cleanup left asleep, listening again after a restart.
 * @param {ReturnType<typeof createServiceProjectRuntime>} projectRuntime
 * @param {RuntimeLogger} logger
 */
function projectRuntimeSurface(projectRuntime, logger) {
  return {
    openProjectRuntime: projectRuntime.openProjectRuntime,
    openProjectRuntimeForPage: createHeldProjectRuntimeOpen({ openProjectRuntime: projectRuntime.openProjectRuntime, logger }),
    noteProjectRuntimeActivity: projectRuntime.noteProjectRuntimeActivity,
    closeDormantProjectRuntime: projectRuntime.closeDormantProjectRuntime,
    closeDormantProjectRuntimes: projectRuntime.closeDormantProjectRuntimes,
    projectRuntimeKeepAwake: projectRuntime.projectRuntimeKeepAwake,
    projectRuntimeKeepAwakeAll: projectRuntime.projectRuntimeKeepAwakeAll,
    recoverSleepingPreviews: projectRuntime.recoverSleepingPreviews
  };
}


/**
 * The session plan's operations: read a page of it, archive it or make an archived plan current, and read or change its
 * queue (read, Move up or down, Remove, Resume queue). A pass's files are its ledger's (vibe64-helper pass), never an
 * operation of the plan's.
 * @param {import("./serviceSessionWork.js").ServiceAgentConversations} agentConversations
 */
function workPlanSurface(agentConversations) {
  const {
    readSessionWorkPlan, archiveSessionWorkPlan, restoreSessionWorkPlan,
    readSessionWorkPlanQueue, moveSessionQueuedPlan, removeSessionQueuedPlan, resumeSessionWorkPlanQueue
  } = agentConversations;
  return {
    readSessionWorkPlan,
    archiveSessionWorkPlan,
    restoreSessionWorkPlan,
    readSessionWorkPlanQueue,
    moveSessionQueuedPlan,
    removeSessionQueuedPlan,
    resumeSessionWorkPlanQueue
  };
}

/**
 * The assistant attachment operations: upload, read, delete and renew an unsent upload.
 * @param {import("./serviceSessionWork.js").ServiceAgentConversations} agentConversations
 */
function agentAttachmentSurface(agentConversations) {
  const { uploadAgentAttachment, readAgentAttachment, deleteAgentAttachment, renewAgentAttachments } = agentConversations;
  return { uploadAgentAttachment, readAgentAttachment, deleteAgentAttachment, renewAgentAttachments };
}

/**
 * What the routing's pass requests run on (passes out of plans, 26 Dec 2026): Genesis's pass runs, through its own CLI
 * (genesisPassRun.js), and the session's pass-run pages, which follow each step of a pass run Vibe64 writes. A pass's
 * finish commits its record naming the session's speaker, as every commit in its source does
 * (sessionCommitIdentityRecord.js). The command services are made before the routing. A pass's full conversation is
 * zapped at a turn's end and the pass carried on (`conversationLimit`, routingConversationLimit).
 * @param {{ passRunPages: { passPlanChanged: Function } }} commands
 * @param {ReturnType<typeof routingConversationLimit>} conversationLimit
 */
function passRunning(commands, conversationLimit) {
  const passRun = createGenesisPassRun();
  return { passRun, passRunChanged: (change) => commands.passRunPages.passPlanChanged(change), conversationLimit };
}

/**
 * Where a speaker change, and a new project's first commit, read the person's Account Git identity
 * (sessionCommitIdentityRecord.js, vibe64-core's accountGitIdentities.js): the editor's Account store, below its system
 * root, and whether each person has their own account.
 * @param {{ env: RuntimeEnv, systemRoot: string }} input
 */
function configureSpeakers({ env, systemRoot }) {
  configureSpeakerCommitIdentity({
    accountMode: normalizeGithubAccountMode(env[VIBE64_GITHUB_ACCOUNT_MODE_ENV], GITHUB_ACCOUNT_MODE_LOCAL),
    accountStore: systemRoot ? createAccountGitIdentityStore({ systemRoot }) : null,
    workspace: env.VIBE64_WORKSPACE || env.VIBE64_RUNTIME_NAMESPACE || ""
  });
}

/**
 * @param {object} dependencies
 * @param {ActionCatalogue} dependencies.actions
 * @param {object} [dependencies.codexTerminalController] a host's Codex terminal settings
 * @param {RuntimeEnv} dependencies.env
 * @param {typeof fetch} [dependencies.fetchProviderUsage] how an AI provider's balance or quota is read from the
 *   provider (fetch); a test answers it locally, since tests never reach an outside service
 * @param {number} [dependencies.genesisTimeoutMs] how long Genesis may hold a message's preparation
 * @param {typeof inspectGenesisSkills} [dependencies.inspectAgentSkills]
 * @param {RuntimeLogger} dependencies.logger
 * @param {object} [dependencies.opencodeTerminalController] a host's OpenCode terminal settings
 * @param {number} [dependencies.previewPrepareWaitMs] how long a Preview restart waits at most for its run's Prepare
 *   steps before it replaces the run
 * @param {StagingEnvironmentProvider} dependencies.stagingEnvironmentProvider a host's staging Env, or none
 * @param {import("./types.js").ProductionEnvironmentProvider} [dependencies.productionEnvironmentProvider] a host's
 *   Production Env, or none
 * @param {ProjectServices} dependencies.projectServices
 * @param {ProjectService} dependencies.project
 * @param {ProjectRuntimeChangedPublisher} dependencies.publishProjectRuntimeChanged
 * @param {TerminalSessionChangedPublishers} dependencies.publishSessionChanged
 * @param {ConversationTurnPublishers} dependencies.conversationTurns
 * @param {RunVibe64Command} dependencies.runCodexGitGatewayCommand
 * @param {object | null} dependencies.runtimeProfile the server's runtime profile, or none
 * @param {SavedEnvValueLinks} dependencies.savedEnvValueLinks a host's saved values to link, or none
 * @param {import("./types.js").HelperCommandGroup[]} dependencies.helperCommandGroups a host's own vibe64-helper groups, or none
 * @param {import("./types.js").ServiceControl} dependencies.serviceControl the host's control of the servers it runs for a
 *   project (vibe64-helper services), or NO_SERVICE_CONTROL
 * @param {import("./types.js").CheckRunner | null} [dependencies.checkRunner] how the host runs checks, or none
 * @param {import("@local/vibe64-core/server/plannedRestart").PlannedSleepReadiness} [dependencies.plannedSleepReadiness]
 *   whether the host's machine, stopped while unused, still takes a planned sleep; never without such a host
 * @param {import("./previewLaunchHost.js").PreviewLaunchHost} [dependencies.previewLaunchHost] the host's part in a web
 *   Preview's launch, or none
 */
function createService({
  actions,
  // readable-check: allow dependency-default - data: a host's Codex terminal settings, none by default
  codexTerminalController = {},
  env,
  fetchProviderUsage = fetch,
  genesisTimeoutMs = GENESIS_USER_PATH_TIMEOUT_MS,
  inspectAgentSkills = inspectGenesisSkills,
  logger,
  // readable-check: allow dependency-default - data: a host's OpenCode terminal settings, none by default
  opencodeTerminalController = {},
  previewPrepareWaitMs,
  stagingEnvironmentProvider,
  productionEnvironmentProvider,
  projectServices,
  project,
  publishProjectRuntimeChanged,
  publishSessionChanged,
  conversationTurns,
  runCodexGitGatewayCommand,
  runtimeProfile,
  savedEnvValueLinks,
  helperCommandGroups,
  serviceControl,
  checkRunner = NO_CHECK_RUNNER, plannedSleepReadiness,
  previewLaunchHost = NO_PREVIEW_LAUNCH_HOST
}) {
  const previewDiagnostics = createPreviewDiagnosticRecorder({ logger });

  // The one Claude Code account status read, with Claude conversations' inputs; accounts and readiness read it too.
  const readClaudeAccountStatus = () => readClaudeCodeAuthStatus({ env });
  const state = createServiceState({ readClaudeAccountStatus });
  const codexProviderOptions = selfTargetCodexAppServerProviderOptions({ codexTerminalController, env });
  const codexProviderConnections = createCodexProviderConnectionStore({ systemRoot: codexProviderOptions.systemRoot });
  configureSpeakers({ env, systemRoot: codexProviderOptions.systemRoot });
  // This process's run: each turn it sends names it, so the next run can tell the turns it left and how it ended.
  const serverRun = createServerRun({ systemRoot: codexProviderOptions.systemRoot, version: studioAppVersion({ env }), logger });
  const providerUsage = serviceProviderUsage({ state, codexProviderConnections, logger, fetchProviderUsage });
  /*
   * The parts that call back into each other: a turn's follow-up reaches routing, goals and temporary chats, which
   * publish through it; routing interrupts through goals; the Main conversation host and the assistant read each
   * other. They are built below, after the collaborators that call back into them.
   */
  /** @type {AssistantRouting} */
  let assistantRouting;
  /** @type {SessionConversations} */
  let sessionConversations;
  /** @type {ServiceGoals} */
  let goals;
  /** @type {ServiceAssistant} */
  let assistant;
  /** @type {ServiceMainConversationHost} */
  let mainConversationHost;

  const workspaceSetup = createWorkspaceSetupRunner({
    logger,
    project,
    // The Git commands are built with the command services below; a missing copy is made through them.
    connectedPreparation: options => prepareConnectedRepositories({ ...options, codexGitCommand: commands.codexGitCommand, env, project })
  });
  const sessionAccess = createServiceSessionAccess({ logger, project, publishSessionChanged });
  // The authority a Main turn Vibe64 sends for a person carries for its application tools (mainTurnAuthority.js).
  const { turnAuthorityFor } = createMainTurnAuthority({ actions, state, sessionAccess, logger });
  const passes = sessionPasses(sessionAccess, (change) => commands.passRunPages.refreshSoon(change));
  const workspacePreparation = createServiceWorkspacePreparation({
    sessionAccess,
    logger,
    project,
    publishSessionChanged,
    // The Preview is built with the command services below, which prepare through this.
    restartPreviewAfterSetup: (sessionId, setup) => commands.outputTarget.restartPreviewAfterWorkspaceSetup(sessionId, setup),
    workspaceSetup
  });
  const { publishAgentSessionChanged } = createServiceTurnPublication({
    afterTemporaryTurn: (sessionId, payload) => sessionConversations.afterTemporaryTurn(sessionId, payload),
    finishInterruptedCloses: (sessionId, engineId) => sessionConversations.finishInterruptedCloses(sessionId, engineId),
    afterRoutedTurn: (sessionId, payload, options) => assistantRouting.afterTurn(sessionId, payload, options),
    cancelGoalIfMainAiChanged: (sessionId, vibe64User, options) => goals.cancelGoalIfMainAiChanged(sessionId, vibe64User, options),
    continueGoalWhenLimitResets: (sessionId) => goals.continueGoalWhenLimitResets(sessionId),
    resumeGoalAfterTurn: (sessionId) => goals.resumeGoalAfterTurn(sessionId),
    waitGoalForAccountAfterTurn: (sessionId, payload) => goals.waitGoalForAccountAfterTurn(sessionId, payload),
    restorePreviewAfterTurn: (sessionId) => commands.outputTarget.restorePreviewAfterTurn(sessionId),
    summarizeTurnCommands: (sessionId) => commands.agentSessionCommand.summarizeTurnCommands(sessionId),
    logger,
    providerUsage,
    publishSessionChanged,
    state,
    workspacePreparation,
    conversationTurns
  });
  // Where Claude Code and Codex keep the conversations the session's reads are measured from (read coverage, ticks, suite runs).
  const transcriptHomes = {
    claudeConfigRoot: () => claudeConfigRoot({ env }),
    codexHome: codexProviderOptions.toolHomeSource ? path.join(codexProviderOptions.toolHomeSource, ".codex") : ""
  };
  const commands = createServiceCommandServices({
    transcriptHomes,
    env,
    inspectAssistantAccess: (sessionId, options) => assistant.inspectAssistantAccess(sessionId, options),
    logger,
    previewPrepareWaitMs,
    stagingEnvironmentProvider,
    productionEnvironmentProvider,
    project,
    projectServices,
    openProjectForStart: () => projectRuntime.openProjectRuntimeForStart(),
    noteProjectRuntimeActivity: () => projectRuntime.noteProjectRuntimeActivity(),
    publishAgentSessionChanged,
    publishSessionChanged,
    recordWorkflowOutcome: (sessionId, input, options) => assistantRouting.recordOutcome(sessionId, input, options),
    routingHandoffs: () => assistantRouting,
    runCodexGitGatewayCommand,
    savedEnvValueLinks,
    helperCommandGroups,
    serviceControl,
    checkRunner,
    previewLaunchHost,
    sendAgentMessage: (sessionId, message, options) => assistant.sendAgentMessage(sessionId, message, options),
    noteMainChat: (sessionId, input, options) => noteMainChat(sessionId, input, options),
    recordSessionSaveMessage: (sessionId, input) => sessionWork.recordSessionSaveMessage(sessionId, input),
    sessionAccess,
    state,
    workspacePreparation
  });
  const {
    agentDatabaseCommand,
    agentEnvCommand,
    agentPagesCommand,
    agentPreviewCommand,
    agentSessionCommand,
    codexGitCommand,
    outputTarget
  } = commands;
  const assistantContext = createServiceAssistantContext({ sessionAccess, actions });
  const turnLimitResume = createServiceTurnLimitResume(state, () => openChats); // F54: a usage limit's cut turns
  const {
    codex,
    mainConversations,
    opencode,
    readRoutingConfiguration,
    sessionAgent,
    sessionAttachments
  } = createServiceAgentProviders({
    assistantContext,
    authorizeMainConversation: (request) => mainConversationHost.authorizeMainConversation(request),
    codexProviderOptions,
    codexProviderConnections,
    codexTerminalController,
    commands,
    continueGoalAfterAccountChange: (sessionId, input) => goals.continueGoalAfterAccountChange(sessionId, input),
    afterCompaction: ({ sessionId, conversationId: id }) => // the chat's own record: Main's, or a temporary one
      (id ? sessionConversations : assistantRouting).afterCompaction(sessionId, { conversationId: id }),
    env,
    logger,
    opencodeTerminalController,
    prepareMainConversationOperation: (request) => mainConversationHost.prepareMainConversationOperation(request),
    project,
    providerUsage,
    publishAgentSessionChanged,
    readClaudeAccountStatus,
    runtimeProfile,
    state
  });
  const sessionPromptHints = createSessionPromptHintsService({
    publishSessionChanged: publishAgentSessionChanged,
    agent: sessionAgent,
    diagnostic: (event = {}) => logOperationalEvent(logger, "warn", {
      code: event.code,
      component: "vibe64.prompt_hints",
      details: event.details,
      error: event.error,
      event: event.event
    }, "Vibe64 prompt hints were unavailable."),
    project
  });
  const assistantPreparation = createServiceAssistantPreparation({
    env,
    sessionAccess,
    workspacePreparation,
    genesisTimeoutMs,
    inspectAgentSkills,
    logger,
    project,
    sessionAgent
  });
  const sessionNaming = createSessionNaming({
    agent: sessionAgent,
    publishSessionChanged: publishAgentSessionChanged,
    logger,
    signal: state.shutdownSignal.signal
  });
  // The session a plan was queued from is told what becomes of it there (projectPlanQueue.js).
  const noteQueuedPlanSender = noteQueuedPlanToSender({ project, publish: publishAgentSessionChanged, logger });
  assistantRouting = createAssistantRouting({
    systemRoot: codexProviderOptions.systemRoot,
    serverRun,
    limitResume: turnLimitResume,
    turnShellRuns: createTurnShellRuns(transcriptHomes),
    checkRunner,
    noteQueuedPlanSender,
    ...passRunning(commands, routingConversationLimit(state, () => agentConversations)),
    logger,
    agent: sessionAgent,
    exclusive: async (sessionId, options, operation) => {
      const result = await sessionAccess.runMainAgentWrite(
        sessionId,
        options,
        operation,
        { operation: "assistant-routing", waitMs: options.lockWaitMs ?? AGENT_WRITE_WAIT_MS }
      );
      return throwIfAgentWriteBusy(result);
    },
    publish: publishAgentSessionChanged,
    prepareSelection: assistantPreparation.prepareRoutingSelection,
    open: (sessionId, options) => sessionAccess.readAssistantSession(sessionId, options),
    writesWhileAssistantWorks: state.writesWhileAssistantWorks,
    /**
     * Cancel's interrupt: goal continuation pauses, then the native turn stops.
     * The pause never waits for the goal settings lock (requestGoalStop).
     */
    async interrupt(sessionId, context) {
      await goals.requestGoalStop(sessionId, context).catch((error) => logOperationalEvent(logger, "warn", {
        component: "vibe64.agent_goal",
        event: "vibe64.agent_goal.stop_request_failed",
        sessionId: sessionId,
        code: error?.code,
        error: error?.message
      }, "Goal continuation could not be paused for a Cancel; the native turn still stops."));
      return sessionAgent.interruptTurn(sessionId, { reason: "cancel-message" }, context);
    },
    discardPending: discardAssistantChangeoverMessage,
    // The Save owner supplies what follows a completed plan (automatic save).
    // readable-check: allow optional-call - cycle: vibe64.sessions requires vibe64.terminals
    onPlanCompleted: (sessionId, input) => state.slots.planCompleted?.(sessionId, input) || "",
    // The sessions owner chooses the AI of a session that has none, at its first message, as it does a new session's.
    // readable-check: allow optional-call - cycle: vibe64.sessions requires vibe64.terminals
    resolveSessionStart: async (input, options) => await state.slots.sessionStart?.(input, options) || null,
    onTiming: event => logRoutingTiming(logger, event),
    async dispatch(sessionId, input, context) {
      requireCompletedConversationRewind(context.session);
      await assistantPreparation.prepareAgentSkillsInsideAgentWrite(sessionId, context);
      // A Main send needs the session's durable selection; this refuses without one.
      vibe64AssistantSelectionFromMetadata(context.session.metadata);
      const note = pendingMainChatNote(context.session);
      const noted = messageWithMainChatNote(input, note);
      // A send no browser request carries (a workflow's next step, a turn resumed after a restart, a plan's pass, a
      // project message) is Vibe64's, for the person who started the work: its tools act as them.
      const sendContext = context.browserAuthority ? context
        : { ...context, ...await turnAuthorityFor(sessionId, context.vibe64User) };
      const result = requireOwnDeliveryResult(await sessionAgent.sendMessage(sessionId, noted || input, sendContext), input.messageId);
      if (noted && result?.delivered === true) await clearDeliveredMainChatNote(context.runtime.store, sessionId, note);
      return result;
    }
  });

  sessionConversations = createSessionConversations({
    actions,
    logger,
    limitResume: turnLimitResume,
    conversationRuntime: mainConversations,
    systemRoot: codexProviderOptions.systemRoot,
    serverRun,
    prepareSelection: (sessionId, selection, context) => sessionAgent.prepareSelection(sessionId, selection, context),
    sessionAgent,
    attachments: sessionAttachments,
    runAgentWrite: sessionAccess.runMainAgentWrite,
    // A temporary chat's routing waits for a sibling's assistant startup as long as Main chat does.
    routingWaitMs: AGENT_WRITE_WAIT_MS,
    /**
     * Always rereads the session; a conversation's caller may hold an older copy.
     */
    readSessionContext: async (sessionId, options = {}) => ({
      ...options,
      ...await sessionAccess.sessionContext(sessionId, { runtime: options.runtime })
    }),
    prepareAgentSkills: assistantPreparation.prepareAgentSkillsInsideAgentWrite,
    publishSessionChanged: publishAgentSessionChanged,
    publishConversation: event => mainConversations.publishNative(event),
    conversationTurns
  });
  const terminals = createServiceSessionTerminals({
    state,
    sessionAccess,
    assistantContext,
    assistantPreparation,
    agentDatabaseCommand,
    agentEnvCommand,
    agentPagesCommand,
    agentPreviewCommand,
    agentSessionCommand,
    codex,
    env,
    logger,
    outputTarget,
    previewDiagnostics,
    project,
    projectServices,
    providerUsage,
    sessionAgent,
    sessionConversations,
    sessionNaming,
    sessionPromptHints
  });
  goals = createServiceGoals({
    state,
    serverRun,
    sessionAccess,
    assistantContext,
    assistantPreparation,
    actions,
    assistantRouting,
    logger,
    project,
    publishAgentSessionChanged,
    readRoutingConfiguration,
    sessionAgent
  });
  assistant = createServiceAssistant({
    state,
    sessionAccess,
    assistantContext,
    goals,
    assistantRouting,
    codexProviderConnections,
    codexProviderOptions,
    env,
    logger,
    mainConversations,
    opencode,
    opencodeTerminalController,
    sessionAgent,
    sessionConversations,
    sessionNaming,
    sessionPromptHints
  });
  mainConversationHost = createServiceMainConversationHost({
    assistantContext,
    goals,
    assistant,
    actions,
    env,
    logger,
    project,
    sessionAgent,
    sessionConversations
  });
  const agentConversations = createServiceAgentConversations({
    transcriptHomes,
    sessionAccess,
    assistantContext,
    mainConversations,
    project,
    publishAgentSessionChanged,
    sessionAgent,
    sessionAttachments,
    workspaceSetup,
    planEnded: assistantRouting.planEnded,
    settleGoal: goals.applyAgentGoalReadResult,
    planQueue: { removeQueued: assistantRouting.removeQueued, resumeQueue: assistantRouting.resumeQueue },
    noteQueuedPlanSender
  });
  const sessionWork = createServiceSessionWork({
    state,
    sessionAccess,
    workspacePreparation,
    agentConversations,
    codexGitCommand,
    env,
    logger,
    project,
    sessionAgent,
    workspaceSetup
  });
  const workInspection = createServiceSessionWorkInspection({ sessionAccess, sessionWork, codexGitCommand, env, project });
  const projectRuntime = createServiceProjectRuntime({
    sessionAccess,
    terminals,
    goals,
    // A project has no running Colleague turn while no Colleague is set up, as Vibe64 starts or stops.
    colleagueTurnRunning: async (projectSlug) => state.slots.colleagueTurnRunning
      ? await state.slots.colleagueTurnRunning(projectSlug) === true
      : false,
    agentPreviewCommand,
    outputTarget,
    project,
    projectServices,
    publishProjectRuntimeChanged,
    sessionAgent
  });
  // The host's planned restart notice: every running AI turn is told, and the restart's record keeps what it stopped.
  const plannedRestart = createServicePlannedRestart(
    { env, logger, state, project, sessionAccess, systemRoot: codexProviderOptions.systemRoot, plannedSleepReadiness },
    { assistantContext, sessionAgent, assistant }
  );
  const shutdown = createServiceShutdown({
    state,
    serverRun,
    assistantRouting,
    mainConversations,
    outputTarget,
    projectServices,
    sessionAgent,
    sessionConversations,
    sessionNaming,
    plannedRestart
  });
  // Restart recovery's and the page's assistant preparation: a session an earlier server left at work waits its turn.
  const { ensureAgentSession, putFirst } = createRestartResumeQueue({ assistant, sessionAccess, serverRun });
  // Vibe64's note to Main chat's AI: Update and Save's, and the command services' note of a turn's repeated commands.
  const noteMainChat = createMainChatNote({ assistantContext, logger, sendAgentMessage: assistant.sendAgentMessage, sessionAgent });

  const terminalControls = createTerminalControls({
    readAgentScreen: (sessionId, terminalSessionId, options) => terminals.readAgentTerminal(sessionId, terminalSessionId, options),
    writeAgentInput: (sessionId, terminalSessionId, data, input) => terminals.writeAgentTerminal(sessionId, terminalSessionId, data, input),
    readGlobalScreen: (terminalSessionId, options) => terminals.readGlobalCodexTerminal(terminalSessionId, options),
    writeGlobalInput: (terminalSessionId, data, options) => terminals.writeGlobalCodexTerminal(terminalSessionId, data, options)
  });

  const prepareSessionCommandEnvironment = createSessionCommandEnvironment({ commands, env, project });
  // The open projects' chats, which restart recovery and an AI account set both reach.
  const openChats = { state, logger, project, sessionAccess, assistantContext, mainChatRouting: assistantRouting, sessionConversations };
  return Object.freeze({
    temporaryConversationDataSchema: sessionConversations.temporaryConversationDataSchema,
    temporaryConversationSelectionSchema: sessionConversations.temporaryConversationSelectionSchema,
    conversationBinding: sessionConversations.conversationBinding,
    inspectTemporaryConversationDelivery: sessionConversations.inspectTemporaryConversationDelivery,
    createTemporaryConversation: sessionConversations.createTemporaryConversation,
    listTemporaryConversations: sessionConversations.listTemporaryConversations,
    readTemporaryConversation: sessionConversations.readTemporaryConversation,
    previousServerEnd: sessionConversations.previousServerEnd,
    writeTurnInterruptionNotice: sessionConversations.writeTurnInterruptionNotice,
    updateTemporaryConversation: sessionConversations.updateTemporaryConversation,
    cancelTemporaryConversationMessage: sessionConversations.cancelTemporaryConversationMessage,
    cancelTemporaryConversationRouting: sessionConversations.cancelTemporaryConversationRouting,
    stopTemporaryConversation: sessionConversations.stopTemporaryConversation,
    readConversationTurn: sessionConversations.readConversationTurn,
    deleteTemporaryConversation: sessionConversations.deleteTemporaryConversation,
    retireTemporaryConversations: sessionConversations.retireTemporaryConversations,
    finishInterruptedClosesBeforeArchive: sessionConversations.finishInterruptedClosesBeforeArchive,
    afterTemporaryTurn: sessionConversations.afterTemporaryTurn,
    startTemporaryConversationTurn: assistant.startTemporaryConversationTurn,
    readClaudeAccountStatus,
    recordPreviewDiagnostic: terminals.recordPreviewDiagnostic,
    ...hostSlotSurface(createServiceHostSlots({ state })),
    createSessionSource: sessionWork.createSessionSource,
    prepareWorkspaceSetup: workspacePreparation.prepareWorkspaceSetup,
    prepareRenewalWorkspaceSetup: workspacePreparation.prepareRenewalWorkspaceSetup,
    workspaceSetupIsRunning: workspacePreparation.workspaceSetupIsRunning,
    workspaceSetupIsPrepared: workspacePreparation.workspaceSetupIsPrepared,
    waitForWorkspaceSetup: workspacePreparation.waitForWorkspaceSetup,
    beginShutdown: shutdown.beginShutdown,
    close: shutdown.close,
    ...projectRuntimeSurface(projectRuntime, logger),
    closeSessionTerminals: terminals.closeSessionTerminals,
    freezeSessionTerminalAdmissionForRenewal: terminals.freezeSessionTerminalAdmissionForRenewal,
    closeRenewalPredecessorSessionTerminals: terminals.closeRenewalPredecessorSessionTerminals,
    closeRenewalSuccessorSessionTerminals: terminals.closeRenewalSuccessorSessionTerminals,
    releaseRenewalPredecessorAttachments: terminals.releaseRenewalPredecessorAttachments,
    releaseRenewalPredecessorProcessExitProof: terminals.releaseRenewalPredecessorProcessExitProof,
    releaseRenewalSuccessorProcessExitProof: terminals.releaseRenewalSuccessorProcessExitProof,
    closeSessionNonAgentTerminals: terminals.closeSessionNonAgentTerminals,
    thawSessionTerminalAdmissionForRenewal: terminals.thawSessionTerminalAdmissionForRenewal,
    recordSessionGitCommandActor: sessionWork.recordSessionGitCommandActor,
    saveSessionWork: sessionWork.saveSessionWork,
    runSessionSourceReadExclusive: sessionWork.runSessionSourceReadExclusive,
    createSessionPullRequest: sessionWork.createSessionPullRequest,
    checkSessionUpdates: workInspection.checkSessionUpdates,
    readRepositoryAuthorityHeads: workInspection.readRepositoryAuthorityHeads,
    updateSessionWork: sessionWork.updateSessionWork,
    recoverSessionWorkUpdate: sessionWork.recoverSessionWorkUpdate,
    recoverSessionWorkSave: sessionWork.recoverSessionWorkSave,
    retireSessionWorkSave: sessionWork.retireSessionWorkSave,
    inspectSessionWork: workInspection.inspectSessionWork,
    inspectSessionUpdateFailure: workInspection.inspectSessionUpdateFailure,
    inspectSessionChanges: workInspection.inspectSessionChanges,
    inspectSessionChangeDiff: workInspection.inspectSessionChangeDiff,
    inspectRepositoryHistory: workInspection.inspectRepositoryHistory,
    inspectRepositoryVersionFiles: workInspection.inspectRepositoryVersionFiles,
    inspectRepositoryVersionFileDiff: workInspection.inspectRepositoryVersionFileDiff,
    closeProjectRuntime: projectRuntime.closeProjectRuntime,
    closeAgentTerminal: terminals.closeAgentTerminal,
    closeGlobalCodexTerminal: terminals.closeGlobalCodexTerminal,
    closeOutputTargetTerminal: terminals.closeOutputTargetTerminal,
    listAgentConversationStorage: agentConversations.listAgentConversationStorage,
    scanAgentConversationStorage: agentConversations.scanAgentConversationStorage,
    retireAgentConversationHistory: agentConversations.retireAgentConversationHistory,
    replaceAgentConversation: agentConversations.replaceAgentConversation,
    zapAgentConversation: agentConversations.zapAgentConversation,
    createEphemeralAgentConversation: agentConversations.createEphemeralAgentConversation,
    resolveEphemeralAgentExecutionProfile: agentConversations.resolveEphemeralAgentExecutionProfile,
    runEphemeralAgentChatTurn: agentConversations.runEphemeralAgentChatTurn,
    deleteEphemeralAgentConversation: agentConversations.deleteEphemeralAgentConversation,
    runDetachedAgentChatTurn: agentConversations.runDetachedAgentChatTurn,
    streamDetachedAgentChatTurn: agentConversations.streamDetachedAgentChatTurn,
    deleteDetachedAgentChatThread: agentConversations.deleteDetachedAgentChatThread,
    inspectAssistantAccess: assistant.inspectAssistantAccess,
    requireAssistantAccess: assistant.requireAssistantAccess,
    requireAssistantSelectionAccess: assistant.requireAssistantSelectionAccess,
    createConversationHost: assistant.createConversationHost,
    resolveConversationConfiguration: assistant.resolveConversationConfiguration,
    resolveConversationConnection: assistant.resolveConversationConnection,
    listAssistantCapabilities: assistant.listAssistantCapabilities,
    resolveAssistantPurpose: assistant.resolveAssistantPurpose,
    inspectAssistantRoutingConfiguration: assistant.inspectAssistantRoutingConfiguration,
    updateAssistantModelAccess: assistant.updateAssistantModelAccess,
    verifyAssistantConnection: assistant.verifyAssistantConnection,
    resolveAssistantSelection: assistant.resolveAssistantSelection,
    generateSessionRenewalHandover: agentConversations.generateSessionRenewalHandover,
    createSessionRenewalManualHandoverTemplate: agentConversations.createSessionRenewalManualHandoverTemplate,
    resolveAgentExecutionProfile: assistant.resolveAgentExecutionProfile,
    seedSessionRenewalHandover: agentConversations.seedSessionRenewalHandover,
    validateSessionRenewalHandover: agentConversations.validateSessionRenewalHandover,
    interruptDetachedAgentChatTurn: agentConversations.interruptDetachedAgentChatTurn,
    cancelAgentMessage: assistant.cancelAgentMessage,
    interruptAgentTurn: assistant.interruptAgentTurn,
    stopAgentBackgroundItem: assistant.stopAgentBackgroundItem,
    generateSessionPromptHints: assistant.generateSessionPromptHints,
    cancelSessionPromptHints: assistant.cancelSessionPromptHints,
    resumeIntegrationContinuation: assistant.resumeIntegrationContinuation,
    sendAgentMessage: sendWithPersonActs({ assistant, assistantContext, actions, logger }),
    pauseMainGoal,
    resumeMainGoal,
    blockMainGoal,
    readAgentGoal: goals.readAgentGoal,
    readCanonicalAgentGoal: goals.readCanonicalAgentGoal,
    updateAgentGoal: goals.updateAgentGoal,
    updateCanonicalAgentGoal: goals.updateCanonicalAgentGoal,
    readAgentPlanUsage: assistant.readAgentPlanUsage,
    readProblemReportSession: createProblemReportSessionReader({ sessionAccess, projectRuntime }).read,
    // readSessionPasses, changePassRecommendation, decidePassFiles and abandonPassRun
    ...passes,
    ...workPlanSurface(agentConversations),
    readSessionReadCoverage: agentConversations.readSessionReadCoverage,
    ensureAgentSession,
    prepareAgentSession: createHeldAgentSessionPreparation({ ensureAgentSession, putFirst, logger }),
    assertSessionRenewalIdle: agentConversations.assertSessionRenewalIdle,
    invalidateAgentRuntimes: shutdown.invalidateAgentRuntimes,
    continueGoalAfterAccountChange: goals.continueGoalAfterAccountChange,
    recoverActiveGoals: goals.recoverActiveGoals,
    recoverInterruptedTurns: plannedRestart.afterRecoveryStarts(createServiceTurnRecovery({ ...openChats, serverRun, ensureAgentSession })),
    continueGoalsAfterAccountSet: createServiceGoalsAfterAccountSet({ ...openChats, goals }), // as an AI account is set
    resumeLimitedTurns: turnLimitResume.sweep, // as an AI account is set, and as a server starts (serviceTurnLimitResume.js)
    openBrowserConversation: assistant.openBrowserConversation,
    openTemporaryBrowserConversation: assistant.openTemporaryBrowserConversation,
    // The turn lease methods the storage of the Main conversation runtime, which both open through, lacks.
    mainConversationMissingTurnLeaseMethods: mainConversations.missingTurnLeaseMethods,
    agentSessionState: assistant.agentSessionState,
    planState: sessionPlanState,
    sessionAssistantWorking,
    noteMainChat,
    prepareAssistantChangeover: assistantPreparation.prepareAssistantChangeover,
    prepareRoutingSelection: assistantPreparation.prepareRoutingSelection,
    applyGoalSelection: goals.applyGoalSelection,
    cancelAssistantRoutingForSelection: assistant.cancelAssistantRoutingForSelection,
    globalCodexTerminalState: terminals.globalCodexTerminalState,
    readGlobalCodexTerminal: terminals.readGlobalCodexTerminal,
    readAgentTerminal: terminals.readAgentTerminal,
    readAgentTerminalControl: terminalControls.readAgentTerminalControl,
    checkAgentTerminalText: terminalControls.checkAgentTerminalText,
    writeAgentTerminalText: terminalControls.writeAgentTerminalText,
    writeAgentTerminalKey: terminalControls.writeAgentTerminalKey,
    readGlobalCodexTerminalControl: terminalControls.readGlobalCodexTerminalControl,
    checkGlobalCodexTerminalText: terminalControls.checkGlobalCodexTerminalText,
    writeGlobalCodexTerminalText: terminalControls.writeGlobalCodexTerminalText,
    writeGlobalCodexTerminalKey: terminalControls.writeGlobalCodexTerminalKey,
    readEphemeralAgentConversation: agentConversations.readEphemeralAgentConversation,
    readOutputTargetTerminal: terminals.readOutputTargetTerminal,
    testApprovalStatus: terminals.testApprovalStatus,
    resumeTestApproval: terminals.resumeTestApproval,
    cancelTestApproval: terminals.cancelTestApproval,
    outputTargetStatus: projectRuntime.outputTargetStatus,
    openOutputTarget: terminals.openOutputTarget,
    readOutputResult: terminals.readOutputResult,
    removeOutputResultsForSession: terminals.removeOutputResultsForSession,
    removeSessionCommandHelpers: terminals.removeSessionCommandHelpers,
    ...sessionUpkeep(sessionAccess, sessionWork),
    prepareSessionCommandEnvironment,
    selectPreviewIdentity: terminals.selectPreviewIdentity,
    verifyPreviewIdentity: terminals.verifyPreviewIdentity,
    restartPreviewAfterSetup: terminals.restartPreviewAfterSetup,
    startAgentTerminal: terminals.startAgentTerminal,
    startEphemeralAgentConversationTurn: agentConversations.startEphemeralAgentConversationTurn,
    stopEphemeralAgentConversation: agentConversations.stopEphemeralAgentConversation,
    startGlobalCodexTerminal: terminals.startGlobalCodexTerminal,
    startOutputTargetTerminal: terminals.startOutputTargetTerminal,
    usageRecordingTargets: terminals.usageRecordingTargets,
    stopOutputTargetTerminal: terminals.stopOutputTargetTerminal,
    subscribeAgentTerminal: terminals.subscribeAgentTerminal,
    subscribeGlobalCodexTerminal: terminals.subscribeGlobalCodexTerminal,
    subscribeOutputTargetTerminal: terminals.subscribeOutputTargetTerminal,
    ...agentAttachmentSurface(agentConversations),
    waitForEphemeralAgentConversationTurn: agentConversations.waitForEphemeralAgentConversationTurn,
    writeAgentTerminal: terminals.writeAgentTerminal,
    writeGlobalCodexTerminal: terminals.writeGlobalCodexTerminal,
    resizeAgentTerminal: terminals.resizeAgentTerminal,
    resizeGlobalCodexTerminal: terminals.resizeGlobalCodexTerminal,
    writeOutputTargetTerminal: terminals.writeOutputTargetTerminal,
    resizeOutputTargetTerminal: terminals.resizeOutputTargetTerminal
  });
}

export {
  createService
};
