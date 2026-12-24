import assert from "node:assert/strict";
import test from "node:test";
import { codexAppServerControlsLog } from "@local/vibe64-runtime/server/codexAppServerAgent";

function recordingLogger() {
  const lines = [];
  const record = (level) => (fields, message) => lines.push({ level, fields, message });
  return { lines, logger: { info: record("info"), warn: record("warn"), error: record("error"), debug: record("debug") } };
}

test("managed-control failures are logged at warn and every other change at info", () => {
  const { lines, logger } = recordingLogger();
  const log = codexAppServerControlsLog(logger);
  for (const event of ["recovery_failed", "settings_failed", "recovered", "settings_changed"]) {
    log(event, { detail: event }, { threadId: "thread-1", connectionGeneration: 3 });
  }
  assert.deepEqual(lines.map((line) => [line.fields.event, line.level]), [
    ["vibe64.codex_controls.recovery_failed", "warn"],
    ["vibe64.codex_controls.settings_failed", "warn"],
    ["vibe64.codex_controls.recovered", "info"],
    ["vibe64.codex_controls.settings_changed", "info"]
  ]);
  assert.equal(lines[0].fields.component, "vibe64.codex_controls");
  assert.equal(lines[0].fields.threadId, "thread-1");
  assert.equal(lines[0].fields.connectionGeneration, 3);
  assert.equal(lines[0].fields.detail, "recovery_failed");
});

test("a managed-control log line keeps only UUID command generations and the session id, never other environment values", () => {
  const { lines, logger } = recordingLogger();
  const uuid = "0f8fad5b-d9cb-469f-a165-70867728950e";
  codexAppServerControlsLog(logger)("recovered", {}, {
    threadId: "thread-1",
    environment: {
      VIBE64_AGENT_SESSION_COMMAND_SESSION_ID: "session-1",
      VIBE64_GIT_COMMAND_GENERATION: uuid,
      VIBE64_TERMINAL_COMMAND_GENERATION: "not-a-uuid-secret-value",
      VIBE64_SECRET_TOKEN: uuid,
      PATH: "/usr/bin"
    }
  });
  assert.equal(lines[0].fields.sessionId, "session-1");
  assert.deepEqual(lines[0].fields.generations, { VIBE64_GIT_COMMAND_GENERATION: uuid });
  assert.equal(JSON.stringify(lines[0].fields).includes("not-a-uuid-secret-value"), false);
});
