import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { constants, readFileSync } from "node:fs";
import { mkdir, mkdtemp, open, rm, stat, writeFile } from "node:fs/promises";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { AppError } from "@jskit-ai/kernel/server/runtime";

import { execFileCommand } from "../../packages/vibe64-execution/src/server/engines/commandSpawner.js";
import {
  forgetVibe64Execution,
  forgetVibe64SessionExecutions,
  installVibe64ManagedExecutionProvider,
  noteVibe64SessionExecution,
  noteVibe64SharedExecution,
  vibe64ExecutionServesSession
} from "../../packages/vibe64-execution/src/server/managedExecution.js";
import { executionOfCgroup } from "../../packages/vibe64-execution/src/server/sessionPeer.js";
import { runWithProjectRequestContext } from "../../packages/vibe64-core/src/server/projectRequestContext.js";
import { prepareCodexGitCommand, removeCodexGitCommandSession } from "../../packages/vibe64-terminals/src/server/codexGitCommand.js";
import {
  createSessionCommandServers,
  requestUnixJsonCommand,
  subscribeUnixCommandControlChanges
} from "../../packages/vibe64-terminals/src/server/unixJsonCommand.js";
import { serviceForSession, sessionSource } from "./codexGitCommandFixtures.js";
import { withTemporaryRoot } from "./vibe64TestHelpers.js";

// A session's control server (unixJsonCommand.js): what it answers to each request before and after its route, how it
// reports its lifecycle, and, on a managed host, how it tells which work sent a request (sessionPeer.js).
// sessionControlPeer.unit.test.js covers the caller check's admit and refuse; sessionControlPeerPython.unit.test.js
// the python3 it reads the caller with.
const posix = { skip: process.platform !== "linux" && "SO_PEERPIDFD is Linux's." };
const runFile = promisify(execFile);
const UNIX_JSON_COMMAND_URL = pathToFileURL(path.resolve(import.meta.dirname,
  "../../packages/vibe64-terminals/src/server/unixJsonCommand.js")).href;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;

const CONTROL = Object.freeze({
  routePrefix: "/proof",
  label: "proof",
  maxBytes: 256,
  invalidJsonError: { code: "proof_invalid_json", message: "Invalid JSON." },
  tooLargeError: { code: "proof_too_large", message: "Too large." },
  notFound: { ok: false, code: "proof_not_found" },
  rejection: { statusCode: 409, payload: { ok: false, code: "proof_stale" } },
  requestFailure: { fallbackCode: "proof_failed", fallbackMessage: "Failed." },
  directoryMode: 0o700
});

function recordingLogger() {
  const records = [];
  const at = (level) => (fields, message) => records.push({ level, fields, message });
  return { logger: { debug() {}, error: at("error"), info: at("info"), warn: at("warn") }, records };
}

function controlChanges(t) {
  const changes = [];
  t.after(subscribeUnixCommandControlChanges((event) => changes.push(event)));
  return changes;
}

async function controlFixture(t, { routes = {}, healthTimeoutMs } = {}) {
  const root = await mkdtemp(path.join(os.tmpdir(), "v64-ctl-"));
  const ran = [];
  const { logger, records } = recordingLogger();
  const commandService = { logger };
  const servers = createSessionCommandServers({
    ...CONTROL,
    ...(healthTimeoutMs ? { healthTimeoutMs } : {}),
    routes: {
      "/proof/run": { handle: (request) => { ran.push(request); return { ok: true }; } },
      ...routes
    }
  });
  const socketPath = path.join(root, "proof.sock");
  t.after(async () => {
    await servers.closeForSession("session-a");
    await rm(root, { force: true, recursive: true });
  });
  const entry = await servers.ensure({ commandService, sessionId: "session-a", socketPath });
  const credentials = { generationId: entry.generationId, sessionId: "session-a", token: entry.token };
  return { commandService, credentials, entry, ran, records, root, servers, socketPath };
}

