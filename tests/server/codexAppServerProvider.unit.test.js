import { CodexAppServerJsonRpcClient } from "@jskit-ai/assistant-core/testing/native-codex";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { access, chmod, lstat, mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import {
  CODEX_RECONNECT_REQUIRED_CODE,
  codexAuthMarkerPath,
  codexAuthStateSignature,
  markCodexReconnectRequired,
  readCodexAuthStatus
} from "@local/vibe64-core/server/codexAuthState";
import {
  __testables,
  CODEX_APP_SERVER_EXECUTION_MODES,
  CODEX_APP_SERVER_PROVIDER_ID,
  CODEX_APP_SERVER_RUNTIME_BUSY_CODE,
  assertCodexAuthPreflightReady,
  codexAppServerEndpointForTarget,
  codexAppServerRuntimeBaseDir,
  codexAppServerRuntimeDir,
  codexCliResumeCommand,
  readCodexSelectedAccountAccess
} from "@local/vibe64-runtime/server/codexAppServerAgent";
import { createCodexAppServerAgentProvider } from "../fixtures/codexAppServerAgentProvider.js";
import { describeProcessGroupMembers, processGroupMembersLeftRunning } from "../fixtures/processGroupMembers.js";
import {
  codexAppServerMetadataIsLive,
  currentCodexAccountIdentitySignature,
  ensureCodexAppServerRuntime,
  startCodexAppServerProcess,
  stopCodexAppServerRuntime
} from "./codexAppServerTestHelpers.js";
import { createConversationProcessIdentity } from "@jskit-ai/assistant-core/server/conversation";
import { codexAppServerRequestIsInvalid, codexTurnInput } from "@jskit-ai/assistant-core/server/codex-provider";
import { CODEX_APP_SERVER_METADATA_SCHEMA_VERSION, CODEX_APP_SERVER_TRANSPORT, codexAppServerHelperHomeDir, codexAppServerHelperWorkspaceDir } from "@jskit-ai/assistant-core/server/codex-process";
import {
  codexAttachmentHostRoot,
  VIBE64_CODEX_ATTACHMENTS_ROOT_ENV
} from "@local/vibe64-runtime/server/codexAttachmentPaths";
import {
  STUDIO_MANAGED_CODEX_NO_UPDATE_CONFIG,
  VIBE64_RUNTIME_NAMESPACE_ENV
} from "@local/studio-terminal-core/server/studioRuntimeIdentity";
import {
  configureVibe64Host,
  installVibe64ManagedExecutionProvider,
  operatorCliCommand,
  processGroupHasLiveMember,
  runVibe64Command,
  stableHash,
  VIBE64_INTERACTIVE_RUNTIME_PACKS
} from "@local/vibe64-execution/server";
import {
  genesisCommandShimDirectory
} from "@local/vibe64-genesis/server";
import { recordCodexSignInKind } from "../../packages/vibe64-core/src/server/codexAuthState.js";

const { CODEX_APP_SERVER_MODEL_CATALOG_ERROR_CODE } = __testables;

// These tests describe a host with runtime packs and a shared project group.
const RUNTIME_PACK_ROOT = mkdtempSync(path.join(os.tmpdir(), "vibe64-codex-packs-"));
process.on("exit", () => rmSync(RUNTIME_PACK_ROOT, { force: true, recursive: true }));
configureVibe64Host({ runtimePackRoot: RUNTIME_PACK_ROOT, sharedGroupAccess: true });
const MANAGED_CODEX_COMMAND = path.join(RUNTIME_PACK_ROOT, "managed-bin", "codex");

// A short name: an app-server's socket is <this folder>/<runtime folder>/app-server.sock, and a socket address holds 107
// bytes (12 Dec 2026: a host's 30-byte TMPDIR left the longest at 108, refused as too long).
async function withTemporaryDirectory(callback) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "v64c-"));
  try {
    return await callback(dir);
  } finally {
    await rm(dir, {
      force: true,
      recursive: true
    });
  }
}

// A Helper start exports its model catalogue before it launches anything: the host's Codex launcher runs `debug models
// --bundled` in the Helper's own home and environment. This file's host has runtime packs with an empty root, so a test
// that starts a Helper installs a stand-in launcher that answers only that export with a one-model catalogue, as the
// Colleague's controlled Codex does, and records each call; it is removed when the test ends.
async function withManagedCodexCatalogueExport(callback) {
  const managedBin = path.dirname(MANAGED_CODEX_COMMAND);
  const callsPath = path.join(managedBin, "catalogue-exports.jsonl");
  await mkdir(managedBin, { recursive: true });
  await writeFile(MANAGED_CODEX_COMMAND, [
    `#!${process.execPath}`,
    "const args = process.argv.slice(2);",
    `process.getBuiltinModule("node:fs").appendFileSync(${JSON.stringify(callsPath)}, JSON.stringify({ args, env: process.env }) + "\\n");`,
    "if (args[0] !== \"debug\" || args[1] !== \"models\" || !args.includes(\"--bundled\")) process.exit(2);",
    "process.stdout.write(JSON.stringify({ models: [{ slug: \"test-model\", priority: 0 }] }));",
    ""
  ].join("\n"), { mode: 0o755 });
  try {
    return await callback({
      async exports() {
        const lines = (await readFile(callsPath, "utf8").catch(() => "")).split("\n").filter(Boolean);
        return lines.map((line) => JSON.parse(line));
      }
    });
  } finally {
    await rm(managedBin, { force: true, recursive: true });
  }
}

async function withRuntimeNamespace(namespace, callback) {
  const previous = process.env[VIBE64_RUNTIME_NAMESPACE_ENV];
  if (namespace) {
    process.env[VIBE64_RUNTIME_NAMESPACE_ENV] = namespace;
  } else {
    delete process.env[VIBE64_RUNTIME_NAMESPACE_ENV];
  }
  try {
    return await callback();
  } finally {
    if (previous === undefined) {
      delete process.env[VIBE64_RUNTIME_NAMESPACE_ENV];
    } else {
      process.env[VIBE64_RUNTIME_NAMESPACE_ENV] = previous;
    }
  }
}

process.env[VIBE64_RUNTIME_NAMESPACE_ENV] = "unit-daemon";

