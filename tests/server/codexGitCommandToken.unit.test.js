// A command of the AI's that carries the session's GitHub token runs no
// program the AI chose (codexGitCommandToken.js).

import { silentLogger } from "@jskit-ai/kernel/server/runtime/logger";
import assert from "node:assert/strict";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { currentOsUser } from "@local/vibe64-core/server/osUserIdentity";
import { VIBE64_RUNTIME_NAMESPACE_ENV } from "@local/studio-terminal-core/server/studioRuntimeIdentity";
import { SESSION_SOURCE_PATH_AUTHORITY_MANAGED } from "@local/vibe64-core/server/sessionSourcePath";
import { createCodexGitCommandService, prepareCodexGitCommand } from "@local/vibe64-terminals/server/codexGitCommand";
import { PUSH_CHECK_ENV, PUSH_CHECK_HOOKS_DIR, PUSH_CHECK_SCRIPT } from "../../packages/vibe64-terminals/src/server/gitPushCheck.js";
import { withTemporaryRoot } from "./vibe64TestHelpers.js";
import { githubTokenTransportFixture, runProcess } from "./githubTokenTransportFixture.js";

process.env[VIBE64_RUNTIME_NAMESPACE_ENV] = "unit-owner";

const TOKEN = "secret-github-token";
const REFUSED = "vibe64_codex_git_command_token_refused";

function githubSession(root, username = currentOsUser().username) {
  const sessionId = "token-session";
  const sourcePath = path.join(root, "managed", "sessions", "active", sessionId, "source");
  return {
    id: sessionId,
    metadata: {
      github_repository: "owner/repo",
      session_git_command_actor_reason: "unit-test",
      session_git_command_actor_scope: "user",
      session_git_command_actor_session_id: sessionId,
      session_git_command_actor_source_root: sourcePath,
      session_git_command_actor_thread_id: "thread-1",
      session_git_command_actor_user_key: username,
      session_git_command_actor_workdir: sourcePath,
      source_kind: "session_clone",
      source_path: sourcePath,
      source_path_authority: SESSION_SOURCE_PATH_AUTHORITY_MANAGED,
      source_remote_url: "https://github.com/owner/repo.git"
    },
    sessionId
  };
}

function serviceForSession(session, runGatewayCommand, options = {}) {
  return createCodexGitCommandService({
    ...options,
    env: process.env,
    logger: silentLogger,
    project: {
      currentProjectSlug: () => "",
      async createSessionStore() {
        return {
          mutateSession: (_sessionId, operation) => operation(),
          async readMetadataValue(_sessionId, name) {
            return session.metadata[name] || "";
          },
          async readMetadataValues(_sessionId, names) {
            return Object.fromEntries(names.map((name) => [name, session.metadata[name] || ""]));
          },
          async writeMetadataValue(_sessionId, name, value) {
            session.metadata[name] = value;
          },
          async readSessionSourceDescriptor(sessionId) {
            return { metadata: { ...session.metadata }, sessionId };
          }
        };
      }
    },
    runGatewayCommand
  });
}

const isTokenRead = (request) => request.command === "gh" && request.args[0] === "auth";

// Checks every row, then fails once naming each row that failed, so a rule
// that lets cases through shows all of them.
async function eachRow(rows, check) {
  const failed = [];
  for (const row of rows) {
    try {
      await check(...row);
    } catch (error) {
      failed.push(`${JSON.stringify(row.slice(0, 2))}: ${String(error.message).split("\n")[0]}`);
    }
  }
  assert.deepEqual(failed, []);
}

const IDENTITY = "GIT_AUTHOR_IDENT=A <a@example.test> 1 +0000\nGIT_COMMITTER_IDENT=A <a@example.test> 1 +0000\n";

// A gateway that answers the token read and who the AI's commits name, and runs nothing else.
function recordingGateway(calls) {
  return async (request) => {
    calls.push(request);
    if (isTokenRead(request)) return { exitCode: 0, ok: true, stdout: `${TOKEN}\n` };
    return { exitCode: 0, ok: true, stdout: request.args[0] === "var" ? IDENTITY : "" };
  };
}