// A request whose body is sent exactly as given (requestUnixJsonCommand always sends JSON).
function rawRequest(socketPath, requestPath, text = "", method = "POST") {
  return new Promise((resolve, reject) => {
    const request = http.request({ agent: false, method, path: requestPath, socketPath }, (response) => {
      let body = "";
      response.setEncoding("utf8");
      response.on("data", (chunk) => { body += chunk; });
      response.once("end", () => resolve({ payload: JSON.parse(body || "null"), statusCode: response.statusCode, text: body }));
    });
    request.once("error", reject);
    request.end(text);
  });
}

async function managedHost(t) {
  t.after(installVibe64ManagedExecutionProvider({ runCommand: async () => ({ ok: false }), stopExecution: async () => ({ ok: true }) }));
}

const CLIENT = `
const http = require("node:http");
const [socketPath, requestPath, body] = process.argv.slice(1);
const request = http.request({ socketPath, path: requestPath, method: "POST" }, (response) => {
  let text = "";
  response.on("data", (chunk) => { text += chunk; });
  response.on("end", () => process.stdout.write(JSON.stringify({ pid: process.pid, status: response.statusCode, text })));
});
request.on("error", (error) => process.stdout.write(JSON.stringify({ error: error.message })));
request.end(body);
`;

async function fromOtherProcess(socketPath, requestPath, body) {
  const { stdout } = await runFile(process.execPath, ["-e", CLIENT, socketPath, requestPath, JSON.stringify(body)], { timeout: 30_000 });
  const answer = JSON.parse(stdout);
  return { ...answer, payload: answer.text ? JSON.parse(answer.text) : null };
}

// The process that connects forks and exits at once; its child sends the request once the parent has been reaped,
// so the connection's peer (the process that connected) has no pid left to read.
const ORPHANED_CLIENT = `
import os, socket, sys, time
socket_path, body = sys.argv[1], sys.argv[2].encode()
peer = socket.socket(socket.AF_UNIX)
peer.connect(socket_path)
parent = os.getpid()
if os.fork():
    os._exit(0)
while True:
    try:
        os.kill(parent, 0)
        time.sleep(0.005)
    except ProcessLookupError:
        break
peer.sendall(b"POST /proof/run HTTP/1.1\\r\\nHost: proof\\r\\nConnection: close\\r\\nContent-Length: %d\\r\\n\\r\\n" % len(body) + body)
answer = b""
while chunk := peer.recv(65536):
    answer += chunk
sys.stdout.write(answer.decode())
`;

test("a control answers its notFound payload with 404 to a method other than POST and to a route it does not serve", async (t) => {
  const { ran, socketPath } = await controlFixture(t);
  for (const [method, route] of [["GET", "/proof/run"], ["PUT", "/proof/health"], ["POST", "/proof/elsewhere"]]) {
    const answer = await rawRequest(socketPath, route, "", method);
    assert.equal(answer.statusCode, 404, `${method} ${route}`);
    assert.deepEqual(answer.payload, CONTROL.notFound);
  }
  assert.deepEqual(ran, []);
});

// Each control declares its own refusal for a request too large to read, and the caller gets it: a body just over the
// limit, and one many times the limit that arrives in many chunks, so the refusal is still owed while the caller sends.
test("a request body over the control's limit is refused with the control's 413 without running the route", async (t) => {
  const { credentials, ran, socketPath } = await controlFixture(t);
  for (const padding of [CONTROL.maxBytes, 4 * 1024 * 1024]) {
    const answer = await requestUnixJsonCommand({
      socketPath, path: "/proof/run", body: { ...credentials, pad: "x".repeat(padding) }, timeoutMs: 30_000
    });
    assert.equal(answer.statusCode, 413, `${padding}: ${answer.text}`);
    assert.equal(answer.payload.code, CONTROL.tooLargeError.code);
    assert.equal(answer.payload.error, CONTROL.tooLargeError.message);
  }
  assert.deepEqual(ran, []);
});