function delay(ms) {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

async function waitForCondition(condition, message = "Timed out waiting for condition.", timeoutMs = 5000) {
  const startedAt = Date.now();
  while (Date.now() - startedAt < timeoutMs) {
    if (condition()) {
      return;
    }
    await delay(5);
  }
  throw new Error(message);
}

async function writeMetadata(runtimeDir, metadata) {
  await writeFile(path.join(runtimeDir, "runtime.json"), `${JSON.stringify(metadata, null, 2)}\n`, {
    mode: 0o600
  });
}

async function writeCodexAuthMarker(systemRoot, {
  connected = true,
  loginId = randomUUID(),
  updatedAt = "2026-06-04T00:00:00.000Z"
} = {}) {
  const markerPath = codexAuthMarkerPath(systemRoot);
  await mkdir(path.dirname(markerPath), {
    recursive: true
  });
  await writeFile(markerPath, `${JSON.stringify({
    connected,
    loginId,
    updatedAt,
    version: 1
  }, null, 2)}\n`, {
    mode: 0o600
  });
}

async function writeChatgptAuth(toolHomeSource, {
  accessToken = "access-token-one",
  accountId = "account-one",
  refreshToken = "refresh-token-must-never-be-used"
} = {}) {
  const codexHome = path.join(toolHomeSource, ".codex");
  await mkdir(codexHome, { mode: 0o700, recursive: true });
  await writeFile(path.join(codexHome, "auth.json"), `${JSON.stringify({
    OPENAI_API_KEY: null,
    auth_mode: "chatgpt",
    tokens: {
      access_token: accessToken,
      account_id: accountId,
      refresh_token: refreshToken
    }
  }, null, 2)}\n`, { mode: 0o600 });
}

async function writeApiKeyAuth(toolHomeSource, apiKey = "sk-test-helper-key") {
  const codexHome = path.join(toolHomeSource, ".codex");
  await mkdir(codexHome, { mode: 0o700, recursive: true });
  await writeFile(path.join(codexHome, "auth.json"), `${JSON.stringify({
    OPENAI_API_KEY: apiKey,
    auth_mode: "apikey",
    tokens: null
  }, null, 2)}\n`, { mode: 0o600 });
}

function socketPathForRuntime(runtimeDir) {
  return path.join(runtimeDir, "app-server.sock");
}

function unixEndpointForRuntime(runtimeDir) {
  return `unix://${socketPathForRuntime(runtimeDir)}`;
}

function terminalEnvHash(terminalEnv = {}) {
  const excludedNames = new Set([
    "DBUS_SESSION_BUS_ADDRESS",
    "DBUS_STARTER_ADDRESS",
    "DBUS_STARTER_BUS_TYPE"
  ]);
  return stableHash(JSON.stringify(Object.entries(terminalEnv)
    .map(([name, value]) => [
      String(name || "").trim(),
      String(value ?? "")
    ])
    .filter(([name, value]) => (
      name &&
      String(value || "") &&
      !excludedNames.has(name)
    ))
    .sort(([left], [right]) => left.localeCompare(right))));
}

function runtimesHash(runtimes = VIBE64_INTERACTIVE_RUNTIME_PACKS) {
  return stableHash(JSON.stringify(runtimes));
}

function executionContextHash({
  project = {},
  session = {},
  userKey = ""
} = {}) {
  return stableHash(JSON.stringify({
    project,
    session,
    userKey: String(userKey || "").trim()
  }));
}

function metadataForRuntime(runtimeDir, {
  authStateSignature = "test-auth-state-signature",
  pid = process.pid,
  processIdentity = null,
  project = {},
  session = {},
  terminalEnv = {},
  toolHomeSource = "",
  userKey = ""
} = {}) {
  const socketPath = socketPathForRuntime(runtimeDir);
  return {
    attachmentHostRoot: codexAttachmentHostRoot({ env: process.env }),
    authStateSignature,
    endpoint: `unix://${socketPath}`,
    executionId: "11111111-1111-4111-8111-111111111112",
    executionContextHash: executionContextHash({
      project,
      session,
      userKey
    }),
    healthz: "",
    historyAdapterBaseUrl: `http://127.0.0.1:23456/${processIdentity?.runtimeToken || "11111111-1111-4111-8111-111111111111"}/v2`,
    logPath: path.join(runtimeDir, "app-server.log"),
    pid,
    processCwd: runtimeDir,
    processIdentity: processIdentity || {
      commandHash: "0123456789ab",
      platform: "linux-proc",
      runtimeToken: "11111111-1111-4111-8111-111111111111",
      startTimeTicks: "1",
      version: 1
    },
    processState: "running",
    provider: CODEX_APP_SERVER_PROVIDER_ID,
    readyz: "",
    runtimeDir,
    runtimesHash: runtimesHash(),
    schemaVersion: CODEX_APP_SERVER_METADATA_SCHEMA_VERSION,
    socketPath,
    startedAt: "2026-06-04T00:00:00.000Z",
    terminalEnvHash: terminalEnvHash(terminalEnv),
    toolHomeSource,
    transport: CODEX_APP_SERVER_TRANSPORT.UNIX
  };
}

async function processIdentityForFixture(pid, runtimeToken, commandHash) {
  const statText = await readFile(`/proc/${pid}/stat`, "utf8");
  const fields = statText.slice(statText.lastIndexOf(")") + 1).trim().split(/\s+/u);
  return {
    commandHash,
    platform: "linux-proc",
    runtimeToken,
    startTimeTicks: fields[19],
    version: 1
  };
}

function codexAppServerCommandRunner(runtimeDir, commandCalls = []) {
  return async (request) => {
    if (request.args.includes("app-server")) {
      writeFileSync(socketPathForRuntime(runtimeDir), "");
      const runtimeToken = request.baseEnv.VIBE64_CODEX_APP_SERVER_RUNTIME_TOKEN;
      writeFileSync(path.join(runtimeDir, "history-adapter.json"), JSON.stringify({
        baseUrl: `http://127.0.0.1:23456/${runtimeToken}/v2`, runtimeToken
      }));
    }
    commandCalls.push(request);
    return {
      execution: {
        ...request.execution,
        id: randomUUID()
      },
      exitCode: 0,
      ok: true,
      output: "",
      pid: 12345,
      processIdentity: {
        commandHash: request.baseEnv.VIBE64_CODEX_APP_SERVER_COMMAND_HASH,
        platform: "linux-proc",
        runtimeToken: request.baseEnv.VIBE64_CODEX_APP_SERVER_RUNTIME_TOKEN,
        startTimeTicks: "12345",
        version: 1
      },
      signal: "",
      stderr: "",
      stdout: "",
      timedOut: false
    };
  };
}

function managedCodexAppServerArgs(call = {}) {
  assert.equal(call.command, "/bin/sh");
  assert.deepEqual(call.args?.slice(0, 4), [
    "-c",
    [
      "umask 0007",
      "unset DBUS_SESSION_BUS_ADDRESS DBUS_STARTER_ADDRESS DBUS_STARTER_BUS_TYPE",
      'exec "$@"'
    ].join("\n"),
    "vibe64-codex-app-server",
    process.execPath
  ]);
  assert.ok(call.args[4].endsWith("/codexAppServerProcess.js"));
  assert.equal(call.args[5], path.dirname(call.logPath));
  assert.equal(call.args[6], MANAGED_CODEX_COMMAND);
  return call.args.slice(7);
}

function assertInteractiveCodexAppServerArgs(args = [], tail = []) {
  assert.deepEqual(args.slice(0, 3), tail.slice(-3));
  args = args.slice(3);
  assert.deepEqual(args.slice(0, 7), [
    "-c",
    'approval_policy="never"',
    "-c",
    'sandbox_mode="danger-full-access"',
    "-c",
    "features.hooks=true",
    "-c"
  ]);
  assert.match(
    args[7],
    /^hooks\.PreToolUse=\[\{matcher="\^Bash\$",hooks=\[\{type="command",command=.*agentSessionCommandHook\.js.*timeout=30\}\]\}\]$/u
  );
  // The read hook (JSKIT's readHookCommand): after each shell command, the session's read log records what it read.
  assert.equal(args[8], "-c");
  assert.match(
    args[9],
    /^hooks\.PostToolUse=\[\{matcher="\^Bash\$",hooks=\[\{type="command",command=.*agentSessionCommandHook\.js codex",timeout=30\}\]\}\]$/u
  );
  assert.deepEqual(args.slice(10), [
    "-c",
    STUDIO_MANAGED_CODEX_NO_UPDATE_CONFIG,
    // JSKIT launches every app-server without Codex's plugin and app syncs,
    // and without starting a shared app-server daemon.
    "-c",
    "features.plugins=false",
    "-c",
    "features.apps=false",
    "-c",
    "features.daemon_auto_start=false",
    ...tail.slice(0, -3)
  ]);
}

/**
 * Proves a stop left no member of a process group running. A member the stop killed stays in the
 * group as a zombie until its parent reaps it: this test process, on a later turn of its event loop,
 * for a child it started itself; init (or the nearest subreaper) for a member whose parent had already
 * exited, which can take over a second on a loaded host. kill(-group, 0) still answers for a zombie,
 * so only a live member shows that the stop failed.
 */
async function assertProcessGroupStopped(processGroupId) {
  assert.equal(
    await processGroupHasLiveMember(processGroupId),
    false,
    `process group ${processGroupId} still has a running member`
  );
}

// A fixture's own hang cap: well under the 10 s a test gets, so a fixture that never starts fails naming what it waited for.
const FIXTURE_START_TIMEOUT_MS = 8000;

function killFixtureGroup(processGroupId) {
  try {
    process.kill(-processGroupId, "SIGKILL");
  } catch (error) {
    if (error.code !== "ESRCH") {
      throw error;
    }
  }
}

// Polls `read` until it answers something other than null, failing at once if the fixture's leader ended first and
// otherwise at the cap.
async function waitForFixtureValue(read, leader, what, timeoutMs = FIXTURE_START_TIMEOUT_MS) {
  const startedAt = Date.now();
  for (;;) {
    const value = await read();
    if (value) {
      return value;
    }
    if (leader.exitCode !== null || leader.signalCode !== null) {
      throw new Error(`The fixture's leader ended (${leader.exitCode ?? leader.signalCode}) before ${what} was known.`);
    }
    if (Date.now() - startedAt >= timeoutMs) {
      throw new Error(`Timed out after ${timeoutMs} ms waiting for ${what}.`);
    }
    await delay(5);
  }
}

async function startOrphanedDetachedProcessGroup(directory) {
  const childPidPath = path.join(directory, "child.pid");
  const script = [
    "const { spawn } = require('node:child_process');",
    "const { writeFileSync } = require('node:fs');",
    "const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000);'], { stdio: 'ignore' });",
    "writeFileSync(process.argv[1], String(child.pid));",
    "child.unref();",
    // The leader ends only when the test closes its stdin, once the test has read its identity: a leader that ended
    // first, on a busy host, would leave no /proc entry to read.
    "process.stdin.resume();",
    "process.stdin.on('end', () => process.exit(0));"
  ].join("\n");
  const runtimeToken = randomUUID();
  const commandHash = randomUUID().replaceAll("-", "").slice(0, 12);
  const leader = spawn(process.execPath, ["-e", script, childPidPath], {
    detached: true,
    env: {
      ...process.env,
      VIBE64_CODEX_APP_SERVER_COMMAND_HASH: commandHash,
      VIBE64_CODEX_APP_SERVER_RUNTIME_TOKEN: runtimeToken
    },
    stdio: ["pipe", "ignore", "ignore"]
  });
  // Listening from the start: an exit while the test reads the leader's identity is still seen.
  const leaderExited = new Promise((resolve, reject) => {
    leader.once("error", reject);
    leader.once("exit", resolve);
  });
  const processGroupId = leader.pid;
  let processIdentity = null;
  try {
    processIdentity = await processIdentityForFixture(
      processGroupId,
      runtimeToken,
      commandHash
    );
  } finally {
    leader.stdin.end();
    await leaderExited;
  }
  return {
    childPid: Number(await readFile(childPidPath, "utf8")),
    processGroupId,
    processIdentity
  };
}

async function startDetachedProcessGroupWithTransientUnmarkedMember(directory) {
  const readyPath = path.join(directory, "transient-member.ready");
  const script = [
    "const { spawn } = require('node:child_process');",
    "const { renameSync, writeFileSync } = require('node:fs');",
    "const exact = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000);'], { stdio: 'ignore' });",
    "const unmarkedEnv = { ...process.env };",
    "delete unmarkedEnv.VIBE64_CODEX_APP_SERVER_COMMAND_HASH;",
    "delete unmarkedEnv.VIBE64_CODEX_APP_SERVER_RUNTIME_TOKEN;",
    // An unmarked member that stays until the test ends it, once the stop has seen it: its life no longer races the
    // stop's start, which a busy host delays. The test's cleanup stops the whole group if it never gets that far.
    "const transient = spawn('sleep', ['3600'], { env: unmarkedEnv, stdio: 'ignore' });",
    "writeFileSync(process.argv[1] + '.tmp', JSON.stringify({ exactPid: exact.pid, transientPid: transient.pid }));",
    "renameSync(process.argv[1] + '.tmp', process.argv[1]);",
    "setInterval(() => {}, 1000);"
  ].join("\n");
  const runtimeToken = randomUUID();
  const commandHash = randomUUID().replaceAll("-", "").slice(0, 12);
  const leader = spawn(process.execPath, ["-e", script, readyPath], {
    detached: true,
    env: {
      ...process.env,
      VIBE64_CODEX_APP_SERVER_COMMAND_HASH: commandHash,
      VIBE64_CODEX_APP_SERVER_RUNTIME_TOKEN: runtimeToken
    },
    stdio: "ignore"
  });
  leader.unref();
  // A fixture that fails after its leader started must not leave the group (its `sleep 3600` and node loops) running:
  // the caller's cleanup only starts once this returns.
  try {
    // The leader writes its members' pids (whole, by a rename) once it has started them, however long its own node
    // start takes; the wait ends at once if the leader ends first, and otherwise at a cap that names what it waited
    // for.
    const members = await waitForFixtureValue(
      async () => JSON.parse(await readFile(readyPath, "utf8").catch(() => "null")),
      leader,
      "the leader's member pids"
    );
    return {
      ...members,
      processGroupId: leader.pid,
      processIdentity: await processIdentityForFixture(
        leader.pid,
        runtimeToken,
        commandHash
      )
    };
  } catch (error) {
    killFixtureGroup(leader.pid);
    throw error;
  }
}

async function startDetachedProcessWithDetachedCommand(directory) {
  const commandPidPath = path.join(directory, "command.pid");
  const script = [
    "const { spawn } = require('node:child_process');",
    "const { writeFileSync } = require('node:fs');",
    "const command = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000);'], { detached: true, stdio: 'ignore' });",
    "writeFileSync(process.argv[1], String(command.pid));",
    "command.unref();",
    "setInterval(() => {}, 1000);"
  ].join("\n");
  const runtimeToken = randomUUID();
  const commandHash = randomUUID().replaceAll("-", "").slice(0, 12);
  const leader = spawn(process.execPath, ["-e", script, commandPidPath], {
    detached: true,
    env: {
      ...process.env,
      VIBE64_CODEX_APP_SERVER_COMMAND_HASH: commandHash,
      VIBE64_CODEX_APP_SERVER_RUNTIME_TOKEN: runtimeToken
    },
    stdio: "ignore"
  });
  leader.unref();
  try {
    const processIdentity = await processIdentityForFixture(
      leader.pid,
      runtimeToken,
      commandHash
    );
    // The leader writes the command's PID immediately after spawning it; a busy host can take longer than a second to
    // start the node process that does it.
    const commandPid = await waitForFixtureValue(
      async () => {
        const pid = Number(await readFile(commandPidPath, "utf8").catch(() => 0));
        return pid > 0 ? pid : null;
      },
      leader,
      "the detached command's pid"
    );
    return {
      commandPid,
      processGroupId: leader.pid,
      processIdentity
    };
  } catch (error) {
    killFixtureGroup(leader.pid);
    throw error;
  }
}

class FakeWebSocket {
  static instances = [];

  constructor(url, options = {}) {
    this.closed = false;
    this.listeners = new Map();
    this.options = options;
    this.sent = [];
    this.url = url;
    FakeWebSocket.instances.push(this);
  }

  addEventListener(eventName, listener) {
    const listeners = this.listeners.get(eventName) || [];
    listeners.push(listener);
    this.listeners.set(eventName, listeners);
  }

  removeEventListener(eventName, listener) {
    const listeners = this.listeners.get(eventName) || [];
    this.listeners.set(eventName, listeners.filter((entry) => entry !== listener));
  }

  emit(eventName, event = {}) {
    for (const listener of this.listeners.get(eventName) || []) {
      listener(event);
    }
  }

  send(payload) {
    this.sent.push(JSON.parse(payload));
  }

  close() {
    this.closed = true;
    this.emit("close");
  }
}

class ResponsiveFakeWebSocket extends FakeWebSocket {
  constructor(...args) {
    super(...args);
    queueMicrotask(() => this.emit("open"));
  }

  send(payload) {
    super.send(payload);
    const message = this.sent.at(-1);
    if (message?.id && message.method === "initialize") {
      queueMicrotask(() => this.emit("message", {
        data: JSON.stringify({
          id: message.id,
          result: {
            platformOs: "linux",
            userAgent: "  vibe64/0.149.0 (unit test)  "
          }
        })
      }));
    }
  }
}

test("codex provider preserves observers across connection replacement and rejects old socket output", async () => {
  const provider = createCodexAppServerAgentProvider({ WebSocketImpl: ResponsiveFakeWebSocket });
  const runtime = { endpoint: "ws://localhost:9999" };
  provider.ensureRuntime = async () => {
    provider.runtime = runtime;
    return runtime;
  };
  const received = [];
  try {
    await provider.connect();
    const firstSocket = FakeWebSocket.instances.at(-1);
    const unsubscribe = provider.subscribe((event) => received.push(event.params.text));
    const emit = (socket, text) => socket.emit("message", {
      data: JSON.stringify({ method: "item/completed", params: { text } })
    });
    emit(firstSocket, "before reconnect");
    // Deliberate replacement follows the owner's stop policy; it is not a
    // license to reconnect automatically after an unexpected observation loss.
    provider.client.close();
    await provider.connect();
    const replacementSocket = FakeWebSocket.instances.at(-1);
    assert.notEqual(firstSocket, replacementSocket);
    emit(replacementSocket, "after reconnect");
    emit(firstSocket, "obsolete socket");
    unsubscribe();
    emit(replacementSocket, "after unsubscribe");
    assert.deepEqual(received, ["before reconnect", "after reconnect"]);
  } finally {
    provider.close();
  }
});

class HelperResponsiveFakeWebSocket extends ResponsiveFakeWebSocket {
  send(payload) {
    super.send(payload);
    const message = this.sent.at(-1);
    if (message?.id && message.method === "account/login/start") {
      queueMicrotask(() => this.emit("message", {
        data: JSON.stringify({
          id: message.id,
          result: {
            type: message.params?.type
          }
        })
      }));
    }
    if (message?.id && message.method === "account/read") {
      const login = this.sent.find((entry) => entry.method === "account/login/start");
      queueMicrotask(() => this.emit("message", {
        data: JSON.stringify({
          id: message.id,
          result: {
            account: {
              type: login?.params?.type === "apiKey" ? "apiKey" : "chatgpt"
            },
            requiresOpenaiAuth: true
          }
        })
      }));
    }
  }
}

class OversizedServerInfoFakeWebSocket extends FakeWebSocket {
  constructor(...args) {
    super(...args);
    queueMicrotask(() => this.emit("open"));
  }

  send(payload) {
    super.send(payload);
    const message = this.sent.at(-1);
    if (message?.id && message.method === "initialize") {
      queueMicrotask(() => this.emit("message", {
        data: JSON.stringify({
          id: message.id,
          result: {
            userAgent: `vibe64/0.149.0 ${"x".repeat(1024)}`
          }
        })
      }));
    }
  }
}

class UnresponsiveFakeWebSocket extends FakeWebSocket {
  constructor(...args) {
    super(...args);
    queueMicrotask(() => this.emit("error", new Error("unresponsive")));
  }
}

class HelperLoginErrorFakeWebSocket extends ResponsiveFakeWebSocket {
  send(payload) {
    super.send(payload);
    const message = this.sent.at(-1);
    if (message?.id && message.method === "account/login/start") {
      queueMicrotask(() => this.emit("message", {
        data: JSON.stringify({
          error: {
            code: -32000,
            message: "login rejected with secret-token"
          },
          id: message.id
        })
      }));
    }
  }
}

class FirstErrorThenResponsiveFakeWebSocket extends FakeWebSocket {
  static constructorCount = 0;

  constructor(...args) {
    super(...args);
    this.shouldFail = FirstErrorThenResponsiveFakeWebSocket.constructorCount < 2;
    FirstErrorThenResponsiveFakeWebSocket.constructorCount += 1;
    queueMicrotask(() => {
      if (this.shouldFail) {
        this.emit("error", new Error("unresponsive"));
        return;
      }
      this.emit("open");
    });
  }

  send(payload) {
    super.send(payload);
    const message = this.sent.at(-1);
    if (!this.shouldFail && message?.id && message.method === "initialize") {
      queueMicrotask(() => this.emit("message", {
        data: JSON.stringify({
          id: message.id,
          result: {
            platformOs: "linux"
          }
        })
      }));
    }
  }
}

class SlowInitializeFakeWebSocket extends FakeWebSocket {
  constructor(...args) {
    super(...args);
    queueMicrotask(() => this.emit("open"));
  }
}

class InitializeErrorFakeWebSocket extends FakeWebSocket {
  constructor(...args) {
    super(...args);
    queueMicrotask(() => this.emit("open"));
  }

  send(payload) {
    super.send(payload);
    const message = this.sent.at(-1);
    if (message?.id && message.method === "initialize") {
      queueMicrotask(() => this.emit("message", {
        data: JSON.stringify({
          error: {
            code: -32000,
            message: "initialize failed"
          },
          id: message.id
        })
      }));
    }
  }
}

async function completeInitialize(socket) {
  socket.emit("open");
  await waitForCondition(() => socket.sent.length >= 1, "Codex app-server initialize was not sent.");
  const initializeRequest = socket.sent.find((entry) => entry.method === "initialize" && entry.id);
  assert.ok(initializeRequest);
  socket.emit("message", {
    data: JSON.stringify({
      id: initializeRequest.id,
      result: {
        platformOs: "linux"
      }
    })
  });
}

test("codex provider runtime base uses explicit Vibe64 runtime directory", () => {
  assert.equal(
    codexAppServerRuntimeBaseDir({
      env: {
        VIBE64_AGENT_RUNTIME_DIR: "/tmp/vibe64-agent-runtime"
      }
    }),
    "/tmp/vibe64-agent-runtime"
  );
});

test("codex provider runtime base uses the env's XDG runtime directory", () => {
  assert.equal(
    codexAppServerRuntimeBaseDir({
      env: {
        XDG_RUNTIME_DIR: "/run/user/1000"
      }
    }),
    "/run/user/1000/vibe64/agent-providers"
  );
});

test("codex provider scopes default runtime directory by target root", () => {
  const runtimeRoot = "/tmp/vibe64-agent-runtime";
  const first = codexAppServerRuntimeDir({
    runtimeRoot,
    targetRoot: "/home/workspace/vibe64/shop",
    workdir: "/home/workspace/.local/share/vibe64-local-editor/state/projects/shop-test/sessions/active/one/source"
  });
  const second = codexAppServerRuntimeDir({
    runtimeRoot,
    targetRoot: "/home/workspace/vibe64/books",
    workdir: "/home/workspace/.local/share/vibe64-local-editor/state/projects/books-test/sessions/active/one/source"
  });

  assert.match(first, /^\/tmp\/vibe64-agent-runtime\/codex-app-server-[a-f0-9]{12}$/u);
  assert.match(second, /^\/tmp\/vibe64-agent-runtime\/codex-app-server-[a-f0-9]{12}$/u);
  assert.notEqual(first, second);
});

test("codex provider scopes app-server runtime directories by runtime instance", () => {
  const runtimeRoot = "/tmp/vibe64-agent-runtime";
  const targetRoot = "/home/workspace/vibe64/shop";
  const workdir = "/home/workspace/.local/share/vibe64-local-editor/state/projects/shop-test/sessions/active/one/source";
  const first = codexAppServerRuntimeDir({
    runtimeRoot,
    runtimeInstanceId: "session-one",
    targetRoot,
    workdir
  });
  const firstAgain = codexAppServerRuntimeDir({
    runtimeRoot,
    runtimeInstanceId: "session-one",
    targetRoot,
    workdir
  });
  const second = codexAppServerRuntimeDir({
    runtimeRoot,
    runtimeInstanceId: "session-two",
    targetRoot,
    workdir
  });

  assert.match(first, /^\/tmp\/vibe64-agent-runtime\/codex-app-server-[a-f0-9]{12}$/u);
  assert.equal(firstAgain, first);
  assert.notEqual(second, first);
});

test("codex provider scopes runtime directories by explicit runtime namespace", async () => {
  const runtimeRoot = "/tmp/vibe64-agent-runtime";
  const targetRoot = "/home/workspace/vibe64/shop";
  const workdir = "/home/workspace/.local/share/vibe64-local-editor/state/projects/shop-test/sessions/active/one/source";
  await assert.rejects(
    () => withRuntimeNamespace("", () => codexAppServerRuntimeDir({
      runtimeRoot,
      targetRoot,
      workdir
    })),
    /VIBE64_RUNTIME_NAMESPACE is required/u
  );
  const namespaceADir = await withRuntimeNamespace("namespace-a", () => codexAppServerRuntimeDir({
    runtimeRoot,
    targetRoot,
    workdir
  }));
  const namespaceBDir = await withRuntimeNamespace("namespace-b", () => codexAppServerRuntimeDir({
    runtimeRoot,
    targetRoot,
    workdir
  }));

  assert.match(namespaceADir, /^\/tmp\/vibe64-agent-runtime\/codex-app-server-[a-f0-9]{12}$/u);
  assert.match(namespaceBDir, /^\/tmp\/vibe64-agent-runtime\/codex-app-server-[a-f0-9]{12}$/u);
  assert.notEqual(namespaceBDir, namespaceADir);
});

test("scope-free Codex runtimes share within a namespace and isolate separate applications", async () => {
  const runtimeRoot = "/tmp/vibe64-agent-runtime";
  const first = await withRuntimeNamespace("example-first", () => codexAppServerRuntimeDir({
    runtimeRoot, session: { sessionId: "first-conversation" }
  }));
  const sameApplication = await withRuntimeNamespace("example-first", () => codexAppServerRuntimeDir({
    runtimeRoot, session: { sessionId: "second-conversation" }
  }));
  const otherApplication = await withRuntimeNamespace("example-second", () => codexAppServerRuntimeDir({ runtimeRoot }));
  const legacy = await withRuntimeNamespace("", () => codexAppServerRuntimeDir({ runtimeRoot }));

  assert.match(first, /^\/tmp\/vibe64-agent-runtime\/codex-app-server-[a-f0-9]{12}$/u);
  assert.equal(sameApplication, first, "conversations retain one shared application runtime");
  assert.notEqual(otherApplication, first, "another application cannot replace this runtime");
  assert.equal(legacy, "/tmp/vibe64-agent-runtime/codex-app-server");
});

test("codex provider fallback runtime base stays outside the target root when XDG runtime is unavailable", () => {
  assert.equal(
    codexAppServerRuntimeBaseDir({
      env: {
        XDG_RUNTIME_DIR: ""
      }
    }),
    path.join(os.homedir(), ".cache", "vibe64", "agent-providers")
  );
});

test("codex provider runtime base falls back only to this account's own folder in the temporary folder, never one another account could make first", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "v64r-"));
  t.after(() => rm(root, { force: true, recursive: true }));
  t.mock.method(os, "homedir", () => "");
  const temporaryFolder = process.env.TMPDIR;
  t.after(() => {
    if (temporaryFolder === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = temporaryFolder;
  });
  const own = path.join(root, `vibe64-${process.getuid()}`);
  const base = () => codexAppServerRuntimeBaseDir({ env: { XDG_RUNTIME_DIR: "" } });

  // Another account made the name first, as a link to a folder of its choosing.
  process.env.TMPDIR = root;
  await mkdir(path.join(root, "elsewhere"));
  await symlink(path.join(root, "elsewhere"), own);
  assert.throws(base, { code: "vibe64_agent_runtime_dir_unsafe" }, "a link in its place is refused");
  await rm(own);
  assert.equal(base(), path.join(own, "agent-providers"));
  assert.equal((await lstat(own)).mode & 0o777, 0o700, "made this account's alone");
  assert.equal(base(), path.join(own, "agent-providers"), "and used again as it is");
  await chmod(own, 0o777);
  assert.equal(base(), path.join(own, "agent-providers"));
  assert.equal((await lstat(own)).mode & 0o777, 0o700, "one of this account's that others could enter is made its alone");
});

test("codex provider reports Unix socket paths that are too long for the OS", async () => {
  await withTemporaryDirectory(async (root) => {
    await assert.rejects(
      () => startCodexAppServerProcess({
        authStateSignature: "test-auth-state-signature",
        readyTimeoutMs: 10,
        runtimeDir: path.join(
          root,
          "socket-path-that-is-far-too-long-for-a-unix-domain-socket",
          "nested-runtime-dir-that-keeps-going",
          "codex-app-server-123456789abc"
        ),
        commandRunner() {
          throw new Error("command runner must not be called for an unsupported socket path");
        },
        WebSocketImpl: ResponsiveFakeWebSocket
      }),
      /Unix socket path is too long/u
    );
  });
});

test("codex provider reuses a live app-server runtime from Vibe64 metadata", async () => {
  await withTemporaryDirectory(async (runtimeDir) => {
    const metadata = metadataForRuntime(runtimeDir);
    await writeFile(metadata.socketPath, "");
    await writeMetadata(runtimeDir, metadata);
    const runtime = await ensureCodexAppServerRuntime({
      authStateSignature: metadata.authStateSignature,
      processGroupIsAlive: () => true,
      runtimeDir,
      commandRunner() {
        throw new Error("command runner must not be called when metadata is live");
      },
      WebSocketImpl: ResponsiveFakeWebSocket
    });

    assert.equal(runtime.reused, true);
    assert.equal(runtime.endpoint, metadata.endpoint);
    assert.equal(runtime.provider, CODEX_APP_SERVER_PROVIDER_ID);
    assert.equal(runtime.transport, CODEX_APP_SERVER_TRANSPORT.UNIX);
  });
});

test("an older live history adapter is incompatible without changing its process identity or metadata schema", async () => {
  await withTemporaryDirectory(async (runtimeDir) => {
    const metadata = metadataForRuntime(runtimeDir);
    await writeFile(metadata.socketPath, "");
    const options = { authStateSignature: metadata.authStateSignature, processGroupIsAlive: () => true,
      WebSocketImpl: ResponsiveFakeWebSocket };
    assert.equal(await codexAppServerMetadataIsLive(metadata, options), true);
    const older = { ...metadata, historyAdapterBaseUrl: metadata.historyAdapterBaseUrl.replace(/\/v2$/u, "") };
    assert.equal(await codexAppServerMetadataIsLive(older, options), false);
    assert.deepEqual(older.processIdentity, metadata.processIdentity);
    assert.equal(older.schemaVersion, metadata.schemaVersion);
  });
});

test("separate Codex session providers await one startup beyond the runtime lock timeout", async () => {
  await withTemporaryDirectory(async (runtimeDir) => {
    const entered = Promise.withResolvers();
    const release = Promise.withResolvers();
    const calls = [];
    const runCommand = codexAppServerCommandRunner(runtimeDir, calls);
    const options = {
      authStateSignature: "test-auth-state-signature",
      env: process.env,
      async commandRunner(request) {
        entered.resolve();
        await release.promise;
        return runCommand(request);
      },
      processGroupIsAlive: () => true,
      runtimeDir,
      timeoutMs: 1,
      WebSocketImpl: ResponsiveFakeWebSocket
    };
    const first = createCodexAppServerAgentProvider(options);
    const second = createCodexAppServerAgentProvider({ ...options });
    const starting = first.ensureRuntime();
    await entered.promise;
    const waiting = second.ensureRuntime();
    const results = Promise.allSettled([starting, waiting]);
    try {
      // A separate lock waiter would time out on its first 100ms polling cycle.
      // jskit-test: fixed-wait - the window, past a lock waiter's first 100 ms poll, in which the second provider must not time out: JSKIT assistant-core's ensureCodexAppServerRuntime (codexRuntime.js) lets a provider that finds this process already preparing the runtime join that preparation (codexAppServerRuntimePreparations) and says nothing when it does, where a separate lock waiter would poll acquireRuntimeLock every 100 ms; only an event for the join would let a test wait for it
      await delay(250);
    } finally {
      release.resolve();
    }
    const settled = await results;
    assert.deepEqual(settled.map(({ status }) => status), ["fulfilled", "fulfilled"]);
    assert.equal(calls.length, 1);
    assert.equal(first.runtime.executionId, second.runtime.executionId);
    assert.equal(first.runtime.reused, false);
    assert.equal(second.runtime.reused, true);
  });
});

test("shared startup waiters still validate their own runtime configuration", async () => {
  await withTemporaryDirectory(async (runtimeDir) => {
    const entered = Promise.withResolvers();
    const release = Promise.withResolvers();
    const calls = [];
    const runCommand = codexAppServerCommandRunner(runtimeDir, calls);
    const options = {
      authStateSignature: "test-auth-state-signature",
      env: process.env,
      async commandRunner(request) {
        entered.resolve();
        await release.promise;
        return { ...await runCommand(request), pid: 99999999 };
      },
      processGroupIsAlive: () => true,
      runtimeDir,
      WebSocketImpl: ResponsiveFakeWebSocket
    };
    const starting = ensureCodexAppServerRuntime(options);
    await entered.promise;
    const terminalEnv = { TEST_RUNTIME_SETTING: "changed" };
    const waiting = ensureCodexAppServerRuntime({ ...options, terminalEnv });
    release.resolve();
    const [first, second] = await Promise.all([starting, waiting]);
    assert.equal(calls.length, 2);
    assert.equal(first.terminalEnvHash, terminalEnvHash({}));
    assert.equal(second.terminalEnvHash, terminalEnvHash(terminalEnv));
    assert.notEqual(first.executionId, second.executionId);
  });
});

test("a runtime lock held outside shared startup is retryable and does not poison later acquisition", async () => {
  await withTemporaryDirectory(async (runtimeDir) => {
    const lockDir = path.join(runtimeDir, "runtime.lock");
    await mkdir(lockDir);
    await writeFile(path.join(lockDir, "owner.json"), JSON.stringify({
      createdAt: new Date().toISOString(),
      pid: process.pid
    }));
    const calls = [];
    const options = {
      authStateSignature: "test-auth-state-signature",
      commandRunner: codexAppServerCommandRunner(runtimeDir, calls),
      runtimeDir,
      timeoutMs: 1,
      WebSocketImpl: ResponsiveFakeWebSocket
    };
    const results = await Promise.allSettled([
      ensureCodexAppServerRuntime(options),
      ensureCodexAppServerRuntime(options)
    ]);
    for (const result of results) {
      assert.equal(result.status, "rejected");
      assert.equal(result.reason.code, CODEX_APP_SERVER_RUNTIME_BUSY_CODE);
      assert.equal(result.reason.retryable, true);
      assert.match(result.reason.message, /still reconnecting/);
    }
    assert.equal(results[0].reason, results[1].reason);
    assert.equal(calls.length, 0);
    assert.equal(JSON.parse(await readFile(path.join(lockDir, "owner.json"))).pid, process.pid);
    await rm(lockDir, { recursive: true });
    assert.equal((await ensureCodexAppServerRuntime(options)).reused, false);
    assert.equal(calls.length, 1);
  });
});

test("codex provider replaces a live runtime when the Codex tool home changes", async () => {
  await withTemporaryDirectory(async (runtimeDir) => {
    const oldToolHomeSource = path.join(runtimeDir, "homes", "old-owner");
    const newToolHomeSource = path.join(runtimeDir, "homes", "owner");
    await mkdir(oldToolHomeSource, {
      recursive: true
    });
    await mkdir(newToolHomeSource, {
      recursive: true
    });
    const metadata = metadataForRuntime(runtimeDir, {
      pid: 99999999,
      toolHomeSource: oldToolHomeSource
    });
    await writeFile(metadata.socketPath, "");
    await writeMetadata(runtimeDir, metadata);
    const commandCalls = [];

    const runtime = await ensureCodexAppServerRuntime({
      authStateSignature: metadata.authStateSignature,
      readyTimeoutMs: 2000,
      runtimeDir,
      commandRunner: codexAppServerCommandRunner(runtimeDir, commandCalls),
      toolHomeSource: newToolHomeSource,
      WebSocketImpl: ResponsiveFakeWebSocket
    });

    assert.equal(runtime.reused, false);
    assert.equal(runtime.toolHomeSource, newToolHomeSource);
    assert.equal(commandCalls.length, 1);
    assert.equal(commandCalls[0].credentialHome.home, newToolHomeSource);
    assert.equal(Object.hasOwn(commandCalls[0].env || {}, "NPM_CONFIG_PREFIX"), false);
  });
});

test("codex provider replaces a live runtime when the terminal environment changes", async () => {
  await withTemporaryDirectory(async (runtimeDir) => {
    const oldTerminalEnv = {
      DB_HOST: "old-mariadb",
      DB_PASSWORD: "old-password"
    };
    const newTerminalEnv = {
      DB_HOST: "new-mariadb",
      DB_PASSWORD: "new-password"
    };
    const metadata = metadataForRuntime(runtimeDir, {
      pid: 99999999,
      terminalEnv: oldTerminalEnv
    });
    await writeFile(metadata.socketPath, "");
    await writeMetadata(runtimeDir, metadata);
    const commandCalls = [];

    const runtime = await ensureCodexAppServerRuntime({
      authStateSignature: metadata.authStateSignature,
      readyTimeoutMs: 2000,
      runtimeDir,
      commandRunner: codexAppServerCommandRunner(runtimeDir, commandCalls),
      terminalEnv: newTerminalEnv,
      WebSocketImpl: ResponsiveFakeWebSocket
    });

    assert.equal(runtime.reused, false);
    assert.equal(runtime.terminalEnvHash, terminalEnvHash(newTerminalEnv));
    assert.equal(commandCalls.length, 1);
    assert.equal(commandCalls[0].baseEnv.DB_HOST, "new-mariadb");
    assert.equal(commandCalls[0].baseEnv.DB_PASSWORD, "new-password");
  });
});

test("codex provider replaces a live runtime when the execution context changes", async () => {
  await withTemporaryDirectory(async (runtimeDir) => {
    const oldProject = {
      workspace: "old-workspace"
    };
    const oldSession = {
      metadata: {
        session_git_command_actor_user_key: "old-user"
      },
      sessionId: "old-session"
    };
    const newProject = {
      workspace: "northwind"
    };
    const newSession = {
      metadata: {
        session_git_command_actor_user_key: "kim"
      },
      sessionId: "session-1"
    };
    const metadata = metadataForRuntime(runtimeDir, {
      pid: 99999999,
      project: oldProject,
      session: oldSession,
      userKey: "old-user"
    });
    await writeFile(metadata.socketPath, "");
    await writeMetadata(runtimeDir, metadata);
    const commandCalls = [];

    const runtime = await ensureCodexAppServerRuntime({
      authStateSignature: metadata.authStateSignature,
      commandRunner: codexAppServerCommandRunner(runtimeDir, commandCalls),
      project: newProject,
      readyTimeoutMs: 2000,
      runtimeDir,
      session: newSession,
      userKey: "kim",
      WebSocketImpl: ResponsiveFakeWebSocket
    });

    assert.equal(runtime.reused, false);
    assert.equal(runtime.executionContextHash, executionContextHash({
      project: newProject,
      session: newSession,
      userKey: "kim"
    }));
    assert.equal(commandCalls.length, 1);
    assert.deepEqual(commandCalls[0].project, newProject);
    assert.deepEqual(commandCalls[0].session, newSession);
    assert.equal(commandCalls[0].userKey, "kim");
  });
});

test("codex provider replaces a runtime whose socket exists but does not answer", async () => {
  await withTemporaryDirectory(async (runtimeDir) => {
    FirstErrorThenResponsiveFakeWebSocket.constructorCount = 0;
    const metadata = metadataForRuntime(runtimeDir);
    await writeFile(metadata.socketPath, "");
    await writeMetadata(runtimeDir, metadata);
    const commandCalls = [];
    const runtime = await ensureCodexAppServerRuntime({
      authStateSignature: metadata.authStateSignature,
      processGroupIsAlive: () => true,
      readyTimeoutMs: 2000,
      runtimeDir,
      commandRunner: codexAppServerCommandRunner(runtimeDir, commandCalls),
      WebSocketImpl: FirstErrorThenResponsiveFakeWebSocket
    });

    assert.equal(runtime.reused, false);
    assert.equal(commandCalls.length, 1);
    assert.equal(commandCalls[0].command, "/bin/sh");
    assert.equal(commandCalls[0].execution.label, "Codex assistant (agent-turn)");
    assert.equal(commandCalls[0].execution.aiPurpose, "agent-turn");
    assertInteractiveCodexAppServerArgs(
      managedCodexAppServerArgs(commandCalls[0]),
      ["app-server", "--listen", unixEndpointForRuntime(runtimeDir)]
    );
    assert.equal(FirstErrorThenResponsiveFakeWebSocket.constructorCount, 3);
  });
});

test("codex provider preserves a live-looking runtime when liveness probe times out", async () => {
  await withTemporaryDirectory(async (runtimeDir) => {
    const metadata = metadataForRuntime(runtimeDir);
    await writeFile(metadata.socketPath, "");
    await writeMetadata(runtimeDir, metadata);

    const runtime = await ensureCodexAppServerRuntime({
      authStateSignature: metadata.authStateSignature,
      livenessTimeoutMs: 10,
      processGroupIsAlive: () => true,
      runtimeDir,
      commandRunner() {
        throw new Error("command runner must not be called for a suspect app-server runtime");
      },
      WebSocketImpl: SlowInitializeFakeWebSocket
    });

    assert.equal(runtime.reused, true);
    assert.equal(runtime.runtimeStatus, "suspect");
    assert.equal(runtime.endpoint, metadata.endpoint);
  });
});

test("codex provider reuses an owned runtime while its process identity is still settling", async () => {
  await withTemporaryDirectory(async (runtimeDir) => {
    const metadata = metadataForRuntime(runtimeDir);
    await writeMetadata(runtimeDir, metadata);

    const runtime = await ensureCodexAppServerRuntime({
      authStateSignature: metadata.authStateSignature,
      processIdentityInspector: async () => ({
        processGroupIds: [metadata.pid],
        status: "ambiguous"
      }),
      runtimeDir,
      commandRunner() {
        throw new Error("command runner must not replace an owned app-server whose identity is settling");
      },
      WebSocketImpl: ResponsiveFakeWebSocket
    });

    assert.equal(runtime.reused, true);
    assert.equal(runtime.runtimeStatus, "suspect");
    assert.equal(runtime.executionId, metadata.executionId);
  });
});

// The runtime one managed start gives: the command runner is the test's own, so nothing real starts, and each test below
// owns its own folder and start. What its tests check about the run call needs only this.
async function startManagedAppServerFixture(runtimeDir) {
  const targetRoot = path.join(runtimeDir, "target");
  const toolHomeSource = path.join(runtimeDir, "homes", "owner");
  const workdir = path.join(targetRoot, ".vibe64", "sessions", "active", "session-1", "source");
  const gitCommandWrapperHostDir = path.join(codexAttachmentHostRoot({ env: process.env }), "codex-git-command", "test-runtime");
  const project = {
    workspace: "northwind"
  };
  const session = {
    metadata: {
      session_git_command_actor_user_key: "kim"
    },
    sessionId: "session-1",
    targetRoot
  };
  const terminalEnv = {
    DBUS_SESSION_BUS_ADDRESS: "unix:path=/run/user/1000/bus",
    DBUS_STARTER_ADDRESS: "unix:path=/run/user/1000/bus",
    DBUS_STARTER_BUS_TYPE: "session",
    VIBE64_CODEX_GIT_COMMAND_WRAPPER_DIR: gitCommandWrapperHostDir,
    DB_CLIENT: "mysql2",
    DB_HOST: "127.0.0.1",
    DB_NAME: "codex_app_server_db",
    DB_PASSWORD: "test-root-password",
    DB_PORT: "24712",
    DB_USER: "vibe64_dev_app",
    PLAYWRIGHT_BROWSERS_PATH: "/tmp/wrong-codex-app-server-playwright",
    VIBE64_WORKSPACE: "northwind"
  };
  await mkdir(workdir, {
    recursive: true
  });
  await mkdir(toolHomeSource, {
    recursive: true
  });
  const commandCalls = [];
  const runtime = await ensureCodexAppServerRuntime({
    authStateSignature: "test-auth-state-signature",
    env: {
      ...process.env,
      DBUS_SESSION_BUS_ADDRESS: "unix:path=/run/user/1000/inherited-bus",
      DBUS_STARTER_ADDRESS: "unix:path=/run/user/1000/inherited-bus",
      DBUS_STARTER_BUS_TYPE: "session"
    },
    readyTimeoutMs: 2000,
    runtimeDir,
    commandRunner: codexAppServerCommandRunner(runtimeDir, commandCalls),
    project,
    session,
    targetRoot,
    terminalEnv,
    toolHomeSource,
    userKey: "kim",
    WebSocketImpl: ResponsiveFakeWebSocket,
    workdir
  });

  return {
    commandCalls,
    gitCommandWrapperHostDir,
    project,
    runCall: commandCalls[0],
    runtime,
    session,
    targetRoot,
    terminalEnv,
    toolHomeSource,
    workdir
  };
}

test("codex provider starts one app-server and stores reusable runtime metadata", async () => {
  await withTemporaryDirectory(async (runtimeDir) => {
    const { commandCalls, gitCommandWrapperHostDir, project, runCall, runtime, session, terminalEnv, toolHomeSource, workdir } =
      await startManagedAppServerFixture(runtimeDir);
    assert.equal(runtime.reused, false);
    assert.equal(runtime.endpoint, unixEndpointForRuntime(runtimeDir));
    assert.equal(commandCalls.length, 1);
    assert.equal(runCall.mode, "detached");
    assert.equal(runCall.purpose, "codex");
    assert.equal(runCall.command, "/bin/sh");
    assertInteractiveCodexAppServerArgs(
      managedCodexAppServerArgs(runCall),
      [
        "-c",
        `projects={${JSON.stringify(workdir)}={trust_level="trusted"}}`,
        "app-server",
        "--listen",
        unixEndpointForRuntime(runtimeDir)
      ]
    );
    assert.equal(runCall.cwd, workdir);
    assert.equal(runCall.logPath, path.join(runtimeDir, "app-server.log"));
    assert.equal(runCall.inheritProcessEnv, false);
    assert.equal(runCall.credentialHome.home, toolHomeSource);
    assert.equal(Object.hasOwn(runCall.env || {}, "NPM_CONFIG_PREFIX"), false);
    assert.equal(runCall.baseEnv.DB_HOST, "127.0.0.1");
    assert.equal(runCall.baseEnv.DB_NAME, "codex_app_server_db");
    assert.equal(runCall.baseEnv.DB_PASSWORD, "test-root-password");
    assert.equal(runCall.baseEnv.VIBE64_WORKSPACE, "northwind");
    assert.equal(Object.hasOwn(runCall.baseEnv, "DBUS_SESSION_BUS_ADDRESS"), false);
    assert.equal(Object.hasOwn(runCall.baseEnv, "DBUS_STARTER_ADDRESS"), false);
    assert.equal(Object.hasOwn(runCall.baseEnv, "DBUS_STARTER_BUS_TYPE"), false);
    assert.deepEqual(runCall.project, project);
    assert.deepEqual(runCall.session, session);
    assert.equal(runCall.userKey, "kim");
    assert.ok(runCall.runtimes.includes("mariadb"));
    assert.ok(runCall.runtimes.includes("playwright"));
    assert.deepEqual(runCall.shimDirs, [
      gitCommandWrapperHostDir,
      genesisCommandShimDirectory()
    ]);
    const stored = JSON.parse(await readFile(path.join(runtimeDir, "runtime.json"), "utf8"));
    assert.equal(stored.attachmentHostRoot, codexAttachmentHostRoot({ env: process.env }));
    assert.equal(stored.authStateSignature, "test-auth-state-signature");
    assert.equal(stored.executionContextHash, executionContextHash({
      project,
      session,
      userKey: "kim"
    }));
    assert.equal(stored.processCwd, workdir);
    assert.equal(stored.endpoint, unixEndpointForRuntime(runtimeDir));
    assert.equal(stored.provider, CODEX_APP_SERVER_PROVIDER_ID);
    assert.equal(stored.runtimesHash, runtimesHash(runCall.runtimes));
    assert.equal(stored.terminalEnvHash, terminalEnvHash(terminalEnv));
    assert.equal(stored.DB_PASSWORD, undefined);
    assert.equal(stored.toolHomeSource, toolHomeSource);
    assert.equal(stored.transport, CODEX_APP_SERVER_TRANSPORT.UNIX);
  });
});

test("codex app-server startup strips the host's DBUS variables and keeps the project's database settings", async () => {
  await withTemporaryDirectory(async (runtimeDir) => {
    const { runCall } = await startManagedAppServerFixture(runtimeDir);
    const startupEnvProbe = await runVibe64Command({
      ...runCall,
      args: [
        "-c",
        runCall.args[1],
        "vibe64-codex-app-server-env-probe",
        process.execPath,
        "-e",
        [
          "console.log(JSON.stringify({",
          "dbHost: process.env.DB_HOST,",
          "sessionBus: process.env.DBUS_SESSION_BUS_ADDRESS,",
          "starterAddress: process.env.DBUS_STARTER_ADDRESS,",
          "starterType: process.env.DBUS_STARTER_BUS_TYPE",
          "}));"
        ].join("")
      ],
      baseEnv: {
        ...runCall.baseEnv,
        DBUS_SESSION_BUS_ADDRESS: "unix:path=/run/user/1000/reintroduced-bus",
        DBUS_STARTER_ADDRESS: "unix:path=/run/user/1000/reintroduced-bus",
        DBUS_STARTER_BUS_TYPE: "session"
      },
      command: "/bin/sh",
      execution: undefined,
      logPath: "",
      mode: "capture"
    });
    assert.equal(startupEnvProbe.ok, true, startupEnvProbe.output);
    assert.deepEqual(JSON.parse(startupEnvProbe.stdout), {
      dbHost: "127.0.0.1"
    });
  });
});

test("codex app-server environment carries the runtime pack's Playwright browsers and the project's database settings", async () => {
  await withTemporaryDirectory(async (runtimeDir) => {
    const { runCall } = await startManagedAppServerFixture(runtimeDir);
    const envProbe = await runVibe64Command({
      ...runCall,
      execution: undefined,
      args: [
        "-e",
        [
          "console.log(JSON.stringify({",
          "browsers: process.env.PLAYWRIGHT_BROWSERS_PATH,",
          "dbHost: process.env.DB_HOST,",
          "dbName: process.env.DB_NAME,",
          "mysqlDatabase: process.env.MYSQL_DATABASE,",
          "mysqlHost: process.env.MYSQL_HOST,",
          "mysqlPassword: process.env.MYSQL_PWD,",
          "mysqlTcpPort: process.env.MYSQL_TCP_PORT,",
          "mysqlUser: process.env.VIBE64_MYSQL_USER",
          "}));"
        ].join("")
      ],
      command: process.execPath,
      logPath: "",
      mode: "capture"
    });
    assert.equal(envProbe.ok, true, envProbe.output);
    assert.deepEqual(JSON.parse(envProbe.stdout), {
      browsers: path.join(RUNTIME_PACK_ROOT, "playwright", "browsers"),
      dbHost: "127.0.0.1",
      dbName: "codex_app_server_db"
    });
  });
});

test("codex app-server environment runs git init, add, commit and ls-remote", async () => {
  await withTemporaryDirectory(async (runtimeDir) => {
    const { runCall, workdir } = await startManagedAppServerFixture(runtimeDir);
    const initProbe = await runVibe64Command({
      ...runCall,
      execution: undefined,
      args: ["init", "-b", "main"],
      command: "git",
      logPath: "",
      mode: "capture",
      runtimes: ["git"]
    });
    assert.equal(initProbe.ok, true, initProbe.output);
    await writeFile(path.join(workdir, "README.md"), "codex app-server identity probe\n", "utf8");
    const addProbe = await runVibe64Command({
      ...runCall,
      execution: undefined,
      args: ["add", "README.md"],
      command: "git",
      logPath: "",
      mode: "capture",
      runtimes: ["git"]
    });
    assert.equal(addProbe.ok, true, addProbe.output);
    const commitProbe = await runVibe64Command({
      ...runCall,
      execution: undefined,
      args: ["commit", "-m", "Codex app-server identity probe"],
      command: "git",
      logPath: "",
      mode: "capture",
      runtimes: ["git"]
    });
    assert.equal(commitProbe.ok, true, commitProbe.output);
    const lsRemoteProbe = await runVibe64Command({
      ...runCall,
      execution: undefined,
      args: ["ls-remote", ".", "refs/heads/main"],
      command: "git",
      logPath: "",
      mode: "capture",
      runtimes: ["git"]
    });
    assert.equal(lsRemoteProbe.ok, true, lsRemoteProbe.output);
    assert.match(lsRemoteProbe.stdout, /refs\/heads\/main/u);
  });
});

test("codex app-server process and every descendant start with the managed workspace umask", async () => {
  let temporaryRoot = "";
  await withTemporaryDirectory(async (root) => {
    temporaryRoot = root;
    const runtimeDir = path.join(root, "codex-app-server-umask-test");
    const workdir = path.join(root, "source");
    const probePath = path.join(root, "umask.txt");
    const fakeCodexPath = path.join(root, "fake-codex.cjs");
    await mkdir(workdir, {
      recursive: true
    });
    await writeFile(fakeCodexPath, [
      "#!/usr/bin/env node",
      'const { writeFileSync } = require("node:fs");',
      'if (process.argv[2] === "debug") { console.log(JSON.stringify({ models: [{ slug: "fixture-native" }] })); process.exit(0); }',
      'const endpoint = process.argv[process.argv.indexOf("--listen") + 1] || "";',
      'if (endpoint.startsWith("unix://")) writeFileSync(endpoint.slice("unix://".length), "");',
      'writeFileSync(process.env.VIBE64_TEST_UMASK_PATH, process.umask().toString(8));',
      "setInterval(() => {}, 1000);"
    ].join("\n") + "\n", "utf8");
    await chmod(fakeCodexPath, 0o755);

    let runtime = null;
    try {
      runtime = await startCodexAppServerProcess({
        authStateSignature: "test-auth-state-signature",
        codexCommand: fakeCodexPath,
        env: {
          ...process.env,
          VIBE64_TEST_UMASK_PATH: probePath
        },
        runtimeDir,
        WebSocketImpl: ResponsiveFakeWebSocket,
        workdir
      });
      await writeMetadata(runtimeDir, runtime);
      // The fake Codex is a freshly started node process, which a busy host can take longer than a second to run.
      let observed = "";
      const probeDeadline = Date.now() + FIXTURE_START_TIMEOUT_MS;
      while (!observed && Date.now() < probeDeadline) {
        observed = await readFile(probePath, "utf8").catch(() => "");
        if (!observed) {
          await delay(10);
        }
      }
      assert.equal(observed, "7", `the fake Codex wrote no umask to ${probePath} within ${FIXTURE_START_TIMEOUT_MS} ms`);
    } finally {
      const stopped = await stopCodexAppServerRuntime({
        runtimeDir
      });
      if (runtime?.pid) {
        assert.equal(stopped.stopped, true);
        assert.equal(stopped.runtimeDirRemoved, true);
        const left = await processGroupMembersLeftRunning(runtime.pid);
        assert.deepEqual(left, [], `process group ${runtime.pid} has members still running: ${describeProcessGroupMembers(left)}`);
      }
    }
  });
  await assert.rejects(() => access(temporaryRoot), {
    code: "ENOENT"
  });
});

test("codex provider uses external session source as the host process cwd", async () => {
  await withTemporaryDirectory(async (runtimeDir) => {
    const targetRoot = path.join(runtimeDir, "project-home");
    const workdir = path.join(runtimeDir, "state", "projects", "demo", "local", "sessions", "active", "session-1", "source");
    await mkdir(workdir, {
      recursive: true
    });
    const commandCalls = [];

    await ensureCodexAppServerRuntime({
      authStateSignature: "test-auth-state-signature",
      readyTimeoutMs: 2000,
      runtimeDir,
      commandRunner: codexAppServerCommandRunner(runtimeDir, commandCalls),
      targetRoot,
      WebSocketImpl: ResponsiveFakeWebSocket,
      workdir
    });

    assert.equal(commandCalls.length, 1);
    managedCodexAppServerArgs(commandCalls[0]);
    assert.equal(commandCalls[0].cwd, workdir);
  });
});

test("codex provider stores configured attachment root in metadata", async () => {
  await withTemporaryDirectory(async (runtimeDir) => {
    const attachmentRoot = path.join(runtimeDir, "online-state", "attachments");
    const targetRoot = path.join(runtimeDir, "target");
    await mkdir(targetRoot, {
      recursive: true
    });
    const commandCalls = [];

    const runtime = await ensureCodexAppServerRuntime({
      authStateSignature: "test-auth-state-signature",
      env: {
        [VIBE64_CODEX_ATTACHMENTS_ROOT_ENV]: attachmentRoot
      },
      readyTimeoutMs: 2000,
      runtimeDir,
      commandRunner: codexAppServerCommandRunner(runtimeDir, commandCalls),
      targetRoot,
      WebSocketImpl: ResponsiveFakeWebSocket
    });

    assert.equal(runtime.attachmentHostRoot, attachmentRoot);
    assert.equal(commandCalls.length, 1);
    managedCodexAppServerArgs(commandCalls[0]);

    const stored = JSON.parse(await readFile(path.join(runtimeDir, "runtime.json"), "utf8"));
    assert.equal(stored.attachmentHostRoot, attachmentRoot);
  });
});

test("codex provider removes a dead managed app-server runtime directory", async () => {
  await withTemporaryDirectory(async (baseDir) => {
    const runtimeDir = path.join(baseDir, "codex-app-server-dead");
    await mkdir(runtimeDir, {
      recursive: true
    });
    await writeMetadata(runtimeDir, metadataForRuntime(runtimeDir, {
      pid: 99999999
    }));

    const result = await stopCodexAppServerRuntime({
      runtimeDir
    });

    assert.equal(result.runtimeDirRemoved, true);
    await assert.rejects(
      () => readFile(path.join(runtimeDir, "runtime.json"), "utf8"),
      {
        code: "ENOENT"
      }
    );
  });
});

test("codex provider releases verified stopped runtime without stopping expired execution ownership", async () => {
  await withTemporaryDirectory(async (baseDir) => {
    const runtimeDir = path.join(baseDir, "codex-app-server-stopped");
    await mkdir(runtimeDir, { recursive: true });
    await writeMetadata(runtimeDir, {
      ...metadataForRuntime(runtimeDir),
      processExitVerifiedAt: "2026-08-27T00:00:00.000Z",
      processState: "stopped"
    });
    let stopCalls = 0;

    const result = await stopCodexAppServerRuntime({
      runtimeDir,
      async stopExecution() {
        stopCalls += 1;
        throw new Error("A verified stopped runtime must not stop expired execution ownership.");
      }
    });

    assert.equal(stopCalls, 0);
    assert.equal(result.alreadyStopped, true);
    assert.equal(result.processExitVerified, true);
    assert.equal(result.runtimeDirRemoved, true);
    await assert.rejects(access(runtimeDir), { code: "ENOENT" });
  });
});

for (const replaced of [false, true]) {
  test(`Codex stop retries retain exact ownership after runtime metadata is ${replaced ? "replaced" : "removed"}`, async () => {
    await withTemporaryDirectory(async (baseDir) => {
      const runtimeDir = path.join(baseDir, "codex-app-server-recovery");
      const owned = metadataForRuntime(runtimeDir);
      const replacement = {
        ...metadataForRuntime(runtimeDir),
        executionId: randomUUID(),
        pid: owned.pid + 1
      };
      if (replaced) {
        await mkdir(runtimeDir, { recursive: true });
        await writeMetadata(runtimeDir, replacement);
      }
      const stops = [];
      const provider = createCodexAppServerAgentProvider({
        env: process.env,
        runtimeDir,
        async stopExecution(executionId) {
          stops.push(executionId);
          return { ok: stops.length > 1, scopeEmpty: stops.length > 1, stopped: false };
        }
      });
      provider.runtime = owned;

      const pending = await provider.stopRuntime({ preserveProcessExitProof: true });
      assert.equal(pending.processExitVerified, false);
      assert.equal(provider.runtime, null);
      assert.equal(provider.runtimeStopOwner, owned);

      const stopped = await provider.stopRuntime({ preserveProcessExitProof: true });
      assert.equal(stopped.processExitVerified, true);
      assert.equal(stopped.runtimeDirRemoved, false);
      assert.equal(provider.isAvailable(), false);
      assert.equal((await provider.stopRuntime()).processExitVerified, true);
      assert.deepEqual(stops, [owned.executionId, owned.executionId]);
      if (replaced) {
        assert.deepEqual(JSON.parse(await readFile(path.join(runtimeDir, "runtime.json"), "utf8")), replacement);
      } else {
        await assert.rejects(readFile(path.join(runtimeDir, "runtime.json"), "utf8"), { code: "ENOENT" });
      }
    });
  });
}

test("Codex missing runtime metadata is not exit proof without retained process ownership", async () => {
  await withTemporaryDirectory(async (baseDir) => {
    const provider = createCodexAppServerAgentProvider({
      env: process.env,
      runtimeDir: path.join(baseDir, "codex-app-server-unknown"),
      async stopExecution() {
        assert.fail("Missing process ownership must not signal an execution.");
      }
    });
    assert.equal((await provider.stopRuntime()).processExitVerified, false);
  });
});

test("Codex changeover verifies missing metadata through only its managed execution owner", async () => {
  await withTemporaryDirectory(async (baseDir) => {
    const runtimeDir = path.join(baseDir, "codex-app-server-changeover");
    const stops = [];
    let proof = { supported: true, ok: true, scopeEmpty: true, closed: 0 };
    const release = installVibe64ManagedExecutionProvider({
      async runCommand() { assert.fail("Cleanup must not launch a process."); },
      async stopExecution() { assert.fail("Missing metadata cannot identify one execution."); },
      async stopOwnedExecutions(selector) { stops.push(selector); return proof; }
    });
    try {
      assert.equal((await stopCodexAppServerRuntime({ runtimeDir, verifyOwnerScope: true })).processExitVerified, true);
      assert.deepEqual(stops, [{ kind: "assistant", operationId: "codex-app-server", ownerId: stableHash(runtimeDir) }]);
      for (const partial of [{ supported: false }, { scopeEmpty: false }, { ok: false }]) {
        proof = { supported: true, ok: true, scopeEmpty: true, closed: 1, ...partial };
        const incomplete = await stopCodexAppServerRuntime({ runtimeDir, verifyOwnerScope: true });
        assert.equal(incomplete.processExitVerified, false);
        assert.equal(incomplete.stopped, false, "A partially drained scope is not verified shutdown.");
      }
      proof = { supported: true, ok: true, scopeEmpty: true };
      await stopCodexAppServerRuntime({ runtimeDir, runtimeInstanceId: "provider:deepseek", verifyOwnerScope: true });
      assert.equal(stops.at(-1).ownerId, "provider:deepseek");
      const count = stops.length;
      assert.equal((await stopCodexAppServerRuntime({ runtimeDir })).processExitVerified, false);
      assert.equal((await stopCodexAppServerRuntime({ runtimeDir, verifyOwnerScope: true,
        expectedAccountIdentitySignature: `sha256:${"a".repeat(64)}` })).processExitVerified, false);
      assert.equal(stops.length, count, "Ordinary or account-specific cleanup must not drain an unknown owner.");
    } finally { release(); }
  });
});

test("codex provider recovers its exact managed scope after resource history expires", async () => {
  await withTemporaryDirectory(async (baseDir) => {
    const runtimeDir = path.join(baseDir, "codex-app-server-expired-record");
    await mkdir(runtimeDir, { recursive: true });
    const metadata = metadataForRuntime(runtimeDir, { pid: 99999999 });
    await writeMetadata(runtimeDir, metadata);
    const stops = [];

    const result = await stopCodexAppServerRuntime({
      runtimeDir,
      async stopExecution(executionId, options) {
        stops.push({ executionId, options });
        return {
          executionId,
          ok: true,
          scopeEmpty: true,
          stopped: false
        };
      }
    });

    assert.equal(result.processExitVerified, true);
    assert.equal(result.runtimeDirRemoved, true);
    assert.deepEqual(stops, [{
      executionId: metadata.executionId,
      options: {
        allowMissingRecordScopeRecovery: true,
        killTimeoutMs: undefined,
        reason: "codex-app-server-stop",
        termTimeoutMs: undefined
      }
    }]);
  });
});

test("codex provider does not invent exit proof for malformed runtime metadata", async () => {
  await withTemporaryDirectory(async (baseDir) => {
    const runtimeDir = path.join(baseDir, "codex-app-server-malformed");
    await mkdir(runtimeDir, { recursive: true });
    await writeFile(path.join(runtimeDir, "runtime.json"), JSON.stringify({
      pid: 99999999,
      runtimeDir
    }));

    const result = await stopCodexAppServerRuntime({ runtimeDir });

    assert.equal(result.processExitVerified, false);
    assert.equal(result.runtimeDirRemoved, false);
    assert.equal(await access(runtimeDir).then(() => true), true);
  });
});

test("codex provider never signals a reused process group and preserves exact exit proof", async () => {
  await withTemporaryDirectory(async (baseDir) => {
    const runtimeDir = path.join(baseDir, "codex-app-server-reused-pgid");
    await mkdir(runtimeDir, { recursive: true });
    await writeMetadata(runtimeDir, metadataForRuntime(runtimeDir, {
      pid: 45123
    }));
    const signals = [];

    const result = await stopCodexAppServerRuntime({
      preserveProcessExitProof: true,
      processIdentityInspector: async () => ({
        processGroupIds: [],
        status: "mismatch"
      }),
      runtimeDir,
      signalProcessGroup(processGroupId, signal) {
        signals.push([processGroupId, signal]);
      }
    });

    assert.equal(result.processExitVerified, true);
    assert.equal(result.runtimeDirPreserved, true);
    assert.deepEqual(signals, []);
    const proof = JSON.parse(await readFile(path.join(runtimeDir, "runtime.json"), "utf8"));
    assert.equal(proof.processState, "stopped");
    assert.match(proof.processExitVerifiedAt, /^\d{4}-\d{2}-\d{2}T/u);
  });
});

test("codex provider fails closed without signaling an ambiguous process group", async () => {
  await withTemporaryDirectory(async (baseDir) => {
    const runtimeDir = path.join(baseDir, "codex-app-server-ambiguous-pgid");
    await mkdir(runtimeDir, { recursive: true });
    await writeMetadata(runtimeDir, metadataForRuntime(runtimeDir, {
      pid: 45124
    }));
    const signals = [];

    const result = await stopCodexAppServerRuntime({
      preserveProcessExitProof: true,
      processIdentitySettleTimeoutMs: 1,
      processIdentityInspector: async () => ({
        processGroupIds: [45124],
        status: "ambiguous"
      }),
      runtimeDir,
      signalProcessGroup(processGroupId, signal) {
        signals.push([processGroupId, signal]);
      }
    });

    assert.equal(result.processExitVerified, false);
    assert.equal(result.runtimeDirPreserved, false);
    assert.deepEqual(signals, []);
    assert.equal(
      JSON.parse(await readFile(path.join(runtimeDir, "runtime.json"), "utf8")).processState,
      "running"
    );
  });
});

test("codex provider waits for transient identity ambiguity before signaling an exact process group", async () => {
  await withTemporaryDirectory(async (baseDir) => {
    const runtimeDir = path.join(baseDir, "codex-app-server-transient-ambiguous-pgid");
    await mkdir(runtimeDir, { recursive: true });
    await writeMetadata(runtimeDir, metadataForRuntime(runtimeDir, {
      pid: 45126
    }));
    let inspections = 0;
    const signals = [];
    const statuses = [];
    const statusesWhenSignalled = [];

    const result = await stopCodexAppServerRuntime({
      preserveProcessExitProof: true,
      processIdentityInspector: async () => {
        inspections += 1;
        const inspection = inspections === 1
          ? { processGroupIds: [], status: "ambiguous" }
          : signals.length > 0
            ? { processGroupIds: [], status: "absent" }
            : { processGroupIds: [45126], status: "exact" };
        statuses.push(inspection.status);
        return inspection;
      },
      processIdentitySettlePollMs: 1,
      // Far above what the stop needs: the window is wall time, which a host starved of CPU can use up.
      processIdentitySettleTimeoutMs: 2000,
      runtimeDir,
      signalProcessGroup(processGroupId, signal) {
        signals.push([processGroupId, signal]);
        statusesWhenSignalled.push([...statuses]);
      }
    });

    assert.equal(result.processExitVerified, true);
    assert.equal(result.runtimeDirPreserved, true);
    assert.deepEqual(signals, [[45126, "SIGTERM"]]);
    // It waited out the ambiguous answer and signalled only once the group was exact (however many times it asked
    // again before it signalled).
    assert.equal(statusesWhenSignalled.length, 1);
    const [beforeSignal] = statusesWhenSignalled;
    assert.equal(beforeSignal[0], "ambiguous");
    assert.ok(beforeSignal.length >= 2 && beforeSignal.slice(1).every((status) => status === "exact"), JSON.stringify(beforeSignal));
    assert.equal(statuses.at(-1), "absent");
    assert.equal(
      JSON.parse(await readFile(path.join(runtimeDir, "runtime.json"), "utf8")).processState,
      "stopped"
    );
  });
});

test("renewal shutdown waits for a transient unmarked process-group member without weakening identity proof", async (t) => {
  if (process.platform !== "linux") {
    t.skip("Linux /proc process-group identity inspection is required.");
    return;
  }
  await withTemporaryDirectory(async (baseDir) => {
    const runtimeDir = path.join(baseDir, "codex-app-server-transient-member");
    await mkdir(runtimeDir, { recursive: true });
    const fixture = await startDetachedProcessGroupWithTransientUnmarkedMember(runtimeDir);
    try {
      await writeMetadata(runtimeDir, metadataForRuntime(runtimeDir, {
        pid: fixture.processGroupId,
        processIdentity: fixture.processIdentity
      }));
      // The host's own process identity inspection, as the stop reads the group with it, each status it answered kept
      // with how long it took. Once the stop has seen the unmarked member keep the group ambiguous, the member leaves,
      // as a transient one does. The stop waits for it within its own settle window (the process identity's default,
      // as the server's stops have it), which starts before its first inspection: an inspection slower than the window,
      // as a host starved of CPU makes one, leaves the stop unverified, as it does in the server.
      const host = createConversationProcessIdentity({ runtimeTokenEnvironmentName: "VIBE64_CODEX_APP_SERVER_RUNTIME_TOKEN",
        commandHashEnvironmentName: "VIBE64_CODEX_APP_SERVER_COMMAND_HASH" });
      const inspections = [];
      const seen = () => inspections.map(({ status }) => status);

      const result = await stopCodexAppServerRuntime({
        preserveProcessExitProof: true,
        async processIdentityInspector(metadata) {
          const startedAt = Date.now();
          const inspection = await host.inspect(metadata);
          if (inspection.status === "ambiguous" && !seen().includes("ambiguous")) process.kill(fixture.transientPid, "SIGTERM");
          inspections.push({ status: inspection.status, ms: Date.now() - startedAt });
          return inspection;
        },
        runtimeDir
      });

      assert.equal(result.stopped, true, `${JSON.stringify(result)}; inspections ${JSON.stringify(inspections)}`);
      assert.equal(result.processExitVerified, true);
      assert.equal(result.runtimeDirPreserved, true);
      // It waited while the member kept the group ambiguous, and signalled the group only once it was exact again.
      assert.equal(seen()[0], "ambiguous", `the stop saw the unmarked member keep the group ambiguous: ${JSON.stringify(inspections)}`);
      assert.ok(seen().includes("exact"), JSON.stringify(inspections));
      await assertProcessGroupStopped(fixture.processGroupId);
    } finally {
      try {
        process.kill(-fixture.processGroupId, "SIGKILL");
      } catch {
        // The verified shutdown path normally stops the complete fixture group.
      }
    }
  });
});

test("codex provider rechecks exact identity before escalation", async () => {
  await withTemporaryDirectory(async (baseDir) => {
    const runtimeDir = path.join(baseDir, "codex-app-server-escalation-race");
    await mkdir(runtimeDir, { recursive: true });
    await writeMetadata(runtimeDir, metadataForRuntime(runtimeDir, {
      pid: 45125
    }));
    let status = "exact";
    const signals = [];

    const result = await stopCodexAppServerRuntime({
      processIdentityInspector: async () => ({
        processGroupIds: status === "exact" ? [45125] : [],
        status
      }),
      runtimeDir,
      signalProcessGroup(processGroupId, signal) {
        signals.push([processGroupId, signal]);
        status = "ambiguous";
      },
      termTimeoutMs: 1
    });

    assert.equal(result.processExitVerified, false);
    assert.deepEqual(signals, [[45125, "SIGTERM"]]);
  });
});

test("renewal shutdown preserves exact process-exit proof across restart until final release", async (t) => {
  if (process.platform === "win32") {
    t.skip("POSIX process groups are not available on Windows.");
    return;
  }
  await withTemporaryDirectory(async (baseDir) => {
    const runtimeDir = path.join(baseDir, "codex-app-server-renewal-proof");
    await mkdir(runtimeDir, { recursive: true });
    const fixture = await startOrphanedDetachedProcessGroup(runtimeDir);
    try {
      await writeMetadata(runtimeDir, metadataForRuntime(runtimeDir, {
        pid: fixture.processGroupId,
        processIdentity: fixture.processIdentity
      }));

      const stopped = await stopCodexAppServerRuntime({
        preserveProcessExitProof: true,
        runtimeDir
      });
      assert.equal(stopped.stopped, true);
      assert.equal(stopped.processExitVerified, true);
      assert.equal(stopped.runtimeDirPreserved, true);
      assert.equal(stopped.runtimeDirRemoved, false);
      await assertProcessGroupStopped(fixture.processGroupId);
      assert.equal(
        JSON.parse(await readFile(path.join(runtimeDir, "runtime.json"), "utf8")).pid,
        fixture.processGroupId
      );

      const restartedCleanup = await stopCodexAppServerRuntime({
        preserveProcessExitProof: true,
        runtimeDir
      });
      assert.equal(restartedCleanup.stopped, false);
      assert.equal(restartedCleanup.processExitVerified, true);
      assert.equal(restartedCleanup.runtimeDirPreserved, true);
      assert.equal(restartedCleanup.runtimeDirRemoved, false);

      const released = await stopCodexAppServerRuntime({ runtimeDir });
      assert.equal(released.processExitVerified, true);
      assert.equal(released.runtimeDirRemoved, true);
      await assert.rejects(access(runtimeDir), { code: "ENOENT" });

      const missing = await stopCodexAppServerRuntime({
        preserveProcessExitProof: true,
        runtimeDir
      });
      assert.equal(missing.processExitVerified, false);
      assert.equal(missing.runtimeDirPreserved, false);
      assert.equal(missing.runtimeDirRemoved, false);
    } finally {
      try {
        process.kill(-fixture.processGroupId, "SIGKILL");
      } catch {
        // The verified shutdown path normally stops the complete fixture group.
      }
    }
  });
});

test("codex provider reuses and stops the detached process group after its leader exits", async (t) => {
  if (process.platform === "win32") {
    t.skip("POSIX process groups are not available on Windows.");
    return;
  }
  await withTemporaryDirectory(async (baseDir) => {
    const runtimeDir = path.join(baseDir, "codex-app-server-orphaned-leader");
    await mkdir(runtimeDir, {
      recursive: true
    });
    const fixture = await startOrphanedDetachedProcessGroup(runtimeDir);
    try {
      const metadata = metadataForRuntime(runtimeDir, {
        pid: fixture.processGroupId,
        processIdentity: fixture.processIdentity
      });
      await writeFile(metadata.socketPath, "");
      await writeMetadata(runtimeDir, metadata);

      const runtime = await ensureCodexAppServerRuntime({
        authStateSignature: metadata.authStateSignature,
        runtimeDir,
        commandRunner() {
          throw new Error("command runner must not replace a responsive surviving process group");
        },
        WebSocketImpl: ResponsiveFakeWebSocket
      });

      assert.equal(runtime.reused, true);
      assert.equal(runtime.pid, fixture.processGroupId);

      const result = await stopCodexAppServerRuntime({
        runtimeDir
      });

      assert.equal(result.pid, fixture.processGroupId);
      assert.equal(result.stopped, true);
      assert.equal(result.runtimeDirRemoved, true);
      await assertProcessGroupStopped(fixture.processGroupId);
    } finally {
      try {
        process.kill(-fixture.processGroupId, "SIGKILL");
      } catch {
        // The assertion path normally stops the complete fixture group first.
      }
    }
  });
});

test("codex provider stops detached command groups below its session runtime", async (t) => {
  if (process.platform !== "linux") {
    t.skip("Linux /proc process-tree inspection is required.");
    return;
  }
  await withTemporaryDirectory(async (baseDir) => {
    const runtimeDir = path.join(baseDir, "codex-app-server-command-tree");
    await mkdir(runtimeDir, {
      recursive: true
    });
    const fixture = await startDetachedProcessWithDetachedCommand(runtimeDir);
    try {
      await writeMetadata(runtimeDir, metadataForRuntime(runtimeDir, {
        pid: fixture.processGroupId,
        processIdentity: fixture.processIdentity
      }));

      const result = await stopCodexAppServerRuntime({
        runtimeDir
      });

      assert.equal(result.stopped, true);
      assert.equal(result.descendantProcessGroups.includes(fixture.commandPid), true);
      await assertProcessGroupStopped(fixture.commandPid);
    } finally {
      for (const processGroupId of [fixture.commandPid, fixture.processGroupId]) {
        try {
          process.kill(-processGroupId, "SIGKILL");
        } catch {
          // The assertion path normally stops both groups first.
        }
      }
    }
  });
});

test("codex provider does not signal a live group when its persisted start time is wrong", async (t) => {
  if (process.platform !== "linux") {
    t.skip("Linux /proc process identity is required.");
    return;
  }
  await withTemporaryDirectory(async (baseDir) => {
    const runtimeDir = path.join(baseDir, "codex-app-server-starttime-mismatch");
    await mkdir(runtimeDir, { recursive: true });
    const fixture = await startDetachedProcessWithDetachedCommand(runtimeDir);
    try {
      await writeMetadata(runtimeDir, metadataForRuntime(runtimeDir, {
        pid: fixture.processGroupId,
        processIdentity: {
          ...fixture.processIdentity,
          startTimeTicks: String(Number(fixture.processIdentity.startTimeTicks) + 1)
        }
      }));

      const result = await stopCodexAppServerRuntime({ runtimeDir });

      assert.equal(result.identityStatus, "ambiguous");
      assert.equal(result.processExitVerified, false);
      assert.doesNotThrow(() => process.kill(-fixture.processGroupId, 0));
      assert.doesNotThrow(() => process.kill(-fixture.commandPid, 0));
    } finally {
      for (const processGroupId of [fixture.commandPid, fixture.processGroupId]) {
        try {
          process.kill(-processGroupId, "SIGKILL");
        } catch {
          // This test deliberately leaves both exact fixture groups alive.
        }
      }
    }
  });
});

test("codex provider refuses to replace live legacy metadata without an exact identity", async (t) => {
  if (process.platform !== "linux") {
    t.skip("Linux process groups are required.");
    return;
  }
  await withTemporaryDirectory(async (baseDir) => {
    const runtimeDir = path.join(baseDir, "codex-app-server-live-legacy");
    await mkdir(runtimeDir, { recursive: true });
    const fixture = await startDetachedProcessWithDetachedCommand(runtimeDir);
    try {
      await writeMetadata(runtimeDir, {
        ...metadataForRuntime(runtimeDir, {
          pid: fixture.processGroupId,
          processIdentity: fixture.processIdentity
        }),
        processIdentity: undefined,
        processState: undefined,
        schemaVersion: CODEX_APP_SERVER_METADATA_SCHEMA_VERSION - 1
      });

      await assert.rejects(
        () => ensureCodexAppServerRuntime({
          authStateSignature: "test-auth-state-signature",
          commandRunner() {
            throw new Error("unidentifiable live legacy runtime must not be replaced");
          },
          runtimeDir,
          WebSocketImpl: ResponsiveFakeWebSocket
        }),
        (error) => {
          assert.equal(error.code, "vibe64_codex_app_server_process_identity_unverified");
          assert.equal(error.cleanupRequired, true);
          assert.equal(error.retryable, false);
          assert.match(error.message, /refused to start a replacement/iu);
          return true;
        }
      );
      assert.doesNotThrow(() => process.kill(-fixture.processGroupId, 0));
      assert.doesNotThrow(() => process.kill(-fixture.commandPid, 0));
    } finally {
      for (const processGroupId of [fixture.commandPid, fixture.processGroupId]) {
        try {
          process.kill(-processGroupId, "SIGKILL");
        } catch {
          // The exact safety behavior leaves this unidentifiable runtime alone.
        }
      }
    }
  });
});

test("codex provider keeps the session runtime after interrupting a turn", async () => {
  const requests = [];
  const provider = createCodexAppServerAgentProvider({});
  provider.activeClient = async () => ({
    async request(method, params) {
      requests.push({ method, params });
      return {
        ok: true
      };
    }
  });
  let runtimeStops = 0;
  provider.stopRuntime = async () => {
    runtimeStops += 1;
    return {
      stopped: true
    };
  };

  const result = await provider.interruptTurn("thread-1", "turn-1");

  assert.equal(result.ok, true);
  assert.equal(runtimeStops, 0);
  assert.deepEqual(requests, [{
    method: "turn/interrupt",
    params: {
      threadId: "thread-1",
      turnId: "turn-1"
    }
  }]);
});

test("Codex Stop waits for its current command to exit without stopping older or foreign commands", async () => {
  const requests = [];
  let confirmExit;
  const exit = new Promise((resolve) => { confirmExit = resolve; });
  const provider = createCodexAppServerAgentProvider({});
  provider.client = {
    async request(method, params) {
      requests.push({ method, params });
      if (method === "thread/backgroundTerminals/list") {
        return params.cursor
          ? { data: [{ processId: "current-process", itemId: "current-command" }], nextCursor: null }
          : { data: [{ processId: "older-process", itemId: "older-command" }], nextCursor: "page-2" };
      }
      if (method === "thread/backgroundTerminals/terminate") {
        assert.equal(params.processId, "current-process");
        await exit;
        return { terminated: true };
      }
      return {};
    }
  };
  provider.activeClient = async () => provider.client;
  for (const [threadId, turnId, id, processId] of [
    ["thread", "prior", "older-command", "older-process"],
    ["foreign", "current", "foreign-command", "foreign-process"],
    ["thread", "current", "current-command", "current-process"]
  ]) provider.publishNotification({ method: "item/started", params: {
    threadId, turnId, item: { type: "commandExecution", id, processId, source: "unifiedExecStartup" }
  } });
  let settled = false;
  const stopping = provider.interruptTurn("thread", "current").then(() => { settled = true; });
  await waitForCondition(() => requests.some((entry) => entry.method.endsWith("/terminate")));
  assert.equal(settled, false);
  confirmExit();
  await stopping;
  assert.deepEqual(requests.filter((entry) => entry.method.endsWith("/terminate")), [{
    method: "thread/backgroundTerminals/terminate", params: { threadId: "thread", processId: "current-process" }
  }]);
});

test("Codex stops a command reported after interruption and waits for native startup registration", async () => {
  let inventories = 0;
  let terminated = false;
  const provider = createCodexAppServerAgentProvider({});
  provider.client = { async request(method) {
    if (method === "thread/backgroundTerminals/list") {
      inventories += 1;
      return { data: inventories === 1 ? [] : [{ processId: "process", itemId: "late-command" }] };
    }
    if (method === "thread/backgroundTerminals/terminate") { terminated = true; return { terminated: true }; }
    return {};
  } };
  provider.activeClient = async () => provider.client;
  await provider.interruptTurn("thread", "turn");
  provider.publishNotification({ method: "item/started", params: {
    threadId: "thread", turnId: "turn", item: { type: "commandExecution", id: "late-command", processId: "process", source: "unifiedExecStartup" }
  } });
  await waitForCondition(() => terminated);
  assert.equal(inventories, 2);
});

test("Codex command-stop failures reach the existing observation-stop owner", async () => {
  const failures = [];
  for (const data of [null, [{ processId: "process", itemId: "replacement-command" }]]) {
    const provider = createCodexAppServerAgentProvider({ onObservationLost(error) { failures.push(error); } });
    provider.client = { isOpen: () => true, async request(method) {
      assert.notEqual(method, "thread/backgroundTerminals/terminate", "never stop an unverified command");
      return method === "thread/backgroundTerminals/list" ? { data } : {};
    } };
    provider.activeClient = async () => provider.client;
    provider.publishNotification({ method: "item/started", params: {
      threadId: "thread", turnId: "turn", item: { type: "commandExecution", id: "command", processId: "process", source: "unifiedExecStartup" }
    } });
    await assert.rejects(provider.interruptTurn("thread", "turn"), { code: "vibe64_codex_command_stop_unconfirmed" });
    await assert.rejects(provider.stopThreadForObservationLoss("thread", "turn"), { code: "vibe64_codex_command_stop_unconfirmed" });
    assert.equal(provider.observationFailure?.code, "vibe64_codex_observation_lost");
  }
  assert.equal(failures.length, 2);
});

test("failed command cleanup does not wait on the observation-stop operation that called it", { timeout: 2000 }, async () => {
  let stopping;
  const provider = createCodexAppServerAgentProvider({ onObservationLost() { return stopping; } });
  provider.client = { isOpen: () => true, async request(method) {
    if (method === "thread/read") return { thread: { status: "active" } };
    if (method === "thread/backgroundTerminals/list") throw new Error("Control unavailable");
    return {};
  } };
  provider.publishNotification({ method: "item/started", params: {
    threadId: "thread", turnId: "turn", item: { type: "commandExecution", id: "command", processId: "process", source: "unifiedExecStartup" }
  } });
  stopping = provider.stopThreadForObservationLoss("thread", "turn");
  await assert.rejects(stopping, { code: "vibe64_codex_command_stop_unconfirmed" });
});

test("codex provider treats inaccessible stale app-server runtime directories as cleanup skips", async (t) => {
  if (typeof process.getuid === "function" && process.getuid() === 0) {
    t.skip("Root can traverse the permission-denied fixture; this runs wherever the tests run as an ordinary user (test machines, CI runners), and the branch is JSKIT's (assistant-core codexRuntimeStop).");
    return;
  }
  await withTemporaryDirectory(async (baseDir) => {
    const inaccessibleParent = path.join(baseDir, "private-runtime-parent");
    const runtimeDir = path.join(inaccessibleParent, "codex-app-server-stale");
    await mkdir(runtimeDir, {
      recursive: true
    });
    await writeMetadata(runtimeDir, metadataForRuntime(runtimeDir, {
      pid: 99999999
    }));
    await chmod(inaccessibleParent, 0o500);
    try {
      const result = await stopCodexAppServerRuntime({
        runtimeDir
      });

      assert.equal(result.runtimeDirRemoved, false);
      assert.equal(result.runtimeDirCleanupSkipped, true);
      assert.match(result.runtimeDirCleanupError, /permission denied|EACCES/iu);
    } finally {
      await chmod(inaccessibleParent, 0o700).catch(() => null);
    }
  });
});

test("codex provider starts the same project's app-server in a runtime directory and endpoint of its runtime namespace", async () => {
  await withTemporaryDirectory(async (runtimeRoot) => {
    const env = {
      [VIBE64_CODEX_ATTACHMENTS_ROOT_ENV]: path.join(runtimeRoot, "attachments"),
      VIBE64_AGENT_RUNTIME_DIR: runtimeRoot
    };
    const targetRoot = path.join(runtimeRoot, "target");
    const workdir = path.join(targetRoot, ".vibe64", "sessions", "active", "session-1", "source");
    await mkdir(workdir, {
      recursive: true
    });
    // No runtimeDir is given: the runtime derives its directory, and with it the endpoint it listens on, from the
    // namespace the process runs in.
    const commandCalls = [];
    const runtimeDirs = [];
    for (const namespace of ["namespace-a", "namespace-b"]) {
      await withRuntimeNamespace(namespace, async () => {
        const runtimeDir = codexAppServerRuntimeDir({ runtimeRoot, targetRoot, workdir });
        runtimeDirs.push(runtimeDir);
        const runtime = await ensureCodexAppServerRuntime({
          authStateSignature: "test-auth-state-signature",
          env,
          readyTimeoutMs: 2000,
          commandRunner: codexAppServerCommandRunner(runtimeDir, commandCalls),
          targetRoot,
          WebSocketImpl: ResponsiveFakeWebSocket,
          workdir
        });
        assert.equal(runtime.endpoint, unixEndpointForRuntime(runtimeDir));
      });
    }

    assert.notEqual(runtimeDirs[0], runtimeDirs[1], "another namespace gets its own runtime directory");
    assert.equal(commandCalls.length, 2);
    assert.deepEqual(commandCalls.map((entry) => managedCodexAppServerArgs(entry)[2]), [
      unixEndpointForRuntime(runtimeDirs[0]),
      unixEndpointForRuntime(runtimeDirs[1])
    ]);
    assert.deepEqual(commandCalls.map((entry) => entry.cwd), [workdir, workdir]);
  });
});

test("codex provider starts distinct app-server processes for distinct runtime instances", async () => {
  await withTemporaryDirectory(async (runtimeRoot) => {
    const env = {
      [VIBE64_CODEX_ATTACHMENTS_ROOT_ENV]: path.join(runtimeRoot, "attachments"),
      VIBE64_AGENT_RUNTIME_DIR: runtimeRoot
    };
    const targetRoot = path.join(runtimeRoot, "target");
    const workdir = path.join(targetRoot, ".vibe64", "sessions", "active", "session-1", "source");
    await mkdir(workdir, {
      recursive: true
    });
    const runtimeDirFor = (runtimeInstanceId) => codexAppServerRuntimeDir({
      runtimeInstanceId,
      runtimeRoot,
      targetRoot,
      workdir
    });
    const firstRuntimeDir = runtimeDirFor("session-one");
    const secondRuntimeDir = runtimeDirFor("session-two");
    const commandCalls = [];
    for (const runtimeInstanceId of ["session-one", "session-two"]) {
      const runtimeDir = runtimeDirFor(runtimeInstanceId);
      await ensureCodexAppServerRuntime({
        authStateSignature: "test-auth-state-signature",
        env,
        readyTimeoutMs: 2000,
        runtimeInstanceId,
        commandRunner: codexAppServerCommandRunner(runtimeDir, commandCalls),
        targetRoot,
        WebSocketImpl: ResponsiveFakeWebSocket,
        workdir
      });
    }

    assert.notEqual(firstRuntimeDir, secondRuntimeDir);
    assert.equal(commandCalls.length, 2);
    commandCalls.forEach(managedCodexAppServerArgs);
    assert.deepEqual(commandCalls.map((entry) => managedCodexAppServerArgs(entry)[2]), [
      unixEndpointForRuntime(firstRuntimeDir),
      unixEndpointForRuntime(secondRuntimeDir)
    ]);
  });
});

test("codex provider preserves unsupported runtime metadata for a stopped-service upgrade", async () => {
  await withTemporaryDirectory(async (runtimeDir) => {
    const staleMetadata = {
      ...metadataForRuntime(runtimeDir),
      attachmentHostRoot: "",
      pid: 99999999,
      schemaVersion: CODEX_APP_SERVER_METADATA_SCHEMA_VERSION - 1
    };
    await writeMetadata(runtimeDir, staleMetadata);
    const commandCalls = [];
    await assert.rejects(ensureCodexAppServerRuntime({
      authStateSignature: "test-auth-state-signature",
      readyTimeoutMs: 2000,
      runtimeDir,
      commandRunner: codexAppServerCommandRunner(runtimeDir, commandCalls),
      WebSocketImpl: ResponsiveFakeWebSocket
    }), { code: "vibe64_codex_app_server_process_identity_unverified" });

    assert.equal(commandCalls.length, 0);

    const stored = JSON.parse(await readFile(path.join(runtimeDir, "runtime.json"), "utf8"));
    assert.deepEqual(stored, staleMetadata);
  });
});

test("codex provider replaces a live app-server when Codex auth state changes", async () => {
  await withTemporaryDirectory(async (runtimeDir) => {
    const systemRoot = path.join(runtimeDir, "system");
    await writeCodexAuthMarker(systemRoot, {
      updatedAt: "2026-06-04T00:00:00.000Z"
    });
    const oldAuthStateSignature = await codexAuthStateSignature({
      systemRoot
    });
    const metadata = metadataForRuntime(runtimeDir, {
      authStateSignature: oldAuthStateSignature,
      pid: 99999999
    });
    await writeFile(metadata.socketPath, "");
    await writeMetadata(runtimeDir, metadata);

    await writeCodexAuthMarker(systemRoot, {
      updatedAt: "2026-06-04T00:01:00.000Z"
    });
    const newAuthStateSignature = await codexAuthStateSignature({
      systemRoot
    });
    const commandCalls = [];
    const runtime = await ensureCodexAppServerRuntime({
      readyTimeoutMs: 2000,
      runtimeDir,
      systemRoot,
      commandRunner: codexAppServerCommandRunner(runtimeDir, commandCalls),
      WebSocketImpl: ResponsiveFakeWebSocket
    });

    assert.notEqual(oldAuthStateSignature, newAuthStateSignature);
    assert.equal(runtime.reused, false);
    assert.equal(runtime.authStateSignature, newAuthStateSignature);
    assert.equal(commandCalls.length, 1);
    managedCodexAppServerArgs(commandCalls[0]);

    const stored = JSON.parse(await readFile(path.join(runtimeDir, "runtime.json"), "utf8"));
    assert.equal(stored.authStateSignature, newAuthStateSignature);
  });
});

test("codex auth state signature uses the daemon system auth root", async () => {
  await withTemporaryDirectory(async (runtimeDir) => {
    const systemRoot = path.join(runtimeDir, "system");
    const missingSignature = await codexAuthStateSignature({
      systemRoot
    });

    await writeCodexAuthMarker(systemRoot, {
      updatedAt: "2026-06-04T00:01:00.000Z"
    });

    const presentSignature = await codexAuthStateSignature({
      systemRoot
    });

    assert.notEqual(presentSignature, missingSignature);

    await markCodexReconnectRequired(systemRoot, {
      reason: "unit-test"
    });
    const reconnectSignature = await codexAuthStateSignature({
      systemRoot
    });

    assert.notEqual(reconnectSignature, presentSignature);
  });
});

test("codex provider preflight records reconnect-required when Codex rejects auth", async () => {
  await withTemporaryDirectory(async (runtimeDir) => {
    const systemRoot = path.join(runtimeDir, "system");
    const toolHomeSource = path.join(runtimeDir, "homes", "owner");
    const workdir = path.join(runtimeDir, "source");
    await mkdir(toolHomeSource, {
      recursive: true
    });
    await mkdir(workdir, {
      recursive: true
    });
    const commandCalls = [];
    const provider = createCodexAppServerAgentProvider({
      env: process.env,
      runtimeDir,
      commandRunner(request) {
        commandCalls.push(request);
        return {
          exitCode: 1,
          ok: false,
          output: "HTTP error: 401 Unauthorized\nrefresh_token_invalidated\n",
          pid: null,
          signal: "",
          stderr: "HTTP error: 401 Unauthorized\nrefresh_token_invalidated\n",
          stdout: "",
          timedOut: false
        };
      },
      systemRoot,
      toolHomeSource,
      workdir
    });

    await assert.rejects(
      () => provider.preflightAuth("unit-preflight"),
      (error) => {
        assert.equal(error.code, CODEX_RECONNECT_REQUIRED_CODE);
        return true;
      }
    );

    assert.equal(commandCalls.length, 1);
    assert.equal(commandCalls[0].command, MANAGED_CODEX_COMMAND);
    assert.deepEqual(commandCalls[0].args, [
      "-c",
      STUDIO_MANAGED_CODEX_NO_UPDATE_CONFIG,
      "debug",
      "models"
    ]);
    assert.equal(commandCalls[0].credentialHome.home, toolHomeSource);
    assert.equal(commandCalls[0].cwd, workdir);
    assert.deepEqual(commandCalls[0].allowedRoots, [workdir]);
    assert.equal(Object.hasOwn(commandCalls[0].env || {}, "NPM_CONFIG_PREFIX"), false);

    const authStatus = await readCodexAuthStatus(systemRoot);
    assert.equal(authStatus.status, "reconnect_required");
    assert.equal(authStatus.code, CODEX_RECONNECT_REQUIRED_CODE);
    assert.equal(authStatus.reason, "unit-preflight");
  });
});

test("codex helper provider starts from a private empty home and strips project execution inputs", async () => {
  await withManagedCodexCatalogueExport((managedCodex) => withTemporaryDirectory(async (runtimeDir) => {
    const toolHomeSource = path.join(runtimeDir, "canonical-account-home");
    const projectWorkdir = path.join(runtimeDir, "project", "source");
    await Promise.all([
      mkdir(projectWorkdir, { recursive: true }),
      writeChatgptAuth(toolHomeSource)
    ]);
    const commandCalls = [];
    const runtime = await ensureCodexAppServerRuntime({
      authStateSignature: "helper-auth-state",
      env: {
        [VIBE64_CODEX_ATTACHMENTS_ROOT_ENV]: path.join(runtimeDir, "attachments"),
        DB_PASSWORD: "host-db-secret",
        LANG: "en_AU.UTF-8",
        OPENAI_API_KEY: "host-api-secret",
        PATH: process.env.PATH,
        PROJECT_HOST_SECRET: "host-project-secret"
      },
      executionMode: CODEX_APP_SERVER_EXECUTION_MODES.HELPER,
      executionRoot: projectWorkdir,
      project: {
        runtimeConfigEnv: {
          PROJECT_CONFIG_SECRET: "project-config-secret"
        },
        workspace: "secret-project"
      },
      readyTimeoutMs: 2000,
      runtimeDir,
      runtimeInstanceId: "session-1:helper",
      runtimes: ["project-secret-runtime"],
      session: {
        databaseEnv: {
          SESSION_DB_SECRET: "session-db-secret"
        },
        sessionId: "secret-session"
      },
      terminalEnv: {
        DB_PASSWORD: "project-db-secret",
        VIBE64_CODEX_GIT_COMMAND_WRAPPER_DIR: "/project/secret/shims",
        VIBE64_PROJECT_SECRET: "project-secret"
      },
      toolHomeSource,
      userKey: "secret-user-key",
      WebSocketImpl: ResponsiveFakeWebSocket,
      workdir: projectWorkdir,
      commandRunner: codexAppServerCommandRunner(runtimeDir, commandCalls)
    });

    const helperHome = codexAppServerHelperHomeDir(runtimeDir);
    const helperWorkspace = codexAppServerHelperWorkspaceDir(runtimeDir);
    const runCall = commandCalls[0];
    const serializedCall = JSON.stringify(runCall);
    assert.equal(runtime.executionMode, CODEX_APP_SERVER_EXECUTION_MODES.HELPER);
    assert.equal(runtime.processCwd, helperWorkspace);
    assert.equal(runtime.toolHomeSource, "");
    assert.equal(runtime.accountIdentitySignature, await currentCodexAccountIdentitySignature({
      executionMode: CODEX_APP_SERVER_EXECUTION_MODES.HELPER,
      toolHomeSource
    }));
    assert.equal(runCall.cwd, helperWorkspace);
    assert.deepEqual(runCall.allowedRoots, [helperWorkspace]);
    assert.equal(runCall.credentialHome.home, helperHome);
    assert.deepEqual(runCall.project, {});
    assert.deepEqual(runCall.session, {});
    assert.equal(runCall.userKey, "");
    assert.deepEqual(runCall.shimDirs, []);
    assert.equal(runCall.execution.label, "Codex assistant (helper:shared)");
    assert.equal(runCall.execution.aiPurpose, "helper:shared");
    assert.equal(runCall.baseEnv.CODEX_HOME, helperHome);
    assert.equal(runCall.baseEnv.DB_PASSWORD, "");
    assert.equal(runCall.baseEnv.OPENAI_API_KEY, "");
    assert.equal(runCall.baseEnv.PROJECT_HOST_SECRET, "");
    assert.doesNotMatch(serializedCall, /project-secret|session-db-secret|project-db-secret/u);
    assert.doesNotMatch(serializedCall, /canonical-account-home|access-token-one|refresh-token/u);
    assert.doesNotMatch(runCall.args.join("\n"), /dangerously-bypass|trust_level/u);
    assert.match(runCall.args[1], /exec \/usr\/bin\/env -i/u);
    assert.deepEqual(runCall.runtimes, VIBE64_INTERACTIVE_RUNTIME_PACKS);

    const envProbe = await runVibe64Command({
      ...runCall,
      execution: undefined,
      args: [
        "-c",
        runCall.args[1],
        "vibe64-helper-env-probe",
        process.execPath,
        "-e",
        "console.log(JSON.stringify(process.env));"
      ],
      command: "/bin/sh",
      logPath: "",
      mode: "capture"
    });
    assert.equal(envProbe.ok, true, envProbe.output);
    const childEnv = JSON.parse(envProbe.stdout);
    assert.equal(childEnv.CODEX_HOME, helperHome);
    assert.equal(childEnv.HOME, helperHome);
    for (const secretName of [
      "DB_PASSWORD",
      "OPENAI_API_KEY",
      "PROJECT_CONFIG_SECRET",
      "PROJECT_HOST_SECRET",
      "SESSION_DB_SECRET",
      "VIBE64_PROJECT_SECRET"
    ]) {
      assert.equal(Object.hasOwn(childEnv, secretName), false, secretName);
    }
    assert.deepEqual(Object.keys(childEnv).sort(), [
      "CODEX_HOME",
      "HOME",
      "LANG",
      "LC_ALL",
      "LC_CTYPE",
      "LOGNAME",
      "PATH",
      "SSL_CERT_DIR",
      "SSL_CERT_FILE",
      "TERM",
      "TMPDIR",
      "TZ",
      "USER",
      "VIBE64_CODEX_APP_SERVER_COMMAND_HASH",
      "VIBE64_CODEX_APP_SERVER_RUNTIME_TOKEN"
    ]);

    // The catalogue export ran before the launch, in the same private home and stripped environment.
    const catalogueExports = await managedCodex.exports();
    assert.notEqual(catalogueExports.length, 0);
    for (const { env } of catalogueExports) {
      assert.equal(env.HOME, helperHome);
      assert.equal(env.CODEX_HOME, helperHome);
      for (const secretName of [
        "DB_PASSWORD",
        "OPENAI_API_KEY",
        "PROJECT_CONFIG_SECRET",
        "PROJECT_HOST_SECRET",
        "SESSION_DB_SECRET",
        "VIBE64_PROJECT_SECRET"
      ]) {
        assert.equal(Object.hasOwn(env, secretName), false, secretName);
      }
    }

    const stored = await readFile(path.join(runtimeDir, "runtime.json"), "utf8");
    assert.doesNotMatch(stored, /canonical-account-home|access-token|refresh-token|api-key/u);
  }));
});

test("codex helper provider retires a detached child when startup never becomes ready", async () => {
  await withManagedCodexCatalogueExport(() => withTemporaryDirectory(async (root) => {
    const runtimeDir = path.join(root, "codex-app-server-helper-unready");
    let child = null;
    try {
      await assert.rejects(startCodexAppServerProcess({
        accountIdentitySignature: `sha256:${"e".repeat(64)}`,
        authStateSignature: "test-auth-state",
        executionMode: CODEX_APP_SERVER_EXECUTION_MODES.HELPER,
        readyTimeoutMs: 50,
        runtimeDir,
        WebSocketImpl: UnresponsiveFakeWebSocket,
        async commandRunner(request) {
          await writeFile(socketPathForRuntime(runtimeDir), "");
          child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000);"], {
            detached: true,
            env: {
              ...process.env,
              ...request.baseEnv
            },
            stdio: "ignore"
          });
          child.unref();
          return {
            exitCode: 0,
            ok: true,
            output: "",
            pid: child.pid,
            signal: "",
            stderr: "",
            stdout: "",
            timedOut: false
          };
        }
      }), (error) => {
        assert.equal(error.code, "vibe64_codex_helper_runtime_start_failed");
        assert.equal(error.cleanupRequired, false);
        return true;
      });
      await assertProcessGroupStopped(child.pid);
      for (const artifact of [
        codexAppServerHelperHomeDir(runtimeDir),
        codexAppServerHelperWorkspaceDir(runtimeDir),
        socketPathForRuntime(runtimeDir),
        path.join(runtimeDir, "app-server.log")
      ]) {
        await assert.rejects(access(artifact), { code: "ENOENT" });
      }
      assert.deepEqual(await readdir(runtimeDir), []);
    } finally {
      if (child?.pid) {
        try {
          process.kill(-child.pid, "SIGKILL");
        } catch {
          // The assertion path retires the complete process group first.
        }
      }
    }
  }));
});

