import { lstat, mkdir, mkdtemp, realpath, writeFile } from "node:fs/promises";
import path from "node:path";
import { PROJECT_REPOSITORY_MODE_GITHUB, PROJECT_REPOSITORY_MODE_MANAGED_GIT } from "@local/vibe64-core/server/projectRepository";
import { commandFailureMessage } from "@local/vibe64-core/server/commandFailureDetail";
import { GITHUB_BRANCH_MISSING, runVibe64Command, syncGithubMirror } from "@local/vibe64-execution/server";
import { inspectGenesisStackComponents } from "@local/vibe64-genesis/server";
import { canonicalProjectSource, githubMirrorCanReference, githubSourceCommandOptions } from "./sessionSource.js";
import { toText } from "@jskit-ai/kernel/shared/support/normalize";
import { removeTree } from "@local/vibe64-execution/server/removeTree";

/** @typedef {import("@jskit-ai/kernel/server/types").RuntimeEnv} RuntimeEnv */

const MAX_INPUT_BYTES = 1024 * 1024;
const MAX_INPUT_FILES = 128;

function inspectionError(code, message) {
  return Object.assign(new Error(message), { code });
}

/**
 * Caller holds the existing project source lock, so conversion cannot change
 * repository identity between source selection and inspection.
 * @param {{ project: object, temporaryRoot: string, vibe64User?: object | null, env: RuntimeEnv, signal?: AbortSignal, runCommand?: typeof runVibe64Command }} input
 *   env selects the GitHub account mode the repository is read with
 */
