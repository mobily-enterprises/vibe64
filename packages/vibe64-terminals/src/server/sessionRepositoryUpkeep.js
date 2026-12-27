// Git's upkeep of the repositories a session works in, which Vibe64 runs itself after each Save and Update (and their
// recoveries) and when it makes a session's source (@local/vibe64-execution's gitUpkeep.js says why no Git starts it there).
import { lstat } from "node:fs/promises";
import crypto from "node:crypto";
import path from "node:path";
import {
  PROJECT_REPOSITORY_MODE_GITHUB,
  PROJECT_REPOSITORY_MODE_MANAGED_GIT,
  normalizeRepositoryMode,
  sessionConnectedCopies,
  sessionRepositoryProject
} from "@local/vibe64-core/server/projectRepository";
import { logOperationalEvent } from "@local/vibe64-core/server/logging";
import { canonicalRepositoryBackupPath, pruneCanonicalBackups, upkeepGitRepository } from "@local/vibe64-execution/server";
import { normalizeText } from "@jskit-ai/kernel/shared/support/normalize";

// Only a hang bound while the server runs: a first run on a repository that grew for months repacks all of it, which
// takes minutes. The server's stop ends upkeep at once (createRepositoryUpkeep).
const GIT_UPKEEP_HANG_MS = 60 * 60_000;

/**
 * The project's repositories Vibe64 keeps: its canonical one when its Git is Vibe64's own (managed Git), and its GitHub
 * mirror when it is on GitHub; "" where it has none.
 */
function projectRepositories(session = {}, project = {}) {
  const repositoryProject = sessionRepositoryProject(project, session);
  const mode = normalizeRepositoryMode(repositoryProject.repositoryMode || repositoryProject.repository?.mode);
  return {
    canonical: mode === PROJECT_REPOSITORY_MODE_MANAGED_GIT ? normalizeText(repositoryProject.canonicalRepositoryPath) : "",
    mirror: mode === PROJECT_REPOSITORY_MODE_GITHUB ? normalizeText(repositoryProject.githubMirrorPath) : ""
  };
}

/**
 * The repositories a session's Git work writes: its source and its connected copies, and the project's canonical
 * repository with its backups or its GitHub mirror. A person's own folder (a local source project's) is not Vibe64's.
 * @param {object} session
 * @param {object} project
 * @param {string} [sourcePath] the session's source, when its record does not name it yet
 */
function sessionUpkeepRepositories(session = {}, project = {}, sourcePath = "") {
  const { canonical, mirror } = projectRepositories(session, project);
  let copies = [];
  try {
    copies = sessionConnectedCopies(session).map(copy => copy.path);
  } catch {
    // Unreadable copy records: Save and Update report them; upkeep keeps to the repositories it can name.
  }
  return [
    normalizeText(sourcePath || session.sourcePath || session.metadata?.source_path),
    ...copies,
    ...(canonical ? [canonical, canonicalRepositoryBackupPath(canonical)] : []),
    ...(mirror ? [mirror] : [])
  ].filter(repositoryPath => path.isAbsolute(repositoryPath));
}

/**
 * Runs Git's upkeep (upkeepGitRepository) in each of a session's repositories that exists, one after another, each
 * Git command a finite job of the session that waits for it. It takes no project lock: Git's own locks keep its
 * maintenance safe beside other Git commands, and clearStaleGitLocks removes only the locks no process may hold. A
 * repository in `running` (another run's) is left to that run. A failure is logged and never thrown.
 * @param {object} input
 * @param {{ warn: Function }} input.logger
 * @param {object} input.project
 * @param {(request: object) => Promise<object>} input.runCommand
 * @param {object} input.session
 * @param {string} [input.sourcePath]
 * @param {string} [input.procRoot]
 * @param {Set<string>} [input.running] the repositories whose upkeep runs now
 * @param {AbortSignal | null} [input.signal] stops its Git commands, and the repositories not reached yet
 * @param {() => number} [input.now] the clock the canonical repository's backups are aged by (pruneCanonicalBackups)
 */
