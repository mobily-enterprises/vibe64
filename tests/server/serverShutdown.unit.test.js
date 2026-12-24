import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { io } from "socket.io-client";
import WebSocket from "ws";

import {
  createServer,
  createSignalShutdownHandler
} from "../../server.js";
import {
  closeTerminalSession,
  readTerminalSession,
  startTerminalSession
} from "@local/vibe64-execution/server/terminalSessions";
import { __testables as browserLifecycleTestables } from "../../server/lib/browserLifecycle.js";
import { linuxProcessStat, processEnded } from "../../packages/vibe64-execution/src/server/runtime/processEnded.js";
import { serverTemporaryRoot } from "../fixtures/serverTemporaryRoot.js";

const { BROWSER_LIFECYCLE_WEBSOCKET_PATH } = browserLifecycleTestables;

test("signal shutdown begins the stop first and exits cleanly after Fastify closes", async () => {
  const events = [];
  let timeoutCleared = false;
  const handler = createSignalShutdownHandler({
    app: {
      async close() {
        events.push("close");
      },
      log: testLogger(events)
    },
    beginStop(signal) {
      events.push(`begin-stop:${signal}`);
    },
    capabilityRuntime: idleCapabilityRuntime(),
    clearTimeoutFn() {
      timeoutCleared = true;
    },
    exitProcess(code) {
      events.push(`exit:${code}`);
    },
    beforeClose(signal) {
      events.push(`before:${signal}`);
    },
    closeRuntimeTerminals() {
      events.push("close-terminals");
    },
    setTimeoutFn() {
      return {
        unref() {
          events.push("unref");
        }
      };
    },
    shutdownTimeoutMs: 1000
  });

  await handler("SIGTERM");

  assert.equal(timeoutCleared, true);
  assert.deepEqual(events, [
    "begin-stop:SIGTERM",
    "warn:Stopping vibe64 server.",
    "unref",
    "unref",
    "before:SIGTERM",
    "close-terminals",
    "close",
    "warn:Stopped vibe64 server.",
    "exit:0"
  ]);
});

test("signal shutdown forces exit when Fastify close stalls", async () => {
  const events = [];
  let timeoutCallback = null;
  const handler = createSignalShutdownHandler({
    app: {
      close() {
        events.push("close");
        return new Promise(() => {});
      },
      log: testLogger(events),
      server: {
        closeAllConnections() {
          events.push("close-all");
        },
        closeIdleConnections() {
          events.push("close-idle");
        }
      }
    },
    capabilityRuntime: idleCapabilityRuntime(),
    beforeClose() {},
    exitProcess(code) {
      events.push(`exit:${code}`);
    },
    closeRuntimeTerminals() {
      events.push("close-terminals");
    },
    setTimeoutFn(callback) {
      timeoutCallback = callback;
      return {
        unref() {
          events.push("unref");
        }
      };
    },
    shutdownTimeoutMs: 1000
  });

  void handler("SIGTERM");
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(typeof timeoutCallback, "function");
  timeoutCallback();

  assert.deepEqual(events, [
    "warn:Stopping vibe64 server.",
    "unref",
    "unref",
    "close-terminals",
    "close",
    "error:Vibe64 server shutdown timed out; forcing process exit.",
    "close-idle",
    "close-all",
    "exit:1"
  ]);
});

test("signal shutdown begins Fastify feature shutdown without waiting for terminal close", async () => {
  let releaseTerminalClose;
  const terminalCloseHeld = new Promise((resolve) => {
    releaseTerminalClose = resolve;
  });
  const events = [];
  const handler = createSignalShutdownHandler({
    app: {
      async close() {
        events.push("close");
      },
      log: testLogger(events)
    },
    capabilityRuntime: idleCapabilityRuntime(),
    beforeClose() {},
    closeRuntimeTerminals() {
      events.push("close-terminals");
      return terminalCloseHeld;
    },
    exitProcess(code) {
      events.push(`exit:${code}`);
    },
    setTimeoutFn() {
      return { unref() {} };
    },
    shutdownTimeoutMs: 1000
  });

  const closing = handler("SIGTERM");
  await new Promise((resolve) => setImmediate(resolve));

  assert.deepEqual(events, [
    "warn:Stopping vibe64 server.",
    "close-terminals",
    "close"
  ]);
  releaseTerminalClose();
  await closing;
  assert.deepEqual(events.slice(-2), [
    "warn:Stopped vibe64 server.",
    "exit:0"
  ]);
});

