import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { promisify } from "node:util";

import {
  boundedReviewDiff,
  isGitObjectId,
  treeWithDerivedArtifactsFromCommit
} from "../../packages/vibe64-terminals/src/server/sessionWorkGit.js";

const execFileAsync = promisify(execFile);
// The Git these tests run reads no configuration of the machine and only the repository's own settings.
const GIT_ENV = Object.freeze({
  PATH: process.env.PATH,
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_AUTHOR_NAME: "Vibe64 Test",
  GIT_AUTHOR_EMAIL: "vibe64@example.test",
  GIT_COMMITTER_NAME: "Vibe64 Test",
  GIT_COMMITTER_EMAIL: "vibe64@example.test"
});

test("session work accepts only full SHA-1 or SHA-256 object ids", () => {
  assert.equal(isGitObjectId("a".repeat(40)), true);
  assert.equal(isGitObjectId("b".repeat(64)), true);
  for (const length of [39, 41, 52, 63, 65]) assert.equal(isGitObjectId("c".repeat(length)), false, String(length));
  assert.equal(isGitObjectId("A".repeat(40)), false);
  assert.equal(isGitObjectId(undefined), false);
});

test("review diffs share one character bound", () => {
  assert.deepEqual(boundedReviewDiff("small"), { content: "small", truncated: false });
  const large = boundedReviewDiff("x".repeat(100_001));
  assert.equal(large.content.length, 100_000);
  assert.equal(large.truncated, true);
});

// Data pass, 26 Dec 2026: Save gives each pass record it keeps the saved version's derived artifacts, and Update its
// trees, through one temporary index; each derived path cost two Git commands of its own, so a Save of 30 records
// started two per path for each of them. The commands are now as many for 20 paths as for one.
test("derived artifacts are laid on a tree with as many Git commands for 20 paths as for one", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-derived-tree-"));
  t.after(() => rm(root, { force: true, recursive: true }));
  const worktreePath = path.join(root, "source");
  await mkdir(path.join(worktreePath, ".genesis"), { recursive: true });
  const git = async (...args) => (await execFileAsync("git", args, { cwd: worktreePath, env: GIT_ENV })).stdout.trim();
  await git("init", "-q", "--initial-branch=main");
  const derived = Array.from({ length: 20 }, (_, index) => `.genesis/derived-${String(index).padStart(2, "0")}.json`);
  // The saved version: every derived file but the last, which it does not have.
  await writeFile(path.join(worktreePath, "app.txt"), "saved\n");
  for (const file of derived.slice(0, -1)) await writeFile(path.join(worktreePath, file), `saved ${file}\n`);
  await git("add", "-A");
  await git("commit", "-q", "-m", "saved");
  const sourceCommit = await git("rev-parse", "HEAD");
  // The record's tree: its own work, and every derived file as the session left it.
  await writeFile(path.join(worktreePath, "app.txt"), "record\n");
  for (const file of derived) await writeFile(path.join(worktreePath, file), `record ${file}\n`);
  await git("add", "-A");
  await git("commit", "-q", "-m", "record");
  const tree = await git("rev-parse", "HEAD^{tree}");

  const context = { mode: "github", remoteUrl: "", sessionId: "s1", worktreePath };
  const laid = async (paths) => {
    let commands = 0;
    // Starts each command as the session work child would, its input written to it.
    const runCommand = (request) => new Promise((resolve) => {
      commands += 1;
      const child = spawn(request.command, request.args, { cwd: request.cwd, env: { ...GIT_ENV, ...request.env } });
      let stdout = "";
      let stderr = "";
      child.stdout.setEncoding("utf8").on("data", (chunk) => { stdout += chunk; });
      child.stderr.setEncoding("utf8").on("data", (chunk) => { stderr += chunk; });
      child.once("error", (error) => resolve({ ok: false, stdout, stderr: error.message, output: stdout }));
      child.once("close", (code) => resolve({ ok: code === 0, stdout, stderr, output: stdout }));
      child.stdin.end(request.input ?? "");
    });
    const result = await treeWithDerivedArtifactsFromCommit(runCommand, context, {
      derivedArtifactPaths: paths, project: {}, sourceCommit, tree
    });
    return { commands, tree: result };
  };
  const one = await laid(derived.slice(0, 1));
  const twenty = await laid(derived);
  t.diagnostic(`Git commands: ${one.commands} for 1 path, ${twenty.commands} for 20`);
  assert.equal(twenty.commands, one.commands, "20 derived paths take no more Git commands than one");

  // The tree keeps its own work and takes each derived file as the saved version has it, without one it lacks.
  const entries = Object.fromEntries((await git("ls-tree", "-r", twenty.tree)).split("\n").map((line) => {
    const [, , object, file] = line.split(/\s+/u);
    return [file, object];
  }));
  const saved = Object.fromEntries((await git("ls-tree", "-r", sourceCommit)).split("\n").map((line) => {
    const [, , object, file] = line.split(/\s+/u);
    return [file, object];
  }));
  assert.equal(entries["app.txt"], await git("rev-parse", `${tree}:app.txt`));
  for (const file of derived.slice(0, -1)) assert.equal(entries[file], saved[file], file);
  assert.equal(entries[derived.at(-1)], undefined, "a derived file the saved version lacks is left out");
  assert.equal(await git("rev-parse", `${one.tree}:${derived[0]}`), saved[derived[0]]);
  assert.equal(await git("rev-parse", `${one.tree}:${derived[1]}`), await git("rev-parse", `${tree}:${derived[1]}`));
});