test("a body that is not JSON is refused with 400; an empty, array, null or number body counts as {} and is refused as stale", async (t) => {
  const { ran, socketPath } = await controlFixture(t);
  const invalid = await rawRequest(socketPath, "/proof/run", "{\"token\":");
  assert.equal(invalid.statusCode, 400);
  assert.equal(invalid.payload.code, "proof_invalid_json");
  assert.equal(invalid.payload.error, "Invalid JSON.");
  for (const text of ["", "[]", "null", "5"]) {
    const answer = await rawRequest(socketPath, "/proof/run", text);
    assert.equal(answer.statusCode, 409, JSON.stringify(text));
    assert.deepEqual(answer.payload, CONTROL.rejection.payload);
  }
  assert.deepEqual(ran, []);
});

test("a control compares token, session and generation trimmed, and passes its route the other fields alone", async (t) => {
  const { credentials, ran, socketPath } = await controlFixture(t);
  const padded = Object.fromEntries(Object.entries(credentials).map(([name, value]) => [name, `  ${value} `]));
  const answer = await requestUnixJsonCommand({ socketPath, path: "/proof/run", body: { ...padded, args: ["status"], cwd: "/x" } });
  assert.equal(answer.statusCode, 200, answer.text);
  assert.deepEqual(answer.payload, { ok: true });
  assert.equal(ran.length, 1);
  assert.deepEqual(ran[0].fields, { args: ["status"], cwd: "/x" });
  assert.equal(ran[0].sessionId, "session-a");
  assert.equal(ran[0].input.token, padded.token);
});

test("a stale generation with the right token and session is reported as rejected, naming it only when it is a UUID; other wrong credentials are not", async (t) => {
  const { credentials, entry, ran, records, socketPath } = await controlFixture(t);
  const changes = controlChanges(t);
  const stale = "0f0e0d0c-0b0a-4909-8807-060504030201";
  const rejectedLogs = () => records.filter(({ fields }) => fields.event === "vibe64.agent_controls.rejected");
  for (const body of [
    { ...credentials, sessionId: "session-b" },
    { ...credentials, token: "copied-token" },
    { ...credentials, sessionId: "session-b", generationId: stale }
  ]) {
    const answer = await requestUnixJsonCommand({ socketPath, path: "/proof/run", body });
    assert.equal(answer.statusCode, 409);
    assert.deepEqual(answer.payload, CONTROL.rejection.payload);
  }
  assert.deepEqual(changes, []);
  assert.deepEqual(rejectedLogs(), []);
  for (const generationId of [stale, "stale"]) {
    const answer = await requestUnixJsonCommand({ socketPath, path: "/proof/run", body: { ...credentials, generationId } });
    assert.equal(answer.statusCode, 409);
  }
  const event = { socketPath, sessionId: "session-a", generationId: entry.generationId, reason: "rejected" };
  assert.deepEqual(changes, [event, event]);
  assert.deepEqual(rejectedLogs().map(({ level, fields }) => [level, fields.receivedGeneration, fields.generationId]),
    [["warn", stale, entry.generationId], ["warn", "", entry.generationId]]);
  assert.deepEqual(ran, []);
});

test("the Git control refuses a stale generation with its reconnect payload", async () => {
  await withTemporaryRoot(async (root) => {
    const session = sessionSource(root, "git-control-session");
    const options = {
      env: { VIBE64_CODEX_ATTACHMENTS_ROOT: path.join(root, "attachments") },
      sessionId: session.sessionId,
      stateRoot: path.join(root, "state")
    };
    const prepared = await prepareCodexGitCommand({ ...options, commandService: serviceForSession(session) });
    try {
      const answer = await requestUnixJsonCommand({
        socketPath: prepared.hostSocketPath,
        path: "/codex-git-command/run",
        body: {
          args: ["status"],
          generationId: "stale",
          sessionId: session.sessionId,
          token: prepared.env.VIBE64_CODEX_GIT_COMMAND_TOKEN
        }
      });
      assert.equal(answer.statusCode, 409, answer.text);
      assert.deepEqual(answer.payload, {
        code: "vibe64_agent_control_unavailable",
        diagnostic: { stage: "control", commandSubmitted: false, executionId: null },
        error: "Managed Git control generation is no longer current. Reconnect the assistant.",
        messageCode: "vibe64_agent_git_control_stale",
        ok: false
      });
    } finally {
      await removeCodexGitCommandSession(options);
    }
  });
});

