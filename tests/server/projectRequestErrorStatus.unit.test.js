import assert from "node:assert/strict";
import test from "node:test";

import { isProjectRequestError, projectRequestErrorStatusCode } from "@local/vibe64-core/server/projectRequestContext";

test("practice access refusals are answered as refusals the route keeps, not as a server error", () => {
  for (const [code, status] of [
    ["vibe64_practice_scope_mismatch", 403],
    ["vibe64_practice_path_unsafe", 409],
    ["vibe64_practice_scope_expired", 409]
  ]) {
    const error = Object.assign(new Error("Practice project has missing or different ownership."), { code });
    assert.equal(isProjectRequestError(error), true, code);
    assert.equal(projectRequestErrorStatusCode(error), status, code);
  }
  assert.equal(isProjectRequestError(Object.assign(new Error("x"), { code: "vibe64_unrelated" })), false);
});
