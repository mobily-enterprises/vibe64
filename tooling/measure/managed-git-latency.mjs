#!/usr/bin/env node
// Times the managed `git` (the session wrapper on PATH) against the real git, and the session control's health route,
// which skips the peer check. Node built-ins only, so the one file can be copied into any session and run there.
// Usage: node managed-git-latency.mjs [--repo <path>] [--calls 40] [--load N]
import { spawn, spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";

const argv = process.argv.slice(2);
const option = (name, fallback) => {
  const at = argv.indexOf(`--${name}`);
  return at >= 0 && argv[at + 1] !== undefined ? argv[at + 1] : fallback;
};
const calls = Math.max(1, Number.parseInt(option("calls", "40"), 10) || 40);
const load = Math.max(0, Number.parseInt(option("load", "0"), 10) || 0);
const COMMANDS = [["--version"], ["rev-parse", "HEAD"], ["status", "--porcelain"], ["log", "-1"]];

function onPath(name) {
  return String(process.env.PATH || "").split(path.delimiter).filter(Boolean)
    .map((dir) => path.join(dir, name)).filter((file) => existsSync(file));
}
const pathGits = onPath("git");
const wrapperGit = pathGits[0] || "git";
const wrapperDir = process.env.VIBE64_CODEX_GIT_COMMAND_WRAPPER_DIR || path.dirname(wrapperGit);
const isWrapper = wrapperDir.includes("codex-git-command") || wrapperGit.includes("codex-git-command");
// Past the wrapper and past any shell guard script: the first git binary that is not a `#!` script.
const isScript = (file) => { try { return readFileSync(file).subarray(0, 2).toString() === "#!"; } catch { return true; } };
const realGit = [...pathGits.filter((file) => path.dirname(file) !== path.dirname(wrapperGit)),
  "/usr/bin/git", "/usr/local/bin/git", "/bin/git"].find((file) => existsSync(file) && !isScript(file));
const repo = path.resolve(option("repo", "") ||
  String(spawnSync(realGit || wrapperGit, ["rev-parse", "--show-toplevel"], { encoding: "utf8" }).stdout).trim() || ".");

const loadPids = [];
function stopLoad() {
  for (const pid of loadPids.splice(0)) {
    try { process.kill(pid, "SIGKILL"); } catch { /* already gone */ }
  }
}
for (const signal of ["SIGINT", "SIGTERM"]) process.on(signal, () => { stopLoad(); process.exit(130); });
process.on("exit", stopLoad);

const ms = (start) => Number(process.hrtime.bigint() - start) / 1e6;
// One call, timed from spawn to exit; a failure message when it did not exit 0.
function spawnOnce(file, args) {
  const start = process.hrtime.bigint();
  const result = spawnSync(file, args, { cwd: repo, stdio: ["ignore", "ignore", "pipe"] });
  const failure = result.status === 0 ? "" : `exit ${result.status}: ${String(result.stderr || result.error).trim().slice(0, 160)}`;
  return { ms: ms(start), failure };
}

function controlIdentity() {
  const env = process.env;
  const fromEnv = { socketPath: env.VIBE64_CODEX_GIT_COMMAND_SOCKET, sessionId: env.VIBE64_CODEX_GIT_COMMAND_SESSION_ID,
    token: env.VIBE64_CODEX_GIT_COMMAND_TOKEN, generationId: env.VIBE64_CODEX_GIT_COMMAND_GENERATION };
  if (Object.values(fromEnv).every(Boolean)) return fromEnv;
  try { return JSON.parse(readFileSync(path.join(wrapperDir, "controls", "git.json"), "utf8")); } catch { return fromEnv; }
}
// One POST to <prefix>/health on a fresh connection, as the wrapper sends its run request.
function healthOnce({ socketPath, sessionId, token, generationId }) {
  const body = Buffer.from(JSON.stringify({ generationId, sessionId, token }));
  return new Promise((resolve, reject) => {
    const socket = net.createConnection(socketPath);
    let answer = "";
    const timer = setTimeout(() => socket.destroy(new Error("health timed out after 5 s")), 5000);
    socket.once("error", (error) => { clearTimeout(timer); reject(error); });
    socket.once("connect", () => socket.write(Buffer.concat([Buffer.from("POST /codex-git-command/health HTTP/1.1\r\n"
      + `Host: localhost\r\nContent-Type: application/json\r\nContent-Length: ${body.length}\r\nConnection: close\r\n\r\n`), body])));
    socket.on("data", (chunk) => { answer += chunk; });
    socket.once("close", () => { clearTimeout(timer); resolve(answer.split(" ")[1] || "no answer"); });
  });
}
const identity = controlIdentity();
async function healthTimed() {
  if (!identity.socketPath || !identity.token) return { failure: "no control identity (env or controls/git.json)" };
  const start = process.hrtime.bigint();
  try {
    const status = await healthOnce(identity);
    return status === "200" ? { ms: ms(start), failure: "" } : { failure: `health answered HTTP ${status}` };
  } catch (error) {
    return { failure: `${error.code || ""} ${error.message}`.trim() };
  }
}

function stats(samples) {
  if (!samples.length) return null;
  const sorted = [...samples].sort((a, b) => a - b);
  const at = (q) => sorted[Math.min(sorted.length - 1, Math.ceil(q * sorted.length) - 1)];
  const round = (value) => Math.round(value * 10) / 10;
  return { min: round(sorted[0]), p50: round(at(0.5)), p95: round(at(0.95)), max: round(sorted.at(-1)) };
}
const loadavg = () => os.loadavg().map((value) => value.toFixed(2)).join(" ");

const startLoad = loadavg();
const rows = [];
try {
  for (let index = 0; index < load; index += 1) {
    loadPids.push(spawn(process.execPath, ["-e", "for(;;){}"], { stdio: "ignore" }).pid);
  }
  // Rows: every command through both clients, then node start-up and the health route.
  for (const args of COMMANDS) {
    rows.push({ client: isWrapper ? "managed" : "path", command: `git ${args.join(" ")}`, once: () => spawnOnce(wrapperGit, args) });
    if (realGit) rows.push({ client: "real", command: `git ${args.join(" ")}`, once: () => spawnOnce(realGit, args) });
  }
  rows.push({ client: "node", command: "node -e ''", once: () => spawnOnce(process.execPath, ["-e", ""]) });
  rows.push({ client: "control", command: "POST health", once: healthTimed });
  // Each round times every row once, in turn, so all rows see the same load.
  for (const row of rows) Object.assign(row, { samples: [], failure: "" });
  for (let round = 0; round < calls; round += 1) {
    for (const row of rows) {
      const result = await row.once();
      if (result.ms !== undefined) row.samples.push(result.ms);
      if (result.failure && !row.failure) row.failure = result.failure;
    }
  }
} finally {
  stopLoad();
}
const endLoad = loadavg();

console.log(`host ${os.hostname()}  cpus ${os.cpus().length}  load-children ${load}  calls ${calls}`);
console.log(`repo ${repo}\nmanaged ${wrapperGit}${isWrapper ? "" : " (not the wrapper)"}\nreal    ${realGit || "(not found)"}`);
console.log(`loadavg start ${startLoad}  end ${endLoad}\n`);
console.log(`${"command".padEnd(24)}${"client".padEnd(9)}${["min", "p50", "p95", "max"].map((h) => h.padStart(9)).join("")}  (ms)`);
const summary = { host: os.hostname(), cpus: os.cpus().length, load, calls, loadStart: startLoad, loadEnd: endLoad, results: {} };
for (const row of rows) {
  const s = stats(row.samples);
  const cells = s ? [s.min, s.p50, s.p95, s.max].map((v) => v.toFixed(1).padStart(9)).join("") : "        -".repeat(4);
  console.log(`${row.command.padEnd(24)}${row.client.padEnd(9)}${cells}${row.failure ? `  ! ${row.failure}` : ""}`);
  summary.results[`${row.client}:${row.command}`] = s ? { ...s, ...(row.failure && { failure: row.failure }) } : { failure: row.failure };
}
const p50 = (client, command) => summary.results[`${client}:${command}`]?.p50;
const overhead = p50("managed", "git --version") - p50("real", "git --version");
if (Number.isFinite(overhead)) {
  // Only the Node client pays a Node start on each call; the native client starts as plain git does.
  const nodeClient = readFileSync(wrapperGit).subarray(0, 2).toString("latin1") === "#!";
  const start = nodeClient ? p50("node", "node -e ''") || 0 : 0;
  const rest = overhead - start - (p50("control", "POST health") || 0);
  console.log(`\nmanaged overhead p50 ${overhead.toFixed(1)} ms = ${nodeClient ? `node start ${start} + ` : "(native client) "}`
    + `control round trip ${p50("control", "POST health") ?? "?"} + rest (peer check, run) ${rest.toFixed(1)}`);
  Object.assign(summary, { overheadP50: Math.round(overhead * 10) / 10, peerAndRunP50: Math.round(rest * 10) / 10 });
}
console.log(JSON.stringify(summary));