// CI, 23 Dec 2026: the test above failed with "ENOTEMPTY: directory not empty, rmdir '…/codex-git-command/<session>'".
// A prepare leaves the session's git write (the native client, once built) running after it returns, and the
// removal ran while that write put its program in the folder. Here the build is held by a cc of the test's own, and
// the write held reading the session's git, made a pipe that answers when the test writes to it: the removal waits for
// the write under way, then removes the folder whole, and the session gets its git with nothing logged.
test("a session's removal waits for its git write under way, then removes the folder whole", posix, async () => {
  await withTemporaryRoot(async (root) => {
    const bin = path.join(root, "bin");
    await mkdir(bin);
    const go = path.join(bin, "cc.go");
    await runFile("mkfifo", [go]);
    // The build waits for the test's word, then "builds" a program the test never runs.
    await writeFile(path.join(bin, "cc"), `#!/bin/sh
read word < '${go}'
while [ "$#" -gt 0 ]; do
  if [ "$1" = "-o" ]; then printf 'built' > "$2"; fi
  shift
done
`, { mode: 0o755 });
    const session = sessionSource(root, "git-write-session");
    const options = {
      env: { PATH: `${bin}${path.delimiter}${process.env.PATH}`, VIBE64_CODEX_ATTACHMENTS_ROOT: path.join(root, "attachments") },
      sessionId: session.sessionId,
      stateRoot: path.join(root, "state")
    };
    const { logger, records } = recordingLogger();
    const prepared = await prepareCodexGitCommand({ ...options, commandService: serviceForSession(session, { logger }) });
    const gitPath = path.join(prepared.hostWrapperDir, "git");
    await rm(gitPath);
    await runFile("mkfifo", [gitPath]);
    await writeFile(go, "go\n");
    // The write has opened the session's git once a writer that does not wait can open it (ENXIO until a reader has).
    let held = null;
    for (const deadline = Date.now() + 10_000; !held;) {
      held = await open(gitPath, constants.O_WRONLY | constants.O_NONBLOCK).catch((error) => {
        if (error?.code !== "ENXIO" || Date.now() > deadline) throw error;
        return null;
      });
      if (!held) await delay(10);
    }
    let settled = false;
    const removal = removeCodexGitCommandSession(options).then(() => { settled = true; return "removed"; });
    // The removal closes the session's control first (its socket leaves the folder), then waits for the write: from
    // there a removal that did not wait would go on to remove the folder, so the folder must stay, and the removal
    // stay unsettled, through a run of checks of it.
    for (const deadline = Date.now() + 10_000; await stat(prepared.hostSocketPath).then(() => true, () => false);) {
      if (Date.now() > deadline) assert.fail("the removal never closed the session's control");
      await delay(5);
    }
    for (let check = 0; check < 40; check += 1) {
      assert.equal(settled, false, "the removal waits for the git write under way");
      await stat(prepared.hostWrapperDir);
    }
    await held.write("an older git");
    await held.close();
    assert.equal(await removal, "removed");
    assert.equal(await prepared.gitClient, "native");
    await assert.rejects(stat(prepared.hostWrapperDir), { code: "ENOENT" });
    assert.deepEqual(records.filter(({ level }) => level !== "info"), []);
  });
});

test("a route's thrown Error answers the fallback code at its status, an AppError its own status, and a sent response stays as sent", async (t) => {
  const { credentials, socketPath } = await controlFixture(t, {
    routes: {
      "/proof/plain": { handle: () => { throw new Error("Plain failure."); } },
      "/proof/teapot": { handle: () => { throw new AppError(418, "Short and stout.", { code: "proof_teapot" }); } },
      "/proof/sent": {
        handle: ({ response }) => {
          response.writeHead(202, { "Content-Type": "text/plain" });
          response.end("already answered");
          throw new Error("After the answer.");
        }
      }
    }
  });
  const plain = await requestUnixJsonCommand({ socketPath, path: "/proof/plain", body: credentials });
  assert.equal(plain.statusCode, 400);
  assert.equal(plain.payload.code, "proof_failed");
  assert.equal(plain.payload.error, "Plain failure.");
  assert.equal(plain.payload.ok, false);
  const teapot = await requestUnixJsonCommand({ socketPath, path: "/proof/teapot", body: credentials });
  assert.equal(teapot.statusCode, 418);
  assert.equal(teapot.payload.code, "proof_teapot");
  assert.equal(teapot.payload.error, "Short and stout.");
  const sent = await requestUnixJsonCommand({ socketPath, path: "/proof/sent", body: credentials });
  assert.equal(sent.statusCode, 202);
  assert.equal(sent.text, "already answered");
});