test("signal shutdown settles capability runtime before Fastify while terminal close continues", async () => {
  let releaseCapabilityRuntime;
  const capabilityRuntimeHeld = new Promise((resolve) => {
    releaseCapabilityRuntime = resolve;
  });
  let releaseTerminalClose;
  const terminalCloseHeld = new Promise((resolve) => {
    releaseTerminalClose = resolve;
  });
  const events = [];
  const handler = createSignalShutdownHandler({
    app: {
      async close() {
        events.push("fastify");
      },
      log: testLogger(events)
    },
    capabilityRuntime: {
      shutdown() {
        events.push("capability-runtime");
        return capabilityRuntimeHeld;
      },
      diagnostics: () => ({ providerShutdowns: [] })
    },
    beforeClose() {},
    closeRuntimeTerminals() {
      events.push("runtime-terminals");
      return terminalCloseHeld;
    },
    exitProcess(code) {
      events.push(`exit:${code}`);
    },
    setTimeoutFn() {
      return { unref() {} };
    },
    shutdownTimeoutMs: 1000
  });

  const closing = handler("SIGTERM");
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(events, [
    "warn:Stopping vibe64 server.",
    "runtime-terminals",
    "capability-runtime"
  ]);

  releaseCapabilityRuntime();
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(events.slice(-1), ["fastify"]);
  releaseTerminalClose();
  await closing;
  assert.deepEqual(events.slice(-2), [
    "warn:Stopped vibe64 server.",
    "exit:0"
  ]);
});

test("the drain SIGKILLs the runtime terminals and ends the commands that ran before the stop began, and the stop ends every command left before it exits", async () => {
  const ended = [];
  const drained = [];
  const timers = [];
  const logged = [];
  const exits = [];
  let releaseClose;
  const closeHeld = new Promise((resolve) => {
    releaseClose = resolve;
  });
  const handler = createSignalShutdownHandler({
    app: {
      close: () => closeHeld,
      log: fieldLogger(logged),
      server: idleHttpServer()
    },
    beginStop() {},
    capabilityRuntime: idleCapabilityRuntime(),
    beforeClose() {},
    clearTimeoutFn() {},
    closeRuntimeTerminals() {},
    drainMs: 600,
    async endCommands(startedBefore) {
      ended.push(startedBefore);
      drained.push(`commands before ${startedBefore}`);
      return { ended: 1 };
    },
    exitProcess(code) {
      exits.push(code);
    },
    killTerminals() {
      drained.push("terminals");
    },
    now: () => 5000,
    setTimeoutFn(callback, ms) {
      timers.push({ callback, ms });
      return { unref() {} };
    },
    shutdownTimeoutMs: 850
  });

  const closing = handler("SIGTERM");
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(timers.map(({ ms }) => ms), [600, 850], "the drain, then the deadline");
  assert.deepEqual(drained, [], "nothing is killed before the drain ends");
  timers[0].callback();
  // Both in the drain timer's own callback, so a deadline that fires right after it finds them done.
  assert.deepEqual(drained, ["terminals", "commands before 5000"], "the drain SIGKILLs the terminals and ends the commands at once");
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(ended, [5000], "the drain ends what was running when the stop began");
  assert.deepEqual(exits, [], "the stop's own work goes on");
  releaseClose();
  await closing;
  assert.deepEqual(ended, [5000, Infinity], "nothing the process started outlives it");
  assert.deepEqual(exits, [0]);
  const stopped = logged.find(({ fields }) => fields.event === "vibe64.server.stopped");
  assert.equal(stopped.level, "warn", "a hosted editor's default level keeps the stop's record");
  assert.equal(stopped.fields.commandsEnded, 2);
  assert.equal(stopped.fields.durationMs, 0);
});

