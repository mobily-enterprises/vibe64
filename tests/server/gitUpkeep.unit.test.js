import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { access, mkdir, open, realpath, rm, symlink, writeFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { promisify } from "node:util";

import { clearStaleGitLocks, upkeepGitRepository } from "../../packages/vibe64-execution/src/server/gitUpkeep.js";
import {
  GIT_UPKEEP_HANG_MS,
  createRepositoryUpkeep,
  upkeepSessionRepositories
} from "../../packages/vibe64-terminals/src/server/sessionRepositoryUpkeep.js";
import { createServiceShutdown } from "../../packages/vibe64-terminals/src/server/serviceShutdown.js";
import { createServiceState } from "../../packages/vibe64-terminals/src/server/serviceState.js";
import { MANY_PACKS, addPacks, packCount } from "./gitPackTestHelpers.js";
import { withTemporaryRoot } from "./vibe64TestHelpers.js";

// Git 2.54's automatic maintenance, started detached after a commit and ended by Vibe64 with the command that started
// it, left objects/pack/multi-pack-index.lock behind; every later run then wrote a whole-repository pack and failed on
// that lock before deleting the old ones, so each commit added a full pack (216 packs, 43 GB). Vibe64 now runs the
// upkeep itself: it removes such a lock only when no process is inside the repository, then runs maintenance in the
// foreground.
const execFileAsync = promisify(execFile);
const IDENTITY = { GIT_AUTHOR_EMAIL: "vibe64@example.test", GIT_AUTHOR_NAME: "Vibe64 Test",
  GIT_COMMITTER_EMAIL: "vibe64@example.test", GIT_COMMITTER_NAME: "Vibe64 Test" };
// Git's automatic maintenance in the foreground, as a command Vibe64 waits for would run it, so a test sees its end.
const FOREGROUND_MAINTENANCE = ["-c", "maintenance.autoDetach=false"];

async function git(cwd, args) {
  const { stdout } = await execFileAsync("git", args, { cwd, encoding: "utf8", env: { ...process.env, ...IDENTITY } });
  return stdout.trim();
}

async function runCommand(request) {
  try {
    const { stderr, stdout } = await execFileAsync(request.command, request.args, { cwd: request.cwd, encoding: "utf8" });
    return { ok: true, output: stdout, stderr, stdout };
  } catch (error) {
    return { code: "git_failed", ok: false, output: String(error.stderr || error.message), stderr: String(error.stderr || error.message), stdout: "" };
  }
}

const exists = file => access(file).then(() => true, () => false);

/** A session's source the way the defect left it: many packs, a multi-pack index, its lock and a gc.pid, no setting. */
async function grownSource(root) {
  const sourcePath = path.join(root, "source");
  await mkdir(sourcePath, { recursive: true });
  await git(sourcePath, ["init", "--initial-branch=main"]);
  await writeFile(path.join(sourcePath, "app.txt"), "one\n");
  await git(sourcePath, ["add", "app.txt"]);
  await git(sourcePath, ["-c", "maintenance.auto=false", "commit", "-m", "one"]);
  const tip = await addPacks(sourcePath);
  await git(sourcePath, ["multi-pack-index", "write"]);
  const gitDir = path.join(sourcePath, ".git");
  const lock = path.join(gitDir, "objects", "pack", "multi-pack-index.lock");
  await writeFile(lock, "");
  await writeFile(path.join(gitDir, "gc.pid"), "999999999 elsewhere\n");
  return { gitDir, lock, sourcePath, tip };
}

test("upkeep clears a dead maintenance run's lock and packs a repository that grew a pack per commit, losing nothing", async () => {
  await withTemporaryRoot(async (root) => {
    const { gitDir, lock, sourcePath, tip } = await grownSource(root);
    const before = await packCount(gitDir);
    assert.ok(before >= MANY_PACKS);
    // The defect itself: with the lock left, a commit's maintenance writes one more whole pack and deletes none.
    await writeFile(path.join(sourcePath, "app.txt"), "two\n");
    await git(sourcePath, [...FOREGROUND_MAINTENANCE, "commit", "-am", "two"]);
    assert.equal(await packCount(gitDir), before + 1);

    const requests = [];
    const results = await upkeepSessionRepositories({
      logger: { warn: (fields) => assert.fail(`upkeep warned: ${JSON.stringify(fields)}`) },
      project: { repository: { defaultBranch: "main", mode: "local_source" }, repositoryMode: "local_source", slug: "shop" },
      runCommand: (request) => {
        requests.push(request);
        return runCommand(request);
      },
      session: { metadata: { source_path: sourcePath }, sessionId: "s1", sourcePath }
    });

    assert.deepEqual(results.map(result => [result.repositoryPath, result.maintenance]), [[sourcePath, "ran"]]);
    assert.deepEqual(results[0].locks.removed.sort(), [path.join(gitDir, "gc.pid"), lock].sort());
    assert.equal(await exists(lock), false);
    assert.ok(await packCount(gitDir) <= 2, `packs left: ${await packCount(gitDir)}`);
    await git(sourcePath, ["fsck", "--no-progress", "--no-dangling"]);
    assert.equal(await git(sourcePath, ["rev-list", "--count", tip]), String(MANY_PACKS));
    assert.equal(await git(sourcePath, ["show", "HEAD:app.txt"]), "two");
    // The repository starts no maintenance of its own from now on.
    assert.equal(await git(sourcePath, ["config", "--local", "maintenance.auto"]), "false");
    // Each Git command was a finite job of the session that waits for it, bounded only against a hang.
    assert.ok(requests.some(request => request.args.includes("maintenance")));
    for (const request of requests) {
      assert.deepEqual([request.mode, request.execution.kind, request.execution.lifecycle, request.timeout],
        ["capture", "job", "finite", GIT_UPKEEP_HANG_MS]);
    }
  });
});

test("a lock a live process holds open stays, and maintenance waits for it", async (t) => {
  await withTemporaryRoot(async (root) => {
    const { gitDir, lock, sourcePath } = await grownSource(root);
    // A process with a file inside the Git folder open, as a Git that took the lock has it: its output is the lock.
    const lockFile = await open(lock, "a");
    const holding = spawn("sleep", ["600"], { stdio: ["ignore", lockFile.fd, "ignore"] });
    await lockFile.close();
    const ended = once(holding, "exit");
    t.after(() => holding.kill("SIGKILL"));
    const before = await packCount(gitDir);
    const requests = [];
    const runGit = (args, options) => {
      requests.push(args);
      return runCommand({ args, command: "git", cwd: options.cwd });
    };

    const held = await upkeepGitRepository({ repositoryPath: sourcePath, runGit });

    assert.equal(held.maintenance, "held");
    assert.equal(held.locks.holder.pid, holding.pid);
    assert.equal(await exists(lock), true);
    assert.equal(requests.some(args => args.includes("maintenance")), false, "no maintenance ran while the lock stays");
    assert.equal(await packCount(gitDir), before);

    holding.kill("SIGKILL");
    await ended;
    const ran = await upkeepGitRepository({ repositoryPath: sourcePath, runGit });
    assert.equal(ran.maintenance, "ran");
    assert.equal(await exists(lock), false);
  });
});

// A session's AI, its Preview and the helper waiting for its Save all work in the session's work tree: none is Git,
// and none holds Git's lock, so they never keep a dead run's lock in place.
test("a process that is not Git, working in the work tree, does not keep a dead run's lock", async (t) => {
  await withTemporaryRoot(async (root) => {
    const { lock, sourcePath } = await grownSource(root);
    const working = spawn("sleep", ["600"], { cwd: sourcePath, stdio: "ignore" });
    t.after(() => working.kill("SIGKILL"));
    const runGit = (args, options) => runCommand({ args, command: "git", cwd: options.cwd });

    const ran = await upkeepGitRepository({ repositoryPath: sourcePath, runGit });

    assert.equal(ran.maintenance, "ran");
    assert.equal(ran.locks.holder, null);
    assert.equal(await exists(lock), false);
  });
});

test("an open file inside the Git folder, or a Git process working in the repository, holds its locks", async () => {
  await withTemporaryRoot(async (temporaryRoot) => {
    // The process table's links name resolved paths.
    const root = await realpath(temporaryRoot);
    const worktree = path.join(root, "source");
    const gitDir = path.join(worktree, ".git");
    const lock = path.join(gitDir, "objects", "pack", "multi-pack-index.lock");
    await mkdir(path.dirname(lock), { recursive: true });
    const procRoot = path.join(root, "proc");
    const fakeProcess = async (pid, { cwd, fds = [], name }) => {
      await mkdir(path.join(procRoot, pid, "fd"), { recursive: true });
      await symlink(cwd, path.join(procRoot, pid, "cwd"));
      await writeFile(path.join(procRoot, pid, "comm"), `${name}\n`);
      await symlink(`/usr/bin/${name}`, path.join(procRoot, pid, "exe"));
      for (const [index, target] of fds.entries()) await symlink(target, path.join(procRoot, pid, "fd", String(index)));
    };
    await fakeProcess("10", { cwd: root, fds: [path.join(root, "elsewhere.log")], name: "node" });
    // Not Git, in the work tree, with a work tree file open: an AI, a Preview, an editor.
    await fakeProcess("11", { cwd: worktree, fds: [path.join(worktree, "src", "app.js")], name: "bash" });
    await fakeProcess("12", { cwd: gitDir, name: "vite" });
    await fakeProcess("20", { cwd: "/", fds: [`${lock} (deleted)`], name: "sleep" });
    await fakeProcess("30", { cwd: path.join(worktree, "src"), name: "git" });
    await mkdir(path.join(procRoot, "self"));

    await writeFile(lock, "");
    const byFile = await clearStaleGitLocks({ gitDir, procRoot, worktree });
    assert.deepEqual([byFile.holder.pid, byFile.left, byFile.removed], [20, [lock], []]);

    await rm(path.join(procRoot, "20"), { recursive: true });
    const byGit = await clearStaleGitLocks({ gitDir, procRoot, worktree });
    assert.deepEqual([byGit.holder.pid, byGit.left], [30, [lock]]);
    // A bare repository has no work tree: only its Git folder counts.
    assert.deepEqual((await clearStaleGitLocks({ gitDir, procRoot })).removed, [lock]);
    assert.equal(await exists(lock), false);

    await rm(path.join(procRoot, "30"), { recursive: true });
    await writeFile(lock, "");
    assert.deepEqual(await clearStaleGitLocks({ gitDir, procRoot, worktree }), { holder: null, left: [], removed: [lock] });
  });
});

// A planned restart or a release stops the server: it must never wait up to an hour for Git's upkeep. Its stop ends the
// running upkeep's Git; the lock that Git leaves is cleared by the next upkeep, since nothing else maintains.
test("the server's stop ends a running upkeep at once, and the next upkeep clears the lock it left", async (t) => {
  await withTemporaryRoot(async (root) => {
    const { gitDir, lock, sourcePath, tip } = await grownSource(root);
    await rm(lock);
    const state = createServiceState({ readClaudeAccountStatus: async () => ({ loggedIn: false }) });
    const shutdown = createServiceShutdown({
      state,
      assistantRouting: { async close() {} },
      mainConversations: { async close() {} },
      outputTarget: { async close() {} },
      projectServices: { async closeAll() {} },
      sessionAgent: { beginShutdown: () => ({ failed: [], ok: true }), invalidateRuntimes: async () => ({ ok: true }) },
      sessionConversations: { async close() {} },
      sessionNaming: { async close() {} }
    });
    const maintaining = Promise.withResolvers();
    const stuck = Promise.withResolvers();
    t.after(() => stuck.resolve({ ok: false, stderr: "the test ended" }));
    // A Git maintenance that takes its lock and runs until it is stopped.
    const slowGit = async (request) => {
      if (!request.args.includes("maintenance")) return runCommand(request);
      await writeFile(lock, "");
      maintaining.resolve();
      if (!request.signal) return stuck.promise;
      if (!request.signal.aborted) await once(request.signal, "abort");
      return { code: "vibe64_command_cancelled", ok: false, stderr: "stopped" };
    };
    const upkeep = createRepositoryUpkeep({ logger: { warn() {} }, state });
    const project = { repository: { defaultBranch: "main", mode: "local_source" }, repositoryMode: "local_source" };
    const session = { metadata: { source_path: sourcePath }, sessionId: "s1", sourcePath };
    upkeep.start("s1", async () => ({ project, runCommand: slowGit, session }));
    await maintaining.promise;

    let bound;
    const closed = await Promise.race([
      shutdown.close().then(() => "closed"),
      new Promise((resolve) => { bound = setTimeout(resolve, 5_000, "still waiting for upkeep"); })
    ]).finally(() => clearTimeout(bound));
    assert.equal(closed, "closed");
    assert.equal(await exists(lock), true, "the stopped Git left its lock");

    const next = createRepositoryUpkeep({ logger: { warn: (fields) => assert.fail(JSON.stringify(fields)) },
      state: createServiceState({ readClaudeAccountStatus: async () => ({ loggedIn: false }) }) });
    const [result] = await next.start("s1", async () => ({ project, runCommand, session }));
    assert.deepEqual([result.maintenance, result.locks.removed], ["ran", [lock]]);
    assert.ok(await packCount(gitDir) <= 2);
    await git(sourcePath, ["fsck", "--no-progress", "--no-dangling"]);
    assert.equal(await git(sourcePath, ["rev-list", "--count", tip]), String(MANY_PACKS));
  });
});
