import { createHash, randomUUID } from "node:crypto";
import path from "node:path";
import { access } from "node:fs/promises";
import { vibe64Error } from "@local/vibe64-core/server/core";
import { gitFailureError, runVibe64Command } from "@local/vibe64-execution/server";
import { runProjectSourceExclusive } from "./projectSourceMutationLock.js";

/** @typedef {import("@jskit-ai/kernel/server/types").RuntimeLogger} RuntimeLogger */

// Freshness is only a transport observation. Git owns the configuration and refs.
// readable-check: allow no-process-state - per-process: when this process last checked each local folder's remote and the commits it saw there; Git keeps the configuration and refs
const observations = new Map();
// Each fetch's place in the order fetches started: a fetch outside the lock can finish after a later Pull or Push.
let fetchesStarted = 0;

function safeText(value = "") {
  return String(value).replace(/(https?:\/\/)[^\s/@]+@/gu, "$1[credentials]@").slice(0, 3000);
}

function configurationId(value) {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

/**
 * @param {object} project
 * @param {object} [input]
 * @param {object} options
 * @param {typeof runVibe64Command} [options.runCommand]
 * @param {RuntimeLogger} options.logger
 * @param {typeof runProjectSourceExclusive} [options.runExclusive]
 */
async function localRepositoryRemote(project, input = {}, options = {}) {
  const {
    runCommand = runVibe64Command,
    logger,
    runExclusive = runProjectSourceExclusive
  } = options;
  const action = input.action || "status";
  if ((project?.repositoryMode || project?.repository?.mode) !== "local_source" ||
      !path.isAbsolute(project?.sourceRoot || "")) {
    if (action === "status") return { ok: true, supported: false };
    throw vibe64Error("Remote controls are available only for an opened local folder.", "vibe64_remote_local_only");
  }
  if (!["status", "fetch", "pull", "push", "configure", "switch", "create", "init"].includes(action)) {
    throw vibe64Error("Unknown remote operation.", "vibe64_remote_operation_unknown");
  }
  const root = project.sourceRoot;
  const operationId = randomUUID();
  function runGit(args) {
    return runCommand({
      actor: "daemon",
      allowedRoots: [root],
      command: "git",
      args,
      cwd: root,
      envPolicy: "project",
      gitSafeDirectories: [root],
      inheritProcessEnv: true,
      mode: "capture",
      purpose: "source",
      runtimes: ["git"],
      timeout: 60_000,
      maxBuffer: 2 * 1024 * 1024
    });
  }
  async function git(args, options = {}) {
    const { optional = false } = options;
    const result = await runGit(args);
    if (result?.ok !== true) {
      const gitFailure = gitFailureError(result);
      if (gitFailure) throw gitFailure;
      if (optional) return null;
      throw vibe64Error(safeText(result?.stderr || result?.error || "Git could not complete the remote operation."), "vibe64_remote_failed");
    }
    return String(result.stdout ?? result.output ?? "").trim();
  }
  /**
   * A folder that isn't a Git repository yet is a normal state, not an error.
   */
  async function isRepository() {
    const result = await runGit(["rev-parse", "--git-dir"]);
    if (result?.ok === true) return true;
    const gitFailure = gitFailureError(result);
    if (gitFailure) throw gitFailure;
    if (/not a git repository/iu.test(String(result?.stderr || result?.output || ""))) return false;
    throw vibe64Error(safeText(result?.stderr || result?.error || "Git could not read this folder."), "vibe64_remote_repository_unreadable");
  }
  async function readConfig(key) {
    return await git(["config", "--get", key], { optional: true }) || "";
  }
  async function readRepository() {
    const branch = await git(["symbolic-ref", "--quiet", "--short", "HEAD"], { optional: true }) || "";
    const head = await git(["rev-parse", "--verify", "HEAD^{commit}"], { optional: true }) || "";
    const names = (await git(["remote"])).split("\n").filter(Boolean);
    const remotes = [];
    for (const name of names) {
      const url = await git(["remote", "get-url", name]);
      const pushUrls = (await git(["remote", "get-url", "--push", "--all", name])).split("\n");
      remotes.push({ name, url, pushUrls });
    }
    const upstreamRemote = branch ? await readConfig(`branch.${branch}.remote`) : "";
    const upstreamRef = branch ? await git(["config", "--get-all", `branch.${branch}.merge`], { optional: true }) || "" : "";
    const pullRemote = remotes.find((remote) => remote.name === upstreamRemote);
    const upstream = pullRemote && !upstreamRef.includes("\n") && upstreamRef.startsWith("refs/heads/")
      ? { remote: pullRemote.name, branch: upstreamRef.slice(11), url: pullRemote.url }
      : null;
    // Git resolves the remote and explicit refspec. Its remoteref atom is empty
    // for push.default, so apply that setting's single-branch rule below.
    const pushFields = branch ? await git([
      "for-each-ref", "--format=%(push:remotename)%00%(push:remoteref)", `refs/heads/${branch}`
    ], { optional: true }) : "";
    const [pushName, configuredPushRef] = (pushFields || "").split("\0");
    let pushRef = configuredPushRef;
    if (pushName && !pushRef && !await readConfig(`remote.${pushName}.push`)) {
      const mode = await readConfig("push.default") || "simple";
      if (mode === "current" ||
          (mode === "simple" && (pushName !== upstreamRemote || upstreamRef === `refs/heads/${branch}`))) {
        pushRef = `refs/heads/${branch}`;
      } else if (mode === "upstream" && pushName === upstreamRemote) {
        pushRef = upstreamRef;
      }
    }
    const pushRemote = remotes.find((remote) => remote.name === pushName);
    const push = pushRemote?.pushUrls.length === 1 && pushRef?.startsWith("refs/heads/")
      ? { remote: pushName, branch: pushRef.slice(11), url: pushRemote.pushUrls[0] }
      : null;
    const configId = configurationId({ branch, remotes, upstream, push });
    return { branch, head, remotes, upstream, push, configId };
  }
  async function observe(target, options = {}) {
    const { allowMissing = false } = options;
    const remoteRef = `refs/heads/${target.branch}`;
    const observationRef = `refs/vibe64/remotes/${configurationId(target)}`;
    const listed = await git(["ls-remote", "--heads", "--", target.url, remoteRef]);
    const commit = listed.split("\n").map((line) => line.split(/\s+/u))
      .find(([, ref]) => ref === remoteRef)?.[0] || "";
    if (!commit && !allowMissing) {
      throw vibe64Error(
        `The upstream branch ${target.remote}/${target.branch} no longer exists. Choose an upstream in Remote settings.`,
        "vibe64_remote_upstream_missing",
        {
          params: {
            remote: target.remote,
            branch: target.branch
          }
        }
      );
    }
    if (commit) {
      await git(["fetch", "--no-tags", "--no-write-fetch-head", "--refmap=", "--", target.url,
        `+${remoteRef}:${observationRef}`]);
      return await git(["rev-parse", "--verify", observationRef]);
    }
    await git(["update-ref", "-d", observationRef]);
    return "";
  }
  async function fetchState(state) {
    const checked = {
      attempt: ++fetchesStarted,
      configId: state.configId,
      attemptedAt: new Date().toISOString(),
      checkedAt: "",
      upstreamCommit: "",
      pushCommit: "",
      error: ""
    };
    try {
      if (state.upstream) checked.upstreamCommit = await observe(state.upstream);
      if (state.push) {
        checked.pushCommit = JSON.stringify(state.push) === JSON.stringify(state.upstream)
          ? checked.upstreamCommit : await observe(state.push, { allowMissing: true });
      }
      checked.checkedAt = new Date().toISOString();
    } catch (error) {
      checked.error = error.message;
      const previous = observations.get(root);
      if (previous?.configId === state.configId) checked.checkedAt = previous.checkedAt;
    }
    // A fetch that started earlier never replaces what a later one saw.
    if ((observations.get(root)?.attempt ?? 0) < checked.attempt) observations.set(root, checked);
  }
  async function publicState(state) {
    const observation = observations.get(root);
    const checked = observation?.configId === state.configId ? observation : null;
    const known = Boolean(checked?.checkedAt) && !checked.error;
    async function count(from, to) {
      return Number(await git(["rev-list", "--count", from ? `${from}..${to}` : to]));
    }
    const upstreamCommit = known ? checked.upstreamCommit : "";
    const pushCommit = known ? checked.pushCommit : "";
    const incoming = known && state.head && upstreamCommit ? await count(state.head, upstreamCommit) : null;
    const localAhead = known && state.head && upstreamCommit ? await count(upstreamCommit, state.head) : null;
    const outgoing = known && state.head && state.push ? await count(pushCommit, state.head) : null;
    // What the page shows, and nothing that grows with the folder's files or the remote's branches: this runs on
    // every background refresh, inside the project source lock (its remotes are asked before it). The Switch dialog
    // offers the local branches.
    const localBranches = (await git(["for-each-ref", "--format=%(refname:lstrip=2)", "refs/heads"])).split("\n").filter(Boolean);
    const target = (value) => value ? { remote: value.remote, branch: value.branch, url: safeText(value.url) } : null;
    return {
      ok: true,
      supported: true,
      branch: state.branch,
      head: state.head,
      remotes: state.remotes.map((remote) => ({ name: remote.name, url: safeText(remote.url) })),
      localBranches,
      upstream: target(state.upstream),
      push: target(state.push),
      incoming,
      localAhead,
      outgoing,
      checkedAt: checked?.checkedAt || "",
      error: checked?.error || "",
      review: { branch: state.branch, head: state.head, configId: state.configId, upstreamCommit, pushCommit }
    };
  }
  async function assertClean(state) {
    if (!state.branch || !state.head) throw vibe64Error("Check out a branch with at least one commit first.", "vibe64_remote_branch_required");
    if (await git(["status", "--porcelain", "--untracked-files=all"])) {
      throw vibe64Error(
        "The opened project folder has uncommitted changes. Commit or stash them before changing its files.",
        "vibe64_remote_dirty"
      );
    }
    for (const marker of ["MERGE_HEAD", "CHERRY_PICK_HEAD", "REVERT_HEAD", "REBASE_HEAD"]) {
      if (await git(["rev-parse", "--verify", "-q", marker], { optional: true })) {
        throw vibe64Error("Finish or abort the Git operation in the project folder first.", "vibe64_remote_git_in_progress");
      }
    }
    for (const directory of ["rebase-merge", "rebase-apply", "sequencer"]) {
      const gitPath = await git(["rev-parse", "--git-path", directory]);
      if (await access(path.resolve(root, gitPath)).then(() => true, () => false)) {
        throw vibe64Error("Finish or abort the Git operation in the project folder first.", "vibe64_remote_git_in_progress");
      }
    }
  }
  function assertReview(state) {
    if (input.review?.configId !== state.configId || input.review?.head !== state.head ||
        input.review?.branch !== state.branch) {
      throw vibe64Error(
        "The project branch, commits or remote settings changed. Refresh and review the operation again.",
        "vibe64_remote_review_changed"
      );
    }
  }
  async function configureRemotes(state) {
    const settings = input.settings || {};
    if (!state.branch) throw vibe64Error("Check out a local branch before configuring its remotes.", "vibe64_remote_configure_branch_required");
    for (const [remote, branch] of [[settings.remote, settings.branch], [settings.pushRemote, settings.pushBranch]]) {
      if (!state.remotes.some((item) => item.name === remote)) throw vibe64Error("Select an existing Git remote.", "vibe64_remote_not_found");
      if (!branch || await git(["check-ref-format", `refs/heads/${branch}`], { optional: true }) === null) {
        throw vibe64Error("Enter a valid Git branch name.", "vibe64_remote_branch_invalid");
      }
    }
    // Preserve other branches' push mappings; replace only this branch's exact mapping.
    const key = `remote.${settings.pushRemote}.push`;
    const refspecs = (await git(["config", "--get-all", key], { optional: true }) || "").split("\n").filter(Boolean);
    if (refspecs.some((spec) => spec.includes("*") || spec === ":" || spec === "+:")) {
      throw vibe64Error("This remote has wildcard push mappings. Configure this branch's push destination with Git first.", "vibe64_remote_wildcard_push");
    }
    const ownRefs = new Set([state.branch, `refs/heads/${state.branch}`, "HEAD"]);
    const kept = refspecs.filter((spec) => !ownRefs.has(spec.replace(/^\+/u, "").split(":")[0]));
    await git(["config", "--local", `branch.${state.branch}.remote`, settings.remote]);
    await git(["config", "--local", `branch.${state.branch}.merge`, `refs/heads/${settings.branch}`]);
    await git(["config", "--local", `branch.${state.branch}.pushRemote`, settings.pushRemote]);
    await git(["config", "--local", "--unset-all", key], { optional: true });
    for (const spec of [...kept, `refs/heads/${state.branch}:refs/heads/${settings.pushBranch}`]) {
      await git(["config", "--local", "--add", key, spec]);
    }
    observations.delete(root);
  }
  // A fetch asks the remote before taking the project source lock: each Git call to a slow or unreachable remote may
  // wait 60 s, and Save and every other source operation of the project would wait behind it. Asking writes only the
  // private observation ref and this process's observation, never the folder's files, configuration or branches; the
  // status read under the lock below uses an observation only while the remote configuration it was made for holds.
  if (action === "fetch" && await isRepository()) {
    const state = await readRepository();
    const prior = observations.get(root);
    if (input.background !== true || prior?.configId !== state.configId ||
        Date.now() - Date.parse(prior?.attemptedAt || "") >= 60_000) {
      await fetchState(state);
    }
  }
  return runExclusive(project.projectRuntimeRoot, async () => {
    if (!await isRepository()) {
      if (action !== "init") {
        if (["status", "fetch"].includes(action)) return { ok: true, supported: true, repository: false };
        throw vibe64Error("This folder isn't using Git yet. Start version control here first.", "vibe64_remote_not_repository");
      }
      // Only on the person's click: Vibe64 never starts version control by itself.
      await git(["init", "--initial-branch=main"]);
      observations.delete(root);
      logger.info({
        event: "vibe64.remote.initialized",
        operationId,
        project: project.slug
      }, "Version control started in the opened folder.");
      return { ...await publicState(await readRepository()), operationId, remoteChanged: true };
    }
    if (action === "init") throw vibe64Error("This folder already uses Git.", "vibe64_remote_already_repository");
    const state = await readRepository();
    if (action === "status") return publicState(state);
    logger.info({
      event: "vibe64.remote.started",
      operationId,
      action,
      project: project.slug,
      branch: state.branch
    }, "Git remote operation started.");
    try {
      // A fetch asked its remotes before the lock (above).
      if (action !== "fetch") {
        assertReview(state);
        if (action === "configure") {
          await configureRemotes(state);
        } else if (action === "switch" || action === "create") {
          await assertClean(state);
          const branch = input.branch;
          if (typeof branch !== "string" || !branch || branch.startsWith("-") ||
              await git(["check-ref-format", `refs/heads/${branch}`], { optional: true }) === null) {
            throw vibe64Error("Enter a valid Git branch name.", "vibe64_remote_branch_invalid");
          }
          if (action === "switch" && !await git(["show-ref", "--verify", `refs/heads/${branch}`], { optional: true })) {
            throw vibe64Error("Select an existing local branch.", "vibe64_remote_branch_missing");
          }
          await git(action === "create"
            ? ["switch", "--no-track", "-c", branch, state.head]
            : ["switch", "--no-guess", branch]);
          observations.delete(root);
        } else {
          if (!state.head || !state.branch) throw vibe64Error("Check out a branch with a commit first.", "vibe64_remote_head_required");
          const target = action === "pull" ? state.upstream : state.push;
          if (!target) throw vibe64Error("Choose the remote destination in Remote settings first.", "vibe64_remote_unconfigured");
          if (action === "pull") await assertClean(state);
          const commit = await observe(target, { allowMissing: action === "push" });
          const reviewedCommit = input.review[action === "pull" ? "upstreamCommit" : "pushCommit"];
          if (commit !== reviewedCommit) {
            throw vibe64Error("The remote changed. Fetch and review its new commits first.", "vibe64_remote_commits_changed");
          }
          assertReview(await readRepository());
          if (action === "pull") {
            await assertClean(state);
            if (await git(["merge-base", "--is-ancestor", commit, state.head], { optional: true }) === null) {
              const fastForward = await git(["merge-base", "--is-ancestor", state.head, commit], { optional: true }) !== null;
              if (!fastForward && input.merge !== true) {
                throw vibe64Error(
                  "Local and remote commits have diverged. Review and choose Merge remote changes.",
                  "vibe64_remote_merge_required"
                );
              }
              if (!fastForward) {
                const preview = await git(["merge-tree", "--write-tree", state.head, commit], { optional: true });
                if (preview === null) {
                  throw vibe64Error(
                    "The remote changes conflict with the local project. Resolve the merge in the project folder, then refresh Vibe64. No working files were changed.",
                    "vibe64_remote_merge_conflict"
                  );
                }
              }
              try {
                await git(["merge", fastForward ? "--ff-only" : "--no-ff", "--no-edit", commit]);
              } catch (error) {
                // The folder was clean; a merge that could not finish (for example
                // because commit signing failed) leaves it as it was.
                if (!fastForward) await git(["merge", "--abort"], { optional: true });
                throw error;
              }
            }
          } else {
            if (commit && await git(["merge-base", "--is-ancestor", commit, state.head], { optional: true }) === null) {
              throw vibe64Error(
                "The push destination has changes missing locally. Integrate them before pushing.",
                "vibe64_remote_push_rejected"
              );
            }
            await git(["push", "--porcelain", "--no-follow-tags", "--", target.url, `${state.head}:refs/heads/${target.branch}`]);
            const verified = await observe(target);
            if (verified !== state.head) {
              throw vibe64Error(
                "The remote changed after Push. Fetch to inspect the result before another push.",
                "vibe64_remote_push_unconfirmed"
              );
            }
          }
          await fetchState(await readRepository());
        }
      }
      const result = await publicState(await readRepository());
      if (result.error) {
        logger.warn({
          event: "vibe64.remote.failed",
          operationId,
          action,
          code: "vibe64_remote_fetch_failed"
        }, "Git remote refresh failed.");
      } else {
        logger.info({
          event: "vibe64.remote.completed",
          operationId,
          action,
          branch: result.branch,
          head: result.head
        }, "Git remote operation completed.");
      }
      return { ...result, operationId, remoteChanged: ["pull", "push", "configure", "switch", "create"].includes(action) };
    } catch (error) {
      logger.warn({ event: "vibe64.remote.failed", operationId, action, code: error.code }, "Git remote operation failed.");
      throw error;
    }
  }, { operation: `remote:${action}` });
}

export { localRepositoryRemote };
