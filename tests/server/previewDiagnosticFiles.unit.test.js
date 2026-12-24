import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { previewLastPath, previewLogPath } from "@local/vibe64-terminals/server/previewDiagnosticFiles";
import {
  readLatestPreviewDiagnostic,
  writePreviewDiagnostic
} from "../../packages/vibe64-terminals/src/server/launchPreviewDiagnostics.js";
import { createLaunchPreviewProxyRegistry } from "../../packages/vibe64-terminals/src/server/launchPreviewProxy.js";
import { ensureLaunchPreviewProxy } from "../../packages/vibe64-terminals/src/server/launchPreviewReadiness.js";

// A host's storage report names these files through their owner rather than
// repeating the file names the Preview launcher writes.
test("the Preview's diagnostic files are named by their owner's package export", () => {
  assert.equal(previewLogPath({ sessionRoot: "/state/sessions/active/s1" }), "/state/sessions/active/s1/preview-log.jsonl");
  assert.equal(previewLastPath({ sessionRoot: "/state/sessions/active/s1" }), "/state/sessions/active/s1/preview-last.json");
  assert.equal(previewLogPath({}), "", "an archived session has no Preview log of its own");
});

test("a frame load joins the session's Preview log and leaves the launch's latest record alone", async () => {
  const sessionRoot = await mkdtemp(path.join(os.tmpdir(), "v64-preview-frame-load-"));
  const session = { sessionId: "session-frame-load", sessionRoot };
  const registry = createLaunchPreviewProxyRegistry({ env: process.env });
  try {
    await writePreviewDiagnostic(session, { reason: "terminal_start_failed", status: "failed" });
    const latest = await readFile(previewLastPath(session), "utf8");
    const preview = await ensureLaunchPreviewProxy({
      context: { session },
      launchPreviewProxies: registry,
      options: { env: process.env },
      sessionId: session.sessionId,
      targetHref: "http://127.0.0.1:9/home",
      terminal: { id: "terminal-1", metadata: { outputTargetId: "app" } }
    });
    const cleanUrl = new URL(preview.href);
    cleanUrl.search = "";
    const bootstrap = await fetch(preview.href, { headers: { Accept: "text/html" }, redirect: "manual" });
    const response = await fetch(cleanUrl, {
      headers: {
        Accept: "text/html",
        Cookie: bootstrap.headers.get("set-cookie").split(";")[0],
        "Sec-Fetch-Dest": "iframe"
      }
    });
    await response.text();
    assert.equal(response.status, 503);

    const readLog = async () => (await readFile(previewLogPath(session), "utf8")).trim().split("\n").map(line => JSON.parse(line));
    let log = await readLog();
    for (let attempt = 0; attempt < 100 && log.length < 2; attempt += 1) {
      await new Promise(resolve => setTimeout(resolve, 10));
      log = await readLog();
    }
    assert.equal(log.length, 2);
    assert.equal(log[1].status, "frame-load");
    assert.equal(log[1].reason, "starting_page");
    assert.equal(log[1].terminalSessionId, "terminal-1");
    assert.equal(log[1].outputTargetId, "app");
    assert.equal(await readFile(previewLastPath(session), "utf8"), latest);
  } finally {
    await registry.closeAll();
    await rm(sessionRoot, { force: true, recursive: true });
  }
});

async function diagnosticSession(t, name) {
  const sessionRoot = await mkdtemp(path.join(os.tmpdir(), `v64-preview-${name}-`));
  t.after(() => rm(sessionRoot, { force: true, recursive: true }));
  return { sessionId: `session-${name}`, sessionRoot };
}

// A running app's every output chunk rewrites the launch's latest record without waiting for it; a status read can
// come at any moment, and the record the process's end writes after them is the one that stays.
test("the launch's latest record is replaced whole and in call order: never read empty, torn or older", async (t) => {
  const session = await diagnosticSession(t, "latest");
  await writePreviewDiagnostic(session, { outputTail: "x".repeat(12000), reason: "process_output", status: "running" }, { append: false });
  const writes = [];
  const reads = [];
  for (let chunk = 0; chunk < 50; chunk += 1) {
    const outputTail = chunk % 2 ? "x".repeat(12000) : `chunk ${chunk}`;
    writes.push(writePreviewDiagnostic(session, { outputTail, reason: "process_output", status: "running" }, { append: false }));
    reads.push(readLatestPreviewDiagnostic(session));
  }
  writes.push(writePreviewDiagnostic(session, { exitCode: 1, reason: "process_exited_nonzero", status: "failed" }));
  await Promise.all(writes);
  for (const read of await Promise.all(reads)) {
    assert.ok(["running", "failed"].includes(read?.status), "a read during the writes gets a whole record");
  }
  const latest = await readLatestPreviewDiagnostic(session);
  assert.deepEqual([latest.status, latest.reason], ["failed", "process_exited_nonzero"]);
});

// Every start, exit, stop and failure of a long session's runs adds a record of up to 12,000 characters of output.
test("the session's Preview log keeps its newest records within 2 MiB however many runs it records", async (t) => {
  const session = await diagnosticSession(t, "log-bound");
  const logBytes = async () => (await stat(previewLogPath(session))).size;
  const record = (run) => writePreviewDiagnostic(session, {
    message: `run ${run}`,
    outputTail: "x".repeat(12000),
    reason: "process_exited_nonzero",
    status: "failed"
  }, { latest: false });
  for (let run = 0; run < 200; run += 1) await record(run);
  const atTwoHundred = await logBytes();
  for (let run = 200; run < 400; run += 1) await record(run);
  const atFourHundred = await logBytes();
  assert.ok(atTwoHundred <= 2 * 1024 * 1024, `200 runs leave ${atTwoHundred} bytes`);
  assert.ok(atFourHundred <= 2 * 1024 * 1024, `400 runs leave ${atFourHundred} bytes`);
  const runs = (await readFile(previewLogPath(session), "utf8")).trim().split("\n").map((line) => JSON.parse(line).message);
  assert.equal(runs.at(-1), "run 399", "the newest record is kept");
  assert.deepEqual(runs, Array.from({ length: runs.length }, (_, index) => `run ${400 - runs.length + index}`),
    "the records kept are the newest, whole and in order");
});
