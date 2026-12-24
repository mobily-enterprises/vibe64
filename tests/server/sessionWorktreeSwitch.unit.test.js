import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import test from "node:test";
import {
  switchSessionWorktree,
  WORKTREE_WRITTEN_CODE
} from "../../packages/vibe64-terminals/src/server/sessionWorktreeSwitch.js";

// The two-tree switch Save and Update use refuses, changing nothing, when a file the switch would change was written
// meanwhile, or a file Git does not track stands where the switch adds one: the AI's own write is never lost.

const exec = promisify(execFile);

function gitEnv(root) {
  return {
    PATH: process.env.PATH,
    HOME: root,
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_AUTHOR_NAME: "Switch Test",
    GIT_AUTHOR_EMAIL: "switch@example.test",
    GIT_COMMITTER_NAME: "Switch Test",
    GIT_COMMITTER_EMAIL: "switch@example.test"
  };
}

// A session whose files are the first commit's, and a second commit that changes `changed.txt` and adds `added.txt`.
async function fixture(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-worktree-switch-"));
  t.after(() => rm(root, { force: true, recursive: true }));
  const worktreePath = path.join(root, "source");
  await mkdir(worktreePath, { recursive: true });
  const env = gitEnv(root);
  const git = async (...args) => (await exec("git", args, { cwd: worktreePath, env })).stdout.trim();
  await git("init", "--initial-branch=main");
  await writeFile(path.join(worktreePath, "changed.txt"), "first\n");
  await writeFile(path.join(worktreePath, "untouched.txt"), "first\n");
  await git("add", ".");
  await git("commit", "-m", "first");
  const from = await git("rev-parse", "HEAD");
  await writeFile(path.join(worktreePath, "changed.txt"), "second\n");
  await writeFile(path.join(worktreePath, "added.txt"), "second\n");
  await git("add", ".");
  await git("commit", "-m", "second");
  const to = await git("rev-parse", "HEAD");
  // The session's files are those of the first commit again.
  await git("reset", "--hard", from);
  const runCommand = async request => {
    try {
      const running = exec(request.command, request.args, {
        cwd: request.cwd,
        env: { ...env, ...request.env },
        maxBuffer: 16 * 1024 * 1024
      });
      // Git reads the paths it is given on its input (check-ignore --stdin) until it ends.
      // It may stop without reading them, when it refuses first.
      running.child.stdin.on("error", () => {});
      running.child.stdin.end(request.input ?? "");
      const { stdout, stderr } = await running;
      return { ok: true, output: stdout, stdout, stderr };
    } catch (error) {
      return { ok: false, code: "git_failed", output: String(error.stdout || ""), stdout: String(error.stdout || ""), stderr: String(error.stderr || error.message) };
    }
  };
  const context = { worktreePath, mode: "github", sessionId: "session-1", remoteUrl: "https://example.test/repo.git" };
  const read = name => readFile(path.join(worktreePath, name), "utf8");
  return { context, from, git, read, root, runCommand, to, worktreePath };
}

test("the switch moves only the files that differ between the two trees and keeps any other file as the AI wrote it", async t => {
  const f = await fixture(t);
  await writeFile(path.join(f.worktreePath, "untouched.txt"), "written by the AI\n");
  await switchSessionWorktree(f.runCommand, f.context, f.from, f.to);
  assert.equal(await f.read("changed.txt"), "second\n");
  assert.equal(await f.read("added.txt"), "second\n");
  assert.equal(await f.read("untouched.txt"), "written by the AI\n");
});

test("the switch refuses, changing nothing, when a file it would change was written since the tree it moves from", async t => {
  const f = await fixture(t);
  await writeFile(path.join(f.worktreePath, "changed.txt"), "written by the AI\n");
  await assert.rejects(
    switchSessionWorktree(f.runCommand, f.context, f.from, f.to),
    error => error.status === 409
      && error.code === WORKTREE_WRITTEN_CODE
      && error.message === "Files changed while the session was being switched (changed.txt)."
      && JSON.stringify(error.changedPaths) === JSON.stringify(["changed.txt"])
  );
  assert.equal(await f.read("changed.txt"), "written by the AI\n");
  await assert.rejects(readFile(path.join(f.worktreePath, "added.txt")), { code: "ENOENT" });
});

test("the switch refuses to replace a file Git does not track where it adds one", async t => {
  const f = await fixture(t);
  await writeFile(path.join(f.worktreePath, "added.txt"), "the AI's own file\n");
  await assert.rejects(
    switchSessionWorktree(f.runCommand, f.context, f.from, f.to),
    error => error.code === WORKTREE_WRITTEN_CODE && JSON.stringify(error.changedPaths) === JSON.stringify(["added.txt"])
  );
  assert.equal(await f.read("added.txt"), "the AI's own file\n");
  assert.equal(await f.read("changed.txt"), "first\n");
});

test("the switch refuses a file that was deleted since the tree it moves from, when it would change that file", async t => {
  const f = await fixture(t);
  await rm(path.join(f.worktreePath, "changed.txt"));
  await assert.rejects(
    switchSessionWorktree(f.runCommand, f.context, f.from, f.to),
    error => error.code === WORKTREE_WRITTEN_CODE && JSON.stringify(error.changedPaths) === JSON.stringify(["changed.txt"])
  );
  await assert.rejects(readFile(path.join(f.worktreePath, "changed.txt")), { code: "ENOENT" });
});
