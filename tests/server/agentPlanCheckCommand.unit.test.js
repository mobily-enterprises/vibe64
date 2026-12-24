// `vibe64-helper plan check --item N` never outlives an agent command (7 Dec 2026: an item's check took longer than
// the 30 minutes an agent command has, the command was stopped with nothing to come back to, and the agent started the
// same checks again beside the first). When the session's control answers that the item's check goes on, the helper
// prints that answer and exits 76, as a host's `vibe64-helper check` does when its check outlives its call; its help
// says so in the lines an agent reads first.

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import http from "node:http";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { planCommandSource } from "../../packages/vibe64-terminals/src/server/agentPlanCommand.js";
import { PLAN_CHECK_ANSWER_MS } from "../../packages/vibe64-terminals/src/server/planCheckRuns.js";

const CONTROL_ENV = "VIBE64_TEST_PLAN_CONTROL";

const root = await mkdtemp(path.join(os.tmpdir(), "v64-plan-check-"));
test.after(() => rm(root, { force: true, recursive: true }));
const helper = path.join(root, "vibe64-plan.mjs");
const source = planCommandSource(CONTROL_ENV, "");
await writeFile(helper, source);
// The same helper with its request deadlines cut to a moment, so a control that never answers reaches them: a short
// answer time (planCommandSource's answerMs), and the check's deadline swapped in the one expression that fixes both.
const hurried = planCommandSource(CONTROL_ENV, "", { answerMs: 300 });
const DEADLINES = `checking ? ${PLAN_CHECK_ANSWER_MS + 60_000} : 300)`;
assert.equal(hurried.split(DEADLINES).length, 2, "the generated plan command has its request deadlines in one place");
const hurriedHelper = path.join(root, "vibe64-plan-hurried.mjs");
await writeFile(hurriedHelper, hurried.replace(DEADLINES, "checking ? 300 : 300)"));

function runHelper(args, env = {}, file = helper) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [file, ...args], { cwd: root, env: { PATH: process.env.PATH, ...env }, stdio: ["ignore", "pipe", "pipe"] });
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

/** A session control that takes each plan command and never answers it. */
async function stalledControl(t) {
  controls += 1;
  const socketPath = path.join(root, `c${controls}.sock`);
  const server = http.createServer(() => {});
  await new Promise((resolve) => { server.listen(socketPath, resolve); });
  t.after(() => new Promise((resolve) => { server.closeAllConnections(); server.close(resolve); }));
  return { [CONTROL_ENV]: JSON.stringify({ socketPath, token: "token-1", sessionId: "session-1", generationId: "generation-1" }) };
}

test("plan check whose control never answers by its deadline says the item's check goes on and exits 76", async (t) => {
  const result = await runHelper(["check", "--item", "4"], await stalledControl(t), hurriedHelper);
  assert.deepEqual(result, {
    exitCode: 76,
    stdout: "",
    stderr: "Item 4's check goes on. Run vibe64-helper plan check --item 4 again: it waits for that check and gives its result, and starts no second one.\n"
  });
});

test("any other plan command whose control never answers says it timed out and exits 1", async (t) => {
  const result = await runHelper(["read"], await stalledControl(t), hurriedHelper);
  assert.deepEqual(result, { exitCode: 1, stdout: "", stderr: "Plan command timed out. Read the current plan before retrying.\n" });
});

test("plan's help says in its first 20 lines that an item's check runs twice, different items' checks at once, and answers by its deadline", async () => {
  const result = await runHelper(["--help"]);
  assert.equal(result.exitCode, 0, result.stderr);
  const first = result.stdout.split("\n").slice(0, 20).join("\n");
  assert.match(first, /runs its tests twice \(before and after the change\)/u);
  assert.match(first, /Checks of different items run at once, each on a free place the host's check runner gives it \(a test-machine slot\), so check every built item together rather than one after another/u);
  assert.doesNotMatch(result.stdout, /one at a time/u);
  assert.match(first, /answers within 25 minutes, under an agent command's 30-minute limit/u);
  assert.match(first, /prints the ids of the checks it runs and exits 76: the item's check goes on, and running vibe64-helper plan check --item N again waits for it and gives its result/u);
});

test("plan read --all asks for the whole Plan and Progress in one answer and answers the two files it wrote them to", async (t) => {
  const answer = { ok: true, available: true, revision: "a".repeat(64), progressRevision: "b".repeat(64), text: "# Plan\n", progressText: "# Progress\n", hasMore: false };
  const { env, requests } = await control(t, answer);
  const tmp = await mkdtemp(path.join(root, "tmp-"));
  const result = await runHelper(["read", "--all"], { ...env, TMPDIR: tmp });
  assert.equal(result.exitCode, 0, result.stderr);
  const { planFile, progressFile, ...printed } = JSON.parse(result.stdout);
  assert.deepEqual(printed, { ok: true, available: true, revision: "a".repeat(64), progressRevision: "b".repeat(64), hasMore: false });
  assert.deepEqual([await readFile(planFile, "utf8"), await readFile(progressFile, "utf8")], ["# Plan\n", "# Progress\n"]);
  assert.deepEqual(requests.map(({ body }) => [body.operation, body.all]), [["read", true]]);
});

test("plan read --all with --input is refused, saying --all takes no --input, and nothing is asked", async (t) => {
  const { env, requests } = await control(t, { ok: true });
  for (const args of [["read", "--all", "--input"], ["read", "--input", "--all"]]) {
    const result = await runHelper(args, env);
    assert.equal(result.exitCode, 1, args.join(" "));
    assert.equal(result.stderr.trim(), "plan read --all takes no --input: it reads the whole Plan and Progress and needs no fields. For a page, use read --input alone. Nothing was read.");
  }
  assert.deepEqual(requests, []);
});

test("a plan read field given as an argument is refused, saying to pass it inside the --input JSON, and nothing is asked", async (t) => {
  const { env, requests } = await control(t, { ok: true });
  for (const args of [["read", "--offset", "16000"], ["read", "16000"], ["read", "--limit=64000"]]) {
    const result = await runHelper(args, env);
    assert.equal(result.exitCode, 1, args.join(" "));
    assert.equal(result.stderr.trim(), `plan read takes its fields as JSON on stdin with --input (echo '{"offset":20480,"expectedRevision":"...","expectedProgressRevision":"..."}' | vibe64-helper plan read --input), or --all for the whole plan; it doesn't read the argument ${args.slice(1).join(" ")}. Nothing was read.`);
  }
  assert.deepEqual(requests, []);
});

test("plan's help says read --all is the whole read, and that an engine showing less than 30,000 characters reads its files in ranges", async () => {
  const result = await runHelper(["--help"]);
  assert.equal(result.exitCode, 0, result.stderr);
  assert.match(result.stdout, /read --all writes the whole Plan and Progress to two Markdown files/u);
  assert.match(result.stdout, /An engine that shows less than 30,000 characters of an answer \(Codex shows 10 KiB\) reads planFile and progressFile in line ranges, to the last line/u);
  assert.match(result.stdout, /A write's answer gives its revisions and readThrough, never the text/u);
});
