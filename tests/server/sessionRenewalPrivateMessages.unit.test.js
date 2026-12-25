// A session held back for a renewal in progress refuses with the same code as before, and its message names the
// session and says what to do: try again when the renewal has finished.
import assert from "node:assert/strict";
import test from "node:test";

import { assertUsableSession } from "@local/vibe64-runtime/server/sessionRuntimeChecks";
import { VIBE64_SESSION_STATUS, createVibe64SessionStore } from "@local/vibe64-runtime/server/sessionStore";

import { projectRuntimeRoot, withTemporaryRoot } from "./vibe64TestHelpers.js";

test("a runtime check on a session reserved for a renewal says to try again when it has finished", () => {
  assert.throws(
    () => assertUsableSession({ sessionId: "renewing", status: VIBE64_SESSION_STATUS.RENEWAL_PENDING }),
    (error) => {
      assert.equal(error.code, "vibe64_session_renewal_private");
      assert.equal(error.message, "Vibe64 session renewing is reserved for an in-progress renewal. Try again when the renewal has finished.");
      return true;
    }
  );
  // A session read whole carries its label, which names it instead of its id.
  assert.throws(
    () => assertUsableSession({ sessionId: "renewing", sessionName: "Fix the cart", status: VIBE64_SESSION_STATUS.RENEWAL_PENDING }),
    (error) => {
      assert.equal(error.code, "vibe64_session_renewal_private");
      assert.equal(error.message, "Vibe64 session Fix the cart is reserved for an in-progress renewal. Try again when the renewal has finished.");
      return true;
    }
  );
});

test("reading the status of a renewal's pending successor says to try again when the renewal has finished", async () => {
  await withTemporaryRoot(async (targetRoot) => {
    const store = createVibe64SessionStore({ projectContextRoot: targetRoot, projectRuntimeRoot: projectRuntimeRoot(targetRoot) });
    await store.createSession({ runtimeKind: "genesis", sessionId: "renewal-source" });
    await store.quiesceSessionForRenewal({ renewalId: "renewal-1", sourceSessionId: "renewal-source" });
    await store.createRenewalPendingSession({
      actorDisplayName: "Ada",
      actorId: "ada-owner",
      confirmedAt: "2026-08-24T01:01:00.000Z",
      renewalId: "renewal-1",
      renewedFrom: "renewal-source",
      runtimeKind: "genesis",
      sessionId: "renewal-successor",
      startedAt: "2026-08-24T01:00:00.000Z"
    });
    await assert.rejects(store.readStatus("renewal-successor"), (error) => {
      assert.equal(error.code, "vibe64_session_renewal_private");
      assert.equal(
        error.message,
        "Vibe64 session renewal-successor is reserved for an in-progress renewal. Try again when the renewal has finished."
      );
      return true;
    });
  });
});
