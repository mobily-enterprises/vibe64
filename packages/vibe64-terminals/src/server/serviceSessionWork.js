import { AppError } from "@jskit-ai/kernel/server/runtime";
import { normalizeText } from "@jskit-ai/kernel/shared/support/normalize";
import { vibe64Error } from "@local/vibe64-core/server/core";
import { doNothing } from "@local/vibe64-core/shared/doNothing";
import { REPOSITORY_UPDATE_CHECK_METADATA } from "@local/vibe64-core/shared";
import {
  assertSessionRepositoryReview,
  sessionConnectedCopies,
  sessionRepositoryDestination
} from "@local/vibe64-core/server/projectRepository";
import { requireCompletedConversationRewind } from "./assistantChangeover.js";
import { readPlanFinish, recordPlanFinish } from "./assistantWorkPlan.js";
import { repositoryContext, runSessionWorkOperation } from "./sessionWorkGit.js";
import { createSessionConnectedRelease, inspectSessionWorkToSave } from "./sessionConnectedRelease.js";
import {
  connectedCopyWork,
  recoverConnectedCopySaves,
  saveConnectedCopies,
  updateConnectedCopies
} from "./sessionConnectedCopies.js";
import {
  connectedCopyOperations,
  conflictReviewFor,
  copiesOnlySaveRecovered,
  recoverConnectedUpdate,
  refuseBehindSessionSave
} from "./serviceSessionConnectedCopies.js";
import { saveError } from "./sessionWorkCommands.js";
import { throwIfUpdateCancelled, updateSessionWork as updateManagedSessionWork } from "./sessionWorkUpdate.js";
// Update's files are main's: the plan's count of changed files goes on from after it.
import { carryPlanMarkOverUpdate } from "./planSourceChanges.js";
import { recoverSessionWorkUpdate as recoverManagedSessionWorkUpdate } from "./sessionWorkUpdateRecovery.js";
import {
  captureSessionWorkSaveWork,
  inspectSessionWork as inspectManagedSessionWork,
  prepareSessionPullRequestBranch,
  prepareSessionWorkSaveMessage as prepareManagedSessionWorkSaveMessage,
  recoverSessionWorkSave as recoverManagedSessionWorkSave,
  retireSessionWorkSave as retireManagedSessionWorkSave,
  saveSessionWork as saveManagedSessionWork
} from "./sessionWorkSave.js";
import {
  OWN_REPOSITORY_TREE,
  nameSessionSave,
  recordSessionSaveMessage as recordSaveMessage,
  recordedPassSaveMessage,
  sessionSaveMessage
} from "./sessionSaveCommitMessage.js";
import { recordSessionGitCommandActor as writeSessionGitCommandActor } from "./sessionGitCommandActor.js";
import { sourceExclusiveOnSessionAuthority } from "./sessionAuthorityMove.js";
import { createSessionSource as createManagedSessionSource } from "./sessionSource.js";
import { createRepositoryUpkeep } from "./sessionRepositoryUpkeep.js";
import { runVibe64Command } from "@local/vibe64-execution/server";
import { GENESIS_DERIVED_ARTIFACT_PATHS, inspectGenesisPassRun } from "@local/vibe64-genesis/server";
import { recordMasterPass } from "./masterPassRecord.js";
import { logOperationalEvent } from "@local/vibe64-core/server/logging";
import { VIBE64_SESSION_STATUS, assertValidVibe64SessionId } from "@local/vibe64-runtime/server/sessionStore";
import { sessionIsClosing } from "@local/vibe64-runtime/server/sessionLifecycle";
import { throwIfAgentWriteBusy } from "@local/vibe64-runtime/server/agentWriteLock";
import { sessionSourcePath } from "@local/vibe64-core/server/sessionSourcePath";
import { sessionHasActiveAgentRun } from "./serviceSessionRecords.js";
import { withCrucialOperation } from "@local/vibe64-core/server/plannedRestart";

/** @typedef {import("./types.js").ServiceState} ServiceState */
/** @typedef {import("./types.js").ServiceSessionAccess} ServiceSessionAccess */
/** @typedef {import("./types.js").ServiceWorkspacePreparation} ServiceWorkspacePreparation */
/** @typedef {ReturnType<typeof import("./serviceAgentConversations.js").createServiceAgentConversations>} ServiceAgentConversations */
/** @typedef {import("@jskit-ai/kernel/server/types").RuntimeEnv} RuntimeEnv */
/** @typedef {import("@jskit-ai/kernel/server/types").RuntimeLogger} RuntimeLogger */
/** @typedef {import("@local/vibe64-project/server/types").ProjectService} ProjectService */
/** @typedef {import("./types.js").WorkspaceSetupRunner} WorkspaceSetupRunner */
/** @typedef {import("./types.js").SessionAgentManager} SessionAgentManager */
/** @typedef {import("./types.js").CodexGitCommandService} CodexGitCommandService */

// Save's progress when the commit message the session's AI recorded describes less than the work it saves.
const RECORDED_MESSAGE_OLDER = "The commit message recorded for this Save is older than the work, so it is not used.";

/**
 * Logs a Save or Update whose derived artifacts Genesis could not regenerate.
 * @param {RuntimeLogger} logger
 * @param {{ derivedArtifactsKept?: { code: string, message: string } } | null} result
 * @param {"save" | "update"} operation
 * @param {string} operationId
 * @param {string} sessionId
 */
function logDerivedArtifactsKept(logger, result, operation, operationId, sessionId) {
  if (!result?.derivedArtifactsKept) return;
  logOperationalEvent(logger, "warn", {
    code: result.derivedArtifactsKept.code,
    component: "vibe64.session_work",
    error: result.derivedArtifactsKept.message,
    event: "vibe64.session_work.derived_artifacts_kept",
    operation,
    operationId,
    sessionId
  }, "Genesis could not regenerate the project's derived artifacts; the work went ahead with the ones it had.");
}

/**
 * Logs a Save's cache maintenance that failed and will be retried.
 * @param {RuntimeLogger} logger
 * @param {string} operationId
 * @param {string} sessionId
 */
