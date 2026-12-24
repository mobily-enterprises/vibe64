// A peer that resets a connection never ends the editor. On 24 Nov a workspace's editor exited with `read ECONNRESET`,
// an "Unhandled 'error' event" on a Socket, and every AI turn it ran was cut off: Node takes its own error listener off
// a WebSocket upgrade's connection before it hands it over, and the editor's WebSocket routes add one only at their
// handshake, after every Fastify hook, a host's sign-in check among them. The editor here is the real server in a
// process of its own, run as a host runs it, with a held sign-in check; each case resets one of its connections, and
// the process must keep running and close the connection's other side. Nor does an address that is not one, sent to
// the Preview, end it.
import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { connect as netConnect } from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import WebSocket from "ws";

import { VIBE64_RUNTIME_NAMESPACE_ENV } from "@local/studio-terminal-core/server/studioRuntimeIdentity";

const EDITOR = fileURLToPath(new URL("../fixtures/peerResetEditorServer.js", import.meta.url));
const BROWSER_LIFECYCLE_PATH = "/api/studio/browser-lifecycle/ws";
const UPGRADE_WARNING = "vibe64.server.upgrade_socket_error";
// How long a reset that the editor handles in silence gets to reach it: a loopback reset takes well under a millisecond.
const RESET_SETTLE_MS = 200;
// How long a reset the editor logs gets to reach its log before the case fails, naming what it waited for.
const RESET_LOG_MS = 10_000;
// The case that waits on Linux's TCP socket table (/proc/net/tcp) runs on Linux only.
const linux = { skip: process.platform !== "linux" };

test("a peer's reset of any editor connection, or an address that is not one, leaves the editor running", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-peer-reset-"));
  let editor = null;
  t.after(async () => {
    await editor?.kill();
    await rm(root, { force: true, recursive: true });
  });
  editor = await startEditor(t, root);
  const origin = `http://127.0.0.1:${editor.port}`;

  await t.test("an upgrade reset while a host's sign-in check holds it", async () => {
    const socket = await rawUpgrade(editor.port, BROWSER_LIFECYCLE_PATH, { origin });
    await editor.next("held");
    socket.resetAndDestroy();
    // The editor either logs the reset or, without a listener of its own, ends.
    await editor.untilEndedOr(() => editor.warnings().length === 1);
    editor.assertRunning();
    const [warning] = editor.warnings();
    assert.equal(warning.level, 40, "logged at warn");
    assert.equal(warning.error.code, "ECONNRESET");
    assert.equal(warning.path, BROWSER_LIFECYCLE_PATH);
    await editor.ask("release", "released");
    await editor.settle();
    editor.assertRunning();
  });

  await t.test("an upgrade of an address no route serves, reset while held", async () => {
    const socket = await rawUpgrade(editor.port, "/api/no-such-websocket?key=secret", { origin });
    await editor.next("held");
    socket.resetAndDestroy();
    await editor.untilEndedOr(() => editor.warnings().length === 2);
    editor.assertRunning();
    assert.equal(editor.warnings()[1].path, "/api/no-such-websocket", "the warning never logs an address's query");
    await editor.ask("release", "released");
    await editor.settle();
    editor.assertRunning();
  });

  await t.test("an open editor WebSocket reset by the browser", async () => {
    const browser = connectWebSocket(`ws://127.0.0.1:${editor.port}${BROWSER_LIFECYCLE_PATH}`, { origin });
    // The editor sends its state as soon as the check lets the upgrade through.
    const state = once(browser.socket, "message");
    await editor.next("held");
    await editor.ask("release", "released");
    await editor.until(state);
    browser.connection().resetAndDestroy();
    await editor.settle();
    editor.assertRunning();
    // Until the editor has closed its WebSocket.
    await waitFor(async () => (await editor.ask("state", "state")).editorWebSockets === 0);
  });

  await t.test("a realtime (Socket.IO) WebSocket reset by the browser", async () => {
    const browser = connectWebSocket(`ws://127.0.0.1:${editor.port}/socket.io/?EIO=4&transport=websocket`, { origin });
    await editor.until(once(browser.socket, "message"));
    browser.connection().resetAndDestroy();
    await editor.settle();
    editor.assertRunning();
  });

  await t.test("a Preview WebSocket reset by the browser closes the app's side", async () => {
    const browser = connectWebSocket(previewWebSocketHref(editor.previewHref));
    await editor.until(once(browser.socket, "open"));
    assert.equal(await echo(browser.socket, "before"), "echo:before");
    browser.connection().resetAndDestroy();
    await editor.settle();
    editor.assertRunning();
    // Until the Preview has closed the app's side.
    await waitFor(async () => (await editor.ask("state", "state")).appSockets === 0);
  });

  await t.test("a Preview WebSocket reset by the app closes the browser's side", async () => {
    const browser = connectWebSocket(previewWebSocketHref(editor.previewHref));
    await editor.until(once(browser.socket, "open"));
    assert.equal(await echo(browser.socket, "before"), "echo:before");
    const closed = once(browser.socket, "close");
    await editor.ask("reset-app", "app-reset");
    await editor.until(closed);
    editor.assertRunning();
  });

  await t.test("a Preview request or upgrade whose address is not one is refused", async () => {
    const preview = new URL(editor.previewHref);
    const port = Number(preview.port);
    const request = await rawExchange(port, ["GET // HTTP/1.1", `Host: ${preview.host}`, "Connection: close"]);
    await editor.settle();
    editor.assertRunning();
    assert.match(request, /^HTTP\/1\.1 400 /u);
    const upgrade = await rawExchange(port, [
      "GET // HTTP/1.1",
      `Host: ${preview.host}`,
      "Connection: Upgrade",
      "Upgrade: websocket",
      "Sec-WebSocket-Version: 13",
      `Sec-WebSocket-Key: ${randomBytes(16).toString("base64")}`
    ]);
    await editor.settle();
    editor.assertRunning();
    assert.match(upgrade, /^HTTP\/1\.1 400 Bad Request/u);
  });

  await t.test("a request reset before its head ends", linux, async () => {
    const socket = netConnect({ host: "127.0.0.1", port: editor.port });
    socket.on("error", () => {});
    await once(socket, "connect");
    await new Promise((resolve) => socket.write(`GET /api/health HTTP/1.1\r\nHost: 127.0.0.1:${editor.port}\r\n`, resolve));
    // The editor answers nothing to an unfinished head: the reset comes once it has read it.
    await waitFor(() => {
      editor.assertRunning();
      return editorReadAll(socket.localPort, editor.port);
    });
    socket.resetAndDestroy();
    await editor.settle();
    editor.assertRunning();
  });

  const health = await fetch(`${origin}/api/health`);
  assert.equal(health.status, 200);
  assert.deepEqual(await editor.stop(), { code: 0, signal: null });
  assert.doesNotMatch(editor.stderr, /Unhandled 'error' event/u);
});

