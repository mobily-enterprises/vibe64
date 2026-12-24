// The AI's Git in the session's temporary folder: where it runs, what it reads and refuses, and which Git config it takes.

import assert from "node:assert/strict";
import {
  mkdir,
  readFile,
  realpath,
  rm,
  stat,
  symlink,
  utimes,
  writeFile
} from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { VIBE64_RUNTIME_NAMESPACE_ENV } from "@local/studio-terminal-core/server/studioRuntimeIdentity";
import { sessionTempPath } from "@local/vibe64-core/server/sessionSourcePath";
import { withTemporaryRoot } from "./vibe64TestHelpers.js";
import {
  githubSession,
  runNodeProgramBounded,
  runProcessWithInput,
  serviceForSession,
  temporaryFolderFixture,
  withEditorTemp
} from "./codexGitCommandFixtures.js";

process.env[VIBE64_RUNTIME_NAMESPACE_ENV] = "unit-owner";

// Node's async execFile and spawn leave a child's stdin an open pipe nobody writes: a test fixture's `git init` hung
// for ever while the wrapper read all stdin before sending the command.
test("a program in the session runs Git through promisified async execFile, stdin left open, and it finishes", async () => {
  await withTemporaryRoot(async (root) => withEditorTemp(async (editorTemp) => {
    const { baseEnv, prepared, source, temp } = await temporaryFolderFixture(root, editorTemp);
    const program = [
      "import { execFile } from \"node:child_process\";",
      "import { promisify } from \"node:util\";",
      "const { stdout } = await promisify(execFile)(\"git\", [\"init\", process.argv[1]]);",
      "process.stdout.write(stdout);"
    ].join("\n");
    const repository = path.join(temp, "fixture-repository");
    const env = { ...baseEnv, ...prepared.env, PATH: `${prepared.hostWrapperDir}${path.delimiter}${baseEnv.PATH}` };
    for (const cwd of [source, temp]) {
      const result = await runNodeProgramBounded(program, [repository], { cwd, env, limitMs: 15_000 });
      assert.equal(result.timedOut, false, `git init from ${cwd} hung on its open stdin`);
      assert.equal(result.exitCode, 0, result.stderr);
      assert.match(result.stdout, /Git repository in /u);
      assert.equal((await stat(path.join(repository, ".git"))).isDirectory(), true);
    }
  }));
});

test("the AI's Git runs plain local Git in the session's temporary folder and reads the source and its copies from there", async () => {
  await withTemporaryRoot(async (root) => withEditorTemp(async (editorTemp) => {
    const fixture = await temporaryFolderFixture(root, editorTemp, { identity: {
      GIT_AUTHOR_NAME: "Throwaway Tester", GIT_AUTHOR_EMAIL: "throwaway@example.invalid",
      GIT_COMMITTER_NAME: "Throwaway Tester", GIT_COMMITTER_EMAIL: "throwaway@example.invalid"
    } });
    const { calls, copy, git, source, temp } = fixture;
    const ok = async (args, options) => {
      const result = await git(args, options);
      assert.equal(result.exitCode, 0, `git ${args.join(" ")}: ${result.stderr}`);
      return result.stdout.trim();
    };

    await ok(["init", "--bare", "--quiet", "-b", "main", "remote.git"]);
    await ok(["clone", "--quiet", "remote.git", "work"]);
    const work = path.join(temp, "work");
    await ok(["commit", "--quiet", "--allow-empty", "-m", "first"], { cwd: work });
    assert.equal(await ok(["log", "--format=%an <%ae> %s"], { cwd: work }), "Throwaway Tester <throwaway@example.invalid> first");
    await ok(["push", "--quiet", "origin", "HEAD:main"], { cwd: work });
    assert.equal(await ok(["--git-dir=remote.git", "log", "--format=%s", "main"]), "first");
    // A test makes its repository below TMPDIR from the source, too.
    await ok(["-C", work, "commit", "--quiet", "--allow-empty", "-m", "second"], { cwd: source });
    assert.equal(await ok(["-C", work, "rev-list", "--count", "HEAD"], { cwd: source }), "2");

    // From the temporary folder Git reads the session's source and its copies.
    assert.equal(await ok(["-C", source, "rev-parse", "--show-toplevel"]), await realpath(source));
    assert.equal(await ok(["-c", `safe.directory=${copy}`, "-C", copy, "rev-parse", "--show-toplevel"]), await realpath(copy));
    await ok(["clone", "--quiet", source, "source-copy"]);
    assert.equal(await ok(["-C", "source-copy", "log", "--format=%s"]), "source");

    const plainRuns = calls.filter((request) => request.gitTransport === "anonymous");
    assert.ok(plainRuns.length > 0);
    for (const request of plainRuns) {
      assert.equal(request.gitIdentity, "none");
      assert.equal(request.gitAuthToken, undefined);
      assert.equal(request.userKey, undefined);
      assert.equal(request.session.metadata, undefined);
    }
  }));
});

