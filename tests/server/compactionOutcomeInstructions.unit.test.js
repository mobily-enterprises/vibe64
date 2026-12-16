import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { silentLogger } from "@jskit-ai/kernel/server/runtime/logger";
import { assistantWorkflowInstructions } from "@local/vibe64-runtime/shared/assistantRouting";
import { createAgentSessionCommandService } from "../../packages/vibe64-terminals/src/server/agentSessionCommand.js";
import {
  ASSISTANT_ROUTING_REQUEST_SCHEMA,
  STATE_KEY,
  compactionOutcomeInstructions,
  runsFullTestSuite,
  savesAutomatically
} from "../../packages/vibe64-terminals/src/server/assistantRoutingRequests.js";
import { claudeFlagSettings } from "../../packages/vibe64-terminals/src/server/claudeCodeProcess.js";

// Incident A, 16 Dec 2026: an Auto implementation turn's outcome instructions were only in its opening message; the
// engine compacted its context mid-turn, the summary replaced that message, and the turn ended without filing an
// outcome. After a compaction the engine's own hook now restores the same text the turn opened with.
const CONVERSATION = "claude-main-1";
const request = (fields = {}) => ({
  schemaVersion: ASSISTANT_ROUTING_REQUEST_SCHEMA,
  messageId: "message-1",
  turnId: "turn-1",
  mode: "auto",
  resolvedMode: "junior",
  stage: "implementation",
  workflow: true,
  status: "working",
  delivery: "accepted",
  ...fields
});
const metadataWith = (saved, fields = {}) => ({
  agent_identity_conversation_id: CONVERSATION,
  ...(saved ? { [STATE_KEY]: JSON.stringify(saved) } : {}),
  ...fields
});
const opened = (saved, metadata) => assistantWorkflowInstructions(saved, {
  autoSave: savesAutomatically(metadata), fullTestSuite: runsFullTestSuite(metadata)
});

test("a running Auto implementation turn gets back exactly the outcome instructions it opened with", () => {
  const saved = request();
  const metadata = metadataWith(saved);
  const text = compactionOutcomeInstructions(metadata, CONVERSATION);
  assert.match(text, /Auto workflow stage: implementation/u);
  assert.match(text, /vibe64-helper plan outcome/u);
  assert.equal(text, opened(saved, metadata));
});

test("nothing is restored without a running workflow turn of this chat's conversation", () => {
  // No request, an ended one, Auto's conversation turn, the plan's final check run by the AI, and another conversation.
  assert.equal(compactionOutcomeInstructions(metadataWith(null), CONVERSATION), "");
  assert.equal(compactionOutcomeInstructions(metadataWith(request({ status: "complete" })), CONVERSATION), "");
  assert.equal(compactionOutcomeInstructions(metadataWith(request({ workflow: false, stage: "conversation" })), CONVERSATION), "");
  assert.equal(compactionOutcomeInstructions(metadataWith(request({ wholeChecks: { status: "run" } })), CONVERSATION), "");
  assert.equal(compactionOutcomeInstructions(metadataWith(request()), "claude-temporary-chat"), "");
  assert.equal(compactionOutcomeInstructions(metadataWith(request()), ""), "");
  // Auto's planning turn reports an outcome too, and the plan's Review and Deslop gets its instructions.
  assert.match(compactionOutcomeInstructions(metadataWith(request({ workflow: false, stage: "planning" })), CONVERSATION), /Auto workflow stage: planning/u);
  assert.match(compactionOutcomeInstructions(metadataWith(request({ stage: "review", planReview: true })), CONVERSATION), /Auto workflow stage: review/u);
});

