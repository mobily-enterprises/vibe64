import { silentLogger } from "@jskit-ai/kernel/server/runtime/logger";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, realpath, rm, stat, symlink, utimes, writeFile } from "node:fs/promises";
import http from "node:http";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { prepareAgentHelperCommand } from "../../packages/vibe64-terminals/src/server/agentHelperCommand.js";
import { pathToFileURL } from "node:url";

import { runVibe64Command } from "../../packages/vibe64-execution/src/server/runVibe64Command.js";
import { normalizeVibe64CommandRequest } from "../../packages/vibe64-execution/src/server/request.js";
import { resolveCommandEnv } from "../../packages/vibe64-execution/src/server/env/resolveCommandEnv.js";
import { initializeGenesisProject } from "../../packages/vibe64-genesis/src/server/index.js";
import { createService as createProjectService } from "../../packages/vibe64-project/src/server/service.js";
import { createVibe64ProjectChangedPublisher } from "../../packages/vibe64-project/src/server/projectActions.js";
import { runWithProjectRequestContext } from "@local/vibe64-core/server/projectRequestContext";

import {
  currentOsUser
} from "@local/vibe64-core/server/osUserIdentity";
import {
  VIBE64_RUNTIME_NAMESPACE_ENV
} from "@local/studio-terminal-core/server/studioRuntimeIdentity";
import {
  SESSION_SOURCE_PATH_AUTHORITY_MANAGED,
  sessionTempPath
} from "@local/vibe64-core/server/sessionSourcePath";
import {
  createCodexGitCommandService,
  prepareCodexGitCommand
} from "@local/vibe64-terminals/server/codexGitCommand";
import { PUSH_CHECK_ENV, PUSH_CHECK_HOOKS_DIR, PUSH_CHECK_SCRIPT } from "../../packages/vibe64-terminals/src/server/gitPushCheck.js";
import {
  withTemporaryRoot,
  projectServiceCollaborators
} from "./vibe64TestHelpers.js";
import { endChildInput } from "./childInputTestHelpers.js";

process.env[VIBE64_RUNTIME_NAMESPACE_ENV] = "unit-owner";

const SESSION_SOURCE_DESCRIPTOR_METADATA_NAMES = Object.freeze([
  "base_commit",
  "canonical_commit",
  "repository_mode",
  "source",
  "source_kind",
  "source_path",
  "source_path_authority",
  "source_removed"
]);

function runProcessWithInput(command, args = [], {
  cwd = "",
  env = process.env,
  input = ""
} = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      cwd,
      env,
      stdio: ["pipe", "pipe", "pipe"]
    });
    const stderrChunks = [];
    const stdoutChunks = [];
    child.stdout.on("data", (chunk) => {
      stdoutChunks.push(chunk);
    });
    child.stderr.on("data", (chunk) => {
      stderrChunks.push(chunk);
    });
    child.once("error", reject);
    child.once("close", (exitCode, signal) => {
      const stdoutBytes = Buffer.concat(stdoutChunks);
      const stderrBytes = Buffer.concat(stderrChunks);
      resolve({ exitCode, signal, stderr: stderrBytes.toString("utf8"), stdout: stdoutBytes.toString("utf8"), stderrBytes, stdoutBytes });
    });
    endChildInput(child, input);
  });
}

function sessionSource(root = "", sessionId = "session-1", metadata = {}) {
  const sourcePath = path.join(root, "managed", "sessions", "active", sessionId, "source");
  return {
    id: sessionId,
    metadata: {
      source_kind: "session_clone",
      source_path: sourcePath,
      source_path_authority: SESSION_SOURCE_PATH_AUTHORITY_MANAGED,
      ...metadata
    },
    sessionId
  };
}

function githubSession(root = "", sessionId = "github-session") {
  const user = currentOsUser();
  const session = sessionSource(root, sessionId, {
    github_repository: "owner/repo",
    source_remote_url: "https://github.com/owner/repo.git"
  });
  Object.assign(session.metadata, {
    session_git_command_actor_reason: "unit-test",
    session_git_command_actor_scope: "user",
    session_git_command_actor_session_id: sessionId,
    session_git_command_actor_source_root: session.metadata.source_path,
    session_git_command_actor_thread_id: "thread-1",
    session_git_command_actor_user_key: user.username,
    session_git_command_actor_workdir: session.metadata.source_path
  });
  return session;
}

function serviceForSession(session = {}, {
  authorizeActorAccess = null,
  commandBudgetMs,
  env = process.env,
  logger = silentLogger,
  metadataReads = null,
  now,
  currentProjectSlug = () => "",
  readCurrentProject,
  refreshGithub,
  runGatewayCommand
} = {}) {
  return createCodexGitCommandService({
    authorizeActorAccess,
    commandBudgetMs,
    env,
    logger,
    now,
    project: {
      currentProjectSlug,
      readCurrentProject,
      refreshGithub,
      async createSessionStore() {
        return {
          async mutateSession(sessionId, operation) {
            assert.equal(sessionId, session.sessionId);
            return operation();
          },
          async readMetadataValue(sessionId, name) {
            assert.equal(sessionId, session.sessionId);
            metadataReads?.push(name);
            return session.metadata?.[name] || "";
          },
          async writeMetadataValue(sessionId, name, value) {
            assert.equal(sessionId, session.sessionId);
            session.metadata[name] = value;
          },
          async readSessionSourceDescriptor(sessionId) {
            assert.equal(sessionId, session.sessionId);
            return {
              metadata: Object.fromEntries(
                SESSION_SOURCE_DESCRIPTOR_METADATA_NAMES.map((name) => [
                  name,
                  session.metadata?.[name] || ""
                ])
              ),
              sessionId
            };
          }
        };
      }
    },
    runGatewayCommand
  });
}

test("GitHub refresh uses the managed socket and publishes only its bound project", async () => {
  await withTemporaryRoot(async (root) => {
    const session = githubSession(root);
    await mkdir(session.metadata.source_path, { recursive: true });
    const events = [];
    const projects = ["first", "second"].map((slug) => ({ slug, path: path.join(root, slug),
      githubRepository: { fullName: `owner/${slug}` }, repositoryMode: "local_source" }));
    const project = createProjectService({ ...projectServiceCollaborators(), logger: console,
      projectContext: {
        targetRoot: projects[0].path,
        requestContextMatchesSelectedProject: () => false,
        readWorkspaceProject: async ({ slug }) => ({ ok: true, project: projects.find((item) => item.slug === slug) })
      },
      publishProjectChanged: createVibe64ProjectChangedPublisher({ events: { publish: async (event) => events.push(event) } })
    });
    const service = serviceForSession(session, {
      authorizeActorAccess: async ({ actor }) => ({ ok: actor.sessionId === session.sessionId }),
      refreshGithub: project.refreshGithub,
      currentProjectSlug: project.currentProjectSlug,
      readCurrentProject: async () => { throw new Error("A link needs only the bound project's slug."); },
      runGatewayCommand: async () => { throw new Error("Refresh must not read credentials or execute GitHub commands."); }
    });
    const prepared = await runWithProjectRequestContext({ slug: "second", targetRoot: projects[1].path }, () => prepareCodexGitCommand({
      commandService: service, sessionId: session.sessionId, stateRoot: path.join(root, "state"),
      env: { VIBE64_CODEX_ATTACHMENTS_ROOT: path.join(root, "attachments") }
    }));
    const command = path.join(prepared.hostWrapperDir, "vibe64-github");
    const env = { ...process.env, ...prepared.env };
    const options = { cwd: session.metadata.source_path, env };
    const result = await runWithProjectRequestContext({ slug: "first", targetRoot: projects[0].path }, () =>
      runProcessWithInput(command, ["refresh"], options));
    assert.equal(result.exitCode, 0, result.stderr);
    assert.equal(result.stdout, "Vibe64 GitHub refresh requested.\n");
    assert.equal(events.length, 1);
    assert.deepEqual(events[0].realtime.payload, { projectSlug: "second", githubRefresh: true, reason: "github-refreshed" });
    await prepareAgentHelperCommand({ env: process.env, wrapperHostDir: prepared.hostWrapperDir });
    const helper = path.join(prepared.hostWrapperDir, "vibe64-helper");
    const help = await runProcessWithInput(helper, ["github", "--help"], options);
    assert.equal(help.exitCode, 0, help.stderr);
    assert.match(help.stdout, /vibe64-helper github refresh/u);
    const link = await runWithProjectRequestContext({ slug: "first", targetRoot: projects[0].path }, () =>
      runProcessWithInput(command, ["issue-link", "43"], options));
    assert.equal(link.exitCode, 0, link.stderr);
    assert.equal(link.stdout, "/app/project/second/dashboard/issues?issue=43\n");
    assert.equal(events.length, 1, "Link lookup must not publish a refresh");
    for (const args of [["issue-link"], ["issue-link", "0"], ["issue-link", "-1"], ["issue-link", "1.5"],
      ["issue-link", "9007199254740992"], ["issue-link", "43", "--project", "first"]]) {
      const rejected = await runProcessWithInput(command, args, options);
      assert.equal(rejected.exitCode, 1);
      assert.match(rejected.stderr, /Usage: vibe64-helper github/u);
    }
    for (const override of [
      { VIBE64_CODEX_GIT_COMMAND_SESSION_ID: "another-session" },
      { VIBE64_CODEX_GIT_COMMAND_TOKEN: "invalid" },
      { VIBE64_CODEX_GIT_COMMAND_GENERATION: "stale" }
    ]) {
      const rejected = await runProcessWithInput(command, ["refresh"], { ...options, env: { ...env, ...override } });
      assert.equal(rejected.exitCode, 1);
      assert.match(rejected.stderr, /vibe64_agent_control_unavailable/u);
    }
    const invalid = await runProcessWithInput(command, ["refresh", "--project", "first"], options);
    assert.equal(invalid.exitCode, 1);
    assert.match(invalid.stderr, /Usage: vibe64-helper github refresh/u);
    assert.equal(events.length, 1);
  });
});

