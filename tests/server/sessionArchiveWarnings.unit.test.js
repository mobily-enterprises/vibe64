import assert from "node:assert/strict";
import test from "node:test";
import {
  logCheckpointBackupFailures,
  logSessionTempLeftover
} from "../../packages/vibe64-runtime/src/server/sessionWorktreeArchive.js";

function recordingLogger() {
  const lines = [];
  const record = (level) => (fields, message) => lines.push({ level, fields, message });
  return { lines, logger: { debug: record("debug"), error: record("error"), info: record("info"), warn: record("warn") } };
}

test("each failed turn-checkpoint backup is logged as one warning naming the repository and session", () => {
  const { lines, logger } = recordingLogger();
  logCheckpointBackupFailures(logger, "session-1", [
    { repository: "source", error: "No room left." },
    { repository: "docs", error: "Bundle failed." }
  ]);
  assert.deepEqual(lines.map(({ level, fields }) => [level, fields.event, fields.repository, fields.error, fields.sessionId]), [
    ["warn", "vibe64.session_archive.checkpoint_backup_failed", "source", "No room left.", "session-1"],
    ["warn", "vibe64.session_archive.checkpoint_backup_failed", "docs", "Bundle failed.", "session-1"]
  ]);
  assert.equal(lines[0].fields.component, "vibe64.session_archive");
  assert.match(lines[0].message, /turn checkpoints were not backed up/u);
});

test("no checkpoint backup failure, or no logger, logs nothing and fails nothing", () => {
  const { lines, logger } = recordingLogger();
  logCheckpointBackupFailures(logger, "session-1", []);
  logCheckpointBackupFailures(logger, "session-1");
  assert.deepEqual(lines, []);
  assert.doesNotThrow(() => logCheckpointBackupFailures(null, "session-1", [{ repository: "source", error: "x" }]));
});

test("temporary files an archive could not remove are logged as one warning with their path and error", () => {
  const { lines, logger } = recordingLogger();
  logSessionTempLeftover(logger, "session-1", { path: "/tmp/v64s-1", error: "EBUSY", code: "EBUSY" });
  assert.equal(lines.length, 1);
  assert.equal(lines[0].level, "warn");
  assert.equal(lines[0].fields.event, "vibe64.session_archive.temporary_files_left");
  assert.equal(lines[0].fields.component, "vibe64.session_archive");
  assert.equal(lines[0].fields.path, "/tmp/v64s-1");
  assert.equal(lines[0].fields.error, "EBUSY");
  assert.equal(lines[0].fields.sessionId, "session-1");
  assert.match(lines[0].message, /temporary files could not all be removed/u);
});

test("no leftover, or no logger, logs nothing and fails nothing", () => {
  const { lines, logger } = recordingLogger();
  logSessionTempLeftover(logger, "session-1", null);
  assert.deepEqual(lines, []);
  assert.doesNotThrow(() => logSessionTempLeftover(null, "session-1", { path: "/tmp/x", error: "e", code: "c" }));
});
