import assert from "node:assert/strict";
import { execFile, spawn, spawnSync } from "node:child_process";
import { promisify } from "node:util";
import { mkdir, mkdtemp, realpath, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import {
  createAgentSessionCommandService,
  prepareAgentSessionCommand
} from "../../packages/vibe64-terminals/src/server/agentSessionCommand.js";
import {
  genesisCommandShimDirectory,
  genesisProjectContractNeedsAttention,
  initializeGenesisProject
} from "../../packages/vibe64-genesis/src/server/index.js";
import { resolveCommandEnv } from "../../packages/vibe64-execution/src/server/env/resolveCommandEnv.js";
import {
  installVibe64SessionViewResolver,
  vibe64SessionView
} from "../../packages/vibe64-execution/src/server/managedExecution.js";
import {
  currentProjectRequestContext,
  runWithProjectRequestContext
} from "../../packages/vibe64-core/src/server/projectRequestContext.js";
import { requestUnixJsonCommand } from "../../packages/vibe64-terminals/src/server/unixJsonCommand.js";
import { sessionTempPath } from "@local/vibe64-core/server/sessionSourcePath";
import { silentLogger } from "@jskit-ai/kernel/server/runtime/logger";

async function eventually(check, message) {
  const deadline = Date.now() + 10_000;
  while (!check()) {
    assert.ok(Date.now() < deadline, message);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

test("agent shell commands run as session-owned managed executions and drain on session close", async (t) => {
  for (const [name, value] of Object.entries({ GENESIS_PARSER_ROOT: "/release/genesis-parsers", GENESIS_PARSER_AUTO_INSTALL: "0" })) {
    const before = process.env[name];
    process.env[name] = value;
    t.after(() => {
      if (before === undefined) delete process.env[name];
      else process.env[name] = before;
    });
  }
  const temporaryRoot = await mkdtemp(path.join(os.tmpdir(), "vibe64-agent-session-command-"));
  // The editor's TMPDIR, which holds the session's own temporary folder: a short folder of its own under /tmp, as
  // every test holding a socket keeps it, whatever TMPDIR the tests run with. A folder below theirs would leave the
  // session's sockets no room, so the AI would be refused (vibe64_session_temp_folder_too_long): already under a
  // runner's /var/tmp/v64-tmp, past the 54 bytes such a TMPDIR may have, and under a Vibe64 session's own TMPDIR.
  const editorTemp = await realpath(await mkdtemp("/tmp/v64-asc-"));
  t.after(() => rm(editorTemp, { force: true, recursive: true }));
  const previousTmpdir = process.env.TMPDIR;
  process.env.TMPDIR = editorTemp;
  t.after(() => {
    if (previousTmpdir === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = previousTmpdir;
  });
  const sessionId = "session-1";
  const projectSlug = "project-1";
  const projectRoot = path.join(temporaryRoot, "project");
  const sourceRoot = path.join(temporaryRoot, "sessions", "active", sessionId, "source");
  const wrapperHostDir = path.join(temporaryRoot, "wrappers");
  const runCalls = [];
  let projectEnv = { DB_NAME: "new_database", DB_USER: "managed_writer", SERVICE_URL: "https://current.example.test" };
  let environmentFailure = null;
  let environmentStatus = "not-prepared";
  let commandExitCode = 0;
  const stopOwnedCalls = [];
  const stopCalls = [];
  // 16 Dec 2026, on a workspace: each ended agent command stayed open until the host's minute sweep, two root helper calls
  // apiece. A command whose result is read is closed at once, with its exit status.
  const endCalls = [];
  // A command that is still running: its runner writes no result.
  const RUNNING_COMMAND = "sleep 300";
  const descriptor = {
    metadata: {
      source_kind: "session_clone",
      source_path: sourceRoot,
      source_path_authority: "managed_session_source"
    },
    sessionId,
    sessionRoot: path.join(temporaryRoot, "state", sessionId)
  };
  const project = {
    projectRoot,
    slug: projectSlug
  };
  await writeFile(path.join(temporaryRoot, ".keep"), "");
  const setupRetries = [];
  // The session's running workspace preparation, as the preparation service answers it: none until a test holds one.
  let preparing = null;
  let preparationReads = 0;
  const service = createAgentSessionCommandService({ logger: silentLogger,
    waitForWorkspaceSetup: (id) => {
      assert.equal(id, sessionId);
      preparationReads += 1;
      return preparing;
    },
    async retryWorkspaceSetup(id) {
      setupRetries.push(id);
      return { state: { status: "running", currentLabel: "Install dependencies" } };
    },
    project: {
      async createRuntime() { return { async getSession() { return descriptor; }, getSessionWithoutSource(sessionId) { return this.getSession(sessionId); } }; },
      createRuntimeWithoutSource(options) { return this.createRuntime(options); },
      async inspectWorkspaceSetup() { return { status: "ready", steps: [], diagnostics: [] }; },
      async createSessionStore() {
        return {
          async readSessionSourceDescriptor() {
            return descriptor;
          },
          async readBackgroundTask() {
            return null;
          },
          async readMetadataValue(_sessionId, name) {
            return name === "connected_copies" ? "" : JSON.stringify({ status: "succeeded" });
          }
        };
      },
      async readCurrentProject() {
        return project;
      },
      async projectInspectionEnvironment(input) {
        assert.equal(input.sessionId, sessionId);
        assert.equal(input.session.metadata.source_path, sourceRoot);
        if (environmentFailure) throw environmentFailure;
        return projectEnv;
      },
      async projectEnvironmentStatus() {
        return { status: environmentStatus, keys: Object.keys(projectEnv), resources: [] };
      },
      async projectExecutionEnvironment() {
        assert.fail("Shell environment reads must not provision resources or acquire the active agent's source lock.");
      },
      async runInProjectContext(slug, operation) {
        assert.equal(slug, projectSlug);
        return operation();
      }
    },
    async runCommand(request) {
      runCalls.push(request);
      if (Buffer.from(request.baseEnv.VIBE64_AGENT_SESSION_RUN_COMMAND_BASE64, "base64").toString("utf8") === RUNNING_COMMAND) {
        return { execution: { id: "execution-running" }, ok: true };
      }
      await writeFile(request.baseEnv.VIBE64_AGENT_SESSION_RUN_OUTPUT_PATH, "started chrome\n");
      await writeFile(request.baseEnv.VIBE64_AGENT_SESSION_RUN_RESULT_PATH, `${commandExitCode}\n`);
      return {
        execution: { id: "execution-1" },
        ok: true
      };
    },
    async stopExecution(executionId, options) {
      stopCalls.push([executionId, options]);
      return { executionId, ok: true, stopped: true };
    },
    async endExecution(executionId, ending) {
      endCalls.push([executionId, ending]);
      return { ok: true, closed: true };
    },
    async stopOwnedExecutions(selector, options) {
      stopOwnedCalls.push([selector, options]);
      return {
        closed: 1,
        processExitProofs: [{ executionId: "execution-1", ok: true, stopped: true }],
        supported: true
      };
    }
  });

  try {
    await mkdir(sourceRoot, { recursive: true });
    await promisify(execFile)("git", ["init", "--quiet", sourceRoot]);
    await initializeGenesisProject({ projectRoot: sourceRoot });
    await service.bindSession(sessionId, { wrapperHostDir });
    const command = "/usr/bin/google-chrome --headless https://example.test &";
    const result = await service.run({
      commandBase64: Buffer.from(command, "utf8").toString("base64url"),
      cwd: sourceRoot,
      env: {
        DBUS_SESSION_BUS_ADDRESS: "unix:path=/run/user/1000/bus",
        DBUS_STARTER_ADDRESS: "unix:path=/run/user/1000/bus",
        DBUS_STARTER_BUS_TYPE: "session",
        SAFE_ENV: "kept",
        DB_NAME: "stale_database",
        VIBE64_SESSION_RENAME_CONTROL: "rename-only-capability",
        GENESIS_PARSER_ROOT: "/untrusted/parser-cache",
        GENESIS_PARSER_AUTO_INSTALL: "1",
        VIBE64_AGENT_SESSION_COMMAND_TOKEN: "must-not-leak"
      },
      sessionId
    });

    assert.equal(result.ok, true);
    assert.equal(result.stdout, "started chrome\n");
    assert.equal(runCalls.length, 1);
    assert.deepEqual(endCalls, [["execution-1", { exitCode: 0 }]], "its execution is closed with its exit status once it ended");
    const request = runCalls[0];
    assert.equal(request.mode, "detached");
    assert.equal(request.execution.kind, "job");
    assert.equal(request.execution.lifecycle, "service");
    assert.equal(request.execution.ownerId, sessionId);
    assert.equal(request.execution.projectSlug, projectSlug);
    assert.equal(request.execution.sessionId, sessionId);
    assert.equal(request.cwd, sourceRoot);
    // The session's own temporary folder, in the editor's TMPDIR, is its commands' TMPDIR.
    const tempRoot = sessionTempPath(sourceRoot);
    assert.equal(path.dirname(tempRoot), editorTemp);
    assert.deepEqual(request.allowedRoots, [sourceRoot, tempRoot]);
    // It names its execution's project and session, and so gets the view the host's resolver answers for them: the
    // sessions its session's person made, never another person's (Execution's host sessionView.js).
    assert.equal(Object.hasOwn(request, "view"), false);
    const ownFolder = path.dirname(sourceRoot);
    const othersFolder = path.join(temporaryRoot, "sessions", "active", "session-2");
    const releaseResolver = installVibe64SessionViewResolver(async (session) => (
      session.projectSlug === projectSlug && session.sessionId === sessionId
        ? { person: "ann", ownerSession: false, sessions: [{ folder: ownFolder }] }
        : { person: "ben", ownerSession: false, sessions: [{ folder: othersFolder }] }
    ));
    try {
      assert.deepEqual(await vibe64SessionView(request.execution), { ownerSession: false, sessions: [{ folder: ownFolder }] },
        "its unit sees its own person's sessions alone, not every session of the workspace");
    } finally {
      releaseResolver();
    }
    assert.equal(request.tempDirectory, tempRoot);
    assert.equal((await stat(tempRoot)).mode & 0o777, 0o770 & ~process.umask());
    assert.equal(resolveCommandEnv({ baseEnv: { ...request.baseEnv, TMPDIR: "/tmp" }, request }).TMPDIR, tempRoot);
    const inTemp = await service.run({ commandBase64: Buffer.from("pwd").toString("base64url"), cwd: tempRoot, sessionId });
    assert.equal(inTemp.ok, true);
    assert.equal(runCalls.at(-1).cwd, tempRoot);
    // 22 Dec 2026: the workspace's preparation and the AI's own command never run at once in its tree. A command waits
    // for the running preparation, failed or not, and then runs; its cancel while it waits refuses it unrun.
    const preparation = Promise.withResolvers();
    preparing = preparation.promise;
    const [ran, read] = [runCalls.length, preparationReads];
    const waiting = service.run({ commandBase64: Buffer.from("npm run jskit:update").toString("base64url"), cwd: sourceRoot, sessionId });
    await eventually(() => preparationReads > read, "the command reads whether a preparation runs");
    assert.equal(runCalls.length, ran, "nothing runs beside the preparation");
    preparation.reject(new Error("npm ci failed"));
    assert.equal((await waiting).ok, true);
    assert.equal(runCalls.length, ran + 1, "it runs once the preparation ended");
    preparing = Promise.withResolvers().promise;
    const stop = new AbortController();
    const cancelled = service.run({ commandBase64: Buffer.from("npm ci").toString("base64url"), cwd: sourceRoot, sessionId, signal: stop.signal });
    stop.abort();
    assert.equal((await cancelled).code, "vibe64_agent_session_command_cancelled");
    assert.equal(runCalls.length, ran + 1, "a command cancelled while it waited never runs");
    preparing = null;
    const beside = await service.run({ commandBase64: Buffer.from("pwd").toString("base64url"), cwd: path.dirname(sourceRoot), sessionId });
    assert.equal(beside.code, "vibe64_agent_session_command_cwd_invalid");
    assert.match(beside.error || beside.stderr || "", /inside the active session source or its temporary folder/u);
    runCalls.length = 1;
    assert.deepEqual(request.shimDirs, [
      wrapperHostDir,
      genesisCommandShimDirectory()
    ]);
    assert.equal(request.baseEnv.SAFE_ENV, "kept");
    assert.deepEqual(request.project.runtimeConfigEnv, projectEnv);
    assert.equal(resolveCommandEnv({ baseEnv: request.baseEnv, request }).DB_NAME, "new_database");
    assert.equal(resolveCommandEnv({ baseEnv: request.baseEnv, request }).SERVICE_URL, "https://current.example.test");
    assert.equal(request.baseEnv.VIBE64_SESSION_RENAME_CONTROL, "rename-only-capability");
    assert.equal(request.baseEnv.GENESIS_PARSER_ROOT, "/release/genesis-parsers");
    assert.equal(request.baseEnv.GENESIS_PARSER_AUTO_INSTALL, "0");
    assert.equal(Object.hasOwn(request.baseEnv, "DBUS_SESSION_BUS_ADDRESS"), false);
    assert.equal(Object.hasOwn(request.baseEnv, "DBUS_STARTER_ADDRESS"), false);
    assert.equal(Object.hasOwn(request.baseEnv, "DBUS_STARTER_BUS_TYPE"), false);
    assert.equal(Object.hasOwn(request.baseEnv, "VIBE64_AGENT_SESSION_COMMAND_TOKEN"), false);
    assert.equal(
      Buffer.from(request.baseEnv.VIBE64_AGENT_SESSION_RUN_COMMAND_BASE64, "base64").toString("utf8"),
      command
    );

    await mkdir(sourceRoot, { recursive: true });
    // The agent each wrapped command names, as the session command service receives it.
    const namedAgents = [];
    const observed = Object.create(service, { run: { value: (input, options) => {
      namedAgents.push(input.agentId);
      return service.run(input, options);
    } } });
    const prepared = await prepareAgentSessionCommand({ commandService: observed, sessionId, wrapperHostDir });
    const hookPath = new URL("../../packages/vibe64-runtime/src/server/agentSessionCommandHook.js", import.meta.url);
    for (const original of [
      command,
      "  printf '%s\\n' \"$HOME\" '`id`' '$(id)' | cat; # café\n\n",
      "cat <<'EOF'\nquotes: ' \" $ ` \\\nEOF\n",
      "printf '%s' \"a'b\" && false || true > result.txt 2>&1 &"
    ]) {
      const hook = spawnSync(process.execPath, [hookPath.pathname], {
        encoding: "utf8",
        input: JSON.stringify({ hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: { command: original } })
      });
      assert.equal(hook.status, 0, hook.stderr);
      const rewritten = JSON.parse(hook.stdout).hookSpecificOutput.updatedInput.command;
      const output = await promisify(execFile)("bash", ["-c", rewritten], {
        cwd: sourceRoot,
        env: { ...process.env, ...prepared.env }
      });
      assert.equal(output.stdout, "started chrome\n");
      assert.equal(output.stderr, "");
      assert.equal(Buffer.from(runCalls.at(-1).baseEnv.VIBE64_AGENT_SESSION_RUN_COMMAND_BASE64, "base64").toString("utf8"), original);
    }
    assert.deepEqual(namedAgents, [undefined, undefined, undefined, undefined], "the Main agent's commands name no agent");
    // A Claude Code subagent's command names its agent (its hook input's agent_id) to the service, for the repeated-command
    // count alone: the command, its environment and its answer are the same as the Main agent's.
    const subagentHook = spawnSync(process.execPath, [hookPath.pathname], {
      encoding: "utf8",
      input: JSON.stringify({ hook_event_name: "PreToolUse", tool_name: "Bash", agent_id: "a6eb3230850845f03", tool_input: { command } })
    });
    const subagentOutput = await promisify(execFile)("bash", ["-c", JSON.parse(subagentHook.stdout).hookSpecificOutput.updatedInput.command], {
      cwd: sourceRoot,
      env: { ...process.env, ...prepared.env }
    });
    assert.equal(subagentOutput.stdout, "started chrome\n");
    assert.equal(namedAgents.at(-1), "a6eb3230850845f03");
    assert.equal(Buffer.from(runCalls.at(-1).baseEnv.VIBE64_AGENT_SESSION_RUN_COMMAND_BASE64, "base64").toString("utf8"), command);
    assert.equal(Object.hasOwn(runCalls.at(-1).baseEnv, "VIBE64_AGENT_ID"), false, "the command's environment never carries it");
    commandExitCode = 7;
    await assert.rejects(promisify(execFile)(prepared.hostWrapperPath, ["exit 7"], {
      cwd: sourceRoot,
      env: { ...process.env, ...prepared.env }
    }), (error) => error.code === 7 && error.stderr === "started chrome\n" && error.stdout === "");
    const callCount = runCalls.length;
    await assert.rejects(promisify(execFile)(prepared.hostWrapperPath, ["printf denied"], {
      env: { ...process.env, ...prepared.env, VIBE64_AGENT_SESSION_COMMAND_TOKEN: "" }
    }), (error) => error.code === 1 && /Reconnect the assistant/.test(error.stderr));
    await assert.rejects(promisify(execFile)(prepared.hostWrapperPath, ["printf denied"], {
      env: { ...process.env, ...prepared.env, VIBE64_AGENT_SESSION_COMMAND_TOKEN: "invalid" }
    }), (error) => error.code === 1 && /identity is invalid/.test(error.stderr));
    assert.equal(runCalls.length, callCount);

    const readStatus = () => promisify(execFile)(path.join(wrapperHostDir, "vibe64-session"), ["status", "--json"], {
      cwd: sourceRoot, env: { ...process.env, ...prepared.env }
    });
    let summary = JSON.parse((await readStatus()).stdout);
    assert.equal(summary.project, projectSlug);
    assert.equal(summary.environment.status, "not-prepared");
    assert.match(summary.recovery, /preview ensure --wait/);
    assert.match(summary.recovery, /Read this status again before reporting/);
    assert.equal(summary.workspaceSetup.status, "succeeded");
    assert.deepEqual(summary.repository, { needsHelp: false });
    assert.equal(summary.tools.browserTests, "vibe64-helper playwright status");
    assert.equal(summary.tools.browserTestReadiness, "vibe64-helper playwright readiness");
    assert.equal(JSON.stringify(summary).includes("managed_writer"), false);
    assert.equal(summary.tools.setupRetry, "vibe64-helper session setup retry");
    const retried = JSON.parse((await promisify(execFile)(path.join(wrapperHostDir, "vibe64-session"), ["setup", "retry"], {
      cwd: sourceRoot, env: { ...process.env, ...prepared.env }
    })).stdout);
    assert.deepEqual(setupRetries, [sessionId], "setup retry runs this session's preparation once");
    assert.deepEqual(retried.workspaceSetup, { status: "running", currentLabel: "Install dependencies", diagnostic: "" });
    assert.match(retried.next, /session status --json/);
    await assert.rejects(promisify(execFile)(path.join(wrapperHostDir, "vibe64-session"), ["setup"], {
      cwd: sourceRoot, env: { ...process.env, ...prepared.env }
    }), (error) => error.code === 2 && /setup retry/.test(error.stderr));
    assert.equal(setupRetries.length, 1);
    environmentStatus = "ready";
    summary = JSON.parse((await readStatus()).stdout);
    assert.equal(summary.environment.status, "ready", "The helper reads current state without restarting the conversation.");

    projectEnv = { DB_NAME: "changed_database", DB_USER: "managed_writer", SERVICE_URL: "https://changed.example.test" };
    commandExitCode = 0;
    await promisify(execFile)(prepared.hostWrapperPath, ["printf updated"], {
      cwd: sourceRoot,
      env: { ...process.env, ...prepared.env, DB_NAME: "stale_database" }
    });
    const currentRequest = runCalls.at(-1);
    const resolvedEnv = resolveCommandEnv({ baseEnv: currentRequest.baseEnv, request: currentRequest });
    assert.equal(resolvedEnv.DB_NAME, "changed_database");
    assert.equal(resolvedEnv.SERVICE_URL, "https://changed.example.test");

    environmentFailure = Object.assign(new Error("Current project environment could not be read."), { code: "environment_unavailable" });
    const beforeFailure = runCalls.length;
    const blocked = await service.run({ commandBase64: Buffer.from("printf blocked").toString("base64url"), cwd: sourceRoot, sessionId });
    assert.equal(blocked.ok, false);
    assert.equal(blocked.code, "environment_unavailable");
    assert.equal(runCalls.length, beforeFailure, "Environment failure must block execution rather than reuse stale values.");

    // A command still running when the AI's tool call ends (Stop, or the tool ending it) is stopped with everything it
    // started: its wrapper's request closes, and the editor stops its execution.
    environmentFailure = null;
    const running = spawn(prepared.hostWrapperPath, [RUNNING_COMMAND], {
      cwd: sourceRoot, env: { ...process.env, ...prepared.env }, stdio: "ignore"
    });
    const ended = new Promise((resolve) => running.once("exit", resolve));
    t.after(() => running.kill("SIGKILL"));
    const startedCalls = runCalls.length;
    await eventually(() => runCalls.length > startedCalls, "the running command never started");
    assert.deepEqual(stopCalls, [], "a command is not stopped while its caller waits for it");
    running.kill("SIGKILL");
    await ended;
    await eventually(() => stopCalls.length > 0, "the command was not stopped when its caller went away");
    assert.deepEqual(stopCalls, [["execution-running", { reason: "vibe64_agent_session_command_cancelled" }]]);

    const closed = await service.closeAllForSession(sessionId);
    assert.equal(closed.ok, true);
    assert.deepEqual(stopOwnedCalls, [[
      { ownerId: sessionId, projectSlug, sessionId },
      { reason: "session-close" }
    ]], "a close stops its own project's services, never another project's session of the same id");
  } finally {
    await rm(temporaryRoot, { force: true, recursive: true });
  }
});

test("session status gives the assistant the stored reason a repository needs help and the next step", async (t) => {
  const temporaryRoot = await mkdtemp(path.join(os.tmpdir(), "vibe64-agent-status-repository-"));
  t.after(() => rm(temporaryRoot, { recursive: true, force: true }));
  const sourceRoot = path.join(temporaryRoot, "sessions", "active", "session-1", "source");
  await mkdir(sourceRoot, { recursive: true });
  const descriptor = { metadata: { source_kind: "session_clone", source_path: sourceRoot,
    source_path_authority: "managed_session_source" }, sessionId: "session-1" };
  const message = "2 files need review before this session can update: package-lock.json, package.json. Resolve them manually or with AI, then use Review resolved conflicts to apply Update. Fix it with AI can help with the repair.";
  const tasks = new Map([["update-session", { code: "vibe64_session_update_conflict", conflictRecovery: { reviewId: "review-1" },
    conflictPaths: ["package-lock.json", "package.json"],
    error: message, finishedAt: "2026-10-25T14:49:52.000Z", operationId: "update-1", status: "failed" }]]);
  const saved = "a".repeat(40);
  const incoming = { commit: "b".repeat(40), message: "Upgrade to JSKIT 0.3.0\n\nAll packages." };
  let updateCheck = { ahead: 1, behind: 1, canonicalCommit: saved, checkedAt: "2026-10-25T14:49:00.000Z", incomingVersions: [incoming] };
  const service = createAgentSessionCommandService({ waitForWorkspaceSetup: () => null, logger: silentLogger,
    project: {
      async createSessionStore() {
        return { async readSessionSourceDescriptor() { return descriptor; },
          async readBackgroundTask(sessionId, taskId) { assert.equal(sessionId, "session-1"); return tasks.get(taskId) || null; },
          async readMetadataValue(_sessionId, name) {
            if (name === "connected_copies" || name === "source_path") return "";
            return JSON.stringify(name === "repository_update_check" ? updateCheck : { status: "succeeded", recipeHash: "earlier" });
          } };
      },
      async createRuntime() { return { async getSession() { return descriptor; }, getSessionWithoutSource(sessionId) { return this.getSession(sessionId); } }; },
      createRuntimeWithoutSource(options) { return this.createRuntime(options); },
      async inspectWorkspaceSetup() { return { status: "ready", steps: [], diagnostics: [] }; },
      async projectEnvironmentStatus() { return { status: "ready", keys: [], resources: [] }; },
      async readCurrentProject() { return { projectRoot: path.join(temporaryRoot, "project"), slug: "project-1" }; },
      async runInProjectContext(_slug, operation) { return operation(); }
    }
  });
  await service.bindSession("session-1", { wrapperHostDir: path.join(temporaryRoot, "wrappers") });
  const { updateFirst, ...problem } = (await service.sessionStatus("session-1")).repository;
  assert.deepEqual(updateFirst, {
    reason: "failed",
    behind: 1,
    branch: "main",
    canonicalCommit: saved,
    incomingVersions: [{ shortCommit: "bbbbbbbb", message: incoming.message }],
    incomingVersionsTruncated: false,
    conflictPaths: ["package-lock.json", "package.json"],
    error: message,
    message: "This session's Update needs repair first. Use Fix it with AI on the Update notice; setup is checked again once Update succeeds."
  });
  assert.deepEqual(problem, {
    code: "vibe64_session_update_conflict",
    failedAt: "2026-10-25T14:49:52.000Z",
    label: "Repository needs help",
    message,
    needsHelp: true,
    nextStep: "Resolve the listed files yourself, in Main chat or with Fix it with AI, then choose Review resolved conflicts on the Update notice.",
    operation: "update",
    status: "failed"
  });
  tasks.set("update-session", { ...tasks.get("update-session"), code: "", error: "", status: "ready" });
  const behind = (await service.sessionStatus("session-1")).repository;
  assert.deepEqual([behind.needsHelp, behind.updateFirst.reason, behind.updateFirst.incomingVersions.length], [false, "behind", 1],
    "a session behind its saved version reports the incoming versions without a stored failure");
  updateCheck = { ahead: 1, behind: 0, canonicalCommit: saved, checkedAt: "2026-10-25T14:50:00.000Z" };
  assert.deepEqual((await service.sessionStatus("session-1")).repository, { needsHelp: false });
});

test("session status lists this session's connected copies with whether each is behind, holds unsaved work and is in effect", async (t) => {
  const temporaryRoot = await mkdtemp(path.join(os.tmpdir(), "vibe64-agent-status-connected-"));
  t.after(() => rm(temporaryRoot, { recursive: true, force: true }));
  const git = async (cwd, args) => String((await promisify(execFile)("git", args, { cwd, env: { ...process.env,
    GIT_AUTHOR_EMAIL: "vibe64@example.test", GIT_AUTHOR_NAME: "Vibe64 Test",
    GIT_COMMITTER_EMAIL: "vibe64@example.test", GIT_COMMITTER_NAME: "Vibe64 Test" } })).stdout).trim();
  const sourceRoot = path.join(temporaryRoot, "sessions", "active", "session-1", "source");
  const copy = path.join(temporaryRoot, "sessions", "active", "session-1", "connected", "library");
  await mkdir(sourceRoot, { recursive: true });
  await mkdir(copy, { recursive: true });
  await git(copy, ["init", "--initial-branch=vibe64/session-1"]);
  await writeFile(path.join(copy, "library.txt"), "initial\n");
  await git(copy, ["add", "."]);
  await git(copy, ["commit", "-m", "initial"]);
  const head = await git(copy, ["rev-parse", "HEAD"]);
  const metadata = {
    connected_copies: JSON.stringify({ library: { repository: "example/library", branch: "main", path: copy, baseCommit: head, canonicalCommit: head } }),
    source_path: sourceRoot,
    workspace_setup: JSON.stringify({ status: "succeeded", recipeHash: "earlier" })
  };
  const descriptor = { metadata: { source_kind: "session_clone", source_path: sourceRoot,
    source_path_authority: "managed_session_source" }, sessionId: "session-1" };
  const service = createAgentSessionCommandService({ waitForWorkspaceSetup: () => null, logger: silentLogger,
    project: {
      async createSessionStore() {
        return { async readSessionSourceDescriptor() { return descriptor; },
          async readBackgroundTask() { return null; },
          async readMetadataValue(_sessionId, name) { return metadata[name] || ""; } };
      },
      async createRuntime() { return { async getSession() { return descriptor; }, getSessionWithoutSource(sessionId) { return this.getSession(sessionId); } }; },
      createRuntimeWithoutSource(options) { return this.createRuntime(options); },
      async inspectWorkspaceSetup() { return { status: "ready", steps: [], diagnostics: [] }; },
      // What Vibe64's adapter proves of each typed dependency, read from the session's trees.
      async inspectConnectedAdapters({ runCommand }) {
        // Status gives the adapters a runner for their read-only Git comparisons.
        assert.equal(typeof runCommand, "function");
        return proofs;
      },
      // The lock already pins the copy's commit: no pin to move.
      async planCompositionPins() { return { compositions: ["example/library"], changed: false, pinsToRecord: [] }; },
      async projectEnvironmentStatus() { return { status: "ready", keys: [], resources: [] }; },
      async readCurrentProject() { return { projectRoot: path.join(temporaryRoot, "project"), slug: "project-1" }; },
      async runInProjectContext(_slug, operation) { return operation(); }
    }
  });
  // The gap is never hidden: the published version Staging and Production install comes with it.
  const published = [{ package: "library", connected: "1.1.0", locked: "1.0.0" }, { package: "other", connected: "1.0.0", locked: "1.0.0", unreleased: true }];
  let proofs = [{ name: "Library", repository: "https://github.com/example/library", type: "npm", sourceRoot: copy, inEffect: true, reason: "", published }];
  await service.bindSession("session-1", { wrapperHostDir: path.join(temporaryRoot, "wrappers") });
  assert.deepEqual((await service.sessionStatus("session-1")).repository, {
    needsHelp: false,
    connected: [{ name: "library", path: copy, behind: 0, unsaved: false, type: "npm", inEffect: true, published }]
  });
  await writeFile(path.join(copy, "notes.md"), "unsaved\n");
  proofs = [{ ...proofs[0], inEffect: false, reason: "node_modules/library is the published library 1.0.0; prepare the workspace to swap it.", published: [] }];
  assert.deepEqual((await service.sessionStatus("session-1")).repository.connected, [{ name: "library", path: copy, behind: 0, unsaved: true,
    type: "npm", inEffect: false, reason: "node_modules/library is the published library 1.0.0; prepare the workspace to swap it." }]);
  // Connected, but nothing in the session installs it: status says to remove or install it.
  const unused = "Library is connected, but nothing here installs it: remove it or install it. " +
    "No tree of this session installs any of its packages (library).";
  proofs = [{ ...proofs[0], inEffect: false, unused: true, reason: unused, published: [] }];
  assert.deepEqual((await service.sessionStatus("session-1")).repository.connected, [{ name: "library", path: copy, behind: 0, unsaved: true,
    type: "npm", inEffect: false, unused: true, reason: unused }]);
  // In effect, but what Staging and Production use could not be read: status says so instead of showing no gap.
  const publishedError = "What Staging and Production use could not be read: composer.lock is not valid JSON. Restore it, or prepare the workspace again.";
  proofs = [{ ...proofs[0], inEffect: true, unused: false, reason: "", published: [], publishedError }];
  assert.deepEqual((await service.sessionStatus("session-1")).repository.connected, [{ name: "library", path: copy, behind: 0, unsaved: true,
    type: "npm", inEffect: true, publishedError }]);
  // A connection with no adapter (custom, or a composition) reports no proof.
  proofs = [];
  assert.deepEqual((await service.sessionStatus("session-1")).repository.connected,
    [{ name: "library", path: copy, behind: 0, unsaved: true }]);
});

test("session status names each connections-lock pin Save would move, a change no changed file shows", async (t) => {
  const temporaryRoot = await mkdtemp(path.join(os.tmpdir(), "vibe64-agent-status-pins-"));
  t.after(() => rm(temporaryRoot, { recursive: true, force: true }));
  const git = async (cwd, args) => String((await promisify(execFile)("git", args, { cwd, env: { ...process.env,
    GIT_AUTHOR_EMAIL: "vibe64@example.test", GIT_AUTHOR_NAME: "Vibe64 Test",
    GIT_COMMITTER_EMAIL: "vibe64@example.test", GIT_COMMITTER_NAME: "Vibe64 Test" } })).stdout).trim();
  const sourceRoot = path.join(temporaryRoot, "sessions", "active", "session-1", "source");
  const copy = path.join(temporaryRoot, "sessions", "active", "session-1", "connected", "library");
  await mkdir(sourceRoot, { recursive: true });
  await mkdir(copy, { recursive: true });
  await git(copy, ["init", "--initial-branch=vibe64/session-1"]);
  await writeFile(path.join(copy, "library.txt"), "initial\n");
  await git(copy, ["add", "."]);
  await git(copy, ["commit", "-m", "initial"]);
  const head = await git(copy, ["rev-parse", "HEAD"]);
  const pinned = "a".repeat(40);
  const metadata = {
    connected_copies: JSON.stringify({ library: { repository: "example/library", branch: "main", path: copy, baseCommit: head, canonicalCommit: head } }),
    source_path: sourceRoot,
    workspace_setup: JSON.stringify({ status: "succeeded", recipeHash: "earlier" })
  };
  const descriptor = { metadata: { source_kind: "session_clone", source_path: sourceRoot,
    source_path_authority: "managed_session_source" }, sessionId: "session-1" };
  let lockPins = pinned;
  const planned = [];
  const service = createAgentSessionCommandService({ waitForWorkspaceSetup: () => null, logger: silentLogger,
    project: {
      async createSessionStore() {
        return { async readSessionSourceDescriptor() { return descriptor; },
          async readBackgroundTask() { return null; },
          async readMetadataValue(_sessionId, name) { return metadata[name] || ""; } };
      },
      async createRuntime() { return { async getSession() { return descriptor; }, getSessionWithoutSource(sessionId) { return this.getSession(sessionId); } }; },
      createRuntimeWithoutSource(options) { return this.createRuntime(options); },
      async inspectWorkspaceSetup() { return { status: "ready", steps: [], diagnostics: [] }; },
      async inspectConnectedAdapters() { return []; },
      // Save's own plan of the lock, from each copy's recorded commit on its main.
      async planCompositionPins({ session, commits }) {
        planned.push({ sessionId: session.sessionId, commits });
        if (lockPins === null) throw new Error("vibe64.connections.lock.json is not valid JSON.");
        const moved = commits["example/library"] !== lockPins;
        return { compositions: ["example/library"], changed: moved,
          pinsToRecord: moved ? [{ fullName: "example/library", from: lockPins, commit: commits["example/library"] }] : [] };
      },
      async projectEnvironmentStatus() { return { status: "ready", keys: [], resources: [] }; },
      async readCurrentProject() { return { projectRoot: path.join(temporaryRoot, "project"), slug: "project-1" }; },
      async runInProjectContext(_slug, operation) { return operation(); }
    }
  });
  await service.bindSession("session-1", { wrapperHostDir: path.join(temporaryRoot, "wrappers") });
  // The copy is clean, so Git shows nothing, yet Save would move the project's pin of it: that is a change to save.
  assert.deepEqual((await service.sessionStatus("session-1")).repository, {
    needsHelp: false,
    connected: [{ name: "library", path: copy, behind: 0, unsaved: false }],
    pinsToRecord: [{ fullName: "example/library", from: pinned, commit: head }],
    pinMoves: `Save moves the pin of example/library from aaaaaaaaaaaa to ${head.slice(0, 12)} in vibe64.connections.lock.json: ` +
      "a change to save, though no file shows it."
  });
  assert.deepEqual(planned.at(-1), { sessionId: "session-1", commits: { "example/library": head } });
  // A lock Save cannot read is said, and status still answers.
  lockPins = null;
  assert.equal((await service.sessionStatus("session-1")).repository.pinMoves,
    "Vibe64 could not read which pins Save would move: vibe64.connections.lock.json is not valid JSON.");
  // Once the lock pins the copy's commit there is nothing to say.
  lockPins = head;
  assert.deepEqual((await service.sessionStatus("session-1")).repository, {
    needsHelp: false,
    connected: [{ name: "library", path: copy, behind: 0, unsaved: false }]
  });
});

test("project contract decisions are one shared predicate and keep agent status available", async (t) => {
  for (const code of ["STACK_SECTION_AMBIGUOUS", "STACK_PROJECT_CONTRACTS_INCOMPLETE"]) {
    assert.equal(genesisProjectContractNeedsAttention({ code }), true, code);
  }
  for (const value of [null, {}, { code: "STACK_REQUIRED" }, { code: "BLUEPRINT_INVALID" }, new Error("plain")]) {
    assert.equal(genesisProjectContractNeedsAttention(value), false);
  }
  const temporaryRoot = await mkdtemp(path.join(os.tmpdir(), "vibe64-agent-status-contract-"));
  t.after(() => rm(temporaryRoot, { recursive: true, force: true }));
  const sourceRoot = path.join(temporaryRoot, "sessions", "active", "session-1", "source");
  await mkdir(sourceRoot, { recursive: true });
  const descriptor = { metadata: { source_kind: "session_clone", source_path: sourceRoot,
    source_path_authority: "managed_session_source" }, sessionId: "session-1" };
  let failure;
  const service = createAgentSessionCommandService({ waitForWorkspaceSetup: () => null, logger: silentLogger,
    project: {
      async createSessionStore() {
        return { async readSessionSourceDescriptor() { return descriptor; },
          async readBackgroundTask() { return null; },
          async readMetadataValue(_sessionId, name) {
            return name === "connected_copies" ? "" : JSON.stringify({ status: "succeeded", recipeHash: "earlier" });
          } };
      },
      async createRuntime() { return { async getSession() { return descriptor; }, getSessionWithoutSource(sessionId) { return this.getSession(sessionId); } }; },
      createRuntimeWithoutSource(options) { return this.createRuntime(options); },
      async inspectWorkspaceSetup() { throw failure; },
      async projectEnvironmentStatus() { return { status: "ready", keys: [], resources: [] }; },
      async readCurrentProject() { return { projectRoot: path.join(temporaryRoot, "project"), slug: "project-1" }; },
      async runInProjectContext(_slug, operation) { return operation(); }
    }
  });
  await service.bindSession("session-1", { wrapperHostDir: path.join(temporaryRoot, "wrappers") });
  for (const code of ["STACK_SECTION_AMBIGUOUS", "STACK_PROJECT_CONTRACTS_INCOMPLETE"]) {
    const message = `Decide \`## Connected development\` first (${code}).`;
    failure = Object.assign(new Error(message), { code });
    const status = await service.sessionStatus("session-1");
    assert.equal(status.ok, true);
    assert.equal(status.workspaceSetup.inspectionStatus, "blocked");
    assert.deepEqual(status.workspaceSetup.steps, []);
    assert.deepEqual(status.workspaceSetup.diagnostics, [{ code, message }]);
  }
  failure = Object.assign(new Error("Genesis is unavailable."), { code: "GENESIS_UNAVAILABLE" });
  await assert.rejects(service.sessionStatus("session-1"), { code: "GENESIS_UNAVAILABLE" },
    "other inspection failures keep failing the status command");
});

test("an ended execution is closed through the host's provider, and a provider without endExecution fails naming the fix", async () => {
  const { endVibe64Execution, installVibe64ManagedExecutionProvider } = await import(
    "../../packages/vibe64-execution/src/server/managedExecution.js"
  );
  assert.deepEqual(await endVibe64Execution("execution-1", { exitCode: 0 }), { ok: true, closed: false },
    "without a provider nothing is left open to close");
  const ended = [];
  const runCommand = async () => ({ ok: true });
  const stopExecution = async () => ({ ok: true });
  let release = installVibe64ManagedExecutionProvider({
    runCommand, stopExecution, endExecution: async (...call) => { ended.push(call); return { ok: true, closed: true }; }
  });
  try {
    assert.deepEqual(await endVibe64Execution("execution-1", { exitCode: 3 }), { ok: true, closed: true });
    assert.deepEqual(ended, [["execution-1", { exitCode: 3 }]]);
  } finally {
    release();
  }
  release = installVibe64ManagedExecutionProvider({ runCommand, stopExecution });
  try {
    await assert.rejects(endVibe64Execution("execution-1", { exitCode: 0 }), /has no endExecution.*add it to the provider/u);
  } finally {
    release();
  }
});

test("on a managed host a session command's folder under /tmp is its temporary folder; elsewhere /tmp is refused", async (t) => {
  const { installVibe64ManagedExecutionProvider } = await import("../../packages/vibe64-execution/src/server/managedExecution.js");
  const { sessionCommandCwd } = await import("../../packages/vibe64-terminals/src/server/agentSessionCommandRun.js");
  // A short editor TMPDIR of its own under /tmp, as the test above keeps it, and the session's folder in it.
  const editorTemp = await realpath(await mkdtemp("/tmp/v64-asc-"));
  t.after(() => rm(editorTemp, { force: true, recursive: true }));
  const previousTmpdir = process.env.TMPDIR;
  process.env.TMPDIR = editorTemp;
  t.after(() => {
    if (previousTmpdir === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = previousTmpdir;
  });
  const sourceRoot = path.join(editorTemp, "sessions", "active", "session-1", "source");
  await mkdir(sourceRoot, { recursive: true });
  const tempRoot = sessionTempPath(sourceRoot);

  // A laptop: /tmp is the machine's own, which no session command runs in.
  assert.equal((await sessionCommandCwd("/tmp/work", sourceRoot)).code, "vibe64_agent_session_command_cwd_invalid");

  const release = installVibe64ManagedExecutionProvider({ runCommand: async () => ({ ok: false }), stopExecution: async () => ({ ok: true }) });
  try {
    const inTmp = await sessionCommandCwd("/tmp/work", sourceRoot);
    assert.equal(inTmp.ok, true, inTmp.error);
    assert.equal(inTmp.cwd, path.join(tempRoot, "work"));
    assert.equal(inTmp.tempDirectory, tempRoot);
    assert.equal((await sessionCommandCwd("/tmp", sourceRoot)).cwd, tempRoot);
    assert.equal((await sessionCommandCwd("", sourceRoot)).cwd, sourceRoot);
    assert.equal((await sessionCommandCwd("/tmpx", sourceRoot)).code, "vibe64_agent_session_command_cwd_invalid");
  } finally {
    release();
  }
});

// 23 Dec 2026: the session command's servers recorded no project, so closing one project's session closed the session
// command server of another project's session of the same id, and that session's vibe64-helper commands stopped.
test("two projects' sessions of one id each run their session commands in their own project, and closing one leaves the other's working", async (t) => {
  const temporaryRoot = await mkdtemp(path.join(os.tmpdir(), "vibe64-agent-session-projects-"));
  // A short TMPDIR of its own, so the sessions' sockets fit (as in the first test).
  const editorTemp = await realpath(await mkdtemp("/tmp/v64-asp-"));
  const previousTmpdir = process.env.TMPDIR;
  process.env.TMPDIR = editorTemp;
  const inProject = (slug, operation) => runWithProjectRequestContext({ slug }, operation);
  const sessionId = "same-second";
  // One hook, this one first (node:test runs after hooks in the order they were added): both sessions close while
  // their sockets' folder is there and TMPDIR is still the test's own, then TMPDIR comes back, then the folders go.
  let service = null;
  t.after(async () => {
    try {
      if (service) {
        assert.equal(process.env.TMPDIR, editorTemp, "the sessions close under the test's own TMPDIR");
        for (const slug of ["blog", "shop"]) await inProject(slug, () => service.closeAllForSession(sessionId));
      }
    } finally {
      if (previousTmpdir === undefined) delete process.env.TMPDIR;
      else process.env.TMPDIR = previousTmpdir;
      await rm(editorTemp, { force: true, recursive: true });
      await rm(temporaryRoot, { recursive: true, force: true });
    }
  });
  const slugHere = () => currentProjectRequestContext()?.slug;
  const sourceRootOf = (slug) => path.join(temporaryRoot, slug, "sessions", "active", sessionId, "source");
  // The project service answers for the project its request runs in, as the editor's does.
  service = createAgentSessionCommandService({ waitForWorkspaceSetup: () => null, logger: silentLogger,
    publishSessionChanged: async () => null,
    stopOwnedExecutions: async () => ({ closed: 0, processExitProofs: [], supported: true }),
    project: {
      async createSessionStore() {
        const sourceRoot = sourceRootOf(slugHere());
        return {
          async readSessionSourceDescriptor() {
            return { metadata: { source_kind: "session_clone", source_path: sourceRoot,
              source_path_authority: "managed_session_source" }, sessionId };
          },
          async writeSessionLabel(_sessionId, name) { return `${slugHere()}: ${name}`; }
        };
      },
      async readCurrentProject() { return { projectRoot: path.join(temporaryRoot, slugHere()), slug: slugHere() }; },
      runInProjectContext: inProject
    }
  });
  const prepare = (slug) => inProject(slug, async () => {
    await mkdir(sourceRootOf(slug), { recursive: true });
    const prepared = await prepareAgentSessionCommand({ commandService: service, sessionId,
      wrapperHostDir: path.join(temporaryRoot, slug, "wrappers") });
    return JSON.parse(prepared.env.VIBE64_SESSION_RENAME_CONTROL);
  });
  // Each session's agent renames its session through its own control, from outside any request.
  const rename = (control, name) => requestUnixJsonCommand({ path: "/agent-session-command/rename", socketPath: control.socketPath,
    body: { generationId: control.generationId, name, sessionId, token: control.token } });
  const shop = await prepare("shop");
  const blog = await prepare("blog");

  assert.equal((await rename(shop, "Checkout")).payload.sessionName, "shop: Checkout");
  assert.equal((await rename(blog, "Posts")).payload.sessionName, "blog: Posts");
  await inProject("shop", () => service.closeAllForSession(sessionId));
  const after = await rename(blog, "Drafts").catch((error) => ({ error: error.code }));
  assert.equal(after.payload?.sessionName, "blog: Drafts", `blog's session command answered ${JSON.stringify(after)}`);
  await assert.rejects(rename(shop, "Closed"), { code: "ENOENT" });
});