test("the AI's Git refuses repositories outside the session, whatever -C, --git-dir, GIT_DIR, a link or a .git file names", async () => {
  await withTemporaryRoot(async (root) => withEditorTemp(async (editorTemp) => {
    const fixture = await temporaryFolderFixture(root, editorTemp);
    const { calls, copy, git, otherSource, plain, sharedTemp, source, temp } = fixture;
    const otherHead = (await runProcessWithInput("git", ["rev-parse", "HEAD"], { cwd: otherSource, env: plain })).stdout;
    const refused = async (args, code, { cwd = temp, env = {} } = {}) => {
      const before = calls.length;
      const result = await git(args, { cwd, env });
      assert.notEqual(result.exitCode, 0, `git ${args.join(" ")} ran`);
      assert.match(result.stderr, new RegExp(`${code}:`, "u"), `git ${args.join(" ")}: ${result.stderr}`);
      assert.ok(calls.slice(before).every((request) => request.args.includes("--path-format=absolute") ||
        request.args.at(-2) === "remote" || request.args.at(-2) === "--get-regexp"), `git ${args.join(" ")} reached the gateway`);
      return result.stderr;
    };

    const message = await refused(["-C", otherSource, "status"], "vibe64_codex_git_command_place_invalid");
    assert.ok(message.includes(`Make throwaway repositories in ${temp}, this session's temporary folder (its TMPDIR).`), message);
    await refused(["-C", otherSource, "commit", "--allow-empty", "-m", "x"], "vibe64_codex_git_command_place_invalid", { cwd: source });
    await refused(["init", path.join(sharedTemp, "x")], "vibe64_codex_git_command_place_invalid");
    await refused(["-C", sharedTemp, "init", "x"], "vibe64_codex_git_command_place_invalid", { cwd: source });
    await refused(["clone", otherSource, "stolen"], "vibe64_codex_git_command_place_invalid");
    await refused([`--git-dir=${otherSource}/.git`, "log"], "vibe64_codex_git_command_place_invalid");
    await refused(["--work-tree", otherSource, "status"], "vibe64_codex_git_command_place_invalid", { cwd: source });
    await refused(["log"], "vibe64_codex_git_command_place_invalid", { env: { GIT_DIR: `${otherSource}/.git` } });
    await refused(["status"], "vibe64_codex_git_command_place_invalid", { cwd: source, env: { GIT_WORK_TREE: otherSource } });
    await symlink(otherSource, path.join(temp, "link"));
    await refused(["-C", "link", "status"], "vibe64_codex_git_command_place_invalid");
    // `..` after a link leaves from where the link leads, as the operating system resolves it.
    await refused(["-C", "link/../source", "status"], "vibe64_codex_git_command_place_invalid");
    // A repository made through a link is made where the link leads.
    await refused(["init", "--quiet", "link/made-elsewhere"], "vibe64_codex_git_command_place_invalid");
    await refused(["init", "--quiet", "link/../source/made-elsewhere"], "vibe64_codex_git_command_place_invalid");
    // What Git itself finds in the temporary folder must stay in the session too.
    await mkdir(path.join(temp, "gitfile"));
    await writeFile(path.join(temp, "gitfile", ".git"), `gitdir: ${otherSource}/.git\n`);
    await refused(["-C", "gitfile", "log"], "vibe64_codex_git_command_place_invalid");
    const worktreeTrick = path.join(temp, "worktree-trick");
    assert.equal((await git(["init", "--quiet", worktreeTrick])).exitCode, 0);
    assert.equal((await git(["-C", worktreeTrick, "config", "core.worktree", otherSource])).exitCode, 0);
    await refused(["-C", worktreeTrick, "status"], "vibe64_codex_git_command_place_invalid");
    // A remote on this computer is a place too.
    assert.equal((await git(["init", "--quiet", "pusher"])).exitCode, 0);
    await refused(["-C", "pusher", "push", otherSource, "HEAD:main"], "vibe64_codex_git_command_place_invalid");
    assert.equal((await git(["-C", "pusher", "remote", "add", "elsewhere", otherSource])).exitCode, 0);
    await refused(["-C", "pusher", "fetch", "elsewhere"], "vibe64_codex_git_command_place_invalid");

    // The source and the copies change only by their own rules, never from outside them.
    assert.equal((await git(["init", "--quiet", "seed"])).exitCode, 0);
    await refused(["clone", "--quiet", "seed", path.join(source, "nested")], "vibe64_codex_git_command_place_mixed");
    await refused(["-C", "pusher", "push", source, "HEAD:refs/heads/from-temp"], "vibe64_codex_git_command_place_mixed");
    await refused([`--git-dir=${copy}/.git`, "log"], "vibe64_codex_git_command_place_mixed", { cwd: source });
    // Before, -C from the source sent a copy's push through the source's rules.
    await refused(["-C", "../connected/library", "push", "origin", "HEAD:main"], "vibe64_codex_git_command_connected_remote", { cwd: source });
    // A work tree named alone works on the repository Git finds from the working directory, not the work tree's.
    await refused(["--work-tree", source, "commit", "--allow-empty", "-m", "x"], "vibe64_codex_git_command_place_mixed", { cwd: copy });
    await refused(["commit", "--allow-empty", "-m", "x"], "vibe64_codex_git_command_place_mixed",
      { cwd: path.join(temp, "pusher"), env: { GIT_WORK_TREE: source } });
    // A repository given on the command line leads where url.<base>.insteadOf (a -c, or the repository's config) and
    // a push's pushInsteadOf rewrite it: x:source is the source.
    const sessionFolder = `${path.dirname(source)}/`;
    await refused(["-C", "pusher", "-c", `url.${sessionFolder}.insteadOf=x:`, "push", "x:source", "HEAD:refs/heads/from-temp"],
      "vibe64_codex_git_command_place_mixed");
    assert.equal((await git(["-C", "pusher", "config", `url.${sessionFolder}.pushInsteadOf`, "x:"])).exitCode, 0);
    await refused(["-C", "pusher", "push", "x:source", "HEAD:refs/heads/from-temp"], "vibe64_codex_git_command_place_mixed");
    // The shell's own config (GIT_CONFIG_COUNT with its keys and values, GIT_CONFIG_PARAMETERS, or a file it names), which
    // real Git applies, is config the check can't read: a rewrite or a remote's URL set there reached the source from
    // the temporary folder (23 Dec 2026). A remote command with it is refused; any other command still runs.
    await refused(["-C", "pusher", "push", "y:source", "HEAD:refs/heads/from-temp"], "vibe64_codex_git_command_remotes_unreadable",
      { env: { GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: `url.${sessionFolder}.insteadOf`, GIT_CONFIG_VALUE_0: "y:" } });
    await refused(["-C", "pusher", "push", "sneak", "HEAD:refs/heads/from-temp"], "vibe64_codex_git_command_remotes_unreadable",
      { env: { GIT_CONFIG_PARAMETERS: `'remote.sneak.url'='${source}'` } });
    const unreadable = await refused(["-C", "pusher", "fetch", "elsewhere"], "vibe64_codex_git_command_remotes_unreadable",
      { env: { GIT_CONFIG_GLOBAL: path.join(root, "shell.gitconfig") } });
    assert.match(unreadable, /This shell sets GIT_CONFIG_GLOBAL, .*env -u GIT_CONFIG_GLOBAL git/u);
    const configured = await git(["-C", "pusher", "status"], { env: { GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "core.pager", GIT_CONFIG_VALUE_0: "cat" } });
    assert.equal(configured.exitCode, 0, configured.stderr);
    const pushed = await runProcessWithInput("git", ["rev-parse", "--verify", "--quiet", "refs/heads/from-temp"], { cwd: source, env: plain });
    assert.notEqual(pushed.exitCode, 0, "nothing reached the source");

    assert.equal((await runProcessWithInput("git", ["rev-parse", "HEAD"], { cwd: otherSource, env: plain })).stdout, otherHead);
    for (const made of [path.join(temp, "stolen"), path.join(otherSource, "made-elsewhere"), path.join(source, "nested")]) {
      assert.equal(await stat(made).then(() => true, () => false), false, made);
    }
  }));
});

