import { assistantRoutingFromMetadata } from "@local/vibe64-runtime/shared/assistantRouting";
import { createMainBrowserConversations } from "./mainBrowserConversations.js";
import { createMainConversationAuthority } from "./mainConversationAuthority.js";
import { createSessionArchive } from "./sessionArchive.js";
import { createSessionAssistant } from "./sessionAssistant.js";
import { createSessionCatalogue } from "./sessionCatalogue.js";
import { createSessionCreation } from "./sessionCreation.js";
import { createSessionMessages } from "./sessionMessages.js";
import { createSessionRenewalController } from "./sessionRenewal.js";
import { createSessionRepositoryReads } from "./sessionRepositoryReads.js";
import { createSessionRepositoryUpdates } from "./sessionRepositoryUpdates.js";
import { createSessionStartupRecovery } from "./sessionStartupRecovery.js";
import { createSessionWork } from "./sessionWork.js";
import { createSessionWorkOperations } from "./sessionWorkOperations.js";
import { createSessionWorkRecovery } from "./sessionWorkRecovery.js";
import { createSessionWorkspaceSetup } from "./sessionWorkspaceSetup.js";
import { normalizeText } from "@jskit-ai/kernel/shared/support/normalize";
import { sessionPassRunOpen, sessionPassUnproven } from "@local/vibe64-terminals/server/sessionRecords";

const LISTED_CONFLICTS = 5;

/**
 * Why automatic save stopped at the Update it ran first, in words, with the one button that leads on: the Update
 * notice's Fix it with AI, which repairs a conflict, or any other Update problem, and then runs Update itself. When
 * automatic save ran that fix itself (`fix`), the note says how it ended, and that the button tries it again.
 * @param {{ error?: string, details?: object }} update the Update's refusal: its message, and a conflict's
 *   `conflictRecovery`, `conflictPaths` and `connectedRepository`
 * @param {string} fix how the fix automatic save ran itself ended, in a sentence; empty when it ran none
 */
function automaticUpdateStopped(update, fix) {
  const details = update.details || {};
  const recovery = details.conflictRecovery || null;
  const repository = normalizeText(details.connectedRepository || recovery?.connectedRepository);
  const files = recovery?.conflictPaths || details.conflictPaths || [];
  const listed = files.slice(0, LISTED_CONFLICTS).join(", ") + (files.length > LISTED_CONFLICTS ? ` and ${files.length - LISTED_CONFLICTS} more` : "");
  const stopped = recovery
    ? `it conflicts with the newer saved work${repository ? ` in ${repository}` : ""}${listed ? `: ${listed}` : ""}.`
    : `Update stopped: ${(normalizeText(update.error) || "it did not finish").replace(/[.\s]+$/u, "")}.`;
  const tried = fix ? ` ${fix}` : "";
  return `Automatic save didn't run: this session needed an Update first, and ${stopped}${tried} Nothing was saved. ` +
    `Choose Fix it with AI on the Update notice${fix ? " to try again" : ""}: it repairs that and runs Update. Then choose Save.`;
}

/** A sentence's words as the note quotes them: trimmed, ending with one full stop. */
function sentence(text) {
  return `${(normalizeText(text) || "it gave no reason").replace(/[.\s]+$/u, "")}.`;
}

/**
 * No AI tasks in this server: automatic save stops at an Update that stopped, as the note says.
 * @type {import("./types.js").UpdateRepair}
 */
async function repairNoUpdate() {
  return null;
}

/** @typedef {import("./types.js").SessionPresenceService} SessionPresenceService */
/** @typedef {import("@local/vibe64-project/server/types").PublishProjectChanged} PublishProjectChanged */
/** @typedef {import("@local/vibe64-source-editor/server/types").SourceEditorService} SourceEditorService */
/** @typedef {import("@local/vibe64-accounts/server/types").AccountsService} AccountsService */
/** @typedef {import("@jskit-ai/kernel/server/types").ActionCatalogue} ActionCatalogue */
/** @typedef {import("@jskit-ai/kernel/server/types").RuntimeLogger} RuntimeLogger */
/** @typedef {import("@local/vibe64-project/server/types").ProjectService} ProjectService */
/** @typedef {import("@local/vibe64-core/server/types").PublishSessionChanged} PublishSessionChanged */
/** @typedef {import("@local/vibe64-terminals/server/types").TerminalsService} TerminalsService */
/** @typedef {import("@local/vibe64-runtime/server/runtime").Vibe64SessionRuntime} Vibe64SessionRuntime */
/** @typedef {import("./types.js").WorkspaceSetupRunner} WorkspaceSetupRunner */
/** @typedef {import("./types.js").RenewalActorRestoration} RenewalActorRestoration */
/** @typedef {import("./types.js").SessionArchivePreparation} SessionArchivePreparation */
/** @typedef {import("./types.js").AccountsInitializeModelRouting} AccountsInitializeModelRouting */

