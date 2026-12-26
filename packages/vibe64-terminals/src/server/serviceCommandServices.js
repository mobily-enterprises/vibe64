import { vibe64Error } from "@local/vibe64-core/server/core";
import { logOperationalEvent } from "@local/vibe64-core/server/logging";
import { VIBE64_SESSION_STATUS } from "@local/vibe64-runtime/server/sessionStore";
import { listProjectSessions, readProjectPreview, sendProjectMessage } from "./projectMessage.js";
import { queueProjectPlan } from "./projectPlanQueue.js";
import { createAgentEnvCommandService } from "./agentEnvCommand.js";
import { createAgentDatabaseCommandService } from "./agentDatabaseCommand.js";
import { inspectGenesisPassRun, listGenesisPasses } from "@local/vibe64-genesis/server";
import { createAgentPagesCommandService, pageAuthor } from "./agentPagesCommand.js";
import { createPassesCommandGroup, createPassRunPages } from "./passRunPage.js";
import { createAgentPreviewCommandService } from "./agentPreviewCommand.js";
import { createAgentSessionCommandService } from "./agentSessionCommand.js";
import { createAgentCommandRepeats } from "./agentCommandRepeats.js";
import { createQuietWaitWatchdog } from "./quietWaitWatchdog.js";
import { assistantRoutingRequestForDisplay } from "@local/vibe64-runtime/shared/assistantRouting";
import { createServicesCommandGroup } from "./agentServicesCommand.js";
import { NO_HELPER_COMMAND_GROUPS } from "./helperCommandGroups.js";
import { NO_SERVICE_CONTROL } from "./serviceControl.js";
import { createCodexGitCommandService } from "./codexGitCommand.js";
import { createOutputTargetTerminalController } from "./outputTargetTerminal.js";
import { previewStartedBefore } from "./outputTargetLaunchStart.js";
import { sessionTerminalAdmissionFailure } from "./serviceSessionTerminals.js";

/** @typedef {import("@jskit-ai/kernel/server/types").RuntimeEnv} RuntimeEnv */
/** @typedef {import("@jskit-ai/kernel/server/types").RuntimeLogger} RuntimeLogger */
/** @typedef {import("@local/vibe64-project/server/types").ProjectService} ProjectService */
/** @typedef {import("./types.js").AssistantRouting} AssistantRouting */
/** @typedef {import("./types.js").PublishAgentSessionChanged} PublishAgentSessionChanged */
/** @typedef {import("./types.js").StagingEnvironmentProvider} StagingEnvironmentProvider */
/** @typedef {import("./types.js").ProjectServices} ProjectServices */
/** @typedef {import("./types.js").RunVibe64Command} RunVibe64Command */
/** @typedef {import("./types.js").SavedEnvValueLinks} SavedEnvValueLinks */
/** @typedef {import("./types.js").ServiceAssistant} ServiceAssistant */
/** @typedef {import("./types.js").ServiceSessionAccess} ServiceSessionAccess */
/** @typedef {import("./types.js").ServiceState} ServiceState */
/** @typedef {import("./types.js").ServiceWorkspacePreparation} ServiceWorkspacePreparation */
/** @typedef {import("./types.js").TerminalSessionChangedPublishers} TerminalSessionChangedPublishers */

/**
 * What wakes a routed Main turn, both through one note, Vibe64's to Main chat for the person whose request the turn runs
 * while they may still use the project: the quiet-wait watchdog (quietWaitWatchdog.js), for a turn waiting only on
 * background tasks that have all gone quiet, and the repeated-command count (agentCommandRepeats.js), for a turn that
 * runs one command again and again.
 * @param {{ logger: RuntimeLogger | null, sessionAccess: ServiceSessionAccess, authorize: Function, noteMainChat: Function,
 *   clock?: { now?: () => number, setTimer?: Function, clearTimer?: Function } }} dependencies clock: the watchdog's
 *   clock and timers, the process's own unless a test gives its own
 */
function createRoutedTurnWakes({ logger, sessionAccess, authorize, noteMainChat, clock = {} }) {
  const quietWaits = createQuietWaitWatchdog({
    ...clock,
    logger,
    note: async (sessionId, message) => {
      const { session } = await sessionAccess.sessionContext(sessionId);
      const sender = assistantRoutingRequestForDisplay(session?.metadata || {})?.submittedBy || null;
      const vibe64User = sender ? await authorize(sender, sessionAccess.projectRuntimeContext().projectSlug).catch(() => null) : null;
      return noteMainChat(sessionId, { message }, vibe64User ? { vibe64User } : {});
    }
  });
  return Object.freeze({
    quietWaits,
    commandRepeats: createAgentCommandRepeats({ wake: quietWaits.note })
  });
}