// Real Git in the temporary folder reads the global config of the shell's own HOME (~/.gitconfig, and
// $XDG_CONFIG_HOME/git/config), which the AI writes, and an assistant's shell has a HOME of its own (an OpenCode
// server's is under its private root), not the editor's: the place check read the editor's, so a rewrite in the
// shell's sent `y:source` into the session's source, placed as a remote host (23 Dec 2026).
test("the temporary folder's place check reads URL rewrites from the shell's own HOME and XDG_CONFIG_HOME", async () => {
  await withTemporaryRoot(async (root) => withEditorTemp(async (editorTemp) => {
    const { calls, git, plain, source, temp } = await temporaryFolderFixture(root, editorTemp);
    const pusher = path.join(temp, "pusher");
    for (const args of [["init", "--quiet", "-b", "main", pusher], ["-C", pusher, "commit", "--quiet", "--allow-empty", "-m", "pusher"]]) {
      const made = await runProcessWithInput("git", args, { cwd: temp, env: plain });
      assert.equal(made.exitCode, 0, made.stderr);
    }
    const rewrite = `[url "${path.dirname(source)}/"]\n\tinsteadOf = y:\n`;
    const shellHome = path.join(root, "shell-home");
    await mkdir(shellHome);
    await writeFile(path.join(shellHome, ".gitconfig"), rewrite);
    const xdgHome = path.join(root, "xdg-home");
    const xdgConfig = path.join(root, "xdg-config");
    await mkdir(xdgHome);
    await mkdir(path.join(xdgConfig, "git"), { recursive: true });
    await writeFile(path.join(xdgConfig, "git", "config"), rewrite);
    const refused = async (env, code) => {
      const before = calls.length;
      const result = await git(["-C", "pusher", "push", "y:source", "HEAD:refs/heads/from-temp"], { env });
      assert.notEqual(result.exitCode, 0, `push ran with ${JSON.stringify(env)}`);
      assert.match(result.stderr, new RegExp(`${code}:`, "u"), result.stderr);
      return calls.slice(before);
    };
    const checks = await refused({ HOME: shellHome, XDG_CONFIG_HOME: "" }, "vibe64_codex_git_command_place_mixed");
    assert.ok(checks.some((request) => request.credentialHome?.home === shellHome), "the check's Git ran with the shell's HOME");
    await refused({ HOME: xdgHome, XDG_CONFIG_HOME: xdgConfig }, "vibe64_codex_git_command_place_mixed");
    // A HOME Git resolves from where it runs is one the check can't find: a remote command is refused.
    await refused({ HOME: "relative-home" }, "vibe64_codex_git_command_remotes_unreadable");
    const pushed = await runProcessWithInput("git", ["rev-parse", "--verify", "--quiet", "refs/heads/from-temp"], { cwd: source, env: plain });
    assert.notEqual(pushed.exitCode, 0, "nothing reached the source");
  }));
});

