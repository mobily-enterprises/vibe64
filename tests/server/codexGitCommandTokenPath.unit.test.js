// The path of an agent's Git or gh command that carries the session's GitHub token, called as the editor's
// control route calls it (codexGitCommand.js run()): which commands carry it, whose identity and token they read,
// what a cached token outlives, the repository config read, and exactly what the command runs with.

import { silentLogger } from "@jskit-ai/kernel/server/runtime/logger";
import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { currentOsUser } from "@local/vibe64-core/server/osUserIdentity";
import { VIBE64_RUNTIME_NAMESPACE_ENV } from "@local/studio-terminal-core/server/studioRuntimeIdentity";
import { createCodexGitCommandService } from "@local/vibe64-terminals/server/codexGitCommand";
import { PUSH_CHECK_ENV, PUSH_CHECK_SCRIPT } from "../../packages/vibe64-terminals/src/server/gitPushCheck.js";
import { withTemporaryRoot } from "./vibe64TestHelpers.js";
import { githubSession, serviceForSession, sessionSource } from "./codexGitCommandFixtures.js";

process.env[VIBE64_RUNTIME_NAMESPACE_ENV] = "unit-owner";

const TOKEN = "secret-github-token";
const REFUSED = "vibe64_codex_git_command_token_refused";
// The service's own env: the workspace the gateway is told, and no account mode or debug logging of the test host's.
const ENV = Object.freeze({ VIBE64_WORKSPACE: "example-workspace" });
// What every command with the token runs with (githubTokenGit.js), written out.
const TOKEN_COMMAND_ENV = Object.freeze({
  GIT_ALLOW_PROTOCOL: "https",
  GIT_CONFIG_PARAMETERS: "'commit.gpgSign'='false' 'core.askPass'='' 'core.fsmonitor'='false' " +
    "'core.hooksPath'='/dev/null' 'fetch.recurseSubmodules'='false' 'merge.verifySignatures'='false' " +
    "'push.gpgSign'='false' 'push.recurseSubmodules'='no' 'submodule.recurse'='false'",
  GIT_EDITOR: ":",
  GIT_SEQUENCE_EDITOR: ":"
});

const isTokenRead = (request) => request.command === "gh" && request.args[0] === "auth";
const isIdentityRead = (request) => request.actor === "owner-user" && request.command === "git";
const isConfigRead = (request) => request.purpose === "codex" && request.args.includes("--list");
const isCommand = (request) => !isTokenRead(request) && !isIdentityRead(request) && !isConfigRead(request);

const base64 = (text) => Buffer.from(text).toString("base64");

// A gateway that answers the token read, the person's Git identity read, the repository's config read and the
// command itself, each as `answers` says (by default: the token, Ana Diaz, no config, success), and records them all.
function scriptedGateway(answers = {}) {
  const calls = [];
  const answer = (kind, request, fallback) => (answers[kind] ? answers[kind](request) : fallback);
  return {
    calls,
    of: (match) => calls.filter(match),
    async runGatewayCommand(request) {
      calls.push(request);
      if (isTokenRead(request)) return answer("token", request, { exitCode: 0, ok: true, stdout: `${TOKEN}\n` });
      if (isIdentityRead(request)) {
        return answer("identity", request, { exitCode: 0, ok: true, stdout: "user.name Ana Diaz\nuser.email ana@example.test\n" });
      }
      if (isConfigRead(request)) return answer("config", request, { exitCode: 0, ok: true, stdout: "" });
      return answer("command", request, { exitCode: 0, ok: true, stdout: "" });
    }
  };
}

async function githubFixture(root, sessionId, { gateway = scriptedGateway(), ...options } = {}) {
  const session = githubSession(root, sessionId);
  const source = session.metadata.source_path;
  await mkdir(source, { recursive: true });
  const service = serviceForSession(session, { env: ENV, runGatewayCommand: gateway.runGatewayCommand, ...options });
  const run = (command, args, extra = {}) => service.run({ args, command, cwd: source, sessionId: session.sessionId, ...extra });
  return { gateway, run, service, session, source };
}