test("GitHub refresh rejects non-GitHub sessions and revoked actor access", async () => {
  await withTemporaryRoot(async (root) => {
    for (const session of [sessionSource(root), githubSession(root)]) {
      const service = serviceForSession(session, {
        authorizeActorAccess: async () => ({ ok: false, error: "Access revoked." }),
        refreshGithub: async () => { assert.fail("Rejected sessions must not publish a refresh."); }
      });
      for (const args of [["refresh"], ["issue-link", "43"]]) {
        const result = await service.run({ command: "vibe64-github", args, sessionId: session.sessionId });
        assert.equal(result.ok, false);
        assert.equal(result.statusCode, 403);
      }
    }
  });
});

test("GitHub refresh reports publication failures through the real wrapper", async () => {
  await withTemporaryRoot(async (root) => {
    const session = githubSession(root);
    await mkdir(session.metadata.source_path, { recursive: true });
    const prepared = await prepareCodexGitCommand({
      commandService: serviceForSession(session, {
        refreshGithub: async () => { throw new Error("Refresh delivery failed."); }
      }),
      sessionId: session.sessionId, stateRoot: path.join(root, "state"),
      env: { VIBE64_CODEX_ATTACHMENTS_ROOT: path.join(root, "attachments") }
    });
    const result = await runProcessWithInput(path.join(prepared.hostWrapperDir, "vibe64-github"), ["refresh"], {
      cwd: session.metadata.source_path, env: { ...process.env, ...prepared.env }
    });
    assert.equal(result.exitCode, 1);
    assert.match(result.stderr, /Refresh delivery failed/u);
  });
});

test("the AI's local Git in the source is real Git in the session, run as the editor's plan says", async () => {
  await withTemporaryRoot(async (root) => {
    const session = sessionSource(root);
    await mkdir(session.metadata.source_path, { recursive: true });
    let gatewayCall = null;
    const metadataReads = [];
    const service = serviceForSession(session, {
      metadataReads,
      currentProjectSlug: () => "demo-project",
      readCurrentProject: async () => { throw new Error("The hot Git path must not list projects."); },
      authorizeActorAccess: async () => {
        throw new Error("Local Git must not require GitHub authorization.");
      },
      async runGatewayCommand(request) {
        gatewayCall = request;
        return {
          exitCode: 0,
          ok: true,
          stdout: "clean"
        };
      }
    });

    const result = await service.run({
      args: ["status", "--porcelain"],
      command: "git",
      runsLocally: true,
      sessionId: session.sessionId
    });

    assert.equal(result.ok, true);
    assert.equal(gatewayCall, null, "A read runs nothing in the editor: the wrapper runs it");
    assert.ok(path.isAbsolute(result.local.git), result.local.git);
    assert.deepEqual(result.local.config, [["safe.directory", session.metadata.source_path]]);
    assert.deepEqual(result.local.env, { GIT_TERMINAL_PROMPT: "0" });
    // The shell's names from when its assistant started never name the source's commits.
    assert.deepEqual(result.local.unset, ["GIT_AUTHOR_EMAIL", "GIT_AUTHOR_NAME", "GIT_COMMITTER_EMAIL", "GIT_COMMITTER_NAME"]);
    assert.ok(metadataReads.includes("github_repository"));
    assert.ok(metadataReads.includes("source_remote_url"));

    // A wrapper from before sends the command to run in the editor, which no longer runs it.
    const outdated = await service.run({ args: ["status"], command: "git", sessionId: session.sessionId });
    assert.equal(outdated.code, "vibe64_agent_control_unavailable");
    assert.match(outdated.error, /from an earlier Vibe64\. Reconnect the assistant/u);
    assert.equal(outdated.diagnostic.commandSubmitted, false);
    assert.equal(gatewayCall, null);
  });
});

test("Codex recognizes a GitHub session from its source remote URL", async () => {
  await withTemporaryRoot(async (root) => {
    const session = githubSession(root);
    delete session.metadata.github_repository;
    await mkdir(session.metadata.source_path, { recursive: true });
    const gatewayCalls = [];
    const service = serviceForSession(session, {
      async runGatewayCommand(request) {
        gatewayCalls.push(request);
        return request.command === "gh"
          ? {
              exitCode: 0,
              ok: true,
              stdout: "secret-github-token\n"
            }
          : {
              exitCode: 0,
              ok: true,
              stdout: "fetched"
            };
      }
    });

    const result = await service.run({
      args: ["fetch", "origin", "main"],
      command: "git",
      sessionId: session.sessionId
    });

    assert.equal(result.ok, true);
    assert.equal(gatewayCalls.length, 3);
    assert.equal(gatewayCalls[0].command, "gh");
    // The repository's own config, read with no token just before the command.
    assert.deepEqual(gatewayCalls[1].args.slice(0, 2), ["config", "--list"]);
    assert.equal(gatewayCalls[1].gitAuthToken, undefined);
    assert.equal(gatewayCalls[2].command, "git");
    assert.equal(gatewayCalls[2].gitTransport, "github-token");
    assert.equal(gatewayCalls[2].gitAuthToken, "secret-github-token");
  });
});

// A child whose stdin is an open pipe nobody writes or closes, as Node's async execFile and spawn leave it.
function runWithOpenStdin(command, args, { cwd, env }) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { cwd, env, stdio: ["pipe", "pipe", "pipe"] });
    let fallbackEndedInput = false;
    let stderr = "";
    let stdout = "";
    const fallback = setTimeout(() => {
      fallbackEndedInput = true;
      child.stdin.end("late input");
    }, 5000);
    child.stdout.on("data", (chunk) => {
      stdout += chunk.toString("utf8");
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk.toString("utf8");
    });
    child.stdin.on("error", () => {});
    child.once("error", reject);
    child.once("close", (exitCode, signal) => {
      clearTimeout(fallback);
      child.stdin.destroy();
      resolve({ exitCode, fallbackEndedInput, signal, stderr, stdout });
    });
  });
}

test("Codex Git wrapper transports the complete command request, and stdin only to a command that reads it", async () => {
  await withTemporaryRoot(async (root) => {
    const sessionId = "wrapper-session";
    const sourcePath = path.join(root, "source");
    await mkdir(sourcePath, { recursive: true });
    const calls = [];
    const prepared = await prepareCodexGitCommand({
      commandService: { logger: silentLogger,
        async run(input) {
          calls.push(input);
          return {
            exitCode: 0,
            ok: true,
            stderr: "",
            stdout: "transport-ok\n"
          };
        }
      },
      env: {
        VIBE64_CODEX_ATTACHMENTS_ROOT: path.join(root, "attachments")
      },
      sessionId,
      stateRoot: path.join(root, "state")
    });
    const env = { ...process.env, ...prepared.env };
    const wrapper = (command) => path.join(prepared.hostWrapperDir, command);

    // gh given stdin as its input sends it.
    const piped = await runProcessWithInput(wrapper("gh"), ["api", "--input", "-", "repos/o/r/issues"], { cwd: sourcePath, env, input: "stdin payload" });
    assert.equal(piped.exitCode, 0, piped.stderr);
    assert.equal(piped.stdout, "transport-ok\n");
    assert.equal(calls[0].command, "gh");
    assert.deepEqual(calls[0].args, ["api", "--input", "-", "repos/o/r/issues"]);
    assert.equal(calls[0].cwd, sourcePath);
    assert.equal(Buffer.from(calls[0].inputBase64, "base64").toString("utf8"), "stdin payload");
    assert.equal(calls[0].runsLocally, false);
    assert.equal(calls[0].sessionId, sessionId);

    // Git keeps its stdin for real Git; it says it runs a local command itself.
    const git = await runProcessWithInput(wrapper("git"), ["status", "--short"], { cwd: sourcePath, env, input: "stdin payload" });
    assert.equal(git.exitCode, 0, git.stderr);
    assert.equal(calls[1].inputBase64, "");
    assert.equal(calls[1].runsLocally, true);

    // A pipe nobody closes is never waited for by a command that reads no input, nor by one the agent's own shell starts.
    for (const [command, args, extraEnv] of [
      ["gh", ["issue", "list"], {}],
      ["git", ["fetch", "origin"], {}],
      ["gh", ["api", "--input", "-", "user"], { VIBE64_CODEX_GIT_COMMAND_NO_STDIN_PARENT_PID: String(process.pid) }]
    ]) {
      const before = calls.length;
      const result = await runWithOpenStdin(wrapper(command), args, { cwd: sourcePath, env: { ...env, ...extraEnv } });
      assert.equal(result.exitCode, 0, result.stderr);
      assert.equal(result.signal, null);
      assert.equal(result.stdout, "transport-ok\n");
      assert.equal(result.fallbackEndedInput, false, `${command} ${args.join(" ")} waited for its stdin`);
      assert.equal(calls.length, before + 1);
      assert.equal(calls.at(-1).inputBase64, "");
    }
  });
});

