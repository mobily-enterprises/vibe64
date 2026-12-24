import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { accessSync, constants } from "node:fs";
import { access, chmod, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test, { after, before } from "node:test";
import { promisify } from "node:util";

import { installVibe64ManagedExecutionProvider } from "../../packages/vibe64-execution/src/server/managedExecution.js";
import {
  createSessionCommandServers,
  requestUnixJsonCommand
} from "../../packages/vibe64-terminals/src/server/unixJsonCommand.js";

// On a managed host a control reads its caller with a python3 only root can change (sessionPeer.js), looked up on the
// editor's PATH once and kept. Whether a file is root's is a host fact, so this file stands in for it through the
// control's `callerOptions.trusts`: a folder the test made is the one place whose python3 counts as root's, which
// proves the lookup rules (the first trusted python3 on PATH, by its real path, never an untrusted one, looking again
// after none was found) and the cost of one request (one python3 start that imports nothing beyond the C socket module)
// on any Linux host, run as root or not, whatever the host's own python3 is. sessionControlPeerPython.unit.test.js
// proves the real root-ownership check where the host's python3 is root's. This file runs in its own process: it
// changes PATH and relies on no lookup having been kept before its first request.
const runFile = promisify(execFile);
const quiet = { debug() {}, error() {}, info() {}, warn() {} };
const posix = { skip: process.platform !== "linux" && "SO_PEERPIDFD is Linux's." };
const REQUESTS = 5;

let fixture = null;

function findOnPath(name) {
  for (const folder of String(process.env.PATH || "").split(path.delimiter).filter((entry) => path.isAbsolute(entry))) {
    const candidate = path.join(folder, name);
    try {
      accessSync(candidate, constants.X_OK);
      return candidate;
    } catch {
      // Not in this folder.
    }
  }
  return "";
}

before(async () => {
  const python = findOnPath("python3");
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), "v64-ctl-lookup-")));
  const trustedFolder = path.join(root, "trusted");
  const ownFolder = path.join(root, "own");
  const linkFolder = path.join(root, "link");
  await Promise.all([trustedFolder, ownFolder, linkFolder].map((folder) => mkdir(folder)));
  const spawned = path.join(root, "spawned");
  const imported = path.join(root, "imported");
  const ran = path.join(root, "own-python-ran");
  // The stand-in for root's python3: it counts each start and keeps what that start imported, then runs the real one.
  await writeFile(path.join(trustedFolder, "python3"),
    `#!/bin/sh\necho start >> '${spawned}'\nexec '${python}' -X importtime "$@" 2>> '${imported}'\n`);
  await chmod(path.join(trustedFolder, "python3"), 0o755);
  // A python3 this user owns, ahead of every other: it records that it ran.
  await writeFile(path.join(ownFolder, "python3"), `#!/bin/sh\necho ran > '${ran}'\nexit 1\n`);
  await chmod(path.join(ownFolder, "python3"), 0o755);
  // A folder whose python3 is a link to the trusted one.
  await symlink(path.join(trustedFolder, "python3"), path.join(linkFolder, "python3"));
  fixture = { imported, linkFolder, ownFolder, python, ran, root, spawned, trustedFolder };
});

after(() => fixture && rm(fixture.root, { force: true, recursive: true }));