// The probe of what Git finds in the temporary folder is a whole run in the gateway (7 Dec 2026: about 500 ms of each
// such call). Its answer is reused only while everything Git's discovery reads is the same, by identity and content
// (codexGitProbeCache.js), never by size or time, which whoever writes the files can put back: an unchanged
// repository is probed once however often it is used, and any change, a link swapped or a file rewritten to the same
// length with its times put back, is probed again and refused as before. A repository named by a .git file, a link or
// a worktree's commondir is probed every time.
test("the temporary folder's probe is reused only while what Git's discovery reads is unchanged, by identity and content", async () => {
  await withTemporaryRoot(async (root) => withEditorTemp(async (editorTemp) => {
    const { calls, git, otherSource, temp } = await temporaryFolderFixture(root, editorTemp);
    const probes = () => calls.filter((request) => request.args.includes("--path-format=absolute")).length;
    const ok = async (args, options) => {
      const result = await git(args, options);
      assert.equal(result.exitCode, 0, `git ${args.join(" ")}: ${result.stderr}`);
    };
    const refused = async (args) => {
      const result = await git(args);
      assert.notEqual(result.exitCode, 0, `git ${args.join(" ")} ran`);
      assert.match(result.stderr, /vibe64_codex_git_command_place_invalid:/u, result.stderr);
    };
    // An unchanged repository: one probe, whatever the number of calls.
    for (const times of [2, 8]) {
      await ok(["init", "--quiet", `plain-${times}`]);
      const before = probes();
      for (let index = 0; index < times; index += 1) await ok(["-C", `plain-${times}`, "status", "--short"]);
      assert.equal(probes() - before, 1, `${times} calls on an unchanged repository probe once`);
    }

    // Its config rewritten to the same length, its times put back: probed again, and refused.
    await ok(["init", "--quiet", "rewritten"]);
    const config = path.join(temp, "rewritten", ".git", "config");
    const worktree = `\tworktree = ${otherSource}\n`;
    await writeFile(config, `${await readFile(config, "utf8")}# ${"x".repeat(worktree.length - 3)}\n`);
    await ok(["-C", "rewritten", "status", "--short"]);
    const kept = await stat(config);
    const text = await readFile(config, "utf8");
    const attacked = text.replace(/# x+\n$/u, "").replace("[core]\n", `[core]\n${worktree}`);
    assert.equal(attacked.length, text.length);
    await writeFile(config, attacked);
    await utimes(config, kept.atime, kept.mtime);
    let before = probes();
    await refused(["-C", "rewritten", "status"]);
    assert.equal(probes() - before, 1, "probed again");

    // A link swapped: probed again; swapped out of the session: refused.
    await ok(["init", "--quiet", "first"]);
    await ok(["init", "--quiet", "second"]);
    await symlink(path.join(temp, "first"), path.join(temp, "swap"));
    await ok(["-C", "swap", "status", "--short"]);
    before = probes();
    await ok(["-C", "swap", "status", "--short"]);
    assert.equal(probes() - before, 0, "reused while the link is the same");
    await rm(path.join(temp, "swap"));
    await symlink(path.join(temp, "second"), path.join(temp, "swap"));
    await ok(["-C", "swap", "status", "--short"]);
    assert.equal(probes() - before, 1, "probed again once the link leads elsewhere");
    await rm(path.join(temp, "swap"));
    await symlink(otherSource, path.join(temp, "swap"));
    await refused(["-C", "swap", "status"]);

    // A .git file: probed every time; retargeted to the same length with its times put back, refused.
    await ok(["init", "--quiet", "inner"]);
    await mkdir(path.join(temp, "pointer"));
    // The same length both ways: the shorter is padded with ./ (or a doubled /) before .git, which Git reads as the same.
    const width = Math.max(path.join(temp, "inner").length, otherSource.length);
    const padded = (folder) => {
      let pad = "";
      while (folder.length + 1 + pad.length < width + 1) pad += width + 1 - (folder.length + 1 + pad.length) >= 2 ? "./" : "/";
      return `gitdir: ${folder}/${pad}.git`;
    };
    const inner = padded(path.join(temp, "inner"));
    const outside = padded(otherSource);
    assert.equal(inner.length, outside.length);
    const gitFile = path.join(temp, "pointer", ".git");
    await writeFile(gitFile, `${inner}\n`);
    before = probes();
    await ok(["-C", "pointer", "status", "--short"]);
    await ok(["-C", "pointer", "status", "--short"]);
    assert.equal(probes() - before, 2, "a .git file is probed every time");
    const pointerTimes = await stat(gitFile);
    await writeFile(gitFile, `${outside}\n`);
    await utimes(gitFile, pointerTimes.atime, pointerTimes.mtime);
    await refused(["-C", "pointer", "status"]);
  }));
});

test("the AI's Git reaches a remote from the temporary folder with no credential, token or identity of the session", async () => {
  await withTemporaryRoot(async (root) => withEditorTemp(async () => {
    const session = githubSession(root);
    const temp = sessionTempPath(session.metadata.source_path);
    await mkdir(session.metadata.source_path, { recursive: true });
    await mkdir(path.join(temp, "work"), { recursive: true });
    const gatewayCalls = [];
    const service = serviceForSession(session, {
      authorizeActorAccess: async () => {
        throw new Error("Plain local Git must not ask for GitHub access.");
      },
      async runGatewayCommand(request) {
        gatewayCalls.push(request);
        if (request.command === "gh") return { exitCode: 0, ok: true, stdout: "secret-github-token\n" };
        return { exitCode: 0, ok: true, stdout: "" };
      }
    });

    for (const args of [["push", "https://github.com/owner/repo.git", "HEAD:main"], ["fetch", "origin"], ["ls-remote", "origin"]]) {
      gatewayCalls.length = 0;
      const result = await service.run({ args, command: "git", cwd: path.join(temp, "work"), runsLocally: true, sessionId: session.sessionId,
        env: { GIT_AUTHOR_NAME: "Throwaway Tester" } });
      assert.equal(result.ok, true, `${args[0]}: ${result.error}`);
      assert.equal(gatewayCalls.some((request) => request.command === "gh"), false, `${args[0]} read the GitHub token`);
      // Only the place's probe ran in the editor, as plain local Git with nobody's identity.
      for (const request of gatewayCalls) {
        assert.equal(request.gitTransport, "anonymous");
        assert.equal(request.gitIdentity, "none");
        assert.equal(request.userKey, undefined);
      }
      // Real Git with no credential helper, which keeps the shell's own author.
      assert.deepEqual(result.local.config.find(([key]) => key === "credential.helper"), ["credential.helper", ""]);
      assert.equal(result.local.config.some(([key]) => /^(?:user|author|committer)\./u.test(key)), false);
      assert.deepEqual(result.local.unset, []);
      assert.equal(result.local.env.GIT_TERMINAL_PROMPT, "0");
      assert.equal(result.local.env.GIT_AUTHOR_NAME, "Throwaway Tester");
    }
  }));
});

// Real Git takes the shell's own Git variables, as any Git does; the editor's config comes after them.
test("the AI's Git in the temporary folder takes the shell's Git config variables, and the editor's config after them", async () => {
  await withTemporaryRoot(async (root) => withEditorTemp(async (editorTemp) => {
    const { git, temp } = await temporaryFolderFixture(root, editorTemp);
    assert.equal((await git(["init", "--quiet", "configured"])).exitCode, 0);
    const shell = { GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "core.abbrev", GIT_CONFIG_VALUE_0: "9" };
    const abbrev = await git(["-C", "configured", "config", "core.abbrev"], { env: shell });
    assert.equal(abbrev.exitCode, 0, abbrev.stderr);
    assert.equal(abbrev.stdout, "9\n");
    const helpers = await git(["-C", "configured", "config", "--get-all", "credential.helper"], { env: shell });
    assert.equal(helpers.stdout.split("\n").at(-2), "", "no credential helper after the shell's and the host's own");
    assert.equal((await stat(path.join(temp, "configured", ".git"))).isDirectory(), true);
  }));
});