// The wrapper and the executor follow the service's budget, which is 30 seconds (the credential lookup test below
// checks that, on the clock it controls); here the waits run at a 10-second budget, still past the socket's five.
// A command the editor runs is one that carries the session's GitHub token: here gh's, after its quick token and
// config reads.
test("managed Git waits past five seconds and the executor stops work at its budget", { timeout: 60_000 }, async () => {
  const budgetMs = 10_000;
  await withTemporaryRoot(async (root) => {
    const session = githubSession(root, "command-deadline");
    const cwd = session.metadata.source_path;
    await mkdir(cwd, { recursive: true });
    const calls = [];
    const events = [];
    let script = "setTimeout(() => process.stdout.write('slow success'), 6000)";
    const service = serviceForSession(session, {
      commandBudgetMs: budgetMs,
      logger: { info: (fields) => events.push(fields), warn: (fields) => events.push(fields) },
      runGatewayCommand(request) {
        if (request.args[0] === "auth") return { ok: true, exitCode: 0, stdout: "test-token\n" };
        if (request.args.includes("--list")) return { ok: true, exitCode: 0, stdout: "" };
        calls.push(request);
        return runVibe64Command({ ...request, command: process.execPath, args: ["-e", script] });
      }
    });
    const prepared = await prepareCodexGitCommand({
      commandService: service,
      env: { VIBE64_CODEX_ATTACHMENTS_ROOT: path.join(root, "attachments") },
      sessionId: session.sessionId,
      stateRoot: root
    });
    const command = path.join(prepared.hostWrapperDir, "gh");
    // An agent's shell: a test host's GIT_CONFIG_GLOBAL would be refused by a command with the token.
    const options = { cwd, env: { ...agentShellEnv(), ...prepared.env } };
    const slow = await runProcessWithInput(command, ["issue", "list"], options);
    assert.equal(slow.exitCode, 0, slow.stderr);
    assert.equal(slow.stdout, "slow success");
    assert.equal(slow.stderr, "", "Successful output must not gain diagnostics");
    assert.equal(calls.length, 1);
    assert.ok(calls[0].timeout > budgetMs - 1_000 && calls[0].timeout <= budgetMs);

    script = "process.stdout.write(String(process.pid)); process.stderr.write('partial stderr'); setInterval(() => {}, 1000)";
    const started = performance.now();
    const timedOut = await runProcessWithInput(command, ["issue", "list"], options);
    assert.ok(performance.now() - started >= budgetMs - 1_000, "The command gets the requested budget, not a five-second socket cutoff");
    assert.equal(timedOut.exitCode, 1);
    assert.match(timedOut.stderr, /partial stderr/u);
    assert.match(timedOut.stderr, /vibe64_command_capture_timed_out: Managed Git command timed out/u);
    assert.match(timedOut.stderr, /Check the result before retrying a write/u);
    assert.doesNotMatch(timedOut.stderr, /Reconnect|auth.*unavailable/u);
    const pid = Number(timedOut.stdout);
    assert.ok(pid > 0);
    assert.throws(() => process.kill(pid, 0), { code: "ESRCH" }, "The process must be gone before the wrapper returns");
    assert.equal(events.at(-1).stage, "command");
    assert.equal(events.at(-1).timedOut, true);
    assert.equal(events.at(-1).errorCode, "vibe64_command_capture_timed_out");
    assert.ok(events.at(-1).executionId);
    const diagnostic = JSON.parse(timedOut.stderr.match(/Managed Git diagnostic: (.+)\n/u)[1]);
    assert.equal(diagnostic.stage, "command");
    assert.equal(diagnostic.budgetMs, budgetMs);
    assert.equal(diagnostic.commandSubmitted, true);
    assert.equal(diagnostic.executionId, events.at(-1).executionId);
    assert.ok(diagnostic.elapsedMs >= budgetMs - 1_000);
    assert.match(timedOut.stderr, /effects are unconfirmed/u);

    script = "process.stdout.write('still connected')";
    const next = await runProcessWithInput(command, ["issue", "list"], options);
    assert.equal(next.exitCode, 0, next.stderr);
    assert.equal(next.stdout, "still connected");
    assert.equal(calls.length, 3, "No command is retried automatically");
  });
});

test("managed Git debug timings separate admission from command execution", async (t) => {
  await withTemporaryRoot(async (root) => {
    const session = githubSession(root, "debug-timings");
    await mkdir(session.metadata.source_path, { recursive: true });
    let now = 0;
    t.mock.method(performance, "now", () => now);
    for (const level of ["warn", "debug"]) {
      const events = [];
      const service = serviceForSession(session, {
        logger: { level, info: fields => events.push(fields), warn: fields => events.push(fields) },
        async authorizeActorAccess() { now += 10; return { ok: true }; },
        async runGatewayCommand(request) {
          now += 30;
          if (request.args[0] === "auth") return { ok: true, exitCode: 0, stdout: "token" };
          return { ok: true, exitCode: 0, stdout: request.args.includes("--list") ? "" : "private-success-output" };
        }
      });
      // The token's read, the repository's config, then the command.
      assert.equal((await service.run({ command: "git", args: ["fetch", "origin"], sessionId: session.sessionId })).ok, true);
      assert.equal(events.length, 1);
      if (level === "debug") {
        assert.deepEqual(events[0].phaseElapsedMs, {
          session: 0, access: 10, account: 10, authentication: 40, commandStarted: 70, commandFinished: 100
        });
      } else assert.equal(Object.hasOwn(events[0], "phaseElapsedMs"), false);
      assert.doesNotMatch(JSON.stringify(events), /private-success-output/);
    }
  });
});

test("GitHub credential lookup shares the budget and timeouts are not reported as missing authentication", async (t) => {
  await withTemporaryRoot(async (root) => {
    const session = githubSession(root, "shared-deadline");
    await mkdir(session.metadata.source_path, { recursive: true });
    let now = 0;
    t.mock.method(performance, "now", () => now);
    let tokenDuration = 6000;
    let tokenTimedOut = false;
    const calls = [];
    const events = [];
    // Each phase reads the token afresh: a cached token would skip its lookup.
    let credentialClock = 0;
    const expireCachedToken = () => { credentialClock += 10 * 60_000; };
    const service = serviceForSession(session, {
      now: () => credentialClock,
      logger: { info: (fields) => events.push(fields), warn: (fields) => events.push(fields) },
      async runGatewayCommand(request) {
        calls.push(request);
        if (request.args[0] === "auth") {
          now += tokenDuration;
          return tokenTimedOut
            ? { ok: false, timedOut: true, code: "vibe64_command_capture_timed_out", stdout: "partial-secret", execution: { id: "token-execution" } }
            : { ok: true, stdout: "test-token" };
        }
        return { ok: true, exitCode: 0, stdout: "done" };
      }
    });
    const input = { command: "gh", args: ["issue", "view", "43"], sessionId: session.sessionId };
    assert.equal((await service.run(input)).ok, true);
    // The token, the repository's config, then the command.
    assert.deepEqual(calls.map(({ timeout }) => timeout), [30_000, 24_000, 24_000]);

    calls.length = 0;
    tokenDuration = 30_000;
    expireCachedToken();
    const exhausted = await service.run(input);
    assert.equal(exhausted.timedOut, true);
    assert.equal(exhausted.code, "vibe64_codex_git_command_timed_out");
    assert.equal(exhausted.diagnostic.commandSubmitted, false);
    assert.equal(exhausted.diagnostic.stage, "command");
    assert.equal(exhausted.diagnostic.budgetMs, 30_000);
    assert.equal(exhausted.diagnostic.executionId, null);
    assert.equal(calls.length, 1, "An expired budget must not start the requested command");

    calls.length = 0;
    tokenTimedOut = true;
    expireCachedToken();
    const failedToken = await service.run(input);
    assert.equal(failedToken.timedOut, true);
    assert.equal(failedToken.code, "vibe64_command_capture_timed_out");
    assert.equal(calls.length, 1);
    assert.equal(events.at(-1).stage, "github-token");
    assert.equal(events.at(-1).executionId, "token-execution");
    assert.doesNotMatch(JSON.stringify([failedToken, events]), /partial-secret|test-token/u);
  });
});