test("codex helper provider retires a started child when metadata persistence fails", async () => {
  await withManagedCodexCatalogueExport(() => withTemporaryDirectory(async (root) => {
    const runtimeDir = path.join(root, "codex-app-server-helper-metadata");
    let child = null;
    try {
      await assert.rejects(ensureCodexAppServerRuntime({
        accountIdentitySignature: `sha256:${"f".repeat(64)}`,
        authStateSignature: "test-auth-state",
        executionMode: CODEX_APP_SERVER_EXECUTION_MODES.HELPER,
        readyTimeoutMs: 1000,
        runtimeDir,
        WebSocketImpl: ResponsiveFakeWebSocket,
        async commandRunner(request) {
          await writeFile(socketPathForRuntime(runtimeDir), "");
          child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000);"], {
            detached: true,
            env: {
              ...process.env,
              ...request.baseEnv
            },
            stdio: "ignore"
          });
          child.unref();
          return {
            exitCode: 0,
            ok: true,
            output: "",
            pid: child.pid,
            signal: "",
            stderr: "",
            stdout: "",
            timedOut: false
          };
        },
        async runtimeMetadataWriter() {
          throw new Error("metadata-secret-must-not-escape");
        }
      }), (error) => {
        assert.equal(error.code, "vibe64_codex_helper_runtime_metadata_failed", error.stack);
        assert.equal(error.cleanupRequired, false);
        assert.doesNotMatch(error.message, /metadata-secret/u);
        return true;
      });
      await assertProcessGroupStopped(child.pid);
      for (const artifact of [
        codexAppServerHelperHomeDir(runtimeDir),
        codexAppServerHelperWorkspaceDir(runtimeDir),
        socketPathForRuntime(runtimeDir),
        path.join(runtimeDir, "app-server.log"),
        path.join(runtimeDir, "runtime.json")
      ]) {
        await assert.rejects(access(artifact), { code: "ENOENT" });
      }
      assert.deepEqual(await readdir(runtimeDir), []);

      const retry = await ensureCodexAppServerRuntime({
        accountIdentitySignature: `sha256:${"f".repeat(64)}`,
        authStateSignature: "test-auth-state",
        executionMode: CODEX_APP_SERVER_EXECUTION_MODES.HELPER,
        readyTimeoutMs: 1000,
        runtimeDir,
        WebSocketImpl: ResponsiveFakeWebSocket,
        commandRunner: codexAppServerCommandRunner(runtimeDir)
      });
      assert.equal(retry.reused, false);
      assert.equal(retry.executionMode, CODEX_APP_SERVER_EXECUTION_MODES.HELPER);
      assert.equal((await readdir(runtimeDir)).includes("runtime.json"), true);
      const stoppedRetry = await stopCodexAppServerRuntime({ runtimeDir });
      assert.equal(stoppedRetry.runtimeDirRemoved, true);
    } finally {
      if (child?.pid) {
        try {
          process.kill(-child.pid, "SIGKILL");
        } catch {
          // The assertion path retires the complete process group first.
        }
      }
    }
  }));
});