test("on a managed host, health skips the caller check, wrong credentials are refused before it, and a refused caller is logged", posix, async (t) => {
  await managedHost(t);
  const { credentials, entry, ran, records, socketPath } = await controlFixture(t);
  const health = await fromOtherProcess(socketPath, "/proof/health", credentials);
  assert.equal(health.status, 200, health.text);
  assert.deepEqual(health.payload, { generationId: entry.generationId, ok: true, sessionId: "session-a" });
  const wrong = await fromOtherProcess(socketPath, "/proof/run", { ...credentials, token: "copied-token" });
  assert.equal(wrong.status, 409, wrong.text);
  assert.deepEqual(wrong.payload, CONTROL.rejection.payload);
  assert.equal(records.some(({ fields }) => fields.event === "vibe64.agent_controls.peer_refused"), false);
  const refused = await fromOtherProcess(socketPath, "/proof/run", credentials);
  assert.equal(refused.status, 403, refused.text);
  assert.equal(refused.payload.code, "vibe64_agent_control_peer_refused");
  assert.equal(refused.payload.error, "This proof control belongs to another session's work, which alone may use it.");
  assert.deepEqual(ran, []);
  const logged = records.filter(({ fields }) => fields.event === "vibe64.agent_controls.peer_refused");
  assert.equal(logged.length, 1);
  assert.equal(logged[0].level, "warn");
  // The client runs in this process's cgroup, so its unit is this process's (none, outside a managed unit).
  const { component, ...fields } = logged[0].fields;
  assert.equal(component, "vibe64.agent_controls");
  assert.deepEqual(fields, {
    event: "vibe64.agent_controls.peer_refused",
    executionId: executionOfCgroup(readFileSync("/proc/self/cgroup", "utf8")),
    generationId: entry.generationId,
    pid: refused.pid,
    sessionId: "session-a",
    socketPath
  });
});

test("on a managed host, a request whose connecting process is gone is refused with 503, saying the work could not be told", posix, async (t) => {
  await managedHost(t);
  const { credentials, ran, socketPath } = await controlFixture(t);
  const { stdout } = await runFile("python3", ["-I", "-c", ORPHANED_CLIENT, socketPath, JSON.stringify(credentials)], { timeout: 30_000 });
  const [head, body] = stdout.split("\r\n\r\n");
  assert.match(head, /^HTTP\/1\.1 503 /u, stdout);
  const payload = JSON.parse(body);
  assert.equal(payload.code, "vibe64_agent_control_peer_unverified");
  assert.ok(payload.error.startsWith("Vibe64 could not tell which work sent this proof request, so it refused it: "), payload.error);
  assert.deepEqual(ran, []);
});

test("an execution noted for a session serves that session alone, a shared one serves every session, and none serves an empty or once forgotten", (t) => {
  const own = "c7a1e0b2-0000-4000-8000-000000000001";
  const shared = "c7a1e0b2-0000-4000-8000-000000000002";
  t.after(() => { forgetVibe64Execution(own); forgetVibe64Execution(shared); });
  noteVibe64SessionExecution({ id: own, sessionId: "session-a" });
  noteVibe64SharedExecution(shared);
  assert.equal(vibe64ExecutionServesSession(own, "session-a"), true);
  assert.equal(vibe64ExecutionServesSession(own, "session-b"), false);
  assert.equal(vibe64ExecutionServesSession(shared, "session-a"), true);
  assert.equal(vibe64ExecutionServesSession(shared, "session-b"), true);
  assert.equal(vibe64ExecutionServesSession(own, ""), false);
  assert.equal(vibe64ExecutionServesSession(shared, ""), false);
  assert.equal(vibe64ExecutionServesSession("c7a1e0b2-0000-4000-8000-000000000003", "session-a"), false);
  forgetVibe64Execution(own);
  forgetVibe64Execution(shared);
  assert.equal(vibe64ExecutionServesSession(own, "session-a"), false);
  assert.equal(vibe64ExecutionServesSession(shared, "session-a"), false);
});