test("model-visible Git failures retain their stage, budget, execution reference and submission state", async () => {
  await withTemporaryRoot(async (root) => {
    const scenarios = [
      { name: "token-timeout", stage: "github-token", commandSubmitted: false, callCount: 1 },
      { name: "auth-rejected", stage: "github-token", commandSubmitted: false, callCount: 1 },
      { name: "command-timeout", stage: "command", commandSubmitted: true, callCount: 2 },
      { name: "access-revoked", stage: "authorization", commandSubmitted: false, callCount: 0 }
    ];
    for (const { name: scenario, stage, commandSubmitted, callCount } of scenarios) {
      const session = githubSession(root, scenario);
      await mkdir(session.metadata.source_path, { recursive: true });
      const calls = [];
      const service = serviceForSession(session, {
        authorizeActorAccess: async () => scenario === "access-revoked"
          ? { ok: false, error: "Project access was revoked." }
          : { ok: true },
        async runGatewayCommand(request) {
          calls.push(request);
          const tokenLookup = request.args[0] === "auth";
          if (tokenLookup && scenario === "command-timeout") return { ok: true, stdout: "private-test-token" };
          return {
            ok: false,
            exitCode: 1,
            timedOut: scenario !== "auth-rejected",
            code: scenario === "auth-rejected" ? "token_access_denied" : "vibe64_command_capture_timed_out",
            stdout: tokenLookup ? "private-test-token" : "partial command output",
            stderr: tokenLookup ? "Credential lookup was denied." : "partial command stderr",
            execution: { id: `${scenario}-execution` }
          };
        }
      });
      const prepared = await prepareCodexGitCommand({
        commandService: service,
        env: { VIBE64_CODEX_ATTACHMENTS_ROOT: path.join(root, "attachments") },
        sessionId: session.sessionId,
        stateRoot: root
      });
      // A test host may set GIT_CONFIG_GLOBAL, which a command with the token refuses.
      const result = await runProcessWithInput(path.join(prepared.hostWrapperDir, "gh"), ["issue", "comment", "43"], {
        cwd: session.metadata.source_path,
        env: { ...agentShellEnv(), ...prepared.env }
      });
      assert.equal(result.exitCode, 1, scenario);
      const diagnostic = JSON.parse(result.stderr.match(/Managed Git diagnostic: (.+)\n/u)[1]);
      assert.equal(diagnostic.budgetMs, 30_000);
      assert.ok(diagnostic.elapsedMs >= 0);
      assert.equal(diagnostic.executionId, scenario === "access-revoked" ? null : `${scenario}-execution`);
      assert.equal(diagnostic.stage, stage);
      assert.equal(diagnostic.commandSubmitted, commandSubmitted);
      assert.equal(calls.length, callCount);
      assert.doesNotMatch(result.stderr + result.stdout, /private-test-token|Reconnect/u);
      // The reporting rules are on demand: a platform failure names the spec that holds them.
      assert.match(result.stderr, /Before you report it or repeat a write: vibe64-helper spec managed-git\n/u);
      if (scenario === "command-timeout") {
        assert.match(result.stderr, /Managed Git command timed out/u);
        assert.match(result.stderr, /effects are unconfirmed.*Check the result before retrying a write/u);
        assert.match(result.stderr, /partial command stderr/u);
        assert.equal(result.stdout, "partial command output");
      } else {
        assert.match(result.stderr, /The requested command was not submitted/u);
        assert.doesNotMatch(result.stderr, /effects are unconfirmed/u);
        assert.equal(result.stdout, "");
      }
      if (scenario === "token-timeout") {
        assert.match(result.stderr, /GitHub credential lookup timed out/u);
        assert.doesNotMatch(result.stderr, /github_auth_unavailable|Credential lookup was denied/u);
      }
      if (scenario === "auth-rejected") {
        assert.match(result.stderr, /vibe64_codex_git_command_github_auth_unavailable: Credential lookup was denied/u);
        assert.equal(diagnostic.code, "token_access_denied");
      }
    }
  });
});

