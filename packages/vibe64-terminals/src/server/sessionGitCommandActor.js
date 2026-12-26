import {
  GITHUB_ACCOUNT_MODE_LOCAL,
  GITHUB_ACCOUNT_MODE_USER,
  VIBE64_GITHUB_ACCOUNT_MODE_ENV,
  normalizeGithubAccountMode
} from "@local/vibe64-execution/server";
import { PROJECT_REPOSITORY_MODE_LOCAL_SOURCE } from "@local/vibe64-core/server/projectRepository";
import {
  vibe64SessionDebugLog
} from "@local/vibe64-runtime/server/sessionDebugLog";
import { normalizeText } from "@jskit-ai/kernel/shared/support/normalize";
import { commandFailure } from "./commandFailure.js";
import { speakerCommitIdentity, writeSessionCommitIdentity } from "./sessionCommitIdentityRecord.js";

/** @typedef {import("@jskit-ai/kernel/server/types").RuntimeEnv} RuntimeEnv */

/** @typedef {import("@local/vibe64-runtime/server/runtime").Vibe64SessionRuntime} Vibe64SessionRuntime */


function actorMetadataRecord({
  reason = "",
  scope = "",
  sessionId = "",
  sourceRoot = "",
  threadId = "",
  userKey = "",
  workdir = ""
} = {}) {
  return {
    session_git_command_actor_reason: reason,
    session_git_command_actor_updated_at: new Date().toISOString(),
    session_git_command_actor_scope: scope,
    session_git_command_actor_session_id: sessionId,
    session_git_command_actor_source_root: sourceRoot,
    session_git_command_actor_thread_id: threadId,
    session_git_command_actor_user_key: userKey,
    session_git_command_actor_workdir: workdir || sourceRoot
  };
}

const SESSION_GIT_COMMAND_ACTOR_METADATA_KEYS = Object.freeze(Object.keys(actorMetadataRecord()));

/**
 * The actor metadata a session's Git commands run as: the signed-in user in user account mode, else the local account.
 * @param {{ env: RuntimeEnv, reason?: string, session?: object, sourceRoot?: string, threadId?: string, vibe64User?: object | null, workdir?: string }} input
 */
function sessionGitCommandActorMetadata({
  env,
  reason = "",
  session = {},
  sourceRoot = "",
  threadId = "",
  vibe64User = null,
  workdir = ""
}) {
  const accountMode = normalizeGithubAccountMode(
    env[VIBE64_GITHUB_ACCOUNT_MODE_ENV],
    GITHUB_ACCOUNT_MODE_LOCAL
  );
  const ownerScope = accountMode === GITHUB_ACCOUNT_MODE_USER ? "user" : "local";
  const ownerUserKey = ownerScope === "user"
    ? normalizeText(vibe64User?.username || vibe64User?.osUsername)
    : GITHUB_ACCOUNT_MODE_LOCAL;
  if (ownerScope === "user" && !ownerUserKey) {
    // Work no person started (a preparation after an AI turn, say) has nobody to record: it says so, rather than that
    // a person lacks an OS username.
    return vibe64User
      ? commandFailure(
        "An enabled OS username is required for the Vibe64 user who authorized this session interaction.",
        "vibe64_os_user_required"
      )
      : commandFailure(
        "No signed-in person started this, so the session has no GitHub owner to record yet.",
        "vibe64_session_person_required"
      );
  }
  const normalizedSessionId = normalizeText(session.sessionId);
  const normalizedSourceRoot = normalizeText(sourceRoot);
  if (!normalizedSessionId || !normalizedSourceRoot) {
    return commandFailure(
      "Session Git command actor metadata requires a session id and source root.",
      "vibe64_session_git_command_actor_context_required"
    );
  }
  return {
    metadata: actorMetadataRecord({
      reason: normalizeText(reason),
      scope: ownerScope,
      sessionId: normalizedSessionId,
      sourceRoot: normalizedSourceRoot,
      threadId: normalizeText(threadId),
      userKey: ownerUserKey,
      workdir: normalizeText(workdir)
    }),
    ok: true
  };
}

function sessionGitCommandActorMetadataFromExistingActor({
  actor = {},
  reason = "",
  session = {},
  sourceRoot = "",
  threadId = "",
  workdir = ""
} = {}) {
  const normalizedSessionId = normalizeText(session.sessionId || actor.sessionId);
  const normalizedSourceRoot = normalizeText(sourceRoot) || normalizeText(actor.sourceRoot);
  if (!actor.actorScope || !actor.actorUserKey || !normalizedSessionId || !normalizedSourceRoot) {
    return commandFailure(
      "Session Git command actor metadata requires a session id, source root, and stored actor.",
      "vibe64_session_git_command_actor_stored_actor_required"
    );
  }
  return {
    metadata: actorMetadataRecord({
      reason: normalizeText(reason) || normalizeText(actor.actorReason),
      scope: normalizeText(actor.actorScope),
      sessionId: normalizedSessionId,
      sourceRoot: normalizedSourceRoot,
      threadId: normalizeText(threadId) || normalizeText(actor.threadId),
      userKey: normalizeText(actor.actorUserKey),
      workdir: normalizeText(workdir) || normalizeText(actor.workdir)
    }),
    ok: true,
    preservedActor: true
  };
}

