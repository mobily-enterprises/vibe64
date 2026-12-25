import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { createVibe64ConversationExecution } from "../../packages/vibe64-execution/src/server/conversationExecution.js";
import { inspectVibe64Service, installVibe64ManagedExecutionProvider } from "../../packages/vibe64-execution/src/server/managedExecution.js";
import { eventually } from "./eventually.js";
import { recordChildProcessStarts } from "./childProcessStarts.js";

async function fixture(t, options = {}) {
  const root = await mkdtemp(path.join(os.tmpdir(), "v64-conversation-execution-test-"));
  const ids = [];
  const host = createVibe64ConversationExecution({ credentialHome: { home: root },
    onStarted: id => ids.push(id), ...options });
  t.after(async () => {
    for (const id of ids) await host.stop(id);
    await rm(root, { recursive: true, force: true });
  });
  return { host, root, start: input => host.start({ command: process.execPath, cwd: root,
    env: { PATH: process.env.PATH }, ...input }) };
}

test("finite capture uses the host account policy and preserves the gateway result and cancellation inputs", async () => {
  const calls = [];
  const credentialHome = { home: "/home/fixture" };
  const controller = new AbortController();
  const input = { command: "/managed/claude", args: ["auth", "status", "--json"],
    cwd: credentialHome.home, credentialHome, baseEnv: { HOME: credentialHome.home },
    mode: "capture", signal: controller.signal, timeout: 30_000, maxBuffer: 64 * 1024 };
  const result = { ok: false, exitCode: 1, stdout: '{"loggedIn":false}',
    error: "Not connected", execution: { id: "finite-account", state: "finished" } };
  const commandRunner = async request => { calls.push(request); return result; };
  const host = createVibe64ConversationExecution({ credentialHome, capturePurpose: "account", commandRunner });
  assert.equal(await host.run(input), result);
  const request = calls[0];
  assert.equal(request.command, input.command);
  assert.equal(request.args, input.args);
  assert.equal(request.cwd, input.cwd);
  assert.equal(request.baseEnv, input.baseEnv);
  assert.equal(request.credentialHome, credentialHome);
  assert.equal(request.signal, input.signal);
  assert.equal(request.timeout, input.timeout);
  assert.equal(request.maxBuffer, input.maxBuffer);
  assert.equal(request.mode, "capture");
  assert.equal(request.actor, "app");
  assert.equal(request.inheritProcessEnv, false);
  assert.equal(request.purpose, "account");
  assert.equal(request.envPolicy, "auth");
  assert.deepEqual(request.allowedRoots, [input.cwd]);
  assert.deepEqual(request.runtimes, ["operator-clis", "node26"]);
  assert.equal(request.execution, undefined);
  for (const mode of [undefined, "detached", "pty"]) {
    await assert.rejects(host.run({ ...input, mode }), /requires capture mode/u);
  }
  assert.equal(calls.length, 1, "Unsupported modes never reach the gateway.");
  const defaultHost = createVibe64ConversationExecution({ purpose: "assistant", commandRunner });
  await defaultHost.run(input);
  assert.equal(calls[1].purpose, "assistant");
});

test("finite conversation capture uses the ordinary gateway without starting a streaming service", async t => {
  const f = await fixture(t, { onStarted: () => assert.fail("Finite capture must not start a streaming service.") });
  const result = await f.host.run({ command: process.execPath, args: ["-e",
    "process.stdout.write('finite output'); process.stderr.write('finite diagnostic'); process.exitCode = 7"],
    cwd: f.root, baseEnv: { PATH: process.env.PATH }, mode: "capture", timeout: 5_000, maxBuffer: 1024 });
  assert.equal(result.ok, false);
  assert.equal(result.exitCode, 7);
  assert.equal(result.stdout, "finite output");
  assert.equal(result.stderr, "finite diagnostic");
  assert.equal(result.execution.lifecycle, "finite");
});