test("Git wrapper distinguishes absent control, stale identity and a lost command response", async () => {
  await withTemporaryRoot(async (root) => {
    const prepared = await prepareCodexGitCommand({
      commandService: { logger: silentLogger, run: async () => ({ ok: true, exitCode: 0, stdout: "connected" }) },
      env: { VIBE64_CODEX_ATTACHMENTS_ROOT: path.join(root, "attachments") },
      sessionId: "transport-diagnostics",
      stateRoot: root
    });
    const command = path.join(prepared.hostWrapperDir, "gh");
    const options = { cwd: root, env: { ...process.env, ...prepared.env } };
    const refusedSocket = path.join(root, "not-a-socket");
    await writeFile(refusedSocket, "not a socket");
    // Absent control: neither the environment nor the session's control file names it (a child with a blanked token
    // otherwise takes the file's; agentControlChildEnvironment.unit.test.js).
    await rm(path.join(prepared.hostWrapperDir, "controls", "git.json"));
    for (const [override, expected] of [
      [{ VIBE64_CODEX_GIT_COMMAND_SOCKET: path.join(root, "missing.sock") }, /connection failed \(ENOENT\)/u],
      [{ VIBE64_CODEX_GIT_COMMAND_SOCKET: refusedSocket }, /connection failed \((?:ECONNREFUSED|ENOTSOCK)\)/u],
      [{ VIBE64_CODEX_GIT_COMMAND_TOKEN: "" }, /identity is unavailable/u],
      [{ VIBE64_CODEX_GIT_COMMAND_GENERATION: "stale" }, /generation is no longer current/u]
    ]) {
      const result = await runProcessWithInput(command, ["issue", "view", "43"], { ...options, env: { ...options.env, ...override } });
      assert.equal(result.exitCode, 1);
      assert.match(result.stderr, expected);
      assert.match(result.stderr, /The requested command was not submitted/u);
      assert.doesNotMatch(result.stderr, /command timed out/u);
    }
    let calls = 0;
    const server = http.createServer((request, response) => {
      calls += 1;
      request.resume();
      if (calls === 1) request.socket.destroy();
      else if (calls === 2) response.end(JSON.stringify({ ok: true, exitCode: 0, stdout: "recovered" }));
      else response.end(calls === 3 ? "invalid response" : "{}");
    });
    const socketPath = path.join(root, "dropped.sock");
    server.listen(socketPath);
    await once(server, "listening");
    try {
      options.env.VIBE64_CODEX_GIT_COMMAND_SOCKET = socketPath;
      const lost = await runProcessWithInput(command, ["issue", "view", "43"], options);
      assert.equal(lost.exitCode, 1);
      assert.match(lost.stderr, /vibe64_codex_git_command_transport_lost.*ECONNRESET/u);
      assert.match(lost.stderr, /outcome is unknown/u);
      assert.doesNotMatch(lost.stderr, /Reconnect/u);
      assert.equal(calls, 1);
      const recovered = await runProcessWithInput(command, ["issue", "view", "43"], options);
      assert.equal(recovered.exitCode, 0, recovered.stderr);
      assert.equal(recovered.stdout, "recovered");
      for (const expected of [/unreadable response/u, /incomplete response/u]) {
        const invalid = await runProcessWithInput(command, ["issue", "view", "43"], options);
        assert.equal(invalid.exitCode, 1);
        assert.match(invalid.stderr, /vibe64_codex_git_command_response_invalid/u);
        assert.match(invalid.stderr, expected);
        assert.match(invalid.stderr, /outcome is unknown.*Check the result before retrying a write/u);
        assert.doesNotMatch(invalid.stderr, /not submitted|Reconnect/u);
      }
      assert.equal(calls, 4, "Invalid responses must not trigger automatic retries");
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });
});

test("Codex Git command preparation preserves unchanged wrappers", async () => {
  await withTemporaryRoot(async (root) => {
    const options = {
      commandService: { logger: silentLogger,
        async run() {
          return {
            exitCode: 0,
            ok: true,
            stdout: ""
          };
        }
      },
      env: {
        VIBE64_CODEX_ATTACHMENTS_ROOT: path.join(root, "attachments")
      },
      sessionId: "stable-wrapper-session",
      stateRoot: path.join(root, "state")
    };

    const first = await prepareCodexGitCommand(options);
    const firstGit = await stat(path.join(first.hostWrapperDir, "git"));
    const firstGh = await stat(path.join(first.hostWrapperDir, "gh"));
    const second = await prepareCodexGitCommand(options);
    const secondGit = await stat(path.join(second.hostWrapperDir, "git"));
    const secondGh = await stat(path.join(second.hostWrapperDir, "gh"));

    assert.equal(second.hostWrapperDir, first.hostWrapperDir);
    assert.equal(secondGit.mtimeMs, firstGit.mtimeMs);
    assert.equal(secondGh.mtimeMs, firstGh.mtimeMs);
  });
});

test("Codex Git command preparation coalesces concurrent socket startup and replacement", async () => {
  await withTemporaryRoot(async (root) => {
    const env = {
      VIBE64_CODEX_ATTACHMENTS_ROOT: path.join(root, "attachments")
    };
    const sessionId = "concurrent-wrapper-session";
    const stateRoot = path.join(root, "state");
    const sourcePath = path.join(root, "source");
    await mkdir(sourcePath, { recursive: true });
    let firstServiceCalls = 0;
    const firstService = {
      logger: silentLogger,
      async run() {
        firstServiceCalls += 1;
        return {
          exitCode: 0,
          ok: true,
          stdout: "first-service\n"
        };
      }
    };
    const prepareMany = (commandService) => Promise.all(Array.from({ length: 8 }, () => (
      prepareCodexGitCommand({
        commandService,
        env,
        sessionId,
        stateRoot
      })
    )));

    const initial = await prepareMany(firstService);
    assert.equal(initial.every(({ ok }) => ok === true), true);
    assert.equal(new Set(initial.map(({ hostSocketPath }) => hostSocketPath)).size, 1);
    assert.deepEqual(
      initial.map(({ env: commandEnv }) => commandEnv),
      Array.from({ length: initial.length }, () => initial[0].env)
    );

    const firstRun = await runProcessWithInput(
      path.join(initial[0].hostWrapperDir, "git"),
      ["status", "--short"],
      {
        cwd: sourcePath,
        env: {
          ...process.env,
          ...initial[0].env
        }
      }
    );
    assert.equal(firstRun.exitCode, 0, firstRun.stderr);
    assert.equal(firstRun.stdout, "first-service\n");
    assert.equal(firstServiceCalls, 1);

    let replacementServiceCalls = 0;
    const replacementService = {
      logger: silentLogger,
      async run() {
        replacementServiceCalls += 1;
        return {
          exitCode: 0,
          ok: true,
          stdout: "replacement-service\n"
        };
      }
    };
    const replacements = await prepareMany(replacementService);
    assert.equal(replacements.every(({ ok }) => ok === true), true);
    assert.deepEqual(
      replacements.map(({ env: commandEnv }) => commandEnv),
      Array.from({ length: replacements.length }, () => replacements[0].env)
    );

    const replacementRun = await runProcessWithInput(
      path.join(replacements[0].hostWrapperDir, "git"),
      ["status", "--short"],
      {
        cwd: sourcePath,
        env: {
          ...process.env,
          ...replacements[0].env
        }
      }
    );
    assert.equal(replacementRun.exitCode, 0, replacementRun.stderr);
    assert.equal(replacementRun.stdout, "replacement-service\n");
    assert.equal(firstServiceCalls, 1);
    assert.equal(replacementServiceCalls, 1);
  });
});

test("Codex Git preparation repairs a missing cached socket once and fences the old generation", async () => {
  await withTemporaryRoot(async (root) => {
    const sourcePath = path.join(root, "source");
    await mkdir(sourcePath, { recursive: true });
    const options = {
      commandService: { logger: silentLogger,
        async run() {
          return {
            exitCode: 0,
            ok: true,
            stdout: "healthy-generation\n"
          };
        }
      },
      env: {
        VIBE64_CODEX_ATTACHMENTS_ROOT: path.join(root, "attachments")
      },
      sessionId: "missing-socket-session",
      stateRoot: path.join(root, "state")
    };
    const first = await prepareCodexGitCommand(options);
    await rm(first.hostSocketPath, { force: true });

    const repaired = await Promise.all(Array.from({ length: 8 }, () => (
      prepareCodexGitCommand(options)
    )));
    assert.equal(new Set(repaired.map((entry) => entry.controlGenerationId)).size, 1);
    assert.notEqual(repaired[0].controlGenerationId, first.controlGenerationId);
    assert.equal((await stat(repaired[0].hostSocketPath)).isSocket(), true);

    const stale = await runProcessWithInput(
      path.join(first.hostWrapperDir, "git"),
      ["status", "--short"],
      {
        cwd: sourcePath,
        env: {
          ...process.env,
          ...first.env
        }
      }
    );
    assert.equal(stale.exitCode, 1);
    assert.match(stale.stderr, /vibe64_agent_control_unavailable/u);

    const current = await runProcessWithInput(
      path.join(repaired[0].hostWrapperDir, "git"),
      ["status", "--short"],
      {
        cwd: sourcePath,
        env: {
          ...process.env,
          ...repaired[0].env
        }
      }
    );
    assert.equal(current.exitCode, 0, current.stderr);
    assert.equal(current.stdout, "healthy-generation\n");
  });
});

test("Codex rejects gh for a non-GitHub session", async () => {
  await withTemporaryRoot(async (root) => {
    const session = sessionSource(root);
    const service = serviceForSession(session, {
      async runGatewayCommand() {
        throw new Error("Non-GitHub gh must not run.");
      }
    });

    const result = await service.run({
      args: ["auth", "status"],
      command: "gh",
      sessionId: session.sessionId
    });

    assert.equal(result.ok, false);
    assert.equal(result.code, "vibe64_codex_git_command_github_unavailable");
    assert.equal(result.statusCode, 403);
  });
});

// Who last spoke is the session's Git actor; their identity is their own Git name and email, read as one of their
// commands where each person has their own account (as Save reads it).
function identityGateway(calls, { unset = false } = {}) {
  return async (request) => {
    calls.push(request);
    if (request.actor === "owner-user") return unset ? { ok: false, exitCode: 1, stdout: "" } : { ok: true, exitCode: 0, stdout: "user.name Ana Diaz\nuser.email ana@example.test\n" };
    return { ok: true, exitCode: 0, stdout: "" };
  };
}

test("local Git in a GitHub session runs in the session with no token, its commits naming the person who last spoke", async () => {
  await withTemporaryRoot(async (root) => {
    const session = githubSession(root);
    await mkdir(session.metadata.source_path, { recursive: true });
    const gatewayCalls = [];
    let now = 0;
    const service = serviceForSession(session, { now: () => now, runGatewayCommand: identityGateway(gatewayCalls) });
    const user = currentOsUser();
    const run = (args) => service.run({ args, command: "git", env: { GIT_AUTHOR_NAME: "Forged" }, runsLocally: true, sessionId: session.sessionId });

    const result = await run(["commit", "-m", "x"]);
    assert.equal(result.ok, true, result.error);
    assert.equal(gatewayCalls.some((request) => request.command === "gh"), false, "no token is read");
    const read = gatewayCalls.find((request) => request.actor === "owner-user");
    assert.deepEqual(read.args, ["config", "--get-regexp", "^user\\.(name|email)$"]);
    assert.equal(read.cwd, user.home);
    assert.equal(read.userKey, user.username);
    const config = Object.fromEntries(result.local.config.filter(([key]) => key !== "safe.directory"));
    assert.deepEqual(config, {
      "author.email": "ana@example.test", "author.name": "Ana Diaz", "committer.email": "ana@example.test",
      "committer.name": "Ana Diaz", "user.email": "ana@example.test", "user.name": "Ana Diaz"
    });
    assert.ok(result.local.unset.includes("GIT_AUTHOR_NAME"), "the shell's own name never reaches the source's commits");
    assert.deepEqual(JSON.parse(session.metadata.session_git_identities), [{ email: "ana@example.test", name: "Ana Diaz" }]);

    // One answer serves the session's commands for 30 seconds; reads ask for none.
    const asked = gatewayCalls.length;
    assert.equal((await run(["add", "-A"])).ok, true);
    assert.equal((await run(["log", "-1"])).local.config.some(([key]) => key === "author.name"), false);
    assert.equal(gatewayCalls.length, asked);

    // Another person speaks, with no account here to read: a stand-in from their Vibe64 account, remembered beside
    // the first.
    session.metadata.session_git_command_actor_user_key = "someone-else";
    const next = await run(["commit", "-m", "y"]);
    assert.equal(Object.fromEntries(next.local.config)["author.name"], "someone-else via Vibe64");
    assert.deepEqual(JSON.parse(session.metadata.session_git_identities).map((person) => person.name), ["Ana Diaz", "someone-else via Vibe64", "Vibe64"]);
    now += 31_000;
    session.metadata.session_git_command_actor_user_key = user.username;
    assert.equal(Object.fromEntries((await run(["commit", "-m", "z"])).local.config)["author.name"], "Ana Diaz");
    assert.equal(gatewayCalls.length > asked, true, "an answer older than 30 seconds is read again");
  });
});

test("Codex separates GitHub authorization from the Git filesystem identity", async () => {
  await withTemporaryRoot(async (root) => {
    const session = githubSession(root);
    await mkdir(session.metadata.source_path, { recursive: true });
    const gatewayCalls = [];
    const service = serviceForSession(session, {
      async runGatewayCommand(request) {
        gatewayCalls.push(request);
        if (request.command === "gh") {
          return {
            exitCode: 0,
            ok: true,
            stdout: "secret-github-token\n"
          };
        }
        return {
          exitCode: 0,
          ok: true,
          stdout: "remote"
        };
      }
    });

    const result = await service.run({
      args: ["ls-remote", "origin"],
      command: "git",
      inputBase64: Buffer.from("stdin").toString("base64"),
      sessionId: session.sessionId
    });

    const user = currentOsUser();
    assert.equal(result.ok, true);
    assert.equal(gatewayCalls.length, 3);
    assert.equal(gatewayCalls[0].actor, "owner-user");
    assert.equal(gatewayCalls[0].command, "gh");
    assert.deepEqual(gatewayCalls[0].args, ["auth", "token"]);
    assert.equal(gatewayCalls[0].cwd, user.home);
    assert.equal(gatewayCalls[0].purpose, "github-api");
    assert.equal(gatewayCalls[0].session.sourcePath, undefined);
    assert.deepEqual(gatewayCalls[1].args.slice(0, 2), ["config", "--list"]);
    assert.equal(gatewayCalls[2].actor, "app");
    assert.equal(gatewayCalls[2].command, "git");
    assert.equal(gatewayCalls[2].gitTransport, "github-token");
    assert.equal(gatewayCalls[2].gitAuthToken, "secret-github-token");
    assert.equal(gatewayCalls[2].input.toString("utf8"), "stdin");
    assert.equal(gatewayCalls[2].session.sourcePath, session.metadata.source_path);
    assert.equal(gatewayCalls[2].userKey, user.username);
    assert.equal(gatewayCalls[2].project.ownerUserKey, user.username);
    assert.equal(gatewayCalls[2].session.metadata.session_git_command_actor_user_key, user.username);
  });
});

test("the AI's Git runs local commands in a connected copy without a credential, refuses its remote and gh there, and stays refused beside it", async () => {
  await withTemporaryRoot(async (root) => {
    const session = githubSession(root);
    const sessionRoot = path.dirname(session.metadata.source_path);
    const copyPath = path.join(sessionRoot, "connected", "library");
    const commit = "a".repeat(40);
    session.metadata.connected_copies = JSON.stringify({
      library: { repository: "acme/library", branch: "main", path: copyPath, baseCommit: commit, canonicalCommit: commit }
    });
    await mkdir(path.join(copyPath, "src"), { recursive: true });
    await mkdir(path.join(sessionRoot, "connected", "other"), { recursive: true });
    const gatewayCalls = [];
    const service = serviceForSession(session, {
      async runGatewayCommand(request) {
        gatewayCalls.push(request);
        return { exitCode: 0, ok: true, stdout: "export default 1;" };
      }
    });

    const shown = await service.run({ args: ["show", "HEAD:index.js"], command: "git", cwd: path.join(copyPath, "src"), runsLocally: true,
      sessionId: session.sessionId, env: { GIT_CONFIG_GLOBAL: path.join(root, "gitconfig") } });
    assert.equal(shown.ok, true);
    // Real Git in the copy, which takes the shell's own GIT_CONFIG_GLOBAL as any Git does.
    assert.deepEqual(shown.local.config, [["safe.directory", copyPath], ["safe.directory", path.join(copyPath, "src")]]);
    assert.deepEqual(shown.local.env, { GIT_TERMINAL_PROMPT: "0" });
    assert.equal(gatewayCalls.length, 0);

    for (const [command, args] of [["git", ["push", "origin", "HEAD:main"]], ["git", ["fetch", "origin"]], ["gh", ["pr", "list"]]]) {
      const refused = await service.run({ args, command, cwd: copyPath, sessionId: session.sessionId });
      assert.equal(refused.code, "vibe64_codex_git_command_connected_remote", `${command} ${args[0]}`);
      assert.match(refused.error, /connected repository library .*Save saves it to its main and Update brings in its main/u);
    }
    const beside = await service.run({ args: ["status"], command: "git", cwd: path.join(sessionRoot, "connected", "other"), sessionId: session.sessionId });
    assert.equal(beside.code, "vibe64_codex_git_command_cwd_invalid");
    assert.equal(gatewayCalls.length, 0, "nothing ran in the editor");
  });
});

// An agent's shell has no Git or gh variables but Vibe64's own (commandBaseEnv): this process's environment without
// those a test host sets for its own Git.
function agentShellEnv() {
  return Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^(?:GIT|GH)_/u.test(name)));
}