function cacheMaintenanceLog(logger, operationId, sessionId) {
  return (cacheMaintenance = {}) => {
    if (cacheMaintenance.retryable !== true) {
      return;
    }
    logOperationalEvent(logger, "warn", {
      code: cacheMaintenance.code,
      component: "vibe64.session_save",
      event: "vibe64.session_save.cache_maintenance_failed",
      operationId,
      reason: cacheMaintenance.reason,
      sessionId
    }, cacheMaintenance.message || "Vibe64 Save cache maintenance failed.");
  };
}

/**
 * The session's own work Save would commit in its repository (the checkpoint's `sessionWork`), captured as Save
 * captures it.
 * @param {{ commandOptions: object, runCommand: Function }} execution the session's Git execution
 * @param {object} projectRecord
 * @param {object} session
 */
function ownSaveWork(execution, projectRecord, session) {
  return captureSessionWorkSaveWork({
    commandOptions: execution.commandOptions,
    derivedArtifactPaths: GENESIS_DERIVED_ARTIFACT_PATHS,
    project: projectRecord,
    runCommand: execution.runCommand,
    session
  });
}

/**
 * The session's work Save would commit now in each of its repositories (`ownSaveWork`): its own (`OWN_REPOSITORY_TREE`) and
 * each connected copy, by its name, each through its own Git execution, as Save captures them.
 * @param {object} input
 * @param {CodexGitCommandService} input.codexGitCommand
 * @param {RuntimeEnv} input.env
 * @param {{ commandOptions: object, runCommand: Function }} input.execution the session's own Git execution
 * @param {object} input.projectRecord
 * @param {object} input.runtime
 * @param {object} input.session
 * @param {object | null} input.vibe64User
 * @returns {Promise<Record<string, string>>}
 */
async function sessionSaveTrees({ codexGitCommand, env, execution, projectRecord, runtime, session, vibe64User }) {
  const trees = { [OWN_REPOSITORY_TREE]: await ownSaveWork(execution, projectRecord, session) };
  const { executionFor } = connectedCopyOperations({ codexGitCommand, env, runtime, session }, {
    reason: "session-save-message",
    runtime,
    vibe64User
  });
  for (const copy of sessionConnectedCopies(session)) {
    const work = connectedCopyWork(session, projectRecord, copy);
    trees[copy.name] = await ownSaveWork(await executionFor(copy), work.project, work.session);
  }
  return trees;
}

/**
 * `vibe64-helper session save-message`: records the commit message for the session's next Save with the work Save
 * would commit now in its own repository and in each connected copy (`sessionSaveTrees`), captured only once the
 * message is checked: a refused one captures nothing.
 * @param {object} dependencies
 * @param {CodexGitCommandService} dependencies.codexGitCommand
 * @param {RuntimeEnv} dependencies.env
 * @param {ProjectService} dependencies.project
 * @param {ServiceSessionAccess} dependencies.sessionAccess
 * @param {Function} dependencies.sessionWorkExecution the session work's Git execution
 * @param {string} sessionId
 * @param {{ message: unknown, vibe64User?: object | null }} input
 */
async function recordSaveMessageWithTrees({ codexGitCommand, env, project, sessionAccess, sessionWorkExecution }, sessionId, input) {
  const id = String(sessionId || "").trim();
  const read = await sessionAccess.sessionContext(id, input);
  return recordSaveMessage(read.runtime.store, id, input.message, async () => sessionSaveTrees({
    ...await sessionWorkExecution(id, { ...input, ...read }, "session-save-message"),
    codexGitCommand,
    env,
    projectRecord: await project.readCurrentProject(),
    vibe64User: input.vibe64User || null
  }));
}

/** What Save says as it names its commit: the message it was given, the session's own commits' or one it writes. */
function namingProgress(commitMessage, ownMessages, older) {
  if (commitMessage) return "Using the commit message this Save was given.";
  if (ownMessages) return "Using this session's own commit messages.";
  return `${older ? `${RECORDED_MESSAGE_OLDER} ` : ""}Writing a concise name for this work.`;
}

/**
 * A completed plan Vibe64 archived, after its final check or as the person closed it, is finished: Genesis declares
 * finished the pass or passes its request ran, if it ran any, and commits that record alone in the session's source
 * ("Pass finished: ..."), which Save and Update then keep as the end of a commit of its own. The commit message the
 * session's AI recorded for the work, while it still describes the work, becomes the record commit's message, with
 * Genesis's line as its last paragraph, and is spent. A plan with a pass ledger ran that ledger's pass, which Genesis
 * records by its id (`passes done <pass> --commit`, passLedgerDone.js); a plan without one ran no pass (24 Dec 2026: the
 * plan's own `Deep run:` line no longer names one). Nothing happens for a plan archived before it completed, or one
 * already handled; what Genesis did, or why it could not, is kept beside the
 * archived plan (recordPlanFinish), so no later archive asks again. The caller holds the session's write lock, as its
 * archive does; the record's commit takes the project's source lock, as Save's Git work does.
 * @param {{ project: ProjectService, sessionWorkExecution: Function }} dependencies the session work's own
 * @param {{ runtime: object, session: object, vibe64User?: object | null }} context the archive's context
 * @param {{ id: string, completed: boolean, pass?: string } | undefined} archivedPlan manageWorkPlan's
 *   archive
 * @returns {Promise<{ recorded: string[], commit: string | null, error?: string } | null>}
 */
async function finishPlanPass({ project, sessionWorkExecution }, context, archivedPlan) {
  if (!archivedPlan?.completed || await readPlanFinish(context, archivedPlan.id)) return null;
  let finish = { recorded: [], commit: null };
  if (archivedPlan.pass) {
    try {
      finish = await recordSessionPasses({ project, sessionWorkExecution }, context, { pass: archivedPlan.pass });
    } catch (error) {
      finish = { recorded: [], commit: null, error: normalizeText(error?.message) || "Genesis could not record the finished pass." };
    }
  }
  await recordPlanFinish(context, archivedPlan.id, finish);
  return finish;
}

