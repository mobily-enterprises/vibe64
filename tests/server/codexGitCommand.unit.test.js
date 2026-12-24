// The managed Git wrapper and its editor service: GitHub refresh, the wrapper's transport and budgets, preparation of the
// wrappers, the AI's local Git in the session, and Git's own bytes through the wrapper. The temporary folder's places are
// in codexGitCommandTemporaryFolder.unit.test.js, and the identity every commit and Save names in
// codexGitCommandIdentity.unit.test.js.

import { silentLogger } from "@jskit-ai/kernel/server/runtime/logger";
import assert from "node:assert/strict";
import { once } from "node:events";
import {
  mkdir,
  readFile,
  rm,
  stat,
  writeFile
} from "node:fs/promises";
import http from "node:http";
import { createRequire } from "node:module";
import path from "node:path";
import test from "node:test";
import { prepareAgentHelperCommand } from "../../packages/vibe64-terminals/src/server/agentHelperCommand.js";
import { pathToFileURL } from "node:url";
import { runVibe64Command } from "../../packages/vibe64-execution/src/server/runVibe64Command.js";
import { initializeGenesisProject } from "../../packages/vibe64-genesis/src/server/index.js";
import { createService as createProjectService } from "../../packages/vibe64-project/src/server/service.js";
import { createVibe64ProjectChangedPublisher } from "../../packages/vibe64-project/src/server/projectActions.js";
import { runWithProjectRequestContext } from "@local/vibe64-core/server/projectRequestContext";
import { currentOsUser } from "@local/vibe64-core/server/osUserIdentity";
import { VIBE64_RUNTIME_NAMESPACE_ENV } from "@local/studio-terminal-core/server/studioRuntimeIdentity";
import { prepareCodexGitCommand } from "@local/vibe64-terminals/server/codexGitCommand";
import { wrapperScriptSource } from "../../packages/vibe64-terminals/src/server/codexGitCommandWrappers.js";
import { projectServiceCollaborators, withTemporaryRoot } from "./vibe64TestHelpers.js";
import {
  agentShellEnv,
  credentialGateway,
  githubSession,
  identityGateway,
  runProcessWithInput,
  runWithOpenStdin,
  serviceForSession,
  sessionSource
} from "./codexGitCommandFixtures.js";

process.env[VIBE64_RUNTIME_NAMESPACE_ENV] = "unit-owner";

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
// checks that, on the clock it controls). The only shorter timer between them is the clients' connection deadline
// (CODEX_GIT_COMMAND_HEALTH_TIMEOUT_MS, 2 s in the editor), which must end once connected: here a command outlives it
// and still succeeds, and one that hangs is stopped at a budget past it, not at it. The wrapper is written with a
// connection deadline of its own, a fraction of the editor's, so the test waits tenths of seconds, not seconds.
// A command the editor runs is one that carries the session's GitHub token: here gh's, after its quick token and
// config reads.
test("managed Git waits past the connection deadline and the executor stops work at its budget", async () => {
  const connectTimeoutMs = 200;
  const slowMs = connectTimeoutMs + 500;
  const budgetMs = connectTimeoutMs + 1_800;
  await withTemporaryRoot(async (root) => {
    const session = githubSession(root, "command-deadline");
    const cwd = session.metadata.source_path;
    await mkdir(cwd, { recursive: true });
    const calls = [];
    const events = [];
    let script = `setTimeout(() => process.stdout.write('slow success'), ${slowMs})`;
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
    await writeFile(command, wrapperScriptSource(path.join(prepared.hostWrapperDir, "controls", "git.json"), { connectTimeoutMs }));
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
    assert.ok(performance.now() - started >= budgetMs - 1_000, "The command gets the requested budget, not the connection deadline");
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

    // An archive with --remote asks another repository's git-upload-archive (23 Dec 2026). Git itself refuses an
    // abbreviation of it locally; the editor refuses that too, with the connected copy's reason instead of Git's fatal.
    for (const [command, args] of [["git", ["push", "origin", "HEAD:main"]], ["git", ["fetch", "origin"]], ["gh", ["pr", "list"]],
      ["git", ["archive", "--remote=origin", "HEAD"]], ["git", ["archive", "--remote", "ssh://example.com/acme/library", "HEAD"]],
      ["git", ["-c", "core.quotepath=false", "archive", "--format=tar", "--rem=origin", "HEAD"]]]) {
      const refused = await service.run({ args, command, cwd: copyPath, sessionId: session.sessionId });
      assert.equal(refused.code, "vibe64_codex_git_command_connected_remote", `${command} ${args.join(" ")}`);
      assert.match(refused.error, /connected repository library .*Save saves it to its main and Update brings in its main/u);
    }
    const beside = await service.run({ args: ["status"], command: "git", cwd: path.join(sessionRoot, "connected", "other"), sessionId: session.sessionId });
    assert.equal(beside.code, "vibe64_codex_git_command_cwd_invalid");
    assert.equal(gatewayCalls.length, 0, "nothing ran in the editor");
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
    // An agent's shell, with a home of the test's own: no Git config of the test host's.
    const env = { ...agentShellEnv(), HOME: root, ...prepared.env };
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
    // A home of the test's own, for every Git here: no Git config of the test host's.
    const initial = await runProcessWithInput("git", ["init", "--quiet"], { cwd, env: { ...process.env, HOME: root } });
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
    `], { cwd, env: { ...process.env, HOME: root, ...prepared.env, PATH: `${prepared.hostWrapperDir}${path.delimiter}${process.env.PATH}` } });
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