/**
 * The command helpers a session's assistant runs (Git, Preview, Env, Database and Session) and the output target
 * terminal the Preview command launches.
 * @param {object} dependencies
 * @param {RuntimeEnv} dependencies.env
 * @param {ServiceAssistant["inspectAssistantAccess"]} dependencies.inspectAssistantAccess
 * @param {RuntimeLogger} dependencies.logger
 * @param {number} [dependencies.previewPrepareWaitMs] how long a Preview restart waits at most for its run's Prepare steps
 * @param {StagingEnvironmentProvider} dependencies.stagingEnvironmentProvider
 * @param {import("./types.js").ProductionEnvironmentProvider} [dependencies.productionEnvironmentProvider]
 * @param {ProjectService} dependencies.project
 * @param {ProjectServices} dependencies.projectServices
 * @param {() => Promise<object>} dependencies.openProjectForStart the project runtime's open for a start someone asks
 *   for: the project runtime is built after the command services
 * @param {() => Promise<object>} dependencies.noteProjectRuntimeActivity the project runtime's record of activity in the
 *   current project, which someone looking at a Preview makes
 * @param {PublishAgentSessionChanged} dependencies.publishAgentSessionChanged
 * @param {TerminalSessionChangedPublishers} dependencies.publishSessionChanged
 * @param {AssistantRouting["recordOutcome"]} dependencies.recordWorkflowOutcome
 * @param {() => Pick<AssistantRouting, "startPlan" | "queuePlan" | "queueingTurn" | "queueFrom" | "passFixCheckStarted" |
 *   "passFixCheckEnded">} dependencies.routingHandoffs routing's plan start and plan queue (here and in another
 *   session), and its record of a pass's fix checks, read when the plan and pass commands use them:
 *   routing is built after the command services
 * @param {RunVibe64Command} dependencies.runCodexGitGatewayCommand
 * @param {SavedEnvValueLinks} dependencies.savedEnvValueLinks
 * @param {import("./types.js").HelperCommandGroup[]} dependencies.helperCommandGroups a host's own vibe64-helper groups, or none
 * @param {import("./types.js").ServiceControl} dependencies.serviceControl the host's control of the servers it runs for a
 *   project, which vibe64-helper services calls, or NO_SERVICE_CONTROL
 * @param {import("./types.js").CheckRunner | null} [dependencies.checkRunner] how the host runs checks, for plan check
 * @param {import("./previewLaunchHost.js").PreviewLaunchHost} [dependencies.previewLaunchHost] the host's part in a web
 *   Preview's launch, or none
 * @param {ServiceAssistant["sendAgentMessage"]} dependencies.sendAgentMessage
 * @param {ReturnType<typeof import("./mainChatNote.js").createMainChatNote>} dependencies.noteMainChat Vibe64's note to
 *   Main chat's running turn
 * @param {(sessionId: string, input: object) => Promise<string>} dependencies.recordSessionSaveMessage the session
 *   work's record of the commit message for the next Save, with the work it describes: session work is built after
 *   the command services
 * @param {ServiceSessionAccess} dependencies.sessionAccess
 * @param {ServiceState} dependencies.state
 * @param {ServiceWorkspacePreparation} dependencies.workspacePreparation
 * @param {{ claudeConfigRoot: () => string, codexHome: string }} dependencies.transcriptHomes where Claude Code and Codex
 *   keep the conversations the session's reads are measured from
 */