test("signal shutdown closes a real upgraded Socket.IO connection through capability shutdown", async () => {
  const temporaryRoot = await serverTemporaryRoot("vibe64-signal-socket-");
  const previousRuntimeNamespace = process.env.VIBE64_RUNTIME_NAMESPACE;
  process.env.VIBE64_RUNTIME_NAMESPACE = `signal-socket-${process.pid}`;
  let app = null;
  let socket = null;
  const events = [];

  try {
    app = await createServer({
      managedSourceRoot: path.join(temporaryRoot, "managed"),
      projectsRoot: path.join(temporaryRoot, "projects"),
      systemRoot: path.join(temporaryRoot, "state")
    });
    const address = await app.listen({
      host: "127.0.0.1",
      port: 0
    });
    socket = io(address, {
      forceNew: true,
      reconnection: false,
      transports: ["websocket"]
    });
    await new Promise((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error("Socket.IO connection timed out.")), 2000);
      socket.once("connect", () => {
        clearTimeout(timeout);
        resolve();
      });
      socket.once("connect_error", (error) => {
        clearTimeout(timeout);
        reject(error);
      });
    });
    const capabilityRuntime = app.vibe64CapabilityRuntime;
    assert.equal(typeof capabilityRuntime?.shutdown, "function");
    const shutdownCapabilityRuntime = capabilityRuntime.shutdown.bind(capabilityRuntime);
    const fastifyClose = app.close.bind(app);
    app.close = async () => {
      events.push("fastify");
      await fastifyClose();
    };
    const handler = createSignalShutdownHandler({
      app,
      capabilityRuntime: {
        async shutdown() {
          events.push("capability-runtime");
          await shutdownCapabilityRuntime();
        },
        diagnostics: () => capabilityRuntime.diagnostics()
      },
      beforeClose() {},
      closeRuntimeTerminals() {
        events.push("runtime-terminals");
      },
      exitProcess(code) {
        events.push(`exit:${code}`);
      },
      shutdownTimeoutMs: 5000
    });
    const disconnected = new Promise((resolve, reject) => {
      const timeout = setTimeout(() => reject(
        new Error("Socket.IO connection did not observe server shutdown.")
      ), 5000);
      socket.once("disconnect", () => {
        clearTimeout(timeout);
        resolve();
      });
    });

    await handler("SIGTERM");
    await disconnected;

    assert.deepEqual(events, [
      "runtime-terminals",
      "capability-runtime",
      "fastify",
      "exit:0"
    ]);
    assert.equal(socket.connected, false);
  } finally {
    socket?.close();
    await app?.close().catch(() => null);
    if (previousRuntimeNamespace === undefined) {
      delete process.env.VIBE64_RUNTIME_NAMESPACE;
    } else {
      process.env.VIBE64_RUNTIME_NAMESPACE = previousRuntimeNamespace;
    }
    await rm(temporaryRoot, { force: true, recursive: true });
  }
});

test("a shutdown timeout names the operations still running and the provider still stopping, and is no failed stop", async () => {
  const logged = [];
  let timeoutCallback = null;
  const exits = [];
  const failedStops = [];
  const overruns = [];
  const providerShutdowns = [
    { id: "vibe64.colleague", status: "stopped", durationMs: 40 },
    { id: "vibe64.terminals", status: "stopping", durationMs: 7900 }
  ];
  const handler = createSignalShutdownHandler({
    app: {
      async close() {},
      log: fieldLogger(logged),
      server: idleHttpServer()
    },
    capabilityRuntime: {
      shutdown: () => new Promise(() => {}),
      diagnostics: () => ({ providerShutdowns })
    },
    beforeClose() {},
    closeRuntimeTerminals() {},
    exitProcess(code) {
      exits.push(code);
    },
    onStopFailed(error) {
      failedStops.push(error);
    },
    onStopOverran() {
      overruns.push(exits.length);
    },
    setTimeoutFn(callback) {
      timeoutCallback = callback;
      return { unref() {} };
    },
    shutdownTimeoutMs: 1000
  });

  void handler("SIGTERM");
  await new Promise((resolve) => setImmediate(resolve));
  timeoutCallback();

  const timedOut = logged.find(({ fields }) => fields.event === "vibe64.server.shutdown_timeout").fields;
  assert.deepEqual(timedOut.pendingOperations, ["capability-runtime"]);
  assert.deepEqual(timedOut.providerShutdowns, providerShutdowns);
  assert.equal(Number.isInteger(timedOut.durationMs), true);
  assert.deepEqual(exits, [1]);
  // The stop that was asked for ended what still ran on its schedule: no crash is recorded for it.
  assert.deepEqual(failedStops, []);
  assert.deepEqual(overruns, [0], "the overrun is reported once, before the exit");
});

