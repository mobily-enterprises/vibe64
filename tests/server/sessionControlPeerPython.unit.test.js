import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { access, chmod, mkdir, mkdtemp, rm, stat, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { promisify } from "node:util";

import { installVibe64ManagedExecutionProvider } from "../../packages/vibe64-execution/src/server/managedExecution.js";
import {
  createSessionCommandServers,
  requestUnixJsonCommand
} from "../../packages/vibe64-terminals/src/server/unixJsonCommand.js";

// On a managed host a control reads its caller with a python3 only root can change (sessionPeer.js), looked up on the
// editor's PATH once and kept. This file runs in its own process: it changes PATH and relies on no lookup having been
// kept before its first request. It proves the real root-ownership check, so it runs only where the host's own first
// python3 is root's (public's test:full, wherever the host's first python3 is root's); the lookup rules and the cost of
// a request, which do not depend on the host, are proved on every Linux host by sessionControlPeerLookup.unit.test.js,
// which stands in for root's python3.
const runFile = promisify(execFile);
const quiet = { debug() {}, error() {}, info() {}, warn() {} };
const skip = (process.platform !== "linux" && "SO_PEERPIDFD is Linux's.") ||
  (process.getuid?.() === 0 && "As root, the test's own python3 would count as root's: sessionControlPeerLookup.unit.test.js proves the lookup rules here.");

test("a control's caller check takes the first python3 on PATH that only root can change, by its real path, and looks again after none was found", { skip }, async (t) => {
  const originalPath = process.env.PATH;
  t.after(() => { process.env.PATH = originalPath; });
  const { stdout } = await runFile("python3", ["-I", "-c", "import os, sys; print(os.path.realpath(sys.executable))"], { timeout: 30_000 });
  const rootsPython = stdout.trim();
  if ((await stat(rootsPython)).uid !== 0) {
    t.skip("The first python3 on this host's PATH is not root's: sessionControlPeerLookup.unit.test.js proves the lookup rules here, and the root-ownership check itself runs on a host whose python3 is root's (public's test:full).");
    return;
  }
  const root = await mkdtemp(path.join(os.tmpdir(), "v64-ctl-python-"));
  t.after(() => rm(root, { force: true, recursive: true }));
  // A python3 this user owns, ahead of every other: it records that it ran.
  const ownFolder = path.join(root, "own");
  const ran = path.join(root, "own-python-ran");
  await mkdir(ownFolder);
  await writeFile(path.join(ownFolder, "python3"), `#!/bin/sh\necho ran > '${ran}'\nexit 1\n`);
  await chmod(path.join(ownFolder, "python3"), 0o755);
  // A folder this user owns whose python3 is a link to root's.
  const linkFolder = path.join(root, "link");
  await mkdir(linkFolder);
  await symlink(rootsPython, path.join(linkFolder, "python3"));

  const release = installVibe64ManagedExecutionProvider({ runCommand: async () => ({ ok: false }), stopExecution: async () => ({ ok: true }) });
  t.after(release);
  const socketPath = path.join(root, "proof.sock");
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
    directoryMode: 0o700
  });
  t.after(() => servers.close(socketPath));
  const entry = await servers.ensure({ commandService: { logger: quiet }, sessionId: "session-a", socketPath });
  const request = () => requestUnixJsonCommand({
    socketPath,
    path: "/proof/run",
    body: { generationId: entry.generationId, sessionId: "session-a", token: entry.token },
    timeoutMs: 30_000
  });

  process.env.PATH = [ownFolder, "relative/bin"].join(path.delimiter);
  const none = await request();
  assert.equal(none.statusCode, 503, none.text);
  assert.equal(none.payload.code, "vibe64_agent_control_peer_unverified");
  assert.equal(none.payload.error,
    "Vibe64 could not tell which work sent this proof request, so it refused it: No python3 that only root can change is on the editor's PATH.");

  process.env.PATH = [ownFolder, linkFolder].join(path.delimiter);
  const admitted = await request();
  assert.equal(admitted.statusCode, 200, admitted.text);
  assert.deepEqual(handled, [true]);
  await assert.rejects(access(ran), { code: "ENOENT" }, "a python3 this user owns is never run");
});
