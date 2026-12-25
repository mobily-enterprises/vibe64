// The project's saved baseline as a release sees it: which repository holds the
// saved work, which commit is saved, whether it is pushed, and the remote that
// release tags go to. Git runs through the release Git helper, without prompts;
// pushing uses the person's own Git sign-in (their credential helper), exactly
// as their own `git push` would.
import { mkdtemp } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { COMMIT_ID, releaseGit } from "@local/vibe64-packaging/server/git";
import { tagSavedCommit } from "@local/vibe64-packaging/server/tagSavedCommit";
import { exportSavedCommit, readSourceVersion } from "@local/vibe64-packaging/server/release";
import { inspectVibe64Packaging } from "@local/vibe64-genesis/server";

import { publishingError } from "./publishingError.js";
import { removeTree } from "@local/vibe64-execution/server/removeTree";

/** @typedef {import("@local/vibe64-project/server/types").ProjectService} ProjectService */

function repositoryError(message, code = "vibe64_publishing_repository_unavailable") {
  return publishingError(message, code);
}

function git(root, args, options = {}) {
  return releaseGit(root, args, { code: "vibe64_publishing_git_failed", ...options });
}

/**
 * "owner/name" for a GitHub remote address, or null.
 */
function githubRepositoryOf(url = "") {
  const match = /github\.com[/:]([A-Za-z0-9-]+)\/([A-Za-z0-9._-]+?)(?:\.git)?\/?$/u.exec(String(url).trim());
  return match ? `${match[1]}/${match[2]}` : null;
}

/**
 * @param {object} dependencies
 * @param {ProjectService["readCurrentProject"]} dependencies.readProject
 * @param {() => Promise<string>} [dependencies.tempFolder] the editor's own temporary folder, in its private state
 *   (service.js's privateFolderOf), where the editor's checkouts are made
 */