test("conversation execution preserves output and exit status after input EOF", { timeout: 10_000 }, async t => {
  const f = await fixture(t);
  const native = await f.start({ stream: true, args: ["--input-type=module", "-e", `
    let input = "";
    for await (const chunk of process.stdin) input += chunk;
    process.stdout.write(JSON.stringify({ received: input, loggedIn: true }));
  `] });
  native.stdin.end("account probe");
  const chunks = [];
  for await (const chunk of native.stdout) chunks.push(chunk);
  assert.deepEqual(JSON.parse(Buffer.concat(chunks).toString()), { received: "account probe", loggedIn: true });
  assert.deepEqual(await native.exited, { code: 0, signal: null });
  assert.equal(native.running, false);
  assert.equal((await f.host.stop(native.id)).scopeEmpty, true);
});

// Incident 2026-11-08: the bridge's first connection closes its server, which
// removes the socket, and a chmod still queued behind other thread-pool work then
// failed and ended the bridge mid-stream, so Claude startup on a loaded machine
// read ECONNRESET. One thread pool thread, busy while the client connects, gives
// that order every time.
const bridgePath = fileURLToPath(new URL("../../packages/vibe64-execution/src/server/engines/stdioBridge.js", import.meta.url));

// The token the editor gives a stream bridge in its environment and sends first on its connection.
const BRIDGE_TOKEN = "a".repeat(64);
const bridgeEnv = (env = process.env) => ({ ...env, VIBE64_STDIO_BRIDGE_TOKEN: BRIDGE_TOKEN });

/** What a spawned stream bridge has written to stderr, and how it ended: `exited` settles, `ended()` is null while it runs. */
function watchBridge(bridge) {
  let stderr = "";
  let ended = null;
  bridge.stderr.on("data", chunk => { stderr += chunk; });
  const exited = new Promise(resolve => bridge.once("exit", (code, signal) => {
    ended = { code, signal };
    resolve(ended);
  }));
  return { exited, ended: () => ended, stderr: () => stderr };
}

/**
 * A connection to a stream bridge's socket, made as the product makes it: as soon as the socket exists, sending
 * `hello` first (the editor's token, unless a test sends something else). A bridge that ends first, or a socket that
 * never appears, fails the test naming what the bridge said.
 */
async function connectToBridge(socketPath, watched, hello = `${BRIDGE_TOKEN}\n`) {
  const deadline = Date.now() + 10_000;
  for (;;) {
    const socket = await new Promise((resolve, reject) => {
      const connection = net.createConnection({ path: socketPath, allowHalfOpen: true });
      connection.once("connect", () => resolve(connection));
      connection.once("error", reject);
    }).catch(error => {
      if (!["ENOENT", "ECONNREFUSED"].includes(error.code)) throw error;
      return null;
    });
    if (socket) {
      if (hello) socket.write(hello);
      return socket;
    }
    if (watched.ended()) assert.fail(`the stream bridge ended before its socket could be reached: ${JSON.stringify(watched.ended())} ${watched.stderr()}`);
    if (Date.now() > deadline) assert.fail(`the stream bridge's socket did not appear in 10 s: ${watched.stderr()}`);
    await new Promise(resolve => setTimeout(resolve, 25));
  }
}

/** Everything a connection reads until it closes. */
async function readUntilClosed(socket) {
  const chunks = [];
  socket.on("data", chunk => chunks.push(chunk));
  await new Promise(resolve => socket.once("close", resolve));
  return Buffer.concat(chunks).toString();
}

