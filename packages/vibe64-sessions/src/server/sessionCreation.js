import {
  assertProjectEffectAdmission,
  currentProjectRequestContext
} from "@local/vibe64-core/server/projectRequestContext";
import { vibe64Error } from "@local/vibe64-core/server/core";
import { vibe64SessionDebugError, vibe64SessionDebugLog } from "@local/vibe64-runtime/server/sessionDebugLog";
import { assertValidVibe64SessionId } from "@local/vibe64-runtime/server/sessionStore";
import { writeWorkspaceSetupState } from "@local/vibe64-runtime/server/workspaceSetupState";
import { serializeVibe64AssistantSelection, VIBE64_ASSISTANT_SELECTION_METADATA } from "@local/vibe64-runtime/shared";
import { ASSISTANT_ROUTING_METADATA } from "@local/vibe64-runtime/shared/assistantRouting";
import { ASSISTANT_NO_FINISHING } from "@local/vibe64-runtime/shared/assistantFinishing";
import { doNothing } from "@local/vibe64-core/shared/doNothing";
import { createHeldRequests } from "@local/vibe64-core/server/heldRequests";
import { sessionsOccupyingPolicySlots } from "./sessionPolicySlots.js";
import { publicSession, sessionResult } from "./sessionResults.js";
import { trustedAssistantUser } from "./trustedAssistantUser.js";
import { normalizeText } from "@jskit-ai/kernel/shared/support/normalize";
import { refuseDuringPlannedRestart } from "@local/vibe64-core/server/plannedRestart";

/** @typedef {import("@local/vibe64-project/server/types").ProjectService} ProjectService */
/** @typedef {import("@local/vibe64-core/server/types").PublishSessionChanged} PublishSessionChanged */
/** @typedef {import("@local/vibe64-terminals/server/types").TerminalsService} TerminalsService */
/** @typedef {import("./types.js").WorkspaceSetupRunner} WorkspaceSetupRunner */
/** @typedef {import("./types.js").SessionWorkspaceSetup} SessionWorkspaceSetup */
/** @typedef {ReturnType<typeof import("./sessionAssistant.js").createSessionAssistant>} SessionAssistant */

/** @param {TerminalsService} terminals */
function sessionRuntimeOptions(terminals) {
  return { createSessionSource: (context) => terminals.createSessionSource(context) };
}

function sessionCreationLimitError(policy) {
  return vibe64Error(
    normalizeText(policy?.creation?.disabledReason) || "No more sessions can be created for this project.",
    "vibe64_session_creation_limit",
    {
      details: {
        maxOpenSessions: Number(policy?.limits?.maxOpenSessions || 0),
        openSessionCount: Number(policy?.limits?.openSessionCount || 0)
      }
    }
  );
}

// What a new session's workspace preparation says when it could not start and the refusal has no words of its own
// for a person (a plain Error carries paths and codes).
const WORKSPACE_SETUP_NOT_STARTED = "Workspace preparation could not start. Use Prepare workspace to try again.";

/**
 * The session's failed workspace preparation, saved where its notice reads it, for a preparation that could not
 * start: a refusal in words (a 4xx) says why itself, anything else says to prepare the workspace again.
 * @param {object} runtime
 * @param {string} sessionId
 * @param {unknown} error
 */
async function saveWorkspaceSetupNotStarted(runtime, sessionId, error) {
  const status = Number(error?.statusCode ?? error?.status);
  const refusal = status >= 400 && status < 500 ? normalizeText(error?.message) : "";
  const now = new Date().toISOString();
  await writeWorkspaceSetupState(runtime.store, sessionId, {
    diagnostic: refusal ? `${refusal.replace(/[.\s]+$/u, "")}. Use Prepare workspace to try again.` : WORKSPACE_SETUP_NOT_STARTED,
    finishedAt: now,
    startedAt: now,
    status: "failed"
  });
}

// A session the page creates and Vibe64 no longer holds (it restarted, or the first request never arrived): its repeat
// creates nothing, as the session may already exist.
const CREATION_NOT_FOLLOWED = Object.freeze({
  code: "vibe64_session_creation_not_followed",
  error: "Vibe64 restarted or lost this new session while creating it. Check the session list before creating another."
});