// The fixtures' service with the person's account found by `osUserResolver`, which they do not take.
function serviceWithResolver(session, runGatewayCommand, osUserResolver) {
  return createCodexGitCommandService({
    env: ENV,
    logger: silentLogger,
    osUserResolver,
    project: {
      currentProjectSlug: () => "",
      async createSessionStore() {
        return {
          mutateSession: (_sessionId, operation) => operation(),
          readMetadataValue: async (_sessionId, name) => session.metadata[name] || "",
          readMetadataValues: async (_sessionId, names) => Object.fromEntries(names.map((name) => [name, session.metadata[name] || ""])),
          writeMetadataValue: async (_sessionId, name, value) => { session.metadata[name] = value; },
          readSessionSourceDescriptor: async (sessionId) => ({ metadata: { ...session.metadata }, sessionId })
        };
      }
    },
    runGatewayCommand
  });
}

function pick(record, names) {
  return Object.fromEntries(names.map((name) => [name, record[name]]));
}

test("an actor recorded for another session, or gh outside the source, is refused before anything runs", async () => {
  await withTemporaryRoot(async (root) => {
    const { gateway, run, session } = await githubFixture(root, "mismatch-session");
    session.metadata.session_git_command_actor_session_id = "other-session";
    const mismatch = await run("git", ["fetch", "origin"]);
    assert.equal(mismatch.code, "vibe64_codex_git_actor_session_mismatch");
    session.metadata.session_git_command_actor_session_id = session.sessionId;

    const elsewhere = path.join(root, "elsewhere");
    await mkdir(elsewhere);
    const outside = await run("gh", ["pr", "list"], { cwd: elsewhere });
    assert.equal(outside.code, "vibe64_codex_git_command_cwd_invalid");
    assert.equal(outside.statusCode, 403);
    assert.deepEqual(gateway.calls, [], "nothing ran and no token was read");
  });
});

test("remote and clone carry the token with no speaker read; a repository on this computer needs none, a GitHub --repo does, and a non-GitHub session's fetch is local", async () => {
  await withTemporaryRoot(async (root) => {
    const { gateway, run } = await githubFixture(root, "carry-session");
    for (const args of [["push", "--repo=../scratch", "main"], ["fetch", "~/x.git"]]) {
      const result = await run("git", args, { runsLocally: true });
      assert.equal(result.ok, true, result.error);
      assert.ok(result.local, `${args.join(" ")} runs as real Git in the session`);
    }
    assert.equal(gateway.of(isTokenRead).length, 0, "no token was read");
    assert.equal(gateway.of(isCommand).length, 0, "nothing ran in the editor");

    // A session of its own, whose speaker no earlier command has read.
    const github = await githubFixture(root, "carry-github-session");
    for (const args of [["remote", "-v"], ["clone", "https://github.com/owner/other.git", "other"], ["push", "--repo=https://github.com/o/r.git", "main"]]) {
      github.gateway.calls.length = 0;
      const result = await github.run("git", args);
      assert.equal(result.ok, true, result.error);
      const ran = github.gateway.of(isCommand).at(-1);
      assert.equal(ran.args.at(-1), args.at(-1), args.join(" "));
      assert.equal(ran.gitAuthToken, TOKEN, `${args.join(" ")} carries the token`);
      assert.equal(ran.gitTransport, "github-token");
      if (args[0] !== "push") assert.equal(github.gateway.of(isIdentityRead).length, 0, `${args[0]} reads no speaker`);
      // A clone makes its repository: the one it runs in has no config to read.
      if (args[0] === "clone") assert.equal(github.gateway.of(isConfigRead).length, 0);
    }

    const plain = sessionSource(root, "plain-session");
    await mkdir(plain.metadata.source_path, { recursive: true });
    const plainGateway = scriptedGateway();
    const plainService = serviceForSession(plain, { env: ENV, runGatewayCommand: plainGateway.runGatewayCommand });
    const fetched = await plainService.run({ args: ["fetch", "origin"], command: "git", runsLocally: true, sessionId: plain.sessionId });
    assert.equal(fetched.ok, true, fetched.error);
    assert.ok(fetched.local, "real Git in the session runs it");
    assert.deepEqual(plainGateway.calls, [], "no token and nothing in the editor");
  });
});