// Every session runs as one account and reaches the editor's temporary folder, where a bridge's socket is: a process
// of another session that connects first, without the editor's token, must not drive that session's engine.
test("a stream bridge refuses a connection without the editor's token, and still serves the editor's", { timeout: 15_000 }, async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), "v64-stdio-bridge-test-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const socketPath = path.join(root, "stream.sock");
  const native = "process.stdout.write(JSON.stringify({ token: process.env.VIBE64_STDIO_BRIDGE_TOKEN ?? null }) + '\\n'); process.stdin.pipe(process.stdout)";
  const bridge = spawn(process.execPath, [bridgePath, socketPath, "", process.execPath, "-e", native], {
    detached: true, env: bridgeEnv(), stdio: ["ignore", "ignore", "pipe"]
  });
  t.after(() => { try { process.kill(-bridge.pid, "SIGKILL"); } catch { /* The bridge's group has ended. */ } });
  const watched = watchBridge(bridge);

  const wrong = await connectToBridge(socketPath, watched, `${"b".repeat(64)}\nping\n`);
  wrong.on("error", () => {});
  wrong.end();
  assert.equal(await readUntilClosed(wrong), "", "a wrong token reaches no engine");
  const bare = await connectToBridge(socketPath, watched, "ping\n".repeat(20));
  bare.on("error", () => {});
  bare.end();
  assert.equal(await readUntilClosed(bare), "", "no token reaches no engine");
  // One that sends nothing and holds on keeps nobody else waiting.
  const silent = await connectToBridge(socketPath, watched, "");
  silent.on("error", () => {});
  t.after(() => silent.destroy());

  const editor = await connectToBridge(socketPath, watched, `${BRIDGE_TOKEN}\nping\n`);
  editor.end();
  const chunks = [];
  for await (const chunk of editor) chunks.push(chunk);
  assert.equal(Buffer.concat(chunks).toString(), '{"token":null}\nping\n', watched.stderr());
  assert.deepEqual(await watched.exited, { code: 0, signal: null }, watched.stderr());
});

test("a stream bridge started without a token refuses to start", { timeout: 15_000 }, async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), "v64-stdio-bridge-test-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const bridge = spawn(process.execPath, [bridgePath, path.join(root, "stream.sock"), "", process.execPath, "-e", ""], {
    env: { ...process.env, VIBE64_STDIO_BRIDGE_TOKEN: "" }, stdio: ["ignore", "ignore", "pipe"]
  });
  let stderr = "";
  bridge.stderr.on("data", chunk => { stderr += chunk; });
  const code = await new Promise(resolve => bridge.once("exit", resolve));
  assert.notEqual(code, 0);
  assert.match(stderr, /requires VIBE64_STDIO_BRIDGE_TOKEN/u);
});

test("the stream bridge keeps its client while its thread pool is busy", { timeout: 15_000 }, async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), "v64-stdio-bridge-test-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const socketPath = path.join(root, "stream.sock");
  const busyThreadPool = "data:text/javascript,import { pbkdf2 } from 'node:crypto'; pbkdf2('a', 'b', 1e6, 64, 'sha512', () => {});";
  const bridge = spawn(process.execPath, ["--import", busyThreadPool, bridgePath, socketPath, "",
    process.execPath, "-e", "process.stdin.pipe(process.stdout)"], {
    detached: true, env: bridgeEnv({ ...process.env, UV_THREADPOOL_SIZE: "1" }), stdio: ["ignore", "ignore", "pipe"]
  });
  t.after(() => { try { process.kill(-bridge.pid, "SIGKILL"); } catch { /* The bridge's group has ended. */ } });
  const watched = watchBridge(bridge);
  const socket = await connectToBridge(socketPath, watched);
  socket.end("ping\n");
  const chunks = [];
  for await (const chunk of socket) chunks.push(chunk);
  assert.equal(Buffer.concat(chunks).toString(), "ping\n", watched.stderr());
  assert.deepEqual(await watched.exited, { code: 0, signal: null }, watched.stderr());
});

