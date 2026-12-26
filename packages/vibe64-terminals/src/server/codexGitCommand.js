import { access, constants as fsConstants } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { isVibe64DebugLoggingEnabled } from "@local/vibe64-core/shared";

import {
  normalizeText,
  resolveGithubHomeForStoredActor,
  resolveOsUser,
  runVibe64Command,
  vibe64ManagedExecutionProvider
} from "@local/vibe64-execution/server";
import {
  SESSION_GIT_COMMAND_ACTOR_METADATA_KEYS,
  sessionGitCommandActorFromMetadata,
  sessionRequiresGithubActor
} from "./sessionGitCommandActor.js";
import { prepareCodexAttachmentRoot } from "@local/vibe64-runtime/server/codexAttachmentPaths";
import { sessionConnectedCopies } from "@local/vibe64-core/server/projectRepository";
import { sessionSourcePath } from "@local/vibe64-core/server/sessionSourcePath";
import { plannedRestart } from "@local/vibe64-core/server/plannedRestart";
import { fetchReachesGithubAsGit, listGithubRemoteHeads } from "./githubRemoteHeads.js";
import { currentProjectSlug } from "./terminalShared.js";
import { createSessionCommandServers } from "./unixJsonCommand.js";
import {
  CODEX_GIT_COMMAND_HEALTH_TIMEOUT_MS,
  CODEX_GIT_COMMAND_WRAPPER_NAMES,
  commandEnvironment,
  commandHostDir,
  commandSocketHostPath,
  removeWrappers,
  VIBE64_CODEX_GIT_COMMAND_WRAPPER_DIR_ENV,
  writeControlFile,
  writeWrappers
} from "./codexGitCommandWrappers.js";
import {
  actorCredentialKey,
  CODEX_GIT_COMMAND_TIMEOUT_MS,
  commandResultPayload,
  commitAuthorOptions,
  createActorCredentialCache,
  gatewayGitIdentityUserKey,
  githubAuthenticationRejected,
  gitCommandIsLocal,
  gitOperation,
  GIT_READ_ONLY_OPERATIONS,
  logGitCommandResult,
  readGithubToken
} from "./codexGitCommandOperations.js";
import { commandFailure } from "./commandFailure.js";
import { createSessionGitIdentities } from "./codexGitCommandIdentity.js";
import { localGitPlan } from "./codexGitCommandLocal.js";
import {
  createSessionGitPlaces,
  forwardedGitEnv,
  placeGitCommand,
  placeGithubCommand,
  shellGitConfigHome,
  shellGitConfigNames
} from "./codexGitCommandPlaces.js";
import { commandRequiresGithubToken, githubTokenCommandRefusal } from "./codexGitCommandToken.js";
import { createProbeCache } from "./codexGitProbeCache.js";
import { createRemotesCache } from "./codexGitRemotesCache.js";
import { GITHUB_TOKEN_COMMAND_ENV, githubTokenConfigRefusal } from "./githubTokenGit.js";
import { parseGitInvocation } from "./gitInvocation.js";
import { PUSH_CHECK_ENV, PUSH_CHECK_HOOKS_DIR, PUSH_CHECK_SCRIPT, PUSH_IDENTITY_REFUSED_CODE } from "./gitPushCheck.js";

// What the editor waits at in each step of a command's handling, as its refusal names it when the command's deadline
// passes there: a step that waits on another operation of the session's ends the command, never holds it.
const STEP_WAITS = Object.freeze({
  authorization: "the check of the actor's access to this session",
  config: "the read of the repository's Git config",
  "github-account": "the lookup of the person's GitHub account",
  "github-helper": "the GitHub refresh",
  "github-token": "the read of the person's GitHub sign-in",
  identity: "the read of who this command's commits name and its record in the session",
  place: "the check of where the command acts (the session's connected copies and temporary folder)",
  "push-check": "the read of the session's commit record for the push check",
  session: "the read of this session's record"
});
const DEADLINE_PASSED = Symbol("deadline passed");
// How long past its budget a command's handling may still answer by itself: its own budget refusal, or a gateway run
// ended at the budget, comes first; a step still waiting then is refused. Well inside the client's margin
// (CODEX_GIT_COMMAND_CLIENT_MARGIN_MS), so the refusal reaches the client before it stops waiting.
const STEP_DEADLINE_GRACE_MS = 1000;

// The Git writes a planned restart pauses: what it would cut halfway.
const PLANNED_RESTART_GIT_WRITES = new Set(["commit", "push", "rebase"]);

/** @typedef {import("@jskit-ai/kernel/server/types").RuntimeEnv} RuntimeEnv */
/** @typedef {import("@jskit-ai/kernel/server/types").RuntimeLogger} RuntimeLogger */
/** @typedef {import("@local/vibe64-project/server/types").ProjectService} ProjectService */

const CODEX_GIT_COMMAND_INPUT_MAX_BYTES = 20 * 1024 * 1024;
const CODEX_GIT_COMMAND_METADATA_NAMES = Object.freeze([
  ...SESSION_GIT_COMMAND_ACTOR_METADATA_KEYS,
  "agent_identity_conversation_id",
  "github_repository",
  "repository_mode",
  "source_remote_url"
]);