test("Claude Code runs the session hook on SessionStart after a compaction", () => {
  const settings = claudeFlagSettings();
  assert.deepEqual(settings.hooks.SessionStart.map((hook) => hook.matcher), ["compact"]);
  assert.match(settings.hooks.SessionStart[0].hooks[0].command, /agentSessionCommandHook\.js'? '?claude'?$/u);
  assert.equal(claudeFlagSettings({ toolFree: true }).hooks?.SessionStart, undefined, "a tool-free helper runs no routing turn");
});

test("the session hook returns the control's outcome instructions as Claude's SessionStart additionalContext", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-compaction-hook-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const socketPath = path.join(root, "control.sock");
  const requests = [];
  let answer = "Auto workflow stage: implementation.\nvibe64-helper plan outcome";
  const server = http.createServer((incoming, response) => {
    let body = "";
    incoming.setEncoding("utf8").on("data", (chunk) => { body += chunk; });
    incoming.on("end", () => {
      requests.push({ url: incoming.url, body: JSON.parse(body) });
      response.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ ok: true, additionalContext: answer }));
    });
  });
  await new Promise((resolve) => { server.listen(socketPath, resolve); });
  t.after(() => new Promise((resolve) => { server.close(resolve); }));
  const hook = fileURLToPath(new URL("../../packages/vibe64-runtime/src/server/agentSessionCommandHook.js", import.meta.url));
  const control = { socketPath, token: "token-1", sessionId: "session-1", generationId: "generation-1" };
  const run = (input, env = { VIBE64_SESSION_RENAME_CONTROL: JSON.stringify(control) }) => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [hook, "claude"], { env: { PATH: process.env.PATH, ...env }, stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", (chunk) => { stdout += chunk; });
    child.stderr.setEncoding("utf8").on("data", (chunk) => { stderr += chunk; });
    child.once("error", reject);
    child.once("close", (code) => resolve({ code, stdout, stderr }));
    child.stdin.end(JSON.stringify(input));
  });
  const event = { hook_event_name: "SessionStart", source: "compact", session_id: CONVERSATION };
  const sent = await run(event);
  assert.deepEqual([sent.code, sent.stderr], [0, ""]);
  assert.deepEqual(JSON.parse(sent.stdout), { hookSpecificOutput: { hookEventName: "SessionStart", additionalContext: answer } });
  assert.deepEqual(requests, [{ url: "/agent-session-command/compaction-hook",
    body: { token: "token-1", sessionId: "session-1", generationId: "generation-1", engine: "claude", event } }]);
  // Nothing to restore, another SessionStart, no control or the control gone: the hook prints nothing and never fails.
  answer = "";
  assert.deepEqual(await run(event), { code: 0, stdout: "", stderr: "" });
  assert.deepEqual(await run({ ...event, source: "startup" }), { code: 0, stdout: "", stderr: "" });
  assert.deepEqual(await run(event, {}), { code: 0, stdout: "", stderr: "" });
  assert.deepEqual(await run(event, { VIBE64_SESSION_RENAME_CONTROL: JSON.stringify({ ...control, socketPath: path.join(root, "gone.sock") }) }),
    { code: 0, stdout: "", stderr: "" });
  assert.equal(requests.length, 2);
});

test("the session control answers a compaction with the running request's outcome instructions from its saved record", async (t) => {
  const temporaryRoot = await mkdtemp(path.join(os.tmpdir(), "vibe64-compaction-control-"));
  t.after(() => rm(temporaryRoot, { recursive: true, force: true }));
  const sourceRoot = path.join(temporaryRoot, "sessions", "active", "session-1", "source");
  await mkdir(sourceRoot, { recursive: true });
  const descriptor = { metadata: { source_kind: "session_clone", source_path: sourceRoot,
    source_path_authority: "managed_session_source" }, sessionId: "session-1" };
  let metadata = metadataWith(request());
  const service = createAgentSessionCommandService({ logger: silentLogger,
    project: {
      async createSessionStore() {
        return { async readSessionSourceDescriptor() { return descriptor; },
          async readMetadata(sessionId) { assert.equal(sessionId, "session-1"); return metadata; } };
      },
      async createRuntime() { return { async getSession() { return descriptor; }, getSessionWithoutSource(sessionId) { return this.getSession(sessionId); } }; },
      createRuntimeWithoutSource(options) { return this.createRuntime(options); },
      async readCurrentProject() { return { projectRoot: path.join(temporaryRoot, "project"), slug: "project-1" }; },
      async runInProjectContext(_slug, operation) { return operation(); }
    }
  });
  await service.bindSession("session-1", { wrapperHostDir: path.join(temporaryRoot, "wrappers") });
  const event = { hook_event_name: "SessionStart", source: "compact", session_id: CONVERSATION };
  const restored = await service.restoreAfterCompaction("session-1", { engine: "claude", event });
  assert.deepEqual(restored, { ok: true, additionalContext: opened(request(), metadata) });
  assert.match(restored.additionalContext, /Auto workflow stage: implementation/u);
  metadata = metadataWith(request({ status: "complete" }));
  assert.deepEqual(await service.restoreAfterCompaction("session-1", { engine: "claude", event }), { ok: true, additionalContext: "" });
});