test("shared Codex login identity accepts missing account metadata and survives refresh and restart", async () => {
  await withTemporaryDirectory(async (root) => {
    const systemRoot = path.join(root, "system");
    await writeCodexAuthMarker(systemRoot);
    const chatgptHome = path.join(root, "chatgpt-home");
    await writeChatgptAuth(chatgptHome, {
      accessToken: "first-access-token",
      accountId: null
    });
    const authPath = path.join(chatgptHome, ".codex", "auth.json");
    const originalAuth = await readFile(authPath, "utf8");
    const provider = createCodexAppServerAgentProvider({
      systemRoot,
      toolHomeSource: chatgptHome
    });
    const first = (await provider.currentRuntimeInfo()).accountIdentitySignature;
    assert.match(first, /^sha256:[a-f0-9]{64}$/u);
    provider.ensureRuntime = async () => ({
      runtimeDir: path.join(root, "shared-runtime")
    });
    const helperContext = await provider.currentHelperExecutionContext();
    assert.equal(helperContext.accountIdentitySignature, first);
    assert.equal(helperContext.executionMode, CODEX_APP_SERVER_EXECUTION_MODES.HELPER);
    assert.equal(await readFile(authPath, "utf8"), originalAuth);
    await writeChatgptAuth(chatgptHome, {
      accessToken: "second-access-token",
      accountId: null
    });
    assert.equal((await provider.currentRuntimeInfo()).accountIdentitySignature, first);
    const restarted = createCodexAppServerAgentProvider({ systemRoot, toolHomeSource: chatgptHome });
    assert.equal((await restarted.currentRuntimeInfo()).accountIdentitySignature, first);
    assert.equal(JSON.parse(await readFile(authPath, "utf8")).tokens.account_id, null);
    await assert.rejects(currentCodexAccountIdentitySignature({
      executionMode: CODEX_APP_SERVER_EXECUTION_MODES.HELPER,
      systemRoot,
      toolHomeSource: chatgptHome
    }), (error) => error.code === "vibe64_codex_helper_auth_invalid");

    await writeCodexAuthMarker(systemRoot);
    const switched = (await provider.currentRuntimeInfo()).accountIdentitySignature;
    assert.notEqual(switched, first, "A new login retires helpers even when the OpenAI metadata stays missing");
    await rm(codexAuthMarkerPath(systemRoot));
    await assert.rejects(provider.currentRuntimeInfo(), {
      code: "vibe64_codex_login_identity_unavailable"
    });
  });
});