// The editor's TMPDIR for one test, short as a host's is, which holds the
// session's own temporary folder; it is removed with all in it.
async function withEditorTemp(callback) {
  const editorTemp = await realpath(await mkdtemp(path.join(tmpdir(), "v64-et-")));
  const previous = process.env.TMPDIR;
  process.env.TMPDIR = editorTemp;
  try {
    return await callback(editorTemp);
  } finally {
    if (previous === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = previous;
    await rm(editorTemp, { force: true, recursive: true });
  }
}

// A session's source with one commit, a connected copy, its own temporary
// folder in the editor's TMPDIR, and another session beside it, with the
// generated wrapper running through the real gateway.
async function temporaryFolderFixture(root, editorTemp, { identity = {} } = {}) {
  const session = sessionSource(root, "temp-session");
  const source = session.metadata.source_path;
  const sessionRoot = path.dirname(source);
  const temp = sessionTempPath(source);
  assert.equal(path.dirname(temp), editorTemp);
  const copy = path.join(sessionRoot, "connected", "library");
  const otherSource = path.join(root, "managed", "sessions", "active", "other-session", "source");
  // The rest of the editor's TMPDIR, which every session's folder shares.
  const sharedTemp = editorTemp;
  const commit = "a".repeat(40);
  session.metadata.connected_copies = JSON.stringify({
    library: { repository: "acme/library", branch: "main", path: copy, baseCommit: commit, canonicalCommit: commit }
  });
  const plain = { GIT_CONFIG_NOSYSTEM: "1", HOME: root, PATH: process.env.PATH,
    GIT_AUTHOR_NAME: "Fixture", GIT_AUTHOR_EMAIL: "fixture@example.invalid",
    GIT_COMMITTER_NAME: "Fixture", GIT_COMMITTER_EMAIL: "fixture@example.invalid" };
  for (const folder of [source, copy, otherSource]) {
    await mkdir(folder, { recursive: true });
    for (const args of [["init", "--quiet", "-b", "main"], ["commit", "--quiet", "--allow-empty", "-m", path.basename(folder)]]) {
      const result = await runProcessWithInput("git", args, { cwd: folder, env: plain });
      assert.equal(result.exitCode, 0, result.stderr);
    }
  }
  await mkdir(temp, { mode: 0o770 });
  const calls = [];
  const service = serviceForSession(session, {
    runGatewayCommand: (request) => {
      calls.push(request);
      return runVibe64Command(request);
    }
  });
  const prepared = await prepareCodexGitCommand({
    commandService: service,
    env: { VIBE64_CODEX_ATTACHMENTS_ROOT: path.join(root, "attachments") },
    sessionId: session.sessionId,
    stateRoot: root
  });
  const baseEnv = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("GIT_")));
  const git = (args, { cwd = temp, env = {} } = {}) => runProcessWithInput(path.join(prepared.hostWrapperDir, "git"), args, {
    cwd,
    env: { ...baseEnv, ...prepared.env, ...identity, ...env }
  });
  return { baseEnv, calls, copy, git, otherSource, plain, prepared, session, sharedTemp, source, temp };
}

// Runs `program` (an ES module) with Node, its `git` the session's wrapper, and kills it at `limitMs`.
function runNodeProgramBounded(program, args, { cwd, env, limitMs }) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ["--input-type=module", "-e", program, ...args], { cwd, env, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    child.stdout.on("data", (chunk) => { stdout += chunk; });
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
    }, limitMs);
    child.once("error", reject);
    child.once("close", (exitCode) => {
      clearTimeout(timer);
      resolve({ exitCode, stderr, stdout, timedOut });
    });
  });
}

