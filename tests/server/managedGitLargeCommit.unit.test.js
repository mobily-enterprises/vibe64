// What the managed Git command costs the editor for a commit, by the size of the source it runs in: a 2-file
// `git add` and `git commit` in a source of 600 files and in one of 6,000, in the source itself, through -C, in a
// connected copy, from a linked worktree the source made in the session's temporary folder and from a borrowed work
// tree there (a .git file leading to the source's Git folder, which stays refused), idle and on a loaded event loop.
// The editor's part (placing the command, the identity its commits take) must cost the same at both sizes: only Git's
// own work may grow with the source.

import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";

import { VIBE64_RUNTIME_NAMESPACE_ENV } from "@local/studio-terminal-core/server/studioRuntimeIdentity";
import { sessionTempPath } from "@local/vibe64-core/server/sessionSourcePath";
import { runVibe64Command } from "../../packages/vibe64-execution/src/server/runVibe64Command.js";
import { prepareCodexGitCommand } from "@local/vibe64-terminals/server/codexGitCommand";
import {
  agentShellEnv, runProcessWithInput, serviceForSession, sessionSource, withEditorTemp
} from "./codexGitCommandFixtures.js";
import { withTemporaryRoot } from "./vibe64TestHelpers.js";

process.env[VIBE64_RUNTIME_NAMESPACE_ENV] = "unit-owner";

const SIZES = Object.freeze([600, 6000]);
const PLAIN_GIT_ENV = Object.freeze({
  GIT_AUTHOR_EMAIL: "fixture@example.invalid", GIT_AUTHOR_NAME: "Fixture", GIT_COMMITTER_EMAIL: "fixture@example.invalid",
  GIT_COMMITTER_NAME: "Fixture", GIT_CONFIG_NOSYSTEM: "1", PATH: process.env.PATH
});

async function plainGit(cwd, args, home) {
  const result = await runProcessWithInput("git", args, { cwd, env: { ...PLAIN_GIT_ENV, HOME: home } });
  assert.equal(result.exitCode, 0, `git ${args.join(" ")}: ${result.stderr}`);
  return result.stdout;
}

// A repository of `files` committed files in 100 folders, two of them then changed.
async function repositoryOf(folder, files, home) {
  await mkdir(folder, { recursive: true });
  for (let index = 0; index < files; index += 1) {
    const directory = path.join(folder, `d${index % 100}`);
    if (index < 100) await mkdir(directory, { recursive: true });
    await writeFile(path.join(directory, `f${index}.txt`), `file ${index}\n`);
  }
  await plainGit(folder, ["init", "--quiet", "-b", "main"], home);
  await plainGit(folder, ["add", "-A"], home);
  await plainGit(folder, ["commit", "--quiet", "-m", "start"], home);
  await writeFile(path.join(folder, "d0", "f0.txt"), "changed 0\n");
  await writeFile(path.join(folder, "d1", "f1.txt"), "changed 1\n");
}

// Blocks the event loop for `busyMs` out of every `periodMs`, as a busy editor's other work does.
function loadEventLoop({ busyMs = 15, periodMs = 20 } = {}) {
  const timer = setInterval(() => {
    const until = performance.now() + busyMs;
    while (performance.now() < until) { /* busy */ }
  }, periodMs);
  return () => clearInterval(timer);
}

/**
 * One session over a source and a connected copy of `files` files each, with a linked worktree of the source and a work
 * tree borrowing the source's Git folder in its temporary folder; `measure(form)` runs one command form through the service and answers its time, gateway runs and result.
 */
async function sessionOf(root, editorTemp, files) {
  const session = sessionSource(root, `commit-${files}`);
  const source = session.metadata.source_path;
  const copy = path.join(path.dirname(source), "connected", "library");
  const temp = sessionTempPath(source);
  await repositoryOf(source, files, root);
  await repositoryOf(copy, files, root);
  const commit = (await plainGit(source, ["rev-parse", "HEAD"], root)).trim();
  session.metadata.connected_copies = JSON.stringify({
    library: { repository: "acme/library", branch: "main", path: copy, baseCommit: commit, canonicalCommit: commit }
  });
  await mkdir(temp, { mode: 0o770 });
  const worktree = path.join(temp, "linked");
  await plainGit(source, ["worktree", "add", "--quiet", worktree], root);
  await writeFile(path.join(worktree, "d0", "f0.txt"), "worktree 0\n");
  const borrowed = path.join(temp, "borrowed");
  await mkdir(path.join(borrowed, "d0"), { recursive: true });
  await writeFile(path.join(borrowed, ".git"), `gitdir: ${path.join(source, ".git")}\n`);
  await writeFile(path.join(borrowed, "d0", "f0.txt"), "borrowed 0\n");
  const runs = [];
  const service = serviceForSession(session, {
    env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1", HOME: root, VIBE64_GITHUB_ACCOUNT_MODE: "local" },
    runGatewayCommand: async (request) => {
      const started = performance.now();
      const result = await runVibe64Command(request);
      runs.push({ args: request.args, ms: Math.round(performance.now() - started) });
      return result;
    }
  });
  const twoFiles = ["d0/f0.txt", "d1/f1.txt"];
  const forms = {
    "add in source": { args: ["add", ...twoFiles], cwd: source },
    "commit in source": { args: ["commit", "-m", "two files"], cwd: source },
    "add with -C": { args: ["-C", source, "add", ...twoFiles], cwd: source },
    "add in copy": { args: ["add", ...twoFiles], cwd: copy },
    "add in a linked worktree": { args: ["add", "d0/f0.txt"], cwd: worktree },
    "add from a borrowed work tree": { args: ["add", "d0/f0.txt"], cwd: borrowed },
    "status in temp reading the source": { args: ["-C", source, "status", "--short"], cwd: temp }
  };
  async function measure(name) {
    const form = forms[name];
    runs.length = 0;
    const started = performance.now();
    const result = await service.run({ args: form.args, command: "git", cwd: form.cwd, env: { HOME: root }, runsLocally: true, sessionId: session.sessionId });
    return { ms: Math.round(performance.now() - started), result, runs: runs.map((run) => ({ ...run })) };
  }
  return { forms, measure };
}

