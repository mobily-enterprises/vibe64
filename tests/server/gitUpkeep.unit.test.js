import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { access, mkdir, open, realpath, rm, stat, symlink, utimes, writeFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { promisify } from "node:util";

import { clearStaleGitLocks, upkeepGitRepository } from "../../packages/vibe64-execution/src/server/gitUpkeep.js";
import {
  GIT_UPKEEP_HANG_MS,
  createRepositoryUpkeep,
  sessionUpkeepRepositories,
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
    const running = execFileAsync(request.command, request.args, { cwd: request.cwd, encoding: "utf8" });
    // As the managed runner does: Git can end before it reads its input (rev-parse reads none, and a refusal comes
    // first), and writing to it then fails with EPIPE; Git's own status is the result.
    running.child.stdin.on("error", (error) => {
      if (error.code !== "EPIPE") throw error;
    });
    running.child.stdin.end(request.input);
    const { stderr, stdout } = await running;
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

test("a session's upkeep covers its source, the canonical repository and its backups on managed Git, the mirror on GitHub", () => {
  const session = { metadata: { source_path: "/work/source" }, sessionId: "s1" };
  const project = (mode) => ({ canonicalRepositoryPath: "/repos/shop/canonical.git", githubMirrorPath: "/repos/shop/mirror.git",
    repository: { defaultBranch: "main", mode }, repositoryMode: mode, slug: "shop" });
  assert.deepEqual(sessionUpkeepRepositories(session, project("managed_git")),
    ["/work/source", "/repos/shop/canonical.git", "/repos/shop/backups.git"]);
  assert.deepEqual(sessionUpkeepRepositories(session, project("github")), ["/work/source", "/repos/shop/mirror.git"]);
  assert.deepEqual(sessionUpkeepRepositories(session, project("local_source")), ["/work/source"]);
});

// Two sessions' Saves reach the same repository (the project's canonical one, its backup or its mirror) at once: the
// shared `running` set lets one run at a time. The check and the claim were once apart, with a file check between them,
// so both passed the check and ran Git's upkeep in the same repository together.
test("two upkeeps reaching the same repository at once run in it one at a time", async () => {
  await withTemporaryRoot(async (root) => {
    const sourcePath = path.join(root, "source");
    await mkdir(sourcePath, { recursive: true });
    await git(sourcePath, ["init", "--initial-branch=main"]);
    await writeFile(path.join(sourcePath, "app.txt"), "one\n");
    await git(sourcePath, ["add", "app.txt"]);
    await git(sourcePath, ["-c", "maintenance.auto=false", "commit", "-m", "one"]);
    const running = new Set();
    let active = 0;
    let most = 0;
    const counting = async (request) => {
      active += 1;
      most = Math.max(most, active);
      try {
        return await runCommand(request);
      } finally {
        active -= 1;
      }
    };
    const upkeep = () => upkeepSessionRepositories({
      logger: { warn() {} },
      project: { repository: { defaultBranch: "main", mode: "local_source" }, repositoryMode: "local_source", slug: "shop" },
      running,
      runCommand: counting,
      session: { metadata: { source_path: sourcePath }, sessionId: "s1", sourcePath }
    });
    const runs = await Promise.all([upkeep(), upkeep()]);
    assert.deepEqual(runs.flat().map(result => result.repositoryPath), [sourcePath], "one upkeep ran there, the other left it to that one");
    assert.equal(most, 1, "no two Git commands ran in the repository at once");
    assert.deepEqual([...running], []);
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

const HOUR_MS = 60 * 60_000;
const DAY_MS = 24 * HOUR_MS;

async function age(file, ms) {
  const when = new Date(Date.now() - ms);
  await utimes(file, when, when);
}

function looseObject(sourcePath, id) {
  return path.join(sourcePath, ".git", "objects", id.slice(0, 2), id.slice(2));
}

/**
 * A small source with what Git's own gc would have removed and maintenance's geometric repack leaves: a killed repack's
 * partial pack, its `.tmp-<pid>-pack` files and ref snapshot (two hours old), one partial pack still being written, an
 * unreachable loose object three weeks old and one an hour old, and a reachable loose object three weeks old.
 */
async function sourceWithLeftovers(root) {
  const sourcePath = path.join(root, "source");
  await mkdir(sourcePath, { recursive: true });
  await git(sourcePath, ["init", "--initial-branch=main"]);
  await writeFile(path.join(sourcePath, "app.txt"), "kept\n");
  await git(sourcePath, ["add", "app.txt"]);
  await git(sourcePath, ["-c", "maintenance.auto=false", "commit", "-m", "one"]);
  const gitDir = path.join(sourcePath, ".git");
  const packRoot = path.join(gitDir, "objects", "pack");
  await mkdir(packRoot, { recursive: true });
  const old = [
    [path.join(packRoot, "tmp_pack_KmQ8Cx"), "partial pack\n"],
    [path.join(packRoot, ".tmp-4242-pack-0123abcd.pack"), "partial geometric pack\n"],
    [path.join(gitDir, "objects", "bitmap-ref-tips_jDkBpP"), "refs snapshot\n"]
  ];
  for (const [file, content] of old) {
    await writeFile(file, content);
    await age(file, 2 * HOUR_MS);
  }
  const writing = path.join(packRoot, "tmp_pack_Fresh1");
  await writeFile(writing, "being written\n");
  const reachable = looseObject(sourcePath, await git(sourcePath, ["rev-parse", "HEAD:app.txt"]));
  await age(reachable, 21 * DAY_MS);
  const hashed = async (content) => {
    const written = execFileAsync("git", ["hash-object", "-w", "--stdin"], { cwd: sourcePath, encoding: "utf8" });
    written.child.stdin.end(content);
    return looseObject(sourcePath, (await written).stdout.trim());
  };
  // Git counts loose objects' size in the disk blocks their files take, in whole KiB: big and incompressible, this one
  // takes several wherever its filesystem has stored it (a small file kept inline takes none).
  const expired = await hashed(`unreachable, past its grace\n${randomBytes(8192).toString("base64")}\n`);
  await age(expired, 21 * DAY_MS);
  const recent = await hashed("unreachable, within its grace\n");
  await age(recent, HOUR_MS);
  const leftovers = old.map(([file, content]) => ({ bytes: Buffer.byteLength(content), path: file }));
  return { expired, gitDir, old: leftovers, reachable, recent, sourcePath, writing };
}

test("upkeep removes a killed repack's leftovers and unreachable objects past their grace, and keeps the rest", async () => {
  await withTemporaryRoot(async (root) => {
    const source = await sourceWithLeftovers(root);
    const requests = [];
    const runGit = (args, options) => {
      requests.push(args);
      return runCommand({ args, command: "git", cwd: options.cwd });
    };

    const expiredBlocks = (await stat(source.expired)).blocks;
    const result = await upkeepGitRepository({ repositoryPath: source.sourcePath, runGit });

    assert.equal(result.maintenance, "ran");
    assert.equal(result.cleanup.holder, null);
    const byPath = (left, right) => left.path.localeCompare(right.path);
    assert.deepEqual([...result.cleanup.leftovers].sort(byPath), [...source.old].sort(byPath));
    for (const leftover of source.old) assert.equal(await exists(leftover.path), false, leftover.path);
    assert.equal(await exists(source.writing), true, "a partial pack still being written stays");
    assert.equal(await exists(source.expired), false, "an unreachable object past its grace is pruned");
    assert.equal(await exists(source.recent), true, "an unreachable object within its grace stays");
    assert.equal(await exists(source.reachable), true, "a reachable object stays, however old");
    assert.equal(result.cleanup.pruned.count, 1);
    // What prune freed is what the filesystem counted for the object, in whole KiB. A test machine's ZFS counts a file
    // written moments ago as one 512-byte block until it commits it, a few seconds later, so prune freed "0 bytes" of
    // it there (23 Dec 2026); the object's own blocks, read before upkeep, say which this run saw.
    assert.equal(result.cleanup.pruned.bytes % 1024, 0);
    if (expiredBlocks * 512 >= 2048) {
      assert.ok(result.cleanup.pruned.bytes > 0, `freed ${result.cleanup.pruned.bytes} bytes of an object in ${expiredBlocks} blocks`);
    }
    assert.ok(requests.some(args => args[0] === "prune" && args.includes("--expire=2.weeks.ago")));
    await git(source.sourcePath, ["fsck", "--no-progress", "--no-dangling"]);
    assert.equal(await git(source.sourcePath, ["show", "HEAD:app.txt"]), "kept");
  });
});

test("nothing is cleaned while a process holds the repository: a held lock, or a Git with its partial pack open", async (t) => {
  await withTemporaryRoot(async (root) => {
    const source = await sourceWithLeftovers(root);
    const requests = [];
    const runGit = (args, options) => {
      requests.push(args);
      return runCommand({ args, command: "git", cwd: options.cwd });
    };
    const holdOpen = async (file) => {
      const handle = await open(file, "a");
      const holding = spawn("sleep", ["600"], { stdio: ["ignore", handle.fd, "ignore"] });
      await handle.close();
      const ended = once(holding, "exit");
      t.after(() => holding.kill("SIGKILL"));
      return async () => {
        holding.kill("SIGKILL");
        await ended;
      };
    };
    const untouched = async () => {
      for (const leftover of source.old) assert.equal(await exists(leftover.path), true, leftover.path);
      assert.equal(await exists(source.expired), true);
      assert.equal(requests.some(args => args[0] === "prune"), false);
    };

    // A lock a live process holds: maintenance waits, and so does every cleaning.
    const lock = path.join(source.gitDir, "objects", "pack", "multi-pack-index.lock");
    await writeFile(lock, "");
    const releaseLock = await holdOpen(lock);
    const held = await upkeepGitRepository({ repositoryPath: source.sourcePath, runGit });
    assert.equal(held.maintenance, "held");
    await untouched();
    await releaseLock();
    await rm(lock);

    // No lock, but a process writing inside the Git folder: maintenance runs, nothing is removed.
    const releasePack = await holdOpen(source.old[0].path);
    const ran = await upkeepGitRepository({ repositoryPath: source.sourcePath, runGit });
    assert.equal(ran.maintenance, "ran");
    assert.ok(ran.cleanup.holder);
    assert.deepEqual(ran.cleanup.leftovers, []);
    await untouched();
    await releasePack();

    const cleaned = await upkeepGitRepository({ repositoryPath: source.sourcePath, runGit });
    assert.equal(cleaned.cleanup.leftovers.length, source.old.length);
    assert.equal(await exists(source.expired), false);
  });
});

/** One commit, a dead run's pack lock and gc.pid: what a link test needs, without growing packs. */
async function smallSource(root) {
  const sourcePath = path.join(root, "source");
  await mkdir(sourcePath, { recursive: true });
  await git(sourcePath, ["init", "--initial-branch=main"]);
  await writeFile(path.join(sourcePath, "app.txt"), "one\n");
  await git(sourcePath, ["add", "app.txt"]);
  await git(sourcePath, ["-c", "maintenance.auto=false", "commit", "-m", "one"]);
  const gitDir = path.join(sourcePath, ".git");
  const lock = path.join(gitDir, "objects", "pack", "multi-pack-index.lock");
  await mkdir(path.dirname(lock), { recursive: true });
  await writeFile(lock, "");
  await writeFile(path.join(gitDir, "gc.pid"), "999999999 elsewhere\n");
  return { gitDir, lock, sourcePath };
}

// A session can write its source's .git, and the upkeep runs as the editor: a link it plants there, or a .git file
// naming another repository, must never make the editor list or remove anything outside the repository's own Git folder.
for (const linked of [["objects", "pack"], ["objects"]]) {
  test(`upkeep refuses a source whose .git/${linked.join("/")} is a link, and removes nothing where it leads`, async () => {
    await withTemporaryRoot(async (root) => {
      const { gitDir, sourcePath } = await smallSource(root);
      const outside = path.join(root, "editor-state");
      const target = linked.length === 2 ? outside : path.join(root, "editor-objects");
      const lockFolder = linked.length === 2 ? outside : path.join(target, "pack");
      await mkdir(lockFolder, { recursive: true });
      const theirs = [path.join(lockFolder, "mutation.lock"), path.join(lockFolder, "tmp_theirs")];
      for (const file of theirs) {
        await writeFile(file, "theirs\n");
        await age(file, 2 * HOUR_MS);
      }
      if (linked.length === 1) {
        await writeFile(path.join(target, "bitmap-ref-tips_theirs"), "theirs\n");
        await age(path.join(target, "bitmap-ref-tips_theirs"), 2 * HOUR_MS);
        theirs.push(path.join(target, "bitmap-ref-tips_theirs"));
      }
      // The repository's own objects move aside, so Git still reads the repository through the link.
      const own = path.join(gitDir, ...linked);
      await rm(own, { force: true, recursive: true });
      await symlink(target, own);
      const runGit = (args, options) => runCommand({ args, command: "git", cwd: options.cwd });
      await assert.rejects(upkeepGitRepository({ repositoryPath: sourcePath, runGit }), { code: "vibe64_path_link" });
      for (const file of theirs) assert.equal(await exists(file), true, file);
    });
  });
}

test("upkeep refuses a source whose .git names another repository's Git folder, and leaves that one alone", async () => {
  await withTemporaryRoot(async (root) => {
    const other = await smallSource(path.join(root, "other"));
    const sourcePath = path.join(root, "session-source");
    await mkdir(sourcePath, { recursive: true });
    await writeFile(path.join(sourcePath, ".git"), `gitdir: ${other.gitDir}\n`);
    const requests = [];
    const runGit = (args, options) => {
      requests.push(args);
      return runCommand({ args, command: "git", cwd: options.cwd });
    };
    await assert.rejects(upkeepGitRepository({ repositoryPath: sourcePath, runGit }),
      { code: "vibe64_git_upkeep_foreign_git_folder" });
    assert.equal(await exists(other.lock), true);
    assert.equal(await exists(path.join(other.gitDir, "gc.pid")), true);
    // Only the read that names the folder ran there: no config written, no maintenance, no prune.
    assert.deepEqual(requests.map((args) => args[0]), ["rev-parse"]);
  });
});

// Data pass answers, 27 Dec 2026 (c109-F1): every update of the canonical repository backs its old value up as a ref in
// backups.git, and nothing removed one. Upkeep removes those nothing needs: a backup the branch still holds, and past
// each ref's newest 50, one older than 90 days; in as many Git commands at any number.
test("upkeep of the canonical backups removes those the branch holds and, past each ref's newest 50, those over 90 days", async () => {
  const now = Date.parse("2026-12-27T00:00:00.000Z");
  const DAY = 86_400_000;
  const stamp = (time) => new Date(time).toISOString().replace(/[-:]/gu, "").replace(/\.\d+Z$/u, "Z");
  const atSize = ({ old, recent, held: heldCount }) => withTemporaryRoot(async (root) => {
    const work = path.join(root, "work");
    await mkdir(work, { recursive: true });
    await git(work, ["init", "--initial-branch=main"]);
    const commit = (message) => git(work, ["-c", "maintenance.auto=false", "commit", "--allow-empty", "-m", message]);
    await commit("one");
    const held = await git(work, ["rev-parse", "HEAD"]);
    await commit("two");
    await git(work, ["checkout", "-b", "replaced", held]);
    await commit("replaced");
    const lost = await git(work, ["rev-parse", "HEAD"]);
    const canonicalPath = path.join(root, "canonical", "repository.git");
    const backupPath = path.join(root, "canonical", "backups.git");
    for (const bare of [canonicalPath, backupPath]) await git(root, ["init", "--bare", "--initial-branch=main", bare]);
    await git(work, ["push", "--quiet", canonicalPath, "main", "main:refs/heads/feature/x"]);
    await git(work, ["push", "--quiet", backupPath, "main:refs/heads/main", "replaced:refs/heads/replaced"]);
    const lines = [];
    const add = (subject, object, time) => lines.push(
      `create refs/vibe64/backups/${subject}/${stamp(time)}-${object}-${1000 + lines.length} ${object}`);
    for (let n = 0; n < old; n += 1) add("heads/main", lost, now - (100 + n) * DAY);
    for (let n = 0; n < recent; n += 1) add("heads/main", lost, now - (1 + n) * DAY);
    for (let n = 0; n < heldCount; n += 1) add("heads/main", held, now - (n % 2 ? 1 : 200) * DAY - n * 1000);
    for (let n = 0; n < 3; n += 1) add("heads/feature/x", lost, now - (300 + n) * DAY);
    lines.push("delete refs/heads/main", "delete refs/heads/replaced");
    const written = await runCommand({ args: ["--git-dir", backupPath, "update-ref", "--stdin"], command: "git", cwd: root,
      input: `${lines.join("\n")}\n` });
    assert.equal(written.ok, true, written.stderr);

    const requests = [];
    const results = await upkeepSessionRepositories({
      logger: { warn: (fields) => assert.fail(`upkeep warned: ${JSON.stringify(fields)}`) },
      now: () => now,
      project: { canonicalRepositoryPath: canonicalPath, repository: { defaultBranch: "main", mode: "managed_git" },
        repositoryMode: "managed_git", slug: "shop" },
      runCommand: (request) => {
        requests.push(request);
        return runCommand(request);
      },
      session: { metadata: {}, sessionId: "s1" }
    });
    const left = (await git(root, ["--git-dir", backupPath, "for-each-ref", "--format=%(refname:lstrip=3) %(objectname)",
      "refs/vibe64/backups/"])).split("\n").filter(Boolean).map((line) => {
      const [ref, object] = line.split(" ");
      const name = ref.slice(ref.lastIndexOf("/") + 1);
      return { ages: (now - Date.parse(name.slice(0, 15).replace(/^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})$/u,
        "$1-$2-$3T$4:$5:$6Z"))) / DAY, branch: ref.slice(0, ref.lastIndexOf("/")), object };
    });
    return { backups: results.find((result) => result.repositoryPath === backupPath)?.backups, held, left, lost,
      requests: requests.length };
  });

  const few = await atSize({ held: 2, old: 3, recent: 2 });
  assert.deepEqual(few.left.filter((backup) => backup.branch === "heads/main").map((backup) => backup.object),
    Array(5).fill(few.lost), "a few: every backup the branch does not hold is kept, being among its newest 50");
  assert.equal(few.left.filter((backup) => backup.branch === "heads/feature/x").length, 3, "another branch keeps its own");
  assert.deepEqual(few.backups, { kept: 8, removed: 2 });

  const many = await atSize({ held: 40, old: 300, recent: 20 });
  const main = many.left.filter((backup) => backup.branch === "heads/main");
  assert.equal(main.length, 50, "many: each ref keeps its newest 50");
  assert.ok(main.every((backup) => backup.object === many.lost), "none the branch still holds");
  assert.equal(main.filter((backup) => backup.ages < 90).length, 20, "every one under 90 days");
  assert.ok(Math.max(...main.map((backup) => backup.ages)) < 130, "and the newest of the older ones");
  assert.equal(many.left.filter((backup) => backup.branch === "heads/feature/x").length, 3);
  assert.deepEqual(many.backups, { kept: 53, removed: 310 });
  assert.equal(many.requests, few.requests, `as many Git commands at 363 backups as at 10 (${few.requests}, ${many.requests})`);
});
