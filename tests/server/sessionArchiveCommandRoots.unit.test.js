// A session archive's commands (tar: write, check, extract, replace) name the folders they work in, the session's and
// the archive's, and work in one of them: never the project's whole folder, which on a host that gives a job only its
// folders would hand each of them every session's source and the project's Env values, writable.
import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";

import { installVibe64ManagedExecutionProvider } from "@local/vibe64-execution/server";
import { createVibe64SessionStore } from "../../packages/vibe64-runtime/src/server/sessionStore.js";
import { withTemporaryRoot } from "./vibe64TestHelpers.js";

const inside = (parent, child) => child === parent || child.startsWith(`${parent}${path.sep}`);

test("a session archive's commands work in the session's and the archive's folders, never the project's whole folder", async (t) => {
  const requests = [];
  const release = installVibe64ManagedExecutionProvider({
    async runCommand(request, { runLocal }) {
      requests.push(request);
      return runLocal();
    },
    async stopExecution() {
      return { ok: true, stopped: false };
    }
  });
  t.after(release);
  await withTemporaryRoot(async (root) => {
    const store = createVibe64SessionStore({ projectContextRoot: root, projectRuntimeRoot: path.join(root, "state") });
    const id = "12345678-1234-4234-8234-123456789abc";
    await store.createSession({ sessionId: "session-a", runtimeKind: "genesis", metadata: {} });
    await store.writeConversationUserMessage("session-a", { text: "Keep this history", messageId: "message-a" });
    await store.writeArtifact("session-a", `attachments/${id}/file`, "attachment payload");
    await store.writeArtifact("session-a", `attachments/${id}/attachment.json`, JSON.stringify({ attachmentId: id }));
    await store.writeStatus("session-a", "archived");
    await store.publishSessionArchive("session-a");
    assert.equal(await store.withArchivedSession("session-a", async () => "read"), "read");
    assert.deepEqual(await store.pruneArchivedSessionAttachments("session-a", { beforePrune: async () => ({ ok: true }) }),
      { ok: true, attachmentIds: [id] });

    const archives = requests.filter((request) => request.command === "tar");
    assert.deepEqual([...new Set(archives.map((request) => request.args[0]))].sort(), ["-czf", "-tzf", "-xzf"]);
    for (const request of archives) {
      const label = `tar ${request.args[0]}`;
      assert.ok(!request.allowedRoots.some((folder) => inside(folder, root)), `${label} names ${request.allowedRoots.join(", ")}`);
      assert.ok(request.allowedRoots.some((folder) => inside(folder, request.cwd)), `${label} works in ${request.cwd}`);
    }
  });
});
