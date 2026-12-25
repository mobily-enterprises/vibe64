import assert from "node:assert/strict";
import test from "node:test";

import { createServiceWorkspacePreparation } from "../../packages/vibe64-terminals/src/server/serviceWorkspacePreparation.js";

// A save in a connected copy that does not reach the prepared session's swapped packages leaves the Preview on old
// code; the failure is logged, never discarded, and a prepared session still answers as prepared.
test("a failed connected-copy sync of a prepared session is logged and the session still answers prepared", async () => {
  const lines = [];
  const record = (level) => (fields, message) => lines.push({ level, fields, message });
  const context = { session: { sessionId: "2026-12-05_10-00-00", workspaceSetup: { status: "ready" } } };
  const preparation = createServiceWorkspacePreparation({
    logger: { debug: record("debug"), info: record("info"), warn: record("warn"), error: record("error") },
    project: {},
    publishSessionChanged: {},
    restartPreviewAfterSetup: async () => ({ ok: true }),
    sessionAccess: { sessionContext: async () => context },
    workspaceSetup: {
      wait: () => null,
      isPrepared: async () => true,
      keepConnectedInSync: async () => { throw new Error("sync refused"); }
    }
  });
  const answer = await preparation.ensureWorkspacePrepared(context.session.sessionId);
  assert.deepEqual(answer, { completion: null, state: context.session.workspaceSetup });
  const warned = lines.filter((line) => line.level === "warn");
  assert.equal(warned.length, 1, JSON.stringify(lines));
  assert.equal(warned[0].fields.event, "vibe64.workspace-setup.connected-sync-failed");
  assert.equal(warned[0].fields.sessionId, context.session.sessionId);
});
