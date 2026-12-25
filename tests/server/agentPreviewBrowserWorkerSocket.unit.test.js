import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { agentPreviewBrowserWorkerSource } from "../../packages/vibe64-execution/src/server/runtime/agentPreviewBrowserWorkerSource.js";
import { eventually } from "./eventually.js";

const WORKER_TOKEN = "worker-token-0123456789abcdef";

function workerCommand(socketPath, payload) {
  const body = JSON.stringify(payload);
  return new Promise((resolve, reject) => {
    const request = http.request({
      headers: { "Content-Length": Buffer.byteLength(body), "Content-Type": "application/json" },
      method: "POST",
      path: "/command",
      socketPath
    }, (response) => {
      const chunks = [];
      response.on("data", (chunk) => chunks.push(chunk));
      response.on("end", () => resolve({ body: JSON.parse(Buffer.concat(chunks).toString("utf8")), status: response.statusCode }));
    });
    request.on("error", reject);
    request.end(body);
  });
}

// The worker's /command runs code in the signed-in browser. Under a permissive umask (0007 on a managed host leaves the
// group in), its socket was made with whatever mode the umask gave, and its token was compared with !==.
test("the preview browser worker's socket is its own account's alone, and only its exact token is served", async () => {
  // A short folder of its own: a Unix socket's path has a length limit.
  const root = await mkdtemp(path.join(os.tmpdir(), "v64-pbw-"));
  try {
    const workerPath = path.join(root, "worker.mjs");
    const playwrightPath = path.join(root, "playwright.cjs");
    const socketPath = path.join(root, "browser.sock");
    await writeFile(playwrightPath, "module.exports = { chromium: {}, request: {} };\n");
    await writeFile(workerPath, agentPreviewBrowserWorkerSource({
      identityControlPath: "/identity",
      playwrightModulePath: playwrightPath
    }).replace(/^#!.*\n/u, ""));
    const worker = spawn("sh", ["-c", "umask 000; exec \"$0\" \"$@\"", process.execPath, workerPath, socketPath,
      path.join(root, "worker.json"), path.join(root, "control.sock")], {
      env: {
        PATH: process.env.PATH,
        VIBE64_AGENT_PREVIEW_COMMAND_GENERATION: "generation",
        VIBE64_AGENT_PREVIEW_COMMAND_SESSION_ID: "session",
        VIBE64_AGENT_PREVIEW_COMMAND_TOKEN: "control-token",
        VIBE64_EXECUTION_ID: "execution",
        VIBE64_PREVIEW_BROWSER_WORKER_TOKEN: WORKER_TOKEN
      },
      stdio: "ignore"
    });
    const exited = new Promise((resolve) => worker.once("exit", resolve));
    try {
      await eventually(() => workerCommand(socketPath, { command: "status", token: WORKER_TOKEN })
        .then(({ status }) => status === 200, () => false), "the worker answers its own token", { timeoutMs: 5000 });

      const refusals = await Promise.all([
        `${WORKER_TOKEN.slice(0, -1)}0`,
        WORKER_TOKEN.slice(0, -1),
        `${WORKER_TOKEN}0`,
        ""
      ].map((token) => workerCommand(socketPath, { command: "status", token }).then(({ status }) => status)));
      assert.deepEqual({
        mode: (await stat(socketPath)).mode & 0o777,
        refusals
      }, {
        mode: 0o600,
        refusals: [403, 403, 403, 403]
      });
    } finally {
      worker.kill("SIGKILL");
      await exited;
    }
  } finally {
    await rm(root, { force: true, recursive: true });
  }
});