/**
 * The vibe64.sessions service: every session operation, each from the part
 * of the session that owns it.
 * @param {object} dependencies
 * @param {ActionCatalogue} dependencies.actions
 * @param {number} [dependencies.answerMs] the held answer window of the page's creations, archives, Main chat sends
 *   and integration continuations (`createHeldWork`), by default two seconds; a test shortens it
 * @param {SessionArchivePreparation} dependencies.archivePreparation
 * @param {import("./types.js").ConversationSizeMeasure} dependencies.conversationSize the host's measure of a
 *   session's AI conversation, or measureNothing
 * @param {AccountsInitializeModelRouting} dependencies.initializeModelRouting
 * @param {boolean} dependencies.localhostCheckBypassed
 * @param {RuntimeLogger} dependencies.logger
 * @param {ProjectService} dependencies.project
 * @param {PublishProjectChanged} dependencies.publishProjectChanged
 * @param {PublishSessionChanged} dependencies.publishSessionChanged
 * @param {RenewalActorRestoration} dependencies.restoreRenewalActor
 * @param {SessionPresenceService} dependencies.sessionPresence
 * @param {WorkspaceSetupRunner} dependencies.setupRunner
 * @param {SourceEditorService} dependencies.sourceEditor
 * @param {TerminalsService} dependencies.terminals
 * @param {(runtime: object, session: object) => Promise<{ title: string, autoSave: boolean } | null>}
 *   [dependencies.passRunOpen] the pass run Genesis's status shows open in a session (Terminals' sessionPassRunOpen
 *   unless a test stands in)
 * @param {(runtime: object, session: object) => Promise<{ pass: string, title: string,
 *   unproven: { n: number, summary: string }[] } | null>} [dependencies.passUnproven] the open pass run's findings
 *   not yet proven or dismissed, which hold every Save (Terminals' sessionPassUnproven unless a test stands in)
 */