// Node's async execFile and spawn leave a child's stdin an open pipe nobody writes: a test fixture's `git init` hung
// for ever while the wrapper read all stdin before sending the command.
test("a program in the session runs Git through promisified async execFile, stdin left open, and it finishes", { timeout: 60_000 }, async () => {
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
        request.args.at(-2) === "remote"), `git ${args.join(" ")} reached the gateway`);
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

    assert.equal((await runProcessWithInput("git", ["rev-parse", "HEAD"], { cwd: otherSource, env: plain })).stdout, otherHead);
    for (const made of [path.join(temp, "stolen"), path.join(otherSource, "made-elsewhere"), path.join(source, "nested")]) {
      assert.equal(await stat(made).then(() => true, () => false), false, made);
    }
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
    const plain = agentShellEnv();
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
    assert.equal((await runProcessWithInput("git", ["init", "--quiet"], { cwd, env: agentShellEnv() })).exitCode, 0);
    const prepared = await prepareCodexGitCommand({
      commandService: serviceForSession(session, { runGatewayCommand: runVibe64Command }),
      env: { VIBE64_CODEX_ATTACHMENTS_ROOT: path.join(root, "attachments") },
      sessionId: session.sessionId,
      stateRoot: root
    });
    const script = '"$0" rev-parse --is-inside-work-tree >/dev/null && sed -n "s/^flags:[[:space:]]*//p" /proc/self/fdinfo/0 && cat';
    const shellEnv = agentShellEnv();
    delete shellEnv.NODE_OPTIONS;
    const child = spawn("/bin/sh", ["-c", script, path.join(prepared.hostWrapperDir, "git")], {
      cwd, env: { ...shellEnv, ...prepared.env }, stdio: ["pipe", "pipe", "pipe"]
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => { stdout += chunk; });
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    child.stdin.on("error", () => {});
    const late = setTimeout(() => child.stdin.end("late input"), 1000);
    const [exitCode] = await once(child, "close");
    clearTimeout(late);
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
    const plain = agentShellEnv();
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

// The exit check as Git runs it, its pre-push hook: commits the remote has not got whose author or committer is not
// someone the session's commits named.
test("the push check refuses commits naming someone who never spoke, and nothing the remote has or nobody sends", async () => {
  await withTemporaryRoot(async (root) => {
    const plain = agentShellEnv();
    const as = (name) => ({ ...plain, GIT_AUTHOR_EMAIL: `${name.toLowerCase()}@example.test`, GIT_AUTHOR_NAME: name,
      GIT_COMMITTER_EMAIL: `${name.toLowerCase()}@example.test`, GIT_COMMITTER_NAME: name });
    const work = path.join(root, "work");
    const run = async (args, { cwd = work, env = as("Ana") } = {}) => {
      const result = await runProcessWithInput("git", args, { cwd, env });
      return { exitCode: result.exitCode, ok: result.exitCode === 0, stderr: result.stderr, stdout: result.stdout };
    };
    assert.equal((await run(["init", "--quiet", "--bare", "-b", "main", "remote.git"], { cwd: root })).ok, true);
    assert.equal((await run(["clone", "--quiet", "remote.git", "work"], { cwd: root })).ok, true);
    await run(["commit", "--quiet", "--allow-empty", "-m", "published"]);
    assert.equal((await run(["push", "--quiet", "origin", "HEAD:main", "HEAD:refs/heads/doomed"])).ok, true);
    await run(["commit", "--quiet", "--allow-empty", "-m", "ana"]);
    await run(["commit", "--quiet", "--allow-empty", "-m", "mallory"], { env: as("Mallory") });
    const ana = { email: "ana@example.test", name: "Ana" };
    const mallory = { email: "MALLORY@example.test", name: "Mallory" };
    const checked = (args, people) => run(["-c", `core.hooksPath=${PUSH_CHECK_HOOKS_DIR}`, ...args], {
      env: {
        ...as("Ana"),
        [PUSH_CHECK_ENV.node]: process.execPath,
        [PUSH_CHECK_ENV.people]: JSON.stringify(people),
        [PUSH_CHECK_ENV.script]: PUSH_CHECK_SCRIPT
      }
    });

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
    // Without the people it may name, or Node to run it, the check stops the push.
    const unnamed = await run(["-c", `core.hooksPath=${PUSH_CHECK_HOOKS_DIR}`, "push", "origin", "HEAD:main"], {
      env: { ...as("Ana"), [PUSH_CHECK_ENV.node]: process.execPath, [PUSH_CHECK_ENV.script]: PUSH_CHECK_SCRIPT }
    });
    assert.equal(unnamed.ok, false);
    assert.match(unnamed.stderr, /did not say who this session's commits may name/u);
    const nodeless = await run(["-c", `core.hooksPath=${PUSH_CHECK_HOOKS_DIR}`, "push", "origin", "HEAD:main"]);
    assert.equal(nodeless.ok, false);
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

// Load review 2026-10-29: each GitHub session-work check ran `gh auth token`
// and `git config` as the person before its own job, three managed jobs where
// one does the work. The server's update probe runs every 30 seconds.
function credentialGateway({
  commandResult = { exitCode: 0, ok: true, stdout: "" },
  identityResult = () => ({ exitCode: 0, ok: true, stdout: "user.name Ana Diaz\nuser.email ana@example.test\n" })
} = {}) {
  const calls = { command: 0, identity: 0, repositoryConfig: 0, token: 0 };
  const executions = [];
  return {
    calls,
    executions,
    async runGatewayCommand(request) {
      executions.push({ args: request.args.slice(0, 2), execution: request.execution, sessionId: request.session?.sessionId });
      if (request.command === "gh" && request.args[0] === "auth") {
        calls.token += 1;
        return { exitCode: 0, ok: true, stdout: `token-${calls.token}\n` };
      }
      if (request.actor === "owner-user" && request.args[0] === "config") {
        calls.identity += 1;
        return identityResult(request);
      }
      // An agent's command with the token reads its repository's config first.
      if (request.args[0] === "config" && request.args.includes("--list")) {
        calls.repositoryConfig += 1;
        return { exitCode: 0, ok: true, stdout: "" };
      }
      calls.command += 1;
      return typeof commandResult === "function" ? commandResult(request) : commandResult;
    }
  };
}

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

test("a GitHub authentication rejection drops the actor's cached token", async () => {
  await withTemporaryRoot(async (root) => {
    const session = githubSession(root);
    await mkdir(session.metadata.source_path, { recursive: true });
    let rejected = false;
    const gateway = credentialGateway({
      commandResult: () => rejected
        // The session repository operation relays Git's failure in its JSON stdout.
        ? { exitCode: 1, ok: false, stdout: JSON.stringify({ ok: false, error: { message:
            "remote: Invalid username or password.\nfatal: Authentication failed for 'https://github.com/owner/repo.git/'" } }) }
        : { exitCode: 0, ok: true, stdout: "{\"ok\":true}" }
    });
    const service = serviceForSession(session, { runGatewayCommand: gateway.runGatewayCommand });

    const context = await service.sessionWorkSaveContext({ session });
    await context.runCommand({ args: ["ls-remote"], command: "git" });
    await service.sessionWorkSaveContext({ session });
    assert.equal(gateway.calls.token, 1, "a successful operation keeps the cached token");

    rejected = true;
    const failed = await context.runCommand({ args: ["ls-remote"], command: "git" });
    assert.equal(failed.ok, false, "the rejection is returned unchanged");
    const renewed = await service.sessionWorkSaveContext({ session });
    assert.equal(gateway.calls.token, 2);
    assert.equal(renewed.commandOptions.gitAuthToken, "token-2");

    // An agent's gh command rejected with HTTP 401 drops it the same way.
    gateway.calls.token = 0;
    const agent = serviceForSession(session, {
      runGatewayCommand: async (request) => request.command === "gh" && request.args[0] !== "auth"
        ? { exitCode: 1, ok: false, outputEncoding: "base64",
            stderr: Buffer.from("HTTP 401: Bad credentials (https://api.github.com/user)").toString("base64") }
        : gateway.runGatewayCommand(request)
    });
    await agent.run({ args: ["api", "user"], command: "gh", sessionId: session.sessionId });
    await agent.run({ args: ["api", "user"], command: "gh", sessionId: session.sessionId });
    assert.equal(gateway.calls.token, 2);
  });
});

test("Codex reports the underlying GitHub token lookup failure", async () => {
  await withTemporaryRoot(async (root) => {
    const session = githubSession(root);
    await mkdir(session.metadata.source_path, { recursive: true });
    const service = serviceForSession(session, {
      async runGatewayCommand() {
        return {
          exitCode: 2,
          ok: false,
          code: "vibe64_command_capture_failed",
          execution: { id: "failed-token-lookup" },
          stderr: "GitHub token lookup failed in the user home."
        };
      }
    });

    const result = await service.run({
      args: ["fetch", "origin", "main"],
      command: "git",
      sessionId: session.sessionId
    });

    assert.equal(result.ok, false);
    assert.equal(result.code, "vibe64_codex_git_command_github_auth_unavailable");
    assert.equal(result.errorCode, "vibe64_command_capture_failed");
    assert.equal(result.executionId, "failed-token-lookup");
    assert.equal(result.error, "GitHub token lookup failed in the user home.");
  });
});


test("real Git through the generated wrapper keeps its own bytes, stdin, exit codes and failures", async () => {
  await withTemporaryRoot(async (root) => {
    const session = sessionSource(root, "byte-output");
    const cwd = session.metadata.source_path;
    await mkdir(cwd, { recursive: true });
    const service = serviceForSession(session, { runGatewayCommand: runVibe64Command });
    const prepared = await prepareCodexGitCommand({
      commandService: service,
      env: { VIBE64_CODEX_ATTACHMENTS_ROOT: path.join(root, "attachments") },
      sessionId: session.sessionId,
      stateRoot: root
    });
    const env = { ...agentShellEnv(), ...prepared.env };
    const git = (args, input = "") => runProcessWithInput(path.join(prepared.hostWrapperDir, "git"), args, { cwd, env, input });
    assert.equal((await git(["init", "--quiet"])).exitCode, 0);
    for (const expected of [
      Buffer.alloc(0), Buffer.from("no final newline"), Buffer.from(" \t\nline\n\n \t"),
      Buffer.from([0, 255, 128, 0, 10, 13]), Buffer.alloc(1024 * 1024, 0xff)
    ]) {
      const stored = await git(["hash-object", "-w", "--stdin"], expected);
      assert.equal(stored.exitCode, 0, stored.stderr);
      const output = await git(["cat-file", "blob", stored.stdout.trim()]);
      assert.equal(output.exitCode, 0, output.stderr);
      assert.deepEqual(output.stdoutBytes, expected);
      assert.deepEqual(output.stderrBytes, Buffer.alloc(0));
    }
    const names = [" leading space", "embedded\nnewline", "trailing space "];
    for (const name of names) await writeFile(path.join(cwd, name), "file");
    await git(["add", "--", ...names]);
    const listed = await git(["ls-files", "-z"]);
    assert.deepEqual(listed.stdoutBytes, Buffer.from(names.sort().join("\0") + "\0"));
    const failed = await git(["-c", "alias.probe=!printf ' \\tno newline' >&2; exit 7", "probe"]);
    assert.equal(failed.exitCode, 7);
    assert.equal(failed.stderr, " \tno newline");
    assert.equal(failed.stdout, "");
    const silentFailure = await git(["-c", "alias.probe=!printf 'stdout only'; exit 7", "probe"]);
    assert.equal(silentFailure.exitCode, 7);
    assert.equal(silentFailure.stdout, "stdout only");
    assert.equal(silentFailure.stderr, "");
    const missing = await git(["rev-parse", "--verify", "--quiet", "refs/heads/missing"]);
    assert.equal(missing.exitCode, 1);
    assert.equal(missing.stdout + missing.stderr, "");
    const fatal = await git(["cat-file", "-p", "no-such-object"]);
    assert.equal(fatal.exitCode, 128);
    assert.match(fatal.stderr, /^fatal: /u);
    // A commit message no terminal can write ends at once, as before, rather than wait for an editor.
    await writeFile(path.join(cwd, "edited"), "x");
    await git(["add", "edited"]);
    const editor = await git(["commit"]);
    assert.notEqual(editor.exitCode, 0);
    assert.match(editor.stderr, /empty commit message/u);
    const denied = await service.run({ command: "git", args: ["status"], sessionId: session.sessionId, cwd: path.dirname(cwd) });
    assert.equal(denied.ok, false);
    assert.match(denied.error, /works in this session's source, its connected copies and its own temporary folder/u);
    const deniedThroughWrapper = await runProcessWithInput(path.join(prepared.hostWrapperDir, "git"), ["status"], { cwd: path.dirname(cwd), env });
    assert.equal(deniedThroughWrapper.exitCode, 1);
    assert.match(deniedThroughWrapper.stderr, /vibe64_codex_git_command_cwd_invalid: /u);
  });
});

test("Genesis verification stays current through the actual Git wrapper until source changes", async () => {
  await withTemporaryRoot(async (root) => {
    const session = sessionSource(root, "genesis-verification");
    const cwd = session.metadata.source_path;
    await mkdir(cwd, { recursive: true });
    const initial = await runProcessWithInput("git", ["init", "--quiet"], { cwd });
    assert.equal(initial.exitCode, 0, initial.stderr);
    await initializeGenesisProject({ projectRoot: cwd });
    await writeFile(path.join(cwd, "genesis/blueprint.md"), "# Blueprint\n\nA verification fixture.\n");
    await writeFile(path.join(cwd, "genesis/stack.md"), '# Stack\n\n## Components\n\n## Verification\n\n- Verify `fixture`: `node` `-e` `process.exit(0)`\n');
    await writeFile(path.join(cwd, ".gitignore"), "node_modules/\n");
    await writeFile(path.join(cwd, "value.js"), "export const value = 1;\n");
    const require = createRequire(new URL("../../packages/vibe64-genesis/package.json", import.meta.url));
    const compiler = pathToFileURL(require.resolve("genesis-compiler")).href;
    const prepared = await prepareCodexGitCommand({
      commandService: serviceForSession(session, { runGatewayCommand: runVibe64Command }),
      env: { VIBE64_CODEX_ATTACHMENTS_ROOT: path.join(root, "attachments") },
      sessionId: session.sessionId, stateRoot: root
    });
    const proof = await runProcessWithInput(process.execPath, ["--input-type=module", "-e", `
      import assert from "node:assert/strict";
      import { execFileSync } from "node:child_process";
      import { writeFile } from "node:fs/promises";
      import { check, verify } from ${JSON.stringify(compiler)};
      const projectRoot = ${JSON.stringify(cwd)};
      for (const tracked of [false, true]) {
        await writeFile(projectRoot + "/value.js", "export const value = 1;\\n");
        const verified = await verify({ projectRoot });
        assert.equal(verified.status, "passed", JSON.stringify(verified));
        if (tracked) execFileSync("git", ["add", "-f", ".genesis/verification.json"], { cwd: projectRoot });
        for (let i = 0; i < 2; i++) {
          assert.equal((await verify({ projectRoot })).status, "passed");
          assert.equal((await check({ projectRoot })).verification, "current");
          assert.equal((await check({ projectRoot })).verification, "current");
        }
        await writeFile(projectRoot + "/value.js", "export const value = 2;\\n");
        assert.equal((await check({ projectRoot })).verification, "stale");
      }
    `], { cwd, env: { ...process.env, ...prepared.env, PATH: `${prepared.hostWrapperDir}${path.delimiter}${process.env.PATH}` } });
    assert.equal(proof.exitCode, 0, proof.stderr);
  });
});

test("a local-source session with a GitHub upstream saves without the GitHub actor", async () => {
  await withTemporaryRoot(async (root) => {
    // The session clone's origin is the local folder's own GitHub upstream.
    const session = sessionSource(root, "local-session", {
      repository_mode: "local_source",
      source_remote_url: "https://github.com/owner/repo.git"
    });
    await mkdir(session.metadata.source_path, { recursive: true });
    const gatewayCalls = [];
    const metadataReads = [];
    const service = serviceForSession(session, {
      metadataReads,
      async runGatewayCommand(request) {
        gatewayCalls.push(request);
        return { exitCode: 0, ok: true, stdout: "" };
      }
    });
    const context = await service.sessionWorkSaveContext({ sessionId: session.sessionId });
    assert.equal(context.ok, true, context.error);
    assert.equal(context.actor.githubRequired, false);
    assert.deepEqual(context.commandOptions, {});
    assert.equal(gatewayCalls.length, 0, "no gh auth token lookup");
    assert.ok(metadataReads.includes("repository_mode"));
  });
});

// Every git and gh the AI runs starts this wrapper, so its own start is paid on every call: measured on 7 Dec 2026 at
// about 85 ms for Node itself and 50-60 ms more for loading node:http, which its one local request to the editor never
// needed. Its work is one request per call, on a plain socket, whatever the answer's size; nothing per call grows.
test("the Git wrapper's per-call work is one plain-socket request to the editor: no HTTP client loaded, none repeated", async () => {
  await withTemporaryRoot(async (root) => {
    let requests = 0;
    const big = "x".repeat(2 * 1024 * 1024);
    const prepared = await prepareCodexGitCommand({
      commandService: { logger: silentLogger, run: async (input) => {
        requests += 1;
        // The editor answers after its own work (reads, checks): never before the wrapper's request is whole.
        for (let turn = 0; turn < 50; turn += 1) await new Promise((resolve) => setImmediate(resolve));
        return { ok: true, exitCode: 0, stdout: input.args[0] === "big" ? big : `call ${requests}` };
      } },
      env: { VIBE64_CODEX_ATTACHMENTS_ROOT: path.join(root, "attachments") },
      sessionId: "wrapper-cost",
      stateRoot: root
    });
    const loaded = path.join(root, "loaded.txt");
    const probe = path.join(root, "probe.mjs");
    await writeFile(probe, `import { appendFileSync } from "node:fs";
process.on("exit", () => appendFileSync(${JSON.stringify(loaded)}, process.moduleLoadList.filter((name) => /^NativeModule (_?http|net)$/u.test(name)).join(",") + "\\n"));
`);
    const gh = (args) => runProcessWithInput(path.join(prepared.hostWrapperDir, "gh"), args, {
      cwd: root, env: { ...process.env, ...prepared.env, NODE_OPTIONS: `--import=${pathToFileURL(probe).href}` }
    });
    for (const calls of [2, 8]) {
      requests = 0;
      await writeFile(loaded, "");
      for (let index = 0; index < calls; index += 1) {
        const result = await gh(["issue", "view", String(index)]);
        assert.equal(result.exitCode, 0, result.stderr);
        assert.equal(result.stdout, `call ${index + 1}`);
      }
      assert.equal(requests, calls, `${calls} calls make ${calls} requests, never more`);
      const modules = (await readFile(loaded, "utf8")).trim().split("\n");
      assert.equal(modules.length, calls);
      for (const line of modules) assert.equal(line, "NativeModule net", "a plain socket, and no HTTP client is loaded");
    }
    const large = await gh(["big"]);
    assert.equal(large.exitCode, 0, large.stderr);
    assert.equal(large.stdout.length, big.length, "an answer of any size arrives whole");
  });
});