// One control server per session for the whole process (Q6): each owns its session's Unix socket, so every service
// instance shares the same servers.
const commandServers = createSessionCommandServers({
  routePrefix: "/codex-git-command",
  routes: {
    "/codex-git-command/run": { handle: ({ commandService, input }) => commandService.run(input) }
  },
  label: "Git",
  maxBytes: CODEX_GIT_COMMAND_INPUT_MAX_BYTES,
  invalidJsonError: { code: "vibe64_codex_git_command_invalid_json", message: "Codex git command input must be valid JSON." },
  tooLargeError: { code: "vibe64_codex_git_command_input_too_large", message: "Codex git command input is too large." },
  notFound: commandFailure("Unknown Codex git command route.", "vibe64_codex_git_command_route_not_found"),
  rejection: {
    statusCode: 409,
    payload: commandFailure(
      "Managed Git control generation is no longer current. Reconnect the assistant.",
      "vibe64_agent_control_unavailable",
      {
        diagnostic: { stage: "control", commandSubmitted: false, executionId: null },
        messageCode: "vibe64_agent_git_control_stale"
      }
    )
  },
  requestFailure: {
    fallbackCode: "vibe64_codex_git_command_request_failed",
    fallbackMessage: "Codex git command request failed."
  },
  healthTimeoutMs: CODEX_GIT_COMMAND_HEALTH_TIMEOUT_MS
});

function noGithubGitCommandActorFromSession(session = {}, options = {}) {
  const {
    command = ""
  } = options;
  if (["gh", "vibe64-github"].includes(normalizeText(command))) {
    return commandFailure(
      "GitHub commands are only available for GitHub repository sessions.",
      "vibe64_codex_git_command_github_unavailable",
      {
        statusCode: 403
      }
    );
  }
  const sessionId = normalizeText(session.sessionId);
  const sourceRoot = sessionSourcePath(session);
  if (!sessionId || !sourceRoot) {
    return commandFailure(
      "Codex git commands for non-GitHub sessions require a session source path.",
      "vibe64_codex_git_command_source_missing"
    );
  }
  return {
    actorReason: "repository_profile",
    actorScope: "",
    actorSource: "session_repository_profile",
    actorUserKey: "",
    githubRequired: false,
    sessionId,
    sourceRoot,
    threadId: normalizeText(session.metadata?.agent_identity_conversation_id),
    workdir: sourceRoot,
    ok: true
  };
}

function gitCommandActorFromSession(session = {}, options = {}) {
  const {
    command = ""
  } = options;
  if (!sessionRequiresGithubActor(session)) {
    return noGithubGitCommandActorFromSession(session, {
      command
    });
  }
  const actor = sessionGitCommandActorFromMetadata(session);
  if (actor?.ok === false) {
    return actor;
  }
  return {
    ...actor,
    actorSource: "session_git_command_actor",
    ok: true
  };
}

/**
 * @param {ProjectService} project
 * @param {string} [sessionId]
 */
async function readGitCommandSession(project, sessionId = "") {
  const store = await project.createSessionStore({
    sessionId
  });
  // The actor and source values are read fresh on every call, in two store reads, each under its own readability check.
  const [sourceDescriptor, metadataValues] = await Promise.all([
    store.readSessionSourceDescriptor(sessionId),
    store.readMetadataValues(sessionId, CODEX_GIT_COMMAND_METADATA_NAMES)
  ]);
  return {
    ...sourceDescriptor,
    id: sessionId,
    sessionId,
    metadata: {
      ...(sourceDescriptor?.metadata || {}),
      ...metadataValues
    }
  };
}

function locationCheckTimedOut() {
  return Object.assign(new Error(
    "The check of where this Git command acts ran out of its time budget, so Vibe64 refused the command and ran nothing. Run it again."
  ), { code: "vibe64_codex_git_command_place_timed_out" });
}

/**
 * The GIT_AUTHOR_* and GIT_COMMITTER_* of a commit the editor makes in the session's source on the session's behalf
 * (Genesis's pass record, at a pass's finish): the person who last spoke, as the AI's own commits name them
 * (identities.current), recorded for the push check as theirs are. The reader rejects with why when it can't be read,
 * as the AI's commit would be refused.
 * @param {{ identities: ReturnType<typeof createSessionGitIdentities>, project: ProjectService, runCommand: Function }} dependencies
 * @returns {(context: { session: { sessionId: string }, sourceRoot: string }) => Promise<Record<string, string>>}
 */