// 24 Dec 2026 (security pass): executions were noted by session id alone, and one editor serves every project, whose
// session ids (start times) are unique only within it. A unit of project B's session "same-second" passed the caller
// check of project A's session "same-second"'s controls, and acted in A as A's requester with A's copied tokens; and
// either session's close forgot the other's executions.
test("an execution serves its own project's session alone, never another project's session of the same id, and a close forgets its own project's", (t) => {
  const inA = "c7a1e0b2-0000-4000-8000-000000000011";
  const inB = "c7a1e0b2-0000-4000-8000-000000000012";
  t.after(() => { forgetVibe64Execution(inA); forgetVibe64Execution(inB); });
  noteVibe64SessionExecution({ id: inA, projectSlug: "project-a", sessionId: "same-second" });
  noteVibe64SessionExecution({ id: inB, projectSlug: "project-b", sessionId: "same-second" });
  assert.equal(vibe64ExecutionServesSession(inA, "same-second", "project-a"), true);
  assert.equal(vibe64ExecutionServesSession(inB, "same-second", "project-b"), true);
  assert.equal(vibe64ExecutionServesSession(inB, "same-second", "project-a"), false, "B's unit is refused on A's control");
  assert.equal(vibe64ExecutionServesSession(inA, "same-second", "project-b"), false, "A's unit is refused on B's control");
  assert.equal(vibe64ExecutionServesSession(inB, "same-second"), false, "a control that names no project admits no project's unit");
  forgetVibe64SessionExecutions("same-second", "project-a");
  assert.equal(vibe64ExecutionServesSession(inA, "same-second", "project-a"), false);
  assert.equal(vibe64ExecutionServesSession(inB, "same-second", "project-b"), true, "B's session keeps its executions");
  forgetVibe64SessionExecutions("same-second");
  assert.equal(vibe64ExecutionServesSession(inB, "same-second", "project-b"), false, "a close that knows no project forgets every one of that id");
});

test("a cgroup's execution id is read from its 0:: line's first .service unit, when that unit is a Vibe64 execution's", () => {
  const hex = "0123456789abcdef0123456789abcdef";
  const id = "01234567-89ab-cdef-0123-456789abcdef";
  const unit = `vibe64-exec-ws-1-${hex}.service`;
  assert.equal(executionOfCgroup(`0::/system.slice/${unit}\n`), id);
  assert.equal(executionOfCgroup(`12:pids:/other.service\n0::/system.slice/${unit}/payload\n`), id);
  assert.equal(executionOfCgroup(`0::/system.slice/editor.service/${unit}\n`), "", "only the first .service part counts");
  assert.equal(executionOfCgroup(`12:pids:/system.slice/${unit}\n`), "", "a v1 line alone");
  assert.equal(executionOfCgroup(`0::/system.slice/vibe64-exec-ws-1-${hex}.scope\n`), "");
  assert.equal(executionOfCgroup(`0::/system.slice/vibe64-exec-ws-1-${hex.slice(1)}.service\n`), "");
  assert.equal(executionOfCgroup(`0::/system.slice/vibe64-exec-WS-${hex}.service\n`), "");
  assert.equal(executionOfCgroup(""), "");
});

test("a command's stdin socket must be a connected one", async () => {
  await assert.rejects(
    execFileCommand(process.execPath, ["--version"], { env: {}, stdin: new net.Socket() }),
    (error) => error.code === "ERR_INVALID_ARG_VALUE"
  );
});