// A stop signals the bridge's whole process group, and the native process can take a moment to end, as Claude Code
// does. The bridge ends only after its child, which it reaps: an orphan would wait for init to reap it, and a stop
// reads the group as running until every member is reaped.
test("a stopped stream bridge ends after its child, leaving nothing of its group", { timeout: 15_000 }, async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), "v64-stdio-bridge-test-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const socketPath = path.join(root, "stream.sock");
  const native = "process.on('SIGTERM', () => setTimeout(() => process.exit(0), 300)); process.stdin.resume(); process.stdout.write('ready\\n');";
  const bridge = spawn(process.execPath, [bridgePath, socketPath, "", process.execPath, "-e", native], {
    detached: true, env: bridgeEnv(), stdio: ["ignore", "ignore", "pipe"]
  });
  t.after(() => { try { process.kill(-bridge.pid, "SIGKILL"); } catch { /* The bridge's group has ended. */ } });
  const watched = watchBridge(bridge);
  const socket = await connectToBridge(socketPath, watched);
  socket.on("error", () => {});
  socket.resume();
  // The native process is running, with its own SIGTERM handling, once it writes.
  await new Promise(resolve => socket.once("data", resolve));
  process.kill(-bridge.pid, "SIGTERM");
  assert.deepEqual(await watched.exited, { code: null, signal: "SIGTERM" }, watched.stderr());
  assert.throws(() => process.kill(-bridge.pid, 0), { code: "ESRCH" }, "nothing of the bridge's group outlives it");
  socket.destroy();
});

test("a stream bridge signalled alone ends its child's input, so the child it outlived no longer waits on it", {
  timeout: 15_000
}, async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), "v64-stdio-bridge-test-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const socketPath = path.join(root, "stream.sock");
  // As Claude's stream does, the native process reads its input until it ends; no signal reaches it.
  const native = "process.stdin.on('end', () => process.exit(0)); process.stdin.resume(); process.stdout.write('ready\\n');";
  const bridge = spawn(process.execPath, [bridgePath, socketPath, "", process.execPath, "-e", native], {
    detached: true, env: bridgeEnv(), stdio: ["ignore", "ignore", "pipe"]
  });
  t.after(() => { try { process.kill(-bridge.pid, "SIGKILL"); } catch { /* The bridge's group has ended. */ } });
  const watched = watchBridge(bridge);
  const socket = await connectToBridge(socketPath, watched);
  socket.on("error", () => {});
  socket.resume();
  await new Promise(resolve => socket.once("data", resolve));
  process.kill(bridge.pid, "SIGTERM");
  const late = new Promise(resolve => setTimeout(() => resolve("still running after 5 s"), 5_000).unref());
  assert.deepEqual(await Promise.race([watched.exited, late]), { code: null, signal: "SIGTERM" }, watched.stderr());
  assert.throws(() => process.kill(-bridge.pid, 0), { code: "ESRCH" }, "nothing of the bridge's group outlives it");
  socket.destroy();
});

test("conversation execution observes a server failure without calling it a successful start receipt", { timeout: 10_000 }, async t => {
  const f = await fixture(t);
  const native = await f.start({ args: ["-e", "setTimeout(() => process.exit(7), 50)"] });
  assert.deepEqual(await native.exited, { code: 7, signal: null });
  assert.equal(native.running, false);
});

test("conversation execution exit carries recorded process/thread-limit evidence", async t => {
  const taskLimit = { source: "cgroup-pids-events", count: 2 };
  const f = await fixture(t, {
    commandRunner: async () => ({ ok: true, execution: { id: "task-limit-exit" } }),
    inspectExecution: async () => ({ ok: true, running: false, exitCode: 1, taskLimit }),
    stopExecution: async () => ({ scopeEmpty: true })
  });
  const native = await f.start();
  assert.deepEqual(await native.exited, { code: 1, signal: null, taskLimit });
});