function sessionWithGitCommandActorMetadata(session = {}, metadata = {}) {
  return {
    ...session,
    metadata: {
      ...(session.metadata || {}),
      ...metadata
    }
  };
}

function sessionGitCommandActorFromMetadata(session = {}) {
  const metadata = session.metadata || {};
  const sessionId = normalizeText(metadata.session_git_command_actor_session_id);
  const actor = {
    actorReason: normalizeText(metadata.session_git_command_actor_reason),
    actorScope: normalizeText(metadata.session_git_command_actor_scope),
    actorUpdatedAt: normalizeText(metadata.session_git_command_actor_updated_at),
    actorUserKey: normalizeText(metadata.session_git_command_actor_user_key),
    sessionId,
    sourceRoot: normalizeText(metadata.session_git_command_actor_source_root),
    threadId: normalizeText(metadata.session_git_command_actor_thread_id),
    workdir: normalizeText(metadata.session_git_command_actor_workdir)
  };
  if (!actor.actorScope || !actor.actorUserKey || !actor.sessionId || !actor.sourceRoot) {
    return commandFailure(
      "No one has sent this session a message yet, so Vibe64 has not recorded whose GitHub sign-in its commands use " +
        "and this GitHub command was not run. Send the session a message, then try again.",
      "vibe64_session_git_command_actor_missing"
    );
  }
  return {
    ...actor,
    actorSource: "session_git_command_actor",
    ok: true
  };
}

/**
 * @param {Vibe64SessionRuntime} runtime
 * @param {string} [sessionId]
 * @param {object} [metadata]
 * @param {object} [options]
 * @param {string} [options.reason]
 */
async function writeSessionGitCommandActorMetadata(runtime, sessionId = "", metadata = {}, options = {}) {
  const {
    reason = ""
  } = options;
  if (!runtime) {
    return false;
  }
  const normalizedSessionId = normalizeText(sessionId);
  const entries = Object.entries(metadata)
    .filter(([name]) => SESSION_GIT_COMMAND_ACTOR_METADATA_KEYS.includes(name));
  if (!normalizedSessionId || !entries.length) {
    return false;
  }
  // The speaker's commit identity goes in the same write (sessionCommitIdentityRecord.js).
  const identity = await speakerCommitIdentity({
    accountMode: normalizeText(metadata.session_git_command_actor_scope),
    userKey: normalizeText(metadata.session_git_command_actor_user_key)
  });
  let written = {};
  const writeEntries = async () => {
    await Promise.all(entries.map(([name, value]) => (
      runtime.store.writeMetadataValue(normalizedSessionId, name, String(value || ""))
    )));
    written = await writeSessionCommitIdentity(runtime.store, normalizedSessionId, identity) || {};
  };
  await runtime.store.mutateSession(normalizedSessionId, writeEntries);
  vibe64SessionDebugLog("server.sessionGitCommandActor.recorded", {
    actorScope: normalizeText(metadata.session_git_command_actor_scope),
    actorUserKey: normalizeText(metadata.session_git_command_actor_user_key),
    reason: normalizeText(metadata.session_git_command_actor_reason) || normalizeText(reason),
    sessionId: normalizedSessionId,
    sourceRoot: normalizeText(metadata.session_git_command_actor_source_root),
    threadId: normalizeText(metadata.session_git_command_actor_thread_id),
    workdir: normalizeText(metadata.session_git_command_actor_workdir)
  });
  return { written };
}

/**
 * Records the person speaking as the session's speaker: their commit identity alone, as their Account gives it now
 * (a session that needs no GitHub actor, and a steer by the person whose turn it is, whose actor stays). Input with no
 * person behind it, where each person has their own account, keeps the recorded one. Writes nothing when the record
 * already names them as their Account does.
 * @param {{ env: RuntimeEnv, runtime?: object | null, session: object, vibe64User?: object | null }} input
 */
async function recordSessionSpeakerIdentity({ env, runtime, session, vibe64User }) {
  const accountMode = normalizeGithubAccountMode(env?.[VIBE64_GITHUB_ACCOUNT_MODE_ENV], GITHUB_ACCOUNT_MODE_LOCAL);
  const userKey = normalizeText(vibe64User?.username || vibe64User?.osUsername);
  const sessionId = normalizeText(session.sessionId);
  if (!runtime?.store || !sessionId || (accountMode === GITHUB_ACCOUNT_MODE_USER && !userKey)) return session;
  const identity = await speakerCommitIdentity({ accountMode, userKey });
  let written = {};
  await runtime.store.mutateSession(sessionId, async () => {
    written = await writeSessionCommitIdentity(runtime.store, sessionId, identity) || {};
  });
  return sessionWithGitCommandActorMetadata(session, written);
}

