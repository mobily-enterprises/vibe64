import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { createAssistantRoutingRecords } from "../../packages/vibe64-terminals/src/server/assistantRoutingRecords.js";

// A routing helper's folder is assistant-helpers/router_<uuid> below the project's state, and closing the helper
// deletes it. Its id comes from the saved routing request: one that names another folder (a path, "..") is refused,
// and nothing outside assistant-helpers is deleted.
test("closing a routing helper deletes only its own folder, and refuses an id that is not a helper's", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-routing-helper-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const stateRoot = path.join(root, "state", "projects", "example");
  const kept = path.join(root, "state", "editor-private");
  await mkdir(kept, { recursive: true });
  await writeFile(path.join(kept, "secret"), "kept\n");
  const records = createAssistantRoutingRecords({
    routingState: { timings: new Map(), cancelling: new Set(), stopping: new Set() },
    agent: { deleteEphemeralConversation: async () => ({ ok: true }) },
    publish: async () => {},
    listPasses: async () => []
  });
  const context = { runtime: { stateRoot }, session: { sessionId: "session-a" } };
  const helperState = (id) => {
    const folder = path.join(stateRoot, "assistant-helpers", id);
    return { helper: { scope: { id, runtimeRoot: path.join(folder, "runtime"), workdir: path.join(folder, "workdir") }, conversationId: "c" } };
  };
  for (const id of ["../../../editor-private", "..", "router_1/../../..", ""]) {
    await assert.rejects(records.cleanupHelper(context, helperState(id)), { code: "vibe64_assistant_routing_helper_directory_mismatch" }, id);
  }
  assert.equal((await stat(path.join(kept, "secret"))).isFile(), true);
  const id = "router_0f8a1c2e-3b4d-4e5f-8a9b-0c1d2e3f4a5b";
  await mkdir(path.join(stateRoot, "assistant-helpers", id, "workdir"), { recursive: true });
  await records.cleanupHelper(context, helperState(id));
  await assert.rejects(stat(path.join(stateRoot, "assistant-helpers", id)), { code: "ENOENT" });
});