function sessionCommitIdentityReader({ identities, project, runCommand }) {
  return async function sessionCommitIdentityEnv({ session: { sessionId }, sourceRoot }) {
    const session = await readGitCommandSession(project, normalizeText(sessionId));
    const actor = gitCommandActorFromSession(session, { command: "git" });
    const speaker = actor.ok === false ? actor : await identities.current({ actor, cwd: sourceRoot, runCommand, session });
    if (speaker.ok === false) {
      throw Object.assign(new Error(normalizeText(speaker.error || speaker.message) ||
        "Vibe64 could not read who this session's commits name."), { code: normalizeText(speaker.code) || undefined });
    }
    return {
      GIT_AUTHOR_EMAIL: speaker.author.email,
      GIT_AUTHOR_NAME: speaker.author.name,
      GIT_COMMITTER_EMAIL: speaker.committer.email,
      GIT_COMMITTER_NAME: speaker.committer.name
    };
  };
}

function normalizeHostCwd(cwd = "", actor = {}) {
  const normalizedCwd = normalizeText(cwd);
  if (!normalizedCwd) {
    return actor.workdir || actor.sourceRoot;
  }
  return normalizedCwd;
}

/**
 * The session's connected copies (beside its source, at `../connected/<name>`),
 * read only for a command that reaches outside the source, so the hot path
 * reads no more metadata.
 * @param {ProjectService} project
 * @param {object} session
 */
async function readSessionCopies(project, session) {
  const store = await project.createSessionStore({ sessionId: session.sessionId });
  const recorded = await store.readMetadataValue(session.sessionId, "connected_copies");
  return sessionConnectedCopies({ metadata: { ...session.metadata, connected_copies: recorded } });
}

/** The session's connected copies; a failure that names no cause is the copies' own record being invalid. */
async function readSessionCopiesOrRefuse(project, session) {
  try {
    return await readSessionCopies(project, session);
  } catch (error) {
    if (error && typeof error === "object" && !error.code) error.code = "vibe64_connected_copies_invalid";
    throw error;
  }
}

/**
 * The refusal of a command whose place could not be worked out: a refusal of Vibe64's own (a code of its own) keeps its
 * words, and any other failure is said in the person's, since it is not about their connected repositories.
 * @param {unknown} error
 */
function placementFailure(error) {
  if (typeof error?.code === "string" && error.code.startsWith("vibe64_")) return commandFailure(error.message, error.code);
  return commandFailure("Vibe64 could not check where this Git command acts, so it ran nothing. Run it again.", "vibe64_codex_git_command_place_failed");
}

function localGitCommandToolHome() {
  return {
    ok: true,
    toolHomeSource: homedir()
  };
}

/**
 * @param {object} dependencies
 * @param {((actor: object, request: object) => Promise<unknown>) | null} [dependencies.authorizeActorAccess]
 * @param {number} [dependencies.commandBudgetMs] how long one managed Git command may take in all, admission included
 * @param {RuntimeEnv} dependencies.env
 * @param {typeof fetch} [dependencies.fetch]
 * @param {RuntimeLogger} dependencies.logger
 * @param {() => number} [dependencies.now]
 * @param {ProjectService} dependencies.project
 * @param {typeof resolveOsUser} [dependencies.osUserResolver] finds a person's account, whose home holds their Git config
 * @param {string} [dependencies.pushCheckHooksDir] the hooks a push with the token runs (gitPushCheck.js)
 * @param {typeof runVibe64Command} [dependencies.runGatewayCommand]
 */