async function inspectCanonicalProjectStack({
  project,
  temporaryRoot,
  vibe64User = null,
  env,
  signal,
  runCommand = runVibe64Command
}) {
  const source = canonicalProjectSource(project, project?.sourceRoot);
  if (![PROJECT_REPOSITORY_MODE_GITHUB, PROJECT_REPOSITORY_MODE_MANAGED_GIT].includes(source.mode)) {
    throw inspectionError("vibe64_stack_repository_mode", "Saved Stack inspection requires a managed project repository.");
  }
  if (!path.isAbsolute(temporaryRoot || "")) throw new TypeError("Stack inspection requires an absolute temporary root.");
  await mkdir(temporaryRoot, { recursive: true, mode: 0o700 });
  if (await realpath(temporaryRoot) !== temporaryRoot) throw new Error("Unsafe Stack inspection directory.");
  const scratch = await mkdtemp(path.join(temporaryRoot, "stack-inspection-"));
  const roots = [scratch, ...(source.mode === PROJECT_REPOSITORY_MODE_MANAGED_GIT ? [source.source] : []),
    ...(source.mirrorPath ? [source.mirrorPath, path.dirname(source.mirrorPath)] : [])];
  async function git(args, options = {}) {
    const { command = "git", cwd = scratch, auth = {}, timeout = 30_000 } = options;
    signal?.throwIfAborted();
    const result = await runCommand({
      actor: "daemon",
      ...auth,
      command,
      args,
      cwd,
      allowedRoots: roots,
      gitSafeDirectories: roots,
      mode: "capture",
      envPolicy: "project",
      purpose: auth.gitTransport ? "github" : "source",
      runtimes: auth.gitTransport === "github-https" ? ["git", "gh"] : ["git"],
      timeout,
      maxBuffer: MAX_INPUT_BYTES + 4096,
      signal
    });
    signal?.throwIfAborted();
    if (result?.ok !== true) {
      const message = commandFailureMessage("The saved project repository could not be verified or read: git", result);
      throw inspectionError("vibe64_stack_repository_read_failed", message);
    }
    return String(result.stdout ?? result.output ?? "");
  }
  try {
    let repositoryPath = source.source;
    let commit;
    if (source.mode === PROJECT_REPOSITORY_MODE_GITHUB) {
      const auth = await githubSourceCommandOptions(vibe64User, env, { runCommand });
      const mirrorPath = toText(source.mirrorPath);
      if (mirrorPath) await mkdir(path.dirname(path.dirname(mirrorPath)), { recursive: true });
      // Remote verification is mandatory even when every object is cached: GitHub names the commit, the mirror only
      // keeps objects (syncGithubMirror).
      const synced = await syncGithubMirror({
        branch: source.branch,
        mirrorPath,
        remoteUrl: source.remoteUrl,
        run: (command, args, { step }) => {
          if (step === "refresh" && !mirrorPath) throw new Error("The project has no GitHub mirror to refresh.");
          return git(args, step === "mirror" ? {} : { auth, command, timeout: step === "refresh" ? 60_000 : 30_000 });
        }
      }).catch((error) => {
        if (error?.code === GITHUB_BRANCH_MISSING) {
          throw inspectionError("vibe64_stack_repository_authority_invalid", "The configured GitHub branch could not be verified.");
        }
        // A mirror that can't serve leaves GitHub's commit, read below without it.
        if (error?.commit) return { commit: error.commit, mirrorPath: "" };
        throw error;
      });
      commit = synced.commit;
      repositoryPath = synced.mirrorPath && await githubMirrorCanReference({
        mirrorPath: synced.mirrorPath, remoteUrl: source.remoteUrl, runCommand
      }) ? synced.mirrorPath : "";
      if (!repositoryPath) {
        // Inspection works while the mirror can't be refreshed: it fetches exactly GitHub's commit into scratch. A force
        // push between verification and fetch fails without fallback.
        repositoryPath = path.join(scratch, "repository.git");
        await git(["init", "--bare", "--template=", repositoryPath]);
        await git(["--git-dir", repositoryPath, "fetch", "--no-tags", "--depth=1", "--", source.remoteUrl, commit], { auth });
      }
    } else {
      const info = await lstat(repositoryPath);
      if (!info.isDirectory() || await realpath(repositoryPath) !== repositoryPath) {
        throw new Error("Unsafe canonical repository directory.");
      }
      commit = (await git(["--git-dir", repositoryPath, "rev-parse", "--verify", `refs/heads/${source.branch}^{commit}`])).trim();
    }
    if (!/^[a-f0-9]{40,64}$/u.test(commit)) {
      throw inspectionError("vibe64_stack_repository_commit_invalid", "Invalid repository commit.");
    }
    const listing = await git([
      "--git-dir",
      repositoryPath,
      "ls-tree",
      "-r",
      "-z",
      "--long",
      commit,
      "--",
      "genesis/version",
      "genesis/stack.md",
      "genesis/stack"
    ]);
    if (Buffer.byteLength(listing) > MAX_INPUT_BYTES) throw new Error("Stack input inventory is too large.");
    const files = listing.split("\0").filter(Boolean);
    if (files.length > MAX_INPUT_FILES) throw new Error("Stack has too many input files.");
    const inputs = files.map((line) => {
      const match = /^(100644|100755) blob ([a-f0-9]{40,64})\s+(\d+)\t(genesis\/(?:version|stack\.md|stack\/[a-z0-9-]+\.md))$/u.exec(line);
      if (!match) throw inspectionError("vibe64_stack_input_unsafe", "Stack inputs must be ordinary files at supported paths.");
      return { objectId: match[2], bytes: Number(match[3]), file: match[4] };
    });
    if (inputs.reduce((sum, entry) => sum + entry.bytes, 0) > MAX_INPUT_BYTES) throw new Error("Stack input is too large.");
    const projectRoot = path.join(scratch, "source");
    await mkdir(projectRoot);
    await git(["init", "--template=", projectRoot]);
    for (const input of inputs) {
      const contents = await git(["--git-dir", repositoryPath, "cat-file", "blob", input.objectId]);
      if (Buffer.byteLength(contents) !== input.bytes) throw new Error("Stack input was truncated.");
      const file = path.join(projectRoot, input.file);
      await mkdir(path.dirname(file), { recursive: true });
      await writeFile(file, contents, { mode: 0o600 });
    }
    const stack = await inspectGenesisStackComponents({ projectRoot });
    return {
      ...stack,
      repositoryMode: source.mode,
      repository: source.remoteUrl,
      branch: source.branch,
      commit,
      checkedAt: new Date().toISOString()
    };
  } finally {
    await removeTree(scratch);
  }
}

export { inspectCanonicalProjectStack };