test("option scanning stops at --, bare gh runs, and every refusal of a command with the token is a 403", async () => {
  await withTemporaryRoot(async (root) => {
    const { gateway, run } = await githubFixture(root, "options-session");
    const pushed = await run("git", ["push", "origin", "--", "--exec=x"]);
    assert.equal(pushed.ok, true, pushed.error);
    assert.deepEqual(gateway.of(isCommand).at(-1).args.slice(-4), ["push", "origin", "--", "--exec=x"]);

    const bare = await run("gh", []);
    assert.equal(bare.ok, true, bare.error);
    const ran = gateway.of(isCommand).at(-1);
    assert.equal(ran.command, "gh");
    assert.deepEqual(ran.args, []);

    for (const [command, args, env] of [
      ["gh", ["tool"], {}],
      ["gh", ["auth", "status"], {}],
      ["git", ["-c", "credential.helper=!cat", "fetch", "origin"], {}],
      ["git", ["push", "--exec", "sh", "origin", "main"], {}],
      ["git", ["fetch", "origin"], { GIT_SSH_COMMAND: "id" }]
    ]) {
      const refused = await run(command, args, { env });
      assert.equal(refused.code, REFUSED, `${command} ${args.join(" ")}`);
      assert.equal(refused.statusCode, 403, `${command} ${args.join(" ")}`);
    }
  });
});

test("a pull or push reads who last spoke first: a failed read stops it before any token read, and a pull runs as that person, the read within the budget", async () => {
  await withTemporaryRoot(async (root) => {
    let identityFails = true;
    const gateway = scriptedGateway({
      identity: () => identityFails
        ? { code: "vibe64_command_timed_out", exitCode: 1, ok: false, stdout: "", timedOut: true }
        : { exitCode: 0, ok: true, stdout: "user.name Ana Diaz\nuser.email ana@example.test\n" }
    });
    const { run } = await githubFixture(root, "speaker-session", { commandBudgetMs: 20_000, gateway });
    const stopped = await run("git", ["push", "origin", "main"]);
    assert.equal(stopped.code, "vibe64_session_git_author_unavailable");
    assert.equal(stopped.diagnostic.stage, "identity");
    assert.equal(gateway.of(isTokenRead).length, 0, "no token was read");
    assert.equal(gateway.of(isCommand).length, 0, "nothing was pushed");

    identityFails = false;
    gateway.calls.length = 0;
    const pulled = await run("git", ["pull", "origin", "main"]);
    assert.equal(pulled.ok, true, pulled.error);
    const [identity] = gateway.of(isIdentityRead);
    // The service's own budget bounds it, not the identity read's 30 seconds.
    assert.ok(identity.timeout > 19_000 && identity.timeout <= 20_000, String(identity.timeout));
    const ran = gateway.of(isCommand).at(-1);
    assert.deepEqual(ran.personGitIdentity, { email: "ana@example.test", name: "Ana Diaz" });
    assert.equal(ran.userKey, currentOsUser().username);
  });
});

