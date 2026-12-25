import assert from "node:assert/strict";
import test from "node:test";

import {
  vibe64ErrorResponse,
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
    // A session's lock held by another operation: busy, so trying again works.
    "vibe64_session_mutation_lock_timeout",
    "vibe64_session_archive_lock_timeout",
    "vibe64_session_renewal_state_lock_timeout",
    "vibe64_session_renewal_transition_lock_timeout",
    // A project name that is taken, reserved or being deleted is a conflict, not a bad request.
    "vibe64_project_slug_exists",
    "vibe64_project_slug_reserved",
    "vibe64_project_deleting",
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

test("a project name conflict that passes through vibe64Result is answered 409 with its code and message", () => {
  const response = vibe64ErrorResponse(Object.assign(new Error("Project name already has local source or runtime state."), {
    code: "vibe64_project_slug_exists",
    statusCode: 409
  }));
  assert.equal(response.code, "vibe64_project_slug_exists");
  assert.equal(response.error, "Project name already has local source or runtime state.");
  assert.equal(vibe64StatusCode(response), 409);
});