function createService({
  actions,
  answerMs,
  archivePreparation,
  conversationSize,
  initializeModelRouting,
  localhostCheckBypassed,
  logger,
  project,
  publishProjectChanged,
  publishSessionChanged,
  restoreRenewalActor,
  sessionPresence,
  setupRunner,
  sourceEditor,
  terminals,
  passRunOpen = sessionPassRunOpen,
  passUnproven = sessionPassUnproven
}) {
  const workOperations = createSessionWorkOperations();
  const workspaceSetup = createSessionWorkspaceSetup({
    project,
    publishSessionChanged,
    setupRunner
  });
  const recovery = createSessionWorkRecovery({
    terminals,
    workOperations,
    workspaceSetup
  });
  const repositoryUpdates = createSessionRepositoryUpdates({
    project,
    publishSessionChanged,
    terminals,
    workOperations
  });
  const archive = createSessionArchive({
    answerMs,
    archivePreparation,
    logger,
    project,
    terminals,
    setupRunner,
    publishSessionChanged
  });
  const work = createSessionWork({
    logger,
    passRunOpen,
    passUnproven,
    project,
    publishSessionChanged,
    recovery,
    repositoryUpdates,
    terminals,
    workOperations,
    workspaceSetup
  });
  const catalogue = createSessionCatalogue({
    project,
    publishSessionChanged,
    sessionPresence,
    terminals
  });
  const assistant = createSessionAssistant({
    initializeModelRouting,
    project,
    publishSessionChanged,
    terminals
  });
  const creation = createSessionCreation({
    answerMs,
    assistant,
    logger,
    project,
    publishSessionChanged,
    setupRunner,
    terminals,
    workspaceSetup
  });
  const authority = createMainConversationAuthority({ localhostCheckBypassed });
  const messages = createSessionMessages({
    answerMs,
    conversationSize,
    logger,
    mainBrowserAuthority: authority.mainBrowserAuthority,
    project,
    publishProjectChanged,
    publishSessionChanged,
    setupRunner,
    sourceEditor,
    terminals
  });
  const repositoryReads = createSessionRepositoryReads({ project, terminals });
  const renewal = createSessionRenewalController({
    prepareArchive: archive.prepareArchive,
    project,
    publishSessionChanged,
    resolveSuccessorAssistant: assistant.resolveSessionStart,
    restoreRenewalActor,
    setupRunner,
    terminals
  });
  const startupRecovery = createSessionStartupRecovery({
    logger,
    project,
    resumeSessionArchives: archive.resumeSessionArchives,
    resumeSessionRenewals: renewal.resumeSessionRenewals
  });

  const browserConversations = createMainBrowserConversations({ actions, inspectHeldMessage: messages.inspectHeldMessage, terminals });

  let updateRepair = repairNoUpdate;

  /**
   * The Update automatic save ran first stopped: Fix it with AI repairs it, as the Update notice's button does, run
   * by Vibe64 itself (updateRepair, the AI tasks' Fix Update), and automatic save waits for it to end. Answers the note
   * that stops here, or null once the fix ended Done: Update succeeded, and Save follows.
   * @param {string} sessionId
   * @param {{ ok: false, error?: string, details?: object }} updated the Update's refusal
   * @param {{ vibe64User: object | null }} input
   */
  async function repairStoppedUpdate(sessionId, updated, input) {
    let fix;
    try {
      fix = await updateRepair(sessionId, input);
    } catch (error) {
      return automaticUpdateStopped(updated, `Vibe64 couldn't start Fix it with AI: ${sentence(error?.message)}`);
    }
    if (!fix) return automaticUpdateStopped(updated, "");
    if (fix.done) return null;
    return automaticUpdateStopped(updated, `Vibe64 ran Fix it with AI itself, and it ended Not done: ${sentence(fix.outcome)}`);
  }

  /**
   * Automatic save: once finished work's last turn ends, Main chat's autoSave
   * preference runs the ordinary Save, in any chat mode. When Save needs the
   * newer saved work first, it runs the ordinary Update, then Save again. When
   * that Update stops (a conflict, say), it runs Fix it with AI on it itself and
   * waits for it: once the fix ends Done, Save runs, while autoSave is still on.
   * It stops only when the fix can't start or ends Not done, or with no AI
   * tasks in this server. Returns the short chat note; one that starts
   * "Automatic save didn't run" saved nothing.
   * @param {string} sessionId
   * @param {{ submittedBy?: object | null }} details
   */
  async function saveAfterCompletedPlan(sessionId, details) {
    const runtime = await project.createRuntimeWithoutSource();
    const autoSaveOn = async () => {
      const session = await runtime.getSessionWithoutSource(sessionId);
      return Boolean(assistantRoutingFromMetadata(session.metadata)?.autoSave);
    };
    if (!await autoSaveOn()) return "";
    const input = { vibe64User: details.submittedBy };
    let saved = await work.saveToCurrentDestination(sessionId, input);
    const updateFirst = saved?.ok === false && saved.code === "vibe64_session_save_update_required";
    let repaired = false;
    if (updateFirst) {
      const updated = await work.updateSessionWork(sessionId, input);
      if (updated?.ok === false) {
        const stopped = await repairStoppedUpdate(sessionId, updated, input);
        if (stopped) return stopped;
        repaired = true;
        // The fix may take a while: the person may have turned automatic save off meanwhile.
        if (!await autoSaveOn()) {
          return "Automatic save didn't run: Fix it with AI repaired the Update this session needed first, but " +
            "Automatically save changes is off now, so nothing was saved. Choose Save.";
        }
      }
      saved = await work.saveToCurrentDestination(sessionId, input);
    }
    if (saved?.ok !== false) {
      if (repaired) {
        return "Updated this session onto the newer saved work, after Fix it with AI repaired that Update, then saved automatically.";
      }
      return updateFirst ? "Updated this session onto the newer saved work, then saved automatically." : "Saved automatically.";
    }
    return saved.code === "vibe64_session_save_no_changes"
      ? "Automatic save: nothing new to save."
      : `Automatic save didn't run: ${normalizeText(saved.error) || "Save was refused."}`;
  }

  /**
   * The AI tasks' Fix Update, which automatic save runs on an Update that stopped; null puts back none.
   * @param {import("./types.js").UpdateRepair | null} repair
   */
  function setUpdateRepair(repair) {
    updateRepair = repair || repairNoUpdate;
  }

  const service = Object.freeze({
    browserConversations,
    readConversationContext: authority.conversationContextGrant,

    archiveSession: archive.archiveSession,
    startSessionArchive: archive.startSessionArchive,
    resumeSessionArchives: archive.resumeSessionArchives,
    sessionArchiveObstacle: archive.sessionArchiveObstacle,
    sessionArchiveProblem: archive.sessionArchiveProblem,

    resumeInterruptedWork: startupRecovery.start,
    stopResumingInterruptedWork: startupRecovery.stop,

    cancelSessionRenewal: renewal.cancelSessionRenewal,
    closeSessionRenewalWork: renewal.closeSessionRenewalWork,
    confirmSessionRenewal: renewal.confirmSessionRenewal,
    inspectSessionRenewal: renewal.inspectSessionRenewal,
    requestSessionRenewalDraft: renewal.requestSessionRenewalDraft,
    resumeSessionRenewals: renewal.resumeSessionRenewals,
    retrySessionRenewal: renewal.retrySessionRenewal,
    updateSessionRenewalDraft: renewal.updateSessionRenewalDraft,

    broadcastSessionPreviewState: catalogue.broadcastSessionPreviewState,
    closeSessionPresence: catalogue.closeSessionPresence,
    inspectSession: catalogue.inspectSession,
    listArchivedSessions: catalogue.listArchivedSessions,
    listSessions: catalogue.listSessions,
    pinSession: catalogue.pinSession,
    readSessionConversationLog: catalogue.readSessionConversationLog,
    renameSession: catalogue.renameSession,
    updateCurrentSession: catalogue.updateCurrentSession,
    updateSessionPresence: catalogue.updateSessionPresence,

    createSession: creation.createSession,
    startSessionCreation: creation.startSessionCreation,

    inspectAssistantAccess: assistant.inspectAssistantAccess,
    listAssistantCapabilities: assistant.listAssistantCapabilities,
    updateAssistantModelAccess: assistant.updateAssistantModelAccess,
    updateAssistantSelection: assistant.updateAssistantSelection,

    createSessionPullRequest: work.createSessionPullRequest,
    inspectSessionChangeDiff: work.inspectSessionChangeDiff,
    inspectSessionChanges: work.inspectSessionChanges,
    inspectSessionWork: work.inspectSessionWork,
    saveSessionWork: work.saveSessionWork,
    // The Saves and Updates the buttons started, and the creations, archives and pull requests the page holds.
    settleStartedWork: async () => {
      await Promise.all([work.settleStartedWork(), creation.close(), archive.close()]);
    },
    startSessionPullRequest: work.startSessionPullRequest,
    startSessionSave: work.startSessionSave,
    startSessionUpdate: work.startSessionUpdate,
    updateSessionWork: work.updateSessionWork,

    checkSessionUpdates: repositoryUpdates.checkSessionUpdates,
    probeRepositoryUpdates: repositoryUpdates.probeRepositoryUpdates,

    prepareStarterWorkspace: workspaceSetup.prepareStarterWorkspace,
    retryWorkspaceSetup: workspaceSetup.retryWorkspaceSetup,

    approveMainChatApproval: messages.approveMainChatApproval,
    approveMainChatMessage: messages.approveMainChatMessage,
    closeHeldMessages: messages.closeHeldMessages,
    declineMainChatApproval: messages.declineMainChatApproval,
    editMainChatApproval: messages.editMainChatApproval,
    inspectHeldMessage: messages.inspectHeldMessage,
    interruptAgentTurn: messages.interruptAgentTurn,
    stopAgentBackgroundItem: messages.stopAgentBackgroundItem,
    readMainChatApprovals: messages.readMainChatApprovals,
    resumeIntegrationContinuation: messages.resumeIntegrationContinuation,
    sendAgentMessage: messages.sendAgentMessage,
    sendMainChatMessage: messages.sendMainChatMessage,
    skipIntegrationSetupRequest: messages.skipIntegrationSetupRequest,
    withdrawMainChatApproval: messages.withdrawMainChatApproval,
    zapSessionConversation: messages.zapSessionConversation,

    inspectRepositoryHistory: repositoryReads.inspectRepositoryHistory,
    inspectRepositoryVersionFileDiff: repositoryReads.inspectRepositoryVersionFileDiff,
    inspectRepositoryVersionFiles: repositoryReads.inspectRepositoryVersionFiles,

    // readable-check: allow setter-seam - cycle: vibe64.ai-tasks requires vibe64.sessions, and runs automatic save's Fix Update
    setUpdateRepair
  });
  // The sessions feature's shutdown clears them.
  // readable-check: allow setter-seam - cycle: vibe64.sessions requires vibe64.terminals
  terminals.setPlanCompleted(saveAfterCompletedPlan);
  // `vibe64-helper session update` runs this same Update.
  // readable-check: allow setter-seam - cycle: vibe64.sessions requires vibe64.terminals
  terminals.setSessionUpdate(work.updateSessionWork);
  // `vibe64-helper session save` runs the Save automatic save runs, once the session command has found that the
  // main chat's AI asks, with its Automatically save changes on.
  // readable-check: allow setter-seam - cycle: vibe64.sessions requires vibe64.terminals
  terminals.setSessionSave(work.saveToCurrentDestination);
  // A session with no AI chosen chooses it with its first message, as a new session does.
  // readable-check: allow setter-seam - cycle: vibe64.sessions requires vibe64.terminals
  terminals.setSessionStart(assistant.resolveSessionStart);
  return service;
}

export { createService };
