// The editor's own Git on a session's repository (Save's, Update's, a checkpoint's, a session source's, history's)
// runs none of the programs that repository's own files name: an AI in the session writes the repository's .git, so a
// hook or an fsmonitor it planted there would otherwise run as the editor's command, which holds what the session's own
// commands do not (Save's push credential in its environment). An AI's own Git (purpose codex) still runs the
// session's hooks, with only what the session's own commands hold.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { promisify } from "node:util";

import { createGitTurnCheckpointAsOneJob } from "../../packages/vibe64-execution/src/server/gitTurnCheckpoint.js";
import { runVibe64Command } from "../../packages/vibe64-execution/src/server/runVibe64Command.js";
import { saveCommand } from "../../packages/vibe64-terminals/src/server/sessionWorkCommands.js";

const execFileAsync = promisify(execFile);
// No person's or host's Git config: the planted repository's own config is the only one.
const NO_PERSON_GIT_CONFIG_ENV = Object.freeze({ GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" });
const PLANTED_HOOKS = ["pre-commit", "post-commit", "reference-transaction", "post-checkout", "post-index-change"];

async function git(cwd, args) {
  return (await execFileAsync("git", args, { cwd, env: { ...process.env, ...NO_PERSON_GIT_CONFIG_ENV } })).stdout.trim();
}

/**
 * A session's repository whose .git names programs that append their name to `marker`: every hook in its hooks folder
 * (`.git/hooks`, or a folder its core.hooksPath names) and its core.fsmonitor.
 */
async function plantedRepository(t, { hooksPath = false } = {}) {
  const root = await mkdtemp(path.join(os.tmpdir(), "v64-editor-git-"));
  t.after(() => rm(root, { force: true, recursive: true }));
  const source = path.join(root, "sessions", "active", "session-1", "source");
  const marker = path.join(root, "planted.log");
  await mkdir(source, { recursive: true });
  await git(source, ["init", "-q", "-b", "main"]);
  await git(source, ["config", "user.name", "Person"]);
  await git(source, ["config", "user.email", "person@example.invalid"]);
  await writeFile(path.join(source, "tracked.txt"), "one\n");
  await git(source, ["add", "tracked.txt"]);
  await git(source, ["commit", "-q", "-m", "Initial"]);
  const hooks = hooksPath ? path.join(source, ".git", "planted-hooks") : path.join(source, ".git", "hooks");
  await mkdir(hooks, { recursive: true });
  const program = async (file, name) => {
    await writeFile(file, `#!/bin/sh\necho ${name} >> '${marker}'\nexit 0\n`);
    await chmod(file, 0o755);
  };
  for (const name of PLANTED_HOOKS) await program(path.join(hooks, name), name);
  if (hooksPath) await git(source, ["config", "core.hooksPath", hooks]);
  const fsmonitor = path.join(source, ".git", "fsmonitor-program");
  await program(fsmonitor, "fsmonitor");
  await git(source, ["config", "core.fsmonitor", fsmonitor]);
  return { marker, source };
}

async function planted(marker) {
  return (await readFile(marker, "utf8").catch(() => "")).split("\n").filter(Boolean);
}

function editorGit(source, args, request = {}) {
  return runVibe64Command({
    actor: "daemon",
    allowedRoots: [source],
    args,
    command: "git",
    cwd: source,
    env: NO_PERSON_GIT_CONFIG_ENV,
    envPolicy: "session",
    gitSafeDirectories: [source],
    mode: "capture",
    project: { workspace: "localworkspace" },
    purpose: "source",
    runtimes: ["git"],
    userKey: "localuser",
    ...request
  });
}

for (const hooksPath of [false, true]) {
  const planting = hooksPath ? "a hooks folder its core.hooksPath names" : "its .git/hooks";
  test(`an AI's own Git runs the hooks planted in ${planting}, so the planting is real`, async (t) => {
    const { marker, source } = await plantedRepository(t, { hooksPath });
    const committed = await editorGit(source, ["commit", "-q", "--allow-empty", "-m", "AI"], { actor: "app", purpose: "codex" });
    assert.equal(committed.ok, true, committed.output);
    const ran = await planted(marker);
    for (const name of ["pre-commit", "post-commit", "reference-transaction"]) assert.ok(ran.includes(name), ran.join(","));
  });

  test(`the editor's own Git runs no hook planted in ${planting} and no fsmonitor its .git names`, async (t) => {
    const { marker, source } = await plantedRepository(t, { hooksPath });
    await writeFile(path.join(source, "tracked.txt"), "two\n");
    for (const args of [
      ["status", "--porcelain"],
      ["add", "tracked.txt"],
      ["commit", "-q", "-m", "Editor"],
      ["update-ref", "refs/vibe64/probe", "HEAD"],
      ["checkout", "-q", "-b", "vibe64/probe"]
    ]) {
      const result = await editorGit(source, args);
      assert.equal(result.ok, true, `git ${args.join(" ")}: ${result.output}`);
    }
    // Save's and Update's Git with the person's GitHub credential runs under the same purpose family.
    const github = await editorGit(source, ["status", "--porcelain"], { purpose: "github" });
    assert.equal(github.ok, true, github.output);
    assert.deepEqual(await planted(marker), []);
  });

  test(`a checkpoint's one job and Save's own child process run no program planted in ${planting}`, async (t) => {
    const { marker, source } = await plantedRepository(t, { hooksPath });
    await writeFile(path.join(source, "tracked.txt"), "checkpointed\n");
    const checkpoint = await createGitTurnCheckpointAsOneJob({
      outerTurnId: "turn-1",
      outcome: "completed",
      runCommand: (request) => runVibe64Command({ ...request, env: { ...request.env, ...NO_PERSON_GIT_CONFIG_ENV } }),
      sessionId: "session-1",
      timestamp: "2026-12-01T09:00:00.000Z",
      worktreePath: source
    });
    assert.equal(checkpoint.ok, true);
    assert.equal(await git(source, ["rev-parse", checkpoint.latestRef]), checkpoint.commit);

    // Save's operation runs in a child process of its own (sessionWorkOperationCommand.js), which starts every Git
    // with its own environment, as this child does.
    const child = [
      "const { execFileSync } = require('node:child_process');",
      "execFileSync('git', ['status', '--porcelain'], { env: process.env });",
      "execFileSync('git', ['commit', '-q', '--allow-empty', '-m', 'Save'], { env: process.env });",
      "execFileSync('git', ['update-ref', 'refs/vibe64/save-probe', 'HEAD'], { env: process.env });"
    ].join("\n");
    const context = { mode: "managed_git", remoteUrl: "", worktreePath: source };
    const saved = await saveCommand(runVibe64Command, context, "node", ["-e", child], {
      commandOptions: { runtimes: ["node26", "git"], userKey: "localuser" },
      env: NO_PERSON_GIT_CONFIG_ENV,
      project: { workspace: "localworkspace" }
    });
    assert.equal(saved.ok, true, saved.output);
    assert.deepEqual(await planted(marker), []);
  });
}