/**
 * Genesis declares finished the pass named (`pass`) or the passes `request` ran, in a record commit of its own in the
 * session's source, under the project's source lock, with the session's recorded Save message as its story, which is
 * spent once used.
 * @param {{ pass: string } | { request: string }} ran
 * @returns {Promise<{ recorded: string[], commit: string | null }>}
 */
function recordSessionPasses({ project, sessionWorkExecution }, context, ran) {
  return project.runProjectSourceExclusive(async () => {
    const { execution, runtime, session } = await sessionWorkExecution(context.session.sessionId, context, "pass-finished", {
      createsCommits: true
    });
    const projectRecord = await project.readCurrentProject();
    // The message the session's AI recorded for the work, while it describes it, says what the pass's commit holds.
    const story = await recordedPassSaveMessage(runtime.store, session.sessionId, () => ownSaveWork(execution, projectRecord, session));
    const recorded = await runSessionWorkOperation({
      commandOptions: execution.commandOptions,
      context: repositoryContext(session, projectRecord),
      input: { message: story?.message || "", ...ran },
      label: "Recording the finished pass",
      operation: "pass-finished",
      project: projectRecord,
      runCommand: execution.runCommand
    });
    if (recorded.commit) await story?.spend();
    return recorded;
  }, { operation: "pass-finished" });
}

/**
 * What declares passes finished in a session: a completed plan's, once archived, and an ended Master pass request's.
 * @param {{ project: object, sessionWorkExecution: Function }} dependencies
 */
function passFinishers(dependencies) {
  return {
    finishArchivedPlan: (context, plan) => finishPlanPass(dependencies, context, plan),
    finishEndedMasterPass: (context, masterPass) => finishMasterPass(dependencies, context, masterPass)
  };
}

/**
 * An ended Master pass request's record in its passes (masterPassRecord.js), from the Master pass's run log in the
 * session's source.
 * @param {{ messageId: string, request: string }} masterPass
 */
function finishMasterPass({ project, sessionWorkExecution, inspectRun = inspectGenesisPassRun }, context, masterPass) {
  return recordMasterPass({
    readFinish: (id) => readPlanFinish(context, id),
    writeFinish: (id, finish) => recordPlanFinish(context, id, finish),
    inspectRun: () => inspectRun({ projectRoot: sessionSourcePath(context.session), run: "master-pass" }),
    record: (request) => recordSessionPasses({ project, sessionWorkExecution }, context, { request })
  }, masterPass);
}

/**
 * A running preparation prepares the source an Update changes, so Update first waits for it, saying so: the run would
 * otherwise record the updated source as the one it prepared. No other one starts while Update holds the lock. A
 * Cancel ends the wait as it ends Update.
 * @param {ServiceWorkspacePreparation} workspacePreparation
 * @param {string} sessionId
 * @param {{ runtime: object, session: object }} context the Update's, whose session is read again after the wait
 * @param {{ onProgress?: (progress: object) => unknown, signal?: AbortSignal | null }} input
 */
async function waitForRunningPreparation(workspacePreparation, sessionId, context, { onProgress, signal = null }) {
  if (!await workspacePreparation.waitForRunningPreparation(sessionId, { onProgress, session: context.session, signal })) return;
  throwIfUpdateCancelled(signal);
  context.session = await context.runtime.getSessionWithoutSource(sessionId);
}

/**
 * What the upkeep of a session's new source runs on: the session opens on repositories kept up, its new source and the
 * project's canonical repository or mirror, with the runner that made the source.
 * @param {ProjectService} project
 * @param {{ runCommand?: Function, session?: object }} input createSessionSource's input
 * @param {string} sourcePath
 */
async function newSourceUpkeep(project, input, sourcePath) {
  return {
    project: await project.readCurrentProject(),
    runCommand: input.runCommand || runVibe64Command,
    session: input.session || {},
    sourcePath
  };
}

/**
 * Answers `work`'s result once it has finished, and then starts Git's upkeep of the session's repositories
 * (sessionRepositoryUpkeep.js) with the session's own Git runner: the editor's tracked work, which the answer never
 * waits for, and which holds no project lock. Its Git waits for `input.repositoryWorkDone`, the caller's own Git work
 * after the answer (a Save retiring its prepared ref): a Git command still running in the repository would keep the
 * upkeep from clearing a dead run's lock.
 * @param {{ project: ProjectService, sessionWorkExecution: Function, upkeep: { start: Function } }} dependencies
 * @param {string} sessionId
 * @param {{ repositoryWorkDone?: Promise<unknown>, vibe64User?: object | null }} input
 * @param {Promise<object>} work
 */
async function upkeepAfterSessionWork({ project, sessionWorkExecution, upkeep }, sessionId, input, work) {
  const result = await work;
  upkeep.start(sessionId, async () => {
    await input.repositoryWorkDone;
    const { execution, session } = await sessionWorkExecution(sessionId, { vibe64User: input.vibe64User || null }, "git-upkeep");
    return { project: await project.readCurrentProject(), runCommand: execution.runCommand, session };
  });
  return result;
}

/**
 * The service's Git upkeep of an idle session's repositories, for a host's periodic pass rather than after a Save or
 * Update: it takes the session's repository lock without waiting, which every Save, Update and repository write holds
 * for its whole run, then the agent-write lock without waiting, and runs only when it gets both and no agent run is
 * active. The locks go once the upkeep is admitted:
 * like the upkeep after a Save, it runs beside later work, kept safe by Git's own locks (sessionRepositoryUpkeep.js).
 * Its Git is local (no transport, as the daemon), so it runs with the plain runner, as a new source's upkeep does,
 * never asking for the person whose GitHub sign-in a session's commands use: a session nobody has messaged has none.
 * Its (sessionId, { runtime? }) answers `{ status: "busy", repositories: [] }`, or `{ status: "ran", repositories }`,
 * each upkeepSessionRepositories result (`{ repositoryPath, maintenance, cleanup }`, or `{ repositoryPath, error }`).
 * @param {{ project: ProjectService, sessionAccess: ServiceSessionAccess, upkeep: { start: Function } }} dependencies
 */