test("ensure trims the session, reports ready once per entry, replaces an entry for another command service, and close answers 1 then 0", async (t) => {
  const changes = controlChanges(t);
  const { commandService, entry, servers, socketPath } = await controlFixture(t);
  assert.equal(entry.sessionId, "session-a");
  const change = (of, reason) => ({ socketPath, sessionId: "session-a", generationId: of.generationId, reason });
  assert.deepEqual(changes, [change(entry, "ready")]);
  assert.equal(await servers.ensure({ commandService, sessionId: "  session-a ", socketPath }), entry);
  assert.deepEqual(changes, [change(entry, "ready")], "ready is reported once per entry");
  const { logger } = recordingLogger();
  const replacement = await servers.ensure({ commandService: { logger }, sessionId: " session-a", socketPath });
  assert.notEqual(replacement.generationId, entry.generationId);
  assert.equal(replacement.sessionId, "session-a");
  assert.equal(entry.server.listening, false);
  assert.deepEqual(changes.slice(1), [change(entry, "replaced"), change(replacement, "ready")]);
  assert.equal(await servers.ensure({ commandService: replacement.commandService, sessionId: "session-a", socketPath }), replacement);
  assert.equal(changes.length, 3);
  assert.equal(await servers.close(socketPath), 1);
  assert.deepEqual(changes.at(-1), change(replacement, "session-closed"));
  await assert.rejects(stat(socketPath), { code: "ENOENT" });
  assert.equal(await servers.close(socketPath), 0);
  assert.equal(changes.length, 4);
});

// A listener that answers every request with `answer()`, or leaves it unanswered while that is null.
async function foreignListener(t, socketPath, answer) {
  const foreign = http.createServer(async (request, response) => {
    for await (const chunk of request) void chunk;
    const body = answer();
    if (body) response.end(JSON.stringify(body));
  });
  t.after(async () => {
    foreign.closeAllConnections();
    await new Promise((resolve) => foreign.close(resolve));
  });
  await new Promise((resolve) => foreign.listen(socketPath, resolve));
}

const OTHER_GENERATION = { generationId: "8b1d6c7e-0000-4000-8000-000000000000", ok: true, sessionId: "session-a" };

test("an uncertain health probe keeps the control and logs why; a health answer with another generation retires it for a new one", async (t) => {
  const { commandService, credentials, entry, records, servers, socketPath } = await controlFixture(t, { healthTimeoutMs: 250 });
  const changes = controlChanges(t);
  let answer = null;
  await rm(socketPath);
  await foreignListener(t, socketPath, () => answer);
  await assert.rejects(servers.ensure({ commandService, sessionId: "session-a", socketPath }), { code: "vibe64_agent_control_unavailable" });
  const unavailable = records.filter(({ fields }) => fields.event === "vibe64.agent_controls.health_unavailable");
  assert.equal(unavailable.length, 1);
  assert.equal(unavailable[0].level, "warn");
  assert.equal(unavailable[0].fields.code, "ETIMEDOUT");
  assert.equal(unavailable[0].fields.generationId, entry.generationId);
  assert.equal(unavailable[0].fields.sessionId, "session-a");
  assert.equal(unavailable[0].fields.socketPath, socketPath);
  assert.equal(entry.server.listening, true);
  assert.deepEqual(changes, []);
  // The retired control's close unlinks the path, which the other listener had taken, so the new control listens there.
  answer = OTHER_GENERATION;
  const replacement = await servers.ensure({ commandService, sessionId: "session-a", socketPath });
  assert.notEqual(replacement.generationId, entry.generationId);
  assert.equal(entry.server.listening, false);
  assert.deepEqual(changes.map(({ reason, generationId }) => [reason, generationId]),
    [["replaced", entry.generationId], ["ready", replacement.generationId]]);
  const stale = await requestUnixJsonCommand({ socketPath, path: "/proof/health", body: credentials });
  assert.equal(stale.statusCode, 409);
});

test("a socket another listener answers on, whatever it says, is refused as owned by an unverified listener", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "v64-ctl-owner-"));
  t.after(() => rm(root, { force: true, recursive: true }));
  const socketPath = path.join(root, "proof.sock");
  await foreignListener(t, socketPath, () => OTHER_GENERATION);
  const servers = createSessionCommandServers({ ...CONTROL, routes: {} });
  await assert.rejects(servers.ensure({ commandService: { logger: recordingLogger().logger }, sessionId: "session-a", socketPath }), {
    code: "vibe64_agent_control_owner_unverified",
    message: "The managed proof socket is owned by an unverified listener."
  });
  assert.equal((await stat(socketPath)).isSocket(), true, "the other listener's socket is left in place");
});

