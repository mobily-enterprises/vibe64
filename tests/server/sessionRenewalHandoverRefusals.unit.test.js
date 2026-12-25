import assert from "node:assert/strict";
import test from "node:test";

import {
  SESSION_RENEWAL_MAX_HANDOVER_CHARACTERS,
  defineSessionRenewalHandoverText
} from "../../packages/vibe64-terminals/src/server/sessionRenewalHandover.js";

const refusal = (text) => {
  try {
    defineSessionRenewalHandoverText(text);
  } catch (error) {
    return error;
  }
  return assert.fail("The handover was accepted.");
};

// Every refusal names its own fault: a form feed in a short handover is no length problem.
test("a handover refusal names the fault it found: control character, length or nothing written", () => {
  const control = refusal("A short handover\u000c with a form feed.");
  assert.equal(control.code, "vibe64_session_renewal_handover_invalid");
  assert.match(control.message, /control character/iu);
  assert.doesNotMatch(control.message, /20,000|longer than/u);

  const long = refusal("x".repeat(SESSION_RENEWAL_MAX_HANDOVER_CHARACTERS + 1));
  assert.equal(long.code, "vibe64_session_renewal_handover_invalid");
  assert.match(long.message, /20,000/u);
  assert.equal(long.messageCode, "vibe64_session_renewal_handover_length_invalid");

  const empty = refusal("  \n ");
  assert.equal(empty.code, "vibe64_session_renewal_handover_invalid");
  assert.match(empty.message, /empty|write/iu);
  assert.doesNotMatch(empty.message, /20,000|longer than/u);
});