async function upkeepSessionRepositories({
  logger,
  now = Date.now,
  procRoot = "/proc",
  project = {},
  runCommand,
  running = new Set(),
  session = {},
  signal = null,
  sourcePath = ""
}) {
  const sessionId = normalizeText(session.sessionId);
  const projectSlug = normalizeText(project.slug || project.projectSlug);
  const operationId = crypto.randomUUID();
  const results = [];
  const failed = (error, repositoryPath = "") => {
    results.push({ error, repositoryPath });
    logOperationalEvent(logger, "warn", {
      code: normalizeText(error?.code) || "vibe64_git_upkeep_failed",
      component: "vibe64.git_upkeep",
      error: normalizeText(error?.message),
      event: "vibe64.git_upkeep.failed",
      repositoryPath,
      sessionId
    }, "Git upkeep failed; the next Save or Update tries again.");
  };
  let repositories = [];
  try {
    repositories = sessionUpkeepRepositories(session, project, sourcePath);
  } catch (error) {
    failed(error);
  }
  const gitIn = (repositoryPath) => (args, { cwd, input }) => {
    const roots = [repositoryPath, path.dirname(repositoryPath)];
    return runCommand({
      actor: "daemon",
      allowedRoots: roots,
      args,
      command: "git",
      cwd,
      envPolicy: "project",
      execution: { kind: "job", label: "Git upkeep", lifecycle: "finite", operationId, ownerId: sessionId, projectSlug, sessionId },
      gitSafeDirectories: roots,
      gitTransport: "none",
      mode: "capture",
      project: {
        ownerUserKey: normalizeText(project.ownerUserKey),
        projectRoot: repositoryPath,
        sessionId,
        ...(projectSlug ? { slug: projectSlug } : {})
      },
      purpose: "source",
      runtimes: ["git"],
      session: { sessionId },
      ...(input !== undefined ? { input } : {}),
      ...(signal ? { signal } : {}),
      timeout: GIT_UPKEEP_HANG_MS
    });
  };
  const canonicalPath = repositories.length ? projectRepositories(session, project).canonical : "";
  const backupPath = canonicalRepositoryBackupPath(canonicalPath);
  for (const repositoryPath of repositories) {
    if (signal?.aborted) break;
    // Claimed before anything waits, so another run reaching the same repository meanwhile leaves it to this one.
    if (running.has(repositoryPath)) continue;
    running.add(repositoryPath);
    const runGit = gitIn(repositoryPath);
    try {
      // A repository not made yet (a mirror before its first refresh) has nothing to keep up.
      if (!await lstat(repositoryPath).catch(() => null)) continue;
      // The backups nothing needs go before Git's upkeep, which then packs what is left; a failure leaves them all.
      const backups = repositoryPath === backupPath
        ? await pruneCanonicalBackups({
          backupPath,
          canonicalPath,
          now: now(),
          runBackupGit: runGit,
          runCanonicalGit: gitIn(canonicalPath)
        }).catch((error) => {
          failed(error, repositoryPath);
          return null;
        })
        : null;
      const result = await upkeepGitRepository({ procRoot, repositoryPath, runGit });
      results.push({ repositoryPath, ...result, ...(backups ? { backups } : {}) });
      if (result.maintenance === "held") {
        logOperationalEvent(logger, "warn", {
          component: "vibe64.git_upkeep",
          event: "vibe64.git_upkeep.locks_held",
          holderPath: result.locks.holder.path,
          holderPid: result.locks.holder.pid,
          locks: result.locks.left.join(", "),
          repositoryPath,
          sessionId
        }, "Git maintenance waits: a running process is inside the repository that has Git's locks.");
      }
    } catch (error) {
      failed(error, repositoryPath);
    } finally {
      running.delete(repositoryPath);
    }
  }
  return results;
}

/**
 * The editor's Git upkeep, started once a Save, Update or a session's new source has answered and never waited for by
 * it: the service's own tracked work (`state.trackShutdownWork`), with at most one run per repository at a time. The
 * server's stop (`state.shutdownSignal`) ends its Git at once, so shutdown waits only for that stop; the lock a stopped
 * Git leaves is cleared by the next upkeep (clearStaleGitLocks), since no Git maintains these repositories itself.
 * @param {object} dependencies
 * @param {{ warn: Function }} dependencies.logger
 * @param {Pick<import("./types.js").ServiceState, "shutdownSignal" | "trackShutdownWork">} dependencies.state
 * @param {string} [dependencies.procRoot]
 */
function createRepositoryUpkeep({ logger, procRoot = "/proc", state }) {
  const { signal } = state.shutdownSignal;
  const running = new Set();
  /**
   * Starts the upkeep of a session's repositories; `prepare` answers upkeepSessionRepositories' project, runner,
   * session and source. Answers the tracked run, which never rejects.
   * @param {string} sessionId
   * @param {() => Promise<{ project: object, runCommand: Function, session: object, sourcePath?: string }>} prepare
   */
  function start(sessionId, prepare) {
    return state.trackShutdownWork((async () => {
      try {
        if (signal.aborted) return [];
        return await upkeepSessionRepositories({ ...await prepare(), logger, procRoot, running, signal });
      } catch (error) {
        logOperationalEvent(logger, "warn", {
          code: normalizeText(error?.code) || "vibe64_git_upkeep_failed",
          component: "vibe64.git_upkeep",
          error: normalizeText(error?.message),
          event: "vibe64.git_upkeep.failed",
          sessionId
        }, "Git upkeep could not start; the next Save or Update tries again.");
        return [];
      }
    })());
  }
  return Object.freeze({ start });
}

export { GIT_UPKEEP_HANG_MS, createRepositoryUpkeep, sessionUpkeepRepositories, upkeepSessionRepositories };
