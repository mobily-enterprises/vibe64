import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { access, mkdir, symlink, writeFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { repositoryBranches } from "../../packages/vibe64-project/src/server/repositoryBranches.js";

import {
  __testables,
  canonicalRepositoryInitializeScript,
  canonicalRepositoryInstallRefScript,
  githubMirrorRefreshInvocation,
  syncGithubMirror
} from "../../packages/vibe64-execution/src/server/repositoryStorage.js";
import {
  withSystemGitConfigWithoutHooks,
  withTemporaryRoot
} from "./vibe64TestHelpers.js";

const { CANONICAL_REPOSITORY_PUSH_OPTION, canonicalRepositoryBackupPath } = __testables;

const execFileAsync = promisify(execFile);

// Git and the scripts see only what they need to run (PATH, HOME, TMPDIR), never the shell's own Git settings or the
// person's global Git config (a commit.gpgSign or a global hooksPath). The one thing taken from the process is
// GIT_CONFIG_SYSTEM, which the first test sets to stand for a host's system config; without it no system config applies.
function gitEnv() {
  const env = Object.fromEntries(["PATH", "HOME", "TMPDIR"].filter((name) => process.env[name] !== undefined)
    .map((name) => [name, process.env[name]]));
  env.GIT_CONFIG_GLOBAL = "/dev/null";
  env.GIT_TERMINAL_PROMPT = "0";
  if (process.env.GIT_CONFIG_SYSTEM === undefined) env.GIT_CONFIG_NOSYSTEM = "1";
  else env.GIT_CONFIG_SYSTEM = process.env.GIT_CONFIG_SYSTEM;
  return env;
}

async function run(command, args = [], cwd = "") {
  const result = await execFileAsync(command, args, {
    cwd,
    encoding: "utf8",
    env: gitEnv()
  });
  return String(result.stdout || "").trim();
}

// A plain shell, not a login shell: the person's profile never runs here.
function runScript(script = "", cwd = "") {
  return run("bash", ["-c", script], cwd);
}

async function createRepositoryWithCommit(repositoryRoot, contents = "one\n") {
  await mkdir(repositoryRoot, {
    recursive: true
  });
  await run("git", ["init", "--initial-branch=main"], repositoryRoot);
  await run("git", ["config", "user.name", "Vibe64 Test"], repositoryRoot);
  await run("git", ["config", "user.email", "test@vibe64.invalid"], repositoryRoot);
  await writeFile(path.join(repositoryRoot, "value.txt"), contents, "utf8");
  await run("git", ["add", "value.txt"], repositoryRoot);
  await run("git", ["commit", "-m", "Initial value"], repositoryRoot);
  return run("git", ["rev-parse", "HEAD"], repositoryRoot);
}

test("canonical repository pushes are guarded and copy the old ref to backup storage", async () => {
  // A host's system Git config may point every repository's hooks at a folder of none (12 Dec 2026: the canonical
  // repository's guard never ran there, and its pushes kept no backup).
  await withTemporaryRoot((root) => withSystemGitConfigWithoutHooks(root, async () => {
    const sourceRoot = path.join(root, "source");
    const canonicalPath = path.join(root, "canonical-repository", "repository.git");
    const backupPath = canonicalRepositoryBackupPath(canonicalPath);
    const firstCommit = await createRepositoryWithCommit(sourceRoot);

    await runScript(canonicalRepositoryInitializeScript({
      defaultBranch: "main",
      repositoryPath: canonicalPath
    }), root);
    // No Git starts maintenance in either repository: a push's would be ended with its command (gitUpkeep.js).
    for (const repository of [canonicalPath, backupPath]) {
      assert.equal(await run("git", ["--git-dir", repository, "config", "--local", "maintenance.auto"], root), "false");
    }
    await runScript(canonicalRepositoryInstallRefScript({
      repositoryPath: canonicalPath,
      sourceRef: "refs/heads/main",
      sourceRepository: sourceRoot,
      targetRef: "refs/heads/main"
    }), root);
    const project = { slug: "test", projectRuntimeRoot: root, canonicalRepositoryPath: canonicalPath,
      repository: { mode: "managed_git", defaultBranch: "main" } };
    const options = { runCommand: async (request) => {
      try { return { ok: true, stdout: await run(request.command, request.args, request.cwd) }; }
      catch (error) { return { ok: false, stderr: error.stderr || error.message }; }
    } };
    const listed = await repositoryBranches(project, {}, options);
    assert.deepEqual(listed.branches, [{ name: "main", commit: firstCommit }]);
    const selection = { name: "feature/search", fromBranch: "main", expectedCommit: firstCommit };
    await repositoryBranches(project, { selection }, options);
    assert.equal(await run("git", ["--git-dir", canonicalPath, "rev-parse", "refs/heads/feature/search"], root), firstCommit);
    const searched = await repositoryBranches(project, { search: "SEARCH" }, options);
    assert.deepEqual([searched.branches, searched.total, searched.defaultCommit],
      [[{ name: "feature/search", commit: firstCommit }], 1, firstCommit]);
    await assert.rejects(repositoryBranches(project, { selection }, options), /already exists/u);
    await assert.rejects(repositoryBranches(project, { selection: { name: "main", expectedCommit: "b".repeat(40) } }, options), /changed/u);

    const worktreeRoot = path.join(root, "worktree");
    await run("git", ["clone", canonicalPath, worktreeRoot], root);
    await run("git", ["config", "user.name", "Vibe64 Test"], worktreeRoot);
    await run("git", ["config", "user.email", "test@vibe64.invalid"], worktreeRoot);
    await writeFile(path.join(worktreeRoot, "value.txt"), "two\n", "utf8");
    await run("git", ["add", "value.txt"], worktreeRoot);
    await run("git", ["commit", "-m", "Second value"], worktreeRoot);
    await run("git", [
      "push",
      "--atomic",
      `--push-option=${CANONICAL_REPOSITORY_PUSH_OPTION}`,
      "origin",
      "HEAD:refs/heads/main"
    ], worktreeRoot);

    const backups = (await run("git", [
      "--git-dir",
      backupPath,
      "for-each-ref",
      "--format=%(objectname)",
      "refs/vibe64/backups"
    ], root)).split("\n").filter(Boolean);
    assert.deepEqual(backups, [firstCommit]);
    await assert.rejects(() => run("git", [
      "push",
      "origin",
      "HEAD:refs/heads/unguarded"
    ], worktreeRoot));
    const guarded = (...refspecs) => run("git", ["push", "--atomic", `--push-option=${CANONICAL_REPOSITORY_PUSH_OPTION}`, "origin", ...refspecs],
      worktreeRoot);
    const refsNamed = (...refs) => run("git", ["--git-dir", canonicalPath, "for-each-ref", "--format=%(refname)", ...refs], root);
    const secondCommit = await run("git", ["rev-parse", "HEAD"], worktreeRoot);
    // A push that moves a ref moves only that one, so its backup is its own.
    await run("git", ["commit", "--allow-empty", "-m", "Third value"], worktreeRoot);
    await assert.rejects(() => guarded("HEAD:refs/heads/main", "HEAD:refs/heads/one"));
    assert.equal(await refsNamed("refs/heads/one"), "");
    assert.equal(await run("git", ["--git-dir", canonicalPath, "rev-parse", "refs/heads/main"], root), secondCommit);
    // A push that only creates refs (a repository's first copy) takes them all at once: there is nothing to back up.
    await guarded("HEAD:refs/heads/one", "HEAD:refs/heads/two", "HEAD:refs/tags/three");
    assert.equal(await refsNamed("refs/heads/one", "refs/heads/two", "refs/tags/three"), "refs/heads/one\nrefs/heads/two\nrefs/tags/three");
    assert.deepEqual((await run("git", ["--git-dir", backupPath, "for-each-ref", "--format=%(objectname)", "refs/vibe64/backups"], root))
      .split("\n").filter(Boolean), [firstCommit], "creating refs backed nothing up");
  }));
});

test("canonical administrative installs back up old refs and require fast-forwards by default", async () => {
  await withTemporaryRoot(async (root) => {
    const sourceRoot = path.join(root, "source");
    const canonicalPath = path.join(root, "canonical-repository", "repository.git");
    const backupPath = canonicalRepositoryBackupPath(canonicalPath);
    const firstCommit = await createRepositoryWithCommit(sourceRoot);
    await runScript(canonicalRepositoryInitializeScript({
      repositoryPath: canonicalPath
    }), root);
    await runScript(canonicalRepositoryInstallRefScript({
      repositoryPath: canonicalPath,
      sourceRef: "refs/heads/main",
      sourceRepository: sourceRoot,
      targetRef: "refs/heads/main"
    }), root);

    await writeFile(path.join(sourceRoot, "value.txt"), "two\n", "utf8");
    await run("git", ["add", "value.txt"], sourceRoot);
    await run("git", ["commit", "-m", "Second value"], sourceRoot);
    const secondCommit = await run("git", ["rev-parse", "HEAD"], sourceRoot);
    await runScript(canonicalRepositoryInstallRefScript({
      repositoryPath: canonicalPath,
      sourceRef: "refs/heads/main",
      sourceRepository: sourceRoot,
      targetRef: "refs/heads/main"
    }), root);

    const internalBackups = await run("git", [
      "--git-dir",
      canonicalPath,
      "for-each-ref",
      "--format=%(objectname)",
      "refs/vibe64/backups"
    ], root);
    const durableBackups = await run("git", [
      "--git-dir",
      backupPath,
      "for-each-ref",
      "--format=%(objectname)",
      "refs/vibe64/backups"
    ], root);
    assert.equal(internalBackups, "");
    assert.equal(durableBackups, firstCommit);
    assert.equal(await run("git", ["--git-dir", canonicalPath, "rev-parse", "refs/heads/main"], root), secondCommit);

    await run("git", ["reset", "--hard", firstCommit], sourceRoot);
    await writeFile(path.join(sourceRoot, "value.txt"), "diverged\n", "utf8");
    await run("git", ["add", "value.txt"], sourceRoot);
    await run("git", ["commit", "-m", "Diverged value"], sourceRoot);
    await assert.rejects(() => runScript(canonicalRepositoryInstallRefScript({
      repositoryPath: canonicalPath,
      sourceRef: "refs/heads/main",
      sourceRepository: sourceRoot,
      targetRef: "refs/heads/main"
    }), root));
    assert.equal(await run("git", ["--git-dir", canonicalPath, "rev-parse", "refs/heads/main"], root), secondCommit);
  });
});

test("GitHub mirror refresh creates and advances a disposable bare mirror", async () => {
  await withTemporaryRoot(async (root) => {
    const remotePath = path.join(root, "remote.git");
    const sourceRoot = path.join(root, "source");
    const mirrorPath = path.join(root, "github-mirror", "repository.git");
    await run("git", ["init", "--bare", "--initial-branch=trunk", remotePath], root);
    await createRepositoryWithCommit(sourceRoot);
    await run("git", ["remote", "add", "origin", remotePath], sourceRoot);
    await run("git", ["push", "origin", "HEAD:refs/heads/trunk"], sourceRoot);

    let [command, ...args] = githubMirrorRefreshInvocation({
      mirrorPath,
      remoteUrl: remotePath
    });
    await Promise.all([
      run(command, args, root),
      run(command, args, root)
    ]);
    const firstMirrorCommit = await run("git", ["--git-dir", mirrorPath, "rev-parse", "refs/heads/trunk"], root);
    // Its clone starts no maintenance of its own, and neither does a refresh's fetch (gitUpkeep.js).
    assert.equal(await run("git", ["--git-dir", mirrorPath, "config", "--local", "maintenance.auto"], root), "false");
    await run("git", ["--git-dir", mirrorPath, "config", "--local", "--unset", "maintenance.auto"], root);

    await writeFile(path.join(sourceRoot, "value.txt"), "updated\n", "utf8");
    await run("git", ["add", "value.txt"], sourceRoot);
    await run("git", ["commit", "-m", "Update value"], sourceRoot);
    await run("git", ["push", "origin", "HEAD:refs/heads/trunk"], sourceRoot);
    [command, ...args] = githubMirrorRefreshInvocation({
      mirrorPath,
      remoteUrl: remotePath
    });
    await run(command, args, root);

    assert.notEqual(await run("git", ["--git-dir", mirrorPath, "rev-parse", "refs/heads/trunk"], root), firstMirrorCommit);
    assert.equal(await run("git", ["--git-dir", mirrorPath, "symbolic-ref", "HEAD"], root), "refs/heads/trunk");
    assert.equal(await run("git", ["--git-dir", mirrorPath, "config", "--local", "maintenance.auto"], root), "false",
      "a mirror made before the setting gets it on its next refresh");
  });
});

test("syncing the GitHub mirror takes GitHub's commit, refreshes only a mirror that lacks it, and refuses one it can't refresh", async () => {
  await withTemporaryRoot(async (root) => {
    const remoteUrl = path.join(root, "remote.git");
    const sourceRoot = path.join(root, "source");
    const mirrorPath = path.join(root, "github-mirror", "repository.git");
    await run("git", ["init", "--bare", "--initial-branch=main", remoteUrl], root);
    await createRepositoryWithCommit(sourceRoot);
    await run("git", ["remote", "add", "origin", remoteUrl], sourceRoot);
    const push = async (contents) => {
      await writeFile(path.join(sourceRoot, "value.txt"), contents, "utf8");
      await run("git", ["commit", "--allow-empty", "-am", contents], sourceRoot);
      await run("git", ["push", "origin", "HEAD:refs/heads/main"], sourceRoot);
      return run("git", ["rev-parse", "HEAD"], sourceRoot);
    };
    const steps = [];
    const sync = (refuseRefresh = false) => syncGithubMirror({ branch: "main", mirrorPath, remoteUrl, run: (command, args, { step }) => {
      steps.push(step);
      if (step === "refresh" && refuseRefresh) return Promise.reject(Object.assign(new Error("refused"), { code: "test_refused" }));
      return run(command, args, root);
    } });

    // No mirror yet: it is made, holding GitHub's commit.
    const first = await push("one\n");
    assert.deepEqual(await sync(), { commit: first, mirrorPath, refreshed: true });
    // A mirror that holds GitHub's commit downloads nothing.
    steps.length = 0;
    assert.deepEqual(await sync(), { commit: first, mirrorPath, refreshed: false });
    assert.deepEqual(steps, ["github", "mirror", "mirror"]);
    // A lagging mirror is refreshed and gives GitHub's commit, never its own older one.
    const second = await push("two\n");
    assert.equal(await run("git", ["--git-dir", mirrorPath, "rev-parse", "refs/heads/main"], root), first);
    assert.deepEqual(await sync(), { commit: second, mirrorPath, refreshed: true });
    assert.equal(await run("git", ["--git-dir", mirrorPath, "rev-parse", "refs/heads/main"], root), second);
    // A mirror that can't be refreshed refuses, naming GitHub's commit, with the refresh's own failure as its cause.
    const third = await push("three\n");
    await assert.rejects(sync(true), (error) => error.code === "vibe64_github_mirror_refresh_failed" &&
      error.commit === third && error.cause?.code === "test_refused" && error.message.includes(third));
    // A branch GitHub has no commit for is refused before the mirror is read.
    steps.length = 0;
    await assert.rejects(syncGithubMirror({ branch: "absent", mirrorPath, remoteUrl, run: (command, args, { step }) => {
      steps.push(step);
      return run(command, args, root);
    } }), { code: "vibe64_github_branch_missing" });
    assert.deepEqual(steps, ["github"]);
  });
});

test("GitHub mirror refresh rejects paths outside the dedicated mirror directory", async () => {
  await withTemporaryRoot(async (root) => {
    const unsafePath = path.join(root, "repository.git");
    await mkdir(unsafePath, {
      recursive: true
    });
    const [command, ...args] = githubMirrorRefreshInvocation({
      mirrorPath: unsafePath,
      remoteUrl: path.join(root, "remote.git")
    });

    await assert.rejects(() => run(command, args, root));
    await access(unsafePath);
  });
});

// A stored remote URL starting with - went to `git clone` and `git remote set-url`/`add` as a positional argument, where
// Git reads it as an option (--upload-pack=<program> runs that program).
test("GitHub mirror refresh refuses a remote URL that Git would read as an option, new mirror or existing", async () => {
  await withTemporaryRoot(async (root) => {
    const remotePath = path.join(root, "remote.git");
    const sourceRoot = path.join(root, "source");
    const mirrorPath = path.join(root, "github-mirror", "repository.git");
    const marker = path.join(root, "upload-pack-ran");
    await run("git", ["init", "--bare", "--initial-branch=main", remotePath], root);
    await createRepositoryWithCommit(sourceRoot);
    await run("git", ["push", remotePath, "HEAD:refs/heads/main"], sourceRoot);
    const refresh = (remoteUrl) => {
      const [command, ...args] = githubMirrorRefreshInvocation({ mirrorPath, remoteUrl });
      return run(command, args, root);
    };
    const optionUrl = `--upload-pack=touch ${marker}`;
    const refused = (error) => /Refusing a GitHub mirror remote URL that starts with -/u.test(String(error?.stderr || ""));

    await assert.rejects(refresh(optionUrl), refused);
    await assert.rejects(access(mirrorPath), { code: "ENOENT" });
    await refresh(remotePath);
    await assert.rejects(refresh(optionUrl), refused);
    assert.equal(await run("git", ["--git-dir", mirrorPath, "config", "--get", "remote.origin.url"], root), remotePath);
    await assert.rejects(access(marker), { code: "ENOENT" });
  });
});

test("canonical repository initialization rejects a symlinked storage role", async () => {
  await withTemporaryRoot(async (root) => {
    const externalRoot = path.join(root, "external-canonical-storage");
    const canonicalRoot = path.join(root, "canonical-repository");
    await mkdir(externalRoot, {
      recursive: true
    });
    await symlink(externalRoot, canonicalRoot, "dir");

    await assert.rejects(() => runScript(canonicalRepositoryInitializeScript({
      repositoryPath: path.join(canonicalRoot, "repository.git")
    }), root));
    await assert.rejects(() => access(path.join(externalRoot, "repository.git")));
  });
});

test("GitHub mirror refresh rejects a symlinked storage role", async () => {
  await withTemporaryRoot(async (root) => {
    const remotePath = path.join(root, "remote.git");
    const externalRoot = path.join(root, "external-mirror-storage");
    const mirrorRoot = path.join(root, "github-mirror");
    await run("git", ["init", "--bare", remotePath], root);
    await mkdir(externalRoot, {
      recursive: true
    });
    await symlink(externalRoot, mirrorRoot, "dir");
    const [command, ...args] = githubMirrorRefreshInvocation({
      mirrorPath: path.join(mirrorRoot, "repository.git"),
      remoteUrl: remotePath
    });

    await assert.rejects(() => run(command, args, root));
    await assert.rejects(() => access(path.join(externalRoot, "repository.git")));
  });
});

test("the canonical repository's guard refuses each push that is not one branch or tag update, or only new ones, through the atomic path, saying why", async () => {
  await withTemporaryRoot((root) => withSystemGitConfigWithoutHooks(root, async () => {
    const sourceRoot = path.join(root, "source");
    const canonicalPath = path.join(root, "canonical-repository", "repository.git");
    const firstCommit = await createRepositoryWithCommit(sourceRoot);
    await runScript(canonicalRepositoryInitializeScript({ defaultBranch: "main", repositoryPath: canonicalPath }), root);
    await runScript(canonicalRepositoryInstallRefScript({
      repositoryPath: canonicalPath,
      sourceRef: "refs/heads/main",
      sourceRepository: sourceRoot,
      targetRef: "refs/heads/main"
    }), root);
    const worktreeRoot = path.join(root, "worktree");
    await run("git", ["clone", canonicalPath, worktreeRoot], root);
    const push = (...refspecs) => run("git", ["push", "--atomic", `--push-option=${CANONICAL_REPOSITORY_PUSH_OPTION}`, "origin", ...refspecs],
      worktreeRoot);
    const refused = async (attempt, expected) => {
      await assert.rejects(attempt, (error) => {
        assert.match(error.stderr, expected);
        return true;
      }, String(expected));
    };
    const refs = () => run("git", ["--git-dir", canonicalPath, "for-each-ref", "--format=%(refname)"], root);

    // One branch update through the atomic path is what it takes (or only new refs, which the first test pushes).
    await push("HEAD:refs/heads/feature");
    assert.equal(await run("git", ["--git-dir", canonicalPath, "rev-parse", "refs/heads/feature"], root), firstCommit);
    const before = await refs();

    await refused(push(":refs/heads/feature"), /Canonical repository refs cannot be deleted\./u);
    await refused(push("HEAD:refs/vibe64/own"), /The canonical repository recovery namespace is managed by Vibe64\./u);
    await refused(push("HEAD:refs/notes/own"), /Canonical repository pushes may update branches or tags only\./u);
    await run("git", ["-c", "user.name=Vibe64 Test", "-c", "user.email=test@vibe64.invalid", "commit", "--allow-empty", "-m", "Next"], worktreeRoot);
    await refused(push("HEAD:refs/heads/one", "HEAD:refs/heads/feature"),
      /Canonical repository pushes must update exactly one ref per transaction, or only create refs\./u);
    await refused(run("git", ["push", "origin", "HEAD:refs/heads/plain"], worktreeRoot),
      /Canonical repository pushes must use the Vibe64 atomic mutation path\./u);
    await refused(run("git", ["push", "--atomic", "--push-option=another", "origin", "HEAD:refs/heads/plain"], worktreeRoot),
      /Canonical repository pushes must use the Vibe64 atomic mutation path\./u);
    assert.equal(await refs(), before, "no refused push changed a ref");
  }));
});
