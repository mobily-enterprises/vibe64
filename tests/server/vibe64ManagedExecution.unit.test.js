import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { closeSync, openSync, readFileSync } from "node:fs";
import { chmod, mkdir, mkdtemp, open, readFile, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import { createServer } from "node:net";
import path from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";

import {
  installVibe64ManagedExecutionProvider,
  managedDetachedCommandPid,
  stopVibe64Execution,
  stopVibe64OwnedExecutions,
  vibe64CapacityRejectedResult
} from "../../packages/vibe64-execution/src/server/managedExecution.js";
import {
  __testables as requestTestables,
  normalizeVibe64CommandRequest
} from "../../packages/vibe64-execution/src/server/request.js";
import {
  runVibe64Command
} from "../../packages/vibe64-execution/src/server/runVibe64Command.js";
import { managedExecutionRuntimeBase } from "../../packages/vibe64-execution/src/host/commandEnvironment.js";
import { DAEMON_USERNAME_PREFIX } from "../../packages/vibe64-execution/src/host/hostAccounts.js";
import {
  awaitManagedExecutionGroupExit,
  managedExecutionControllerLeaseName
} from "../../packages/vibe64-execution/src/host/managedExecution.js";
import { drainProcessGroup } from "../../packages/vibe64-execution/src/server/engines/detached.js";
import { configureVibe64Host } from "../../packages/vibe64-execution/src/server/hostProfile.js";
import {
  describeProcessGroupMembers,
  liveProcessGroupMembers,
  processGroupMembersLeftRunning,
  processRuns
} from "../fixtures/processGroupMembers.js";

const { normalizeExecutionDescriptor } = requestTestables;

const execFileAsync = promisify(execFile);
const EXEC_HELPER = path.resolve("packages/vibe64-execution/src/host/execHelper.js");

test("release commands reject caller Env and non-application execution", () => {
  const request = {
    command: process.execPath,
    actor: "app",
    envPolicy: "staging",
    stagingEnvironmentFile: "/release/artifact/service/environment",
    runtimes: []
  };
  for (const change of [
    { actor: "daemon" },
    { mode: "detached" },
    { envPolicy: "session" },
    { env: { API_KEY: "session-value" } },
    { baseEnv: { API_KEY: "host-value" } },
    { stagingEnvironmentFile: "relative/environment" },
    { stagingEnvironmentFile: 123 }
  ]) {
    assert.throws(() => normalizeVibe64CommandRequest({ ...request, ...change }),
      { code: "vibe64_command_staging_environment_invalid" });
  }
  assert.equal(normalizeVibe64CommandRequest(request).inheritProcessEnv, false);
});

test("release commands exclude editable Env and cannot fall back to local execution", async (t) => {
  const request = {
    command: process.execPath,
    args: ["-e", "throw new Error('must not execute locally')"],
    actor: "app",
    envPolicy: "staging",
    stagingEnvironmentFile: "/release/artifact/service/environment",
    runtimes: [],
    project: { stagingEnv: { RELEASE_TEST_KEY: "edited-value" } },
    session: { databaseEnv: { RELEASE_TEST_KEY: "session-value" } }
  };
  const previous = process.env.RELEASE_TEST_KEY;
  process.env.RELEASE_TEST_KEY = "editor-process-value";
  t.after(() => {
    if (previous === undefined) delete process.env.RELEASE_TEST_KEY;
    else process.env.RELEASE_TEST_KEY = previous;
  });
  const unavailable = await runVibe64Command(request);
  assert.equal(unavailable.ok, false);
  assert.equal(unavailable.code, "vibe64_staging_environment_unavailable");
  let called = false;
  const release = installVibe64ManagedExecutionProvider({
    async stopExecution() { throw new Error("Unexpected stop"); },
    async runCommand(normalized, context) {
      called = true;
      assert.equal(normalized.stagingEnvironmentFile, request.stagingEnvironmentFile);
      assert.equal(context.env.RELEASE_TEST_KEY, undefined);
      assert.ok(context.env.HOME);
      assert.ok(context.env.PATH);
      return context.runLocal();
    }
  });
  t.after(release);
  const fallback = await runVibe64Command(request);
  assert.equal(called, true);
  assert.equal(fallback.ok, false);
  assert.equal(fallback.code, "vibe64_staging_environment_unavailable");
});

test("staging accounts are only for finite application commands", () => {
  const request = { command: process.execPath, actor: "app", stagingAccount: "v64s_0123456789ab", runtimes: [] };
  assert.equal(normalizeVibe64CommandRequest(request).stagingAccount, "v64s_0123456789ab");
  assert.equal(normalizeVibe64CommandRequest({ ...request, stagingAccount: undefined }).stagingAccount, "");
  for (const change of [
    { actor: "daemon" },
    { actor: "named-user" },
    { mode: "detached" },
    { mode: "pty" },
    { stagingAccount: "Root" },
    { stagingAccount: "../v64a" },
    { stagingAccount: 1000 }
  ]) {
    assert.throws(() => normalizeVibe64CommandRequest({ ...request, ...change }),
      { code: "vibe64_command_staging_account_invalid" });
  }
  // What its release allows the application's sandbox travels only with the
  // application's own command; the host helper decides what it grants.
  assert.deepEqual(normalizeVibe64CommandRequest(request).sandboxAllowances, []);
  assert.deepEqual(normalizeVibe64CommandRequest({ ...request, sandboxAllowances: ["fuse", "gvisor"] }).sandboxAllowances,
    ["fuse", "gvisor"]);
  for (const change of [
    { stagingAccount: undefined, sandboxAllowances: ["gvisor"] },
    { sandboxAllowances: "gvisor" },
    { sandboxAllowances: ["gvisor", "gvisor"] },
    { sandboxAllowances: ["G Visor"] },
    { sandboxAllowances: [1] }
  ]) {
    assert.throws(() => normalizeVibe64CommandRequest({ ...request, ...change }),
      { code: "vibe64_command_sandbox_allowances_invalid" }, JSON.stringify(change));
  }
});

test("staging account commands run as that account and never fall back to local execution", async (t) => {
  const account = os.userInfo();
  const request = {
    command: process.execPath,
    args: ["-e", "throw new Error('must not execute locally')"],
    actor: "app",
    stagingAccount: account.username,
    envPolicy: "staging",
    runtimes: []
  };
  const unavailable = await runVibe64Command(request);
  assert.equal(unavailable.ok, false);
  assert.equal(unavailable.code, "vibe64_staging_account_unavailable");
  let called = false;
  const release = installVibe64ManagedExecutionProvider({
    async stopExecution() { throw new Error("Unexpected stop"); },
    async runCommand(normalized, context) {
      called = true;
      assert.equal(normalized.stagingAccount, account.username);
      assert.equal(context.actor.stagingAccount, true);
      assert.equal(context.actor.requiresRealUser, false);
      assert.equal(context.actor.user.username, account.username);
      assert.equal(context.actor.user.uid, account.uid);
      assert.equal(context.env.HOME, context.actor.user.home);
      return context.runLocal();
    }
  });
  t.after(release);
  const fallback = await runVibe64Command(request);
  assert.equal(called, true);
  assert.equal(fallback.ok, false);
  assert.equal(fallback.code, "vibe64_staging_account_unavailable");
});

test("an installed provider's command names the runtime guard's record, and its failure names the tool recorded there; an application's command gets none", async (t) => {
  const packRoot = await mkdtemp(path.join(os.tmpdir(), "v64-managed-guard-record-"));
  configureVibe64Host({ runtimePackRoot: packRoot });
  // The editor itself runs inside a host command with a record of its own (a test run under a host machine's guard): that
  // record is its command's, never one its commands get.
  const hostRecord = process.env.VIBE64_BLOCKED_TOOLS_FILE;
  process.env.VIBE64_BLOCKED_TOOLS_FILE = path.join(packRoot, "host-command-record");
  t.after(async () => {
    if (hostRecord === undefined) delete process.env.VIBE64_BLOCKED_TOOLS_FILE;
    else process.env.VIBE64_BLOCKED_TOOLS_FILE = hostRecord;
    configureVibe64Host(null);
    await rm(packRoot, { force: true, recursive: true });
  });
  const records = [];
  const release = installVibe64ManagedExecutionProvider({
    async stopExecution() { throw new Error("Unexpected stop"); },
    async runCommand(normalized, context) {
      const record = context.env.VIBE64_BLOCKED_TOOLS_FILE || "";
      records.push(record);
      if (normalized.stagingAccount) return { exitCode: 1, ok: false, output: "refused", stderr: "refused" };
      // As the host's guard does, inside the command's unit, when node-gyp asks python3 for its path.
      await writeFile(record, "python3\tpython\n", { flag: "a" });
      const hidden = "gyp ERR! find Python - executable path is ''";
      return { execution: normalized.execution, exitCode: 1, ok: false, output: hidden, stderr: hidden };
    }
  });
  t.after(release);

  const result = await runVibe64Command({ command: "npm", args: ["ci"], actor: "app", runtimes: ["node26", "cpp"] });
  assert.deepEqual(result.blockedTools, [{ tool: "python3", runtime: "python" }]);
  assert.equal(result.output.split("\n").at(-1), "Blocked by Vibe64: python3 needs the Stack runtime `python`.");
  assert.ok(path.isAbsolute(records[0]), "the provider's command names its record");
  await assert.rejects(readFile(records[0]), { code: "ENOENT" }, "the record lives only while its command runs");

  // An application's own command runs in its sandbox, where the editor's record is not even visible.
  const application = await runVibe64Command({
    command: process.execPath, actor: "app", stagingAccount: os.userInfo().username, envPolicy: "staging", runtimes: []
  });
  assert.equal(application.ok, false);
  assert.equal(records[1], "");
});

// The record lives in the command's temporary folder, which the command can
// write: a link it leaves in the record's place must not get the file it names
// (the editor's own, another project's) read into the command's failure.
test("a command that puts a link in its blocked-tools record's place does not get the linked file into its failure", async (t) => {
  const packRoot = await mkdtemp(path.join(os.tmpdir(), "v64-managed-guard-link-"));
  configureVibe64Host({ runtimePackRoot: packRoot });
  t.after(async () => {
    configureVibe64Host(null);
    await rm(packRoot, { force: true, recursive: true });
  });
  const secret = path.join(packRoot, "editor-private.tsv");
  await writeFile(secret, "SECRETTOKEN\tpython\n");
  const release = installVibe64ManagedExecutionProvider({
    async stopExecution() { throw new Error("Unexpected stop"); },
    async runCommand(normalized, context) {
      const record = context.env.VIBE64_BLOCKED_TOOLS_FILE || "";
      await rm(record);
      await symlink(secret, record);
      return { execution: normalized.execution, exitCode: 1, ok: false, output: "failed", stderr: "failed" };
    }
  });
  t.after(release);
  const result = await runVibe64Command({ command: "npm", args: ["ci"], actor: "app", runtimes: ["node26"] });
  assert.equal(result.ok, false);
  assert.doesNotMatch(JSON.stringify(result), /SECRETTOKEN/u);
  assert.equal(result.output, "failed");
});

// The editor cannot enter an application's area; the host helper resolves and
// confines the working directory there, as root.
test("an application command's working directory reaches the host as given, inside its allowed roots", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "v64-application-cwd-"));
  const area = path.join(root, "area");
  await mkdir(path.join(area, "app", "home"), { recursive: true });
  await chmod(area, 0o000);
  t.after(async () => {
    await chmod(area, 0o700);
    await rm(root, { force: true, recursive: true });
  });
  const seen = [];
  const release = installVibe64ManagedExecutionProvider({
    async stopExecution() { throw new Error("Unexpected stop"); },
    async runCommand(normalized, context) {
      seen.push(context.cwd);
      return { ok: true, code: "", output: "", stdout: "", stderr: "" };
    }
  });
  t.after(release);
  const request = {
    command: process.execPath, actor: "app", stagingAccount: os.userInfo().username, allowedRoots: [path.join(area, "app")],
    cwd: path.join(area, "app", "home"), envPolicy: "staging", runtimes: []
  };
  assert.equal((await runVibe64Command(request)).ok, true);
  assert.deepEqual(seen, [path.join(area, "app", "home")]);
  const outside = await runVibe64Command({ ...request, cwd: root });
  assert.equal(outside.code, "vibe64_command_cwd_outside_allowed_roots");
  assert.equal(seen.length, 1);
});