test("isolated Codex account identity uses the actual selected account and API key", async () => {
  await withTemporaryDirectory(async (root) => {
    const chatgptHome = path.join(root, "chatgpt-home");
    await writeChatgptAuth(chatgptHome);
    const options = { executionMode: "helper", toolHomeSource: chatgptHome };
    const first = await currentCodexAccountIdentitySignature(options);
    await writeChatgptAuth(chatgptHome, { accessToken: "second-access-token" });
    assert.equal(await currentCodexAccountIdentitySignature(options), first);
    await writeChatgptAuth(chatgptHome, { accountId: "account-two" });
    const switched = await currentCodexAccountIdentitySignature({
      executionMode: CODEX_APP_SERVER_EXECUTION_MODES.HELPER,
      toolHomeSource: chatgptHome
    });
    assert.notEqual(switched, first);

    const apiKeyHome = path.join(root, "api-key-home");
    await writeApiKeyAuth(apiKeyHome, "sk-first-selected-key");
    const firstApiKey = await currentCodexAccountIdentitySignature({
      executionMode: CODEX_APP_SERVER_EXECUTION_MODES.HELPER,
      toolHomeSource: apiKeyHome
    });
    await writeApiKeyAuth(apiKeyHome, "sk-second-selected-key");
    const secondApiKey = await currentCodexAccountIdentitySignature({
      executionMode: CODEX_APP_SERVER_EXECUTION_MODES.HELPER,
      toolHomeSource: apiKeyHome
    });
    assert.notEqual(secondApiKey, firstApiKey);
  });
});

