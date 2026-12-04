// Publishes a prepared save: its commit, the push to the project's repository, the verified GitHub
// mirror, and reconciling the session with what was published.

import path from "node:path";
import {
  PROJECT_REPOSITORY_MODE_GITHUB,
  PROJECT_REPOSITORY_MODE_LOCAL_SOURCE,
  PROJECT_REPOSITORY_MODE_MANAGED_GIT
} from "@local/vibe64-core/server/projectRepository";
import { githubMirrorRefreshInvocation } from "@local/vibe64-execution/server/repositoryStorage";
import {
  git,
  gitOutput,
  output,
  rememberCanonicalCommit,
  saveCommand,
  saveError
} from "./sessionWorkGit.js";
import { outsideRepository } from "./githubTokenGit.js";
import { newerSavedRefusal } from "./sessionNewerSaved.js";
import { switchSessionKeepingWrites } from "./sessionWorktreeSwitch.js";
import { assertLocalAuthority } from "./sessionWorkAuthority.js";
import { normalizeText } from "@jskit-ai/kernel/shared/support/normalize";
import { doNothing } from "@local/vibe64-core/shared/doNothing";

async function createSaveCommit(runCommand, context, {
  canonicalCommit,
  commandOptions,
  mergedTree,
  message,
  project
}) {
  const subject = normalizeText(message);
  if (!subject) {
    throw saveError(
      "Save requires an assistant-generated commit subject.",
      "vibe64_session_save_message_required",
      {},
      { status: 400 }
    );
  }
  return gitOutput(runCommand, context, [
    "commit-tree",
    mergedTree,
    "-p",
    canonicalCommit
  ], {
    commandOptions,
    input: `${subject}\n`,
    project
  });
}

async function publishSaveCommit(runCommand, context, { canonicalCommit, saveCommit }, options) {
  const { onPublicationAttempt = doNothing } = options;
  if (context.mode === PROJECT_REPOSITORY_MODE_LOCAL_SOURCE) {
    const current = await assertLocalAuthority(runCommand, context, options);
    if (current !== canonicalCommit) {
      throw saveError(
        "The local project baseline advanced during Save.",
        "vibe64_session_save_authority_advanced"
      );
    }
    await git(runCommand, context, ["fetch", context.worktreePath, saveCommit], {
      ...options,
      cwd: context.standaloneSourceRoot
    });
    onPublicationAttempt();
    await git(runCommand, context, ["merge", "--ff-only", saveCommit], {
      ...options,
      cwd: context.standaloneSourceRoot
    });
    const verified = await gitOutput(runCommand, context, ["rev-parse", "HEAD"], {
      ...options,
      cwd: context.standaloneSourceRoot
    });
    await rememberCanonicalCommit(runCommand, context, verified, options);
    return verified;
  }
  const pushArgs = ["push"];
  if (context.mode === PROJECT_REPOSITORY_MODE_MANAGED_GIT) {
    pushArgs.push("--push-option=vibe64-atomic");
  }
  pushArgs.push("origin", `${saveCommit}:refs/heads/${context.branch}`);
  let pushed;
  onPublicationAttempt();
  try {
    pushed = await git(runCommand, context, pushArgs, { ...options, required: false });
  } catch (error) {
    // A transport exception does not establish whether the remote accepted it.
    pushed = { ok: false, code: error.code, error: error.message };
  }
  let verified;
  try {
    // The repository's recorded URL, read as outside the session's repository: no origin URL, push URL or insteadOf
    // the session's AI wrote there, which can send the push elsewhere, makes it read as published.
    const listArgs = ["ls-remote", "--heads", context.remoteUrl, `refs/heads/${context.branch}`];
    const remote = await gitOutput(runCommand, context, listArgs, outsideRepository(options));
    verified = remote.split(/\s+/u)[0] || "";
  } catch (error) {
    throw saveError(
      `Save publication could not be confirmed. Inspect work to recover the prepared commit before retrying. ${normalizeText(error.message)}`,
      "vibe64_session_save_publication_unknown",
      {},
      { messageCode: "vibe64_session_save_publication_unconfirmed", messageParams: { reason: normalizeText(error.message) } }
    );
  }
  if (verified === saveCommit) {
    // Exact remote evidence also confirms a push whose acknowledgement was lost.
    // Continue through the original reconciliation path without publishing again.
    await rememberCanonicalCommit(runCommand, context, verified, options);
    return verified;
  }
  if (pushed?.ok !== true) {
    if (verified && verified !== canonicalCommit) {
      // Main moved on while Save pushed: its newer saved versions are not fetched here, so the message names only that.
      throw newerSavedRefusal(
        { branch: context.branch },
        { canonicalCommit: verified, reconciledCommit: canonicalCommit },
        { messageCode: "vibe64_session_save_branch_changed_during_push" }
      );
    }
    const reason = normalizeText(pushed?.stderr || pushed?.stdout || pushed?.output || pushed?.error) || "Git Save publication failed.";
    if (context.mode === PROJECT_REPOSITORY_MODE_GITHUB && /changes must be made through a pull request/iu.test(reason)) {
      throw saveError(
        `GitHub requires a pull request to update ${context.branch}. Your work remains in this session.\n\n${reason}`,
        "vibe64_pull_request_required"
      );
    }
    throw saveError(
      reason,
      normalizeText(pushed?.code) || "vibe64_session_save_git_failed",
      {},
      { status: 500 }
    );
  }
  throw saveError(
    "Canonical repository verification did not return the commit Vibe64 pushed.",
    "vibe64_session_save_verification_failed"
  );
}