// The runner loads the staging environment file itself, as the execution's own
// user: no unit property makes root read it.
test("managed release runner loads its staging environment file as its user, with host-owned identity", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "v64-release-env-"));
  t.after(() => rm(root, { force: true, recursive: true }));
  const payloadPath = path.join(root, "command.json");
  const environmentFile = path.join(root, "environment");
  await writeFile(environmentFile, 'RELEASE_TEST_KEY="release-fixture"\nHOME="/from-file"\n', { mode: 0o600 });
  await writeFile(payloadPath, JSON.stringify({
    command: process.execPath,
    args: ["-e", "process.stdout.write(JSON.stringify({key:process.env.RELEASE_TEST_KEY,home:process.env.HOME,user:process.env.USER,path:process.env.PATH}))"],
    cwd: root,
    env: { HOME: root, USER: "fixture", PATH: "/host/runtime/bin" },
    stagingEnvironmentFile: environmentFile,
    executionId: randomUUID(),
    schema: "vibe64.managed-execution.command",
    schemaVersion: 1
  }));
  const result = await execFileAsync(process.execPath, [EXEC_HELPER, "run-managed", payloadPath], {
    cwd: root,
    env: { RELEASE_TEST_KEY: "inherited", HOME: "/wrong", USER: "wrong", PATH: "/wrong" },
    timeout: 5000
  });
  assert.deepEqual(JSON.parse(result.stdout), {
    key: "release-fixture", home: root, user: "fixture", path: "/host/runtime/bin"
  });
  await assert.rejects(readFile(payloadPath), { code: "ENOENT" });
});