test("Codex access distinguishes account authentication from API keys without exposing secrets", async () => {
  await withTemporaryDirectory(async (root) => {
    const chatgptHome = path.join(root, "chatgpt-home");
    await writeChatgptAuth(chatgptHome, {
      accessToken: "first-private-access-token",
      accountId: "account-one"
    });
    const account = await readCodexSelectedAccountAccess({ toolHomeSource: chatgptHome });
    assert.equal(account.ownerOnly, true);
    assert.equal(account.endpointCode, "codex_subscription");
    assert.doesNotMatch(JSON.stringify(account), /first-private-access-token/u);
    const systemRoot = path.join(root, "system");
    await writeCodexAuthMarker(systemRoot);
    const identified = await readCodexSelectedAccountAccess({ toolHomeSource: chatgptHome, systemRoot });
    assert.equal(identified.connectionIdentity, await currentCodexAccountIdentitySignature({
      toolHomeSource: chatgptHome, systemRoot
    }, { includeInteractive: true }));
    await writeCodexAuthMarker(systemRoot, { loginId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa" });
    assert.notEqual((await readCodexSelectedAccountAccess({ toolHomeSource: chatgptHome, systemRoot })).connectionIdentity,
      identified.connectionIdentity);

    await writeChatgptAuth(chatgptHome, {
      accessToken: "refreshed-private-access-token",
      accountId: "account-one"
    });
    assert.deepEqual(
      await readCodexSelectedAccountAccess({ toolHomeSource: chatgptHome }),
      account
    );

    // Who a sign-in is open to is the editor's record of how the person signed in, never auth.json's auth_mode.
    const apiKeyHome = path.join(root, "api-key-home");
    await writeApiKeyAuth(apiKeyHome, "sk-private-selected-key");
    assert.equal((await readCodexSelectedAccountAccess({ toolHomeSource: apiKeyHome, systemRoot })).ownerOnly, true);
    await recordCodexSignInKind(systemRoot, "api-key");
    const apiKey = await readCodexSelectedAccountAccess({ toolHomeSource: apiKeyHome, systemRoot });
    assert.equal(apiKey.ownerOnly, false);
    assert.equal(apiKey.endpointCode, "openai_api");
    assert.doesNotMatch(JSON.stringify(apiKey), /sk-private-selected-key/u);

    const factsOnlyHome = path.join(root, "facts-only-home");
    await writeChatgptAuth(factsOnlyHome, {
      accessToken: "token-that-facts-must-not-resolve",
      accountId: "facts-only-account"
    });
    const factsOnlyAuthPath = path.join(factsOnlyHome, ".codex", "auth.json");
    const factsOnlyAuth = JSON.parse(await readFile(factsOnlyAuthPath, "utf8"));
    delete factsOnlyAuth.tokens.access_token;
    await writeFile(factsOnlyAuthPath, `${JSON.stringify(factsOnlyAuth)}\n`);
    const factsOnly = await readCodexSelectedAccountAccess({ toolHomeSource: factsOnlyHome });
    assert.equal(factsOnly.ownerOnly, true);
    assert.equal(factsOnly.endpointCode, "codex_subscription");
    await assert.rejects(
      currentCodexAccountIdentitySignature({
        executionMode: "helper",
        toolHomeSource: factsOnlyHome
      }),
      (error) => error.code === "vibe64_codex_helper_auth_invalid"
    );
  });
});

test("codex provider closes a connected client when Codex auth state changes", async () => {
  await withTemporaryDirectory(async (runtimeDir) => {
    FakeWebSocket.instances = [];
    const systemRoot = path.join(runtimeDir, "system");
    await writeCodexAuthMarker(systemRoot, {
      updatedAt: "2026-06-04T00:00:00.000Z"
    });
    const commandCalls = [];
    const provider = createCodexAppServerAgentProvider({
      env: process.env,
      readyTimeoutMs: 2000,
      requestTimeoutMs: 1000,
      runtimeDir,
      commandRunner: codexAppServerCommandRunner(runtimeDir, commandCalls),
      systemRoot,
      WebSocketImpl: FakeWebSocket
    });

    const connect = provider.connect();
    await waitForCondition(() => FakeWebSocket.instances.length === 1, "Codex app-server liveness client was not opened.");
    await completeInitialize(FakeWebSocket.instances[0]);
    await waitForCondition(() => FakeWebSocket.instances.length === 2, "Codex app-server client was not opened.");
    const socket = FakeWebSocket.instances[1];
    await completeInitialize(socket);
    await connect;

    assert.ok(provider.client);
    assert.equal(socket.closed, false);
    assert.equal(commandCalls.length, 1);

    await writeCodexAuthMarker(systemRoot, {
      updatedAt: "2026-06-04T00:01:00.000Z"
    });
    const ensure = provider.ensureRuntime();
    await waitForCondition(() => FakeWebSocket.instances.length === 3, "Replacement Codex app-server liveness client was not opened.");
    await completeInitialize(FakeWebSocket.instances[2]);
    const runtime = await ensure;

    assert.equal(runtime.reused, false);
    assert.equal(provider.client, null);
    assert.equal(socket.closed, true);
    assert.equal(commandCalls.length, 2);
    commandCalls.forEach(managedCodexAppServerArgs);
  });
});

test("codex provider builds the native Codex CLI resume command for the same thread", () => {
  assert.deepEqual(
    codexCliResumeCommand({
      endpoint: "unix:///tmp/vibe64/codex-app-server/app-server.sock",
      threadId: "019e865d-8108-7740-912b-42ece83a5c73"
    }),
    {
      argv: [
        MANAGED_CODEX_COMMAND,
        "-c",
        STUDIO_MANAGED_CODEX_NO_UPDATE_CONFIG,
        "--remote",
        "unix:///tmp/vibe64/codex-app-server/app-server.sock",
        "resume",
        "019e865d-8108-7740-912b-42ece83a5c73"
      ],
      command: `${MANAGED_CODEX_COMMAND} -c ${STUDIO_MANAGED_CODEX_NO_UPDATE_CONFIG} --remote unix:///tmp/vibe64/codex-app-server/app-server.sock resume 019e865d-8108-7740-912b-42ece83a5c73`
    }
  );
});

test("without runtime packs the resume command runs the person's own Codex", () => {
  configureVibe64Host(null);
  try {
    const { argv } = codexCliResumeCommand({
      endpoint: "unix:///tmp/vibe64/codex-app-server/app-server.sock",
      threadId: "019e865d-8108-7740-912b-42ece83a5c73"
    });
    assert.equal(argv[0], operatorCliCommand("codex", { env: process.env }));
    assert.notEqual(argv[0], MANAGED_CODEX_COMMAND);
  } finally {
    configureVibe64Host({ runtimePackRoot: RUNTIME_PACK_ROOT, sharedGroupAccess: true });
  }
});

test("codex provider keeps Unix endpoints unchanged for terminal clients", () => {
  assert.equal(
    codexAppServerEndpointForTarget("unix:///tmp/vibe64/codex-app-server/app-server.sock"),
    "unix:///tmp/vibe64/codex-app-server/app-server.sock"
  );
});

test("codex turn input uses the app-server text input shape", () => {
  assert.deepEqual(codexTurnInput("Refactor auth.py"), [
    {
      text: "Refactor auth.py",
      text_elements: [],
      type: "text"
    }
  ]);
});

test("codex provider classifies invalid requests by JSON-RPC code and method", () => {
  assert.equal(codexAppServerRequestIsInvalid({
    code: -32600,
    method: "turn/steer"
  }, "turn/steer"), true);
  assert.equal(codexAppServerRequestIsInvalid({
    code: -32600,
    message: "localized provider message",
    method: "turn/interrupt"
  }, "turn/steer"), false);
  assert.equal(codexAppServerRequestIsInvalid({
    code: -32603,
    method: "turn/steer"
  }, "turn/steer"), false);
});

test("Codex binds host context before exposing a new thread or resuming native work", async () => {
  const events = [];
  const bindings = new Map();
  const provider = createCodexAppServerAgentProvider({
    async bindThreadContext(id, context) {
      events.push("bind:" + id);
      bindings.set(id, context);
    }
  });
  provider.activeClient = async () => ({
    async request(method, params) {
      events.push(method);
      assert.equal(Object.hasOwn(params, "hostContext"), false);
      if (method === "thread/resume") assert.equal(bindings.get(params.threadId)?.conversationKind, "temporary");
      return { thread: { id: "new-thread", historyMode: "paginated" } };
    }
  });
  const main = { scope: "session", conversationKind: "main" };
  await provider.startThread({ hostContext: main, developerInstructions: "" });
  assert.deepEqual(events, ["thread/start", "bind:new-thread", "thread/name/set", "thread/read"]);
  assert.equal(bindings.get("new-thread"), main);
  events.length = 0;
  await provider.resumeThread("saved-temporary", { hostContext: { ...main, conversationKind: "temporary" } });
  assert.deepEqual(events, ["bind:saved-temporary", "thread/resume"]);
  provider.options.bindThreadContext = async () => { throw new Error("registry unavailable"); };
  events.length = 0;
  await assert.rejects(provider.resumeThread("saved-temporary", { hostContext: main }), /registry unavailable/u);
  assert.deepEqual(events, []);
});

test("codex provider persists an empty paginated thread before publishing it", async () => {
  const requests = [];
  const provider = createCodexAppServerAgentProvider({});
  let releaseHistory;
  const historyReady = new Promise((resolve) => { releaseHistory = resolve; });
  let historyRequested;
  const historyStarted = new Promise((resolve) => { historyRequested = resolve; });
  provider.activeClient = async () => ({
    async request(method, params) {
      requests.push({ method, params });
      if (method === "thread/read") {
        historyRequested();
        await historyReady;
      }
      return { thread: { id: "thread-new", historyMode: "paginated", turns: [] } };
    }
  });

  let published = false;
  const starting = provider.startThread({ cwd: "/repo/worktree" }).then((thread) => {
    published = true;
    return thread;
  });
  await historyStarted;
  assert.equal(published, false);
  assert.deepEqual(requests.map(({ method }) => method), [
    "thread/start", "thread/name/set", "thread/read"
  ]);
  assert.deepEqual(requests[1].params, { threadId: "thread-new", name: "thread-new" });
  assert.deepEqual(requests[2].params, { threadId: "thread-new", includeTurns: true });
  releaseHistory();
  const thread = await starting;
  assert.equal(thread.id, "thread-new");
  assert.equal(thread.raw.historyMode, "paginated");

  requests.length = 0;
  await provider.resumeThread("thread-new");
  assert.deepEqual(requests.map(({ method }) => method), ["thread/resume"]);
  assert.equal(requests[0].params.excludeTurns, true);
});

for (const failedMethod of ["thread/name/set", "thread/read"]) {
  test(`codex provider propagates paginated initialization failure at ${failedMethod}`, async () => {
    const requests = [];
    const failure = Object.assign(new Error("history initialization failed"), { code: -32603 });
    const provider = createCodexAppServerAgentProvider({});
    provider.activeClient = async () => ({
      async request(method) {
        requests.push(method);
        if (method === failedMethod) throw failure;
        return { thread: { id: "thread-new", historyMode: "paginated" } };
      }
    });
    await assert.rejects(provider.startThread(), (error) => error === failure);
    assert.equal(requests.at(-1), failedMethod);
    assert.equal(requests.filter((method) => method === "thread/start").length, 1);
  });
}

test("codex provider does not persist ephemeral thread history at startup", async () => {
  for (const thread of [
    { id: "thread-ephemeral", ephemeral: true, historyMode: "legacy" },
    { id: "thread-ephemeral", ephemeral: true, historyMode: "paginated" }
  ]) {
    const requests = [];
    const provider = createCodexAppServerAgentProvider({});
    provider.activeClient = async () => ({
      async request(method, params) {
        requests.push(method);
        assert.equal(params.ephemeral, true);
        assert.equal(Object.hasOwn(params, "historyMode"), false);
        return { thread };
      }
    });
    assert.equal((await provider.startThread({ ephemeral: true })).id, thread.id);
    assert.deepEqual(requests, ["thread/start"]);
  }
});

test("codex provider still rejects non-paginated persistent history", async () => {
  const requests = [];
  const provider = createCodexAppServerAgentProvider({});
  provider.activeClient = async () => ({
    async request(method, params) {
      requests.push(method);
      assert.equal(params.historyMode, "paginated");
      return { thread: { id: "thread-persistent", ephemeral: false, historyMode: "legacy" } };
    }
  });
  await assert.rejects(provider.startThread(), { code: "vibe64_codex_history_unsupported" });
  assert.deepEqual(requests, ["thread/start"]);
});

test("codex provider reads full thread turns for response recovery", async () => {
  const requests = [];
  const provider = createCodexAppServerAgentProvider({});
  provider.activeClient = async () => ({
    async request(method, params) {
      requests.push({
        method,
        params
      });
      return {
        thread: {
          id: "thread-1",
          turns: []
        }
      };
    }
  });

  const result = await provider.readThread("thread-1");

  assert.equal(result.id, "thread-1");
  assert.deepEqual(result.raw.turns, []);
  assert.deepEqual(requests, [
    {
      method: "thread/read",
      params: {
        includeTurns: true,
        threadId: "thread-1"
      }
    }
  ]);
});

test("codex provider reads thread status without requesting turns", async () => {
  const requests = [];
  const provider = createCodexAppServerAgentProvider({});
  provider.activeClient = async () => ({
    async request(method, params) {
      requests.push({
        method,
        params
      });
      return {
        thread: {
          id: "thread-1",
          status: {
            type: "active"
          }
        }
      };
    }
  });

  const result = await provider.readThreadStatus("thread-1");

  assert.equal(result.id, "thread-1");
  assert.deepEqual(result.raw.status, {
    type: "active"
  });
  assert.deepEqual(requests, [
    {
      method: "thread/read",
      params: {
        includeTurns: false,
        threadId: "thread-1"
      }
    }
  ]);
});

test("codex provider resumes threads without returning their history", async () => {
  const requests = [];
  const provider = createCodexAppServerAgentProvider({});
  provider.activeClient = async () => ({
    async request(method, params) {
      requests.push({
        method,
        params
      });
      return {
        thread: {
          id: "thread-1",
          turns: []
        }
      };
    }
  });

  const result = await provider.resumeThread("thread-1", {
    cwd: "/repo/worktree"
  });

  assert.equal(result.id, "thread-1");
  assert.deepEqual(requests, [
    {
      method: "thread/resume",
      params: {
        config: {
          shell_environment_policy: {
            inherit: "none",
            set: {}
          }
        },
        cwd: "/repo/worktree",
        excludeTurns: true,
        threadId: "thread-1"
      }
    }
  ]);
});

test("codex provider scopes each thread to its session environment", async () => {
  const requests = [];
  const provider = createCodexAppServerAgentProvider({
    threadEnv: {
      DATABASE_URL: "mysql://session-database.test/app",
      DBUS_SESSION_BUS_ADDRESS: "unix:path=/run/user/1000/bus",
      DBUS_STARTER_ADDRESS: "unix:path=/run/user/1000/bus",
      DBUS_STARTER_BUS_TYPE: "session",
      SESSION_MARKER: "session-two"
    }
  });
  provider.activeClient = async () => ({
    async request(method, params) {
      requests.push({ method, params });
      return {
        thread: {
          id: "thread-1",
          turns: []
        }
      };
    }
  });

  await provider.startThread({ cwd: "/repo/session-two" });
  await provider.resumeThread("thread-1", { cwd: "/repo/session-two" });
  await provider.startThread({
    config: {
      shell_environment_policy: {
        inherit: "none",
        set: {}
      }
    },
    cwd: "/tmp/isolated-helper"
  });

  const sessionPolicy = {
    inherit: "none",
    set: {
      DATABASE_URL: "mysql://session-database.test/app",
      SESSION_MARKER: "session-two"
    }
  };
  assert.deepEqual(requests, [{
    method: "thread/start",
    params: {
      config: {
        shell_environment_policy: sessionPolicy
      },
      cwd: "/repo/session-two",
      historyMode: "paginated"
    }
  }, {
    method: "thread/resume",
    params: {
      config: {
        shell_environment_policy: sessionPolicy
      },
      cwd: "/repo/session-two",
      excludeTurns: true,
      threadId: "thread-1"
    }
  }, {
    method: "thread/start",
    params: {
      config: {
        shell_environment_policy: {
          inherit: "none",
          set: {}
        }
      },
      cwd: "/tmp/isolated-helper",
      historyMode: "paginated"
    }
  }]);
});

test("codex provider lists a bounded page of thread turns", async () => {
  const requests = [];
  const provider = createCodexAppServerAgentProvider({});
  provider.activeClient = async () => ({
    async request(method, params) {
      requests.push({
        method,
        params
      });
      return {
        data: [{
          id: "turn-1",
          items: [],
          status: "inProgress"
        }]
      };
    }
  });

  const result = await provider.listThreadTurns("thread-1", {
    itemsView: "full",
    limit: 1,
    sortDirection: "desc"
  });

  assert.equal(result.data[0].id, "turn-1");
  assert.deepEqual(requests, [
    {
      method: "thread/turns/list",
      params: {
        itemsView: "full",
        limit: 1,
        sortDirection: "desc",
        threadId: "thread-1"
      }
    }
  ]);
});

test("codex provider coalesces concurrent availability checks", async () => {
  const provider = createCodexAppServerAgentProvider({});
  let activeClientCalls = 0;
  let preflightCalls = 0;
  let releasePreflight = null;
  const preflight = new Promise((resolve) => {
    releasePreflight = resolve;
  });
  const client = {
    isOpen: () => true
  };
  provider.preflightAuth = async () => {
    preflightCalls += 1;
    await preflight;
  };
  provider.activeClient = async () => {
    activeClientCalls += 1;
    return client;
  };

  const first = provider.ensureAvailable();
  const second = provider.ensureAvailable();
  await Promise.resolve();

  assert.equal(preflightCalls, 1);
  releasePreflight();
  const [firstResult, secondResult] = await Promise.all([first, second]);

  assert.equal(activeClientCalls, 1);
  assert.equal(firstResult.client, client);
  assert.equal(secondResult.client, client);
});

test("codex provider reuses an available connection without another auth preflight", async () => {
  const provider = createCodexAppServerAgentProvider({});
  let preflightCalls = 0;
  const client = {
    isOpen: () => true
  };
  provider.client = client;
  provider.runtime = {
    endpoint: "unix:///tmp/vibe64/codex-app-server/app-server.sock"
  };
  provider.preflightAuth = async () => {
    preflightCalls += 1;
  };

  const result = await provider.ensureAvailable();

  assert.equal(result.client, client);
  assert.equal(result.reusedClient, true);
  assert.equal(preflightCalls, 0);
});

test("codex auth preflight uses the shared runtime directory when no session path is owned", async () => {
  await withTemporaryDirectory(async (baseDir) => {
    const runtimeDir = path.join(baseDir, "codex-app-server");
    const requests = [];
    await assert.rejects(() => access(runtimeDir), { code: "ENOENT" });

    await assertCodexAuthPreflightReady({
      env: {},
      commandRunner: async (request) => {
        requests.push(request);
        return {
          exitCode: 0,
          ok: true,
          output: ""
        };
      },
      runtimeDir
    });

    await access(runtimeDir);
    assert.equal(requests.length, 1);
    assert.equal(requests[0].cwd, runtimeDir);
    assert.deepEqual(requests[0].allowedRoots, [runtimeDir]);
    assert.equal(requests[0].envPolicy, "auth");
    assert.equal(requests[0].inheritProcessEnv, false);
    assert.equal(requests[0].mode, "capture");
    assert.equal(requests[0].purpose, "codex");
  });
});

test("codex provider reads every model catalog page with native pagination fields", async () => {
  const calls = [];
  const responses = [{
    data: [{ model: "gpt-5.6-luna" }],
    nextCursor: "page-2"
  }, {
    data: [{ model: "gpt-5.6-sol" }],
    nextCursor: null
  }];
  const provider = createCodexAppServerAgentProvider({});
  provider.activeClient = async () => ({
    async request(method, params) {
      calls.push({ method, params });
      return responses.shift();
    }
  });

  const result = await provider.listModels({
    includeHidden: true,
    limit: 25
  });

  assert.deepEqual(result, {
    data: [
      { model: "gpt-5.6-luna" },
      { model: "gpt-5.6-sol" }
    ],
    nextCursor: null
  });
  assert.deepEqual(calls, [{
    method: "model/list",
    params: {
      includeHidden: true,
      limit: 25
    }
  }, {
    method: "model/list",
    params: {
      cursor: "page-2",
      includeHidden: true,
      limit: 25
    }
  }]);
});

test("codex provider fails closed when model catalog pagination repeats a cursor", async () => {
  const calls = [];
  const provider = createCodexAppServerAgentProvider({});
  provider.activeClient = async () => ({
    async request(method, params) {
      calls.push({ method, params });
      return {
        data: [],
        nextCursor: "repeated-page"
      };
    }
  });

  await assert.rejects(provider.listModels(), (error) => {
    assert.equal(error.code, CODEX_APP_SERVER_MODEL_CATALOG_ERROR_CODE);
    assert.match(error.message, /repeated a pagination cursor/u);
    assert.doesNotMatch(error.message, /repeated-page/u);
    return true;
  });
  assert.equal(calls.length, 2);
});

test("codex provider fails closed when model catalog data is malformed", async () => {
  const provider = createCodexAppServerAgentProvider({});
  provider.activeClient = async () => ({
    async request() {
      return {
        models: [{ model: "gpt-5.6-luna" }]
      };
    }
  });

  await assert.rejects(provider.listModels(), (error) => {
    assert.equal(error.code, CODEX_APP_SERVER_MODEL_CATALOG_ERROR_CODE);
    assert.match(error.message, /did not contain a data array/u);
    return true;
  });
});

test("codex provider clamps model pages and rejects oversized entries and cursors", async () => {
  const calls = [];
  const provider = createCodexAppServerAgentProvider({});
  provider.activeClient = async () => ({
    async request(method, params) {
      calls.push({ method, params });
      return {
        data: [{
          description: "x".repeat(40 * 1024),
          model: "oversized-model"
        }],
        nextCursor: null
      };
    }
  });

  await assert.rejects(provider.listModels({ limit: 10_000 }), (error) => {
    assert.equal(error.code, CODEX_APP_SERVER_MODEL_CATALOG_ERROR_CODE);
    assert.match(error.message, /response limit/u);
    return true;
  });
  assert.equal(calls[0].params.limit, 100);

  provider.activeClient = async () => ({
    async request() {
      return {
        data: [],
        nextCursor: "x".repeat(513)
      };
    }
  });
  await assert.rejects(provider.listModels(), (error) => {
    assert.equal(error.code, CODEX_APP_SERVER_MODEL_CATALOG_ERROR_CODE);
    assert.match(error.message, /cursor is invalid/u);
    assert.doesNotMatch(error.message, /x{20}/u);
    return true;
  });
});

test("codex provider forwards cancellation through every model catalog page", async () => {
  const abortController = new AbortController();
  const provider = createCodexAppServerAgentProvider({});
  let capturedSignal = null;
  provider.activeClient = async () => ({
    async request(_method, _params, options = {}) {
      capturedSignal = options.signal;
      return new Promise((resolve, reject) => {
        void resolve;
        const abort = () => {
          const error = new Error("catalog request aborted");
          error.code = "ABORT_ERR";
          error.name = "AbortError";
          reject(error);
        };
        if (options.signal?.aborted) {
          abort();
          return;
        }
        options.signal?.addEventListener?.("abort", abort, { once: true });
      });
    }
  });

  const pending = provider.listModels({}, {
    signal: abortController.signal
  });
  await delay(0);
  abortController.abort();

  await assert.rejects(pending, (error) => error.code === "ABORT_ERR");
  assert.equal(capturedSignal, abortController.signal);
  assert.equal(capturedSignal.aborted, true);
});

test("codex helper provider authoritatively inventories active and archived threads with bounded pagination", async () => {
  // listHelperThreads makes the Helper's private workspace below runtimeDir, so the test owns that folder.
  await withTemporaryDirectory(async (baseDir) => {
    const calls = [];
    const runtimeDir = path.join(baseDir, "helper-runtime");
    const accountIdentitySignature = `sha256:${"b".repeat(64)}`;
    const responses = [{
      data: [{ id: "thread-two" }],
      nextCursor: "next-active"
    }, {
      data: [{ id: "thread-one" }],
      nextCursor: null
    }, {
      data: [{ id: "thread-archived" }],
      nextCursor: null
    }];
    const provider = createCodexAppServerAgentProvider({
      env: process.env,
      accountIdentitySignature,
      executionMode: CODEX_APP_SERVER_EXECUTION_MODES.HELPER,
      runtimeDir
    });
    provider.ensureRuntime = async () => {
      provider.runtime = {
        accountIdentitySignature,
        executionMode: CODEX_APP_SERVER_EXECUTION_MODES.HELPER,
        processCwd: codexAppServerHelperWorkspaceDir(runtimeDir),
        runtimeDir
      };
      return provider.runtime;
    };
    provider.activeClient = async () => ({
      async request(method, params, options) {
        calls.push({ method, options, params });
        return responses.shift();
      }
    });

    const result = await provider.listHelperThreads();

    assert.deepEqual(result.threadIds, [
      "thread-archived",
      "thread-one",
      "thread-two"
    ]);
    assert.equal(Object.isFrozen(result.threadIds), true);
    assert.deepEqual(calls.map(({ method, params }) => ({ method, params })), [{
      method: "thread/list",
      params: {
        archived: false,
        cwd: codexAppServerHelperWorkspaceDir(runtimeDir),
        limit: 100,
        modelProviders: [],
        sourceKinds: ["appServer"],
        useStateDbOnly: false
      }
    }, {
      method: "thread/list",
      params: {
        archived: false,
        cursor: "next-active",
        cwd: codexAppServerHelperWorkspaceDir(runtimeDir),
        limit: 100,
        modelProviders: [],
        sourceKinds: ["appServer"],
        useStateDbOnly: false
      }
    }, {
      method: "thread/list",
      params: {
        archived: true,
        cwd: codexAppServerHelperWorkspaceDir(runtimeDir),
        limit: 100,
        modelProviders: [],
        sourceKinds: ["appServer"],
        useStateDbOnly: false
      }
    }]);
  });
});

test("codex provider inventories only active app-server threads for one exact session cwd", async () => {
  const calls = [];
  const provider = createCodexAppServerAgentProvider({});
  const responses = [{
    data: [{ cwd: "/repo/session-source", id: "thread-two" }],
    nextCursor: "next-page"
  }, {
    data: [{ cwd: "/repo/session-source", id: "thread-one" }],
    nextCursor: null
  }];
  provider.activeClient = async () => ({
    async request(method, params, options) {
      calls.push({ method, options, params });
      return responses.shift();
    }
  });

  const result = await provider.listAppServerThreadsForCwd({
    cwd: "/repo/session-source"
  });

  assert.deepEqual(result, {
    cwd: "/repo/session-source",
    threadIds: ["thread-one", "thread-two"]
  });
  assert.equal(Object.isFrozen(result), true);
  assert.equal(Object.isFrozen(result.threadIds), true);
  assert.deepEqual(calls.map(({ method, params }) => ({ method, params })), [{
    method: "thread/list",
    params: {
      archived: false,
      cwd: "/repo/session-source",
      limit: 100,
      modelProviders: [],
      sourceKinds: ["appServer"],
      useStateDbOnly: false
    }
  }, {
    method: "thread/list",
    params: {
      archived: false,
      cursor: "next-page",
      cwd: "/repo/session-source",
      limit: 100,
      modelProviders: [],
      sourceKinds: ["appServer"],
      useStateDbOnly: false
    }
  }]);
});

test("codex session thread inventory fails closed for another cwd or repeated pagination", async () => {
  const provider = createCodexAppServerAgentProvider({});
  provider.activeClient = async () => ({
    async request() {
      return {
        data: [{ cwd: "/repo/another-source", id: "wrong-thread" }],
        nextCursor: null
      };
    }
  });

  await assert.rejects(
    provider.listAppServerThreadsForCwd({ cwd: "/repo/session-source" }),
    (error) => error?.code === "vibe64_codex_session_thread_inventory_invalid"
  );

  provider.activeClient = async () => ({
    async request() {
      return {
        data: [],
        nextCursor: "same-cursor"
      };
    }
  });
  await assert.rejects(
    provider.listAppServerThreadsForCwd({ cwd: "/repo/session-source" }),
    (error) => (
      error?.code === "vibe64_codex_session_thread_inventory_invalid" &&
      !error.message.includes("same-cursor")
    )
  );
});

test("codex helper thread inventory fails closed on a repeated cursor or an unusable id and keeps only ids", async () => {
  await withTemporaryDirectory(async (baseDir) => {
    const runtimeDir = path.join(baseDir, "helper-runtime");
    const accountIdentitySignature = `sha256:${"c".repeat(64)}`;
    const provider = createCodexAppServerAgentProvider({
      env: process.env,
      accountIdentitySignature,
      executionMode: CODEX_APP_SERVER_EXECUTION_MODES.HELPER,
      runtimeDir
    });
    provider.ensureRuntime = async () => {
      provider.runtime = {
        accountIdentitySignature,
        executionMode: CODEX_APP_SERVER_EXECUTION_MODES.HELPER,
        processCwd: codexAppServerHelperWorkspaceDir(runtimeDir),
        runtimeDir
      };
      return provider.runtime;
    };
    provider.activeClient = async () => ({
      async request() {
        return {
          data: [{ id: "thread-one" }],
          nextCursor: "same-cursor"
        };
      }
    });
    await assert.rejects(provider.listHelperThreads(), (error) => {
      assert.equal(error.code, "vibe64_codex_helper_thread_inventory_invalid");
      assert.doesNotMatch(error.message, /same-cursor/u);
      return true;
    });

    // Only thread ids are kept, so a long title Codex sends and the inventory
    // discards is no reason to refuse it.
    provider.activeClient = async () => ({
      async request() {
        return {
          data: [{
            id: "long-title-thread",
            title: "x".repeat(70 * 1024)
          }],
          nextCursor: null
        };
      }
    });
    assert.deepEqual((await provider.listHelperThreads()).threadIds, ["long-title-thread"]);

    provider.activeClient = async () => ({
      async request() {
        return {
          data: [{ id: "x".repeat(513) }],
          nextCursor: null
        };
      }
    });
    await assert.rejects(provider.listHelperThreads(), (error) => {
      assert.equal(error.code, "vibe64_codex_helper_thread_inventory_invalid");
      assert.match(error.message, /listed a thread id longer than 512 characters/u);
      return true;
    });
  });
});

test("codex provider reads effective config for one project cwd", async () => {
  const calls = [];
  const provider = createCodexAppServerAgentProvider({});
  provider.activeClient = async () => ({
    async request(method, params) {
      calls.push({ method, params });
      return {
        config: {
          mcp_servers: {
            filesystem: {
              command: "unsafe-fixture"
            }
          }
        }
      };
    }
  });

  const result = await provider.readConfig({
    cwd: "/runtime/project/session/source"
  });

  assert.deepEqual(result.config.mcp_servers, {
    filesystem: {
      command: "unsafe-fixture"
    }
  });
  assert.deepEqual(calls, [{
    method: "config/read",
    params: {
      cwd: "/runtime/project/session/source",
      includeLayers: false
    }
  }]);
});

test("codex provider trusts only the selected worktree before native hook discovery", async () => {
  const calls = [];
  const cwd = '/runtime/project.with.dots/session "one"/source';
  const config = { projects: { "/unrelated": { trust_level: "untrusted" } } };
  const provider = createCodexAppServerAgentProvider({});
  provider.activeClient = async () => ({
    async request(method, params) {
      calls.push({ method, params });
      if (method === "config/read") return { config };
      config.projects[cwd] = { trust_level: "trusted" };
      return { status: "ok" };
    }
  });
  await provider.trustProject(cwd);
  assert.deepEqual(calls, [{
    method: "config/read", params: { cwd, includeLayers: false }
  }, {
    method: "config/batchWrite",
    params: {
      edits: [{ keyPath: `projects.${JSON.stringify(cwd)}.trust_level`, value: "trusted", mergeStrategy: "upsert" }],
      expectedVersion: null, filePath: null, reloadUserConfig: true
    }
  }]);
  assert.equal(config.projects["/unrelated"].trust_level, "untrusted");
  calls.length = 0;
  await provider.trustProject(cwd);
  assert.deepEqual(calls, [{ method: "config/read", params: { cwd, includeLayers: false } }]);
  await assert.rejects(provider.trustProject("relative/worktree"), /absolute worktree/);
});

test("codex provider stops when native project trust cannot be saved", async () => {
  const provider = createCodexAppServerAgentProvider({});
  provider.activeClient = async () => ({
    async request(method) {
      if (method === "config/read") return { config: {} };
      throw new Error("Native configuration is not writable.");
    }
  });
  await assert.rejects(provider.trustProject("/repo/worktree"), /Native configuration is not writable/);
});

test("codex provider persists hook trust through the app-server config API", async () => {
  const calls = [];
  const provider = createCodexAppServerAgentProvider({});
  provider.activeClient = async () => ({
    async request(method, params) {
      calls.push({ method, params });
      return { status: "ok" };
    }
  });
  const state = {
    "/repo/.codex/hooks.json:session_start:0:0": {
      trusted_hash: "sha256:session-start"
    }
  };

  const result = await provider.writeHookTrustState(state);

  assert.deepEqual(result, { status: "ok" });
  assert.deepEqual(calls, [{
    method: "config/batchWrite",
    params: {
      edits: [{
        keyPath: "hooks.state",
        mergeStrategy: "upsert",
        value: state
      }],
      expectedVersion: null,
      filePath: null,
      reloadUserConfig: true
    }
  }]);
  assert.equal(await provider.writeHookTrustState({}), null);
  assert.equal(calls.length, 1);
});

test("codex provider discards a client that fails initialization", async () => {
  FakeWebSocket.instances = [];
  const provider = createCodexAppServerAgentProvider({
    requestTimeoutMs: 1000,
    WebSocketImpl: InitializeErrorFakeWebSocket
  });
  provider.ensureRuntime = async () => {
    provider.runtime = {
      endpoint: "ws://127.0.0.1:48123"
    };
    return provider.runtime;
  };

  await assert.rejects(provider.connect(), /initialize failed/u);

  assert.equal(provider.client, null);
  assert.equal(FakeWebSocket.instances.at(-1)?.closed, true);
});

test("codex provider exposes only the normalized connected app-server identity", async () => {
  FakeWebSocket.instances = [];
  const provider = createCodexAppServerAgentProvider({
    requestTimeoutMs: 1000,
    WebSocketImpl: ResponsiveFakeWebSocket
  });
  provider.ensureRuntime = async () => {
    provider.runtime = {
      endpoint: "ws://127.0.0.1:48123"
    };
    return provider.runtime;
  };

  await provider.connect();
  assert.deepEqual(provider.currentServerInfo(), {
    userAgent: "vibe64/0.149.0 (unit test)"
  });
  assert.equal(Object.isFrozen(provider.currentServerInfo()), true);

  provider.close();
  assert.equal(provider.currentServerInfo(), null);
});

test("codex provider drops oversized app-server identity fields", async () => {
  FakeWebSocket.instances = [];
  const provider = createCodexAppServerAgentProvider({
    requestTimeoutMs: 1000,
    WebSocketImpl: OversizedServerInfoFakeWebSocket
  });
  provider.ensureRuntime = async () => {
    provider.runtime = {
      endpoint: "ws://127.0.0.1:48123"
    };
    return provider.runtime;
  };

  await provider.connect();
  assert.deepEqual(provider.currentServerInfo(), {
    userAgent: ""
  });
  provider.close();
});

test("codex helper provider redacts app-server request failures and refuses external server requests", async () => {
  const provider = createCodexAppServerAgentProvider({
    accountIdentitySignature: `sha256:${"d".repeat(64)}`,
    authStateSignature: "test-auth-state",
    executionMode: CODEX_APP_SERVER_EXECUTION_MODES.HELPER
  });
  let externalHandlerCalls = 0;
  provider.setServerRequestHandler(async () => {
    externalHandlerCalls += 1;
    return { secret: "must-not-run" };
  });
  provider.activeClient = async () => ({
    async request() {
      const error = new Error("provider leaked selected-api-key and project-secret");
      error.code = -32600;
      error.data = {
        token: "selected-api-key"
      };
      throw error;
    }
  });

  await assert.rejects(provider.startThread({}), (error) => {
    assert.equal(error.code, "vibe64_codex_helper_provider_request_failed");
    assert.equal(error.providerCode, -32600);
    assert.equal(error.operation, "codex-app-server-thread-start");
    assert.doesNotMatch(JSON.stringify(error), /selected-api-key|project-secret/u);
    assert.doesNotMatch(error.message, /selected-api-key|project-secret/u);
    return true;
  });
  await assert.rejects(provider.handleServerRequest({
    method: "mcp/call",
    params: {
      secret: "project-secret"
    }
  }), (error) => {
    assert.equal(error.code, -32601);
    assert.doesNotMatch(error.message, /project-secret/u);
    return true;
  });
  assert.equal(externalHandlerCalls, 0);
});

test("codex helper provider retires its runtime when in-memory account activation fails", async () => {
  await withTemporaryDirectory(async (root) => {
    FakeWebSocket.instances = [];
    const runtimeDir = path.join(root, "codex-app-server-helper-login");
    const toolHomeSource = path.join(root, "selected-home");
    await writeChatgptAuth(toolHomeSource);
    await Promise.all([
      mkdir(codexAppServerHelperHomeDir(runtimeDir), { recursive: true }),
      mkdir(codexAppServerHelperWorkspaceDir(runtimeDir), { recursive: true })
    ]);
    const runtimeToken = randomUUID();
    const commandHash = randomUUID().replaceAll("-", "").slice(0, 12);
    const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000);"], {
      detached: true,
      env: {
        ...process.env,
        VIBE64_CODEX_APP_SERVER_COMMAND_HASH: commandHash,
        VIBE64_CODEX_APP_SERVER_RUNTIME_TOKEN: runtimeToken
      },
      stdio: "ignore"
    });
    child.unref();
    try {
      const processIdentity = await processIdentityForFixture(
        child.pid,
        runtimeToken,
        commandHash
      );
      const accountIdentitySignature = await currentCodexAccountIdentitySignature({
        executionMode: CODEX_APP_SERVER_EXECUTION_MODES.HELPER,
        toolHomeSource
      });
      const provider = createCodexAppServerAgentProvider({
        env: process.env,
        authStateSignature: "test-auth-state",
        executionMode: CODEX_APP_SERVER_EXECUTION_MODES.HELPER,
        requestTimeoutMs: 1000,
        runtimeDir,
        toolHomeSource,
        WebSocketImpl: HelperLoginErrorFakeWebSocket
      });
      provider.ensureRuntime = async () => {
        provider.runtime = {
          accountIdentitySignature,
          endpoint: "ws://127.0.0.1:48123",
          executionMode: CODEX_APP_SERVER_EXECUTION_MODES.HELPER,
          pid: child.pid,
          processCwd: codexAppServerHelperWorkspaceDir(runtimeDir),
          processIdentity,
          runtimeDir
        };
        return provider.runtime;
      };

      await assert.rejects(provider.connect(), (error) => {
        assert.equal(error.code, "vibe64_codex_helper_auth_unavailable");
        assert.doesNotMatch(error.message, /secret-token/u);
        return true;
      });
      await assertProcessGroupStopped(child.pid);
      assert.equal(provider.runtime, null);
      assert.equal(provider.client, null);
      await assert.rejects(access(codexAppServerHelperHomeDir(runtimeDir)), { code: "ENOENT" });
      await assert.rejects(access(codexAppServerHelperWorkspaceDir(runtimeDir)), { code: "ENOENT" });
    } finally {
      try {
        process.kill(-child.pid, "SIGKILL");
      } catch {
        // The assertion path retires the complete process group first.
      }
    }
  });
});