/**
 * Records who a session's Git commands run as, keeping a stored actor unless asked to overwrite it.
 * @param {{ env: RuntimeEnv, overwrite?: boolean, reason?: string, runtime?: object | null, session?: object, sessionId?: string, sourceRoot?: string, threadId?: string, vibe64User?: object | null, workdir?: string }} input
 */
async function recordSessionGitCommandActor({
  env,
  overwrite = false,
  reason = "",
  runtime = null,
  session = {},
  sessionId = "",
  sourceRoot = "",
  threadId = "",
  vibe64User = null,
  workdir = ""
}) {
  const normalizedSessionId = normalizeText(sessionId) || normalizeText(session.sessionId);
  const sessionContext = {
    ...session,
    sessionId: normalizedSessionId
  };
  if (!sessionRequiresGithubActor(sessionContext)) {
    return {
      ok: true,
      session: await recordSessionSpeakerIdentity({ env, runtime, session: sessionContext, vibe64User })
    };
  }
  const existingActor = overwrite === true
    ? null
    : sessionGitCommandActorFromMetadata(sessionContext);
  const actorMetadata = existingActor?.ok === true
    ? sessionGitCommandActorMetadataFromExistingActor({
      actor: existingActor,
      reason,
      session: sessionContext,
      sourceRoot,
      threadId,
      workdir
    })
    : sessionGitCommandActorMetadata({
      env,
      reason,
      session: sessionContext,
      sourceRoot,
      threadId,
      vibe64User,
      workdir
    });
  if (actorMetadata?.ok === false) {
    vibe64SessionDebugLog("server.sessionGitCommandActor.recordFailed", {
      code: normalizeText(actorMetadata.code),
      error: normalizeText(actorMetadata.error),
      reason: normalizeText(reason),
      sessionId: normalizedSessionId,
      sourceRoot: normalizeText(sourceRoot),
      workdir: normalizeText(workdir)
    });
    return actorMetadata;
  }
  const persisted = await writeSessionGitCommandActorMetadata(
    runtime,
    normalizedSessionId,
    actorMetadata.metadata,
    {
      reason
    }
  );
  if (!persisted) {
    return commandFailure(
      "Session Git command actor metadata could not be persisted.",
      "vibe64_session_git_command_actor_store_required"
    );
  }
  return {
    ...actorMetadata,
    session: sessionWithGitCommandActorMetadata(session, { ...actorMetadata.metadata, ...persisted.written })
  };
}

/**
 * Who a session's Git and gh commands run as once a person gives its running AI an instruction, by typing into its AI
 * terminal or by a message that steers the running turn: that person, as a new turn makes its sender, never whoever
 * opened the terminal or started the turn (a member's `git push` typed or steered into a session the owner last spoke
 * to would otherwise run with the owner's GitHub sign-in). Input with no person behind it keeps the recorded actor.
 * One rule for every engine's terminal input and steer.
 * @param {object | null | undefined} vibe64User the person who typed or steered
 */
const terminalInputGitActor = (vibe64User) => ({ overwrite: Boolean(vibe64User), vibe64User: vibe64User || null });

/**
 * Whether raw terminal input (a WebSocket keystroke or paste) gives the AI an instruction: it carries Enter, which
 * submits what was typed. Only such input records its typist as the Git actor (terminalInputGitActor); the keystrokes
 * before it instruct nothing yet, and recording each one would write the session's record on every key.
 * @param {unknown} data
 */
const terminalInputSubmits = (data) => /[\r\n]/u.test(String(data ?? ""));

/**
 * A local-source session only exchanges work with its local folder; that
 * folder's own upstream, even on GitHub, never makes it a GitHub session.
 */
function sessionRequiresGithubActor(session = {}) {
  const metadata = session.metadata || {};
  if (normalizeText(metadata.repository_mode) === PROJECT_REPOSITORY_MODE_LOCAL_SOURCE) return false;
  const repository = normalizeText(metadata.github_repository || session.github_repository);
  const remoteUrl = normalizeText(metadata.source_remote_url);
  return Boolean(repository || /(?:^|[.@/:])github\.com(?:[/:]|$)/iu.test(remoteUrl));
}

export {
  SESSION_GIT_COMMAND_ACTOR_METADATA_KEYS,
  recordSessionGitCommandActor,
  recordSessionSpeakerIdentity,
  sessionRequiresGithubActor,
  sessionGitCommandActorFromMetadata,
  terminalInputGitActor,
  terminalInputSubmits
};