test("managed execution exposes bounded native startup logs and its observed process id", async t => {
  let request;
  const f = await fixture(t, {
    commandRunner: async value => { request = value; return { ok: true, pid: 456, execution: { id: "log-proof" } }; },
    inspectExecution: async () => ({ ok: true, running: true }),
    stopExecution: async () => ({ scopeEmpty: true })
  });
  const native = await f.start();
  assert.equal(native.pid, 456);
  assert.deepEqual(native.readLogs(), { stderr: "", stdout: "" });
  await writeFile(request.logPath, "earlier logs" + "x".repeat(64 * 1024 - 4) + "tail");
  const logs = native.readLogs();
  assert.equal(logs.stderr.length, 64 * 1024);
  assert.equal(logs.stderr.endsWith("tail"), true);
  assert.equal(logs.stderr.includes("earlier logs"), false);
});

test("a running native process is not re-inspected through the host every second", { timeout: 10_000 }, async t => {
  const inspections = { live: 0, unknown: 0 };
  for (const [name, pid] of [["live", process.pid], ["unknown", undefined]]) {
    const f = await fixture(t, {
      commandRunner: async () => ({ ok: true, pid, execution: { id: `observation-${name}` } }),
      inspectExecution: async () => { inspections[name] += 1; return { ok: true, running: true }; },
      stopExecution: async () => ({ scopeEmpty: true })
    });
    await f.start();
  }
  // Both observe on the same one-second step, the live process's from earlier: once the host has inspected the
  // process without an ID again, it would have inspected the live one again too, were it inspected every second.
  await eventually(() => inspections.unknown >= 2, "Without a process ID the host remains the only exit observation.");
  assert.equal(inspections.live, 1);
});

test("startup failures keep the host receipt and retry policy and require an execution identity", async t => {
  for (const result of [
    { ok: false, output: " host capacity is busy ", code: "vibe64_opencode_start_failed", execution: { admitted: false }, retryable: true },
    { ok: true, execution: { id: " " } }
  ]) {
    let request;
    const f = await fixture(t, {
      commandRunner: async value => { request = value; return result; },
      inspectExecution: async () => assert.fail("A rejected execution must not be observed."),
      stopExecution: async () => assert.fail("A rejected execution has no process to stop.")
    });
    await assert.rejects(f.start(), error => {
      assert.equal(error.message, result.output?.trim() || "The native process could not start.");
      assert.equal(error.code, result.code);
      assert.equal(error.execution, result.execution);
      assert.equal(error.retryable, result.retryable === true);
      return true;
    });
    await assert.rejects(stat(path.dirname(request.logPath)), { code: "ENOENT" });
  }
});

test("native private home and state directories reach the process through the credential policy", { timeout: 10_000 }, async t => {
  const f = await fixture(t);
  const env = Object.fromEntries(["HOME", "XDG_CACHE_HOME", "XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_STATE_HOME"]
    .map(name => [name, path.join(f.root, "native", name.toLowerCase())]));
  const native = await f.start({ stream: true, env: { ...env, PATH: process.env.PATH }, args: ["-e",
    `process.stdout.write(JSON.stringify(Object.fromEntries(Object.entries(process.env).filter(([name]) => ${JSON.stringify(Object.keys(env))}.includes(name)))))`] });
  native.stdin.end();
  const chunks = [];
  for await (const chunk of native.stdout) chunks.push(chunk);
  assert.deepEqual(JSON.parse(Buffer.concat(chunks).toString()), env);
  assert.equal((await native.exited).code, 0);
  await assert.rejects(f.start({ env: { HOME: "relative" } }), /absolute directory/);
});