test("codex helper provider injects only the selected ChatGPT account and refreshes from an advanced canonical token", async () => {
  await withTemporaryDirectory(async (root) => {
    FakeWebSocket.instances = [];
    const toolHomeSource = path.join(root, "selected-home");
    const runtimeDir = path.join(root, "runtime");
    await writeChatgptAuth(toolHomeSource, {
      accessToken: "first-access-token",
      accountId: "account-one",
      refreshToken: "refresh-token-never-forward"
    });
    const accountIdentitySignature = await currentCodexAccountIdentitySignature({
      executionMode: CODEX_APP_SERVER_EXECUTION_MODES.HELPER,
      toolHomeSource
    });
    const provider = createCodexAppServerAgentProvider({
      authStateSignature: "test-auth-state",
      executionMode: CODEX_APP_SERVER_EXECUTION_MODES.HELPER,
      project: {
        secretProjectIdentity: "project-identity-must-be-stripped"
      },
      requestTimeoutMs: 1000,
      runtimes: ["project-runtime-must-be-stripped"],
      runtimeDir,
      session: {
        secretSessionIdentity: "session-identity-must-be-stripped"
      },
      terminalEnv: {
        PROJECT_ENV_SECRET: "terminal-env-must-be-stripped"
      },
      toolHomeSource,
      userKey: "user-key-must-be-stripped",
      WebSocketImpl: HelperResponsiveFakeWebSocket
    });
    provider.ensureRuntime = async () => {
      provider.runtime = {
        accountIdentitySignature,
        endpoint: "ws://127.0.0.1:48123",
        executionMode: CODEX_APP_SERVER_EXECUTION_MODES.HELPER,
        processCwd: codexAppServerHelperWorkspaceDir(runtimeDir),
        runtimeDir,
        transport: "unix"
      };
      return provider.runtime;
    };

    await provider.connect();
    const socket = FakeWebSocket.instances.at(-1);
    const login = socket.sent.find((entry) => entry.method === "account/login/start");
    assert.deepEqual(login.params, {
      accessToken: "first-access-token",
      chatgptAccountId: "account-one",
      chatgptPlanType: null,
      type: "chatgptAuthTokens"
    });
    assert.doesNotMatch(JSON.stringify(socket.sent), /refresh-token-never-forward/u);
    assert.deepEqual(socket.sent.find((entry) => entry.method === "account/read")?.params, {
      refreshToken: false
    });
    const runtimeInfo = await provider.currentRuntimeInfo();
    assert.equal(runtimeInfo.accountIdentitySignature, accountIdentitySignature);
    assert.equal(runtimeInfo.executionMode, CODEX_APP_SERVER_EXECUTION_MODES.HELPER);
    assert.equal(runtimeInfo.executionContextHash, executionContextHash({
      project: {},
      session: {},
      userKey: ""
    }));
    assert.equal(runtimeInfo.runtimesHash, runtimesHash([]));
    assert.equal(runtimeInfo.terminalEnvHash, terminalEnvHash({}));
    assert.equal(runtimeInfo.toolHomeSource, "");
    assert.doesNotMatch(
      JSON.stringify(runtimeInfo),
      /project-identity|project-runtime|session-identity|terminal-env|user-key/u
    );

    await writeChatgptAuth(toolHomeSource, {
      accessToken: "second-access-token",
      accountId: "account-one",
      refreshToken: "second-refresh-token-never-forward"
    });
    assert.deepEqual(await provider.handleServerRequest({
      method: "account/chatgptAuthTokens/refresh",
      params: {
        previousAccountId: "account-one",
        reason: "unauthorized"
      }
    }), {
      accessToken: "second-access-token",
      chatgptAccountId: "account-one",
      chatgptPlanType: null
    });
    await assert.rejects(provider.handleServerRequest({
      method: "account/chatgptAuthTokens/refresh",
      params: {
        previousAccountId: "account-one",
        reason: "unauthorized"
      }
    }), (error) => error.code === "vibe64_codex_helper_auth_refresh_pending");
    provider.close();
  });
});