test("managed release runner consumes input and records child failure without persisting Env", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "v64-release-failure-"));
  t.after(() => rm(root, { force: true, recursive: true }));
  const payloadPath = path.join(root, "command.json");
  const executionId = randomUUID();
  const input = JSON.stringify({ operation: "status", integrationId: "mailbox" });
  const environmentFile = path.join(root, "environment");
  await writeFile(environmentFile, 'RELEASE_TEST_KEY="private-fixture-value"\n', { mode: 0o600 });
  await writeFile(payloadPath, JSON.stringify({
    command: process.execPath,
    args: ["--input-type=module", "-e", `
      let input = "";
      for await (const chunk of process.stdin) input += chunk;
      if (JSON.parse(input).integrationId !== "mailbox") process.exit(19);
      if (process.env.RELEASE_TEST_KEY !== "private-fixture-value") process.exit(20);
      process.stdout.write("controlled failure");
      process.exitCode = 7;
    `],
    cwd: root,
    env: { HOME: root, USER: "fixture", PATH: "/host/runtime/bin" },
    stagingEnvironmentFile: environmentFile,
    inputPresent: true,
    inputBase64: Buffer.from(input).toString("base64"),
    executionId,
    schema: "vibe64.managed-execution.command",
    schemaVersion: 1
  }));
  await assert.rejects(execFileAsync(process.execPath, [EXEC_HELPER, "run-managed", payloadPath], {
    cwd: root, env: {}, timeout: 5000
  }), (error) => {
    assert.equal(error.code, 7);
    assert.equal(error.stdout, "controlled failure");
    assert.equal(error.stderr, "");
    return true;
  });
  await assert.rejects(readFile(payloadPath), { code: "ENOENT" });
  const resultText = await readFile(path.join(root, "result.json"), "utf8");
  const result = JSON.parse(resultText);
  assert.equal(result.executionId, executionId);
  assert.equal(result.result, "exit-code");
  assert.equal(result.execMainStatus, "7");
  assert.equal(resultText.includes("private-fixture-value"), false);
  assert.equal(resultText.includes("RELEASE_TEST_KEY"), false);
});

test("execution descriptors carry intent without accepting controller policy", () => {
  const descriptor = normalizeExecutionDescriptor({
    id: "caller-owned-id",
    kind: "assistant",
    label: "Session assistant",
    lifecycle: "service",
    memoryMaxBytes: 1,
    operationId: "turn-1",
    ownerId: "session-1",
    systemdUnit: "caller.service"
  }, {
    mode: "detached",
    project: {
      slug: "shop"
    },
    session: {
      sessionId: "2026-08-17_13-05-55"
    }
  });

  assert.match(descriptor.id, /^[0-9a-f-]{36}$/u);
  assert.notEqual(descriptor.id, "caller-owned-id");
  assert.deepEqual(descriptor, {
    controlGenerationId: "",
    id: descriptor.id,
    kind: "assistant",
    label: "Session assistant",
    lifecycle: "service",
    operationId: "turn-1",
    ownerId: "session-1",
    parentExecutionId: "",
    projectSlug: "shop",
    sessionId: "2026-08-17_13-05-55"
  });
  assert.equal(Object.isFrozen(descriptor), true);
});

test("the installed provider owns run and stop by the same execution id", async (t) => {
  const calls = [];
  const provider = {
    async runCommand(request, context) {
      calls.push({
        envExecutionId: context.env.VIBE64_EXECUTION_ID,
        executionId: request.execution.id,
        operation: "run"
      });
      return {
        execution: request.execution,
        exitCode: 0,
        ok: true,
        output: "managed"
      };
    },
    async stopExecution(executionId) {
      calls.push({
        executionId,
        operation: "stop"
      });
      return {
        executionId,
        ok: true,
        stopped: true
      };
    }
  };
  const release = installVibe64ManagedExecutionProvider(provider);
  t.after(release);

  const result = await runVibe64Command({
    command: process.execPath,
    execution: {
      kind: "assistant",
      lifecycle: "service",
      ownerId: "session-1"
    },
    mode: "detached",
    runtimes: []
  });
  const stopped = await stopVibe64Execution(result.execution.id);

  assert.equal(result.ok, true);
  assert.equal(result.output, "managed");
  assert.equal(stopped.ok, true);
  assert.deepEqual(calls, [
    {
      envExecutionId: result.execution.id,
      executionId: result.execution.id,
      operation: "run"
    },
    {
      executionId: result.execution.id,
      operation: "stop"
    }
  ]);
});