/**
 * The editor in a child process: its output kept, its messages read in order. The test's end stops it, also when its
 * start never finished (the test then holds no editor to stop).
 */
async function startEditor(t, root) {
  const child = fork(EDITOR, [root], {
    env: { ...process.env, [VIBE64_RUNTIME_NAMESPACE_ENV]: "unit-owner" },
    execArgv: [],
    stdio: ["ignore", "pipe", "pipe", "ipc"]
  });
  const output = { stderr: "", stdout: "" };
  child.stdout.on("data", (chunk) => {
    output.stdout += chunk;
  });
  child.stderr.on("data", (chunk) => {
    output.stderr += chunk;
  });
  const messages = [];
  child.on("message", (message) => messages.push(message));
  let exit = null;
  const exited = once(child, "exit").then(([code, signal]) => {
    exit = { code, signal };
    return exit;
  });
  t.after(async () => {
    if (exit) return;
    child.kill("SIGKILL");
    await exited;
  });
  const report = () => `exit ${JSON.stringify(exit)}\nstderr:\n${output.stderr}\nstdout:\n${output.stdout.slice(-4000)}`;
  const warnings = () => output.stdout.split("\n")
    .filter((line) => line.includes(UPGRADE_WARNING))
    .map((line) => JSON.parse(line));

  // Until the editor sends the message, however long its start or its answer takes; it fails at once if it ends.
  async function next(type) {
    let message = null;
    await waitFor(() => {
      assert.equal(exit, null, `the editor ended while the test waited for "${type}":\n${report()}`);
      const index = messages.findIndex((candidate) => candidate.type === type);
      if (index >= 0) [message] = messages.splice(index, 1);
      return Boolean(message);
    });
    return message;
  }

  const ready = await next("ready");
  return {
    port: ready.port,
    previewHref: ready.previewHref,
    get stderr() {
      return output.stderr;
    },
    next,
    warnings,
    async ask(message, answer) {
      child.send(message);
      return next(answer);
    },
    assertRunning() {
      assert.equal(exit, null, `the editor ended:\n${report()}`);
    },
    /** What the promise settles to, or a failure at once if the editor ends first. */
    async until(promise) {
      const ended = exited.then(() => assert.fail(`the editor ended:\n${report()}`));
      ended.catch(() => {});
      return Promise.race([promise, ended]);
    },
    async settle() {
      // jskit-test: fixed-wait - the window in which an editor that mishandles a reset would crash: a reset the editor handles in silence leaves no event to wait for, and a crash later than this is still caught by the closing exit-code and stderr checks
      await Promise.race([exited, delay(RESET_SETTLE_MS)]);
    },
    async untilEndedOr(check) {
      const deadline = Date.now() + RESET_LOG_MS;
      await waitFor(() => {
        assert.ok(Date.now() < deadline, `the editor neither ended nor logged the reset in ${RESET_LOG_MS} ms:\n${report()}`);
        return exit !== null || check();
      });
    },
    async stop() {
      if (exit) return exit;
      child.send("exit");
      return exited;
    },
    async kill() {
      if (exit) return;
      child.kill("SIGKILL");
      await exited;
    }
  };
}

