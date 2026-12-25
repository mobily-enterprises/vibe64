// A session that saves to its own branch can bring another branch into it (sessionWorkUpdate.js's bring-in): the
// session's saved commit and the branch's newest commit become a merge commit with both parents, through Update's own
// stages, and Save then pushes that merge to the session's branch (sessionWorkSave.js), as Update keeps it on a newer
// saved version. 20 Dec 2026: a session saving to its own branch couldn't take in the work another contributor had
// pushed to main.
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import test from "node:test";

import { saveSessionWorkDirect } from "../../packages/vibe64-terminals/src/server/sessionWorkSave.js";
import { checkSessionUpdates, checkSessionUpdatesDirect, updateSessionWork } from "../../packages/vibe64-terminals/src/server/sessionWorkUpdate.js";
import { normalizeRepositoryUpdateCheck } from "../../packages/vibe64-core/src/shared/repositoryUpdateStatus.js";
import { endChildInput } from "./childInputTestHelpers.js";
import { withSessionWorkOperationsInProcess } from "./sessionWorkOperationsInProcess.js";

const execFileAsync = promisify(execFile);
const IDENTITY = {
  GIT_AUTHOR_EMAIL: "vibe64@example.test",
  GIT_AUTHOR_NAME: "Vibe64 Test",
  GIT_COMMITTER_EMAIL: "vibe64@example.test",
  GIT_COMMITTER_NAME: "Vibe64 Test"
};

async function git(cwd, args) {
  const result = await execFileAsync("git", args, { cwd, encoding: "utf8", env: { ...process.env, ...IDENTITY } });
  return String(result.stdout || "").trim();
}

function childCommandRunner(request = {}) {
  return new Promise((resolve) => {
    const child = spawn(request.command, request.args || [], {
      cwd: request.cwd,
      env: { ...process.env, ...IDENTITY, ...(request.env || {}) }
    });
    let stderr = "";
    let stdout = "";
    child.stderr.setEncoding("utf8");
    child.stdout.setEncoding("utf8");
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    child.stdout.on("data", (chunk) => { stdout += chunk; });
    child.once("error", (error) => resolve({ code: "git_failed", error: error.message, ok: false, output: `${stdout}${stderr}`, stderr, stdout }));
    child.once("close", (code) => resolve({ ...(code === 0 ? {} : { code: "git_failed" }), ok: code === 0, output: stdout, stderr, stdout }));
    endChildInput(child, request.input ?? undefined);
  });
}

const runCommand = withSessionWorkOperationsInProcess(childCommandRunner, IDENTITY);

/**
 * A repository whose main and `tony` branches diverged: `tony` has its own commit, main got one after. `shared` writes
 * shared.txt on both, so bringing main in conflicts.
 */
async function divergedRepository(t, { shared = false } = {}) {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-bring-in-"));
  t.after(() => rm(root, { force: true, recursive: true }));
  const remote = path.join(root, "remote.git");
  const seed = path.join(root, "seed");
  await git(root, ["init", "--bare", "--initial-branch=main", remote]);
  await git(root, ["clone", remote, seed]);
  await writeFile(path.join(seed, "shared.txt"), "initial\n");
  await git(seed, ["add", "."]);
  await git(seed, ["commit", "-m", "initial"]);
  await git(seed, ["push", "origin", "main"]);
  await git(seed, ["checkout", "-b", "tony"]);
  await writeFile(path.join(seed, shared ? "shared.txt" : "tony.txt"), "tony's work\n");
  await git(seed, ["add", "."]);
  await git(seed, ["commit", "-m", "tony's work"]);
  await git(seed, ["push", "origin", "tony"]);
  const tonyCommit = await git(seed, ["rev-parse", "HEAD"]);
  await git(seed, ["checkout", "main"]);
  await writeFile(path.join(seed, shared ? "shared.txt" : "build.txt"), "build 25\n");
  await git(seed, ["add", "."]);
  await git(seed, ["commit", "-m", "Build 25"]);
  await git(seed, ["push", "origin", "main"]);
  const mainCommit = await git(seed, ["rev-parse", "HEAD"]);
  // The session, cloned from tony as a created session is, saves to tony.
  const source = path.join(root, "session");
  await git(root, ["clone", "--branch", "tony", remote, source]);
  await git(source, ["checkout", "-b", "vibe64/session-1"]);
  await git(source, ["branch", "-D", "tony"]);
  const session = {
    metadata: {
      base_branch: "tony",
      base_commit: tonyCommit,
      branch: "vibe64/session-1",
      repository_branch: "tony",
      source_path: source,
      source_remote_url: remote
    },
    sessionId: "session-1",
    sourcePath: source
  };
  const project = {
    githubMirrorPath: path.join(root, "runtime", "github-mirror", "repository.git"),
    githubRepository: { fullName: "example/project", cloneUrl: remote },
    path: path.join(root, "project-cache"),
    projectRuntimeRoot: path.join(root, "runtime"),
    repository: { defaultBranch: "main", mode: "github" },
    repositoryMode: "github",
    slug: "test-project"
  };
  return { mainCommit, project, remote, seed, session, source, tonyCommit };
}