test("the installed provider can drain durable services by their exact owner", async (t) => {
  const calls = [];
  const release = installVibe64ManagedExecutionProvider({
    async runCommand() {
      return { ok: true };
    },
    async stopExecution() {
      return { ok: true, scopeEmpty: true };
    },
    async stopOwnedExecutions(selector, options) {
      calls.push({ options, selector });
      return {
        closed: 2,
        ok: true,
        processExitProofs: [{ scopeEmpty: true, stopped: true }],
        scopeEmpty: true,
        supported: true
      };
    }
  });
  t.after(release);
  const selector = {
    kind: "assistant",
    operationId: "opencode-server",
    ownerId: "session-1",
    sessionId: "session-1"
  };

  const result = await stopVibe64OwnedExecutions(selector, {
    reason: "session-close"
  });

  assert.equal(result.closed, 2);
  assert.equal(result.scopeEmpty, true);
  assert.deepEqual(calls, [{
    options: { reason: "session-close" },
    selector
  }]);
  release();
  assert.deepEqual(await stopVibe64OwnedExecutions(selector), {
    closed: 0,
    ok: true,
    processExitProofs: [],
    scopeEmpty: true,
    supported: false
  });
});

test("a managed host fails closed when its execution provider is unavailable", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "v64-managed-required-"));
  const markerPath = path.join(root, "started.txt");
  const previous = process.env.VIBE64_MANAGED_EXECUTION_REQUIRED;
  process.env.VIBE64_MANAGED_EXECUTION_REQUIRED = "1";
  t.after(async () => {
    if (previous === undefined) {
      delete process.env.VIBE64_MANAGED_EXECUTION_REQUIRED;
    } else {
      process.env.VIBE64_MANAGED_EXECUTION_REQUIRED = previous;
    }
    await rm(root, { force: true, recursive: true });
  });

  const result = await runVibe64Command({
    args: [
      "-e",
      `require("node:fs").writeFileSync(${JSON.stringify(markerPath)}, "started");`
    ],
    command: process.execPath,
    cwd: root,
    execution: {
      kind: "job",
      lifecycle: "finite",
      ownerId: "managed-host-test"
    },
    runtimes: []
  });

  assert.equal(result.ok, false);
  assert.equal(result.code, "vibe64_managed_execution_provider_unavailable");
  assert.equal(result.retryable, false);
  assert.match(result.error, /did not start this work/iu);
  await assert.rejects(readFile(markerPath, "utf8"), { code: "ENOENT" });
});

test("capacity refusals are retryable only when the caller marks a temporary condition", () => {
  const execution = { id: "refused-execution", kind: "job" };
  const refused = vibe64CapacityRejectedResult(execution, { message: "Memory is low." });
  assert.equal(refused.ok, false);
  assert.equal(refused.code, "vibe64_capacity_rejected");
  assert.equal(refused.error, "Memory is low.");
  assert.equal(refused.execution.outcome, "capacity_rejected");
  assert.equal(refused.retryable, false);
  assert.equal(vibe64CapacityRejectedResult(execution, { retryable: true }).retryable, true);
  assert.equal(vibe64CapacityRejectedResult(execution, { retryable: "true" }).retryable, false);
});

test("isolated managed commands exclude the daemon environment and own their XDG roots", async (t) => {
  const previousSecret = process.env.VIBE64_TEST_DAEMON_SECRET;
  process.env.VIBE64_TEST_DAEMON_SECRET = "must-not-leak";
  let observed = null;
  const release = installVibe64ManagedExecutionProvider({
    async runCommand(request, context) {
      observed = { request, env: context.env };
      return { execution: request.execution, ok: true };
    },
    async stopExecution() {
      return { ok: true, scopeEmpty: true };
    }
  });
  t.after(() => {
    release();
    if (previousSecret === undefined) {
      delete process.env.VIBE64_TEST_DAEMON_SECRET;
    } else {
      process.env.VIBE64_TEST_DAEMON_SECRET = previousSecret;
    }
  });

  const result = await runVibe64Command({
    baseEnv: { LANG: "en_AU.UTF-8", SAFE_VALUE: "kept" },
    command: process.execPath,
    credentialHome: {
      cacheRoot: "/tmp/v64-isolated/cache",
      configRoot: "/tmp/v64-isolated/config",
      dataRoot: "/tmp/v64-isolated/data",
      home: "/tmp/v64-isolated/home",
      stateRoot: "/tmp/v64-isolated/state"
    },
    execution: {
      kind: "assistant",
      lifecycle: "service",
      ownerId: "isolated-assistant"
    },
    inheritProcessEnv: false,
    mode: "detached",
    purpose: "assistant",
    runtimes: []
  });

  assert.equal(result.ok, true);
  assert.equal(observed.request.inheritProcessEnv, false);
  assert.equal(observed.env.VIBE64_TEST_DAEMON_SECRET, undefined);
  assert.equal(observed.env.SAFE_VALUE, "kept");
  assert.equal(observed.env.HOME, "/tmp/v64-isolated/home");
  assert.equal(observed.env.XDG_CACHE_HOME, "/tmp/v64-isolated/cache");
  assert.equal(observed.env.XDG_CONFIG_HOME, "/tmp/v64-isolated/config");
  assert.equal(observed.env.XDG_DATA_HOME, "/tmp/v64-isolated/data");
  assert.equal(observed.env.XDG_STATE_HOME, "/tmp/v64-isolated/state");
});

test("standalone detached execution stops and drains its exact process group", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "v64-owned-detached-"));
  let executionId = "";
  t.after(async () => {
    // A check that fails before the test's own stop leaves its detached group running: it stops before its folder goes.
    if (executionId) await stopVibe64Execution(executionId);
    await rm(root, { recursive: true, force: true });
  });
  const markerPath = path.join(root, "started.txt");
  const result = await runVibe64Command({
    args: [
      "-e",
      `require("node:fs").writeFileSync(${JSON.stringify(markerPath)}, "started"); setInterval(() => {}, 1000);`
    ],
    command: process.execPath,
    cwd: root,
    execution: {
      kind: "assistant",
      lifecycle: "service",
      ownerId: "session-standalone"
    },
    mode: "detached",
    runtimes: []
  });
  executionId = result.execution?.id || "";

  assert.equal(result.ok, true, result.output);
  // The child writes its marker once Node has started, which a busy test machine can take seconds to do: the deadline,
  // inside the test's own time limit, only ends a hang, and every read that finds no marker yet (none, or an empty file
  // mid-write) waits before the next.
  const readMarker = () => readFile(markerPath, "utf8").catch(() => "");
  for (const deadline = Date.now() + 8_000; await readMarker() !== "started" && Date.now() < deadline;) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.equal(await readFile(markerPath, "utf8"), "started");

  const stopped = await stopVibe64Execution(result.execution.id);
  assert.deepEqual(stopped, {
    executionId: result.execution.id,
    ok: true,
    scopeEmpty: true,
    stopped: true
  });
  assert.equal(processRuns(result.pid), false);
});

