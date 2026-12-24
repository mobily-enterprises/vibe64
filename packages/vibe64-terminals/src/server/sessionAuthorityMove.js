// Moves a project's open sessions from its Vibe64 Git repository to the GitHub repository that replaces it.
import {
  PROJECT_REPOSITORY_MODE_GITHUB,
  PROJECT_REPOSITORY_MODE_MANAGED_GIT,
  sessionRepositoryDestination
} from "@local/vibe64-core/server/projectRepository";
import { REPOSITORY_UPDATE_CHECK_METADATA } from "@local/vibe64-core/shared";
import { normalizeText } from "@jskit-ai/kernel/shared/support/normalize";
import { runVibe64Command } from "./managedCommandRunner.js";
import { git, optionalGitOutput, saveError } from "./sessionWorkCommands.js";

// What a session keeps of the repository it saves to. Save and Update read the project's own authority each time
// (sessionWorkGit.js's repositoryContext) and point the checkout's origin at it, but these decide meanwhile whether
// the session's Git needs the person's GitHub sign-in (sessionGitCommandActor.js) and where its `git fetch` goes.
const SESSION_AUTHORITY_METADATA = Object.freeze([
  "repository_mode",
  "source_remote_url",
  REPOSITORY_UPDATE_CHECK_METADATA
]);

function sessionLabel(session = {}) {
  return normalizeText(session.sessionName) || normalizeText(session.sessionId);
}

function savesToManagedGit(session = {}, managedRepositoryPath = "") {
  const metadata = session.metadata || {};
  return normalizeText(metadata.repository_mode) === PROJECT_REPOSITORY_MODE_MANAGED_GIT ||
    Boolean(managedRepositoryPath) && normalizeText(metadata.source_remote_url) === managedRepositoryPath;
}

function checkoutContext(sessionId, sourcePath, remoteUrl) {
  return {
    mode: PROJECT_REPOSITORY_MODE_GITHUB,
    remoteUrl,
    sessionId,
    worktreePath: sourcePath
  };
}

/**
 * The open sessions that save to the project's Vibe64 Git repository, read before anything changes: a session the
 * runtime can't read is refused, since it couldn't be moved with the others.
 * @param {{ listSessionSummaries: Function }} runtime the project's session runtime
 * @param {string} managedRepositoryPath the project's Vibe64 Git repository
 */
async function openSessionsOnManagedGit(runtime, managedRepositoryPath = "") {
  const sessions = await runtime.listSessionSummaries({ includeUnavailable: true, statusGroup: "open" });
  const unreadable = sessions.find((session) => session.unavailable);
  if (unreadable) {
    throw saveError(
      `Vibe64 can't read session ${sessionLabel(unreadable)}, so it can't move it with the project. Nothing was changed.`,
      "vibe64_session_authority_move_session_unreadable"
    );
  }
  return sessions.filter((session) => savesToManagedGit(session, managedRepositoryPath));
}

/**
 * Points each open session that saves to the project's Vibe64 Git repository at the GitHub repository that now holds
 * the same history: its record (the repository it saves to, and no update check of the old one) and its checkout's
 * origin. Its branch, commits, unsaved files, chat, Preview and the rest stay as they are. The caller holds the
 * project's source lock, so no Save or Update runs meanwhile, and switches the project itself only after this; a
 * session that can't be changed now (being renewed or closed) stops the move, and every session already moved is put
 * back. `restore` puts them all back, for a caller whose own switch then fails.
 * @param {object} input
 * @param {{ cloneUrl: string }} input.github the GitHub repository
 * @param {string} input.managedRepositoryPath the project's Vibe64 Git repository
 * @param {typeof runVibe64Command} [input.runCommand]
 * @param {{ listSessionSummaries: Function, store: object }} input.runtime the project's session runtime
 * @returns {Promise<{ sessions: string[], restore: () => Promise<void> }>}
 */