test("a failed shutdown logs each failed operation with its provider and cause", async () => {
  const logged = [];
  const providerFailure = Object.assign(new Error(
    'Provider "vibe64.terminals" shutdown failed: Claude requires a prepared session workspace.',
    { cause: new Error("Claude requires a prepared session workspace.") }
  ), { providerId: "vibe64.terminals" });
  const handler = createSignalShutdownHandler({
    app: {
      async close() {
        throw new Error("fastify close failed");
      },
      log: fieldLogger(logged)
    },
    capabilityRuntime: {
      async shutdown() {
        throw new AggregateError([providerFailure], "Capability runtime shutdown failed: vibe64.terminals.");
      },
      diagnostics: () => ({ providerShutdowns: [{ id: "vibe64.terminals", status: "failed", durationMs: 12 }] })
    },
    beforeClose() {},
    closeRuntimeTerminals() {},
    exitProcess() {},
    setTimeoutFn() {
      return { unref() {} };
    },
    shutdownTimeoutMs: 1000
  });

  await handler("SIGTERM");

  const failed = logged.find(({ fields }) => fields.event === "vibe64.server.stop_failed").fields;
  assert.deepEqual(failed.failedOperations, ["capability-runtime", "fastify"]);
  assert.deepEqual(failed.providerShutdowns, [{ id: "vibe64.terminals", status: "failed", durationMs: 12 }]);
  const [capability, fastify] = failed.error.errors;
  assert.match(capability.message, /Shutdown operation "capability-runtime" failed/u);
  assert.equal(capability.cause.errors[0].message,
    'Provider "vibe64.terminals" shutdown failed: Claude requires a prepared session workspace.');
  assert.equal(fastify.cause.message, "fastify close failed");
});

test("signal shutdown is not held by another route's open WebSocket", async () => {
  const temporaryRoot = await serverTemporaryRoot("vibe64-signal-held-socket-");
  const previousRuntimeNamespace = process.env.VIBE64_RUNTIME_NAMESPACE;
  process.env.VIBE64_RUNTIME_NAMESPACE = `signal-held-socket-${process.pid}`;
  let app = null;
  let socket = null;
  let held = null;
  const logged = [];
  const exits = [];

  try {
    app = await createServer({
      managedSourceRoot: path.join(temporaryRoot, "managed"),
      projectsRoot: path.join(temporaryRoot, "projects"),
      systemRoot: path.join(temporaryRoot, "state")
    });
    const address = await app.listen({ host: "127.0.0.1", port: 0 });
    // The browser lifecycle socket stands in for an open terminal or Preview
    // WebSocket: another route's upgraded connection on the same HTTP server.
    held = new WebSocket(`${address.replace(/^http/u, "ws")}${BROWSER_LIFECYCLE_WEBSOCKET_PATH}`, {
      headers: { Origin: address }
    });
    await new Promise((resolve, reject) => {
      held.once("message", resolve);
      held.once("error", reject);
    });
    socket = io(address, { forceNew: true, reconnection: false, transports: ["websocket"] });
    await new Promise((resolve, reject) => {
      socket.once("connect", resolve);
      socket.once("connect_error", reject);
    });
    const log = app.log;
    const handler = createSignalShutdownHandler({
      app: Object.assign(Object.create(app), { log: fieldLogger(logged, log) }),
      capabilityRuntime: app.vibe64CapabilityRuntime,
      beforeClose() {},
      closeRuntimeTerminals() {},
      exitProcess(code) {
        exits.push(code);
      },
      shutdownTimeoutMs: 3000
    });

    // Its timer goes once the handler ends, so none holds this file's process open after its last test.
    let late;
    try {
      await Promise.race([handler("SIGTERM"), new Promise((resolve) => {
        late = setTimeout(resolve, 3500);
      })]);
    } finally {
      clearTimeout(late);
    }

    assert.deepEqual(logged.filter(({ fields }) => fields.event === "vibe64.server.shutdown_timeout"), []);
    assert.deepEqual(exits, [0]);
  } finally {
    held?.terminate();
    socket?.close();
    await app?.close().catch(() => null);
    if (previousRuntimeNamespace === undefined) {
      delete process.env.VIBE64_RUNTIME_NAMESPACE;
    } else {
      process.env.VIBE64_RUNTIME_NAMESPACE = previousRuntimeNamespace;
    }
    await rm(temporaryRoot, { force: true, recursive: true });
  }
});