/** A raw connection that has sent a WebSocket upgrade's whole head. */
async function rawUpgrade(port, requestPath, { origin }) {
  const socket = netConnect({ host: "127.0.0.1", port });
  socket.on("error", () => {});
  await once(socket, "connect");
  socket.write([
    `GET ${requestPath} HTTP/1.1`,
    `Host: 127.0.0.1:${port}`,
    "Connection: Upgrade",
    "Upgrade: websocket",
    "Sec-WebSocket-Version: 13",
    `Sec-WebSocket-Key: ${randomBytes(16).toString("base64")}`,
    `Origin: ${origin}`,
    "",
    ""
  ].join("\r\n"));
  return socket;
}

/** What a server answers a raw request head, read until it closes the connection. */
async function rawExchange(port, headLines) {
  const socket = netConnect({ host: "127.0.0.1", port });
  let answer = "";
  socket.setEncoding("utf8");
  socket.on("data", (chunk) => {
    answer += chunk;
  });
  socket.on("error", () => {});
  await once(socket, "connect");
  socket.write([...headLines, "", ""].join("\r\n"));
  // Until the server has answered and closed the connection, as it does also when it ends.
  await once(socket, "close");
  return answer;
}

/** A WebSocket whose own connection the test can reset. */
function connectWebSocket(href, { origin } = {}) {
  let connection = null;
  const socket = new WebSocket(href, {
    ...(origin ? { origin } : {}),
    createConnection: (options) => {
      connection = netConnect(options);
      return connection;
    }
  });
  socket.on("error", () => {});
  return { socket, connection: () => connection };
}

function previewWebSocketHref(previewHref) {
  const url = new URL(previewHref);
  url.protocol = "ws:";
  return url.href;
}

async function echo(socket, text) {
  const closed = once(socket, "close").then(() => {
    throw new Error("The Preview's WebSocket closed before its app answered.");
  });
  closed.catch(() => {});
  const reply = Promise.race([once(socket, "message"), closed]);
  socket.send(text);
  return String((await reply)[0]);
}

/**
 * Whether the editor has read all a loopback client sent it, from the kernel's TCP socket table (Linux): the client's
 * end holds no byte the editor's end has not acknowledged, so all of it reached the editor's end, and the editor's end
 * holds none the editor has not read.
 * @param {number} clientPort
 * @param {number} editorPort
 */
function editorReadAll(clientPort, editorPort) {
  const end = (local, remote) => `0100007F:${local.toString(16).toUpperCase().padStart(4, "0")} ` +
    `0100007F:${remote.toString(16).toUpperCase().padStart(4, "0")}`;
  const queues = (local, remote) => {
    const row = readFileSync("/proc/net/tcp", "utf8").split("\n").find((line) => line.includes(end(local, remote)));
    const [unacknowledged, unread] = (row?.trim().split(/\s+/u)[4] || "").split(":").map((value) => Number.parseInt(value, 16));
    return row ? { unacknowledged, unread } : null;
  };
  const client = queues(clientPort, editorPort);
  const editorEnd = queues(editorPort, clientPort);
  return client?.unacknowledged === 0 && editorEnd?.unread === 0;
}

/**
 * Reads `check` every 25 ms until it answers truthy. A wait here ends when what it waits for happens, and each check
 * fails at once once the editor has ended; nothing else bounds it but the test's own deadline (the server suite's
 * testMs), as a loaded host can stretch the editor's start or any answer past a fixed window.
 */
async function waitFor(check) {
  while (!(await check())) await delay(25);
}
