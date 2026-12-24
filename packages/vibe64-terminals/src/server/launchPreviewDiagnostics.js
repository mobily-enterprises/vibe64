import { open, readFile } from "node:fs/promises";
import stripAnsi from "strip-ansi";
import { serializeByKey, writeFileAtomic } from "@local/vibe64-core/server/atomicFile";
import { vibe64SessionDebugError, vibe64SessionDebugLog } from "@local/vibe64-runtime/server/sessionDebugLog";
import { sessionSourcePath } from "@local/vibe64-core/server/sessionSourcePath";
import { previewDiagnosticsSessionRoot, previewLastPath, previewLogPath } from "./previewDiagnosticFiles.js";
import { normalizeText } from "@jskit-ai/kernel/shared/support/normalize";

// The diagnostic record of each Preview launch step, written to the session's
// latest-launch file and appended to its launch log, and the latest record
// read back.
//
// The latest-launch file is replaced whole (writeFileAtomic), so a read never
// finds it empty or torn, and in call order: a running app's every output chunk
// rewrites it without waiting, so while one write is on its way only the newest
// record waits for the next, and the record the process's end writes after them
// stays. The launch log keeps its newest records within PREVIEW_LOG_LIMIT_BYTES:
// once an append takes it past that, it is cut to its newest whole records within
// half of it, so a long session's runs cannot grow it without end. Neither is
// written in a session folder that is gone (an archived session's).

const PREVIEW_OUTPUT_TAIL_LIMIT = 12000;
const PREVIEW_LOG_LIMIT_BYTES = 2 * 1024 * 1024;
const PREVIEW_LOG_KEPT_BYTES = PREVIEW_LOG_LIMIT_BYTES / 2;
// readable-check: allow no-process-state - per-process: this process's write on its way and newest waiting record for each session's latest-launch file; only this process writes a session's Preview diagnostics
const latestRecordWrites = new Map();
// readable-check: allow no-process-state - per-process: this process's queue of appends to each session's launch log, so a cut never loses an append; only this process writes a session's Preview diagnostics
const previewLogAppends = new Map();

/**
 * Replaces the latest-launch file with `text` once the write on its way ends; a
 * newer text given meanwhile replaces this one, which is then never written.
 * Resolves once the newest text given so far is written; rejects with the
 * newest write's failure.
 */
function writeLatestRecord(filePath, text) {
  const pending = latestRecordWrites.get(filePath);
  if (pending) {
    pending.next = text;
    return pending.done;
  }
  const writer = { done: null, next: text };
  latestRecordWrites.set(filePath, writer);
  writer.done = (async () => {
    let failure = null;
    try {
      while (writer.next !== null) {
        const content = writer.next;
        writer.next = null;
        failure = await writeFileAtomic(filePath, content, { createDirectory: false, durable: false })
          .then(() => null, (error) => error);
      }
    } finally {
      latestRecordWrites.delete(filePath);
    }
    if (failure) {
      throw failure;
    }
  })();
  return writer.done;
}

function appendPreviewLog(filePath, line) {
  return serializeByKey(previewLogAppends, filePath, async () => {
    const handle = await open(filePath, "a");
    let size;
    try {
      await handle.writeFile(line, "utf8");
      ({ size } = await handle.stat());
    } finally {
      await handle.close();
    }
    if (size <= PREVIEW_LOG_LIMIT_BYTES) {
      return;
    }
    const log = await readFile(filePath);
    const cut = log.indexOf(0x0a, log.length - PREVIEW_LOG_KEPT_BYTES);
    await writeFileAtomic(filePath, cut < 0 ? log : log.subarray(cut + 1), { createDirectory: false, durable: false });
  });
}

function previewDiagnosticOutputTail(output = "") {
  const text = stripAnsi(String(output || ""));
  return text.length > PREVIEW_OUTPUT_TAIL_LIMIT
    ? text.slice(text.length - PREVIEW_OUTPUT_TAIL_LIMIT)
    : text;
}

function previewDiagnosticError(error = null) {
  if (!error) {
    return null;
  }
  if (typeof error === "string") {
    return {
      message: error
    };
  }
  return {
    message: String(error?.message || error || ""),
    ...(error?.code ? { code: String(error.code) } : {}),
    ...(error?.details?.admission?.id ? { resourceAdmissionId: String(error.details.admission.id).slice(0, 128) } : {}),
    ...(error?.statusCode ? { statusCode: error.statusCode } : {})
  };
}

async function writePreviewDiagnostic(session = {}, record = {}, options = {}) {
  const {
    append = true,
    latest = true
  } = options;
  const sessionRoot = previewDiagnosticsSessionRoot(session);
  if (!sessionRoot) {
    return;
  }
  const normalizedRecord = {
    at: new Date().toISOString(),
    schemaVersion: 1,
    sessionId: String(record.sessionId || session.sessionId || "").trim(),
    sessionRoot,
    status: String(record.status || "failed").trim() || "failed",
    sessionSourceRoot: String(record.sessionSourceRoot || sessionSourcePath(session) || "").trim(),
    ...(record.reason ? { reason: String(record.reason) } : {}),
    ...(record.outputTargetId ? { outputTargetId: normalizeText(record.outputTargetId) } : {}),
    ...(record.cwd ? { cwd: String(record.cwd) } : {}),
    ...(record.commandPreview ? { commandPreview: String(record.commandPreview) } : {}),
    ...(record.terminalSessionId ? { terminalSessionId: String(record.terminalSessionId) } : {}),
    ...(record.exitCode !== undefined ? { exitCode: record.exitCode } : {}),
    ...(record.error ? { error: previewDiagnosticError(record.error) } : {}),
    ...(record.message ? { message: String(record.message) } : {}),
    ...(record.outputTail ? { outputTail: previewDiagnosticOutputTail(record.outputTail) } : {}),
    ...(record.details && typeof record.details === "object" && !Array.isArray(record.details) ? { details: record.details } : {})
  };
  try {
    if (latest) {
      await writeLatestRecord(previewLastPath(session), `${JSON.stringify(normalizedRecord, null, 2)}\n`);
    }
    if (append) {
      await appendPreviewLog(previewLogPath(session), `${JSON.stringify(normalizedRecord)}\n`);
    }
  } catch (error) {
    vibe64SessionDebugLog("server.outputTargetTerminal.previewDiagnostics.error", {
      error: vibe64SessionDebugError(error),
      sessionId: record.sessionId || session.sessionId || "",
      sessionRoot
    }, {
      level: "warn"
    });
  }
}

/**
 * The session's latest launch record, or null when there is none or it cannot
 * be read.
 */
async function readLatestPreviewDiagnostic(session) {
  const latestPath = previewLastPath(session);
  return latestPath ? await readFile(latestPath, "utf8")
    .then((text) => JSON.parse(text)).catch(() => null) : null;
}

export {
  readLatestPreviewDiagnostic,
  writePreviewDiagnostic
};