const bringIn = (repo, input = {}) => updateSessionWork({ fromBranch: "main", project: repo.project, runCommand, session: repo.session, ...input });
const parents = async (cwd, commit) => (await git(cwd, ["rev-list", "--parents", "-n", "1", commit])).split(" ").slice(1);

test("main brought into a session on tony is a merge commit with both parents, which Save pushes to tony", async (t) => {
  const repo = await divergedRepository(t);
  const brought = await bringIn(repo);
  assert.equal(brought.status, "updated");
  assert.equal(brought.canonicalCommit, repo.tonyCommit, "the session's saved commit stays tony's");
  const head = await git(repo.source, ["rev-parse", "HEAD"]);
  assert.deepEqual(await parents(repo.source, head), [repo.tonyCommit, repo.mainCommit]);
  assert.equal(await git(repo.source, ["log", "-1", "--format=%s"]), "Merge branch 'main' into tony");
  assert.equal(await readFile(path.join(repo.source, "build.txt"), "utf8"), "build 25\n");
  assert.equal(await readFile(path.join(repo.source, "tony.txt"), "utf8"), "tony's work\n");
  assert.equal(await git(repo.source, ["status", "--porcelain"]), "");

  // Bringing it in again changes nothing.
  assert.equal((await bringIn(repo)).status, "already_current");

  // Save pushes the merge to tony, main still its second parent.
  const saved = await saveSessionWorkDirect({ message: "Bring in Build 25", operationId: "save-merge", project: repo.project, runCommand, session: repo.session });
  assert.equal(saved.status, "saved");
  const tonyTip = await git(repo.remote, ["rev-parse", "refs/heads/tony"]);
  assert.deepEqual(await parents(repo.remote, tonyTip), [repo.tonyCommit, repo.mainCommit]);
  assert.equal(await git(repo.remote, ["rev-parse", "refs/heads/main"]), repo.mainCommit, "main is untouched");
});

test("Update keeps a brought-in merge on tony's newer saved work, main still its second parent", async (t) => {
  const repo = await divergedRepository(t);
  await bringIn(repo);
  // Someone else saves to tony meanwhile.
  await git(repo.seed, ["checkout", "tony"]);
  await writeFile(path.join(repo.seed, "later.txt"), "later on tony\n");
  await git(repo.seed, ["add", "."]);
  await git(repo.seed, ["commit", "-m", "later on tony"]);
  await git(repo.seed, ["push", "origin", "tony"]);
  const newerTony = await git(repo.seed, ["rev-parse", "HEAD"]);
  const updated = await updateSessionWork({ operationId: "update-after-merge", project: repo.project, runCommand, session: repo.session });
  assert.equal(updated.status, "updated");
  assert.deepEqual(await parents(repo.source, "HEAD"), [newerTony, repo.mainCommit]);
  for (const [file, text] of [["later.txt", "later on tony\n"], ["build.txt", "build 25\n"], ["tony.txt", "tony's work\n"]]) {
    assert.equal(await readFile(path.join(repo.source, file), "utf8"), text, file);
  }
});

test("a conflicting bring-in lists its files and changes nothing, and its review with the resolved file completes it", async (t) => {
  const repo = await divergedRepository(t, { shared: true });
  let recovery;
  await assert.rejects(bringIn(repo), (error) => {
    assert.equal(error.code, "vibe64_session_update_conflict");
    assert.deepEqual(error.details.conflictPaths, ["shared.txt"]);
    recovery = error.details.conflictRecovery;
    return true;
  });
  assert.equal(recovery.fromBranch, "main");
  assert.equal(await git(repo.source, ["rev-parse", "HEAD"]), repo.tonyCommit);
  assert.equal(await readFile(path.join(repo.source, "shared.txt"), "utf8"), "tony's work\n");

  await writeFile(path.join(repo.source, "shared.txt"), "tony's work\nbuild 25\n");
  const resolved = await bringIn(repo, { conflictRecovery: recovery, reviewedConflictId: recovery.reviewId });
  assert.equal(resolved.status, "updated");
  assert.deepEqual(await parents(repo.source, "HEAD"), [repo.tonyCommit, repo.mainCommit]);
  assert.equal(await git(repo.source, ["show", "HEAD:shared.txt"]), "tony's work\nbuild 25");
  assert.equal(await git(repo.source, ["status", "--porcelain"]), "");
});

