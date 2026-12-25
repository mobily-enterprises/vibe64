// Runs inside Vibe64's managed execution scope. Only bytes cross this private
// socket: the native process keeps its protocol, authentication and history.
import { spawn } from "node:child_process";
import { timingSafeEqual } from "node:crypto";
import { chmodSync } from "node:fs";
import net from "node:net";

// The editor that started this bridge (conversationExecution.js) gives it a fresh token in its environment and sends
// it, then a newline, as the first bytes of its connection. Every session runs as one account and can reach this
// socket, so a connection without it is closed and the bridge waits on: only the editor's drives the engine. The
// engine never gets the token.
const TOKEN_ENV = "VIBE64_STDIO_BRIDGE_TOKEN";
const TOKEN_WAIT_MS = 10_000;
const token = Buffer.from(String(process.env[TOKEN_ENV] || ""));
delete process.env[TOKEN_ENV];

// An empty umask argument keeps the one this process inherited.
const [socketPath, umask, command, ...args] = process.argv.slice(2);
if (!socketPath || !command) throw new Error("The stdio bridge requires a socket and command.");
if (!token.length) throw new Error(`The stdio bridge requires ${TOKEN_ENV}.`);
if (umask) process.umask(Number.parseInt(umask, 8));
let child;
let connected = false;

/**
 * What the connection sent after the token and its newline, paused; null when it sent anything else, or closed or
 * waited too long first.
 * @param {net.Socket} socket
 * @returns {Promise<Buffer | null>}
 */
function admittedInput(socket) {
  return new Promise((resolve) => {
    let received = Buffer.alloc(0);
    const settle = (rest) => {
      clearTimeout(timer);
      socket.off("data", take);
      socket.off("close", refuse);
      socket.off("end", refuse);
      socket.pause();
      resolve(rest);
    };
    const refuse = () => settle(null);
    const take = (chunk) => {
      received = Buffer.concat([received, chunk]);
      if (received.length <= token.length) return;
      const matches = timingSafeEqual(received.subarray(0, token.length), token) && received[token.length] === 0x0a;
      settle(matches ? received.subarray(token.length + 1) : null);
    };
    const timer = setTimeout(refuse, TOKEN_WAIT_MS);
    socket.on("data", take);
    socket.once("close", refuse);
    socket.once("end", refuse);
  });
}

// Connections still to send their token: once one is admitted, the rest are closed.
// readable-check: allow no-process-state - per-process: this bridge process's own sockets still to send their token
const waiting = new Set();
const server = net.createServer({ allowHalfOpen: true }, async (socket) => {
  socket.on("error", () => {});
  if (connected) return socket.destroy();
  waiting.add(socket);
  const input = await admittedInput(socket);
  waiting.delete(socket);
  if (!input || connected) return socket.destroy();
  connected = true;
  server.close();
  for (const other of waiting) other.destroy();
  // Claude's own git and gh probes leave stdin open, which a managed command
  // that takes input would wait on. Identify Claude itself as their parent, whose
  // commands read none; exec preserves this PID while keeping Bash tool pipelines intact.
  child = spawn("/bin/sh", ["-c",
    'export VIBE64_CODEX_GIT_COMMAND_NO_STDIN_PARENT_PID=$$; exec "$@"',
    "vibe64-stdio", command, ...args
  ], { stdio: ["pipe", "pipe", "inherit"], env: process.env });
  child.on("error", () => socket.destroy());
  child.stdin.on("error", () => socket.destroy());
  let outputEnded = false;
  child.stdout.once("end", () => {
    outputEnded = true;
  });
  child.stdout.pipe(socket);
  if (input.length) child.stdin.write(input);
  socket.pipe(child.stdin);
  // Input EOF may precede the reply. Scope cleanup still belongs to the host;
  // a fully broken stream can terminate the bridge's owned process group early.
  socket.on("close", () => {
    if (outputEnded || child.exitCode !== null || child.signalCode !== null) return;
    if (process.platform !== "win32") process.kill(-process.pid, "SIGTERM");
    else child.kill();
  });
  child.on("close", (code, signal) => {
    socket.end();
    if (signal) process.kill(process.pid, signal);
    else process.exitCode = code ?? 1;
  });
  // A stop signals this bridge's whole process group. The bridge ends after its child, which it reaps, and then as
  // the signal asked: an orphan would wait for init to reap it, and the stop reads the group as running until then.
  // The child's input ends here as it did when the bridge died at once, so a child that no signal reached, the
  // bridge's alone, still ends; one that outlasts the stop's grace ends with the bridge at its SIGKILL.
  process.on("SIGTERM", () => {
    const end = () => {
      process.removeAllListeners("SIGTERM");
      process.kill(process.pid, "SIGTERM");
    };
    if (child.exitCode !== null || child.signalCode !== null) return end();
    socket.unpipe(child.stdin);
    child.stdin.end();
    child.once("exit", end);
  });
});
server.on("error", (error) => {
  throw error;
});
// Set the socket's mode synchronously: the listening callback runs before any
// connection is handled, and the first connection closes the server, which
// removes the socket. A chmod queued behind other thread-pool work could run
// after that, fail and end the bridge with the client's first bytes unread
// (the client then reads ECONNRESET).
server.listen(socketPath, () => chmodSync(socketPath, 0o600));
setTimeout(() => {
  if (!connected) process.exit(1);
}, 30_000).unref();