test("the token is read as the person in their own home; an empty answer is not ready, a failed read is never cached, and a home that cannot be found stops the command", async () => {
  await withTemporaryRoot(async (root) => {
    const session = githubSession(root, "token-read-session");
    await mkdir(session.metadata.source_path, { recursive: true });
    const home = path.join(root, "home");
    await mkdir(home);
    const tokenAnswers = [
      { exitCode: 0, ok: true, stdout: "\n" },
      { exitCode: 1, ok: false, stderr: "not signed in to github.com" }
    ];
    const gateway = scriptedGateway({ token: () => tokenAnswers.shift() || { exitCode: 0, ok: true, stdout: `${TOKEN}\n` } });
    const service = serviceWithResolver(session, gateway.runGatewayCommand, async (username) => ({ ...currentOsUser(), home, username }));
    const fetch = () => service.run({ args: ["fetch", "origin"], command: "git", sessionId: session.sessionId });

    const empty = await fetch();
    assert.equal(empty.code, "vibe64_codex_git_command_github_auth_unavailable");
    assert.equal(empty.statusCode, 403);
    assert.equal(empty.error, "GitHub authentication is not ready for this Vibe64 account.");
    const failed = await fetch();
    assert.equal(failed.code, "vibe64_codex_git_command_github_auth_unavailable");
    assert.equal(failed.error, "not signed in to github.com");
    assert.equal(gateway.of(isCommand).length, 0);
    assert.equal((await fetch()).ok, true);
    assert.equal((await fetch()).ok, true);
    assert.equal(gateway.of(isTokenRead).length, 3, "each failed read is read again; the answered one is reused");
    const read = gateway.of(isTokenRead)[0];
    assert.deepEqual(pick(read, ["actor", "allowedRoots", "cwd", "envPolicy", "gitTransport", "runtimes"]), {
      actor: "owner-user", allowedRoots: [home], cwd: home, envPolicy: "auth", gitTransport: "none", runtimes: ["gh"]
    });

    const homeless = scriptedGateway();
    const lost = serviceWithResolver(session, homeless.runGatewayCommand, async (username) => ({ ...currentOsUser(), home: "", username }));
    const refused = await lost.run({ args: ["fetch", "origin"], command: "git", sessionId: session.sessionId });
    assert.equal(refused.code, "vibe64_credential_home_required");
    assert.equal(refused.diagnostic.stage, "github-account");
    assert.deepEqual(homeless.calls, [], "no token was read");
  });
});

test("an agent's Git rejected by GitHub drops the cached token; any other failure keeps it and returns as a failed command with its exit code", async () => {
  await withTemporaryRoot(async (root) => {
    const failures = [
      "fatal: unable to access 'https://github.com/owner/repo.git/': The requested URL returned error: 401\n",
      "remote: Invalid username or token. Password authentication is not supported.\n",
      "fatal: couldn't find remote ref nope\n"
    ];
    const gateway = scriptedGateway({
      command: () => failures.length
        ? { exitCode: 128, ok: false, outputEncoding: "base64", stderr: base64(failures.shift()) }
        : { exitCode: 0, ok: true, stdout: "" }
    });
    const { run } = await githubFixture(root, "drop-session", { gateway });
    const tokenReads = [];
    const results = [];
    for (let index = 0; index < 4; index += 1) {
      results.push(await run("git", ["fetch", "origin"]));
      tokenReads.push(gateway.of(isTokenRead).length);
    }
    assert.deepEqual(tokenReads, [1, 2, 3, 3]);
    const [, , other, last] = results;
    assert.equal(other.ok, false);
    assert.equal(other.code, "vibe64_codex_git_command_failed");
    assert.equal(other.exitCode, 128);
    assert.equal(other.timedOut, false);
    assert.equal(last.ok, true);
  });
});

