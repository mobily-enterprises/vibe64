import assert from "node:assert/strict";
import test from "node:test";

import { publishingError, publishingStatusCode } from "../../packages/vibe64-publishing/src/server/publishingError.js";

// Clients branch on the status of a publishing refusal: a conflict is 409, a refused person-only confirmation 403, a
// missing thing 404, any other refusal 400.
const STATUS_BY_CODE = [
  [409, [
    "VIBE64_PUBLISH_CONFIRMATION_PLAN_CHANGED", "VIBE64_PUBLISH_CONFIRMATION_USED", "VIBE64_PUBLISH_BASELINE_MOVED",
    "VIBE64_PUBLISH_TAG_CONFLICT", "VIBE64_PUBLISH_RELEASE_RUNNING", "vibe64_publishing_target_exists",
    "vibe64_publishing_account_exists", "vibe64_publishing_keys_exist"
  ]],
  [403, ["VIBE64_PUBLISH_CONFIRMATION_NOT_PERSON", "VIBE64_PUBLISH_CONFIRMATION_INVALID", "VIBE64_PUBLISH_CONFIRMATION_EXPIRED"]],
  [404, ["vibe64_publishing_download_missing", "vibe64_publishing_target_missing"]],
  [400, ["VIBE64_PUBLISH_PREFLIGHT_BLOCKED", "vibe64_publishing_target_invalid", "", "missing_not_at_the_end_x"]]
];

test("a publishing refusal answers 409 for a conflict, 403 for a refused confirmation, 404 for a missing thing and 400 otherwise", () => {
  for (const [status, codes] of STATUS_BY_CODE) {
    for (const code of codes) {
      assert.equal(publishingStatusCode({ ok: false, code }), status, code);
      assert.equal(publishingError("Refused.", code).statusCode, status, `${code} as an error`);
    }
  }
  assert.equal(publishingStatusCode({ ok: false }), 400, "a refusal with no code");
});

test("a response that is not a refusal answers 200", () => {
  for (const response of [{ ok: true }, {}, undefined, null, { code: "VIBE64_PUBLISH_BASELINE_MOVED" }]) {
    assert.equal(publishingStatusCode(response), 200, JSON.stringify(response));
  }
});

test("a publishing error carries its code, details, params and the sentence's own message code", () => {
  const error = publishingError("Version 1.0.0 is taken.", "VIBE64_PUBLISH_TAG_CONFLICT", {
    details: { tag: "sdk@1.0.0" }, params: { version: "1.0.0" }, messageCode: "tag_taken"
  });
  assert.equal(error.message, "Version 1.0.0 is taken.");
  assert.equal(error.code, "VIBE64_PUBLISH_TAG_CONFLICT");
  assert.equal(error.statusCode, 409);
  assert.deepEqual(error.details, { tag: "sdk@1.0.0" });
  assert.deepEqual(error.params, { version: "1.0.0" });
  assert.equal(error.messageCode, "tag_taken");
  assert.deepEqual(error.messageParams, { version: "1.0.0" });
  assert.equal(publishingError("Plain.", "x").messageCode, undefined);
});
