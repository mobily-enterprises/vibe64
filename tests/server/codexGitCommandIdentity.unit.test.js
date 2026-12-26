// The identity Git commits and Save name, and the GitHub account a command is run for: the person's own, the stand-in
// when they have none, and what a lost or rejected account refuses.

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
import { normalizeVibe64CommandRequest } from "../../packages/vibe64-execution/src/server/request.js";
import { resolveCommandEnv } from "../../packages/vibe64-execution/src/server/env/resolveCommandEnv.js";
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

// The AI writes the repository's config and its own HOME's, so neither may name the people its commits may name.
test("the AI's commits never take a name from config the AI can write: without the person's own, an account stand-in", async () => {
  await withTemporaryRoot(async (root) => {
    const session = githubSession(root, "config-identity");
    const cwd = session.metadata.source_path;
    await mkdir(cwd, { recursive: true });
    // An agent's shell, with a home of the test's own: no Git config of the test host's.
    const plain = { ...agentShellEnv(), HOME: root };
    for (const args of [["init", "--quiet"], ["config", "user.name", "Mallory"], ["config", "user.email", "mallory@example.test"]]) {
      assert.equal((await runProcessWithInput("git", args, { cwd, env: plain })).exitCode, 0);
    }
    // The person has no Git name and email of their own.
    const service = serviceForSession(session, {
      runGatewayCommand: (request) => request.actor === "owner-user" ? { exitCode: 1, ok: false, stdout: "" } : runVibe64Command(request)
    });
    const result = await service.run({ args: ["commit", "--allow-empty", "-m", "x"], command: "git", runsLocally: true, sessionId: session.sessionId });
    assert.equal(result.ok, true, result.error);
    const config = Object.fromEntries(result.local.config);
    const user = currentOsUser().username;
    assert.equal(config["author.name"], `${user} via Vibe64`);
    assert.match(config["author.email"], new RegExp(`^${user}@.+\\.users\\.vibe64\\.invalid$`, "u"));
    assert.doesNotMatch(session.metadata.session_git_identities, /Mallory/u);
  });
});

// One account, one person (a laptop): the AI runs as the person, so their own Git config, as Git reads it in that
// repository, names its commits, as it names Save's.
test("on a single account the AI's commits name the person's own Git name and email, never a stand-in", async () => {
  await withTemporaryRoot(async (root) => {
    const session = githubSession(root, "single-account");
    session.metadata.session_git_command_actor_scope = "local";
    const cwd = session.metadata.source_path;
    await mkdir(cwd, { recursive: true });
    const globalConfig = path.join(root, "home.gitconfig");
    await writeFile(globalConfig, "[user]\n\tname = Laptop Person\n\temail = laptop@example.test\n");
    const service = serviceForSession(session, {
      env: { ...process.env, GIT_CONFIG_GLOBAL: globalConfig, GIT_CONFIG_NOSYSTEM: "1", HOME: root, VIBE64_GITHUB_ACCOUNT_MODE: "local" },
      runGatewayCommand: runVibe64Command
    });
    const result = await service.run({ args: ["commit", "--allow-empty", "-m", "x"], command: "git", runsLocally: true, sessionId: session.sessionId });
    assert.equal(result.ok, true, result.error);
    const config = Object.fromEntries(result.local.config);
    assert.deepEqual([config["author.name"], config["author.email"], config["committer.name"], config["committer.email"]],
      ["Laptop Person", "laptop@example.test", "Laptop Person", "laptop@example.test"]);
    assert.deepEqual(JSON.parse(session.metadata.session_git_identities), [{ email: "laptop@example.test", name: "Laptop Person" }]);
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
    const cwd = session.metadata.source_path;
    await mkdir(cwd, { recursive: true });
    // An agent's shell, with a home of the test's own: no Git config of the test host's.
    const plain = { ...agentShellEnv(), HOME: root };
    for (const args of [["init", "--quiet"], ["config", "user.name", "Repo Config"], ["config", "user.email", "repo@example.test"]]) {
      assert.equal((await runProcessWithInput("git", args, { cwd, env: plain })).exitCode, 0);
    }
    // The person's own Git config, read as them.
    const service = serviceForSession(session, {
      runGatewayCommand: (request) => request.actor === "owner-user"
        ? { exitCode: 0, ok: true, stdout: "user.name Ana Diaz\nuser.email ana@example.test\n" }
        : runVibe64Command(request)
    });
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
    assert.deepEqual(JSON.parse(session.metadata.session_git_identities), [{ email: "ana@example.test", name: "Ana Diaz" }]);
  });
});

