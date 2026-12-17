import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { promisify } from "node:util";

import { startCommandSpawner } from "../../packages/vibe64-execution/src/server/engines/commandSpawner.js";
import { installVibe64ManagedExecutionProvider } from "../../packages/vibe64-execution/src/server/managedExecution.js";
import {
  createSessionCommandServers,
  requestUnixJsonCommand
} from "../../packages/vibe64-terminals/src/server/unixJsonCommand.js";

// A session's control (its agent's Git, Env, Preview, database and session commands) admits a request that carries its
// token, session and generation. On a managed host every session runs as the workspace daemon, so every session can
// read every other session's tokens (the session's control files, and its environment through /proc), and a control
// admitted whichever process sent them. Each control now admits, beside the editor itself, only a caller inside one of
// its own session's units: the caller's process, from the socket (SO_PEERPIDFD), its unit, from its cgroup, and that
// unit's session, from the executions this editor started. tests/server/sessionEscapesHost.unit.test.js makes the
// copied-token attack from one real unit into another session's control.
const posix = { skip: process.platform !== "linux" && "SO_PEERPIDFD is Linux's." };
const quiet = { debug() {}, error() {}, info() {}, warn() {} };
const runFile = promisify(execFile);

const CLIENT = `
const http = require("node:http");
const [socketPath, body] = process.argv.slice(1);
const request = http.request({ socketPath, path: "/proof/run", method: "POST" }, (response) => {
  let text = "";
  response.on("data", (chunk) => { text += chunk; });
  response.on("end", () => process.stdout.write(JSON.stringify({ status: response.statusCode, text })));
});
request.on("error", (error) => process.stdout.write(JSON.stringify({ error: error.message })));
request.end(body);
`;

async function controlFixture(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-session-control-peer-"));
  const ran = [];
  const servers = createSessionCommandServers({
    routePrefix: "/proof",
    routes: { "/proof/run": { handle: ({ sessionId }) => { ran.push(sessionId); return { ok: true }; } } },
    label: "proof",
    maxBytes: 64 * 1024,
    invalidJsonError: { code: "proof_invalid_json", message: "Invalid JSON." },
    tooLargeError: { code: "proof_too_large", message: "Too large." },
    notFound: { ok: false, code: "proof_not_found" },
    rejection: { statusCode: 409, payload: { ok: false, code: "proof_stale" } },
    requestFailure: { fallbackCode: "proof_failed", fallbackMessage: "Failed." },
    directoryMode: 0o700
  });
  const socketPath = path.join(root, "proof.sock");
  const entry = await servers.ensure({ commandService: { logger: quiet }, sessionId: "session-a", socketPath });
  t.after(async () => {
    await servers.closeForSession("session-a");
    await rm(root, { force: true, recursive: true });
  });
  const body = JSON.stringify({ generationId: entry.generationId, sessionId: "session-a", token: entry.token });
  return { body, entry, ran, socketPath };
}

async function managedHost(t) {
  const release = installVibe64ManagedExecutionProvider({ runCommand: async () => ({ ok: false }), stopExecution: async () => ({ ok: true }) });
  t.after(release);
}

async function fromOtherProcess(socketPath, body) {
  const { stdout } = await runFile(process.execPath, ["-e", CLIENT, socketPath, body], { timeout: 30_000 });
  return JSON.parse(stdout);
}

for (const [through, prepare] of [
  ["in the editor's own process", () => {}],
  ["through the command spawner", () => startCommandSpawner()]
]) {
  test(`on a managed host, a control refuses its own token from a process outside its session's units (${through})`, posix, async (t) => {
    prepare();
    await managedHost(t);
    const { body, ran, socketPath } = await controlFixture(t);
    const copied = await fromOtherProcess(socketPath, body);
    assert.equal(copied.status, 403, JSON.stringify(copied));
    assert.match(copied.text, /vibe64_agent_control_peer_refused/u);
    assert.deepEqual(ran, []);
    // The editor itself (its own checks of its controls) is admitted.
    const own = await requestUnixJsonCommand({ socketPath, path: "/proof/run", body: JSON.parse(body), timeoutMs: 30_000 });
    assert.equal(own.statusCode, 200, own.text);
    assert.deepEqual(ran, ["session-a"]);
  });
}

// A person's own computer runs every session as that person: there is no other session to tell apart.
test("without a managed host, a control admits its token from any of the person's processes", posix, async (t) => {
  const { body, ran, socketPath } = await controlFixture(t);
  const answer = await fromOtherProcess(socketPath, body);
  assert.equal(answer.status, 200, JSON.stringify(answer));
  assert.deepEqual(ran, ["session-a"]);
});

// The caller check runs on every request, and the AI's Git sends one for every git command it runs: it reads the
// caller with one python3 start that imports nothing slow, so a request costs about one bare python3 start, whether
// a run sends 5 or 50 (`import socket, json` once tripled it, and every wrapped git call paid it).
test("on a managed host, a control's caller check costs about one bare python3 start per request, flat from 5 to 50", posix, async (t) => {
  await managedHost(t);
  const { body, socketPath } = await controlFixture(t);
  const perCall = async (calls, once) => {
    const startedAt = performance.now();
    for (let index = 0; index < calls; index += 1) await once();
    return (performance.now() - startedAt) / calls;
  };
  const bare = await perCall(10, () => runFile("python3", ["-I", "-S", "-c", ""], { timeout: 30_000 }));
  const request = async () => {
    const answer = await requestUnixJsonCommand({ socketPath, path: "/proof/run", body: JSON.parse(body), timeoutMs: 30_000 });
    assert.equal(answer.statusCode, 200, answer.text);
  };
  const few = await perCall(5, request);
  const many = await perCall(50, request);
  const costs = JSON.stringify({ bare, few, many });
  assert.ok(few <= bare * 1.5 + 5, `5 requests cost ${costs} ms each`);
  assert.ok(many <= bare * 1.5 + 5, `50 requests cost ${costs} ms each`);
  assert.ok(many <= few * 1.5 + 5, `the cost per request grows with requests: ${costs}`);
});