function idleSessionUpkeep({ project, sessionAccess, upkeep }) {
  return async (sessionId, input = {}) => {
    const lockOptions = { operation: "idle-git-upkeep" };
    const admitted = await sessionAccess.runRepositoryWrite(sessionId, { runtime: input.runtime }, (locked) =>
      sessionAccess.runMainAgentWrite(sessionId, locked, async ({ session }) => {
        if (!session || sessionIsClosing(session) || sessionHasActiveAgentRun(session)) return null;
        return { project: await project.readCurrentProject(), runCommand: runVibe64Command, session };
      }, lockOptions), lockOptions);
    if (!admitted || admitted.ok === false) return { status: "busy", repositories: [] };
    return { status: "ran", repositories: await upkeep.start(sessionId, async () => admitted) };
  };
}

/**
 * A repository change under the session's repository lock, which keeps out every other repository write, workspace
 * setup's start and renewal for its whole run. The agent-write lock it takes only for its start check (milliseconds):
 * no conversation replacement is preparing, the session is open, and, unless `whileAssistantWorks` (Save, Update and
 * Save's recovery, which each check themselves that no file changed while they ran), no main-chat turn runs. So a
 * message sent while a Save pushes reaches the assistant at once. A committed source read (`assistantLockThroughout`)
 * keeps the agent-write lock for its whole run, so no turn starts and commits while it reads. The repository lock
 * comes first: nothing takes it while holding the agent-write lock.
 * @param {{ sessionAccess: ServiceSessionAccess, sessionAgent: SessionAgentManager }} dependencies
 */
async function runRepositoryWrite(
  { sessionAccess, sessionAgent },
  sessionId,
  options,
  {
    operation: operationName = "repository-write",
    activeCode = "vibe64_session_repository_agent_active",
    activeMessage = "Wait for the assistant turn to finish before changing this session's repository.",
    assistantLockThroughout = false,
    whileAssistantWorks = false
  },
  operation
) {
  const lockOptions = { operation: operationName, waitMs: 10_000 };
  const write = async (context) => {
    await (options.onRepositoryWriteAcquired || doNothing)();
    return operation(context);
  };
  const result = await sessionAccess.runRepositoryWrite(sessionId, options, async (locked) => {
    const started = await sessionAccess.runMainAgentWrite(sessionId, locked, async (context) => {
      if (!whileAssistantWorks && sessionHasActiveAgentRun(context.session)) {
        const activityCheck = await sessionAgent.ensureSession(sessionId, context);
        context.session = await context.runtime.getSessionWithoutSource(sessionId);
        if (sessionHasActiveAgentRun(context.session)) {
          const error = new Error(activityCheck?.error || activeMessage);
          error.code = activeCode;
          error.retryable = true;
          throw error;
        }
      }
      return assistantLockThroughout ? { value: await write(context) } : { context };
    }, lockOptions);
    if (started?.context) return write(started.context);
    return started && "value" in started ? started.value : started;
  }, lockOptions);
  return throwIfAgentWriteBusy(result);
}

/**
 * A pull request proposes the session's own commits: one whose work is only in its copies is refused, since the pull
 * request would hold no commit. createSessionPullRequest refuses it before it links the session to the pull request or
 * pushes its branch (refusePullRequestWithoutOwnWork), so the Save it advises goes where Saves went; its Save
 * refuses it again before any copy pushes, should the work have changed meanwhile. Any other Save of copies alone goes on.
 * @param {{ creatingPullRequest?: boolean }} context
 */
function refuseCopiesOnlyPullRequest(context) {
  if (context.creatingPullRequest) {
    throw saveError(
      "This session has no work of its own to propose: its work is only in its connected repositories. Save it instead.",
      "vibe64_session_pull_request_no_own_work"
    );
  }
}

/**
 * A pull request's refusals when it can hold nothing, made before it links the session to the pull request or pushes its
 * branch, since once linked, every Save, the one a refusal advises included, goes to the proposal branch: a session with
 * no work at all, with the answer its Save gives, and one whose work is only in its copies (refuseCopiesOnlyPullRequest).
 * @param {{ project: ProjectService, projectRecord: object, session: object }} input
 */
async function refusePullRequestWithoutOwnWork({ project, projectRecord, session }) {
  const work = await inspectSessionWorkToSave({ project, projectRecord, session });
  if (!work.unsaved) throw saveError("This session has no work to save.", "vibe64_session_save_no_changes");
  if (!work.ownSaves) refuseCopiesOnlyPullRequest({ creatingPullRequest: true });
}

/**
 * The refusal for a Git actor that could not be recorded: its own sentence and code (no enabled OS username, no
 * signed-in person), so the client shows a refusal and can branch on the code.
 * @param {{ error?: string, code?: string }} failure
 * @param {string} fallback
 */
function actorRefusal(failure, fallback) {
  return vibe64Error(failure?.error || fallback, failure?.code || "vibe64_session_work_actor_unavailable");
}

/**
 * A session's work in its repository and its connected copies: the work execution, saving and its
 * recovery, updates, pull requests, the session source and its exclusive reads, and the Git command
 * actor.
 * @param {object} dependencies
 * @param {ServiceState} dependencies.state
 * @param {ServiceSessionAccess} dependencies.sessionAccess
 * @param {ServiceWorkspacePreparation} dependencies.workspacePreparation
 * @param {ServiceAgentConversations} dependencies.agentConversations
 * @param {CodexGitCommandService} dependencies.codexGitCommand
 * @param {RuntimeEnv} dependencies.env
 * @param {RuntimeLogger} dependencies.logger
 * @param {ProjectService} dependencies.project
 * @param {SessionAgentManager} dependencies.sessionAgent
 * @param {WorkspaceSetupRunner} dependencies.workspaceSetup
 */