// A member that has exited stays in its process group until its parent reaps it, and an orphan's parent is init,
// which a busy host can take seconds to get to. Here the parent lives on and never reaps, so the group keeps its
// members, both exited once the stop signals them, for as long as the test needs: a stop must count them as ended.
// It reads them with the thread pool held, which a pooled read of every process's file waits for. The parent puts each
// child in the group itself, as the child does, before it reports the group: on a busy host a child forked last can
// run only after the test has signalled the group, and one that joined it then would never be signalled.
const UNREAPED_GROUP = `
import os, sys, time
leader = os.fork()
if leader == 0:
    os.setpgid(0, 0)
    time.sleep(60)
    os._exit(0)
try:
    os.setpgid(leader, leader)
except OSError:
    pass
member = os.fork()
if member == 0:
    os.setpgid(0, leader)
    time.sleep(60)
    os._exit(0)
os.setpgid(member, leader)
sys.stdout.write(f"{leader}\\n")
sys.stdout.flush()
time.sleep(60)
`;

/** A process group of two running members whose parent, outside the group, never reaps them. */
async function unreapedGroup(t) {
  const parent = spawn("python3", ["-c", UNREAPED_GROUP], { detached: true, stdio: ["ignore", "pipe", "inherit"] });
  let groupId = 0;
  t.after(() => {
    for (const id of [groupId, parent.pid]) {
      try { process.kill(-id, "SIGKILL"); } catch { /* That group has ended. */ }
    }
  });
  let output = "";
  for await (const chunk of parent.stdout) {
    output += chunk;
    if (output.includes("\n")) break;
  }
  groupId = Number(output.trim());
  assert.ok(Number.isSafeInteger(groupId) && groupId > 1, output);
  return groupId;
}

/**
 * Holds every thread of this process's pool, as other work holds a busy host's, in the open of a FIFO that has no
 * writer, which costs no CPU. The function it returns opens the writing end, which lets them all go.
 */
async function holdThreadPool(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), "v64-held-pool-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const fifo = path.join(root, "held");
  await promisify(execFile)("mkfifo", [fifo]);
  const readers = Array.from({ length: Number(process.env.UV_THREADPOOL_SIZE) || 4 }, () => open(fifo, "r"));
  return async () => {
    const writer = openSync(fifo, "w");
    for (const reader of await Promise.all(readers)) await reader.close();
    closeSync(writer);
  };
}

/** A stop's wait run while the thread pool is held: its result, or that it was still waiting after two seconds. */
async function waitWithPoolHeld(t, wait) {
  const release = await holdThreadPool(t);
  const started = Date.now();
  let timer;
  try {
    return await Promise.race([
      wait().then((value) => ({ value, ms: Date.now() - started })),
      new Promise((resolve) => { timer = setTimeout(() => resolve({ late: true, ms: Date.now() - started }), 2_000); })
    ]);
  } finally {
    clearTimeout(timer);
    await release();
  }
}

test("a detached stop counts its group's exited members as ended, though their parent has yet to reap them", {
  skip: process.platform !== "linux"
}, async (t) => {
  const groupId = await unreapedGroup(t);
  const stop = await waitWithPoolHeld(t, () => drainProcessGroup(groupId));
  assert.equal(stop.late, undefined, `the stop was still waiting after ${stop.ms} ms`);
  assert.equal(stop.value, true, "the group's members have all exited");
  assert.ok(stop.ms < 1_000, `the stop waited ${stop.ms} ms for members that had exited`);
  // kill-0: the group's unreaped members, which this test proves are left, answer it.
  assert.doesNotThrow(() => process.kill(-groupId, 0), "the exited members are still unreaped");
});

test("a managed runner's stop counts its group's exited members as ended too", {
  skip: process.platform !== "linux"
}, async (t) => {
  const groupId = await unreapedGroup(t);
  process.kill(-groupId, "SIGTERM");
  const stop = await waitWithPoolHeld(t, () => awaitManagedExecutionGroupExit({ pid: groupId }, Date.now()));
  assert.equal(stop.late, undefined, `the runner was still waiting after ${stop.ms} ms`);
  assert.ok(stop.ms < 1_000, `the runner waited ${stop.ms} ms for members that had exited`);
  // kill-0: the group's unreaped members, which this test proves are left, answer it.
  assert.doesNotThrow(() => process.kill(-groupId, 0), "the exited members are still unreaped");
});