// A Claude process is started with the editor's own env, where the editor's sign-in settings never pass; its
// session project's Env reaches it as the project's, AUTH_* included, as a Preview gets it.
test("a native process gets its project's Env as the project's, never the editor's own sign-in settings", { timeout: 10_000 }, async t => {
  const f = await fixture(t, { projectEnv: { AUTH_LOCAL_STORE_DIR: ".jskit/project-auth", PROJECT_FLAG: "on" } });
  const names = ["AUTH_PASS_PUBLIC_KEY", "AUTH_LOCAL_STORE_DIR", "PROJECT_FLAG"];
  const native = await f.start({ stream: true,
    env: { PATH: process.env.PATH, AUTH_PASS_PUBLIC_KEY: "editor-public-key", AUTH_LOCAL_STORE_DIR: "/editor/auth" },
    args: ["-e", `process.stdout.write(JSON.stringify(Object.fromEntries(${JSON.stringify(names)}.map(name => [name, process.env[name] ?? "unset"]))))`] });
  native.stdin.end();
  const chunks = [];
  for await (const chunk of native.stdout) chunks.push(chunk);
  assert.deepEqual(JSON.parse(Buffer.concat(chunks).toString()),
    { AUTH_PASS_PUBLIC_KEY: "unset", AUTH_LOCAL_STORE_DIR: ".jskit/project-auth", PROJECT_FLAG: "on" });
  assert.equal((await native.exited).code, 0);
});

// An account process (a tool-free Claude Code: an account query or a helper) runs no tool and commits nothing, so it
// names no one in Git: its start reads no Git name and email first.
test("an account process starts without reading a Git identity for it", { timeout: 10_000 }, async t => {
  const f = await fixture(t, { purpose: "account" });
  const recorded = recordChildProcessStarts();
  t.after(() => recorded.stop());
  const native = await f.start({ stream: true, args: ["-e", "process.stdout.write('ready')"] });
  native.stdin.end();
  const chunks = [];
  for await (const chunk of native.stdout) chunks.push(chunk);
  assert.equal(Buffer.concat(chunks).toString(), "ready");
  assert.equal((await native.exited).code, 0);
  recorded.stop();
  assert.deepEqual(recorded.starts.filter(({ command }) => path.basename(command) === "git"), [],
    JSON.stringify(recorded.starts));
});

test("the gateway drains a native process after its streaming client closes", { timeout: 10_000 }, async t => {
  const f = await fixture(t);
  const native = await f.start({ stream: true, args: ["-e", "process.stdout.write('ready'); setInterval(() => {}, 1000)"] });
  await new Promise(resolve => native.stdout.once("data", resolve));
  native.stdout.destroy();
  assert.equal((await f.host.stop(native.id)).scopeEmpty, true);
  await native.exited;
  assert.equal(native.running, false);
});

test("restored executions are cleaned up through the gateway's durable identity", async () => {
  const calls = [];
  const host = createVibe64ConversationExecution({ stopExecution: async (id, options) => {
    calls.push({ id, options });
    return { scopeEmpty: id === "owned-saved-execution", stopped: id === "owned-saved-execution" };
  } });
  assert.equal((await host.stop("owned-saved-execution")).scopeEmpty, true);
  assert.equal((await host.stop("unowned-execution")).scopeEmpty, false);
  assert.equal(calls[0].id, "owned-saved-execution");
  assert.deepEqual(calls[0].options, { reason: "conversation-stop", termTimeoutMs: 3_000 });
});

test("failed cleanup retains the execution and its files until the host proves the scope empty", async t => {
  let request;
  let allowed = false;
  const f = await fixture(t, {
    commandRunner: async value => { request = value; return { ok: true, execution: { id: "cleanup-proof" } }; },
    inspectExecution: async () => ({ ok: true, running: true }),
    stopExecution: async () => ({ scopeEmpty: allowed })
  });
  const native = await f.start();
  const directory = path.dirname(request.logPath);
  assert.equal((await f.host.stop(native.id)).scopeEmpty, false);
  assert.equal(native.running, true);
  assert.equal((await stat(directory)).isDirectory(), true);
  allowed = true;
  assert.equal((await f.host.stop(native.id)).scopeEmpty, true);
  assert.equal(native.running, false);
  assert.deepEqual(await native.exited, { code: null, signal: null });
  await assert.rejects(stat(directory), { code: "ENOENT" });
});