test("a person's unsaved edit of a conflicted file is never switched away by a stale review or a branch whose conflict went", async (t) => {
  const repo = await divergedRepository(t, { shared: true });
  let recovery;
  await assert.rejects(bringIn(repo), (error) => {
    recovery = error.details.conflictRecovery;
    return error.code === "vibe64_session_update_conflict";
  });
  const edit = "tony's work\nmy own edit, not saved\n";
  await writeFile(path.join(repo.source, "shared.txt"), edit);
  // main puts shared.txt back as it was, so bringing it in no longer conflicts.
  await writeFile(path.join(repo.seed, "shared.txt"), "initial\n");
  await git(repo.seed, ["commit", "-am", "Back to the original"]);
  await git(repo.seed, ["push", "origin", "main"]);
  for (const reviewedConflictId of ["another-review", recovery.reviewId]) {
    await assert.rejects(bringIn(repo, { conflictRecovery: recovery, reviewedConflictId }), (error) => {
      assert.equal(error.code, "vibe64_session_bring_in_save_first", reviewedConflictId);
      assert.deepEqual(error.details.unsavedPaths, ["shared.txt"]);
      return true;
    });
    assert.equal(await readFile(path.join(repo.source, "shared.txt"), "utf8"), edit, reviewedConflictId);
    assert.equal(await git(repo.source, ["rev-parse", "HEAD"]), repo.tonyCommit);
  }
});

test("a bring-in is refused, changing nothing, for unsaved work, a session behind its own branch, its own branch or a missing one", async (t) => {
  const repo = await divergedRepository(t);
  const refused = async (input, code, words) => {
    await assert.rejects(bringIn(repo, input), (error) => {
      assert.equal(error.code, code);
      assert.match(error.message, words);
      return true;
    });
    assert.equal(await git(repo.source, ["rev-parse", "HEAD"]), repo.tonyCommit);
  };
  await refused({ fromBranch: "tony" }, "vibe64_session_bring_in_branch_invalid", /saves to tony already/u);
  await refused({ fromBranch: "--upload-pack=x" }, "vibe64_session_bring_in_branch_invalid", /is not a branch name/u);
  await refused({ fromBranch: "nowhere" }, "vibe64_session_bring_in_branch_missing", /couldn't read branch nowhere/u);

  await writeFile(path.join(repo.source, "draft.txt"), "unsaved\n");
  await refused({}, "vibe64_session_bring_in_save_first", /Save this session's work first, then bring in main/u);
  await rm(path.join(repo.source, "draft.txt"));

  await git(repo.seed, ["checkout", "tony"]);
  await writeFile(path.join(repo.seed, "later.txt"), "later on tony\n");
  await git(repo.seed, ["add", "."]);
  await git(repo.seed, ["commit", "-m", "later on tony"]);
  await git(repo.seed, ["push", "origin", "tony"]);
  await refused({}, "vibe64_session_bring_in_update_first", /update it from tony first, then bring in main/u);
});

test("the update check of a session on tony counts the commits of main it lacks, none once main is brought in", async (t) => {
  const repo = await divergedRepository(t);
  const check = () => checkSessionUpdates({ project: repo.project, runCommand, session: repo.session });
  const before = await check();
  assert.deepEqual(before.mainBehind, { branch: "main", behind: 1 });
  assert.equal(before.updateAvailable, false, "main's commits are no Update of the session's own branch");
  assert.deepEqual(normalizeRepositoryUpdateCheck(before).mainBehind, { branch: "main", behind: 1 }, "the stored check keeps it");
  await bringIn(repo);
  assert.deepEqual((await check()).mainBehind, { branch: "main", behind: 0 });

  // A session saving to the project's own branch has no other to be behind.
  repo.project.repository.defaultBranch = "tony";
  assert.equal((await check()).mainBehind, undefined);
});

test("the update check still answers, without main's count, when main cannot be fetched for a reason other than a missing branch", async (t) => {
  const repo = await divergedRepository(t);
  // The fetch of main alone fails as an unreachable repository does; the session's own branch reads as usual.
  const mainUnreachable = async (request = {}) => request.command === "git" && request.args?.[0] === "fetch" &&
    request.args.some((arg) => String(arg).startsWith("+refs/heads/main:"))
    ? { code: "git_failed", ok: false, output: "", stderr: "fatal: unable to access 'https://example.test/r.git/': Could not resolve host: example.test\n", stdout: "" }
    : childCommandRunner(request);
  const check = await checkSessionUpdatesDirect({ project: repo.project, runCommand: mainUnreachable, session: repo.session });
  assert.equal(check.ok, true);
  assert.equal(check.behind, 0);
  assert.equal(check.updateAvailable, false);
  assert.equal(check.mainBehind, undefined);
});