function createProjectRepository({ readProject, tempFolder }) {
  async function baseline() {
    const project = await readProject();
    const mode = project?.repositoryMode || project?.repository?.mode || "";
    const branch = String(project?.repository?.defaultBranch || "").trim();
    if (!branch) return { supported: false, message: "This project has no saved branch yet." };
    if (mode === "local_source") {
      const root = String(project.sourceRoot || "").trim();
      if (!path.isAbsolute(root)) return { supported: false, message: "This project's folder is not available." };
      const baselineRef = `refs/heads/${branch}`;
      const commit = await git(root, ["rev-parse", "--verify", "--quiet", `${baselineRef}^{commit}`], { optional: true });
      if (!commit) return { supported: false, message: `The project has no saved work on ${branch} yet.` };
      const upstreamRef = await git(root, ["rev-parse", "--symbolic-full-name", `${branch}@{upstream}`], { optional: true });
      const dirty = Boolean(await git(root, ["status", "--porcelain", "--untracked-files=normal"], { optional: true }));
      if (!upstreamRef || !upstreamRef.startsWith("refs/remotes/")) {
        return {
          supported: true,
          mode,
          repositoryRoot: root,
          branch,
          baselineRef,
          upstreamRef: baselineRef,
          commit,
          dirty,
          saved: !dirty,
          pushed: true,
          remote: null,
          message: "This project has no remote; release tags stay in its folder."
        };
      }
      const remoteName = upstreamRef.split("/")[2];
      const url = await git(root, ["remote", "get-url", remoteName], { optional: true }) || "";
      const pushed = await git(root, ["merge-base", "--is-ancestor", commit, upstreamRef], { optional: true }) !== null;
      return {
        supported: true,
        mode,
        repositoryRoot: root,
        branch,
        baselineRef,
        upstreamRef,
        commit,
        dirty,
        saved: !dirty,
        pushed,
        remote: { name: remoteName, url: url.replace(/(https?:\/\/)[^\s/@]+@/gu, "$1"), githubRepository: githubRepositoryOf(url) },
        message: pushed ? `Saved and pushed to ${remoteName}.` : `Saved, but not pushed to ${remoteName} yet.`
      };
    }
    if (mode === "managed_git") {
      const root = String(project.canonicalRepositoryPath || "").trim();
      if (!path.isAbsolute(root)) return { supported: false, message: "This project's saved repository is not available." };
      const baselineRef = `refs/heads/${branch}`;
      const commit = await git(root, ["rev-parse", "--verify", "--quiet", `${baselineRef}^{commit}`], { optional: true });
      if (!commit) return { supported: false, message: `The project has no saved work on ${branch} yet.` };
      return {
        supported: true,
        mode,
        repositoryRoot: root,
        branch,
        baselineRef,
        upstreamRef: baselineRef,
        commit,
        dirty: false,
        saved: true,
        pushed: true,
        remote: null,
        message: "Saved in Vibe64's repository for this project."
      };
    }
    return {
      supported: false,
      message: "Releasing from this computer works for projects saved in a folder or in Vibe64's own repository."
    };
  }

  async function existingTags(repositoryRoot, tags = []) {
    const found = [];
    for (const tag of tags) {
      const commit = await git(repositoryRoot, ["rev-parse", "--verify", "--quiet", `refs/tags/${tag}^{commit}`], { optional: true });
      if (commit) found.push({ tag, commit });
    }
    return found;
  }

  /**
   * The saved commit's files, for what the editor reads itself (Packaging, versions, Android facts): written from Git's
   * objects by the editor (exportSavedCommit) into a fresh folder of its private state, which no session reaches, so
   * nothing a session writes meanwhile changes what the editor reads or sends a write elsewhere. Git writes nothing
   * there: on a managed host it runs where the private state is hidden. Removed when `operation` ends.
   */
  async function withCheckout(repositoryRoot, commit, operation) {
    if (!COMMIT_ID.test(commit || "")) throw repositoryError("A checkout needs a full commit id.");
    if (!tempFolder) throw new TypeError("The editor's checkouts need its private temporary folder.");
    const parent = await mkdtemp(path.join(await tempFolder(), "release-checkout-"));
    try {
      await exportSavedCommit({ projectRoot: repositoryRoot, commit, directory: path.join(parent, "project") });
      return await operation(path.join(parent, "project"));
    } finally {
      await removeTree(parent);
    }
  }

  /**
   * A real Git checkout of exactly the saved commit (shared objects, so cheap), with its Git folder, for the project's
   * own commands (Run checks): in a fresh folder of the workspace's temporary folder, where those commands run, made by
   * the release Git helper through the command gateway, like the project's other commands' Git. The editor reads
   * nothing of it. Removed when `operation` ends.
   */
  async function withProjectCheckout(repositoryRoot, commit, operation) {
    if (!COMMIT_ID.test(commit || "")) throw repositoryError("A checkout needs a full commit id.");
    const parent = await mkdtemp(path.join(os.tmpdir(), "vibe64-release-checkout-"));
    const root = path.join(parent, "project");
    try {
      await git(repositoryRoot, ["clone", "--quiet", "--no-checkout", "--shared", repositoryRoot, root]);
      await git(root, ["-c", "advice.detachedHead=false", "checkout", "--quiet", "--detach", commit]);
      return await operation(root);
    } finally {
      await removeTree(parent);
    }
  }

  /**
   * Packaging and every versioned package's version at the saved commit. The checkout is the commit's files with no
   * Git folder (withCheckout), so Genesis reads it as exactly that folder ("directory"), never asking Git for a
   * worktree around it, which there is none of.
   */
  async function readRelease(repositoryRoot, commit) {
    return withCheckout(repositoryRoot, commit, async (root) => {
      const packaging = await inspectVibe64Packaging({ projectRoot: root, rootMode: "directory" });
      const versions = {};
      for (const entry of packaging.status === "ready" ? packaging.packages : []) {
        if (!entry.versionFrom) continue;
        try {
          versions[entry.id] = await readSourceVersion({ projectRoot: root, entry });
        } catch {
          versions[entry.id] = null;
        }
      }
      return { packaging, versions };
    });
  }

  /**
   * Commit subjects since a tag (or the last 30), as a starting point for notes.
   */
  async function subjectsSince(repositoryRoot, commit, tag = null) {
    const range = tag && await git(repositoryRoot, ["rev-parse", "--verify", "--quiet", `refs/tags/${tag}^{commit}`], { optional: true })
      ? `refs/tags/${tag}..${commit}`
      : commit;
    const output = await git(repositoryRoot, ["log", "--no-merges", "--format=%s", "-n", "30", range], { optional: true }) || "";
    return output.split("\n").map((line) => line.trim()).filter(Boolean);
  }

  async function createTags(facts, { commit, tags }) {
    return tagSavedCommit({
      repositoryRoot: facts.repositoryRoot,
      projectRuntimeRoot: facts.projectRuntimeRoot,
      baselineRef: facts.baselineRef,
      upstreamRef: facts.upstreamRef,
      expectedCommit: commit,
      tags
    });
  }

  /**
   * Sends the release tags to the project's remote, so GitHub (and anyone
   * cloning) sees them. Uses the person's own Git sign-in; never forced.
   */
  async function pushTags(facts, tags) {
    if (!facts.remote || !tags.length) return { pushed: [] };
    await git(
      facts.repositoryRoot,
      ["push", "--quiet", facts.remote.name, ...tags.map((tag) => `refs/tags/${tag}:refs/tags/${tag}`)],
      { timeout: 120_000 }
    );
    return { pushed: tags };
  }

  /**
   * Sends the saved branch to its upstream branch, as the person's own
   * `git push` would: their Git sign-in, fast-forward only, never forced.
   */
  async function pushSaved(facts) {
    if (!facts.remote || facts.pushed) return { pushed: false };
    const upstreamBranch = facts.upstreamRef.split("/").slice(3).join("/");
    await git(
      facts.repositoryRoot,
      ["push", "--quiet", facts.remote.name, `${facts.commit}:refs/heads/${upstreamBranch}`],
      { timeout: 120_000 }
    );
    // Keep the remote-tracking branch current, so "pushed" reads true at once.
    await git(facts.repositoryRoot, ["update-ref", facts.upstreamRef, facts.commit]);
    return { pushed: true, remote: facts.remote.name, branch: upstreamBranch };
  }

  async function fileAtCommit(repositoryRoot, commit, file) {
    return git(repositoryRoot, ["show", `${commit}:${file}`], { optional: true });
  }

  return Object.freeze({
    baseline,
    createTags,
    existingTags,
    fileAtCommit,
    pushSaved,
    pushTags,
    readRelease,
    subjectsSince,
    withCheckout,
    withProjectCheckout
  });
}

export { createProjectRepository };
