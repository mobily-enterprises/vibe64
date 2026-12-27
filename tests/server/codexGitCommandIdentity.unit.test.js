// The identity the AI's Git commits name (the session's speaker record, sessionCommitIdentityRecord.js), what a push may
// publish, the GitHub account a command is run for, and what a lost or rejected account refuses.

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import {
  mkdir,
  realpath,
  symlink,
  writeFile
} from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { runVibe64Command } from "../../packages/vibe64-execution/src/server/runVibe64Command.js";
import { currentOsUser } from "@local/vibe64-core/server/osUserIdentity";
import { VIBE64_RUNTIME_NAMESPACE_ENV } from "@local/studio-terminal-core/server/studioRuntimeIdentity";
import { prepareCodexGitCommand } from "@local/vibe64-terminals/server/codexGitCommand";
import { PUSH_CHECK_ENV, PUSH_CHECK_HOOKS_DIR, PUSH_CHECK_SCRIPT } from "../../packages/vibe64-terminals/src/server/gitPushCheck.js";
import { withTemporaryRoot } from "./vibe64TestHelpers.js";
import {
  agentShellEnv,
  credentialGateway,
  githubSession,
  runProcessWithInput,
  serviceForSession,
  sessionSource
} from "./codexGitCommandFixtures.js";

process.env[VIBE64_RUNTIME_NAMESPACE_ENV] = "unit-owner";

test("-C and --git-dir from the source no longer take the session's GitHub token to another repository", async () => {
  await withTemporaryRoot(async (root) => {
    const session = githubSession(root);
    const sessionRoot = path.dirname(session.metadata.source_path);
    const copyPath = path.join(sessionRoot, "connected", "library");
    const commit = "a".repeat(40);
    session.metadata.connected_copies = JSON.stringify({
      library: { repository: "acme/library", branch: "main", path: copyPath, baseCommit: commit, canonicalCommit: commit }
    });
    const otherSource = path.join(root, "managed", "sessions", "active", "other-session", "source");
    for (const folder of [session.metadata.source_path, copyPath, otherSource]) await mkdir(folder, { recursive: true });
    const gatewayCalls = [];
    const service = serviceForSession(session, {
      async runGatewayCommand(request) {
        gatewayCalls.push(request);
        return request.command === "gh"
          ? { exitCode: 0, ok: true, stdout: "secret-github-token\n" }
          : { exitCode: 0, ok: true, stdout: "" };
      }
    });
    for (const [args, code] of [
      [["-C", "../connected/library", "push", "origin", "HEAD:main"], "vibe64_codex_git_command_connected_remote"],
      [["--git-dir", "../connected/library/.git", "--work-tree", "../connected/library", "fetch"], "vibe64_codex_git_command_connected_remote"],
      [["-C", otherSource, "push", "origin", "HEAD:main"], "vibe64_codex_git_command_place_invalid"],
      [[`--git-dir=${otherSource}/.git`, "fetch", "origin"], "vibe64_codex_git_command_place_invalid"]
    ]) {
      const result = await service.run({ args, command: "git", cwd: session.metadata.source_path, sessionId: session.sessionId });
      assert.equal(result.code, code, args.join(" "));
    }
    assert.deepEqual(gatewayCalls, [], "nothing ran and no token was read");

    // The source's own remote work keeps its rules.
    const fetched = await service.run({ args: ["fetch", "origin"], command: "git", cwd: session.metadata.source_path, sessionId: session.sessionId });
    assert.equal(fetched.ok, true);
    assert.equal(gatewayCalls.at(-1).gitTransport, "github-token");
  });
});

// The session's speaker record, as the store keeps it beside the speaker (sessionCommitIdentityRecord.js).
const speakerRecord = (name, email) => JSON.stringify({
  author: { email, name }, committer: { email, name }, personKey: "ana", schema: 1, source: "account", version: 1
});