test("a command with the session's GitHub token refuses an option, a shell variable or a gh command that names a program, before anything runs", async () => {
  await withTemporaryRoot(async (root) => {
    const session = githubSession(root);
    const source = session.metadata.source_path;
    await mkdir(source, { recursive: true });
    const calls = [];
    const service = serviceForSession(session, recordingGateway(calls));
    const run = (command, args, env = {}) => service.run({ args, command, cwd: source, env, sessionId: session.sessionId });
    const clone = "https://github.com/owner/other.git";
    await eachRow([
      ["git", ["-c", "credential.helper=!cat", "fetch", "origin"], {}, /-c credential\.helper/u],
      ["git", ["-c", "core.sshCommand=ssh -oProxyCommand=id", "fetch"], {}, /core\.sshCommand/u],
      ["git", ["-c", "core.hooksPath=.husky", "push", "origin", "main"], {}, /core\.hooksPath/u],
      ["git", ["-c", "include.path=/tmp/more", "pull"], {}, /include\.path/u],
      ["git", ["-c", "http.sslVerify=false", "fetch"], {}, /TLS setting/u],
      ["git", ["--config-env=core.askPass=VIBE64_GIT_AUTH_TOKEN", "fetch"], {}, /--config-env/u],
      ["git", ["--config-env", "credential.helper=VIBE64_GIT_AUTH_TOKEN", "fetch"], {}, /--config-env/u],
      ["git", ["--exec-path=/tmp/programs", "push", "origin", "main"], {}, /--exec-path/u],
      ["git", ["fetch", "--upload-pack=sh -c id", "origin"], {}, /--upload-pack/u],
      ["git", ["fetch", "--upload=sh", "origin"], {}, /--upload-pack/u],
      ["git", ["ls-remote", "-u", "sh", "origin"], {}, /-u names the program/u],
      ["git", ["clone", "-u", "sh", clone], {}, /-u names the program/u],
      ["git", ["clone", "--template=/tmp/hooks", clone], {}, /copies hooks/u],
      ["git", ["clone", "-c", "filter.x.smudge=cat", clone], {}, /filter\.x\.smudge is a filter program/u],
      ["git", ["push", "--receive-pack=sh", "origin", "main"], {}, /--receive-pack/u],
      ["git", ["push", "--exec", "sh", "origin", "main"], {}, /--exec/u],
      ["git", ["push", "--signed", "origin", "main"], {}, /signing program/u],
      ["git", ["push", "--recurse-submodules=on-demand", "origin", "main"], {}, /submodules/u],
      ["git", ["fetch", "--recurse-submodules", "origin"], {}, /submodules/u],
      ["git", ["pull", "-S", "origin", "main"], {}, /signing program/u],
      ["git", ["pull", "--verify-signatures", "origin", "main"], {}, /signing program/u],
      ["git", ["pull", "-s", "evil", "origin", "main"], {}, /merge strategy/u],
      ["git", ["pull", "--strategy=evil", "origin", "main"], {}, /merge strategy/u],
      ["git", ["fetch"], { GIT_SSH_COMMAND: "ssh -oProxyCommand=id" }, /env -u GIT_SSH_COMMAND git/u],
      ["git", ["push"], { GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "core.sshCommand", GIT_CONFIG_VALUE_0: "id" }, /GIT_CONFIG_COUNT/u],
      ["git", ["fetch"], { GIT_EXEC_PATH: "/tmp/programs" }, /GIT_EXEC_PATH/u],
      ["gh", ["auth", "token"], {}, /gh auth shows or changes/u],
      ["gh", ["auth", "status", "--show-token"], {}, /gh auth shows or changes/u],
      ["gh", ["alias", "set", "co", "!cat"], {}, /gh alias is not one/u],
      ["gh", ["extension", "install", "owner/gh-tool"], {}, /gh extension is not one/u],
      ["gh", ["config", "set", "http_unix_socket", "/tmp/socket"], {}, /gh config is not one/u],
      ["gh", ["tool"], {}, /gh tool is not one/u],
      ["gh", ["codespace", "ssh"], {}, /gh codespace is not one/u],
      ["gh", ["pr", "list"], { GIT_ASKPASS: "/tmp/askpass" }, /GIT_ASKPASS/u]
    ], async (command, args, env, shown) => {
      const result = await run(command, args, env);
      assert.equal(result.code, REFUSED, `${result.code || "ran"} ${result.error || ""}`);
      assert.match(result.error, shown);
      assert.match(result.error, /[Ll]eave it out|use one of those|unset it|Use gh's own commands|signs in to GitHub in Vibe64/u);
    });
    assert.deepEqual(calls, [], "nothing ran and no token was read");

    // Git's own options and harmless config still run, with what the token
    // command switches off.
    await eachRow([
      ["git", ["push", "-u", "origin", "main"], {}],
      ["git", ["fetch", "-u", "origin"], {}],
      ["git", ["pull", "--verify", "-s", "ort", "-X", "ours", "origin", "main"], {}],
      ["git", ["-c", "http.postBuffer=524288000", "push", "origin", "main"], {}],
      ["git", ["push", "--recurse-submodules=no", "--no-signed", "-o", "--exec=not-an-option", "origin", "main"], {}],
      ["git", ["clone", "-c", "core.autocrlf=false", clone, "other"], {}],
      ["git", ["fetch", "origin"], { GIT_CONFIG_COUNT: "0" }],
      ["gh", ["pr", "list"], {}],
      ["gh", ["api", "user"], {}]
    ], async (command, args, env) => {
      calls.length = 0;
      const result = await run(command, args, env);
      assert.equal(result.ok, true, result.error);
      const ran = calls.at(-1);
      // A push names Vibe64's check as its only hooks, after every option of the AI's (gitPushCheck.js).
      const at = args.indexOf("push");
      assert.deepEqual(ran.args, at < 0 ? args : [...args.slice(0, at), "-c", `core.hooksPath=${PUSH_CHECK_HOOKS_DIR}`, ...args.slice(at)]);
      if (at >= 0) assert.equal(ran.env[PUSH_CHECK_ENV.script], PUSH_CHECK_SCRIPT);
      assert.equal(ran.env.GIT_ALLOW_PROTOCOL, "https");
      assert.match(ran.env.GIT_CONFIG_PARAMETERS || "", /'core\.hooksPath'='\/dev\/null'/u);
      assert.equal(ran.env.GIT_EDITOR, ":");
      if (command === "gh") assert.equal(ran.env.GH_TOKEN, TOKEN);
      else assert.equal(ran.gitAuthToken, TOKEN);
    });
  });
});

test("only Git commands that reach GitHub carry the token; the rest are real Git in the session, with the shell's own options and variables and the repository's hooks", async () => {
  await withTemporaryRoot(async (root) => {
    const session = githubSession(root);
    const source = session.metadata.source_path;
    await mkdir(source, { recursive: true });
    const calls = [];
    const service = serviceForSession(session, recordingGateway(calls));
    await eachRow([
      // `git credential fill` printed the token with it.
      [["credential", "fill"], "protocol=https\nhost=github.com\n\n"],
      [["submodule", "foreach", "env"]],
      [["show-me-the-token"]],
      [["fetch", path.join(root, "elsewhere.git")]],
      [["pull", "../scratch", "main"]],
      [["push", "file:///tmp/scratch", "main"]],
      [["-c", "core.hooksPath=.husky", "-c", "core.sshCommand=id", "commit", "--allow-empty", "-m", "x"]]
    ], async (args, inputText = "") => {
      calls.length = 0;
      const result = await service.run({
        args,
        command: "git",
        cwd: source,
        env: { GIT_SSH_COMMAND: "id" },
        inputBase64: Buffer.from(inputText).toString("base64"),
        runsLocally: true,
        sessionId: session.sessionId
      });
      assert.equal(result.ok, true, result.error);
      assert.equal(calls.some(isTokenRead), false, "read no token");
      // The editor runs nothing but, for a write, who its commits name.
      const identityRead = (request) => request.args[0] === "var" || (request.actor === "owner-user" && request.args[0] === "config");
      assert.deepEqual(calls.filter((request) => !identityRead(request)), [], "ran nothing in the editor");
      assert.ok(path.isAbsolute(result.local.git));
      assert.equal(result.local.env.GIT_SSH_COMMAND, undefined, "the shell's own stays, untouched");
      assert.equal(result.local.config.some(([key]) => /^(?:core|credential)\./u.test(key)), false);
      assert.equal(result.stderr, undefined);
    });
    // GIT_CONFIG_COUNT is the shell's own to give: real Git adds the editor's entries after it.
    const counted = await service.run({ args: ["status"], command: "git", cwd: source, runsLocally: true, sessionId: session.sessionId,
      env: { GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "core.pager", GIT_CONFIG_VALUE_0: "cat" } });
    assert.equal(counted.ok, true, counted.error);
    assert.equal(counted.stderr, undefined);
    calls.length = 0;
    assert.equal((await service.run({ args: ["fetch", "origin"], command: "git", cwd: source, sessionId: session.sessionId })).ok, true);
    assert.equal(calls.filter(isTokenRead).length, 1);
    assert.equal(calls.at(-1).gitTransport, "github-token");
  });
});

// Git's "not set" is Git's own exit 1. The gateway refusing to run the read at all (here, no helper to run a command as
// the person's account) answers exit 1 as well, with its code, and is a failed read: the AI's commit stops, as Save does,
// rather than naming a stand-in that a push with the token then refuses.
test("a person's Git identity read the gateway could not run stops the AI's commit, never reading as \"not set\"", async () => {
  await withTemporaryRoot(async (root) => {
    const session = githubSession(root, "fixture-person");
    const source = session.metadata.source_path;
    await mkdir(source, { recursive: true });
    const home = path.join(root, "home");
    await mkdir(home);
    const service = serviceForSession(session, async (request) => request.actor === "owner-user"
      ? { code: "vibe64_exec_helper_unavailable", error: "no helper", exitCode: 1, ok: false, stderr: "no helper", stdout: "" }
      : { exitCode: 0, ok: true, stdout: "" }, { osUserResolver: async (username) => ({ ...currentOsUser(), home, username }) });
    const result = await service.run({
      args: ["commit", "--allow-empty", "-m", "x"], command: "git", cwd: source, runsLocally: true, sessionId: session.sessionId
    });
    assert.equal(result.code, "vibe64_session_git_author_unavailable", `${result.code || "ran"} ${result.error || ""}`);
    assert.equal(session.metadata.session_git_identities, undefined, "no stand-in was recorded");
  });
});

// The session's source served by a stand-in GitHub (githubTokenTransportFixture.js), through the AI's managed Git.
// The session's person has an account of their own, as each person does where the AI runs as none of them, whose home
// is the test's own: their Git config there is the fixture's, which names Fixture.
const PERSON = "fixture-person";

async function tokenTransportFixture(root, serviceOptions = {}) {
  const session = githubSession(root, PERSON);
  const source = session.metadata.source_path;
  const fixture = await githubTokenTransportFixture(root, source);
  const home = path.join(root, "home");
  await mkdir(home);
  const calls = [];
  const service = serviceForSession(session, async (request) => {
    calls.push(request);
    return isTokenRead(request) ? { exitCode: 0, ok: true, stdout: `${TOKEN}\n` } : fixture.runGateway(request);
  }, { osUserResolver: async (username) => ({ ...currentOsUser(), home, username }), ...serviceOptions });
  const run = (args, { command = "git", env = {} } = {}) => service.run({ args, command, cwd: source, env, runsLocally: true, sessionId: session.sessionId });
  return { ...fixture, calls, root, run, session, source };
}

// Plain Git in `cwd` whose commits name `name` (the fixture's own name is Fixture, the session's speaker here).
async function gitAs(fixture, cwd, args, name = "Fixture", input = "") {
  const email = `${name.toLowerCase()}@example.${name === "Fixture" ? "invalid" : "test"}`;
  const result = await runProcess("git", args, {
    cwd,
    env: {
      GIT_AUTHOR_EMAIL: email, GIT_AUTHOR_NAME: name, GIT_COMMITTER_EMAIL: email, GIT_COMMITTER_NAME: name,
      GIT_CONFIG_GLOBAL: path.join(fixture.root, "global.gitconfig"), GIT_CONFIG_NOSYSTEM: "1", HOME: fixture.root,
      PATH: process.env.PATH
    },
    input
  });
  assert.equal(result.exitCode, 0, `git ${args.join(" ")}: ${result.stderr}`);
  return result.stdout.trim();
}

// What a refused push says, wherever it says it.
function pushText(result) {
  return [result.code, result.error, Buffer.from(result.stderr || "", result.outputEncoding === "base64" ? "base64" : "utf8").toString()]
    .filter(Boolean).join("\n");
}

// The stand-in GitHub's branches.
async function remoteBranches(fixture) {
  return (await runProcess("git", ["for-each-ref", "--format=%(refname:short) %(objectname)", "refs/heads"], { cwd: fixture.bare })).stdout;
}

// A session whose first push recorded who its commits name (Fixture), then a commit by someone who never spoke.
async function strangerFixture(root) {
  const fixture = await tokenTransportFixture(root);
  await gitAs(fixture, fixture.source, ["commit", "--quiet", "--allow-empty", "-m", "fixture"]);
  const first = await fixture.run(["push", "origin", "HEAD:main"]);
  assert.equal(first.ok, true, pushText(first));
  await gitAs(fixture, fixture.source, ["commit", "--quiet", "--allow-empty", "-m", "mallory"], "Mallory");
  await gitAs(fixture, fixture.source, ["commit", "--quiet", "--allow-empty", "-m", "fixture again"]);
  return fixture;
}

// Each way a push could hide what it sends, on a session of its own: an unseen commit by Mallory, who never spoke.
const HIDDEN_PUSHES = Object.freeze([
  ["quiet, so a dry run lists nothing", async () => ["push", "-q", "origin", "HEAD:main"]],
  ["a dry run undone", async () => ["push", "-n", "--no-dry-run", "origin", "HEAD:main"]],
  ["a source found by its message", async () => ["push", "origin", ":/mallory:refs/heads/searched"]],
  // This repository's own remote-tracking refs say nothing about what the remote has.
  ["a forged remote-tracking ref", async (fixture) => {
    await gitAs(fixture, fixture.source, ["update-ref", "refs/remotes/origin/hidden", "HEAD"]);
    return ["push", "origin", "HEAD:refs/heads/hidden-by-ref"];
  }],
  // A replacement object shows another commit in Mallory's place; Git still sends the real one.
  ["a replacement object", async (fixture) => {
    const { source } = fixture;
    const mallory = await gitAs(fixture, source, ["rev-parse", "HEAD~1"]);
    const tree = await gitAs(fixture, source, ["rev-parse", `${mallory}^{tree}`]);
    const parent = await gitAs(fixture, source, ["rev-parse", `${mallory}~1`]);
    await gitAs(fixture, source, ["replace", mallory, await gitAs(fixture, source, ["commit-tree", tree, "-p", parent, "-m", "mallory"])]);
    return ["push", "origin", "HEAD:refs/heads/replaced"];
  }]
]);

test("a push with the token checks what Git really sends, however its options, refspec or refs try to hide it", async () => {
  await withTemporaryRoot(async (root) => {
    await eachRow(HIDDEN_PUSHES.map(([label, prepare], index) => [label, prepare, index]), async (label, prepare, index) => {
      await mkdir(path.join(root, String(index)));
      const fixture = await strangerFixture(path.join(root, String(index)));
      const args = await prepare(fixture);
      const before = await remoteBranches(fixture);
      const result = await fixture.run(args);
      assert.equal(result.ok, false, "pushed");
      assert.match(pushText(result), /vibe64_codex_git_command_push_identity_refused/u);
      assert.equal(await remoteBranches(fixture), before, "the remote changed");
    });
  });
});

test("a push with the token refuses --no-verify, which would skip its check, before anything runs", async () => {
  await withTemporaryRoot(async (root) => {
    const fixture = await strangerFixture(root);
    const before = await remoteBranches(fixture);
    const skipped = await fixture.run(["push", "--no-verify", "origin", "HEAD:main"]);
    assert.equal(skipped.code, REFUSED);
    assert.match(skipped.error, /--no-verify/u);
    assert.equal(await remoteBranches(fixture), before);
  });
});

// Git skips a hook it cannot run and pushes unchecked, so Vibe64 stops such a push before it starts.
test("a push with the token stops before anything runs when its check cannot run", async () => {
  await withTemporaryRoot(async (root) => {
    const hooks = path.join(root, "unrunnable-hooks");
    await mkdir(hooks);
    await writeFile(path.join(hooks, "pre-push"), "#!/bin/sh\nexit 0\n", { mode: 0o644 });
    const fixture = await tokenTransportFixture(root, { pushCheckHooksDir: hooks });
    await gitAs(fixture, fixture.source, ["commit", "--quiet", "--allow-empty", "-m", "fixture"]);
    const before = await remoteBranches(fixture);
    fixture.calls.length = 0;
    const result = await fixture.run(["push", "origin", "HEAD:main"]);
    assert.equal(result.ok, false, "pushed");
    assert.equal(result.code, "vibe64_codex_git_command_push_identity_refused");
    assert.equal(fixture.calls.some((request) => request.args.includes("push")), false, "no push ran");
    assert.equal(await remoteBranches(fixture), before);
  });
});

test("a push with the token checks every commit it sends, past ten thousand", { timeout: 120_000 }, async () => {
  await withTemporaryRoot(async (root) => {
    const fixture = await strangerFixture(root);
    const base = await gitAs(fixture, fixture.source, ["rev-parse", "HEAD"]);
    const commit = (name) => `commit refs/heads/big\nauthor ${name} <${name.toLowerCase()}@example.invalid> 1700000000 +0000\n` +
      `committer ${name} <${name.toLowerCase()}@example.invalid> 1700000000 +0000\ndata 1\nx\n`;
    const stream = `${commit("Fixture")}from ${base}\n\n${Array.from({ length: 10_000 }, () => commit("Fixture")).join("\n")}\n`;
    await gitAs(fixture, fixture.source, ["fast-import", "--quiet"], "Fixture", stream);
    assert.equal(await gitAs(fixture, fixture.source, ["rev-list", "--count", `${base}..big`]), "10001");
    const result = await fixture.run(["push", "origin", "big:refs/heads/big"]);
    assert.equal(result.ok, false, "pushed");
    assert.match(pushText(result), /vibe64_codex_git_command_push_identity_refused: This push would publish a commit .*Mallory/u);
  });
});

// Decided: work from before the check is judged like any other. The AI's commits then named the person who spoke,
// as now, and that person's first command records them before any push of theirs reads the record.
test("a push with the token judges the session's commits from before the check like any other", async () => {
  await withTemporaryRoot(async (root) => {
    const fixture = await tokenTransportFixture(root);
    const { session, source } = fixture;
    assert.equal(session.metadata.session_git_identities, undefined, "nobody recorded yet");
    await gitAs(fixture, source, ["commit", "--quiet", "--allow-empty", "-m", "the speaker's, from before"]);
    const own = await fixture.run(["push", "origin", "HEAD:refs/heads/older"]);
    assert.equal(own.ok, true, pushText(own));
    await gitAs(fixture, source, ["commit", "--quiet", "--allow-empty", "-m", "someone else's, from before"], "Oldtimer");
    assert.match(pushText(await fixture.run(["push", "origin", "HEAD:refs/heads/newer"])), /push_identity_refused.*Oldtimer/su);
  });
});

test("a push with the token never refuses what the remote has, though this repository's refs are stale, or what the editor made", async () => {
  await withTemporaryRoot(async (root) => {
    const fixture = await tokenTransportFixture(root);
    const { session, source, upstream } = fixture;
    await gitAs(fixture, source, ["commit", "--quiet", "--allow-empty", "-m", "fixture"]);
    const first = await fixture.run(["push", "origin", "HEAD:main"]);
    assert.equal(first.ok, true, pushText(first));
    // A colleague's work on main, which this session took the way Update does (no remote-tracking ref), then more of
    // theirs this repository has not got at all.
    await gitAs(fixture, upstream, ["pull", "--quiet", "--ff-only", "origin", "main"]);
    await gitAs(fixture, upstream, ["commit", "--quiet", "--allow-empty", "-m", "colleague"], "Colleague");
    await gitAs(fixture, upstream, ["push", "--quiet", "origin", "HEAD:main"]);
    await gitAs(fixture, source, ["fetch", "--quiet", fixture.bare, "main:refs/vibe64/canonical/main"]);
    await gitAs(fixture, upstream, ["commit", "--quiet", "--allow-empty", "-m", "colleague later"], "Colleague");
    await gitAs(fixture, upstream, ["push", "--quiet", "origin", "HEAD:main"]);
    await gitAs(fixture, source, ["reset", "--quiet", "--hard", "refs/vibe64/canonical/main"]);
    // A commit the editor made itself (its Update or Save), recorded for the session and on no branch of the remote.
    await gitAs(fixture, source, ["commit", "--quiet", "--allow-empty", "-m", "update"], "Updater");
    session.metadata.canonical_commit = await gitAs(fixture, source, ["rev-parse", "HEAD"]);
    await gitAs(fixture, source, ["commit", "--quiet", "--allow-empty", "-m", "mine"]);
    const pushed = await fixture.run(["push", "origin", "HEAD:refs/heads/feature"]);
    assert.equal(pushed.ok, true, pushText(pushed));
    assert.equal(await gitAs(fixture, fixture.bare, ["rev-parse", "feature"]), await gitAs(fixture, source, ["rev-parse", "HEAD"]));
  });
});

test("fetch, pull and push with the session's token still work and run none of the repository's hooks, fsmonitor or credential helpers", async () => {
  await withTemporaryRoot(async (root) => {
    const fixture = await tokenTransportFixture(root);
    const { git, program, source } = fixture;
    const hooks = path.join(source, ".git", "hooks");
    for (const name of ["pre-push", "reference-transaction", "post-merge", "post-checkout", "post-commit"]) {
      await program(path.join(hooks, name), name);
    }
    await git(source, ["config", "core.fsmonitor", await program(path.join(root, "programs", "fsmonitor"), "fsmonitor")]);
    await git(source, ["config", "credential.helper", `!${await program(path.join(root, "programs", "helper"), "helper")}`]);
    await git(fixture.upstream, ["commit", "--quiet", "--allow-empty", "-m", "upstream change"]);
    await git(fixture.upstream, ["push", "--quiet", "origin", "main"]);
    const upstreamHead = await git(fixture.upstream, ["rev-parse", "HEAD"]);

    const fetched = await fixture.run(["fetch", "origin"]);
    assert.equal(fetched.ok, true, fetched.error || Buffer.from(fetched.stderr || "", "base64").toString());
    assert.equal(await git(source, ["rev-parse", "origin/main"]), upstreamHead);
    // Vibe64's credential helper, the only one, gave the transport the token.
    assert.match(await readFile(fixture.credential, "utf8"), new RegExp(`^password=${TOKEN}$`, "mu"));
    const pulled = await fixture.run(["pull", "--ff-only", "origin", "main"]);
    assert.equal(pulled.ok, true, pulled.error);
    assert.equal(await git(source, ["rev-parse", "HEAD"]), upstreamHead);
    assert.deepEqual(await fixture.programsRun(), [], "no hook, fsmonitor or helper ran");

    // Git run without the token runs them: they are there and run.
    await git(source, ["commit", "--quiet", "--allow-empty", "-m", "local"]);
    assert.ok((await fixture.programsRun()).includes("post-commit "));
    const pushed = await fixture.run(["push", "origin", "HEAD:main"]);
    assert.equal(pushed.ok, true, pushed.error);
    assert.equal(await git(fixture.bare, ["rev-parse", "main"]), await git(source, ["rev-parse", "HEAD"]));

    // A hooks folder the repository's config names is switched off too.
    await git(source, ["config", "core.hooksPath", "custom-hooks"]);
    await program(path.join(source, "custom-hooks", "pre-push"), "custom-pre-push");
    await git(source, ["commit", "--quiet", "--allow-empty", "-m", "custom"]);
    assert.equal((await fixture.run(["push", "origin", "HEAD:main"])).ok, true);
    const ran = await fixture.programsRun();
    assert.deepEqual(ran.filter((line) => line.endsWith("token")), [], ran.join("\n"));
    assert.equal(ran.some((line) => line.startsWith("pre-push") || line.startsWith("custom-pre-push")), false, ran.join("\n"));
  });
});

test("a repository whose own config names a program or weakens TLS refuses a command with the token, naming the setting and where it is", async () => {
  await withTemporaryRoot(async (root) => {
    const fixture = await tokenTransportFixture(root);
    const { git, source } = fixture;
    const included = path.join(root, "included.gitconfig");
    await writeFile(included, "[merge \"union-ish\"]\n\tdriver = cat %A\n");
    await eachRow([
      [["filter.lfs.smudge", "cat"], ["pull", "origin", "main"], "filter.lfs.smudge", ".git/config"],
      [["include.path", included], ["pull", "origin", "main"], "merge.union-ish.driver", included],
      [["http.https://github.com/.sslVerify", "false"], ["push", "origin", "main"], "http.https://github.com/.sslverify", ".git/config"],
      [["http.sslCAInfo", path.join(root, "ca.pem")], ["ls-remote", "origin"], "http.sslcainfo", ".git/config"],
      [["diff.lockb.textconv", "cat"], ["pull", "origin", "main"], "diff.lockb.textconv", ".git/config"],
      [["pull.twohead", "evil"], ["pull", "origin", "main"], "pull.twohead", ".git/config"],
      [["core.alternateRefsCommand", "cat"], ["fetch", "origin"], "core.alternaterefscommand", ".git/config"]
    ], async (setting, args, key, file) => {
      await git(source, ["config", ...setting]);
      fixture.calls.length = 0;
      try {
        const result = await fixture.run(args);
        assert.equal(result.code, REFUSED, `${result.code || "ran"} ${result.error || ""}`);
        assert.ok(result.error.includes(`sets ${key} (${file})`), result.error);
        const unset = file === included ? `git config --file ${included}` : "git config --local";
        assert.ok(result.error.includes(`${unset} --unset-all ${key}`), result.error);
        assert.equal(fixture.calls.filter((request) => request.gitTransport === "github-token").length, 0, "the command did not run");
      } finally {
        await git(source, ["config", "--unset-all", setting[0]]);
      }
    });
    // What the command switches off, or cannot reach, and the person's own
    // global config are no reason to refuse.
    for (const setting of [
      ["http.postBuffer", "524288000"],
      ["http.sslVerify", "true"],
      ["core.hooksPath", ".husky"],
      ["credential.helper", "!cat"],
      ["core.sshCommand", "ssh -oProxyCommand=id"],
      ["pull.twohead", "ort"]
    ]) await git(source, ["config", ...setting]);
    await git(root, ["config", "--global", "filter.lfs.smudge", "git-lfs smudge -- %f"]);
    const fetched = await fixture.run(["fetch", "origin"]);
    assert.equal(fetched.ok, true, fetched.error);

    // A command that only talks to GitHub runs no filter, diff or merge
    // program, so the repository's own (Bun's lockfile diff, Git LFS) stays.
    await git(source, ["config", "diff.lockb.textconv", "bun"]);
    await git(source, ["config", "filter.lfs.smudge", "git-lfs smudge -- %f"]);
    await eachRow([[["fetch", "origin"]], [["push", "origin", "HEAD:main"]], [["ls-remote", "origin"]]], async (args) => {
      const result = await fixture.run(args);
      assert.equal(result.ok, true, `${result.code || ""} ${result.error || ""}`);
    });
    assert.equal((await fixture.run(["pull", "origin", "main"])).code, REFUSED, "a pull checks out and diffs");
  });
});

test("a command with the token reaches GitHub over HTTPS only, and one naming a repository on this computer runs without the token", async () => {
  await withTemporaryRoot(async (root) => {
    const fixture = await tokenTransportFixture(root);
    const { git, source } = fixture;
    const marker = path.join(root, "ext-ran");
    await git(source, ["remote", "add", "scratch", fixture.bare]);
    await git(source, ["config", "protocol.ext.allow", "always"]);
    await git(source, ["remote", "add", "ext", `ext::sh -c touch% ${marker}`]);
    await eachRow([["scratch", "file"], ["ext", "ext"]], async (remote, transport) => {
      const result = await fixture.run(["fetch", remote]);
      assert.equal(result.ok, false, "fetched");
      assert.match(Buffer.from(result.stderr || "", "base64").toString("utf8"), new RegExp(`transport '${transport}' not allowed`, "u"));
      if (remote === "ext") await assert.rejects(readFile(marker), { code: "ENOENT" }, "the ext:: command ran");
    });

    fixture.calls.length = 0;
    const local = await fixture.run(["fetch", fixture.bare, "main"]);
    assert.equal(local.ok, true, local.error);
    assert.equal(fixture.calls.some(isTokenRead), false);
    // Real Git in the session runs it, with no credential of the session's.
    assert.ok(path.isAbsolute(local.local.git));
    assert.equal(fixture.calls.some((request) => request.args.includes("fetch")), false);
  });
});

test("the wrapper sends the shell's variables that name a program, which a command with the token refuses", async () => {
  await withTemporaryRoot(async (root) => {
    const session = githubSession(root);
    const source = session.metadata.source_path;
    await mkdir(source, { recursive: true });
    const calls = [];
    const service = serviceForSession(session, recordingGateway(calls));
    const prepared = await prepareCodexGitCommand({
      commandService: service,
      env: { VIBE64_CODEX_ATTACHMENTS_ROOT: path.join(root, "attachments") },
      sessionId: session.sessionId,
      stateRoot: root
    });
    const baseEnv = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("GIT_")));
    const wrapper = (env) => runProcess(path.join(prepared.hostWrapperDir, "git"), ["fetch", "origin"], {
      cwd: source,
      env: { ...baseEnv, ...prepared.env, ...env }
    });
    const refused = await wrapper({ GIT_SSH_COMMAND: "ssh -oProxyCommand=id" });
    assert.notEqual(refused.exitCode, 0);
    assert.match(refused.stderr, /This shell sets GIT_SSH_COMMAND/u);
    assert.deepEqual(calls, []);
    const ran = await wrapper({ GIT_CONFIG_COUNT: "0" });
    assert.equal(ran.exitCode, 0, ran.stderr);
    assert.equal(calls.at(-1).gitTransport, "github-token");
  });
});
