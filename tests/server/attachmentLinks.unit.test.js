import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import path from "node:path";
import process from "node:process";
import { Readable } from "node:stream";
import test from "node:test";

import { sessionSourcePath } from "@local/vibe64-core/server/sessionSourcePath";
import { configureStudioProjectContext } from "@local/vibe64-core/server/studioProjectContext";
import { createVibe64SessionStore } from "@local/vibe64-runtime/server/sessionStore";
import { renewCodexAttachments } from "../../packages/vibe64-terminals/src/server/codexAttachments.js";
import { createSessionAttachments } from "../../packages/vibe64-terminals/src/server/sessionAttachments.js";
import { projectRuntimeRoot, sourceMetadata, withTemporaryRoot } from "./vibe64TestHelpers.js";

configureStudioProjectContext({ env: process.env });

// A chat attachment waits in the session's upload folder until its message is
// sent; the editor then copies it into the conversation and serves it to the
// person. The session can write its upload folder, so it can put a link there
// in an attachment folder's place, naming a folder of the editor-private state
// (or another project) that holds one file. The editor must neither serve nor
// copy that file.
async function fixture(root) {
  const store = createVibe64SessionStore({ projectContextRoot: root, projectRuntimeRoot: projectRuntimeRoot(root) });
  await store.createSession({ runtimeKind: "genesis", sessionId: "one", metadata: sourceMetadata(root, "one") });
  const runtime = { store, getSession: (id) => store.readSession(id), getSessionWithoutSource(sessionId) { return this.getSession(sessionId); } };
  const env = { VIBE64_CODEX_ATTACHMENTS_ROOT: path.join(root, "uploads") };
  const project = { createRuntime: async () => runtime, createRuntimeWithoutSource(options) { return this.createRuntime(options); } };
  const attachments = createSessionAttachments({ env, project });
  const uploaded = await attachments.uploadAttachment({ sessionId: "one" }, {
    fileName: "screen.png", contentType: "image/png", stream: Readable.from([Buffer.from("attachment bytes")])
  });
  assert.equal(uploaded.ok, true);
  const outside = path.join(root, "editor-private", "editor-key");
  await mkdir(outside, { recursive: true });
  await writeFile(path.join(outside, "editor.key"), "SECRET editor key");
  // The session's own upload folder, where it plants a link named like an attachment.
  const sessionUploads = path.dirname(path.dirname(uploaded.path));
  const plantedId = randomUUID();
  await symlink(outside, path.join(sessionUploads, plantedId));
  return { attachments, env, outside, plantedId, sessionUploads, store, uploaded };
}

function refusedLink(error) {
  assert.doesNotMatch(String(error.message), /SECRET/u);
  assert.equal(error.code, "vibe64_path_link");
  return true;
}

test("an attachment folder that is a link out of the upload folder is not served", async () => {
  await withTemporaryRoot(async (root) => {
    const { attachments, plantedId } = await fixture(root);
    const opened = attachments.readAttachment({ sessionId: "one" }, plantedId);
    await assert.rejects(opened.then(async ({ fileHandle }) => {
      const text = await fileHandle.readFile("utf8");
      await fileHandle.close();
      assert.fail(`served ${JSON.stringify(text)}`);
    }), refusedLink);
  });
});

test("an attachment folder that is a link out of the upload folder is not copied into the conversation", async () => {
  await withTemporaryRoot(async (root) => {
    const { attachments, outside, plantedId, store } = await fixture(root);
    const sent = attachments.prepareMessage({ sessionId: "one" }, { message: "Inspect", attachmentIds: [plantedId] }, { conversationId: "c1" });
    await assert.rejects(sent.then(async (prepared) => {
      const copied = await readFile(prepared.attachments[0].path, "utf8");
      assert.fail(`copied ${JSON.stringify(copied)}`);
    }), refusedLink);
    await assert.rejects(readdir(path.join(store.paths("one").artifactsRoot, "attachments", plantedId)), { code: "ENOENT" });
    // Nothing was written into the folder the link names, not even a lock.
    assert.deepEqual(await readdir(outside), ["editor.key"]);
  });
});

test("an attachment folder that is a link out of the upload folder is not renewed through", async () => {
  await withTemporaryRoot(async (root) => {
    const { env, outside, plantedId, store } = await fixture(root);
    const session = await store.readSession("one");
    const renewal = renewCodexAttachments(sessionSourcePath(session), "one", [plantedId], { env });
    await assert.rejects(renewal.then((renewed) => assert.fail(`renewed through the link: ${JSON.stringify(renewed)}`)), refusedLink);
    assert.deepEqual(await readdir(outside), ["editor.key"]);
  });
});

test("an ordinary attachment is still served, copied and renewed", async () => {
  await withTemporaryRoot(async (root) => {
    const { attachments, env, store, uploaded } = await fixture(root);
    const opened = await attachments.readAttachment({ sessionId: "one" }, uploaded.attachmentId);
    assert.equal(await opened.fileHandle.readFile("utf8"), "attachment bytes");
    await opened.fileHandle.close();
    const session = await store.readSession("one");
    const renewed = await renewCodexAttachments(sessionSourcePath(session), "one", [uploaded.attachmentId], { env });
    assert.deepEqual(renewed.retained, [uploaded.attachmentId]);
    const prepared = await attachments.prepareMessage({ sessionId: "one" }, { message: "Inspect", attachmentIds: [uploaded.attachmentId] }, { conversationId: "c1" });
    assert.equal(await readFile(prepared.attachments[0].path, "utf8"), "attachment bytes");
    await rm(uploaded.path, { force: true });
  });
});