test("signal shutdown reaches Fastify feature shutdown when pre-close cleanup fails", async () => {
  const events = [];
  const handler = createSignalShutdownHandler({
    app: {
      async close() {
        events.push("close");
      },
      log: testLogger(events)
    },
    capabilityRuntime: idleCapabilityRuntime(),
    beforeClose() {
      events.push("before-close");
      throw new Error("pre-close failed");
    },
    closeRuntimeTerminals() {
      events.push("close-terminals");
    },
    exitProcess(code) {
      events.push(`exit:${code}`);
    },
    setTimeoutFn() {
      return { unref() {} };
    },
    shutdownTimeoutMs: 1000
  });

  await handler("SIGTERM");

  assert.deepEqual(events, [
    "warn:Stopping vibe64 server.",
    "before-close",
    "close-terminals",
    "close",
    "error:Failed to stop vibe64 server cleanly.",
    "exit:1"
  ]);
});

test("signal shutdown reaches Fastify close when capability shutdown fails", async () => {
  const events = [];
  const handler = createSignalShutdownHandler({
    app: {
      async close() {
        events.push("close");
      },
      log: testLogger(events)
    },
    capabilityRuntime: {
      async shutdown() {
        events.push("capability-runtime");
        throw new Error("capability shutdown failed");
      },
      diagnostics: () => ({ providerShutdowns: [] })
    },
    beforeClose() {},
    closeRuntimeTerminals() {
      events.push("close-terminals");
    },
    exitProcess(code) {
      events.push(`exit:${code}`);
    },
    setTimeoutFn() {
      return { unref() {} };
    },
    shutdownTimeoutMs: 1000
  });

  await handler("SIGTERM");

  assert.deepEqual(events, [
    "warn:Stopping vibe64 server.",
    "close-terminals",
    "capability-runtime",
    "close",
    "error:Failed to stop vibe64 server cleanly.",
    "exit:1"
  ]);
});

test("signal shutdown kills a terminal child and forces exit while stop cleanup is pending", async () => {
  const namespace = `server-shutdown-held-stop-${process.pid}`;
  let releaseStopHook = () => null;
  const heldStopHook = new Promise((resolve) => {
    releaseStopHook = resolve;
  });
  const session = startTerminalSession({
    args: [
      "-lc",
      `"${process.execPath}" -e 'process.stdin.resume(); setInterval(() => {}, 1000);' & ` +
        "child=$!; printf 'shell:%s child:%s\\n' \"$$\" \"$child\"; wait \"$child\""
    ],
    command: "bash",
    commandPreview: "bash shutdown held stop fixture",
    namespace,
    async onStop() {
      await heldStopHook;
    }
  });
  let processIds = [];
  await waitUntil(() => {
    const match = readTerminalSession(session.id, { namespace }).output.match(/shell:(\d+) child:(\d+)/u);
    processIds = match ? match.slice(1).map(Number) : [];
    return processIds.length === 2;
  }, "the terminal's shell and child to print their process ids");
  assert.equal(processIds.length, 2);
  assert.equal(processIds.every((pid) => Number.isSafeInteger(pid) && pid > 1), true);

  const events = [];
  let timeoutCallback;
  const handler = createSignalShutdownHandler({
    app: {
      async close() {
        events.push("fastify");
      },
      log: testLogger(events),
      server: idleHttpServer()
    },
    capabilityRuntime: idleCapabilityRuntime(),
    beforeClose() {},
    closeRuntimeTerminals() {
      return closeTerminalSession(session.id, {
        namespace
      });
    },
    exitProcess(code) {
      events.push(`exit:${code}`);
    },
    setTimeoutFn(callback) {
      timeoutCallback = callback;
      return { unref() {} };
    },
    shutdownTimeoutMs: 2000
  });

  const closing = handler("SIGTERM");
  try {
    await waitForProcessesToExit(processIds);
    assert.equal(processIds.every((pid) => !processIsAlive(pid)), true);
    assert.equal(events.includes("fastify"), true);
    assert.equal(events.some((event) => event.startsWith("exit:")), false);
    timeoutCallback();
    assert.equal(events.includes("error:Vibe64 server shutdown timed out; forcing process exit."), true);
    assert.deepEqual(events.slice(-1), ["exit:1"]);
  } finally {
    releaseStopHook();
    await closing;
    await closeTerminalSession(session.id, {
      namespace
    }).catch(() => null);
  }
  assert.deepEqual(events.filter((event) => event.startsWith("exit:")), ["exit:1"]);
});

