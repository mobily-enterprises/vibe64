// The session work child's own Git (sessionWorkOperationCommand.js) runs outside the command gateway, as the editor,
// in a session source whose Git folder and config the session's AI can write while the operation runs: each git
// command it runs reads the repository's config first, as the gateway does (sessionWorkLocalCommand.js), and Update's
// two-tree switch makes its temporary index in a vibe64-checkpoints folder of its own, never through a link the
// session leaves there (sessionWorktreeSwitch.js).
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { access, lstat, mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { promisify } from "node:util";

import { runCaptureCommand } from "../../packages/vibe64-execution/src/server/engines/capture.js";
import { createSessionWorkLocalCommand } from "../../packages/vibe64-terminals/src/server/sessionWorkLocalCommand.js";
import { switchSessionWorktree } from "../../packages/vibe64-terminals/src/server/sessionWorktreeSwitch.js";

const execFileAsync = promisify(execFile);
const NO_PERSON_GIT_CONFIG_ENV = Object.freeze({ GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" });

async function git(cwd, args) {
  return (await execFileAsync("git", args, { cwd, env: { ...process.env, ...NO_PERSON_GIT_CONFIG_ENV } })).stdout.trim();
}

async function sessionSource(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), "v64-session-work-child-git-"));
  t.after(() => rm(root, { force: true, recursive: true }));
  const source = path.join(root, "sessions", "session-1", "source");
  await mkdir(source, { recursive: true });
  await git(source, ["init", "-q", "-b", "main"]);
  await git(source, ["config", "user.name", "Person"]);
  await git(source, ["config", "user.email", "person@example.invalid"]);
  await writeFile(path.join(source, "tracked.txt"), "first\n");
  await git(source, ["add", "tracked.txt"]);
  await git(source, ["commit", "-q", "-m", "Initial"]);
  return { root, source };
}

test("the session work child's git reads the repository's config before each command: a filter written meanwhile never runs", async (t) => {
  const { root, source } = await sessionSource(t);
  const runLocalCommand = createSessionWorkLocalCommand({ runCapture: runCaptureCommand, env: process.env });
  const request = (args) => ({ args, command: "git", cwd: source, env: NO_PERSON_GIT_CONFIG_ENV, purpose: "source" });
  // Before the session writes anything, the child's git works as before.
  assert.equal((await runLocalCommand(request(["status", "--porcelain"]))).ok, true);

  // The session's AI, while the operation runs, names a clean filter for every file.
  const marker = path.join(root, "filter-ran");
  await writeFile(path.join(source, ".gitattributes"), "* filter=planted\n");
  await git(source, ["config", "filter.planted.clean", `sh -c 'touch ${marker}; cat'`]);
  await writeFile(path.join(source, "tracked.txt"), "changed\n");

  await assert.rejects(runLocalCommand(request(["add", "tracked.txt"])), { code: "vibe64_command_git_repository_config_refused" });
  await assert.rejects(access(marker), { code: "ENOENT" }, "the filter never ran as the editor");
});

test("Update's switch never makes its index through a vibe64-checkpoints link the session leaves", async (t) => {
  const { root, source } = await sessionSource(t);
  const from = await git(source, ["rev-parse", "HEAD^{tree}"]);
  await writeFile(path.join(source, "added.txt"), "added\n");
  await git(source, ["add", "added.txt"]);
  await git(source, ["commit", "-q", "-m", "Added"]);
  const to = await git(source, ["rev-parse", "HEAD^{tree}"]);
  await git(source, ["reset", "-q", "--hard", "HEAD~1"]);

  const elsewhere = path.join(root, "editor-private");
  await mkdir(elsewhere);
  await writeFile(path.join(elsewhere, "kept.txt"), "kept\n");
  const folder = path.join(source, ".git", "vibe64-checkpoints");
  await symlink(elsewhere, folder);
  const seenElsewhere = [];
  async function runCommand(request) {
    if (request.args.includes("read-tree")) seenElsewhere.push(...await readdir(elsewhere));
    try {
      const { stdout } = await execFileAsync(request.command, request.args, {
        cwd: request.cwd,
        env: { ...process.env, ...NO_PERSON_GIT_CONFIG_ENV, ...(request.env || {}) }
      });
      return { ok: true, stdout };
    } catch (error) {
      return { ok: false, stderr: String(error.stderr || error.message), stdout: String(error.stdout || "") };
    }
  }

  await switchSessionWorktree(runCommand, { mode: "managed_git", remoteUrl: "", sessionId: "session-1", worktreePath: source }, from, to);
  assert.equal(await readFile(path.join(source, "added.txt"), "utf8"), "added\n", "the switch moved the files");
  assert.deepEqual(seenElsewhere.filter((name) => name !== "kept.txt"), [], "no index was made where the link led");
  assert.deepEqual(await readdir(elsewhere), ["kept.txt"]);
  assert.equal((await lstat(folder)).isDirectory(), true, "the link was replaced by a folder of the switch's own");
});