async function moveOpenSessionsToGithub({ github, managedRepositoryPath = "", runCommand = runVibe64Command, runtime }) {
  const remoteUrl = normalizeText(github?.cloneUrl);
  if (!remoteUrl) {
    throw saveError("The GitHub repository has no address to move sessions to.", "vibe64_session_authority_move_target_missing");
  }
  const sessions = await openSessionsOnManagedGit(runtime, normalizeText(managedRepositoryPath));
  const { store } = runtime;
  // Each session as it was, once something of it changed: its record, then its checkout's origin.
  const moved = [];

  async function restore() {
    let failure = null;
    for (const previous of [...moved].reverse()) {
      try {
        await store.mutateSession(previous.sessionId, async () => {
          for (const name of SESSION_AUTHORITY_METADATA) {
            const value = previous.metadata[name];
            await (value ? store.writeMetadataValue(previous.sessionId, name, value) : store.deleteMetadataValue(previous.sessionId, name));
          }
        });
        if (previous.originMoved) {
          await git(runCommand, checkoutContext(previous.sessionId, previous.sourcePath, previous.origin), [
            "remote", "set-url", "origin", previous.origin
          ]);
        }
      } catch (error) {
        // Every other session is still put back; the first failure is reported.
        failure ||= error;
      }
    }
    if (failure) throw failure;
  }

  try {
    for (const session of sessions) {
      const sessionId = normalizeText(session.sessionId);
      const sourcePath = normalizeText(session.sourcePath || session.metadata?.source_path);
      const context = checkoutContext(sessionId, sourcePath, remoteUrl);
      const previous = {
        metadata: Object.fromEntries(await Promise.all(SESSION_AUTHORITY_METADATA.map(async (name) => [
          name,
          await store.readMetadataValue(sessionId, name)
        ]))),
        origin: sourcePath ? await optionalGitOutput(runCommand, context, ["remote", "get-url", "origin"]) : "",
        originMoved: false,
        sessionId,
        sourcePath
      };
      await store.mutateSession(sessionId, async () => {
        // Each value is its own write: once the first may have landed, a failure puts this session back too.
        moved.push(previous);
        await store.writeMetadataValue(sessionId, "repository_mode", PROJECT_REPOSITORY_MODE_GITHUB);
        await store.writeMetadataValue(sessionId, "source_remote_url", remoteUrl);
        await store.deleteMetadataValue(sessionId, REPOSITORY_UPDATE_CHECK_METADATA);
      });
      if (previous.origin) {
        await git(runCommand, context, ["remote", "set-url", "origin", remoteUrl]);
        previous.originMoved = true;
      }
    }
  } catch (error) {
    // The move's own failure is the one to report; a failed restore rides along for an operator.
    await restore().catch((restoreError) => {
      error.restoreError = restoreError;
    });
    throw error;
  }
  return {
    restore,
    sessions: moved.map((previous) => previous.sessionId)
  };
}

/**
 * The project's source lock for a session's Save or Update, which read the project before waiting for the lock: if
 * the project's repository moved meanwhile (a host's move to GitHub, which holds the same lock), the work is refused
 * under the lock, before any Git reads the old repository, and the person runs it again on the new one.
 * @param {{ readCurrentProject: () => Promise<object>, runProjectSourceExclusive: Function }} project the ProjectService
 * @param {object} projectRecord the project as the work read it
 * @param {object} session the session as the work read it
 */
function sourceExclusiveOnSessionAuthority(project, projectRecord, session) {
  const expected = sessionRepositoryDestination(projectRecord, session);
  return (operation, options) => project.runProjectSourceExclusive(async () => {
    const current = sessionRepositoryDestination(await project.readCurrentProject(), session);
    if (current.mode !== expected.mode || current.repository !== expected.repository || current.branch !== expected.branch) {
      throw saveError(
        "This project's repository changed while this work waited for it. Nothing was changed; run it again to use the new repository.",
        "vibe64_session_repository_moved"
      );
    }
    return operation();
  }, options);
}

export {
  moveOpenSessionsToGithub,
  openSessionsOnManagedGit,
  sourceExclusiveOnSessionAuthority
};
