import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import http from "node:http";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { silentLogger } from "@jskit-ai/kernel/server/runtime/logger";
import { AGENT_PREVIEW_USAGE } from "../../packages/vibe64-execution/src/server/index.js";
import { createAgentPreviewCommandService } from "../../packages/vibe64-terminals/src/server/agentPreviewCommand.js";
import { replyCommandSource } from "../../packages/vibe64-terminals/src/server/agentReplyCommand.js";
import { SESSION_RENAME_CONTROL_ENV, sessionRenameCommandSource } from "../../packages/vibe64-terminals/src/server/agentSessionCommandRun.js";
import { checkStop } from "../../packages/vibe64-terminals/src/server/assistantRoutingPlanChecks.js";
import { ASSISTANT_ROUTING_REQUEST_SCHEMA, read as readRoutingRequest } from "../../packages/vibe64-terminals/src/server/assistantRoutingRequests.js";

// What a person or an agent is told when a helper command or a saved workflow refuses: the refusal names what was
// wrong, in plain words, on the stream a caller reads, with the code it keeps.

const RUNNING = {
  activeTerminal: { id: "launch-terminal", running: true, status: "running" },
  previewTarget: { available: true, href: "https://preview.example.test/?vibe64_preview_token=not-for-print" }
};

function previewCommand(launchTarget = {}) {
  return createAgentPreviewCommandService({
    launchTarget: { launchStatus: async () => RUNNING, ...launchTarget },
    logger: silentLogger,
    previewOpenTimeoutMs: 50,
    publishSessionChanged: async () => null
  });
}

test("an unknown preview command names itself before the usage", async () => {
  const result = await previewCommand().run({ args: ["staus"], sessionId: "s1" });
  assert.equal(result.code, "vibe64_agent_preview_command_unknown");
  assert.equal(result.exitCode, 2);
  assert.equal(result.stderr, `Unknown Vibe64 preview command: staus\n\n${AGENT_PREVIEW_USAGE}`);
});

test("a failed preview stop says why, never undefined", async () => {
  const gone = { ok: false };
  const statusFails = await previewCommand({ launchStatus: async () => gone }).run({ args: ["stop"], sessionId: "s1" });
  assert.equal(statusFails.exitCode, 1);
  assert.equal(statusFails.stderr, "Vibe64 preview stop failed.\n");
  const stopFails = await previewCommand({ stopTerminal: async () => gone }).run({ args: ["stop"], sessionId: "s1" });
  assert.equal(stopFails.stderr, "Vibe64 preview stop failed.\n");
  let reads = 0;
  const lastStatusFails = await previewCommand({
    launchStatus: async () => (++reads < 2 ? RUNNING : gone),
    stopTerminal: async () => ({ ok: true })
  }).run({ args: ["stop"], sessionId: "s1" });
  assert.equal(lastStatusFails.stderr, "Vibe64 preview stop failed.\n");
  const named = await previewCommand({ launchStatus: async () => ({ ok: false, error: "The Preview service is down." }) })
    .run({ args: ["stop"], sessionId: "s1" });
  assert.equal(named.stderr, "The Preview service is down.\n", "an error the status names is still printed as it is");
});

test("a number option that is not usable is refused, never replaced by a default", async () => {
  let asked = 0;
  const command = previewCommand({ launchStatus: async () => { asked += 1; return RUNNING; } });
  for (const [args, option] of [
    [["ensure", "--wait", "--timeout-ms", "30s"], "--timeout-ms"],
    [["ensure", "--wait", "--timeout-ms=0"], "--timeout-ms"],
    [["logs", "--lines", "ten"], "--lines"],
    [["logs", "--lines=-3"], "--lines"],
    [["logs", "--lines", "--json"], "--lines"]
  ]) {
    const result = await command.run({ args, sessionId: "s1" });
    assert.equal(result.code, "vibe64_preview_option_invalid", args.join(" "));
    assert.equal(result.ok, false);
    assert.match(result.error, new RegExp(`^${option} is a whole number`, "u"), args.join(" "));
  }
  assert.equal(asked, 0, "a refused option runs nothing");
  const fine = await command.run({ args: ["logs", "--lines", "5", "--json"], sessionId: "s1" });
  assert.equal(fine.ok, true);
  const defaulted = await command.run({ args: ["logs", "--json"], sessionId: "s1" });
  assert.equal(defaulted.ok, true, "an option left out still takes its default");
});