// The AI writes the repository's config and its own HOME's, so neither may name the people its commits may name.
test("the AI's commits name the session's speaker record, never config the AI can write; a record naming nobody names Vibe64, never an empty name", async () => {
  await withTemporaryRoot(async (root) => {
    const session = githubSession(root, "config-identity");
    delete session.metadata.session_git_commit_identity;
    const cwd = session.metadata.source_path;
    await mkdir(cwd, { recursive: true });
    // An agent's shell, with a home of the test's own: no Git config of the test host's.
    const plain = { ...agentShellEnv(), HOME: root };
    for (const args of [["init", "--quiet"], ["config", "user.name", "Mallory"], ["config", "user.email", "mallory@example.test"]]) {
      assert.equal((await runProcessWithInput("git", args, { cwd, env: plain })).exitCode, 0);
    }
    const reads = [];
    const service = serviceForSession(session, {
      runGatewayCommand: (request) => {
        reads.push(request);
        return runVibe64Command(request);
      }
    });
    // Nobody recorded yet (or a record from before F34): Vibe64 itself, whatever the repository says, and no name of
    // the shell's or an empty one (F58).
    const unnamed = await service.run({ args: ["commit", "--allow-empty", "-m", "x"], command: "git", runsLocally: true, sessionId: session.sessionId });
    assert.equal(unnamed.ok, true, unnamed.error);
    for (const name of ["GIT_AUTHOR_NAME", "GIT_AUTHOR_EMAIL", "GIT_COMMITTER_NAME", "GIT_COMMITTER_EMAIL"]) {
      assert.equal(unnamed.local.env[name], undefined, `${name} is not set`);
      assert.ok(unnamed.local.unset.includes(name), `${name} of the shell is unset`);
    }
    const vibe64 = Object.fromEntries(unnamed.local.config);
    assert.deepEqual([vibe64["author.name"], vibe64["author.email"], vibe64["committer.name"], vibe64["committer.email"]],
      ["Vibe64", "vibe64@local.users.vibe64.invalid", "Vibe64", "vibe64@local.users.vibe64.invalid"]);
    // The speaker record names Ana: her name and email, read from that record alone, no Git config read.
    session.metadata.session_git_commit_identity = speakerRecord("Ana Diaz", "ana@example.test");
    const result = await service.run({ args: ["commit", "--allow-empty", "-m", "x"], command: "git", runsLocally: true, sessionId: session.sessionId });
    assert.equal(result.ok, true, result.error);
    const config = Object.fromEntries(result.local.config);
    assert.deepEqual([config["author.name"], config["author.email"], config["committer.name"], config["committer.email"]],
      ["Ana Diaz", "ana@example.test", "Ana Diaz", "ana@example.test"]);
    assert.deepEqual(reads.filter((request) => request.actor === "owner-user"), [], "nobody's Git config was read");
  });
});

// Node's process.stdin makes a pipe non-blocking, for every process sharing it (importing node:process opens it too).
// Node puts the flag back when it exits, but Git replaces the wrapper instead (execve), so a wrapper that opened it
// would leave stdin non-blocking and the shell's next command would find its input "temporarily unavailable". The flag
// is read directly, so no timing decides. (A test run's own preload once opened it in every Node child.) The wrapper
// runs in the environment a session's shell gives it, which names no NODE_OPTIONS: this process's own carries the
// test run's preloads, and jskit test's network guard among them imports node:process.
test("real Git leaves a stdin it shares with the shell's next command blocking", async () => {
  await withTemporaryRoot(async (root) => {
    const session = sessionSource(root, "shared-stdin");
    const cwd = session.metadata.source_path;
    await mkdir(cwd, { recursive: true });
    assert.equal((await runProcessWithInput("git", ["init", "--quiet"], { cwd, env: { ...agentShellEnv(), HOME: root } })).exitCode, 0);
    const prepared = await prepareCodexGitCommand({
      commandService: serviceForSession(session, { runGatewayCommand: runVibe64Command }),
      env: { VIBE64_CODEX_ATTACHMENTS_ROOT: path.join(root, "attachments") },
      sessionId: session.sessionId,
      stateRoot: root
    });
    const script = '"$0" rev-parse --is-inside-work-tree >/dev/null && sed -n "s/^flags:[[:space:]]*//p" /proc/self/fdinfo/0 && cat';
    const shellEnv = { ...agentShellEnv(), HOME: root };
    delete shellEnv.NODE_OPTIONS;
    const child = spawn("/bin/sh", ["-c", script, path.join(prepared.hostWrapperDir, "git")], {
      cwd, env: { ...shellEnv, ...prepared.env }, stdio: ["pipe", "pipe", "pipe"]
    });
    let stdout = "";
    let stderr = "";
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    child.stdin.on("error", () => {});
    // The input comes once the script has printed its stdin's flags: Git has run and `cat` is waiting on the shared
    // stdin, which a Git that left it non-blocking would fail on at once. A cap, not a delay: a wrapper that read the
    // stdin itself would never print the flags until it ended, so the input still comes, and the assertions fail.
    let inputSent = false;
    const sendInput = () => {
      if (!inputSent) {
        inputSent = true;
        child.stdin.end("late input");
      }
    };
    child.stdout.on("data", (chunk) => {
      stdout += chunk;
      if (stdout.includes("\n")) sendInput();
    });
    const inputCap = setTimeout(sendInput, 5000);
    const [exitCode] = await once(child, "close");
    clearTimeout(inputCap);
    const [flags, ...rest] = stdout.split("\n");
    assert.equal(Number.parseInt(flags, 8) & 0o4000, 0, `stdin is non-blocking (flags ${flags}): ${stderr}`);
    assert.equal(stderr, "");
    assert.equal(exitCode, 0);
    assert.equal(rest.join("\n"), "late input");
  });
});