async function startControl(t) {
  const release = installVibe64ManagedExecutionProvider({ runCommand: async () => ({ ok: false }), stopExecution: async () => ({ ok: true }) });
  t.after(release);
  const originalPath = process.env.PATH;
  t.after(() => { process.env.PATH = originalPath; });
  const socketPath = path.join(fixture.root, `proof-${Math.random().toString(36).slice(2)}.sock`);
  const handled = [];
  const servers = createSessionCommandServers({
    routePrefix: "/proof",
    routes: { "/proof/run": { handle: () => { handled.push(true); return { ok: true }; } } },
    label: "proof",
    maxBytes: 4096,
    invalidJsonError: { code: "proof_invalid_json", message: "Invalid JSON." },
    tooLargeError: { code: "proof_too_large", message: "Too large." },
    notFound: { ok: false, code: "proof_not_found" },
    rejection: { statusCode: 409, payload: { ok: false, code: "proof_stale" } },
    requestFailure: { fallbackCode: "proof_failed", fallbackMessage: "Failed." },
    directoryMode: 0o700,
    callerOptions: { trusts: async (file) => file.startsWith(`${fixture.trustedFolder}${path.sep}`) }
  });
  t.after(() => servers.close(socketPath));
  const entry = await servers.ensure({ commandService: { logger: quiet }, sessionId: "session-a", socketPath });
  const request = () => requestUnixJsonCommand({
    socketPath,
    path: "/proof/run",
    body: { generationId: entry.generationId, sessionId: "session-a", token: entry.token },
    timeoutMs: 30_000
  });
  return { handled, request };
}

const lines = async (file) => (await readFile(file, "utf8").catch(() => "")).split("\n").filter(Boolean);
const importedModules = (text) => new Set(text.split("\n").filter((line) => line.startsWith("import time:"))
  .map((line) => line.split("|")[2]?.trim()).filter((name) => name && name !== "imported package"));

test("a control's caller check takes the first python3 on PATH that only root can change, by its real path, and looks again after none was found", posix, async (t) => {
  if (!fixture.python) {
    t.skip("No python3 is on this host's PATH to stand in for root's.");
    return;
  }
  const { handled, request } = await startControl(t);

  process.env.PATH = [fixture.ownFolder, "relative/bin"].join(path.delimiter);
  const none = await request();
  assert.equal(none.statusCode, 503, none.text);
  assert.equal(none.payload.code, "vibe64_agent_control_peer_unverified");
  assert.equal(none.payload.error,
    "Vibe64 could not tell which work sent this proof request, so it refused it: No python3 that only root can change is on the editor's PATH.");
  assert.deepEqual(handled, []);

  process.env.PATH = [fixture.ownFolder, fixture.linkFolder].join(path.delimiter);
  const admitted = await request();
  assert.equal(admitted.statusCode, 200, admitted.text);
  assert.deepEqual(handled, [true]);
  await assert.rejects(access(fixture.ran), { code: "ENOENT" }, "a python3 this user owns is never run");
});

// The caller check runs on every request, and the AI's Git sends one for every git command it runs: it reads the
// caller with one python3 start that imports nothing slow, so a request costs about one bare python3 start, whether a
// run sends 5 or 50 (`import socket, json` once tripled it, and every wrapped git call paid it). Counted, not timed:
// the start's count and its imports do not depend on how busy the host is.
test("on a managed host, a control's caller check is one python3 start per request that imports nothing beyond a bare start and the C socket module", posix, async (t) => {
  if (!fixture.python) {
    t.skip("No python3 is on this host's PATH to stand in for root's.");
    return;
  }
  const { request } = await startControl(t);
  process.env.PATH = [fixture.ownFolder, fixture.trustedFolder].join(path.delimiter);
  const startsBefore = (await lines(fixture.spawned)).length;
  const importsBefore = (await readFile(fixture.imported, "utf8").catch(() => "")).length;
  for (let index = 0; index < REQUESTS; index += 1) {
    const answer = await request();
    assert.equal(answer.statusCode, 200, answer.text);
  }
  assert.equal((await lines(fixture.spawned)).length - startsBefore, REQUESTS, "each request starts python3 once");
  const { stderr } = await runFile(fixture.python, ["-I", "-S", "-X", "importtime", "-c", "import _socket"], { timeout: 30_000 });
  const allowed = importedModules(stderr);
  const used = importedModules((await readFile(fixture.imported, "utf8")).slice(importsBefore));
  assert.ok(used.has("_socket"), `the caller check reads the socket: ${[...used]}`);
  assert.deepEqual([...used].filter((name) => !allowed.has(name)), [], "the caller check imports only what a bare start and _socket do");
});
