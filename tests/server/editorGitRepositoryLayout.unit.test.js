// The editor's own Git on a session's source works only on the repository that folder holds itself: a `.git` file, a
// `.git` link, a `commondir` or a core.worktree the session writes would lead Save's, Update's or a checkpoint's Git,
// as the editor, to another repository's Git folder or another folder's files (gitRepositoryLayout.js). A work tree
// the editor makes itself (`git worktree add`) still works. A checkpoint's vibe64-checkpoints folder is used only as a
// folder of its own, never through a link the session leaves there (gitTurnCheckpoint.js).
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { lstat, mkdir, mkdtemp, readdir, readFile, rm, stat, symlink, utimes, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { promisify } from "node:util";

import * as gitConfigEnv from "../../packages/vibe64-execution/src/server/env/gitConfigEnv.js";
import {
  createGitTurnCheckpoint,
  createGitTurnCheckpointAsOneJob,
  writeGitWorktreeTree
} from "../../packages/vibe64-execution/src/server/gitTurnCheckpoint.js";
import { runVibe64Command } from "../../packages/vibe64-execution/src/server/runVibe64Command.js";

const execFileAsync = promisify(execFile);
const NO_PERSON_GIT_CONFIG_ENV = Object.freeze({ GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" });
const GATEWAY_REFUSED = "vibe64_command_git_repository_config_refused";
const CHECKPOINT_REFUSED = "vibe64_checkpoint_git_folder_refused";

async function git(cwd, args) {
  return (await execFileAsync("git", args, { cwd, env: { ...process.env, ...NO_PERSON_GIT_CONFIG_ENV } })).stdout.trim();
}

async function repository(folder) {
  await mkdir(folder, { recursive: true });
  await git(folder, ["init", "-q", "-b", "main"]);
  await git(folder, ["config", "user.name", "Person"]);
  await git(folder, ["config", "user.email", "person@example.invalid"]);
  await writeFile(path.join(folder, "tracked.txt"), `${path.basename(folder)}\n`);
  await git(folder, ["add", "tracked.txt"]);
  await git(folder, ["commit", "-q", "-m", "Initial"]);
  return folder;
}

/** A session's source and, beside it, a repository the editor can change and the session cannot. */
async function sourceAndOther(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), "v64-editor-git-layout-"));
  t.after(() => rm(root, { force: true, recursive: true }));
  return {
    other: await repository(path.join(root, "canonical")),
    root,
    source: await repository(path.join(root, "sessions", "session-1", "source"))
  };
}

function editorGit(cwd, args, request = {}) {
  return runVibe64Command({
    actor: "daemon",
    allowedRoots: [path.dirname(cwd)],
    args,
    command: "git",
    cwd,
    env: NO_PERSON_GIT_CONFIG_ENV,
    envPolicy: "session",
    gitSafeDirectories: [cwd],
    mode: "capture",
    project: { workspace: "localworkspace" },
    purpose: "source",
    runtimes: ["git"],
    userKey: "localuser",
    ...request
  });
}

// Each way the session's own files can send Git elsewhere, applied to its source.
const REDIRECTIONS = [
  ["a .git file naming another repository's Git folder", async ({ other, source }) => {
    await rm(path.join(source, ".git"), { force: true, recursive: true });
    await writeFile(path.join(source, ".git"), `gitdir: ${path.join(other, ".git")}\n`);
  }],
  ["a .git link to another repository's Git folder", async ({ other, source }) => {
    await rm(path.join(source, ".git"), { force: true, recursive: true });
    await symlink(path.join(other, ".git"), path.join(source, ".git"));
  }],
  ["a commondir naming another repository's Git folder", async ({ other, source }) => {
    await writeFile(path.join(source, ".git", "commondir"), `${path.join(other, ".git")}\n`);
  }],
  ["a .git file naming a work tree another folder registered", async ({ other, root, source }) => {
    await git(other, ["worktree", "add", "-q", "--detach", path.join(root, "registered"), "HEAD"]);
    await rm(path.join(source, ".git"), { force: true, recursive: true });
    await writeFile(path.join(source, ".git"), `gitdir: ${path.join(other, ".git", "worktrees", "registered")}\n`);
  }],
  ["a core.worktree naming another folder", async ({ other, source }) => {
    await git(source, ["config", "core.worktree", other]);
  }]
];

for (const [redirection, redirect] of REDIRECTIONS) {
  test(`the editor's own Git refuses a session source with ${redirection}, and changes nothing there`, async (t) => {
    const places = await sourceAndOther(t);
    const otherRefs = await git(places.other, ["for-each-ref"]);
    await redirect(places);
    for (const args of [["update-ref", "refs/heads/planted", "HEAD"], ["add", "-A"], ["status", "--porcelain"]]) {
      const result = await editorGit(places.source, args);
      assert.equal(result.code, GATEWAY_REFUSED, `git ${args.join(" ")}: ${result.code || "ran"} ${result.output || ""}`);
    }
    assert.equal(await git(places.other, ["for-each-ref"]), otherRefs);
  });
}