test("a stopped group whose members have exited, though unreaped, has none left running; a running group names each member", {
  skip: process.platform !== "linux"
}, async (t) => {
  const stopped = await unreapedGroup(t);
  process.kill(-stopped, "SIGTERM");
  let left = liveProcessGroupMembers(stopped);
  // Both members exit within a few ticks of the signal; the deadline is inside the test's own 10 s and ends only a hang.
  for (const deadline = Date.now() + 5_000; left.length > 0 && Date.now() < deadline; left = liveProcessGroupMembers(stopped)) {
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  assert.deepEqual(left, [], "both members have exited");
  // kill-0: the group's unreaped members, which this test proves are left, answer it.
  assert.doesNotThrow(() => process.kill(-stopped, 0), "the exited members are still unreaped");
  const running = await unreapedGroup(t);
  const members = liveProcessGroupMembers(running);
  // The kernel's name of the python3 on PATH: the interpreter's own, or the one a wrapper script execs (a host's
  // runtime pack's python3 is a script that runs python3.13).
  const python = readFileSync(`/proc/${running}/comm`, "utf8").trim();
  assert.match(python, /^python3/u);
  assert.deepEqual(members.map(({ command, state, exiting }) => ({ command, state, exiting })), [
    { command: python, state: "S", exiting: false },
    { command: python, state: "S", exiting: false }
  ]);
  assert.ok(members.every(({ pid, parent }) => pid > 1 && parent > 1), JSON.stringify(members));
  assert.ok(members.some(({ pid }) => pid === running), "the leader is a member");
});

test("a stopped group's check follows an exiting member to its end and names any other member at once", async () => {
  const exiting = { pid: 11, parent: 1, state: "R", exiting: true, flags: "400044", command: "node-MainThread" };
  const sleeping = { pid: 12, parent: 11, state: "S", exiting: false, flags: "400040", command: "codex" };
  let reads = 0;
  const endsOnThirdRead = () => {
    reads += 1;
    return reads < 3 ? [exiting] : [];
  };
  assert.deepEqual(await processGroupMembersLeftRunning(10, { members: endsOnThirdRead }), [], "followed to its end");
  assert.equal(reads, 3);
  assert.deepEqual(await processGroupMembersLeftRunning(10, { members: () => [exiting], exitingForMs: 30 }), [exiting],
    "named when it has not ended in time");
  reads = 0;
  const alongside = () => {
    reads += 1;
    return [exiting, sleeping];
  };
  assert.deepEqual(await processGroupMembersLeftRunning(10, { members: alongside }), [exiting, sleeping],
    "a member not exiting is named at once");
  assert.equal(reads, 1);
  assert.equal(describeProcessGroupMembers([exiting, sleeping]),
    "pid 11 node-MainThread state R flags 0x400044 (exiting), pid 12 codex state S flags 0x400040");
});

test("standalone finite execution drains descendants before reporting completion", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "v64-owned-capture-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const childPidPath = path.join(root, "child.pid");
  const result = await runVibe64Command({
    args: [
      "-e",
      [
        "const { spawn } = require('node:child_process');",
        "const { writeFileSync } = require('node:fs');",
        "const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });",
        `writeFileSync(${JSON.stringify(childPidPath)}, String(child.pid));`,
        "child.unref();"
      ].join("\n")
    ],
    command: process.execPath,
    cwd: root,
    execution: {
      kind: "job",
      lifecycle: "finite",
      ownerId: "setup-1"
    },
    runtimes: []
  });

  assert.equal(result.ok, true, result.output);
  const childPid = Number(await readFile(childPidPath, "utf8"));
  assert.equal(result.execution.state, "finished");
  // The descendant is an orphan once its command has exited, so init reaps it when it gets to it: a zombie has ended.
  assert.equal(processRuns(childPid), false, `descendant ${childPid} still runs`);
});

test("standalone PTY execution closes and drains by execution id", async (t) => {
  const namespace = `v64-owned-pty-${Date.now()}`;
  const result = await runVibe64Command({
    args: [
      "-e",
      "setInterval(() => {}, 1000)"
    ],
    command: process.execPath,
    execution: {
      kind: "terminal",
      lifecycle: "interactive",
      ownerId: "terminal-1"
    },
    mode: "pty",
    runtimes: [],
    terminal: {
      namespace
    }
  });
  // A check that fails before the test's own stop leaves the terminal's process running: teardown stops it.
  if (result.execution?.id) t.after(() => stopVibe64Execution(result.execution.id));

  assert.equal(result.ok, true, result.error);
  const stopped = await stopVibe64Execution(result.execution.id);
  assert.deepEqual(stopped, {
    executionId: result.execution.id,
    ok: true,
    scopeEmpty: true,
    stopped: true
  });
});

test("managed runner preserves final counters after a successful transient unit can unload", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "v64-managed-result-"));
  try {
    const executionId = randomUUID();
    const payloadPath = path.join(root, "command.json");
    await writeFile(payloadPath, `${JSON.stringify({
      args: ["-e", "Buffer.alloc(8 * 1024 * 1024);"],
      command: process.execPath,
      cwd: root,
      env: {
        PATH: process.env.PATH
      },
      executionId,
      inputBase64: "",
      inputPresent: false,
      schema: "vibe64.managed-execution.command",
      schemaVersion: 1
    })}\n`, "utf8");

    await execFileAsync(process.execPath, [EXEC_HELPER, "run-managed", payloadPath], {
      cwd: root
    });
    const result = JSON.parse(await readFile(path.join(root, "result.json"), "utf8"));

    assert.equal(result.schema, "vibe64.managed-execution.result");
    assert.equal(result.schemaVersion, 1);
    assert.equal(result.executionId, executionId);
    assert.equal(result.execMainStatus, "0");
    assert.equal(result.result, "success");
    assert.ok(Number(result.memoryPeak) > 0);
    assert.ok(Number(result.tasksPeak) > 0);
  } finally {
    await rm(root, { force: true, recursive: true });
  }
});

// `systemd-run --wait` reports a unit whose main process ends by SIGTERM or
// SIGINT as success (exit 0). A finite command killed that way must still fail.
test("a finite managed runner whose command is killed by a signal exits with a failure status", { skip: process.platform === "win32" }, async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "v64-managed-finite-signal-"));
  try {
    const payloadPath = path.join(root, "command.json");
    await writeFile(payloadPath, `${JSON.stringify({
      args: ["-e", "process.kill(process.pid, 'SIGTERM'); setInterval(() => {}, 1000);"],
      command: process.execPath,
      cwd: root,
      env: { PATH: process.env.PATH },
      executionId: randomUUID(),
      inputBase64: "",
      inputPresent: false,
      schema: "vibe64.managed-execution.command",
      schemaVersion: 1
    })}\n`, "utf8");
    const runner = spawn(process.execPath, [EXEC_HELPER, "run-managed", payloadPath], { cwd: root, stdio: "ignore" });
    const exit = await new Promise((resolve, reject) => {
      const timeout = setTimeout(() => { runner.kill("SIGKILL"); reject(new Error("Finite runner did not end.")); }, 8000);
      runner.once("close", (code, signal) => { clearTimeout(timeout); resolve({ code, signal }); });
    });
    assert.deepEqual(exit, { code: 143, signal: null });
    const receipt = JSON.parse(await readFile(path.join(root, "result.json"), "utf8"));
    assert.equal(receipt.result, "signal");
    assert.equal(receipt.signal, "SIGTERM");
  } finally {
    await rm(root, { force: true, recursive: true });
  }
});

