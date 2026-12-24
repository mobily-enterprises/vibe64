import assert from "node:assert/strict";
import test from "node:test";

import {
  vibe64StatusCode
} from "../../packages/vibe64-core/src/server/serverResponses.js";

test("requests that conflict with current operational state return conflict", () => {
  for (const code of [
    "vibe64_command_requires_terminal",
    "vibe64_agent_write_mode_busy",
    "vibe64_agent_attachment_session_unavailable",
    "vibe64_project_not_selected",
    "vibe64_project_not_ready",
    "vibe64_project_source_lock_timeout",
    "vibe64_development_database_scope_busy",
    "vibe64_project_session_policy_lock_timeout",
    "vibe64_session_creation_limit",
    "vibe64_workspace_setup_retry_not_available",
    "vibe64_workspace_setup_running",
    // A crucial operation refused while a planned restart notice is in force.
    "vibe64_planned_restart"
  ]) {
    assert.equal(vibe64StatusCode({ code, ok: false }), 409, code);
  }
});

test("a missing session is not found, or the status its route names; an invalid request is a bad request", () => {
  assert.equal(vibe64StatusCode({ code: "vibe64_session_not_found", ok: false }), 404);
  assert.equal(vibe64StatusCode({ code: "vibe64_session_not_found", ok: false }, { missingStatus: 410 }), 410);
  assert.equal(vibe64StatusCode({ code: "vibe64_invalid_session_id", ok: false }), 400);
  assert.equal(vibe64StatusCode({ code: "vibe64_invalid_x", ok: true }), 400, "an invalid code is a bad request whatever ok says");
});

test("the first error's code decides over the response's own, and without a known code ok decides", () => {
  assert.equal(vibe64StatusCode({ code: "vibe64_invalid_x", errors: [{ code: "vibe64_session_not_found" }], ok: false }), 404);
  assert.equal(vibe64StatusCode({ code: "vibe64_session_not_found", errors: [{ code: "vibe64_planned_restart" }] }), 409);
  assert.equal(vibe64StatusCode({ code: "other", ok: false }), 400);
  assert.equal(vibe64StatusCode({ ok: false }), 400);
  assert.equal(vibe64StatusCode({ ok: true }), 200);
  assert.equal(vibe64StatusCode(null), 200);
});
