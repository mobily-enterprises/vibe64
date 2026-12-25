import assert from "node:assert/strict";
import test from "node:test";
import { AppError } from "@jskit-ai/kernel/server/runtime";

import { createCodexSessionRuntimeHost } from "../../packages/vibe64-terminals/src/server/codexRuntimeHost.js";

// A session whose Codex account storage is refused (Codex not connected) is refused for the paths that prepare its
// runtime options, with the refusal's code and its mark that no retry repairs it, not a plain failure that reads as a fault.
test("the runtime options of a session whose Codex account is refused keep the refusal's code, status and non-retryable mark", async () => {
  const sessionRuntimeHost = createCodexSessionRuntimeHost({
    runtimeHost: {},
    accountPreparation: {
      codexToolHomeResult: async () => ({ ok: false, error: "Connect Codex before continuing.", retryable: false })
    },
    sessionEnvironment: { codexManagedCommandEnv: async () => ({}) },
    project: {},
    runCommand: async () => ({})
  });
  const session = { sessionId: "one", metadata: { source_path: "/srv/shop/sessions/one/source" } };
  await assert.rejects(sessionRuntimeHost.codexAppServerRuntimeOptionsForSession(session, { runtime: {}, terminalEnv: {} }), (error) => {
    assert.ok(error instanceof AppError);
    assert.equal(error.status, 409);
    assert.equal(error.code, "vibe64_codex_account_unavailable");
    assert.equal(error.retryable, false);
    assert.equal(error.message, "Connect Codex before continuing.");
    return true;
  });
});
