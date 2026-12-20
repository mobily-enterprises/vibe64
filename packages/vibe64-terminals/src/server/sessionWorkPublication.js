// Publishes a prepared save: its commit, the push to the project's repository, the verified GitHub
// mirror, and reconciling the session with what was published.

import path from "node:path";
import {
  PROJECT_REPOSITORY_MODE_GITHUB,
  PROJECT_REPOSITORY_MODE_LOCAL_SOURCE,
  PROJECT_REPOSITORY_MODE_MANAGED_GIT
} from "@local/vibe64-core/server/projectRepository";
import {
  GITHUB_BRANCH_MISSING,
  GITHUB_MIRROR_LACKS_COMMIT,
  GITHUB_MIRROR_REFRESH_FAILED,
  syncGithubMirror
} from "@local/vibe64-execution/server/repositoryStorage";
import {
  git,
  gitOutput,
  output,
  rememberCanonicalCommit,
  saveCommand,
  saveError
} from "./sessionWorkGit.js";
import { newerSavedRefusal } from "./sessionNewerSaved.js";
import { switchSessionKeepingWrites } from "./sessionWorktreeSwitch.js";
import { assertLocalAuthority } from "./sessionWorkAuthority.js";
import { normalizeText } from "@jskit-ai/kernel/shared/support/normalize";
import { doNothing } from "@local/vibe64-core/shared/doNothing";

/**
 * One commit Save makes on the saved branch: `mergedTree` on `parentCommit` (the saved version, or the commit before
 * it in the same Save), named `message`.
 */
async function createSaveCommit(runCommand, context, {
  commandOptions,
  extraParents = [],
  mergedTree,
  message,
  parentCommit,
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
    parentCommit,
    // A merge commit the session kept (a branch brought in): its other branch stays its parent on the saved branch.
    ...extraParents.flatMap((parent) => ["-p", parent])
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
    const remote = await gitOutput(runCommand, context, ["ls-remote", "--heads", "origin", `refs/heads/${context.branch}`], options);
    verified = remote.split(/\s+/u)[0] || "";
  } catch (error) {
    throw saveError(
      `Vibe64 could not confirm that Save reached GitHub. Inspect work to recover the prepared commit before retrying. ${normalizeText(error.message)}`,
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
    const reason = normalizeText(pushed?.stderr || pushed?.stdout || pushed?.output || pushed?.error) || "Save could not push to GitHub.";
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

  const commandSettings = { additionalAllowedRoots: [mirrorPath], commandOptions, project };
  // Each command with Save's own GitHub sign-in, as Save's push and verification run; a failure throws its own code.
  const run = async (command, args) => {
    const result = command === "git"
      ? await git(runCommand, context, args, { ...commandSettings, required: false })
      : await saveCommand(runCommand, context, command, args, commandSettings);
    if (result?.ok !== true) {
      throw Object.assign(new Error(normalizeText(result?.stderr || result?.error) || `${command} failed.`), {
        code: normalizeText(result?.code), commandFailed: true
      });
    }
    return output(result);
  };
  let synced;
  try {
    // Save syncs after a push it made itself, so the mirror lacks the new commit and is refreshed.
    synced = await syncGithubMirror({ branch: context.branch, mirrorPath, remoteUrl: context.remoteUrl, run });
  } catch (error) {
    if (error?.code === GITHUB_MIRROR_LACKS_COMMIT || error?.code === GITHUB_BRANCH_MISSING) {
      return retryable("vibe64_session_save_github_mirror_verification_failed", "verification_failed");
    }
    // A command that ran and failed (the refresh, or GitHub's answer to the mirror's ls-remote) is a failed refresh; one
    // that never finished (its runner threw) is an interrupted one.
    const failure = error?.code === GITHUB_MIRROR_REFRESH_FAILED ? error.cause : error;
    return failure?.commandFailed === true
      ? retryable(normalizeText(failure.code) || "vibe64_session_save_github_mirror_refresh_failed", "refresh_failed")
      : retryable("vibe64_session_save_github_mirror_refresh_failed", "refresh_interrupted");
  }
  if (synced.commit !== verifiedCommit) {
    return {
      ...retryable("vibe64_session_save_github_mirror_verification_failed", "verification_failed"),
      mirrorCommit: synced.commit
    };
  }
  return {
    attempted: true,
    branch: context.branch,
    kind: "github_mirror",
    mirrorCommit: synced.commit,
    retryable: false,
    status: "current",
    verifiedCommit
  };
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
