// `vibe64-helper plan check --item N` never outlives an agent command (7 Dec 2026: an item's check took longer than
// the 30 minutes an agent command has, the command was stopped with nothing to come back to, and the agent started the
// same checks again beside the first). When the session's control answers that the item's check goes on, the helper
// prints that answer and exits 76, as a host's `vibe64-helper check` does when its check outlives its call; its help
// says so in the lines an agent reads first.

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import http from "node:http";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { planCommandSource } from "../../packages/vibe64-terminals/src/server/agentPlanCommand.js";

const CONTROL_ENV = "VIBE64_TEST_PLAN_CONTROL";

const root = await mkdtemp(path.join(os.tmpdir(), "v64-plan-check-"));
test.after(() => rm(root, { force: true, recursive: true }));
const helper = path.join(root, "vibe64-plan.mjs");
await writeFile(helper, planCommandSource(CONTROL_ENV, ""));

function runHelper(args, env = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [helper, ...args], { cwd: root, env: { PATH: process.env.PATH, ...env }, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", (chunk) => { stdout += chunk; });
    child.stderr.setEncoding("utf8").on("data", (chunk) => { stderr += chunk; });
    child.once("error", reject);
    child.once("close", (exitCode) => resolve({ exitCode, stdout, stderr }));
  });
}

let controls = 0;
/** A session control on a socket of its own that answers every plan command with `answer`, keeping each request. */
async function control(t, answer) {
  controls += 1;
  const socketPath = path.join(root, `c${controls}.sock`);
  const requests = [];
  const server = http.createServer((request, response) => {
    let body = "";
    request.setEncoding("utf8").on("data", (chunk) => { body += chunk; });
    request.on("end", () => {
      requests.push({ path: request.url, body: JSON.parse(body) });
      response.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify(answer));
    });
  });
  await new Promise((resolve) => { server.listen(socketPath, resolve); });
  t.after(() => new Promise((resolve) => { server.close(resolve); }));
  const env = { [CONTROL_ENV]: JSON.stringify({ socketPath, token: "token-1", sessionId: "session-1", generationId: "generation-1" }) };
  return { env, requests };
}

test("plan check whose item's check goes on prints the answer with the check it runs and exits 76, as a host's check does", async (t) => {
  const answer = {
    ok: true,
    item: 4,
    running: true,
    checks: ["c-41"],
    message: "Item 4's check goes on (running check c-41). Run vibe64-helper plan check --item 4 again: it waits for that check and gives its result, and starts no second one."
  };
  const { env, requests } = await control(t, answer);
  const result = await runHelper(["check", "--item", "4"], env);
  assert.equal(result.exitCode, 76, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), answer);
  assert.deepEqual(requests.map(({ path: route, body }) => [route, body.operation, body.item]), [["/agent-session-command/plan", "check", 4]]);
});

test("plan check whose item's check ended prints its result and exits 0", async (t) => {
  const answer = { ok: true, item: 4, check: { item: 4, passed: true, runId: "c-41" } };
  const { env } = await control(t, answer);
  const result = await runHelper(["check", "--item", "4"], env);
  assert.equal(result.exitCode, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), answer);
});

test("plan's help says in its first 20 lines that an item's check runs twice, one check at a time, and answers by its deadline", async () => {
  const result = await runHelper(["--help"]);
  assert.equal(result.exitCode, 0, result.stderr);
  const first = result.stdout.split("\n").slice(0, 20).join("\n");
  assert.match(first, /runs its tests twice \(before and after the change\)/u);
  assert.match(first, /A session's checks run one at a time, so starting several at once saves nothing/u);
  assert.match(first, /answers within 25 minutes, under an agent command's 30-minute limit/u);
  assert.match(first, /prints the ids of the checks it runs and exits 76: the item's check goes on, and running vibe64-helper plan check --item N again waits for it and gives its result/u);
});