function createServiceCommandServices({
  env,
  inspectAssistantAccess,
  logger,
  previewPrepareWaitMs,
  stagingEnvironmentProvider,
  productionEnvironmentProvider,
  project,
  projectServices,
  openProjectForStart,
  noteProjectRuntimeActivity,
  publishAgentSessionChanged,
  publishSessionChanged,
  recordWorkflowOutcome,
  routingHandoffs,
  runCodexGitGatewayCommand,
  savedEnvValueLinks,
  helperCommandGroups,
  serviceControl,
  checkRunner,
  previewLaunchHost,
  sendAgentMessage,
  noteMainChat,
  recordSessionSaveMessage,
  sessionAccess,
  state,
  workspacePreparation,
  transcriptHomes
}) {
  const codexGitCommand = createCodexGitCommandService({
    env,
    logger,
    project,
    runGatewayCommand: runCodexGitGatewayCommand
  });
  // The output target stops the Preview command's browsers, and the Preview command launches the output target.
  let agentPreviewCommand;
  const outputTarget = createOutputTargetTerminalController({
    ensureProjectServices: projectServices.ensure,
    openProjectForStart,
    noteProjectRuntimeActivity,
    env,
    logger,
    previewLaunchHost,
    previewPrepareWaitMs,
    ensureWorkspacePrepared: (sessionId, context = {}) => workspacePreparation.ensureWorkspacePrepared(sessionId, context, {
      rerunFailed: context.rerunFailedSetup === true
    }),
    project,
    stopPreviewBrowsers: (sessionId) => agentPreviewCommand.stopBrowsersForSession(sessionId),
    publishSessionChanged: publishSessionChanged.outputTarget,
    sessionAdmissionFailure: (sessionId) => sessionTerminalAdmissionFailure(sessionId, "output")
  });
  agentPreviewCommand = createAgentPreviewCommandService({
    launchTarget: outputTarget,
    logger,
    project,
    publishSessionChanged: publishSessionChanged.outputTarget
  });
  const agentEnvCommand = createAgentEnvCommandService({
    logger,
    stagingEnvironmentProvider,
    productionEnvironmentProvider,
    project,
    resolvePerson: (person) => state.assistantRuntime.resolveAssistantUser(person),
    savedEnvValueLinks
  });
  const agentDatabaseCommand = createAgentDatabaseCommandService({
    logger,
    project,
    readDatabaseTools: () => state.slots.databaseToolsProvider
  });
  const agentPagesCommand = createAgentPagesCommandService({
    logger,
    project,
    readPages: () => state.slots.pagesProvider
  });
  const authorizeProjectMessage = (actor, slug) => state.assistantRuntime.authorizeProjectMessage(actor, slug);
  // Each caller may give its own refusal for a closing project (projectServices.js's assertOpen).
  const assertProjectOpen = (_projectRecord, refusal) =>
    projectServices.assertOpen(sessionAccess.projectRuntimeContext(), refusal);
  const { quietWaits, commandRepeats } = createRoutedTurnWakes({
    logger,
    sessionAccess,
    authorize: authorizeProjectMessage,
    noteMainChat
  });

  /**
   * Refuses a project message unless its destination session's assistant is usable and the session is still the
   * open, selected (or active) one.
   * @param {string} sessionId
   * @param {object} options
   */
  async function prepareProjectMessage(sessionId, options) {
    const access = await inspectAssistantAccess(sessionId, options);
    if (access.available !== true || access.canUse !== true) {
      throw vibe64Error(
        access.disabledReason || "The selected session has no available assistant.",
        "vibe64_project_message_assistant_unavailable"
      );
    }
    const { runtime: openState } = await sessionAccess.currentProjectRuntimeOpenState();
    assertProjectOpen();
    const destination = options.requireSelectedSession
      ? await options.runtime.store.readCurrentSession()
      : await options.runtime.store.readSession(sessionId);
    if (!openState.open || destination?.sessionId !== sessionId ||
        (!options.requireSelectedSession && destination.status !== VIBE64_SESSION_STATUS.ACTIVE)) {
      throw vibe64Error(
        "The destination closed, became unavailable or its selected session changed. Check it before sending again.",
        "vibe64_project_message_destination_changed"
      );
    }
  }

  // vibe64-helper's services group, on the host's control of the servers it runs and Report a problem, through which a
  // shared database server's restart or stop is raised as a problem.
  const servicesGroup = createServicesCommandGroup({
    serviceControl: serviceControl ?? NO_SERVICE_CONTROL,
    readProblemReports: () => state.slots.problemReports,
    logger
  });
  // vibe64-helper passes: the session's pass-run page, which a pass's plan change also updates.
  const passRunPages = createPassRunPages({
    readPages: () => state.slots.pagesProvider,
    inspectRun: inspectGenesisPassRun,
    listPasses: listGenesisPasses,
    storeFor: (sessionId) => project.createSessionStore({ sessionId }),
    pageAuthor,
    logger
  });
  const passesGroup = createPassesCommandGroup(passRunPages);
  const agentSessionCommand = createAgentSessionCommandService({
    transcriptHomes,
    // A turn that runs one command again and again is woken through the quiet-wait watchdog's note.
    commandRepeats,
    passRunPages,
    waitForWorkspaceSetup: sessionId => workspacePreparation.waitForWorkspaceSetup(sessionId),
    retryWorkspaceSetup: sessionId => workspacePreparation.prepareWorkspaceSetup(sessionId, {
      publish: true,
      retry: true
    }),
    // The sessions feature fills it; while it is absent, as Vibe64 starts or stops, Update waits.
    updateSessionWork: async (sessionId, input) => state.slots.sessionUpdate
      ? state.slots.sessionUpdate(sessionId, input)
      : {
          ok: false,
          code: "vibe64_session_update_unavailable",
          error: "Update is unavailable while Vibe64 starts or stops."
        },
    // The sessions feature fills it; while it is absent, as Vibe64 starts or stops, Save is unavailable.
    saveSessionWork: async (sessionId, input) => state.slots.sessionSave
      ? state.slots.sessionSave(sessionId, input)
      : {
          ok: false,
          code: "vibe64_session_save_unavailable",
          error: "Save is unavailable while Vibe64 starts or stops."
        },
    recordSaveMessage: recordSessionSaveMessage,
    previewStartedBefore,
    // Report a problem fills it; while it is absent, as Vibe64 starts or stops, raise-problem is unavailable.
    readProblemReports: () => state.slots.problemReports,
    // The secret questions feature fills it; while it is absent, as Vibe64 starts or stops, secret is unavailable.
    readSecretQuestions: () => state.slots.secretQuestions,
    listProjectSessions: input => listProjectSessions(input, {
      project,
      authorize: authorizeProjectMessage,
      assertOpen: assertProjectOpen
    }),
    readProjectPreview: input => readProjectPreview(input, {
      project,
      authorize: authorizeProjectMessage,
      assertOpen: assertProjectOpen,
      launchTarget: outputTarget
    }),
    sendProjectMessage: input => sendProjectMessage(input, {
      project,
      publish: publishAgentSessionChanged,
      authorize: authorizeProjectMessage,
      assertOpen: assertProjectOpen,
      prepare: prepareProjectMessage,
      send: sendAgentMessage,
      reportFailure: (error, receipt) => logOperationalEvent(logger, "warn", {
        component: "vibe64.project_message",
        event: "vibe64.project_message.delivery_failed",
        error: error.message,
        code: error.code,
        sourceProject: input.sourceProject,
        sourceSession: input.sourceSession,
        ...receipt
      }, "Accepted project message failed during asynchronous delivery.")
    }),
    reportWorkflowOutcome: recordWorkflowOutcome,
    // A turn's repeated commands, and a database server a command started, are told to its AI as Vibe64's note, for
    // the person whose request it runs while they may still use the project, as a planned restart's note is.
    noteAgent: async (sessionId, message, { actor, projectSlug, nextTurn = false }) => {
      const vibe64User = actor ? await authorizeProjectMessage(actor, projectSlug).catch(() => null) : null;
      return noteMainChat(sessionId, { message, nextTurn }, vibe64User ? { vibe64User } : {});
    },
    startPlan: (sessionId, input, options) => routingHandoffs().startPlan(sessionId, input, options),
    // Each pass fix check's start and end, which routing records and carries a pass that waited for them on.
    passFixChecks: {
      started: (...args) => routingHandoffs().passFixCheckStarted(...args),
      ended: (...args) => routingHandoffs().passFixCheckEnded(...args)
    },
    queuePlan: (sessionId, input, options) => routingHandoffs().queuePlan(sessionId, input, options),
    // A plan queued in another session of the project: with the same access checks as messaging it (projectPlanQueue.js).
    queuePlanInSession: input => queueProjectPlan(input, {
      project,
      authorize: authorizeProjectMessage,
      assertOpen: assertProjectOpen,
      publish: publishAgentSessionChanged,
      checkTurn: (sessionId, turn, options) => routingHandoffs().queueingTurn(sessionId, turn, options),
      queueInto: (sessionId, entry, options) => routingHandoffs().queueFrom(sessionId, entry, options)
    }),
    // vibe64-helper's services group; then its own groups other packages registered (registerBuiltInHelperCommandGroup),
    // read at each call, since they register after the terminals service is made; then the host's own groups.
    readHelperCommandGroups: () => [
      servicesGroup,
      passesGroup,
      ...state.slots.builtInHelperCommandGroups,
      ...(helperCommandGroups ?? NO_HELPER_COMMAND_GROUPS)
    ],
    checkRunner,
    logger,
    publishSessionChanged: publishAgentSessionChanged,
    project
  });

  return Object.freeze({
    agentDatabaseCommand,
    agentEnvCommand,
    agentPagesCommand,
    agentPreviewCommand,
    agentSessionCommand,
    // The host's check runner, which plan check runs checks with and each engine's session guidance asks whether a test
    // machine takes the workspace's checks (sessionGuidanceInput.js).
    checkRunner,
    codexGitCommand,
    // The repeated-command count the session command service counts Main turns' commands in, which wakes a looping
    // turn through the quiet-wait watchdog's note.
    commandRepeats,
    outputTarget,
    // The session's pass pages, which the person's decision on a pass's files in Passes also updates.
    passRunPages,
    // The quiet-wait watchdog, which Claude's Main turns report their waits and chat events to.
    quietWaits
  });
}

export {
  createRoutedTurnWakes,
  createServiceCommandServices
};
