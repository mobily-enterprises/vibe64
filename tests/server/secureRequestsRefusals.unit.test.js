import assert from "node:assert/strict";
import test from "node:test";

import { createSecureRequestsService } from "../../packages/vibe64-terminals/src/server/secureRequests/secureRequestsService.js";

// Requests live in memory, so an editor restart ends every one. The person who answers one afterwards is told so, with
// what to do, instead of that it "ended more than an hour ago".
test("an answer to a request the editor no longer holds says it may have restarted and what to do", async () => {
  const service = createSecureRequestsService({
    envScopes: { environmentForScope: () => null },
    secretQuestions: {},
    publish: async () => null,
    inProject: async (_slug, operation) => operation()
  });
  await assert.rejects(
    service.answer("unknown-request", { decision: "decline" }, { actor: { uid: 7, username: "ada" }, projectSlug: "shop" }),
    (error) => {
      assert.equal(error.code, "vibe64_secure_request_not_found");
      assert.equal(error.status, 404);
      assert.match(error.message, /restart/iu);
      assert.match(error.message, /ask for it again/iu);
      return true;
    }
  );
});
