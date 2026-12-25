import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import http from "node:http";
import path from "node:path";
import test from "node:test";
import { coverageCommandSource } from "../../packages/vibe64-terminals/src/server/readCoverage/agentCoverageCommand.js";
import { secretCommandSource } from "../../packages/vibe64-terminals/src/server/secretQuestions/agentSecretCommand.js";

// The control socket can answer with something that is no JSON (a proxy's page, a body cut off at shutdown): the
// helper says the session control answered something unreadable and to try again, not "Unexpected token '<'".
const SCRIPTS = [
  ["coverage", coverageCommandSource, ["read", "src/a.js"]],
  ["secret", secretCommandSource, ["list"]]
];

for (const [name, source, args] of SCRIPTS) {
  for (const body of ["<html>Bad gateway</html>", ""]) {
    test(`vibe64-helper ${name} says an unreadable answer is the session control's, and exits 1 (${body ? "markup" : "empty"} body)`, async (t) => {
      const root = await mkdtemp("/tmp/v64-unreadable-");
      t.after(() => rm(root, { force: true, recursive: true }));
      const socketPath = path.join(root, "control.sock");
      const server = http.createServer((request, response) => {
        request.resume();
        request.on("end", () => response.writeHead(502, { "Content-Type": "text/html" }).end(body));
      });
      await new Promise((resolve) => { server.listen(socketPath, resolve); });
      t.after(() => new Promise((resolve) => { server.close(resolve); }));
      const helper = path.join(root, `vibe64-${name}.mjs`);
      await writeFile(helper, source("VIBE64_TEST_CONTROL", ""));
      const env = { PATH: process.env.PATH,
        VIBE64_TEST_CONTROL: JSON.stringify({ socketPath, token: "token-1", sessionId: "session-1", generationId: "generation-1" }) };
      const result = await new Promise((resolve, reject) => {
        const child = spawn(process.execPath, [helper, ...args], { cwd: root, env, stdio: ["ignore", "pipe", "pipe"] });
        let stdout = "";
        let stderr = "";
        child.stdout.setEncoding("utf8").on("data", (chunk) => { stdout += chunk; });
        child.stderr.setEncoding("utf8").on("data", (chunk) => { stderr += chunk; });
        child.once("error", reject);
        child.once("close", (exitCode) => resolve({ exitCode, stdout, stderr }));
      });
      assert.equal(result.exitCode, 1);
      assert.equal(result.stdout, "");
      assert.match(result.stderr, /session control answered something unreadable\. Try again in a minute\./u);
      assert.doesNotMatch(result.stderr, /JSON|Unexpected/u);
    });
  }
}