function createCodexGitCommandService({
  authorizeActorAccess = null,
  commandBudgetMs = CODEX_GIT_COMMAND_TIMEOUT_MS,
  env,
  fetch: fetchRemote = globalThis.fetch,
  logger,
  now = Date.now,
  osUserResolver = resolveOsUser,
  project,
  pushCheckHooksDir = PUSH_CHECK_HOOKS_DIR,
  runGatewayCommand: gatewayCommandRunner = runVibe64Command
}) {
  const actorCredentials = createActorCredentialCache({ now });
  // The temporary folder's probe, reused while what Git's discovery reads is unchanged (codexGitProbeCache.js).
  const probeCache = createProbeCache();
  const remotesCache = createRemotesCache();
  // Each person's last answered Git identity read, used only when a read fails.
  // It lives in this process's memory, one entry per person and tool home.
  const answeredAuthors = new Map();
  const identities = createSessionGitIdentities({ answeredAuthors, env, logger, now, osUserResolver, project });

  function readActorToken(credentialKey, request) {
    return actorCredentials.read(credentialKey, async () => {
      const value = await readGithubToken(request);
      return { cacheable: value.ok === true, value };
    });
  }

  /**
   * Returns the result unchanged; a GitHub rejection only drops the cached token.
   */
  function dropRejectedCredentials(credentialKey, result) {
    if (githubAuthenticationRejected(result)) actorCredentials.drop(credentialKey);
    return result;
  }

  async function actorAccessRefusal(authorize, { actor, deniedMessage, session, workdir }) {
    const access = await authorize({
      actor,
      session,
      sourceRoot: actor.sourceRoot,
      workdir
    });
    if (access !== false && access?.ok !== false) {
      return null;
    }
    return commandFailure(
      access?.error || deniedMessage,
      access?.code || "vibe64_codex_git_actor_access_denied",
      {
        statusCode: access?.statusCode || 403
      }
    );
  }

  /**
   * `createsCommits` marks a write that records commits (Save, Update), whose
   * options then carry their author: a GitHub session's
   * Git actor, whose credential publishes them, or for any other session
   * `vibe64User`, the person asking. Checks and probes read nobody's identity.
   */
  async function sessionWorkSaveContext({
    createsCommits = false,
    session: suppliedSession = null,
    sessionId: suppliedSessionId = "",
    vibe64User = null
  } = {}) {
    const sessionId = normalizeText(suppliedSessionId || suppliedSession?.sessionId);
    if (!sessionId) {
      return commandFailure(
        "Session Save requires a session id.",
        "vibe64_session_save_session_required"
      );
    }
    const session = suppliedSession || await readGitCommandSession(project, sessionId);
    const actor = gitCommandActorFromSession(session, {
      command: "git"
    });
    if (actor.ok === false) {
      return actor;
    }
    const authorize = actor.githubRequired !== false && authorizeActorAccess;
    if (authorize) {
      const refusal = await actorAccessRefusal(authorize, {
        actor,
        deniedMessage: "This GitHub actor no longer has access to this project session.",
        session,
        workdir: actor.workdir
      });
      if (refusal) {
        return refusal;
      }
    }
    const noCommitAuthor = { ok: true, options: {} };
    if (actor.githubRequired === false) {
      const personUserKey = normalizeText(vibe64User?.username || vibe64User?.osUsername);
      const commitAuthor = createsCommits
        ? await commitAuthorOptions({
          actor,
          answeredAuthors,
          gatewayCommandRunner,
          logger,
          personUserKey,
          session,
          toolHome: await resolveGithubHomeForStoredActor({
            env,
            osUserResolver,
            ownerUserKey: personUserKey
          })
        })
        : noCommitAuthor;
      if (commitAuthor.ok === false) {
        return commitAuthor;
      }
      return {
        actor,
        commandOptions: { ...commitAuthor.options },
        ok: true,
        runCommand: gatewayCommandRunner
      };
    }
    const toolHome = await resolveGithubHomeForStoredActor({
      accountMode: actor.actorScope,
      env,
      osUserResolver,
      ownerUserKey: actor.actorUserKey
    });
    if (toolHome.ok === false) {
      return toolHome;
    }
    const credentialKey = actorCredentialKey(session, actor, toolHome);
    const githubToken = await readActorToken(credentialKey, {
      actor,
      gatewayCommandRunner,
      session,
      toolHome
    });
    if (githubToken.ok === false) {
      return githubToken;
    }
    const commitAuthor = createsCommits
      ? await commitAuthorOptions({ actor, answeredAuthors, gatewayCommandRunner, logger, session, toolHome })
      : noCommitAuthor;
    if (commitAuthor.ok === false) {
      return commitAuthor;
    }
    return {
      actor,
      commandOptions: {
        actor: "app",
        gitAuthToken: githubToken.token,
        gitTransport: "github-token",
        purpose: "github",
        userKey: gatewayGitIdentityUserKey(session, actor, toolHome),
        ...commitAuthor.options
      },
      ok: true,
      // The update probe's GitHub head read, made in this process: the token
      // goes only into that request's Authorization header, and GitHub's
      // rejection drops it as a rejected Git command's does. Behind a proxy
      // this process's fetch would not use, there is none and Git reads.
      ...(fetchReachesGithubAsGit(env) ? {
        readRemoteHeads: async (remoteUrl, refs, options = {}) => {
          const { timeoutMs } = options;
          try {
            return await listGithubRemoteHeads({ fetch: fetchRemote, refs, remoteUrl, timeoutMs, token: githubToken.token });
          } catch (error) {
            if (error?.authenticationRejected === true) actorCredentials.drop(credentialKey);
            throw error;
          }
        }
      } : {}),
      runCommand: async (request) => dropRejectedCredentials(credentialKey, await gatewayCommandRunner(request))
    };
  }

  async function run(input = {}) {
    const startedAtMs = Date.now();
    const startedAt = performance.now();
    const phaseElapsedMs = isVibe64DebugLoggingEnabled({ env, level: logger.level }) ? {} : null;
    let stage = "session";
    let commandSubmitted = false;
    const command = normalizeText(input.command);
    let args = Array.isArray(input.args) ? input.args.map((arg) => String(arg)) : [];
    const sessionId = normalizeText(input.sessionId);
    const baseFields = {
      args,
      command,
      purpose: normalizeText(input.purpose),
      sessionId
    };
    // The step the editor is waiting at, named by the refusal a command that outlives its deadline gets (STEP_WAITS).
    let step = "session";
    // Set once the deadline has answered: nothing more is logged or started for this command.
    let answered = false;
    const finish = (result = {}, fields = {}) => {
      if (answered) return result;
      logGitCommandResult(logger, result, {
        ...baseFields,
        ...fields,
        stage,
        phaseElapsedMs,
        durationMs: Date.now() - startedAtMs
      });
      if (result.ok !== false) {
        return result;
      }
      return {
        ...result,
        diagnostic: {
          stage,
          ...(command === "vibe64-github" ? {} : { budgetMs: commandBudgetMs, commandSubmitted }),
          elapsedMs: Math.round(performance.now() - startedAt),
          code: normalizeText(result.errorCode || result.code),
          executionId: normalizeText(result.executionId) || null
        }
      };
    };
    const runWithinBudget = (request) => {
      const timeout = Math.floor(commandBudgetMs - (performance.now() - startedAt));
      if (timeout <= 0 || answered) {
        return Promise.resolve(commandFailure(
          `Managed Git command exhausted its ${Math.round(commandBudgetMs / 1000)}-second execution budget.`,
          "vibe64_codex_git_command_timed_out",
          { exitCode: 1, timedOut: true }
        ));
      }
      if (stage === "command") {
        commandSubmitted = true;
      }
      return gatewayCommandRunner({ ...request, timeout, signal: input.signal });
    };
    // The editor's whole handling has one deadline, its budget and STEP_DEADLINE_GRACE_MS, inside the wait of the
    // session's client: a step that waits on something another operation holds (a session record read or write, the
    // place check, an identity read) ends in a refusal that names it, before anything was submitted, never in a silent
    // wait the client reports lost. A command already submitted keeps the gateway's own end at the same budget.
    const handled = handle();
    let deadlineTimer;
    const deadline = new Promise((resolve) => {
      const leftMs = commandBudgetMs + STEP_DEADLINE_GRACE_MS - (performance.now() - startedAt);
      deadlineTimer = setTimeout(() => resolve(DEADLINE_PASSED), Math.max(0, leftMs));
    });
    const first = await Promise.race([handled, deadline]).finally(() => clearTimeout(deadlineTimer));
    if (first !== DEADLINE_PASSED) return first;
    if (commandSubmitted) return handled;
    stage = step;
    const refusal = finish(commandFailure(
      `Managed Git waited ${Math.round(commandBudgetMs / 1000)} seconds at ${STEP_WAITS[step] || step} and ran nothing. ` +
        "Another operation of this session's held it; run the command again.",
      "vibe64_codex_git_command_step_timed_out",
      { exitCode: 1 }
    ));
    answered = true;
    // The late handling ends on its own; its outcome is no one's.
    handled.catch(() => {});
    return refusal;

    async function handle() {
      if (!CODEX_GIT_COMMAND_WRAPPER_NAMES.includes(command)) {
        return finish(commandFailure("This command path exposes git, gh and vibe64-github.", "vibe64_codex_git_command_invalid"));
      }
      if (!sessionId) {
        return finish(commandFailure("Codex git command session id is required.", "vibe64_codex_git_command_session_required"));
      }
      // A Git write the AI starts waits out a planned restart's window; reads and other Git commands go on.
      const restartRefusal = command === "git" && PLANNED_RESTART_GIT_WRITES.has(gitOperation(args)) &&
        plannedRestart().refusal({ operation: "git-write", label: `git ${gitOperation(args)}` });
      if (restartRefusal) return finish(commandFailure(restartRefusal.message, restartRefusal.code, { exitCode: 1 }));
      // Codex probes Git frequently while its TUI is active. Git authorization
      // owns only source and actor metadata; a complete session runtime here would
      // reread complete conversation history for every `git status` subcommand
      // (hundreds of MB every few seconds on long-lived sessions). Keep this hot
      // path structurally bounded: never hide a full session read here behind
      // caching or throttling.
      step = "session";
      const session = await readGitCommandSession(project, sessionId);
      if (phaseElapsedMs) phaseElapsedMs.session = Math.round(performance.now() - startedAt);
      const actor = gitCommandActorFromSession(session, {
        command
      });
      if (actor.ok === false) {
        return finish(actor);
      }
      if (actor.sessionId !== sessionId) {
        return finish(
          commandFailure("Codex git command actor belongs to a different session.", "vibe64_codex_git_actor_session_mismatch"),
          actor
        );
      }
      // A command runs by the place it acts on (its repository, not its working
      // directory alone): the source, a connected copy, or the session's own
      // temporary folder, where it is plain local Git (codexGitCommandPlaces.js). On a managed host the session's units
      // see that folder at /tmp, so a path the command names there is the folder's, and its checks run there too.
      const tmpIsSessionTemp = Boolean(vibe64ManagedExecutionProvider());
      const places = createSessionGitPlaces({
        readCopies: () => readSessionCopiesOrRefuse(project, session),
        sourceRoot: path.resolve(actor.sourceRoot),
        tmpIsSessionTemp
      });
      const commandCwd = path.resolve(places.fromSession(normalizeHostCwd(input.cwd, actor)));
      const projectSlug = currentProjectSlug(project);
      // The check's Git reads the global config the shell's Git reads (its HOME's, which the AI writes), not the editor's.
      const shellConfigHome = shellGitConfigHome(input.env, places.fromSession);
      const plainGitRequest = (request) => ({
        actor: "app",
        args: request.args,
        command: "git",
        ...(shellConfigHome ? { credentialHome: shellConfigHome } : {}),
        cwd: commandCwd,
        env: request.env,
        envPolicy: "auth",
        execution: { label: "Running Git for the AI", operationId: "agent-git", projectSlug },
        gitIdentity: "none",
        gitSafeDirectories: [commandCwd, ...(request.readRoots || [])],
        gitTransport: "anonymous",
        input: request.input,
        mode: "capture",
        outputEncoding: "base64",
        project: { workspace: env.VIBE64_WORKSPACE || env.VIBE64_RUNTIME_NAMESPACE || "" },
        purpose: "codex",
        runtimes: ["git"],
        session: { sessionId },
        ...(tmpIsSessionTemp ? { tempDirectory: places.tempRoot } : {})
      });
      // The root of the place the command runs from, which the gateway lets it start in.
      const cwdRoots = async () => [
        places.insideSource(commandCwd) ? places.sourceRoot : (await places.placeOf(commandCwd)).root
      ].filter(Boolean);
      let placed;
      step = "place";
      try {
        placed = command === "git"
          ? await placeGitCommand({
            args,
            cwd: commandCwd,
            env: forwardedGitEnv(input.env),
            places,
            shellConfig: shellGitConfigNames(input.env),
            probeCache,
            // Keyed by the environment the gateway gives this very request (codexGitRemotesCache.js).
            remotesCache: (request, list) => remotesCache({
              ...request,
              gatewayRequest: plainGitRequest({ args: [...request.globalArgs, "remote", "-v"], env: request.lookupEnv }),
              runGit: async (gitArgs) => runWithinBudget({
                ...plainGitRequest({ args: gitArgs, env: request.lookupEnv }),
                allowedRoots: await cwdRoots()
              })
            }, list),
            runPlainGit: async (probeArgs, probeEnv) => {
              const checked = await runWithinBudget({
                ...plainGitRequest({ args: probeArgs, env: probeEnv }),
                allowedRoots: await cwdRoots()
              });
              // A check of where the command acts that ran out of time vouches for nothing: the command is refused, never
              // placed as if Git found no repository or remote there.
              if (checked?.timedOut === true) throw locationCheckTimedOut();
              return checked;
            }
          })
          : await placeGithubCommand(places, commandCwd);
      } catch (error) {
        return finish(placementFailure(error), actor);
      }
      if (placed.failure) return finish(placed.failure, { ...actor, cwd: commandCwd });
      const commandRoot = placed.place.root;
      const commandRoots = [...new Set([commandRoot, ...await cwdRoots()])];
      // A local command runs as real Git in the session (codexGitCommandLocal.js): the wrapper starts it with the plan
      // this answers. A wrapper from before that sends the command to run here, which no longer happens.
      const runLocally = async (identity = null) => {
        if (input.runsLocally !== true) {
          return finish(commandFailure(
            "This session's git command is from an earlier Vibe64. Reconnect the assistant to get the current one.",
            "vibe64_agent_control_unavailable",
            { diagnostic: { stage: "control", commandSubmitted: false, executionId: null }, exitCode: 1 }
          ), { ...actor, cwd: commandCwd });
        }
        stage = "local";
        const plan = localGitPlan({ cwd: commandCwd, identity, place: placed.place, placedEnv: placed.env, readRoots: placed.readRoots });
        if (!plan.git) {
          const missing = commandFailure("Vibe64 found no Git program on this computer.", "vibe64_codex_git_command_git_missing", { exitCode: 127 });
          return finish(missing, { ...actor, cwd: commandCwd });
        }
        return finish({ exitCode: 0, local: plan, ok: true }, { ...actor, cwd: commandCwd, runsInSession: true });
      };
      if (placed.place.kind === "temp") {
        // Plain local Git: no credential, GitHub token or person's identity, so no access to the project's GitHub either.
        return runLocally();
      }
      const copy = placed.place.kind === "copy" ? placed.place.copy : null;
      // Save saves a copy to its main and Update brings in its main, so only Git's local
      // commands run in it, with no credential.
      if (copy && (command !== "git" || !gitCommandIsLocal(args))) {
        return finish(commandFailure(
          `In connected repository ${copy.name} the AI's Git works on the copy only: Save saves it to its main and Update brings in its main.`,
          "vibe64_codex_git_command_connected_remote",
          { statusCode: 403 }
        ), actor);
      }
      const authorize = actor.githubRequired !== false && authorizeActorAccess;
      if (authorize) {
        stage = "authorization";
        step = "authorization";
        const refusal = await actorAccessRefusal(authorize, {
          actor,
          deniedMessage: "This Codex GitHub actor no longer has access to this project session.",
          session,
          workdir: commandCwd
        });
        if (refusal) {
          return finish(refusal, {
            ...actor,
            cwd: commandCwd
          });
        }
      }
      if (command === "vibe64-github") {
        stage = "github-helper";
        const usage = "Usage: vibe64-helper github refresh | vibe64-helper github issue-link <number>";
        if (args.length === 1 && ["--help", "-h"].includes(args[0])) {
          return finish({ ok: true, exitCode: 0, stdout: `${usage}\n` }, actor);
        }
        if (args.length === 2 && args[0] === "issue-link" && /^[1-9]\d*$/u.test(args[1]) && Number.isSafeInteger(Number(args[1]))) {
          const slug = currentProjectSlug(project);
          if (!slug) {
            return finish(commandFailure("The current project has no issue link.", "vibe64_github_issue_link_unavailable"), actor);
          }
          return finish({
            ok: true,
            exitCode: 0,
            stdout: `/app/project/${encodeURIComponent(slug)}/dashboard/issues?issue=${args[1]}\n`
          }, actor);
        }
        if (args.length !== 1 || args[0] !== "refresh") {
          return finish(commandFailure(usage, "vibe64_github_refresh_input_invalid"), actor);
        }
        step = "github-helper";
        await project.refreshGithub();
        return finish({
          ok: true,
          exitCode: 0,
          stdout: "Vibe64 GitHub refresh requested.\n"
        }, actor);
      }
      if (phaseElapsedMs) phaseElapsedMs.access = Math.round(performance.now() - startedAt);
      const requiresGithubToken = !copy && actor.githubRequired !== false && commandRequiresGithubToken(command, args);
      const operation = gitOperation(args);
      const tokenRefusal = requiresGithubToken && githubTokenCommandRefusal({ args, command, env: input.env });
      if (tokenRefusal) return finish(tokenRefusal, actor);
      // Its commits, and a pull's merges, name the person who last spoke; a push checks what it would publish.
      stage = "identity";
      step = "identity";
      const speaker = command === "git" && operation && !GIT_READ_ONLY_OPERATIONS.has(operation) &&
        (!requiresGithubToken || ["pull", "push"].includes(operation))
        ? await identities.current({ actor, cwd: commandRoot, runCommand: runWithinBudget, session })
        : null;
      if (speaker?.ok === false) return finish(speaker, { ...actor, cwd: commandCwd });
      if (command === "git" && !requiresGithubToken) return runLocally(speaker);
      stage = "github-account";
      step = "github-account";
      const toolHome = actor.githubRequired === false || !requiresGithubToken
        ? localGitCommandToolHome()
        : await resolveGithubHomeForStoredActor({
          accountMode: actor.actorScope,
          env,
          osUserResolver,
          ownerUserKey: actor.actorUserKey
        });
      if (toolHome.ok === false) {
        return finish(toolHome, actor);
      }
      if (phaseElapsedMs) phaseElapsedMs.account = Math.round(performance.now() - startedAt);
      stage = "github-token";
      step = "github-token";
      const credentialKey = actorCredentialKey(session, actor, toolHome);
      const githubToken = requiresGithubToken
        ? await readActorToken(credentialKey, {
          actor,
          gatewayCommandRunner: runWithinBudget,
          session,
          toolHome
        })
        : { ok: true, token: "" };
      if (githubToken.ok === false) {
        return finish(githubToken, actor);
      }
      if (phaseElapsedMs) phaseElapsedMs.authentication = Math.round(performance.now() - startedAt);
      const inputBuffer = normalizeText(input.inputBase64)
        ? Buffer.from(normalizeText(input.inputBase64), "base64")
        : undefined;
      const gatewayUserKey = gatewayGitIdentityUserKey(session, actor, toolHome);
      // Resources show the AI's command under the project whose session store
      // was just read, and its session (projectSlug above: reading it lists no projects).
      stage = "command";
      step = "config";
      const readConfig = (configArgs) => runWithinBudget({
        ...plainGitRequest({ args: configArgs, env: placed.env, readRoots: [commandRoot] }),
        allowedRoots: commandRoots
      });
      const configRefusal = requiresGithubToken && await githubTokenConfigRefusal({ args, command, readConfig });
      if (configRefusal?.timedOut) return finish(commandResultPayload(configRefusal, { commandSubmitted }), { ...actor, cwd: commandCwd });
      if (configRefusal) return finish(configRefusal, { ...actor, cwd: commandCwd });
      const commandEnv = command === "gh" && githubToken.token ? { GH_TOKEN: githubToken.token } : placed.env;
      const tokenRequest = (commandArgs, checkEnv = {}) => ({
        actor: "app",
        allowedRoots: commandRoots,
        args: commandArgs,
        command,
        cwd: commandCwd,
        env: requiresGithubToken ? { ...commandEnv, ...GITHUB_TOKEN_COMMAND_ENV, ...checkEnv } : commandEnv,
        envPolicy: "auth",
        execution: command === "gh"
          ? { label: "Running GitHub CLI for the AI", operationId: "agent-gh", projectSlug }
          : { label: "Running Git for the AI", operationId: "agent-git", projectSlug },
        gitSafeDirectories: [
          commandRoot,
          commandCwd
        ],
        gitAuthToken: command === "git" ? githubToken.token : "",
        gitTransport: command === "git" && githubToken.token ? "github-token" : "none",
        input: inputBuffer,
        mode: "capture",
        outputEncoding: "base64",
        project: {
          ownerUserKey: actor.githubRequired === false
            ? ""
            : toolHome.ownerUserKey || actor.actorUserKey,
          workspace: env.VIBE64_WORKSPACE || env.VIBE64_RUNTIME_NAMESPACE || ""
        },
        purpose: githubToken.token ? "github" : "codex",
        runtimes: ["git", "gh"],
        session: {
          metadata: session.metadata || {},
          sessionId,
          sourcePath: commandRoot
        },
        userKey: gatewayUserKey,
        ...speaker?.options
      });
      let commandArgs = args;
      let checkEnv = {};
      if (operation === "push" && requiresGithubToken) {
        // Git runs the push check as its pre-push hook, on exactly what it is about to send (gitPushCheck.js). The
        // hook's folder is named after every option of the AI's, so it outranks theirs, and the repository's hooks
        // stay off. Git skips a hook it cannot run, so a check that cannot run stops the push here.
        stage = "push-check";
        step = "push-check";
        const hookRuns = await access(path.join(pushCheckHooksDir, "pre-push"), fsConstants.X_OK).then(() => true, () => false);
        if (!hookRuns) {
          return finish(commandFailure(
            "Vibe64's check of whose commits this push would publish cannot run here, so nothing was pushed.",
            PUSH_IDENTITY_REFUSED_CODE,
            { exitCode: 1 }
          ), { ...actor, cwd: commandCwd });
        }
        const records = await identities.pushRecords(session);
        const operationIndex = parseGitInvocation(args).operationIndex;
        commandArgs = [...args.slice(0, operationIndex), "-c", `core.hooksPath=${pushCheckHooksDir}`, ...args.slice(operationIndex)];
        checkEnv = {
          [PUSH_CHECK_ENV.known]: records.known.join(" "),
          [PUSH_CHECK_ENV.node]: process.execPath,
          [PUSH_CHECK_ENV.people]: JSON.stringify(records.people),
          [PUSH_CHECK_ENV.script]: PUSH_CHECK_SCRIPT
        };
        stage = "command";
      }
      if (phaseElapsedMs) phaseElapsedMs.commandStarted = Math.round(performance.now() - startedAt);
      const result = await runWithinBudget(tokenRequest(commandArgs, checkEnv));
      if (githubToken.token) dropRejectedCredentials(credentialKey, result);
      if (phaseElapsedMs) phaseElapsedMs.commandFinished = Math.round(performance.now() - startedAt);
      return finish(commandResultPayload(result, { commandSubmitted }), { ...actor, cwd: commandCwd });
    }
  }

  const sessionCommitIdentityEnv = sessionCommitIdentityReader({ identities, project, runCommand: gatewayCommandRunner });

  return Object.freeze({
    logger,
    run,
    sessionCommitIdentityEnv,
    sessionWorkSaveContext
  });
}

