import assert from "node:assert/strict";
import crypto from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { createSharedOperations } from "../../packages/vibe64-core/src/server/keyedOperations.js";
import {
  closeTerminalSession,
  readTerminalSession,
  startTerminalSession,
  updateTerminalSessionMetadata
} from "../../packages/vibe64-execution/src/server/engines/terminalSessions.js";
import { outputTargetTerminalNamespace } from "../../packages/vibe64-terminals/src/server/terminalShared.js";
import { SESSION_SOURCE_PATH_AUTHORITY_MANAGED } from "../../packages/vibe64-core/src/server/sessionSourcePath.js";
import { listOutputResults } from "../../packages/vibe64-terminals/src/server/outputResults.js";
import {
  createOutputTargetLaunchCoordination
} from "../../packages/vibe64-terminals/src/server/outputTargetLaunchCoordination.js";

// 23 Dec 2026: a capture whose run and files were stored was reported as failed (outputResultsReady false, an
// outputResultError, ok false) when the realtime announcement after it failed, since the announcement ran inside the
// capture's own failure handling.
test("a stored download snapshot stays ready when announcing it fails", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-output-capture-"));
  t.after(() => rm(root, { force: true, recursive: true }));
  const sessionId = "session-capture";
  const sourceRoot = path.join(root, "sessions", "active", sessionId, "source");
  await mkdir(path.join(sourceRoot, "dist"), { recursive: true });
  await writeFile(path.join(sourceRoot, "dist", "hello"), "build\n");
  const session = {
    metadata: {
      source_kind: "session_clone",
      source_path: sourceRoot,
      source_path_authority: SESSION_SOURCE_PATH_AUTHORITY_MANAGED
    },
    sessionId,
    sessionRoot: path.join(root, "state", sessionId)
  };
  const announced = [];
  const coordination = createOutputTargetLaunchCoordination({
    state: { outputResultWrites: createSharedOperations() },
    async publishSessionChanged(sessionId, { reason }) {
      announced.push(reason);
      throw new Error("Realtime delivery is unavailable.");
    }
  });
  let metadata = {};

  const captured = await coordination.captureOutputResults({
    context: { projectSlug: "shop", session },
    outputTarget: { id: "build" },
    spec: { metadata: { outputDownloads: [{ id: "binary", name: "hello", path: "dist/hello" }] } },
    terminalSessionId: "terminal-1",
    updateMetadata(patch) {
      metadata = { ...metadata, ...patch };
    }
  });

  assert.deepEqual(announced, ["output-results-ready"]);
  assert.equal(captured.ok, true);
  assert.equal(metadata.outputResultsReady, true);
  assert.equal(metadata.outputResultError, null);
  const [run] = await listOutputResults(session);
  assert.equal(metadata.outputRun.id, run.id);
  assert.equal(captured.run.id, run.id);
});

// 23 Dec 2026: a running interactive Run whose readiness marker was seen stayed in its starting phase when the realtime
// announcement of its readiness failed: marking it ready rejected after storing it, so the Run never moved to running.
test("a launch marked ready moves its interactive Run to running even when announcing it fails", async (t) => {
  const sessionId = `session-ready-${crypto.randomUUID()}`;
  const namespace = outputTargetTerminalNamespace(sessionId);
  const metadata = { outputMode: "interactive", resourceWorkflowId: "workflow-run-1" };
  const run = startTerminalSession({
    args: ["-e", "setInterval(() => {}, 1000)"],
    command: process.execPath,
    commandPreview: "interactive run",
    metadata,
    namespace
  });
  t.after(() => closeTerminalSession(run.id, { namespace }));
  const announced = [];
  const phases = [];
  const publishSessionChanged = async (_sessionId, { reason }) => {
    announced.push(reason);
    throw new Error("Realtime delivery is unavailable.");
  };
  const coordination = createOutputTargetLaunchCoordination({
    state: { launchReadyWrites: createSharedOperations() },
    publishSessionChanged,
    async setWorkflowPhase(workflowId, phase) {
      phases.push([workflowId, phase]);
    }
  });

  const result = await coordination.markLaunchReady({
    namespace,
    projectSlug: "shop",
    publishSessionChanged,
    sessionId,
    terminalSession: { id: run.id, metadata },
    updateMetadata: patch => updateTerminalSessionMetadata(run.id, patch, { namespace })
  });

  assert.deepEqual(announced, ["output-target-ready"]);
  assert.equal(result.ready, true);
  assert.equal(readTerminalSession(run.id, { namespace }).metadata.launchReady, true);
  assert.deepEqual(phases, [["workflow-run-1", "running"]]);
});