// A terminal started as root links /usr/local/bin/git to its session's wrapper; real Git found there would answer
// itself for ever.
test("the Git the editor names as real Git is never a session's wrapper, even linked first on its PATH", async () => {
  await withTemporaryRoot(async (root) => {
    const wrapper = path.join(root, "attachments", "codex-git-command", "0123456789abcdef", "git");
    await mkdir(path.dirname(wrapper), { recursive: true });
    await writeFile(wrapper, "#!/bin/sh\necho wrapper\n", { mode: 0o755 });
    const linked = path.join(root, "local-bin");
    await mkdir(linked);
    await symlink(wrapper, path.join(linked, "git"));
    const module = new URL("../../packages/vibe64-terminals/src/server/codexGitCommandLocal.js", import.meta.url).href;
    const found = await runProcessWithInput(process.execPath, ["--input-type=module", "-e",
      `const { realGitPath } = await import(${JSON.stringify(module)}); process.stdout.write(realGitPath());`], {
      cwd: root,
      env: { ...process.env, PATH: `${linked}${path.delimiter}${process.env.PATH}` }
    });
    assert.equal(found.exitCode, 0, found.stderr);
    assert.ok(path.isAbsolute(found.stdout), found.stdout);
    assert.notEqual(await realpath(found.stdout), await realpath(wrapper));
    assert.match((await runProcessWithInput(found.stdout, ["--version"], { cwd: root })).stdout, /^git version /u);
  });
});

// Real Git through the wrapper: the commit names the person the editor answers with, over the repository's own
// config and the names the shell had from when its assistant started.
test("the AI's commit through the wrapper names the person who last spoke, whatever the repository or the shell says", async () => {
  await withTemporaryRoot(async (root) => {
    const session = githubSession(root, "speaker-commit");
    session.metadata.session_git_commit_identity = speakerRecord("Ana Diaz", "ana@example.test");
    const cwd = session.metadata.source_path;
    await mkdir(cwd, { recursive: true });
    // An agent's shell, with a home of the test's own: no Git config of the test host's.
    const plain = { ...agentShellEnv(), HOME: root };
    for (const args of [["init", "--quiet"], ["config", "user.name", "Repo Config"], ["config", "user.email", "repo@example.test"]]) {
      assert.equal((await runProcessWithInput("git", args, { cwd, env: plain })).exitCode, 0);
    }
    const service = serviceForSession(session, { runGatewayCommand: runVibe64Command });
    const prepared = await prepareCodexGitCommand({
      commandService: service,
      env: { VIBE64_CODEX_ATTACHMENTS_ROOT: path.join(root, "attachments") },
      sessionId: session.sessionId,
      stateRoot: root
    });
    const env = { ...plain, ...prepared.env, GIT_AUTHOR_NAME: "Shell Name", GIT_COMMITTER_NAME: "Shell Name" };
    const git = (args) => runProcessWithInput(path.join(prepared.hostWrapperDir, "git"), args, { cwd, env });
    const committed = await git(["commit", "--quiet", "--allow-empty", "-m", "named"]);
    assert.equal(committed.exitCode, 0, committed.stderr);
    const named = await git(["log", "-1", "--format=%an <%ae>|%cn <%ce>"]);
    assert.equal(named.stdout, "Ana Diaz <ana@example.test>|Ana Diaz <ana@example.test>\n");
  });
});