test("ensure removes a socket file nothing listens on and listens in its place", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "v64-ctl-dead-"));
  const socketPath = path.join(root, "proof.sock");
  const servers = createSessionCommandServers({ ...CONTROL, routes: {} });
  t.after(async () => {
    await servers.close(socketPath);
    await rm(root, { force: true, recursive: true });
  });
  // A socket bound and never listened on stays as a file that refuses connections.
  await runFile("python3", ["-I", "-c", "import socket, sys; socket.socket(socket.AF_UNIX).bind(sys.argv[1])", socketPath], { timeout: 30_000 });
  assert.equal((await stat(socketPath)).isSocket(), true);
  const entry = await servers.ensure({ commandService: { logger: recordingLogger().logger }, sessionId: "session-a", socketPath });
  assert.match(entry.generationId, UUID);
  const health = await requestUnixJsonCommand({
    socketPath, path: "/proof/health", body: { generationId: entry.generationId, sessionId: "session-a", token: entry.token }
  });
  assert.equal(health.statusCode, 200, health.text);
});

test("a control does not hold its process up: a process with only a control listening exits by itself", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "v64-ctl-unref-"));
  try {
    const program = `
      const [url, socketPath] = process.argv.slice(1);
      const { createSessionCommandServers } = await import(url);
      const servers = createSessionCommandServers(${JSON.stringify(CONTROL)});
      const quiet = { debug() {}, error() {}, info() {}, warn() {} };
      await servers.ensure({ commandService: { logger: quiet }, sessionId: "session-a", socketPath });
      process.stdout.write("listening");
    `;
    const { stdout } = await runFile(process.execPath, ["--input-type=module", "-e", program, UNIX_JSON_COMMAND_URL,
      path.join(root, "proof.sock")], { timeout: 8000 });
    assert.equal(stdout, "listening");
  } finally {
    await rm(root, { force: true, recursive: true });
  }
});

// 23 Dec 2026: a session command whose preparation named no project (the session and Preview commands) recorded none, so
// closing one project's session closed every server of that id, another project's session of the same id included.
test("a control prepared in a project's request is that project's, and a close in a project's request closes only its own", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "v64-ctl-projects-"));
  const servers = createSessionCommandServers({ ...CONTROL, routes: {} });
  const commandService = { logger: recordingLogger().logger };
  const inProject = (slug, operation) => runWithProjectRequestContext({ slug }, operation);
  t.after(async () => {
    await servers.closeForSession("same-second");
    await rm(root, { force: true, recursive: true });
  });
  // Two projects' sessions started in the same second share an id; each has its own socket.
  const prepare = (slug) => inProject(slug, () => servers.ensure({ commandService, sessionId: "same-second",
    socketPath: path.join(root, `${slug}.sock`) }));
  const shop = await prepare("shop");
  const blog = await prepare("blog");
  const unnamed = await servers.ensure({ commandService, sessionId: "same-second", socketPath: path.join(root, "unnamed.sock") });
  assert.deepEqual([shop.projectSlug, blog.projectSlug, unnamed.projectSlug], ["shop", "blog", ""]);
  // Prepared again where it knows no project, a session keeps the server its project made: its agent's credentials hold.
  assert.equal(await servers.ensure({ commandService, sessionId: "same-second", socketPath: shop.socketPath }), shop);

  // Shop's close closes shop's server and the one no project prepared, never blog's.
  assert.equal(await inProject("shop", () => servers.closeForSession("same-second")), 2);
  const health = await requestUnixJsonCommand({ socketPath: blog.socketPath, path: "/proof/health",
    body: { generationId: blog.generationId, sessionId: "same-second", token: blog.token } });
  assert.equal(health.statusCode, 200, health.text);
  await assert.rejects(requestUnixJsonCommand({ socketPath: shop.socketPath, path: "/proof/health", body: {} }),
    { code: "ENOENT" });
});