/**
 * The saved-but-stale clone cache result that a later session or Save retries.
 */
function retryableMirrorMaintenance(context, verifiedCommit, code, reason, attempted) {
  return {
    attempted,
    branch: context.branch,
    code,
    kind: "github_mirror",
    message: "Your work was saved, but Vibe64 could not refresh its local clone cache. A later session or Save will retry it.",
    reason,
    retryable: true,
    status: "retryable",
    verifiedCommit
  };
}

async function refreshVerifiedGithubMirror(
  runCommand,
  context,
  verifiedCommit,
  options = {}
) {
  const { commandOptions = {}, project = {} } = options;
  if (context.mode !== PROJECT_REPOSITORY_MODE_GITHUB) {
    return {
      attempted: false,
      kind: "none",
      retryable: false,
      status: "not_applicable"
    };
  }
  const mirrorPath = context.githubMirrorPath;
  const retryable = (code, reason) => retryableMirrorMaintenance(context, verifiedCommit, code, reason, Boolean(mirrorPath));
  if (!mirrorPath && context.githubMirrorOptional) {
    return { attempted: false, kind: "none", retryable: false, status: "not_applicable" };
  }
  if (!mirrorPath || !path.isAbsolute(mirrorPath)) {
    return retryable(
      "vibe64_session_save_github_mirror_missing",
      "configuration_missing"
    );
  }

  try {
    const [command, ...args] = githubMirrorRefreshInvocation({
      mirrorPath,
      remoteUrl: context.remoteUrl
    });
    const refresh = await saveCommand(runCommand, context, command, args, {
      additionalAllowedRoots: [mirrorPath],
      commandOptions,
      project
    });
    if (refresh?.ok !== true) {
      return retryable(
        normalizeText(refresh?.code) || "vibe64_session_save_github_mirror_refresh_failed",
        "refresh_failed"
      );
    }
    const localOptions = {
      additionalAllowedRoots: [mirrorPath],
      commandOptions,
      project,
      required: false
    };
    const [mirrorCommitResult, mirrorOriginResult] = await Promise.all([
      git(runCommand, context, [
        "--git-dir", mirrorPath,
        "rev-parse", "--verify", `refs/heads/${context.branch}^{commit}`
      ], localOptions),
      git(runCommand, context, [
        "--git-dir", mirrorPath,
        "remote", "get-url", "origin"
      ], localOptions)
    ]);
    const mirrorCommit = mirrorCommitResult?.ok === true ? output(mirrorCommitResult) : "";
    const mirrorOrigin = mirrorOriginResult?.ok === true ? output(mirrorOriginResult) : "";
    if (mirrorCommit !== verifiedCommit || mirrorOrigin !== context.remoteUrl) {
      return {
        ...retryable(
          "vibe64_session_save_github_mirror_verification_failed",
          "verification_failed"
        ),
        mirrorCommit
      };
    }
    return {
      attempted: true,
      branch: context.branch,
      kind: "github_mirror",
      mirrorCommit,
      retryable: false,
      status: "current",
      verifiedCommit
    };
  } catch {
    return retryable(
      "vibe64_session_save_github_mirror_refresh_failed",
      "refresh_interrupted"
    );
  }
}

async function reconcileSession(runCommand, context, {
  checkpointTree,
  commandOptions,
  project,
  saveCommit,
  sessionHead = ""
}) {
  const options = { commandOptions, project };
  const oldHead = await gitOutput(runCommand, context, ["rev-parse", "HEAD"], options);
  if (oldHead === saveCommit) {
    return { reconciled: true, status: "saved" };
  }
  if (sessionHead && oldHead !== sessionHead) {
    return { reconciled: false, status: "published_needs_reconcile" };
  }
  // Files written after the checkpoint, by the person or the session's AI, are not in this Save: they stay as they
  // are, the session's unsaved work, and only files Save itself changed that nobody wrote meanwhile move. When files
  // keep changing, every file stays as it is and HEAD still moves, so Update later merges from the saved version.
  const { changes, moved, writes } = await switchSessionKeepingWrites(runCommand, context, project, {
    from: checkpointTree,
    options,
    to: saveCommit
  });
  const unsavedPathCount = writes.size;
  const headMoved = await git(runCommand, context, ["update-ref", "HEAD", saveCommit, oldHead], {
    ...options,
    required: false
  });
  if (headMoved.ok !== true) {
    // A commit was made in the session meanwhile, so HEAD stays on that commit. The files Save changed that nobody
    // wrote may already show the saved version; every other file stays as it is.
    return {
      error: normalizeText(headMoved.stderr || headMoved.output || headMoved.error),
      reconciled: false,
      status: "published_needs_reconcile",
      unsavedPathCount
    };
  }
  await git(runCommand, context, ["read-tree", saveCommit], { ...options, required: false });
  return {
    reconciled: true,
    // The files Save changed in the session, which its AI reads again.
    refreshedPaths: moved ? [...changes.keys()].filter((entry) => !writes.has(entry)).sort() : [],
    status: "saved",
    unsavedPathCount
  };
}

export {
  createSaveCommit,
  publishSaveCommit,
  reconcileSession,
  refreshVerifiedGithubMirror,
  retryableMirrorMaintenance
};