test("the repository config read keeps the command's global options and refuses gh by a filter driver, a pull by a merge strategy, and a read that fails", async () => {
  await withTemporaryRoot(async (root) => {
    let config = { exitCode: 0, ok: true, stdout: "" };
    const gateway = scriptedGateway({ config: () => config });
    const { run: runHere, source } = await githubFixture(root, "config-session", { gateway });

    const fetched = await runHere("git", ["-c", "http.postBuffer=524288000", "fetch", "origin"]);
    assert.equal(fetched.ok, true, fetched.error);
    const [read] = gateway.of(isConfigRead);
    assert.deepEqual(read.args, ["-c", "http.postBuffer=524288000", "config", "--list", "--includes", "--show-scope", "--show-origin", "-z"]);
    assert.deepEqual(pick(read, ["cwd", "gitTransport", "runtimes"]), { cwd: source, gitTransport: "anonymous", runtimes: ["git"] });

    gateway.calls.length = 0;
    config = { exitCode: 0, ok: true, stdout: "local\0file:.git/config\0filter.x.smudge\ncat\0" };
    const filtered = await runHere("gh", ["pr", "list"]);
    assert.equal(filtered.code, REFUSED);
    assert.equal(filtered.statusCode, 403);
    assert.ok(filtered.error.includes("sets filter.x.smudge (.git/config), a filter program Git runs"), filtered.error);

    config = { exitCode: 0, ok: true, stdout: "local\0file:.git/config\0pull.octopus\nevil\0" };
    const octopus = await runHere("git", ["pull", "origin", "main"]);
    assert.equal(octopus.code, REFUSED);
    assert.ok(octopus.error.includes("sets pull.octopus (.git/config), a merge strategy"), octopus.error);

    config = { exitCode: 128, ok: false, stderr: "fatal: bad config line 3 in file .git/config" };
    const unread = await runHere("git", ["fetch", "origin"]);
    assert.equal(unread.code, REFUSED);
    assert.match(unread.error, /could not read this repository's Git config.*bad config line 3/u);
    assert.equal(gateway.of(isCommand).length, 0, "none of them ran");
  });
});

test("a command with the token runs with what switches programs off, from its folder, as the AI's Git or gh of the project", async () => {
  await withTemporaryRoot(async (root) => {
    const { gateway, run, session, source } = await githubFixture(root, "request-session", { currentProjectSlug: () => "shop" });
    const folder = path.join(source, "pkg");
    await mkdir(folder);
    const user = currentOsUser().username;
    const shared = {
      actor: "app", allowedRoots: [source], envPolicy: "auth", mode: "capture", outputEncoding: "base64",
      project: { ownerUserKey: user, workspace: "example-workspace" }, purpose: "github", runtimes: ["git", "gh"], userKey: user
    };
    const fields = [...Object.keys(shared), "args", "command", "cwd", "env", "execution", "gitAuthToken", "gitSafeDirectories", "gitTransport"];

    assert.equal((await run("git", ["fetch", "origin"], { cwd: folder })).ok, true);
    const git = gateway.of(isCommand).at(-1);
    assert.deepEqual(pick(git, fields), {
      ...shared,
      args: ["fetch", "origin"],
      command: "git",
      cwd: folder,
      env: TOKEN_COMMAND_ENV,
      execution: { label: "Running Git for the AI", operationId: "agent-git", projectSlug: "shop" },
      gitAuthToken: TOKEN,
      gitSafeDirectories: [source, folder],
      gitTransport: "github-token"
    });
    assert.equal(git.session.sourcePath, source);
    assert.equal(git.session.sessionId, session.sessionId);

    assert.equal((await run("gh", ["pr", "list"])).ok, true);
    const gh = gateway.of(isCommand).at(-1);
    assert.deepEqual(pick(gh, fields), {
      ...shared,
      args: ["pr", "list"],
      command: "gh",
      cwd: source,
      env: { GH_TOKEN: TOKEN, ...TOKEN_COMMAND_ENV },
      execution: { label: "Running GitHub CLI for the AI", operationId: "agent-gh", projectSlug: "shop" },
      gitAuthToken: "",
      gitSafeDirectories: [source, source],
      gitTransport: "none"
    });
    assert.equal("GIT_DIR" in gh.env, false);
  });
});

test("a push with the token tells its check the session's canonical and base commits that are object ids, and this Node", async () => {
  await withTemporaryRoot(async (root) => {
    const { gateway, run, session } = await githubFixture(root, "push-check-session");
    const canonical = "a".repeat(40);
    const base = "b".repeat(64);
    Object.assign(session.metadata, { base_commit: "not-a-commit", canonical_commit: canonical });
    assert.equal((await run("git", ["push", "origin", "main"])).ok, true);
    Object.assign(session.metadata, { base_commit: base });
    assert.equal((await run("git", ["push", "origin", "main"])).ok, true);
    const [first, second] = gateway.of(isCommand).map((request) => request.env);
    assert.equal(first[PUSH_CHECK_ENV.known], canonical);
    assert.equal(second[PUSH_CHECK_ENV.known], `${canonical} ${base}`);
    assert.equal(second[PUSH_CHECK_ENV.node], process.execPath);
    assert.equal(second[PUSH_CHECK_ENV.script], PUSH_CHECK_SCRIPT);
    assert.deepEqual(JSON.parse(second[PUSH_CHECK_ENV.people]), [{ email: "ana@example.test", name: "Ana Diaz" }]);
  });
});