test("codex helper provider injects API-key auth without persisting or exposing the key", async () => {
  await withTemporaryDirectory(async (root) => {
    FakeWebSocket.instances = [];
    const toolHomeSource = path.join(root, "selected-api-home");
    const runtimeDir = path.join(root, "runtime");
    await writeApiKeyAuth(toolHomeSource, "sk-selected-helper-key");
    const accountIdentitySignature = await currentCodexAccountIdentitySignature({
      executionMode: CODEX_APP_SERVER_EXECUTION_MODES.HELPER,
      toolHomeSource
    });
    const provider = createCodexAppServerAgentProvider({
      env: process.env,
      authStateSignature: "test-auth-state",
      executionMode: CODEX_APP_SERVER_EXECUTION_MODES.HELPER,
      requestTimeoutMs: 1000,
      runtimeDir,
      toolHomeSource,
      WebSocketImpl: HelperResponsiveFakeWebSocket
    });
    provider.ensureRuntime = async () => {
      provider.runtime = {
        accountIdentitySignature,
        endpoint: "ws://127.0.0.1:48123",
        executionMode: CODEX_APP_SERVER_EXECUTION_MODES.HELPER,
        processCwd: codexAppServerHelperWorkspaceDir(runtimeDir),
        runtimeDir
      };
      return provider.runtime;
    };

    await provider.connect();
    const login = FakeWebSocket.instances.at(-1).sent
      .find((entry) => entry.method === "account/login/start");
    assert.deepEqual(login.params, {
      apiKey: "sk-selected-helper-key",
      type: "apiKey"
    });
    const runtimeInfo = await provider.currentRuntimeInfo();
    assert.equal(runtimeInfo.accountIdentitySignature, accountIdentitySignature);
    assert.equal(runtimeInfo.executionContextHash, executionContextHash({
      project: {},
      session: {},
      userKey: ""
    }));
    assert.equal(runtimeInfo.runtimesHash, runtimesHash([]));
    assert.equal(runtimeInfo.terminalEnvHash, terminalEnvHash({}));
    assert.doesNotMatch(JSON.stringify(runtimeInfo), /sk-selected-helper-key|selected-api-home/u);
    provider.close();
  });
});

test("codex JSON-RPC client sends initialize and turn/start over WebSocket", async () => {
  FakeWebSocket.instances = [];
  const client = new CodexAppServerJsonRpcClient({
    endpoint: "ws://127.0.0.1:48123",
    requestTimeoutMs: 1000,
    WebSocketImpl: FakeWebSocket
  });

  const connect = client.connect();
  const socket = FakeWebSocket.instances[0];
  socket.emit("open");
  await connect;

  const initialize = client.initialize();
  assert.equal(socket.sent[0].method, "initialize");
  socket.emit("message", {
    data: JSON.stringify({
      id: 1,
      result: {
        codexHome: "/home/test/.codex",
        platformFamily: "unix",
        platformOs: "linux",
        userAgent: "vibe64/0.1.0"
      }
    })
  });
  assert.equal((await initialize).platformOs, "linux");
  assert.equal(socket.sent[1].method, "initialized");

  const turn = client.request("turn/start", {
    input: codexTurnInput("Do the thing"),
    threadId: "thread-1"
  });
  assert.deepEqual(socket.sent[2], {
    id: 2,
    method: "turn/start",
    params: {
      input: [
        {
          text: "Do the thing",
          text_elements: [],
          type: "text"
        }
      ],
      threadId: "thread-1"
    }
  });
  client.setRequestHandler(async (request) => {
    assert.equal(request.method, "item/tool/call");
    assert.equal(request.params.callId, "colliding-call");
    return {
      contentItems: [{
        text: "accepted",
        type: "inputText"
      }],
      success: true
    };
  });
  socket.emit("message", {
    data: JSON.stringify({
      id: 2,
      method: "item/tool/call",
      params: {
        arguments: {},
        callId: "colliding-call"
      }
    })
  });
  await delay(0);
  assert.deepEqual(socket.sent.at(-1), {
    id: 2,
    result: {
      contentItems: [{
        text: "accepted",
        type: "inputText"
      }],
      success: true
    }
  });
  socket.emit("message", {
    data: JSON.stringify({
      id: 2,
      result: {
        turnId: "turn-1"
      }
    })
  });
  assert.deepEqual(await turn, {
    turnId: "turn-1"
  });

  const failedSteer = client.request("turn/steer", {
    expectedTurnId: "turn-1",
    input: codexTurnInput("One more thing"),
    threadId: "thread-1"
  });
  socket.emit("message", {
    data: JSON.stringify({
      error: {
        code: -32602,
        data: {
          reason: "NoActiveTurn"
        },
        message: "No active turn to steer"
      },
      id: 3
    })
  });
  await assert.rejects(failedSteer, (error) => {
    assert.equal(error.code, -32602);
    assert.deepEqual(error.data, {
      reason: "NoActiveTurn"
    });
    assert.equal(error.method, "turn/steer");
    return true;
  });

  client.setRequestHandler(async (request) => {
    assert.equal(request.method, "item/tool/call");
    assert.deepEqual(request.params, {
      arguments: {
        kind: "waiting_for_input"
      },
      callId: "call-1"
    });
    return {
      contentItems: [{
        text: "accepted",
        type: "inputText"
      }],
      success: true
    };
  });
  socket.emit("message", {
    data: JSON.stringify({
      id: "server-request-1",
      method: "item/tool/call",
      params: {
        arguments: {
          kind: "waiting_for_input"
        },
        callId: "call-1"
      }
    })
  });
  await delay(0);
  assert.deepEqual(socket.sent.at(-1), {
    id: "server-request-1",
    result: {
      contentItems: [{
        text: "accepted",
        type: "inputText"
      }],
      success: true
    }
  });

  client.close();
});

test("codex JSON-RPC client cancels and removes an in-flight request", async () => {
  FakeWebSocket.instances = [];
  const client = new CodexAppServerJsonRpcClient({
    endpoint: "ws://127.0.0.1:48123",
    requestTimeoutMs: 1000,
    WebSocketImpl: FakeWebSocket
  });
  const connect = client.connect();
  const socket = FakeWebSocket.instances[0];
  socket.emit("open");
  await connect;

  const abortController = new AbortController();
  const pending = client.request("model/list", {
    includeHidden: false,
    limit: 100
  }, {
    signal: abortController.signal
  });
  assert.equal(client.pendingRequests.size, 1);
  abortController.abort();

  await assert.rejects(pending, (error) => {
    assert.equal(error.name, "AbortError");
    assert.equal(error.code, "ABORT_ERR");
    assert.equal(error.method, "model/list");
    return true;
  });
  assert.equal(client.pendingRequests.size, 0);

  socket.emit("message", {
    data: JSON.stringify({
      id: 1,
      result: {
        data: [],
        nextCursor: null
      }
    })
  });
  assert.equal(client.pendingRequests.size, 0);
  client.close();
});

test("codex JSON-RPC client enforces its transport payload limit", async () => {
  FakeWebSocket.instances = [];
  const client = new CodexAppServerJsonRpcClient({
    endpoint: "ws://127.0.0.1:48123",
    maxMessageBytes: 256,
    requestTimeoutMs: 1000,
    WebSocketImpl: FakeWebSocket
  });
  const connection = client.connect();
  const socket = FakeWebSocket.instances.at(-1);
  socket.emit("open");
  await connection;
  assert.equal(socket.options.maxPayload, 256);

  const pending = client.request("model/list", {});
  const request = socket.sent.at(-1);
  socket.emit("message", {
    data: JSON.stringify({
      id: request.id,
      result: {
        data: "x".repeat(1024)
      }
    })
  });

  await assert.rejects(pending, (error) => {
    assert.equal(error.code, "assistant_codex_app_server_message_too_large");
    return true;
  });
  assert.equal(socket.closed, true);
  assert.equal(client.isOpen(), false);
});

test("codex JSON-RPC client connects to Unix socket endpoints without WebSocket compression", async () => {
  FakeWebSocket.instances = [];
  const client = new CodexAppServerJsonRpcClient({
    endpoint: "unix:///tmp/vibe64/codex-app-server/app-server.sock",
    requestTimeoutMs: 1000,
    WebSocketImpl: FakeWebSocket
  });

  const connect = client.connect();
  const socket = FakeWebSocket.instances[0];
  socket.emit("open");
  await connect;

  assert.equal(socket.url, "ws://localhost/");
  assert.equal(socket.options.perMessageDeflate, false);
  assert.equal(typeof socket.options.createConnection, "function");

  client.close();
});

test("Codex plan allowance reads once, accepts live updates and clears on auth changes", async () => {
  const provider = createCodexAppServerAgentProvider({ WebSocketImpl: ResponsiveFakeWebSocket });
  provider.ensureRuntime = async () => ({ endpoint: "ws://127.0.0.1:12345" });
  await provider.openConnection();
  try {
    const socket = FakeWebSocket.instances.at(-1);
    const calls = [];
    provider.client.request = async (method) => {
      calls.push(method);
      if (method === "account/read") return { account: { type: "chatgpt" } };
      return { rateLimits: { primary: { usedPercent: 25, windowDurationMins: 300, resetsAt: 2000000000 }, secondary: { usedPercent: 80, windowDurationMins: 10080 } } };
    };
    const results = await Promise.all([provider.readPlanUsage(), provider.readPlanUsage()]);
    assert.equal(results[0].status, "available");
    assert.deepEqual(results[0].windows.map((window) => window.remainingPercent), [75, 20]);
    assert.deepEqual(calls, ["account/read", "account/rateLimits/read"]);
    const notify = (method, params) => socket.emit("message", { data: JSON.stringify({ method, params }) });
    notify("account/rateLimits/updated", { rateLimits: { limitId: "codex", primary: { usedPercent: 100, windowDurationMins: 300 } } });
    assert.equal((await provider.readPlanUsage()).windows[0].remainingPercent, 0);
    notify("account/rateLimits/updated", { rateLimits: { limitId: "other", primary: { usedPercent: 5 } } });
    assert.equal((await provider.readPlanUsage()).windows[0].remainingPercent, 0);
    notify("account/rateLimits/updated", { rateLimits: { limitId: "codex", primary: { usedPercent: null } } });
    assert.equal((await provider.readPlanUsage()).status, "unavailable");
    notify("account/updated", { authMode: "apikey" });
    provider.client.request = async (method) => {
      assert.equal(method, "account/read");
      return { account: { type: "apiKey" } };
    };
    assert.equal((await provider.readPlanUsage()).status, "unsupported");
    notify("account/updated", { authMode: "chatgpt" });
    provider.client.request = async () => { throw new Error("private upstream detail"); };
    assert.deepEqual(await provider.readPlanUsage(), { status: "unavailable", windows: [] });
  } finally { provider.close(); }
  assert.deepEqual(await provider.readPlanUsage(), { status: "unavailable", windows: [] });
});

test("Codex plan allowance ignores a read completed after an account switch", async () => {
  const provider = createCodexAppServerAgentProvider({ WebSocketImpl: ResponsiveFakeWebSocket });
  provider.ensureRuntime = async () => ({ endpoint: "ws://127.0.0.1:12345" });
  await provider.openConnection();
  try {
    let finish;
    provider.client.request = async (method) => method === "account/read"
      ? { account: { type: "chatgpt" } }
      : new Promise((resolve) => { finish = resolve; });
    const read = provider.readPlanUsage();
    await Promise.resolve();
    FakeWebSocket.instances.at(-1).emit("message", { data: JSON.stringify({ method: "account/updated", params: { authMode: "chatgpt" } }) });
    finish({ rateLimits: { secondary: { usedPercent: 90, windowDurationMins: 10080 } } });
    assert.deepEqual(await read, { status: "unavailable", windows: [] });
    // The stale result is not kept: the next read asks Codex again.
    let rateLimitReads = 0;
    provider.client.request = async (method) => {
      if (method === "account/read") return { account: { type: "chatgpt" } };
      rateLimitReads += 1;
      return { rateLimits: { secondary: { usedPercent: 10, windowDurationMins: 10080 } } };
    };
    await provider.readPlanUsage();
    assert.equal(rateLimitReads, 1);
  } finally { provider.close(); }
});

test("stale-account runtime cleanup preserves a verified replacement without signaling it", async () => {
  await withTemporaryDirectory(async (root) => {
    const runtimeDir = path.join(root, "codex-app-server");
    await mkdir(runtimeDir);
    const metadata = {
      ...metadataForRuntime(runtimeDir),
      accountIdentitySignature: `sha256:${"b".repeat(64)}`
    };
    await writeMetadata(runtimeDir, metadata);
    const before = await readFile(path.join(runtimeDir, "runtime.json"), "utf8");
    let stops = 0;
    const result = await stopCodexAppServerRuntime({
      runtimeDir,
      expectedAccountIdentitySignature: `sha256:${"a".repeat(64)}`,
      async stopExecution() { stops += 1; throw new Error("Must not stop the replacement"); }
    });
    assert.equal(result.ownershipSuperseded, true);
    assert.equal(stops, 0);
    assert.equal(result.runtimeDirRemoved, false);
    assert.equal(await readFile(path.join(runtimeDir, "runtime.json"), "utf8"), before);
  });
});

for (const [state, signature, expectedRemoval] of [
  ["owned stopped runtime", `sha256:${"a".repeat(64)}`, true],
  ["unverified runtime account", "", false]
]) {
  test(`stale-account runtime cleanup handles ${state}`, async () => {
    await withTemporaryDirectory(async (root) => {
      const runtimeDir = path.join(root, "codex-app-server");
      await mkdir(runtimeDir);
      await writeMetadata(runtimeDir, {
        ...metadataForRuntime(runtimeDir),
        accountIdentitySignature: signature,
        processState: "stopped",
        processExitVerifiedAt: "2026-09-13T00:00:00.000Z"
      });
      const result = await stopCodexAppServerRuntime({
        runtimeDir,
        expectedAccountIdentitySignature: `sha256:${"a".repeat(64)}`,
        async stopExecution() { assert.fail("Stopped runtime needs no signal"); }
      });
      assert.equal(result.runtimeDirRemoved, expectedRemoval);
      assert.equal(result.processExitVerified, expectedRemoval);
      if (!expectedRemoval) {
        assert.ok(await readFile(path.join(runtimeDir, "runtime.json"), "utf8"));
      }
    });
  });
}

test("Codex goal controls preserve objective and budget while changing status", async () => {
  const provider = createCodexAppServerAgentProvider({ WebSocketImpl: ResponsiveFakeWebSocket });
  provider.ensureRuntime = async () => ({ endpoint: "ws://127.0.0.1:12345" });
  await provider.openConnection();
  try {
    const calls = [];
    provider.client.request = async (method, params) => { calls.push({ method, params }); return { goal: { status: params.status || "active" } }; };
    await provider.setGoal("thread-one", { objective: " Finish the report ", tokenBudget: 1000 });
    await assert.rejects(provider.setGoal("thread-one", { objective: " " }), /requires an objective/);
    await assert.rejects(provider.setGoal("thread-one", { objective: "Report", tokenBudget: -1 }), /positive token budget/);
    await provider.readGoal("thread-one");
    await provider.setGoalStatus("thread-one", "paused");
    await provider.setGoalStatus("thread-one", "active");
    await assert.rejects(provider.setGoalStatus("thread-one", "complete"), /Invalid Codex goal status/);
    await provider.clearGoal("thread-one");
    assert.deepEqual(calls, [
      { method: "thread/goal/set", params: { threadId: "thread-one", objective: "Finish the report", status: "active", tokenBudget: 1000 } },
      { method: "thread/goal/get", params: { threadId: "thread-one" } },
      { method: "thread/goal/set", params: { threadId: "thread-one", status: "paused" } },
      { method: "thread/goal/set", params: { threadId: "thread-one", status: "active" } },
      { method: "thread/goal/clear", params: { threadId: "thread-one" } }
    ]);
  } finally { await provider.close(); }
});

test("Codex observation stop pauses the same goal before interrupt and requires a fresh idle result", async () => {
  const provider = createCodexAppServerAgentProvider();
  const calls = [];
  let active = true;
  const goal = { status: "active", objective: "Finish", createdAt: 123 };
  provider.client = {
    isOpen: () => true,
    async request(method, params, { signal }) {
      calls.push(method);
      assert.equal(params.threadId, "thread-one");
      assert.ok(signal instanceof AbortSignal);
      if (method === "thread/goal/get") return { goal };
      if (method === "thread/goal/set") { goal.status = params.status; return { goal }; }
      if (method === "turn/interrupt") { assert.equal(params.turnId, "turn-one"); active = false; return {}; }
      return { thread: { status: { type: active ? "active" : "idle" } } };
    }
  };
  await provider.stopThreadForObservationLoss("thread-one", "turn-one");
  assert.deepEqual(calls, ["thread/goal/get", "thread/goal/set", "thread/read", "turn/interrupt", "thread/read"]);
  provider.client.request = async () => ({ goal: null, thread: { status: { type: "active" } } });
  await assert.rejects(provider.stopThreadForObservationLoss("thread-one", "turn-one"), /did not confirm/);
  provider.client.isOpen = () => false;
  await assert.rejects(provider.stopThreadForObservationLoss("thread-one", "turn-one"), /unavailable/);
});

test("unexpected Codex transport loss blocks reconnection and notifies its execution owner", async () => {
  const failures = [];
  const provider = createCodexAppServerAgentProvider({
    WebSocketImpl: ResponsiveFakeWebSocket,
    onObservationLost(error) { failures.push(error); }
  });
  provider.ensureRuntime = async () => ({ endpoint: "ws://localhost:9999" });
  try {
    await provider.connect();
    FakeWebSocket.instances.at(-1).close();
    assert.equal(failures.length, 1);
    await assert.rejects(provider.connect(), { code: "vibe64_codex_observation_lost" });
  } finally { provider.close(); }
});