// Git refuses a missing repository before it reads its input. With more input
// than a pipe holds, the runner's write is still pending when Git exits and
// fails with EPIPE; the run still ends with Git's own status and receipt.
test("a managed runner whose command exits before reading its input reports the command's status", { skip: process.platform === "win32" }, async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "v64-managed-unread-input-"));
  t.after(() => rm(root, { force: true, recursive: true }));
  const payloadPath = path.join(root, "command.json");
  await writeFile(payloadPath, JSON.stringify({
    args: ["update-ref", "--stdin"],
    command: "git",
    cwd: root,
    env: { PATH: process.env.PATH, GIT_DIR: path.join(root, "missing.git") },
    executionId: randomUUID(),
    inputBase64: Buffer.alloc(4 * 1024 * 1024, "verify refs/heads/main 0000000000000000000000000000000000000000\n").toString("base64"),
    inputPresent: true,
    schema: "vibe64.managed-execution.command",
    schemaVersion: 1
  }));
  await assert.rejects(execFileAsync(process.execPath, [EXEC_HELPER, "run-managed", payloadPath], {
    cwd: root, env: {}, timeout: 10000
  }), (error) => {
    assert.equal(error.code, 128);
    assert.match(error.stderr, /not a git repository/u);
    assert.doesNotMatch(error.stderr, /EPIPE/u);
    return true;
  });
  const receipt = JSON.parse(await readFile(path.join(root, "result.json"), "utf8"));
  assert.equal(receipt.result, "exit-code");
  assert.equal(receipt.execMainStatus, "128");
});

test("a managed service's controller lease is its daemon's runtime socket, never a name any account can take", () => {
  const owner = { username: `${DAEMON_USERNAME_PREFIX}test` };
  const lease = path.join(managedExecutionRuntimeBase(owner), "resource-controller.sock");
  assert.equal(managedExecutionControllerLeaseName(lease, "service", owner), lease);
  const other = path.join(managedExecutionRuntimeBase({ username: `${DAEMON_USERNAME_PREFIX}other` }), "resource-controller.sock");
  for (const name of ["\0vibe64-resource-controller-test", other, path.join(os.tmpdir(), "resource-controller.sock"),
    `${lease}/`, `${managedExecutionRuntimeBase(owner)}/x/../resource-controller.sock`, ""]) {
    assert.throws(() => managedExecutionControllerLeaseName(name, "service", owner), /invalid managed service controller lease/u,
      JSON.stringify(name));
  }
  // The runner, started by root with the lease root chose, checks its shape.
  assert.equal(managedExecutionControllerLeaseName(lease, "service"), lease);
  assert.throws(() => managedExecutionControllerLeaseName("\0vibe64-resource-controller-test", "service"),
    /invalid managed service controller lease/u);
  assert.throws(() => managedExecutionControllerLeaseName(lease, "finite", owner), /controller lease on a finite execution/u);
});

// A grandchild that ignores SIGTERM is killed after the runner's 5 s grace (MANAGED_EXECUTION_STOP_GRACE_MS): that case
// takes 5.2 s (measured), so its start deadline (3 s) and its stop deadline (6.5 s) together stay inside JSKIT's default
// 10 s limit, and a hang ends at one of them with its own message.
// The runner reports the stop only once its whole tree is gone, so the grandchild is gone the moment
// the runner closes: one takes a moment to exit on SIGTERM, and one ignores SIGTERM until SIGKILL.
for (const [grandchildCase, onTerm] of [
  ["a grandchild that takes a moment to exit", "process.on('SIGTERM', () => setTimeout(() => process.exit(0), 300));"],
  ["a grandchild that ignores SIGTERM", "process.on('SIGTERM', () => {});"]
]) test(`managed service runner stops its process tree, with ${grandchildCase}, when the owning controller disappears`, async () => {
  // Under /tmp, as every test holding a socket keeps it: the real lease is in the daemon's short runtime folder, and
  // below a long TMPDIR (a Vibe64 session's is 47 bytes) this path would pass the 107 bytes a socket's path holds.
  const root = await mkdtemp("/tmp/v64-mcl-");
  const leaseName = path.join(root, "resource-controller.sock");
  const sockets = new Set();
  const server = createServer((socket) => {
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
  });
  const pidPath = path.join(root, "pids.txt");
  let managedPids = [];
  try {
    await new Promise((resolve, reject) => {
      server.once("error", reject);
      server.listen({ path: leaseName }, resolve);
    });
    const executionId = randomUUID();
    const payloadPath = path.join(root, "command.json");
    await writeFile(payloadPath, `${JSON.stringify({
      args: ["-e", [
        "const { spawn } = require('node:child_process');",
        // The grandchild names both processes, all at once, when its SIGTERM handler is in place.
        `spawn(process.execPath, ['-e', ${JSON.stringify([
          onTerm,
          "const fs = require('node:fs');",
          `fs.writeFileSync(${JSON.stringify(`${pidPath}.tmp`)}, process.ppid + ' ' + process.pid);`,
          `fs.renameSync(${JSON.stringify(`${pidPath}.tmp`)}, ${JSON.stringify(pidPath)});`,
          "setInterval(() => {}, 1000);"
        ].join(" "))}], { stdio: 'ignore' });`,
        "setInterval(() => {}, 1000);"
      ].join("\n")],
      command: process.execPath,
      controllerLeaseName: leaseName,
      cwd: root,
      env: { PATH: process.env.PATH },
      executionId,
      inputBase64: "",
      inputPresent: false,
      schema: "vibe64.managed-execution.command",
      schemaVersion: 1
    })}\n`, "utf8");
    const runner = spawn(process.execPath, [EXEC_HELPER, "run-managed", payloadPath], {
      cwd: root,
      stdio: ["ignore", "ignore", "pipe"]
    });
    let stderr = "";
    runner.stderr.on("data", (chunk) => {
      stderr += String(chunk || "");
    });

    // Two Node processes start in turn before the grandchild names them; the deadline only ends a hang.
    for (const deadline = Date.now() + 3_000; Date.now() < deadline;) {
      try {
        managedPids = String(await readFile(pidPath, "utf8"))
          .trim()
          .split(/\s+/u)
          .map(Number);
        break;
      } catch (error) {
        if (error?.code !== "ENOENT") {
          throw error;
        }
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
    }
    assert.equal(managedPids.length, 2, stderr);
    for (const socket of sockets) {
      socket.destroy();
    }

    const exit = await new Promise((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error("Managed runner did not stop after lease loss.")), 6500);
      runner.once("close", (code, signal) => {
        clearTimeout(timeout);
        resolve({ code, signal });
      });
    });
    // The runner ends with 128 + its child's signal: in its execution's own process space it is the init, which no
    // signal ends, and its unit counts 143 a clean stop (SuccessExitStatus=). Its receipt says how the child ended.
    assert.deepEqual(exit, { code: 143, signal: null }, stderr);
    const receipt = JSON.parse(await readFile(path.join(root, "result.json"), "utf8"));
    assert.equal(receipt.result, "signal");
    assert.equal(receipt.signal, "SIGTERM");
    // The grandchild is an orphan once the child has exited, so init reaps it when it gets to it: a zombie has ended.
    for (const pid of managedPids) {
      assert.equal(processRuns(pid), false, `managed process ${pid} still runs`);
    }
    assert.equal(receipt.controllerLeaseClosed, true,
      "the receipt says the runner stopped its child because its controller went away");
  } finally {
    for (const socket of sockets) {
      socket.destroy();
    }
    await new Promise((resolve) => server.close(() => resolve()));
    for (const pid of managedPids) {
      // Cleanup never replaces the test's own failure: a process that is already gone is the usual answer.
      try {
        process.kill(pid, "SIGKILL");
      } catch {
        // gone
      }
    }
    await rm(root, { force: true, recursive: true });
  }
});