function createServiceSessionWork({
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
}) {
  const connectedRelease = createSessionConnectedRelease({ project, workspaceSetup });
  const nameSave = (prepared, options) => nameSessionSave(prepared, { ...options, agent: sessionAgent, logger });

  const logCacheMaintenance = (operationId, sessionId) => cacheMaintenanceLog(logger, operationId, sessionId);
  const upkeep = createRepositoryUpkeep({ logger, state });
  const upkeepAfter = (sessionId, input, work) => upkeepAfterSessionWork({ project, sessionWorkExecution, upkeep }, sessionId, input, work);
  const upkeepIdleSessionRepositories = idleSessionUpkeep({ project, sessionAccess, upkeep });
  const recordSessionSaveMessage = (sessionId, input) =>
    recordSaveMessageWithTrees({ codexGitCommand, env, project, sessionAccess, sessionWorkExecution }, sessionId, input);

  async function saveSessionWorkInsideWrite(sessionId, input, context) {
    const { onProgress = doNothing } = input;
    const { execution, normalizedSessionId, runtime, session } = await sessionWorkExecution(
      sessionId,
      context,
      "session-save",
      { createsCommits: true }
    );
    const copies = sessionConnectedCopies(session);
    // Every repository this Save commits gets this message word for word, the AI's only while each one's work is the
    // work it was recorded on; without one, the Helper names each commit.
    const repositories = [OWN_REPOSITORY_TREE, ...copies.map(copy => copy.name)];
    const story = await sessionSaveMessage(runtime.store, normalizedSessionId, input.commitMessage, repositories);
    const projectRecord = await project.readCurrentProject();
    const destination = assertSessionRepositoryReview(projectRecord, session, input.destinationReview);
    const assertWorkflow = async () => {
      if (destination.mode !== "github") return;
      const workflow = await project.readRepositoryWorkflow();
      if (workflow.requirePullRequest && !context.creatingPullRequest &&
          !JSON.parse(session.metadata?.github_pull_request || "null")?.number) {
        throw vibe64Error(
          "This project requires a pull request. Create or open a pull request before saving this session.",
          "vibe64_pull_request_required",
          { messageCode: "vibe64_project_pull_request_required" }
        );
      }
    };
    const agentContext = {
      runtime,
      session,
      vibe64User: input.vibe64User || null
    };
    // Copies push first, so the session's own work is checked before any push.
    const ownWork = async () => !copies.length || (await inspectManagedSessionWork({
      derivedArtifactPaths: GENESIS_DERIVED_ARTIFACT_PATHS,
      project: projectRecord,
      session
    })).unsaved === true;
    let ownUnsaved = await ownWork();
    if (ownUnsaved) await assertWorkflow();
    const runProjectSourceExclusive = sourceExclusiveOnSessionAuthority(project, projectRecord, session);
    const operations = connectedCopyOperations({ codexGitCommand, env, runtime, session }, {
      createsCommits: true,
      reason: "session-save",
      runtime,
      vibe64User: input.vibe64User || null
    });
    // Save records the copies' pins in its own source before its own commit, so its own work is compared before then.
    if (copies.length) await story.compare(OWN_REPOSITORY_TREE, () => ownSaveWork(execution, projectRecord, session));
    const release = await connectedRelease.planConnectedSave({
      copies,
      execution: operations,
      onProgress,
      runtime,
      session,
      sessionId: normalizedSessionId
    });
    const connected = copies.length ? await saveConnectedCopies({
      beforePush: async (ready) => {
        // Nothing to save is refused before anything pushes, with the answer the session's status gives.
        if (!release.hasWork(ownUnsaved, ready)) throw saveError("This session has no work to save.", "vibe64_session_save_no_changes");
        if (!release.ownSaves(ownUnsaved, ready)) return refuseCopiesOnlyPullRequest(context);
        if (!ownUnsaved) await assertWorkflow();
        await refuseBehindSessionSave({
          commandOptions: execution.commandOptions,
          operationId: input.operationId,
          project: projectRecord,
          runCommand: execution.runCommand,
          runProjectSourceExclusive,
          session
        });
      },
      copies,
      derivedArtifactPaths: GENESIS_DERIVED_ARTIFACT_PATHS,
      ...operations,
      nameSave: async (prepared, copy) => {
        await story.compare(copy.name, () => prepared.checkpoint.sessionWork);
        return story.message ||
          (await nameSave(prepared, { agentContext, operationId: input.operationId, sessionId: normalizedSessionId })).subject;
      },
      onCacheMaintenance: logCacheMaintenance(input.operationId, normalizedSessionId),
      onProgress,
      operationId: input.operationId,
      project: projectRecord,
      runProjectSourceExclusive,
      session
    }) : [];
    // Copies pushed, the session's own source records them before its own commit.
    const connectedLines = await release.record(connected);
    const recorded = connectedLines.length ? { connectedLines } : {};
    ownUnsaved = ownUnsaved || await ownWork();
    // A Save of copies alone: the release changed nothing in the session's own source.
    if (!ownUnsaved) return story.spend({ connected, ...recorded, ok: true, operationId: input.operationId, reconciled: true, status: "saved" });
    return story.spend(await release.finishing(connected, async () => {
      const saveMessageInput = await prepareManagedSessionWorkSaveMessage({
        commandOptions: execution.commandOptions,
        derivedArtifactPaths: GENESIS_DERIVED_ARTIFACT_PATHS,
        limit: 40,
        operationId: input.operationId,
        project: projectRecord,
        runCommand: execution.runCommand,
        session
      });
      if (!copies.length) await story.compare(OWN_REPOSITORY_TREE, () => saveMessageInput.checkpoint.sessionWork);
      const commitMessage = story.message;
      await onProgress({
        checkpointCommit: saveMessageInput.checkpoint.checkpointCommit,
        checkpointTree: saveMessageInput.checkpoint.checkpointTree,
        kind: "message",
        message: namingProgress(commitMessage, saveMessageInput.ownMessages, story.older),
        sessionHead: saveMessageInput.checkpoint.sessionHead,
        stage: "message-writing"
      });
      const commitTitle = commitMessage ? { subject: commitMessage } : await nameSave(saveMessageInput, {
        agentContext,
        onProgress,
        operationId: input.operationId,
        sessionId: normalizedSessionId
      });
      await onProgress({
        executionProfile: commitTitle.executionProfile,
        kind: "message",
        message: "Version name ready.",
        stage: "message-ready"
      });
      const saved = await saveManagedSessionWork({
        checkpoint: saveMessageInput.checkpoint,
        commandOptions: execution.commandOptions,
        derivedArtifactPaths: GENESIS_DERIVED_ARTIFACT_PATHS,
        message: commitTitle.subject,
        onCacheMaintenance: logCacheMaintenance(input.operationId, normalizedSessionId),
        onProgress: input.onProgress,
        operationId: input.operationId,
        project: projectRecord,
        runCommand: execution.runCommand,
        runProjectSourceExclusive: (operation, options) => project.runProjectSourceExclusive(async () => {
          assertSessionRepositoryReview(await project.readCurrentProject(), session, input.destinationReview);
          await assertWorkflow();
          return operation();
        }, options),
        session
      });
      logDerivedArtifactsKept(logger, saved, "save", input.operationId, normalizedSessionId);
      return {
        ...saved,
        commitTitleExecutionProfile: commitTitle.executionProfile,
        ...(connected.length ? { connected } : {}),
        ...recorded
      };
    }));
  }

  const runSessionRepositoryWrite = (sessionId, options, admission, operation) =>
    runRepositoryWrite({ sessionAccess, sessionAgent }, sessionId, options, admission, operation);

  /**
   * The Git actor an earlier Save already recorded, for its recovery or retirement.
   */
  async function saveExecution(session, sessionId, purpose) {
    const execution = await codexGitCommand.sessionWorkSaveContext({
      session,
      sessionId: String(sessionId || "").trim()
    });
    if (execution?.ok === false) {
      throw Object.assign(new Error(execution.error || `The Git actor for ${purpose} is not available.`), {
        code: execution.code || "vibe64_session_save_actor_unavailable"
      });
    }
    return execution;
  }

  /**
   * A write that records commits (Save, Update) passes
   * `createsCommits`, so its commands carry the author's own Git name and email.
   */
  async function sessionWorkExecution(sessionId, input = {}, reason = "session-work", options = {}) {
    const { createsCommits = false } = options;
    const normalizedSessionId = String(sessionId || "").trim();
    const read = await sessionAccess.sessionContext(normalizedSessionId, input);
    const { runtime } = read;
    let { session } = read;
    const executionInput = { createsCommits, sessionId: normalizedSessionId, vibe64User: input.vibe64User || null };
    let execution = await codexGitCommand.sessionWorkSaveContext({
      ...executionInput,
      session
    });
    if (execution?.ok === false) {
      const sessionSourceRoot = sessionSourcePath(session);
      const recorded = sessionSourceRoot
        ? await writeSessionGitCommandActor({
          env,
          reason,
          runtime,
          session,
          sourceRoot: sessionSourceRoot,
          threadId: session.metadata?.agent_identity_conversation_id || "",
          vibe64User: input.vibe64User,
          workdir: sessionSourceRoot
        })
        : null;
      if (recorded?.ok !== false && recorded) {
        session = recorded.session || await runtime.getSessionWithoutSource(normalizedSessionId);
        execution = await codexGitCommand.sessionWorkSaveContext({
          ...executionInput,
          session
        });
      }
    }
    if (execution?.ok === false) {
      const error = new Error(execution.error || "The Git actor for this repository operation is not available.");
      error.code = execution.code || "vibe64_session_work_actor_unavailable";
      throw error;
    }
    return { execution, normalizedSessionId, runtime, session };
  }

  async function createSessionSource(input = {}) {
    const created = await project.runProjectSourceExclusive(async () => {
      const source = await createManagedSessionSource({ ...input, env, project: await project.readCurrentProject() });
      if (input.session?.metadata?.github_pull_request) {
        const session = input.session.metadata.renewed_from
          ? await input.store.readSessionForRenewal(input.session.sessionId)
          : await input.store.readSession(input.session.sessionId);
        const recorded = await writeSessionGitCommandActor({
          env,
          reason: "pull-request-session",
          runtime: input.runtime,
          session,
          sourceRoot: source.sourcePath,
          workdir: source.sourcePath,
          threadId: "",
          vibe64User: input.vibe64User || null
        });
        if (recorded?.ok === false) throw actorRefusal(recorded, "Your GitHub identity is unavailable.");
      }
      return source;
    }, { operation: "session-source-create" });
    upkeep.start(input.session?.sessionId, () => newSourceUpkeep(project, input, created.sourcePath));
    return created;
  }

  async function recordSessionGitCommandActor(sessionId, input = {}) {
    const normalizedSessionId = String(sessionId || "").trim();
    if (!normalizedSessionId) {
      return {
        ok: false,
        error: "Session id is required to record the Git command actor."
      };
    }
    const { runtime, session } = await sessionAccess.sessionContext(normalizedSessionId, input);
    const sessionSourceRoot = sessionSourcePath(session);
    if (!sessionSourceRoot) {
      return {
        code: "vibe64_session_git_command_actor_source_root_missing",
        error: "Vibe64 session source root is not available for Git command actor tracking.",
        ok: false
      };
    }
    return writeSessionGitCommandActor({
      env,
      reason: input.reason || "session-interaction",
      runtime,
      session,
      sourceRoot: sessionSourceRoot,
      threadId: session.metadata?.agent_identity_conversation_id || "",
      vibe64User: input.vibe64User || null,
      workdir: sessionSourceRoot
    });
  }

  async function saveSessionWork(sessionId, input = {}) {
    const admission = { operation: "save-session-work", whileAssistantWorks: true };
    const save = (context) => saveSessionWorkInsideWrite(sessionId, input, context);
    // Refused while a planned restart is near; otherwise its record names this Save while it runs.
    return upkeepAfter(sessionId, input, withCrucialOperation("save", { sessionId }, () => runSessionRepositoryWrite(sessionId, input, admission, save)));
  }

  async function runSessionSourceReadExclusive(sessionId, operation) {
    const id = assertValidVibe64SessionId(sessionId);
    return runSessionRepositoryWrite(id, {}, {
      operation: "read-session-source",
      activeCode: "vibe64_session_source_read_agent_active",
      activeMessage: "Wait for the assistant turn to finish before reading its committed source snapshot.",
      assistantLockThroughout: true
    }, async (context) => {
      if (state.lifecycle.closing || context.session.status !== VIBE64_SESSION_STATUS.ACTIVE || sessionIsClosing(context.session)) {
        throw new AppError(409, "Committed source reads require an open session that is not closing or renewing.", { code: "vibe64_session_source_read_unavailable" });
      }
      if (workspaceSetup.isRunning(id) || context.session.workspaceSetup?.status === "running") {
        throw Object.assign(new AppError(409, "Workspace setup must finish before reading this session's committed source snapshot.", {
          code: "vibe64_session_source_read_setup_running"
        }), { retryable: true });
      }
      requireCompletedConversationRewind(context.session);
      await agentConversations.assertSessionRenewalIdle(id, context);
      // Repository admission owns the session lease. Save takes this same
      // project lock downstream; acquiring it here preserves that order.
      return project.runProjectSourceExclusive(async () => {
        const session = await context.runtime.getSessionWithoutSource(id);
        const sourceRoot = sessionSourcePath(session);
        if (session.sessionId !== id || !sourceRoot) {
          throw new AppError(409, "This exact session has no available managed source.", { code: "vibe64_session_source_root_missing" });
        }
        return operation({ runtime: context.runtime, session, sourceRoot });
      }, { operation: "read-session-source" });
    });
  }

  async function createSessionPullRequest(sessionId, input = {}) {
    // Each refusal names its own field and limit, so the person knows what to change.
    const refusal = typeof input.title !== "string" || !input.title.trim() ? "Enter a pull request title."
      : input.title.length > 256 ? `Keep the pull request title to 256 characters: it has ${input.title.length}.`
        : input.body != null && (typeof input.body !== "string" || input.body.length > 65536)
          ? "Keep the pull request description to 65,536 characters."
          : input.draft != null && typeof input.draft !== "boolean" ? "Say whether the pull request is a draft or not." : "";
    if (refusal) throw vibe64Error(refusal, "vibe64_session_pull_request_input_invalid");
    return upkeepAfter(sessionId, input, runSessionRepositoryWrite(sessionId, input, { operation: "create-pull-request" }, async (context) => {
      const { runtime } = context;
      let session = context.session;
      const projectRecord = await project.readCurrentProject();
      assertSessionRepositoryReview(projectRecord, session, input.destinationReview);
      let source = session.metadata?.github_pull_request
        ? JSON.parse(session.metadata.github_pull_request)
        : await project.preparePullRequestSource(session, input);
      if (source.number) return { ok: true, pullRequest: source };
      await refusePullRequestWithoutOwnWork({ project, projectRecord, session });

      // Bind before any remote write: an interrupted attempt must never send a later Save to main.
      await runtime.store.mutateSession(sessionId, async () => {
        await runtime.store.writeMetadataValue(sessionId, "github_pull_request", JSON.stringify(source));
        await runtime.store.writeMetadataValue(sessionId, "source_remote_url", `https://github.com/${source.headRepository}.git`);
        await runtime.store.writeMetadataValue(sessionId, "repository_mode", "github");
        await runtime.store.writeMetadataValue(sessionId, REPOSITORY_UPDATE_CHECK_METADATA, "");
      });
      session = await runtime.getSessionWithoutSource(sessionId);
      const recorded = await writeSessionGitCommandActor({
        env,
        reason: "create-pull-request",
        runtime,
        session,
        sourceRoot: sessionSourcePath(session),
        workdir: sessionSourcePath(session),
        threadId: session.metadata?.agent_identity_conversation_id || "",
        vibe64User: input.vibe64User || null
      });
      if (recorded?.ok === false) throw actorRefusal(recorded, "Your GitHub identity is unavailable.");
      session = recorded?.session || await runtime.getSessionWithoutSource(sessionId);
      const { execution } = await sessionWorkExecution(sessionId, { ...context, session }, "create-pull-request");
      await prepareSessionPullRequestBranch({
        project: await project.readCurrentProject(),
        session,
        commandOptions: execution.commandOptions,
        runCommand: execution.runCommand
      });

      const saved = await saveSessionWorkInsideWrite(sessionId, {
        ...input,
        destinationReview: sessionRepositoryDestination(projectRecord, session)
      }, { ...context, session, creatingPullRequest: true });
      await runtime.store.writeMetadataValue(sessionId, "canonical_commit", saved.saveCommit);
      if (saved.reconciled === true) {
        await runtime.store.writeMetadataValue(sessionId, "base_commit", saved.saveCommit);
      }
      await runtime.store.writeMetadataValue(sessionId, "base_branch", source.headBranch);
      await runtime.store.writeMetadataValue(sessionId, "source_default_branch", source.headBranch);

      source = await project.publishSessionPullRequest(source, input);
      await runtime.store.writeMetadataValue(sessionId, "github_pull_request", JSON.stringify(source));
      return { ok: true, pullRequest: source, saveCommit: saved.saveCommit };
    }));
  }

  /**
   * `input.signal` (an AI task's Cancel) stops Update before it starts changing the session's files;
   * a Cancel while Update waits for the session ends it before it records a start.
   */
  async function updateSessionWork(sessionId, input = {}) {
    const { onRepositoryWriteAcquired = doNothing, signal = null } = input;
    // Refused while a planned restart is near; otherwise its record names this Update while it runs.
    return upkeepAfter(sessionId, input, withCrucialOperation("update", { sessionId }, () => runSessionRepositoryWrite(sessionId, {
      ...input,
      async onRepositoryWriteAcquired() {
        throwIfUpdateCancelled(signal);
        await onRepositoryWriteAcquired();
      }
    }, { operation: "update-session-work", whileAssistantWorks: true }, async (context) => {
      await waitForRunningPreparation(workspacePreparation, sessionId, context, input);
      const { execution, runtime, session } = await sessionWorkExecution(sessionId, context, "session-update", { createsCommits: true });
      return carryPlanMarkOverUpdate({ runtime, session }, async () => {
        const projectRecord = await project.readCurrentProject();
        const beforeSourceChange = () => workspacePreparation.invalidateWorkspaceSetup(context, { sourceChange: true });
        const runProjectSourceExclusive = sourceExclusiveOnSessionAuthority(project, projectRecord, session);
        const copies = input.fromBranch ? [] : sessionConnectedCopies(session); // a bring-in merges this repository's own branch
        if (copies.length) {
          await (input.onProgress || doNothing)({ kind: "connected", message: "Updating connected repositories.", stage: "connected-updating" });
        }
        const review = conflictReviewFor(input);
        // Each copy updates on its own: one that cannot leaves the others and this session's own update to proceed.
        const connected = await updateConnectedCopies({
          ...review.connected,
          beforeSourceChange,
          copies,
          derivedArtifactPaths: GENESIS_DERIVED_ARTIFACT_PATHS,
          ...connectedCopyOperations({ codexGitCommand, env, runtime, session }, {
            createsCommits: true,
            reason: "session-update",
            runtime,
            vibe64User: input.vibe64User || null
          }),
          onProgress: input.onProgress,
          operationId: input.operationId,
          project: projectRecord,
          runProjectSourceExclusive,
          session,
          signal
        });
        if (copies.length) await connectedRelease.restoreUnsavedConnectionsLock(session, execution);
        const updated = await updateManagedSessionWork({
          ...review.own,
          beforeSourceChange,
          commandOptions: execution.commandOptions,
          historyReview: input.historyReview,
          onProgress: input.onProgress,
          operationId: input.operationId,
          project: projectRecord,
          derivedArtifactPaths: GENESIS_DERIVED_ARTIFACT_PATHS,
          ...(input.fromBranch ? { fromBranch: input.fromBranch } : {}),
          runCommand: execution.runCommand,
          runProjectSourceExclusive,
          session,
          signal
        });
        logDerivedArtifactsKept(logger, updated, "update", input.operationId, sessionId);
        return connected.length ? { ...updated, connected } : updated;
      });
    })));
  }

  /**
   * Recovers an interrupted Update: first the copy it was applying, then the session's own repository.
   */
  async function recoverSessionWorkUpdate(sessionId, input = {}) {
    return upkeepAfter(sessionId, input, runSessionRepositoryWrite(sessionId, input, { operation: "recover-session-update" }, async (context) => {
      await waitForRunningPreparation(workspacePreparation, sessionId, context, input);
      const { execution, runtime, session } = await sessionWorkExecution(sessionId, context, "session-update-recovery", { createsCommits: true });
      const projectRecord = await project.readCurrentProject();
      const recoveryInput = {
        beforeSourceChange: () => workspacePreparation.invalidateWorkspaceSetup(context, { sourceChange: true }),
        project: projectRecord,
        recovery: input.recovery || {},
        runProjectSourceExclusive: sourceExclusiveOnSessionAuthority(project, projectRecord, session),
        session
      };
      const connected = await recoverConnectedUpdate({ ...recoveryInput, codexGitCommand, env, runtime });
      const recovered = await recoverManagedSessionWorkUpdate({
        ...recoveryInput,
        commandOptions: execution.commandOptions,
        runCommand: execution.runCommand
      });
      return connected ? { ...recovered, connected: [connected] } : recovered;
    }));
  }

  /**
   * Recovers an interrupted Save: first each copy it pushed but did not record, then the session's own
   * repository. Like Save, it keeps every file the AI writes meanwhile, so it runs while the AI works.
   */
  async function recoverSessionWorkSave(sessionId, input = {}) {
    const admission = { operation: "recover-session-save", whileAssistantWorks: true };
    return upkeepAfter(sessionId, input, runSessionRepositoryWrite(sessionId, input, admission, async ({ runtime, session }) => {
      const projectRecord = await project.readCurrentProject();
      const runProjectSourceExclusive = sourceExclusiveOnSessionAuthority(project, projectRecord, session);
      const connected = await recoverConnectedCopySaves({
        copies: sessionConnectedCopies(session),
        ...connectedCopyOperations({ codexGitCommand, env, runtime, session }),
        operationId: input.recovery?.operationId,
        project: projectRecord,
        runProjectSourceExclusive,
        session
      });
      const execution = await saveExecution(session, sessionId, "Save recovery");
      let recovered;
      try {
        recovered = await recoverManagedSessionWorkSave({
          commandOptions: execution.commandOptions,
          project: projectRecord,
          recovery: input.recovery || {},
          runCommand: execution.runCommand,
          runProjectSourceExclusive,
          session
        });
      } catch (error) {
        if (!await copiesOnlySaveRecovered(error, { project, projectRecord, runtime, session })) throw error;
        return { connected, ok: true, operationId: input.recovery?.operationId, reconciled: true, recovered: true, status: "saved" };
      }
      return connected.length ? { ...recovered, connected } : recovered;
    }));
  }

  /**
   * Retiring deletes only a Vibe64-internal ref and never touches the
   * worktree, so it takes only the repository lock (serialising with Save and
   * its recovery) and never the agent-write lock: an assistant turn or a message
   * the person sent after Save finished neither waits for it nor stops it.
   */
  async function retireSessionWorkSave(sessionId, input = {}) {
    const result = await sessionAccess.runRepositoryWrite(sessionId, input, async ({ runtime }) => {
      const session = await runtime.getSessionWithoutSource(sessionId);
      const execution = await saveExecution(session, sessionId, "retiring this Save");
      await retireManagedSessionWorkSave({
        commandOptions: execution.commandOptions,
        operationId: input.operationId,
        project: await project.readCurrentProject(),
        runCommand: execution.runCommand,
        session
      });
      return { ok: true };
    }, { operation: "retire-session-save", waitMs: 10_000 });
    if (result?.ok === false) {
      throw Object.assign(new Error(result.error), { code: result.code, details: result.details, retryable: true });
    }
    return result;
  }

  return Object.freeze({
    createSessionPullRequest,
    createSessionSource,
    ...passFinishers({ project, sessionWorkExecution }),
    recordSessionGitCommandActor,
    recordSessionSaveMessage,
    recoverSessionWorkSave,
    recoverSessionWorkUpdate,
    retireSessionWorkSave,
    runSessionSourceReadExclusive,
    saveSessionWork,
    sessionWorkExecution,
    updateSessionWork,
    upkeepIdleSessionRepositories
  });
}

const __testables = Object.freeze({ actorRefusal });

export {
  createServiceSessionWork,
  __testables
};
