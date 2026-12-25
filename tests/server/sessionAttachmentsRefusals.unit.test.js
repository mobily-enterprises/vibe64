import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import path from "node:path";
import { Readable } from "node:stream";
import test from "node:test";
import process from "node:process";
import { createVibe64SessionStore } from "@local/vibe64-runtime/server/sessionStore";
import { configureStudioProjectContext } from "@local/vibe64-core/server/studioProjectContext";
import { createSessionAttachments } from "../../packages/vibe64-terminals/src/server/sessionAttachments.js";
import { projectRuntimeRoot, sourceMetadata, withTemporaryRoot } from "./vibe64TestHelpers.js";

configureStudioProjectContext({ env: process.env });

async function fixture(root) {
  const store = createVibe64SessionStore({ projectContextRoot: root, projectRuntimeRoot: projectRuntimeRoot(root) });
  await store.createSession({ runtimeKind: "genesis", sessionId: "one", metadata: sourceMetadata(root, "one") });
  const runtime = { store, getSessionWithoutSource: (sessionId) => store.readSession(sessionId) };
  const env = { VIBE64_CODEX_ATTACHMENTS_ROOT: path.join(root, "uploads") };
  const project = { createRuntimeWithoutSource: async () => runtime };
  return { attachments: createSessionAttachments({ env, project }), store };
}

// What a person is told when a sent attachment cannot be read again: a refusal that says what to do, never a raw
// parse error or a bare failure that becomes a server error.
function toldToAttachAgain(error, code) {
  assert.equal(error.code, code);
  assert.ok(error.status >= 400 && error.status < 500, `status ${error.status}`);
  assert.match(error.message, /attach/iu);
  assert.doesNotMatch(error.message, /JSON|position|Unexpected/u);
  return true;
}

test("a damaged saved attachment record is refused with what to do, not a raw parse error", async () => {
  await withTemporaryRoot(async (root) => {
    const { attachments, store } = await fixture(root);
    const uploaded = await attachments.uploadAttachment({ sessionId: "one" }, {
      fileName: "screen.png", contentType: "image/png", stream: Readable.from([Buffer.from("attachment bytes")])
    });
    await attachments.prepareMessage({ sessionId: "one" }, { message: "Inspect", attachmentIds: [uploaded.attachmentId] });
    await writeFile(path.join(store.paths("one").artifactsRoot, "attachments", uploaded.attachmentId, "attachment.json"), "{");
    await assert.rejects(attachments.readAttachment({ sessionId: "one" }, uploaded.attachmentId),
      (error) => toldToAttachAgain(error, "vibe64_agent_attachment_unreadable"));
    await writeFile(path.join(store.paths("one").artifactsRoot, "attachments", uploaded.attachmentId, "attachment.json"),
      JSON.stringify({ attachmentId: "someone-else", fileName: "x.png" }));
    await assert.rejects(attachments.readAttachment({ sessionId: "one" }, uploaded.attachmentId),
      (error) => toldToAttachAgain(error, "vibe64_agent_attachment_unreadable"));
  });
});

test("a message that names an attachment of a session without a source is refused with what to do", async () => {
  await withTemporaryRoot(async (root) => {
    const { attachments, store } = await fixture(root);
    await store.writeMetadataValue("one", "source_path", "");
    await assert.rejects(
      attachments.prepareMessage({ sessionId: "one" }, { message: "Inspect", attachmentIds: ["8f0c3a52-6c1e-4f3b-9a51-2d7e9b6c4a10"] }),
      (error) => toldToAttachAgain(error, "vibe64_agent_attachment_session_unavailable")
    );
  });
});