test("a slow host probe does not end a native process that still exists locally", { timeout: 10_000 }, async t => {
  let inspections = 0;
  const f = await fixture(t, {
    commandRunner: async () => ({ ok: true, pid: process.pid, execution: { id: "observation-transient" } }),
    inspectExecution: async () => {
      inspections += 1;
      if (inspections === 1) return { ok: true, running: true };
      if (inspections === 2) throw new Error("Command timed out after 30000 milliseconds");
      return { ok: true, running: false, exitCode: 0 };
    },
    stopExecution: async () => ({ scopeEmpty: true })
  });
  const native = await f.start();
  // The waits between probes see the process gone so the test re-inspects
  // promptly; the check made after the failed probe still finds it alive.
  const kill = process.kill;
  let localChecks = 0;
  t.mock.method(process, "kill", (pid, signal) => {
    if (pid === process.pid && signal === 0 && ++localChecks !== 2) throw Object.assign(new Error("gone"), { code: "ESRCH" });
    return kill.call(process, pid, signal);
  });
  assert.deepEqual(await native.exited, { code: 0, signal: null });
  assert.equal(inspections, 3, "the timed-out probe was retried instead of ending the process");
});

test("an unavailable observation rejects exit evidence without acknowledging cleanup", async t => {
  let stopped = 0;
  const f = await fixture(t, {
    commandRunner: async () => ({ ok: true, execution: { id: "observation-failure" } }),
    inspectExecution: async () => { throw new Error("host unavailable"); },
    stopExecution: async () => { stopped++; return { scopeEmpty: true }; }
  });
  const native = await f.start();
  await assert.rejects(native.exited, /host unavailable/);
  assert.equal(native.running, false);
  assert.equal(stopped, 0);
  assert.equal((await f.host.stop(native.id)).scopeEmpty, true);
});

test("early process exit ends streaming startup and retains a failed stop proof", async t => {
  let allowed = false;
  let request;
  const f = await fixture(t, {
    commandRunner: async value => { request = value; return { ok: true, execution: { id: "early-exit" } }; },
    inspectExecution: async () => ({ ok: true, running: false, exitCode: 127 }),
    stopExecution: async () => ({ scopeEmpty: allowed })
  });
  await assert.rejects(f.start({ stream: true }), error => {
    assert.match(error.message, /exited before its stream was ready/);
    assert.deepEqual(error.stopProof, { scopeEmpty: false });
    return true;
  });
  assert.equal((await stat(path.dirname(request.logPath))).isDirectory(), true);
  allowed = true;
});

test("the host gateway translates native exit observations without fabricating absent evidence", async t => {
  let observation;
  const release = installVibe64ManagedExecutionProvider({
    runCommand: async () => {}, stopExecution: async () => {}, inspectExecution: async () => observation
  });
  t.after(release);
  for (const [fields, expected] of [
    [{ scopeEmpty: false, execMainCode: "0", execMainStatus: "0" }, { running: true, exitCode: null, signal: null }],
    [{ scopeEmpty: true, execMainCode: "1", execMainStatus: "0" }, { running: false, exitCode: 0, signal: null }],
    [{ scopeEmpty: false, execMainCode: "exited", execMainStatus: "7" }, { running: false, exitCode: 7, signal: null }],
    [{ scopeEmpty: true, execMainCode: "2", execMainStatus: "15" }, { running: false, exitCode: null, signal: "SIGTERM" }],
    [{ scopeEmpty: true, execMainCode: "killed", execMainStatus: "SIGKILL" }, { running: false, exitCode: null, signal: "SIGKILL" }],
    [{ scopeEmpty: true, loadState: "not-found" }, { running: false, exitCode: null, signal: null }],
    [{}, { running: null, exitCode: null, signal: null }]
  ]) {
    observation = { ok: true, ...fields };
    const { running, exitCode, signal } = await inspectVibe64Service("host-execution");
    assert.deepEqual({ running, exitCode, signal }, expected);
  }
});