test("preview open with no project to act in says so, not that nobody has the Preview open", async () => {
  const published = [];
  const command = createAgentPreviewCommandService({
    launchTarget: { launchStatus: async () => RUNNING },
    logger: silentLogger,
    previewOpenTimeoutMs: 50,
    publishSessionChanged: async (...call) => published.push(call)
  });
  const result = await command.run({ args: ["open", "/orders/42"], sessionId: "unbound-session" });
  assert.equal(result.code, "vibe64_agent_preview_open_project_required");
  assert.equal(result.exitCode, 1);
  assert.match(result.error, /cannot tell which project this session's Preview belongs to; nothing moved\. Reconnect the assistant\./u);
  assert.doesNotMatch(result.error, /nobody/u);
  assert.deepEqual(published, [], "nothing is sent to an editor");
});

test("the final check's refusal ends in one period", () => {
  assert.equal(checkStop({ refusal: { reason: "The test machine is unavailable." } }).message,
    "The plan's final check couldn't run: The test machine is unavailable.");
  assert.equal(checkStop({ refusal: { reason: "no test machine", part: "unit" } }).message,
    "The plan's final check couldn't run (unit): no test machine.");
});

test("a saved workflow this version cannot take says what to do, in the person's words, with its code", async () => {
  const store = (request) => ({ readMetadataValue: async () => JSON.stringify(request) });
  await assert.rejects(readRoutingRequest(store({ schemaVersion: 1 }), "s1"), (error) => {
    assert.equal(error.code, "vibe64_assistant_workflow_upgrade_required");
    assert.equal(error.status, 409);
    assert.match(error.message, /workspace has not finished its pending update\. Ask the workspace owner/u);
    assert.doesNotMatch(error.message, /candidate|stopped-service/u);
    return true;
  });
  await assert.rejects(readRoutingRequest(store({ schemaVersion: ASSISTANT_ROUTING_REQUEST_SCHEMA, status: "waiting", delivery: "pending" }), "s1"), (error) => {
    assert.equal(error.code, "vibe64_assistant_workflow_invalid");
    assert.equal(error.status, 409);
    assert.match(error.message, /Ask the workspace owner to look at it/u);
    return true;
  });
});

test("the package scripts a browser test waits on are none when package.json is gone or unreadable", async (t) => {
  const { readPackageScripts } = await import("../../packages/vibe64-terminals/src/server/agentPreviewBrowserWorker.js");
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-package-scripts-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  assert.deepEqual(await readPackageScripts(root), {}, "a deleted package.json");
  await writeFile(path.join(root, "package.json"), '{ "scripts": { "e2e": "playwright test"');
  assert.deepEqual(await readPackageScripts(root), {}, "a half-written package.json");
  await writeFile(path.join(root, "package.json"), JSON.stringify({ scripts: { e2e: "playwright test" } }));
  assert.deepEqual(await readPackageScripts(root), { e2e: "playwright test" });
});

// The generated wrappers run as the agent runs them: as a Node script, against a socket that answers as the session does.
async function runWrapper(t, { source, args, answer, environment }) {
  const folder = await mkdtemp(path.join(os.tmpdir(), "v64w-"));
  t.after(() => rm(folder, { recursive: true, force: true }));
  const scriptPath = path.join(folder, "wrapper.mjs");
  await writeFile(scriptPath, source.replace(/^#!.*\n/u, ""));
  const requests = [];
  const server = http.createServer((request, response) => {
    requests.push(request.url);
    request.resume();
    request.on("end", () => {
      response.setHeader("Content-Type", "application/json");
      response.end(JSON.stringify(answer));
    });
  });
  const socketPath = path.join(folder, "s.sock");
  await new Promise((resolve) => server.listen(socketPath, resolve));
  t.after(() => server.close());
  const control = JSON.stringify({ socketPath, sessionId: "s1", token: "t", generationId: "g" });
  const child = spawn(process.execPath, [scriptPath, ...args], {
    env: { PATH: process.env.PATH, [environment]: control },
    stdio: ["ignore", "pipe", "pipe"]
  });
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (chunk) => { stdout += chunk; });
  child.stderr.on("data", (chunk) => { stderr += chunk; });
  const exitCode = await new Promise((resolve) => child.on("close", resolve));
  return { exitCode, requests, stderr, stdout };
}

test("a reply that starts with the word help is recorded, not answered with the usage", async (t) => {
  const answer = { ok: true, message: "Recorded." };
  const reply = await runWrapper(t, {
    source: replyCommandSource("V64_TEST_CONTROL", ""),
    args: ["help", "is", "on", "the", "way"],
    answer,
    environment: "V64_TEST_CONTROL"
  });
  assert.deepEqual(reply.requests, ["/agent-session-command/reply"], reply.stderr);
  assert.doesNotMatch(reply.stdout, /^Usage/mu);
  const usage = await runWrapper(t, { source: replyCommandSource("V64_TEST_CONTROL", ""), args: ["help"], answer, environment: "V64_TEST_CONTROL" });
  assert.equal(usage.exitCode, 0);
  assert.deepEqual(usage.requests, []);
  assert.match(usage.stdout, /vibe64-helper reply/u);
});

test("a refused Save or Update prints its words on stderr, and a JSON one stays on stdout", async (t) => {
  const refused = { ok: false, status: "refused", message: "Not saved: the session is behind its main.", next: "Run update." };
  const options = { source: sessionRenameCommandSource(""), answer: refused, environment: SESSION_RENAME_CONTROL_ENV };
  for (const command of ["save", "update"]) {
    const plain = await runWrapper(t, { ...options, args: [command] });
    assert.equal(plain.exitCode, 1, command);
    assert.equal(plain.stdout, "", command);
    assert.equal(plain.stderr, "Not saved: the session is behind its main.\nNext: Run update.\n", command);
    const json = await runWrapper(t, { ...options, args: [command, "--json"] });
    assert.equal(json.exitCode, 1);
    assert.equal(JSON.parse(json.stdout).message, refused.message);
    assert.equal(json.stderr, "");
  }
  const saved = await runWrapper(t, { ...options, answer: { ok: true, status: "saved", message: "Saved." }, args: ["save"] });
  assert.equal(saved.exitCode, 0);
  assert.equal(saved.stdout, "Saved.\n");
  assert.equal(saved.stderr, "");
});