// A commit the editor makes for the session (Genesis's pass record at a pass's finish, genesisPassRun.js) names whom
// the AI's own commits name, recorded for the push check as theirs are: on 26 Dec 2026 it took the editor's account's
// Git config, which had no email, and Git refused it with exit 128.
test("the editor's own commit for the session names the person who last spoke, as the AI's commits do", async () => {
  await withTemporaryRoot(async (root) => {
    const session = githubSession(root, "editor-commit");
    const sourceRoot = session.metadata.source_path;
    await mkdir(sourceRoot, { recursive: true });
    const service = serviceForSession(session, {
      runGatewayCommand: (request) => request.actor === "owner-user"
        ? { exitCode: 0, ok: true, stdout: "user.name Ana Diaz\nuser.email ana@example.test\n" }
        : runVibe64Command(request)
    });
    assert.deepEqual(await service.sessionCommitIdentityEnv({ session: { sessionId: session.sessionId }, sourceRoot }), {
      GIT_AUTHOR_EMAIL: "ana@example.test",
      GIT_AUTHOR_NAME: "Ana Diaz",
      GIT_COMMITTER_EMAIL: "ana@example.test",
      GIT_COMMITTER_NAME: "Ana Diaz"
    });
    assert.deepEqual(JSON.parse(session.metadata.session_git_identities), [{ email: "ana@example.test", name: "Ana Diaz" }]);

    // A read of the person's identity that fails refuses the commit with why, as it refuses the AI's.
    const failing = serviceForSession(githubSession(root, "editor-commit-unread"), {
      runGatewayCommand: (request) => request.actor === "owner-user"
        ? { exitCode: 1, ok: false, code: "vibe64_helper_unavailable", stdout: "" }
        : runVibe64Command(request)
    });
    await assert.rejects(failing.sessionCommitIdentityEnv({ session: { sessionId: "editor-commit-unread" }, sourceRoot }),
      { code: "vibe64_session_git_author_unavailable", message: /could not read your Git name and email/u });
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

// A gateway whose owner-user `git config` read runs git as the person, in the
// person's own home.
function personHomeGateway(personHome, calls = []) {
  return async (request) => {
    calls.push(request);
    if (request.command === "gh") return { exitCode: 0, ok: true, stdout: "token\n" };
    const result = await runProcessWithInput("git", request.args, {
      cwd: personHome,
      env: { GIT_CONFIG_NOSYSTEM: "1", HOME: personHome, PATH: process.env.PATH }
    });
    return { exitCode: result.exitCode, ok: result.exitCode === 0, stdout: result.stdout };
  };
}

// The env a Save command run as the workspace service gets from its options.
function workspaceServiceSaveEnv(serviceHome, commandOptions = {}) {
  return resolveCommandEnv({
    actor: { actor: "daemon", requiresRealUser: false, user: { home: serviceHome, username: "workspace_service" } },
    baseEnv: { PATH: process.env.PATH },
    request: normalizeVibe64CommandRequest({ args: ["commit-tree"], command: "git", cwd: serviceHome, ...commandOptions })
  });
}

// Incident 2026-10-25: Save runs as the workspace service, whose HOME
// holds no Git identity and which cannot read the person's home, so every
// catalogue Save carried the stand-in although the person's own ~/.gitconfig had
// their name. The person's identity is read as the person and given to Save.
test("Save run by the workspace service commits under the person's own Git identity", async () => {
  await withTemporaryRoot(async (root) => {
    const session = githubSession(root);
    await mkdir(session.metadata.source_path, { recursive: true });
    const daemonHome = path.join(root, "daemon-home");
    const personHome = path.join(root, "person-home");
    await mkdir(daemonHome, { recursive: true });
    await mkdir(personHome, { recursive: true });
    await writeFile(path.join(personHome, ".gitconfig"), "[user]\n\tname = Ana Diaz\n\temail = ana@example.test\n");
    const gatewayCalls = [];
    const service = serviceForSession(session, { runGatewayCommand: personHomeGateway(personHome, gatewayCalls) });
    const user = currentOsUser();

    // Without the person's identity the service's own HOME yields the stand-in.
    assert.equal(workspaceServiceSaveEnv(daemonHome, { userKey: user.username }).GIT_AUTHOR_NAME,
      `${user.username} via Vibe64`);

    const context = await service.sessionWorkSaveContext({ createsCommits: true, session });
    assert.equal(context.ok, true);
    const read = gatewayCalls.find((call) => call.command === "git");
    assert.equal(read.actor, "owner-user");
    assert.equal(read.cwd, user.home);
    assert.deepEqual(context.commandOptions.personGitIdentity, { email: "ana@example.test", name: "Ana Diaz" });
    const env = workspaceServiceSaveEnv(daemonHome, context.commandOptions);
    assert.equal(env.GIT_AUTHOR_NAME, "Ana Diaz");
    assert.equal(env.GIT_AUTHOR_EMAIL, "ana@example.test");
    assert.equal(env.GIT_COMMITTER_EMAIL, "ana@example.test");
  });
});

// Where each person has their own OS account, a Save of a managed Git project
// reads the saving person's Git name and email in their tool home, as a GitHub
// session does, rather than commit as the workspace service's stand-in
// ("<service user> via Vibe64").
test("Save of a Vibe64 Git session commits under the saving person's own Git identity", async () => {
  await withTemporaryRoot(async (root) => {
    const session = sessionSource(root, "managed-session", {
      repository_mode: "managed_git",
      source_remote_url: path.join(root, "canonical-repository", "repository.git")
    });
    await mkdir(session.metadata.source_path, { recursive: true });
    const serviceHome = path.join(root, "service-home");
    const personHome = path.join(root, "person-home");
    await mkdir(serviceHome, { recursive: true });
    await mkdir(personHome, { recursive: true });
    await writeFile(path.join(personHome, ".gitconfig"), "[user]\n\tname = Ana Diaz\n\temail = ana@example.test\n");
    const gatewayCalls = [];
    const user = currentOsUser();
    // Each person has their own OS account, separate from the workspace service.
    const service = serviceForSession(session, {
      env: { VIBE64_GITHUB_ACCOUNT_MODE: "user" },
      runGatewayCommand: personHomeGateway(personHome, gatewayCalls)
    });
    const person = { username: user.username };

    const context = await service.sessionWorkSaveContext({ createsCommits: true, session, vibe64User: person });
    assert.equal(context.ok, true, context.error);
    assert.equal(context.actor.githubRequired, false);
    const env = workspaceServiceSaveEnv(serviceHome, context.commandOptions);
    assert.equal(env.GIT_AUTHOR_NAME, "Ana Diaz");
    assert.equal(env.GIT_AUTHOR_EMAIL, "ana@example.test");
    assert.equal(env.GIT_COMMITTER_NAME, "Ana Diaz");
    const read = gatewayCalls.find((call) => call.command === "git");
    assert.equal(read.actor, "owner-user", "the person's Git identity is read as the person");
    assert.equal(read.cwd, user.home);

    // A person whose Git truly has no name gets a stand-in named after them,
    // never after the workspace service.
    await writeFile(path.join(personHome, ".gitconfig"), "");
    const unset = await service.sessionWorkSaveContext({ createsCommits: true, session, vibe64User: person });
    assert.equal(unset.ok, true, unset.error);
    assert.equal(workspaceServiceSaveEnv(serviceHome, unset.commandOptions).GIT_AUTHOR_NAME,
      `${user.username} via Vibe64`);

    // Repository checks and probes read nobody's Git identity.
    gatewayCalls.length = 0;
    const check = await service.sessionWorkSaveContext({ session, vibe64User: person });
    assert.deepEqual(check.commandOptions, {});
    assert.equal(gatewayCalls.length, 0);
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

// A gateway whose identity read answers what `answers.next` says: the person's
// name, Git's "not set" (exit 1) or a failure such as a busy host's timeout.
const IDENTITY_ANSWERS = Object.freeze({
  failed: () => ({ code: "vibe64_command_timed_out", exitCode: 1, ok: false, signal: "SIGTERM", stdout: "", timedOut: true }),
  named: () => ({ exitCode: 0, ok: true, stdout: "user.name Ana Diaz\nuser.email ana@example.test\n" }),
  unset: () => ({ exitCode: 1, ok: false, stdout: "" })
});
const ANA = { email: "ana@example.test", name: "Ana Diaz" };

function answeringIdentityGateway(answers) {
  return credentialGateway({ identityResult: (request) => IDENTITY_ANSWERS[answers.next](request) });
}

// Git's "not set" is an answer, never a remembered one: the person entering
// their name in Account after the stand-in notice gets it on the next Save, and
// removing it is not undone by an older answer.
test("each Save reads the person's current Git identity; \"not set\" is never remembered", async () => {
  await withTemporaryRoot(async (root) => {
    const session = githubSession(root);
    await mkdir(session.metadata.source_path, { recursive: true });
    const answers = { next: "unset" };
    const gateway = answeringIdentityGateway(answers);
    const service = serviceForSession(session, { runGatewayCommand: gateway.runGatewayCommand });
    const save = () => service.sessionWorkSaveContext({ createsCommits: true, session });

    const unset = await save();
    assert.equal(unset.ok, true, unset.error);
    assert.equal(unset.commandOptions.personGitIdentity, undefined);

    answers.next = "named"; // Save Git identity in Account
    assert.deepEqual((await save()).commandOptions.personGitIdentity, ANA);

    answers.next = "unset"; // the person removed their name
    assert.equal((await save()).commandOptions.personGitIdentity, undefined);
    assert.deepEqual(gateway.calls, { command: 0, identity: 3, repositoryConfig: 0, token: 1 });
  });
});

// A busy host must not make Save fail, nor record a stand-in, for someone
// whose name Git has already given since the server started.
test("a failed Git identity read after an answered one commits under the last answer", async () => {
  await withTemporaryRoot(async (root) => {
    const session = githubSession(root);
    await mkdir(session.metadata.source_path, { recursive: true });
    const answers = { next: "named" };
    const gateway = answeringIdentityGateway(answers);
    const warnings = [];
    const service = serviceForSession(session, {
      logger: { info() {}, warn(event) { warnings.push(event); } },
      runGatewayCommand: gateway.runGatewayCommand
    });
    const save = () => service.sessionWorkSaveContext({ createsCommits: true, session });

    assert.deepEqual((await save()).commandOptions.personGitIdentity, ANA);
    answers.next = "failed";
    const remembered = await save();
    assert.equal(remembered.ok, true, remembered.error);
    assert.deepEqual(remembered.commandOptions.personGitIdentity, ANA);
    const warning = warnings.find((event) => event.event === "vibe64.session_git_author.read_failed");
    assert.equal(warning.usedLastAnswer, true);
    assert.doesNotMatch(JSON.stringify(warning), /Ana Diaz|ana@example/u, "the identity is never logged");

    // Every write still reads afresh: the next answer replaces the remembered one.
    answers.next = "unset";
    assert.equal((await save()).commandOptions.personGitIdentity, undefined);
    answers.next = "failed";
    const afterUnset = await save();
    assert.equal(afterUnset.ok, true, afterUnset.error);
    assert.equal(afterUnset.commandOptions.personGitIdentity, undefined, "the last answer was \"not set\"");
    assert.equal(gateway.calls.identity, 4);
  });
});

// A known person whose Git identity has never been read since the server
// started is not "unknown": the write stops before any commit instead of
// recording the stand-in for good.
test("a failed Git identity read with no earlier answer refuses the write", async () => {
  await withTemporaryRoot(async (root) => {
    const session = githubSession(root);
    await mkdir(session.metadata.source_path, { recursive: true });
    const answers = { next: "failed" };
    const gateway = answeringIdentityGateway(answers);
    const service = serviceForSession(session, { runGatewayCommand: gateway.runGatewayCommand });

    const refused = await service.sessionWorkSaveContext({ createsCommits: true, session });
    assert.equal(refused.ok, false);
    assert.equal(refused.code, "vibe64_session_git_author_unavailable");
    assert.match(refused.error, /could not read your Git name and email/u);
    assert.equal(gateway.calls.command, 0, "no repository command ran");

    // Another server process has its own memory: an answer here is not shared.
    answers.next = "named";
    assert.deepEqual((await service.sessionWorkSaveContext({ createsCommits: true, session })).commandOptions.personGitIdentity, ANA);
    answers.next = "failed";
    const fresh = serviceForSession(session, { runGatewayCommand: gateway.runGatewayCommand });
    assert.equal((await fresh.sessionWorkSaveContext({ createsCommits: true, session })).code,
      "vibe64_session_git_author_unavailable");
  });
});

// Review, 23 Dec 2026: a person whose account was removed since they spoke threw "OS user was not found" out of Save,
// and the AI's GitHub Git got the socket's generic failure, with no stage to say the command never ran.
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

    // A Vibe64 Git session's Save, where each person has their own account, needs no GitHub sign-in: it saves with no
    // Git config of theirs to read, under a stand-in named after them, never after the workspace service it runs as.
    const managed = sessionSource(root, "managed-gone", {
      repository_mode: "managed_git",
      source_remote_url: path.join(root, "canonical-repository", "repository.git")
    });
    await mkdir(managed.metadata.source_path, { recursive: true });
    const managedService = serviceForSession(managed, {
      env: { VIBE64_GITHUB_ACCOUNT_MODE: "user" }, osUserResolver, runGatewayCommand: gateway.runGatewayCommand
    });
    const managedSave = await managedService.sessionWorkSaveContext({ createsCommits: true, session: managed, vibe64User: { username: user } });
    assert.equal(managedSave.ok, true, managedSave.error);
    const serviceHome = path.join(root, "service-home");
    await mkdir(serviceHome, { recursive: true });
    assert.equal(workspaceServiceSaveEnv(serviceHome, managedSave.commandOptions).GIT_AUTHOR_NAME, `${user} via Vibe64`);
    assert.equal(gateway.calls.identity, 0);
  });
});