// The exit check as Git runs it, its pre-push hook: commits the remote has not got whose author or committer is not
// someone the session's commits named.
test("the push check refuses commits naming someone who never spoke, and nothing the remote has or nobody sends", async () => {
  await withTemporaryRoot(async (root) => {
    // Git reads no config of the test host's: no system config, and a home of the test's own.
    const plain = { GIT_CONFIG_NOSYSTEM: "1", HOME: root, PATH: process.env.PATH };
    const as = (name) => ({ ...plain, GIT_AUTHOR_EMAIL: `${name.toLowerCase()}@example.test`, GIT_AUTHOR_NAME: name,
      GIT_COMMITTER_EMAIL: `${name.toLowerCase()}@example.test`, GIT_COMMITTER_NAME: name });
    const work = path.join(root, "work");
    const run = async (args, { cwd = work, env = as("Ana") } = {}) => {
      const result = await runProcessWithInput("git", args, { cwd, env });
      return { exitCode: result.exitCode, ok: result.exitCode === 0, stderr: result.stderr, stdout: result.stdout };
    };
    const setUp = async (args, options) => {
      const result = await run(args, options);
      assert.equal(result.ok, true, `git ${args.join(" ")}: ${result.stderr}`);
    };
    await setUp(["init", "--quiet", "--bare", "-b", "main", "remote.git"], { cwd: root });
    await setUp(["clone", "--quiet", "remote.git", "work"], { cwd: root });
    await setUp(["commit", "--quiet", "--allow-empty", "-m", "published"]);
    await setUp(["push", "--quiet", "origin", "HEAD:main", "HEAD:refs/heads/doomed"]);
    await setUp(["commit", "--quiet", "--allow-empty", "-m", "ana"]);
    await setUp(["commit", "--quiet", "--allow-empty", "-m", "mallory"], { env: as("Mallory") });
    const ana = { email: "ana@example.test", name: "Ana" };
    const mallory = { email: "MALLORY@example.test", name: "Mallory" };
    const checkEnv = (people) => ({
      ...as("Ana"),
      [PUSH_CHECK_ENV.node]: process.execPath,
      [PUSH_CHECK_ENV.people]: JSON.stringify(people),
      [PUSH_CHECK_ENV.script]: PUSH_CHECK_SCRIPT
    });
    const checked = (args, people) => run(["-c", `core.hooksPath=${PUSH_CHECK_HOOKS_DIR}`, ...args], { env: checkEnv(people) });

    for (const target of ["HEAD:main", "HEAD:refs/heads/new-branch"]) {
      const refused = await checked(["push", "origin", target], [ana]);
      assert.equal(refused.ok, false, target);
      assert.match(refused.stderr, /vibe64_codex_git_command_push_identity_refused: This push would publish a commit whose author or committer is not a person who spoke in this session: [0-9a-f]{12} by Mallory <mallory@example\.test>/u);
      assert.match(refused.stderr, /this session has named Ana <ana@example\.test>.*git commit --amend --no-edit --reset-author/u);
    }
    // Everyone named (an email in other case), a deletion, nothing the remote lacks: nothing refused.
    assert.equal((await checked(["push", "--dry-run", "origin", "HEAD:main"], [ana, mallory])).ok, true);
    assert.equal((await checked(["push", "origin", ":refs/heads/doomed"], [])).ok, true);
    assert.equal((await checked(["push", "origin", "HEAD~2:refs/heads/old"], [])).ok, true);
    // Without the people it may name, Node to run it, or the check itself, each on its own, the check stops the push.
    const without = (name) => {
      const env = checkEnv([ana, mallory]);
      delete env[name];
      return run(["-c", `core.hooksPath=${PUSH_CHECK_HOOKS_DIR}`, "push", "origin", "HEAD:main"], { env });
    };
    const unnamed = await without(PUSH_CHECK_ENV.people);
    assert.equal(unnamed.ok, false);
    assert.match(unnamed.stderr, /did not say who this session's commits may name/u);
    for (const name of [PUSH_CHECK_ENV.node, PUSH_CHECK_ENV.script]) {
      const missing = await without(name);
      assert.equal(missing.ok, false, name);
      assert.match(missing.stderr, new RegExp(name, "u"), name);
    }
    assert.equal((await run(["--git-dir", path.join(root, "remote.git"), "log", "--format=%s", "main"])).stdout, "published\n");
  });
});

test("session-work checks within the credential TTL reuse the actor's token and never read Git identity", async () => {
  await withTemporaryRoot(async (root) => {
    const session = githubSession(root);
    await mkdir(session.metadata.source_path, { recursive: true });
    let clock = 1_000_000;
    const gateway = credentialGateway();
    const service = serviceForSession(session, { now: () => clock, runGatewayCommand: gateway.runGatewayCommand });

    const first = await service.sessionWorkSaveContext({ session });
    clock += 60_000;
    const second = await service.sessionWorkSaveContext({ session });
    assert.deepEqual(gateway.calls, { command: 0, identity: 0, repositoryConfig: 0, token: 1 });
    // Resources names each credential read and its session, never "This task".
    assert.deepEqual(gateway.executions, [
      { args: ["auth", "token"], execution: { label: "Reading your GitHub sign-in", operationId: "github-token-read" },
        sessionId: session.sessionId }
    ]);
    for (const context of [first, second]) {
      assert.equal(context.commandOptions.gitAuthToken, "token-1");
      assert.equal(context.commandOptions.personGitIdentity, undefined);
    }
    // An agent's GitHub Git command by the same actor reuses the token too.
    const fetched = await service.run({ args: ["fetch", "origin", "main"], command: "git", sessionId: session.sessionId });
    assert.equal(fetched.ok, true);
    assert.deepEqual(gateway.calls, { command: 1, identity: 0, repositoryConfig: 1, token: 1 });

    clock += 5 * 60_000;
    const expired = await service.sessionWorkSaveContext({ session });
    assert.equal(expired.commandOptions.gitAuthToken, "token-2");
    assert.deepEqual(gateway.calls, { command: 1, identity: 0, repositoryConfig: 1, token: 2 });
  });
});

test("a person whose account is gone gets Save and the AI's GitHub Git refused, naming their account, before anything runs", async () => {
  await withTemporaryRoot(async (root) => {
    const osUserResolver = async (username) => {
      throw Object.assign(new Error(`OS user was not found: ${username}`), { code: "vibe64_os_user_not_found" });
    };
    const session = githubSession(root);
    await mkdir(session.metadata.source_path, { recursive: true });
    const gateway = credentialGateway();
    const service = serviceForSession(session, { osUserResolver, runGatewayCommand: gateway.runGatewayCommand });
    const user = currentOsUser().username;

    const saved = await service.sessionWorkSaveContext({ createsCommits: true, session });
    assert.equal(saved.ok, false);
    assert.equal(saved.code, "vibe64_credential_home_required");
    assert.match(saved.error, new RegExp(`could not find ${user}'s account`, "u"));
    const fetched = await service.run({ args: ["fetch", "origin", "main"], command: "git", sessionId: session.sessionId });
    assert.equal(fetched.ok, false);
    assert.equal(fetched.code, "vibe64_credential_home_required");
    assert.equal(fetched.diagnostic.stage, "github-account");
    assert.equal(fetched.diagnostic.commandSubmitted, false);
    assert.deepEqual(gateway.calls, { command: 0, identity: 0, repositoryConfig: 0, token: 0 });
  });
});