/**
 * A new session, admitted under the project's session limit, started on its
 * resolved assistant, and its workspace preparation begun. `createSession` is
 * the assistant tool's and the server's own; `startSessionCreation` is the
 * page's, held while it goes on (`heldRequests.js`), and `close`, at shutdown,
 * resolves once every held creation has ended.
 * @param {object} dependencies
 * @param {number} [dependencies.answerMs] the page's held answer window (`createHeldRequests`), by default two seconds
 * @param {SessionAssistant} dependencies.assistant
 * @param {import("@jskit-ai/kernel/server/types").RuntimeLogger} dependencies.logger
 * @param {ProjectService} dependencies.project
 * @param {PublishSessionChanged} dependencies.publishSessionChanged
 * @param {WorkspaceSetupRunner} dependencies.setupRunner
 * @param {TerminalsService} dependencies.terminals
 * @param {SessionWorkspaceSetup} dependencies.workspaceSetup
 */
function createSessionCreation({
  answerMs,
  assistant,
  logger,
  project,
  publishSessionChanged,
  setupRunner,
  terminals,
  workspaceSetup
}) {
  /**
   * Only an internal caller may supply a server-reserved identity. `stage` names what the creation does: `assistant`
   * (resolving its assistant), `session-policy` (waiting for the project's session admission), `source` (making
   * the session's source), then `workspace-setup` (starting its preparation).
   */
  async function createSession(input, options = {}) {
    const {
      sessionId,
      expectedCommit,
      stage = doNothing
    } = options;
    return sessionResult(async () => {
      assertProjectEffectAdmission();
      // Refused while a planned restart is near, before anything is written.
      refuseDuringPlannedRestart("session-create");
      if (sessionId !== undefined) assertValidVibe64SessionId(sessionId);
      if (expectedCommit !== undefined) {
        if (sessionId === undefined || typeof expectedCommit !== "string" ||
          !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/iu.test(expectedCommit)) {
          throw new TypeError("An internal source commit requires a reserved session ID and a complete Git object ID.");
        }
        if (input.repositoryBranch != null || input.pullRequestNumber != null) {
          throw new TypeError("An internal source commit cannot be combined with a branch or pull request selection.");
        }
      }
      const vibe64User = trustedAssistantUser(input);
      let learningRuntime = null;
      if (currentProjectRequestContext()?.learningScope) {
        if (sessionId === undefined) {
          throw new TypeError("Learning creation requires a server-reserved session ID.");
        }
        if ((currentProjectRequestContext().learningScope.noExercise && expectedCommit !== undefined) ||
          ["repositoryBranch", "pullRequestNumber", "expectedCommit",
            "sourceContext", "sourcePath", "sourceRoot", "projectSessionSourceRoot", "createSessionSource"]
            .some(name => Object.hasOwn(input, name))) {
          throw new TypeError(currentProjectRequestContext().learningScope.noExercise
            ? "A source-less learning session cannot select source, branch, pull request or commit options."
            : "A saved practice learning session cannot select different source, branch, pull request or commit options.");
        }
        learningRuntime = await project.createRuntime(sessionRuntimeOptions(terminals));
        if (!learningRuntime.learningScope) {
          throw new TypeError("Learning creation requires the trusted Project learning runtime.");
        }
      }
      const pullRequest = input.pullRequestNumber == null ? null : await project.resolvePullRequestSource({
        number: input.pullRequestNumber,
        vibe64User
      });
      if (pullRequest && input.repositoryBranch) {
        throw vibe64Error("Choose a branch or a pull request for this session.", "vibe64_session_source_choice_conflict");
      }
      // A new chat starts in Auto, a lesson in Junior.
      stage("assistant");
      const { assistantSelection, assistantRouting: startRouting } = await assistant.resolveSessionStart(input, {
        vibe64User,
        ...(learningRuntime ? { mode: "junior" } : {})
      });
      // A lesson runs no pass after a plan and never saves by itself: Deslop must never rewrite a
      // learner's code, and a lesson teaches Save.
      const assistantRouting = learningRuntime ? { ...startRouting, ...ASSISTANT_NO_FINISHING } : startRouting;
      const runtime = learningRuntime || await project.createRuntime(sessionRuntimeOptions(terminals));
      if (runtime.learningScope && !learningRuntime) {
        throw new TypeError("Learning creation requires the trusted Project learning context.");
      }
      const createAdmittedSession = ({ repositoryBranch = null } = {}) => runtime.createSession({
        ...(sessionId === undefined ? {} : { sessionId }),
        metadata: {
          ...(repositoryBranch ? { repository_branch: repositoryBranch.name } : {}),
          ...(pullRequest ? { github_pull_request: JSON.stringify(pullRequest) } : {}),
          [ASSISTANT_ROUTING_METADATA]: JSON.stringify(assistantRouting),
          [VIBE64_ASSISTANT_SELECTION_METADATA]: serializeVibe64AssistantSelection(
            assistantSelection
          ),
          created_by: normalizeText(vibe64User?.username || vibe64User?.name)
        },
        ...(!runtime.learningScope?.noExercise ? {
          sourceContext: {
            ...(expectedCommit === undefined ? {} : { expectedCommit }),
            ...(repositoryBranch ? { expectedCommit: repositoryBranch.commit } : {}),
            ...(pullRequest ? { expectedCommit: pullRequest.headCommit } : {}),
            vibe64User
          }
        } : {})
      });
      let created;
      stage("session-policy");
      if (runtime.learningScope?.noExercise) {
        await runtime.store.assertSessionCreationAbsent(sessionId);
        created = { session: await createAdmittedSession() };
      } else {
        created = await project.runProjectSessionPolicyExclusive(async () => {
          const visibleOpenSessions = await runtime.listSessionSummaries({
            statusGroup: "open"
          });
          const openSessions = await sessionsOccupyingPolicySlots(runtime, visibleOpenSessions);
          const policy = await project.developmentDatabasePolicy({ openSessions });
          if (policy?.creation?.canCreate !== true) {
            throw sessionCreationLimitError(policy);
          }
          if (sessionId !== undefined) {
            await runtime.store.assertSessionCreationAbsent(sessionId);
          }
          const repositoryBranch = input.repositoryBranch ? await project.resolveSessionBranch({
            selection: input.repositoryBranch,
            vibe64User
          }) : null;
          stage("source");
          const session = await createAdmittedSession({ repositoryBranch });
          const updatedPolicy = await project.developmentDatabasePolicy({
            openSessions: [...openSessions, session]
          });
          return {
            session,
            updatedPolicy
          };
        }, {
          operation: "create-session"
        });
      }
      let setup = null;
      stage("workspace-setup");
      try {
        if (!runtime.learningScope?.noExercise) {
          setup = await setupRunner.start({
            retry: true,
            runtime,
            session: created.session,
            vibe64User
          });
        }
      } catch (error) {
        vibe64SessionDebugLog("server.sessions.workspaceSetup.start.error", {
          error: vibe64SessionDebugError(error),
          sessionId: created.session.sessionId
        });
        // The session is created either way: its notice says preparation did not start, and offers Prepare workspace.
        await saveWorkspaceSetupNotStarted(runtime, created.session.sessionId, error).catch((saveError) => {
          vibe64SessionDebugLog("server.sessions.workspaceSetup.start.save.error", {
            error: vibe64SessionDebugError(saveError),
            sessionId: created.session.sessionId
          });
        });
      }
      let currentSession = created.session;
      try {
        currentSession = await runtime.getSessionWithoutSource(created.session.sessionId) || created.session;
      } catch (error) {
        vibe64SessionDebugLog("server.sessions.createSession.inspect.error", {
          error: vibe64SessionDebugError(error),
          sessionId: created.session.sessionId
        });
      }
      try {
        await publishSessionChanged(created.session.sessionId, {
          operation: "created",
          originId: normalizeText(input.originId),
          reason: "session-created",
          session: currentSession
        });
      } catch (error) {
        vibe64SessionDebugLog("server.sessions.createSession.publish.error", {
          error: vibe64SessionDebugError(error),
          sessionId: created.session.sessionId
        });
      }
      if (setup) {
        workspaceSetup.observeWorkspaceSetup(created.session.sessionId, setup.completion, {
          originId: input.originId
        });
      }
      return publicSession(currentSession, runtime.learningScope?.noExercise ? {} : {
        creation: created.updatedPolicy.creation,
        limits: created.updatedPolicy.limits
      });
    }, "Vibe64 could not create a chat session.");
  }

  const heldCreations = createHeldRequests({
    answerMs,
    component: "vibe64.session_creation",
    heldAs: "creating",
    logger,
    notFollowed: CREATION_NOT_FOLLOWED,
    scopeNames: []
  });

  /**
   * The page's new session (`POST /sessions`), named by its `requestId`: making its source (the worktree and its
   * connected copies) and starting its preparation can outlast the hosted edge's minute.
   * @param {{ requestId: string, repeat?: boolean }} input
   */
  function startSessionCreation(input) {
    return heldCreations.run([], input, (creation, { stage }) => createSession(creation, { stage }));
  }

  return Object.freeze({
    close: heldCreations.close,
    createSession,
    startSessionCreation
  });
}

export { createSessionCreation };