test("the editor's own Git still works in its own work trees, a bare repository and a repository it names", async (t) => {
  const { root, source } = await sourceAndOther(t);
  const worktree = path.join(root, "derived", "source");
  await mkdir(path.dirname(worktree));
  const added = await editorGit(source, ["worktree", "add", "--detach", worktree, "HEAD"], { allowedRoots: [root] });
  assert.equal(added.ok, true, added.output);
  await mkdir(path.join(worktree, "nested"));
  for (const cwd of [worktree, path.join(worktree, "nested")]) {
    const status = await editorGit(cwd, ["status", "--porcelain"], { allowedRoots: [root], gitSafeDirectories: [worktree] });
    assert.equal(status.ok, true, status.output);
  }
  // A tree written in it, as Save's derived work tree does.
  assert.match(await writeGitWorktreeTree({ runCommand: runVibe64Command, worktreePath: worktree }), /^[0-9a-f]{40,64}$/u);
  const bare = path.join(root, "bare.git");
  await git(root, ["clone", "-q", "--bare", source, bare]);
  const log = await editorGit(bare, ["log", "-1", "--format=%s"], { allowedRoots: [root], gitSafeDirectories: [bare] });
  assert.equal(log.ok, true, log.output);
  const named = await editorGit(source, ["--git-dir", path.join(bare), "log", "-1", "--format=%s"], { allowedRoots: [root] });
  assert.equal(named.ok, true, named.output);
  const sub = await editorGit(source, ["-C", "..", "-C", "source", "status", "--porcelain"]);
  assert.equal(sub.ok, true, sub.output);
});

const CHECKPOINT_ENTRY_POINTS = [
  ["in this process", (input) => createGitTurnCheckpoint({ ...input, runCommand: runVibe64Command }), GATEWAY_REFUSED],
  // The one job's own Git runs with no gateway in between: only the checkpoint's own read refuses it there.
  ["as one job", (input) => createGitTurnCheckpointAsOneJob({ ...input, runCommand: runVibe64Command }), CHECKPOINT_REFUSED]
];

const CHECKPOINT_INPUT = Object.freeze({
  outerTurnId: "turn-1",
  sessionId: "session-1",
  temporaryDiskReserveBytes: 0,
  timestamp: "2026-12-01T09:00:00.000Z"
});

for (const [entry, create, code] of CHECKPOINT_ENTRY_POINTS) {
  test(`a checkpoint refuses a session source whose .git names another repository's Git folder (${entry})`, async (t) => {
    const places = await sourceAndOther(t);
    await REDIRECTIONS[0][1](places);
    await assert.rejects(create({ ...CHECKPOINT_INPUT, worktreePath: places.source }), { code });
    assert.equal(await git(places.other, ["for-each-ref", "refs/vibe64"]), "");
    await assert.rejects(lstat(path.join(places.other, ".git", "vibe64-checkpoints")), { code: "ENOENT" });
  });

  test(`a checkpoint never follows a vibe64-checkpoints link the session leaves, and removes nothing where it leads (${entry})`, async (t) => {
    const { root, source } = await sourceAndOther(t);
    const elsewhere = path.join(root, "editor-private");
    const stale = path.join(elsewhere, ".tree-killed");
    await mkdir(stale, { recursive: true });
    await writeFile(path.join(stale, "kept.txt"), "kept\n");
    const killedAt = new Date(Date.now() - 60 * 60_000);
    await utimes(stale, killedAt, killedAt);
    const folder = path.join(source, ".git", "vibe64-checkpoints");
    await symlink(elsewhere, folder);
    await writeFile(path.join(source, "tracked.txt"), "turn\n");

    const result = await create({ ...CHECKPOINT_INPUT, worktreePath: source });
    assert.equal(result.created, true);
    assert.equal(await git(source, ["show", `${result.commit}:tracked.txt`]), "turn");
    assert.equal(await readFile(path.join(stale, "kept.txt"), "utf8"), "kept\n");
    assert.deepEqual(await readdir(elsewhere), [".tree-killed"]);
    const made = await lstat(folder);
    assert.equal(made.isDirectory(), true, "the link was replaced by a folder of the checkpoint's own");
    assert.equal((await stat(folder)).mode & 0o077, 0, "no other account may rename a tree in it");
  });
}

test("a repository's core.worktree is refused wherever Git reads its work tree, and an HTTPS-only command may name an ssh program", () => {
  assert.ok(gitConfigEnv.gitRepositoryConfigRefusalReason("core.worktree", "/elsewhere"));
  assert.ok(gitConfigEnv.gitRepositoryConfigRefusalReason("core.worktree", "/elsewhere", { localOnly: true }));
  for (const key of ["core.sshCommand", "core.gitProxy", "remote.origin.uploadpack", "remote.origin.receivepack"]) {
    assert.ok(gitConfigEnv.gitRepositoryConfigRefusalReason(key, "program"), key);
    assert.equal(gitConfigEnv.gitRepositoryConfigRefusalReason(key, "program", { httpsOnly: true }), "", key);
  }
  assert.ok(gitConfigEnv.gitRepositoryConfigRefusalReason("core.alternateRefsCommand", "program", { httpsOnly: true }));
});