/**
 * Starts a session's Git control and writes its command wrappers.
 * @param {{ commandService: ReturnType<typeof createCodexGitCommandService> | null, env: RuntimeEnv, sessionId?: string, stateRoot?: string }} options
 */
async function prepareCodexGitCommand({
  commandService,
  env,
  sessionId = "",
  stateRoot = ""
}) {
  const normalizedSessionId = normalizeText(sessionId);
  if (!commandService || !normalizedSessionId) {
    return {
      env: {},
      ok: false
    };
  }
  await prepareCodexAttachmentRoot({
    env
  });
  const options = { env, sessionId: normalizedSessionId, stateRoot };
  const { gitClient } = await writeWrappers({ ...options, logger: commandService.logger });
  const socketPath = commandSocketHostPath(options);
  const server = await commandServers.ensure({ commandService, sessionId: normalizedSessionId, socketPath });
  await writeControlFile(options, server);
  return {
    controlGenerationId: server.generationId,
    env: commandEnvironment({ ...options, generationId: server.generationId, token: server.token }),
    hostSocketPath: socketPath,
    gitClient,
    hostWrapperDir: commandHostDir(options),
    ok: true
  };
}

/**
 * A session's final close (its archive, or the discard of a renewal successor
 * that never went live) stops its Git control and removes its helper
 * directory, which holds every agent command wrapper of the session.
 * Renewal, changeover and project runtime closes keep both: the same session
 * reconnects and its helpers are rewritten in place.
 * @param {{ env: RuntimeEnv, sessionId?: string, stateRoot?: string }} options
 */
async function removeCodexGitCommandSession({
  env,
  sessionId = "",
  stateRoot = ""
}) {
  const normalizedSessionId = normalizeText(sessionId);
  if (!normalizedSessionId) {
    return { ok: false, removed: false };
  }
  const options = { env, sessionId: normalizedSessionId, stateRoot };
  // From here no git write starts in the folder, and one under way is waited for (removeWrappers).
  await removeWrappers(options, () => commandServers.close(commandSocketHostPath(options)));
  return { ok: true, removed: true };
}

export {
  VIBE64_CODEX_GIT_COMMAND_WRAPPER_DIR_ENV,
  createCodexGitCommandService,
  prepareCodexGitCommand,
  removeCodexGitCommandSession
};