test("signal shutdown stops runtime terminals before a stalled Fastify close", async (t) => {
  const namespace = "server-shutdown-running-terminal-test";
  const session = startTerminalSession({
    args: [
      "-e",
      "console.log(`child:${process.pid}`); process.stdin.resume(); setInterval(() => {}, 1000);"
    ],
    command: process.execPath,
    commandPreview: "node shutdown fixture",
    namespace
  });
  // The shutdown handler below closes this terminal; a test that fails before it runs must not leave it running.
  t.after(() => closeTerminalSession(session.id, { namespace }).catch(() => null));
  let childPid = 0;
  await waitUntil(() => {
    const match = readTerminalSession(session.id, { namespace }).output.match(/child:(\d+)/u);
    childPid = Number(match?.[1] || 0);
    return childPid > 0;
  }, "the terminal's child to print its process id");
  assert.equal(Number.isSafeInteger(childPid) && childPid > 1, true);

  let closeStarted = false;
  let timeoutCallback = null;
  const exits = [];
  const handler = createSignalShutdownHandler({
    app: {
      close() {
        closeStarted = true;
        return new Promise(() => {});
      },
      log: testLogger([]),
      server: idleHttpServer()
    },
    capabilityRuntime: idleCapabilityRuntime(),
    beforeClose() {},
    exitProcess(code) {
      exits.push(code);
    },
    setTimeoutFn(callback) {
      timeoutCallback = callback;
      return {
        unref() {}
      };
    },
    shutdownTimeoutMs: 1000
  });

  void handler("SIGTERM");
  await waitUntil(() => closeStarted, "the stalled Fastify close to start");

  assert.equal(closeStarted, true);
  await waitForProcessesToExit([childPid]);
  await waitUntil(() => !readTerminalSession(session.id, { namespace }).ok, "the stopped terminal's session to be gone");
  assert.equal(processIsAlive(childPid), false);
  assert.equal(readTerminalSession(session.id, { namespace }).ok, false);
  timeoutCallback();
  assert.deepEqual(exits, [1]);
});

function fieldLogger(logged, fallback = null) {
  const record = (level) => (fields, message) => {
    logged.push({ level, fields, message });
  };
  return { ...fallback, error: record("error"), info: record("info"), warn: record("warn") };
}

function idleCapabilityRuntime() {
  return {
    async shutdown() {},
    diagnostics: () => ({ providerShutdowns: [] })
  };
}

function idleHttpServer() {
  return {
    closeAllConnections() {},
    closeIdleConnections() {}
  };
}

function testLogger(events) {
  return {
    error(_fields, message) {
      events.push(`error:${message}`);
    },
    info(_fields, message) {
      events.push(`info:${message}`);
    },
    warn(_fields, message) {
      events.push(`warn:${message}`);
    }
  };
}

// A killed process its parent has not reaped yet is a zombie: it has ended all the same (processEnded).
function processIsAlive(pid) {
  try {
    process.kill(pid, 0);
  } catch (error) {
    if (error?.code === "ESRCH") {
      return false;
    }
    throw error;
  }
  if (process.platform !== "linux") {
    return true;
  }
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    return !processEnded(linuxProcessStat(stat));
  } catch (error) {
    if (error?.code === "ENOENT") {
      return false;
    }
    throw error;
  }
}

// Waits for a condition on a machine of any load. The deadline (8 s, inside JSKIT's 10 s for a test) only ends a hang,
// and fails naming what it waited for.
async function waitUntil(check, label, timeoutMs = 8000) {
  for (const deadline = Date.now() + timeoutMs; !check();) {
    assert.ok(Date.now() < deadline, `Timed out waiting for ${label}.`);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

// A stopped process tree takes as long to exit as the machine's load makes it; the deadline only ends a hang.
async function waitForProcessesToExit(pids, timeoutMs = 15_000) {
  for (const deadline = Date.now() + timeoutMs; pids.some(processIsAlive) && Date.now() < deadline;) {
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}