test("a 2-file add and commit cost the editor the same in a source of 600 files and in one of 6,000, idle and on a loaded event loop", async (t) => {
  await withEditorTemp(async (editorTemp) => {
    await withTemporaryRoot(async (root) => {
      const measured = {};
      for (const files of SIZES) {
        const session = await sessionOf(path.join(root, `s${files}`), editorTemp, files);
        for (const name of Object.keys(session.forms)) {
          // The identity answer and the caches are warm after the first call, as in a session's work.
          await session.measure(name);
          const idle = await session.measure(name);
          const stopLoad = loadEventLoop();
          let loaded;
          try {
            loaded = await session.measure(name);
          } finally {
            stopLoad();
          }
          measured[`${name} @${files}`] = { idle, loaded };
          t.diagnostic(`MEASURE ${name} files=${files} idleMs=${idle.ms} loadedMs=${loaded.ms} ok=${idle.result.ok} ` +
            `code=${idle.result.code || ""} gateway=${JSON.stringify(idle.runs)}`);
        }
      }
      for (const name of ["add in source", "commit in source", "add with -C", "add in copy", "add in a linked worktree",
        "status in temp reading the source"]) {
        const [small, large] = SIZES.map((files) => measured[`${name} @${files}`]);
        assert.equal(small.idle.result.ok, true, `${name}: ${small.idle.result.error}`);
        assert.equal(large.idle.result.ok, true, `${name}: ${large.idle.result.error}`);
        assert.deepEqual(large.idle.runs.map((run) => run.args), small.idle.runs.map((run) => run.args),
          `${name}: the editor runs the same Git at both sizes`);
      }
      const borrowed = SIZES.map((files) => measured[`add from a borrowed work tree @${files}`]);
      for (const { idle } of borrowed) assert.equal(idle.result.code, "vibe64_codex_git_command_place_mixed");
      assert.deepEqual(borrowed[1].idle.runs.map((run) => run.args), borrowed[0].idle.runs.map((run) => run.args));
    });
  });
});

test("a 980-file commit through the session's git wrapper finishes and reports its outcome, the editor running no Git for it", async () => {
  await withTemporaryRoot(async (root) => {
    const session = sessionSource(root, "commit-980");
    const source = session.metadata.source_path;
    await repositoryOf(source, 2, root);
    for (let index = 0; index < 980; index += 1) {
      const directory = path.join(source, "added", `d${index % 20}`);
      if (index < 20) await mkdir(directory, { recursive: true });
      await writeFile(path.join(directory, `n${index}.txt`), `new ${index}\n`);
    }
    const gatewayRuns = [];
    const service = serviceForSession(session, {
      env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1", HOME: root, VIBE64_GITHUB_ACCOUNT_MODE: "local" },
      runGatewayCommand: async (request) => {
        gatewayRuns.push(request.args);
        return runVibe64Command(request);
      }
    });
    const prepared = await prepareCodexGitCommand({
      commandService: service,
      env: { VIBE64_CODEX_ATTACHMENTS_ROOT: path.join(root, "attachments") },
      sessionId: session.sessionId,
      stateRoot: root
    });
    await prepared.gitClient;
    const git = (args) => runProcessWithInput(path.join(prepared.hostWrapperDir, "git"), args, {
      cwd: source,
      env: { ...agentShellEnv(), ...prepared.env, ...PLAIN_GIT_ENV, HOME: root }
    });
    const added = await git(["add", "added"]);
    assert.equal(added.exitCode, 0, added.stderr);
    const committed = await git(["commit", "--quiet", "-m", "980 files"]);
    assert.equal(committed.exitCode, 0, committed.stderr);
    const changed = await plainGit(source, ["show", "--name-only", "--format=", "HEAD"], root);
    assert.equal(changed.trim().split("\n").length, 980);
    assert.deepEqual(gatewayRuns, [], "the editor ran no Git of its own for them");
  });
});