test("repeatable activity descriptors carry only an explicit opaque history identity", () => {
  const resourceProfile = { key: "codex-app-server", compatibilityKey: "a".repeat(64), environment: "development" };
  const descriptor = normalizeExecutionDescriptor({ resourceProfile });
  assert.deepEqual(descriptor.resourceProfile, resourceProfile);
  assert.notEqual(descriptor.resourceProfile, resourceProfile);
  assert.equal(Object.isFrozen(descriptor.resourceProfile), true);
  for (const invalid of [{}, { ...resourceProfile, compatibilityKey: "short" }, { ...resourceProfile, key: "../foreign" },
    { ...resourceProfile, environment: "unknown" }, { ...resourceProfile, memoryMaxBytes: 1 },
    { ...resourceProfile, command: "private command" }]) {
    assert.throws(() => normalizeExecutionDescriptor({ resourceProfile: invalid }), /profile identity/u);
  }
  assert.equal(normalizeExecutionDescriptor({ operationId: "random-operation" }).resourceProfile, undefined);
});

test("an execution declares its workers, 1 to 64, as a browser-test suite with several app servers does", () => {
  assert.equal(normalizeExecutionDescriptor({ workers: 4 }).workers, 4);
  assert.equal(normalizeExecutionDescriptor({ workers: 64 }).workers, 64);
  // One is every execution's count, so it is never written out.
  assert.equal(Object.hasOwn(normalizeExecutionDescriptor({ workers: 1 }), "workers"), false);
  assert.equal(Object.hasOwn(normalizeExecutionDescriptor({}), "workers"), false);
  for (const workers of [0, -1, 65, 1.5, "2", null, Number.NaN]) {
    assert.throws(() => normalizeExecutionDescriptor({ workers }), { code: "vibe64_execution_workers_invalid" }, String(workers));
  }
});

// A managed host's provider answers a detached start with its unit's runner, the init of the execution's own process
// space; the start answers the runner's command instead, the child it started as the leader of a group of its own, the
// first of them (lowest in the space), as a start without a provider answers the child it spawned.
test("a managed detached start answers its runner's command: the first child leading its own group, else as given or none", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-managed-command-pid-"));
  t.after(() => rm(root, { force: true, recursive: true }));
  const procRoot = path.join(root, "proc");
  const cgroupRoot = path.join(root, "cgroup");
  const unit = "vibe64.slice/vibe64-exec-ws-0123abcd.service";
  const statText = (pid, { parent, group, state = "S" }) =>
    `${pid} (node) ${[state, parent, group, group, "0", "-1", "0", ...Array(10).fill("0"), "1", "0", "4242", "0"].join(" ")}\n`;
  async function proc(pid, { spaces, parent = 1, group = pid, state, cgroup = unit } = {}) {
    await mkdir(path.join(procRoot, String(pid)), { recursive: true });
    await writeFile(path.join(procRoot, String(pid), "status"), `Name:\tnode\nNSpid:\t${spaces.join("\t")}\n`);
    await writeFile(path.join(procRoot, String(pid), "stat"), statText(pid, { parent, group, state }));
    await writeFile(path.join(procRoot, String(pid), "cgroup"), `0::/${cgroup}\n`);
  }
  const roots = { procRoot, cgroupRoot };
  await mkdir(path.join(cgroupRoot, unit), { recursive: true });
  // The runner, its space's init, and in its unit: a later command, the first one, a child in the runner's own group,
  // a process another parent started, and a first child that has ended.
  await proc(500, { spaces: [500, 1], group: 400 });
  await proc(501, { spaces: [501, 7], parent: 500 });
  await proc(502, { spaces: [502, 3], parent: 500 });
  await proc(503, { spaces: [503, 2], parent: 500, group: 400 });
  await proc(504, { spaces: [504, 2], parent: 1 });
  await proc(505, { spaces: [505, 2], parent: 500, state: "Z" });
  await writeFile(path.join(cgroupRoot, unit, "cgroup.procs"), "500\n501\n502\n503\n504\n505\n");
  assert.equal(await managedDetachedCommandPid(500, roots), 502);
  assert.equal(await managedDetachedCommandPid("500", roots), 502);

  // A pid that is no process space's init, one that cannot be read, and no pid at all are answered as given.
  await proc(600, { spaces: [600] });
  await proc(601, { spaces: [601, 5] });
  assert.equal(await managedDetachedCommandPid(600, roots), 600);
  assert.equal(await managedDetachedCommandPid(601, roots), 601);
  assert.equal(await managedDetachedCommandPid(999, roots), 999);
  assert.equal(await managedDetachedCommandPid(null, roots), null);
  assert.equal(await managedDetachedCommandPid(1, roots), 1);

  // A runner that ended with no command running ran none.
  await proc(700, { spaces: [700, 1], state: "Z", cgroup: `${unit}-ended` });
  await mkdir(path.join(cgroupRoot, `${unit}-ended`), { recursive: true });
  await writeFile(path.join(cgroupRoot, `${unit}-ended`, "cgroup.procs"), "700\n");
  assert.equal(await managedDetachedCommandPid(700, roots), null);
});
