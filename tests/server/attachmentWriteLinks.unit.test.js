import assert from "node:assert/strict";
import { realpathSync } from "node:fs";
import { mkdir, readdir, writeFile } from "node:fs/promises";
import path from "node:path";
import process from "node:process";
import { Readable } from "node:stream";
import test from "node:test";

import { sessionSourcePath } from "@local/vibe64-core/server/sessionSourcePath";
import { configureStudioProjectContext } from "@local/vibe64-core/server/studioProjectContext";
import { createVibe64SessionStore } from "@local/vibe64-runtime/server/sessionStore";
import { renewCodexAttachments } from "../../packages/vibe64-terminals/src/server/codexAttachments.js";
import { createSessionAttachments } from "../../packages/vibe64-terminals/src/server/sessionAttachments.js";
import { swapFolderBeforeOpening } from "./swapBeforeOpening.js";
import { projectRuntimeRoot, sourceMetadata, withTemporaryRoot } from "./vibe64TestHelpers.js";

configureStudioProjectContext({ env: process.env });

// The editor writes into folders the session can change: a chat attachment's
// upload folder (its lock, its file) and the session's artifacts (the copy a
// sent attachment keeps). A folder swapped for a link right before the editor
// writes must not carry the write to a folder outside them (the editor's own
// state); here the swap lands at the editor's next opening of a given name.
async function fixture(root) {
  const store = createVibe64SessionStore({ projectContextRoot: root, projectRuntimeRoot: projectRuntimeRoot(root) });
  await store.createSession({ runtimeKind: "genesis", sessionId: "one", metadata: sourceMetadata(root, "one") });
  const runtime = { store, getSession: (id) => store.readSession(id), getSessionWithoutSource(sessionId) { return this.getSession(sessionId); } };
  const env = { VIBE64_CODEX_ATTACHMENTS_ROOT: path.join(root, "uploads") };
  const project = { createRuntime: async () => runtime, createRuntimeWithoutSource(options) { return this.createRuntime(options); } };
  const attachments = createSessionAttachments({ env, project });
  const outside = path.join(root, "editor-private");
  await mkdir(outside, { recursive: true });
  await writeFile(path.join(outside, "editor.key"), "SECRET editor key");
  const upload = (text) => attachments.uploadAttachment({ sessionId: "one" }, {
    fileName: "screen.png", contentType: "image/png", stream: Readable.from([Buffer.from(text)])
  });
  return { attachments, env, outside, store, upload };
}

test("an attachment folder swapped for a link before its lock is taken gets no lock outside it", async (t) => {
  await withTemporaryRoot(async (root) => {
    const { env, outside, store, upload } = await fixture(root);
    const uploaded = await upload("attachment bytes");
    assert.equal(uploaded.ok, true);
    const folder = path.dirname(uploaded.path);
    const swapped = swapFolderBeforeOpening(t, { name: ".lease-lock", folder, target: outside, aside: `${folder}-aside` });
    const session = await store.readSession("one");
    await renewCodexAttachments(sessionSourcePath(session), "one", [uploaded.attachmentId], { env }).catch(() => null);
    assert.equal(swapped(), true);
    assert.deepEqual(await readdir(outside), ["editor.key"]);
  });
});

test("a new upload's folder swapped for a link before its file is written takes neither the lock nor the file outside it", async (t) => {
  await withTemporaryRoot(async (root) => {
    const { outside, upload } = await fixture(root);
    // The new upload's folder is known only once made: the one its lock is opened in, however it is named.
    const folder = (file) => realpathSync(path.dirname(file));
    const swapped = swapFolderBeforeOpening(t, {
      name: ".lease-lock", folder, target: outside, aside: (file) => `${folder(file)}-aside`
    });
    await upload("uploaded bytes").catch((error) => assert.equal(error.code, "vibe64_path_link"));
    assert.equal(swapped(), true);
    assert.deepEqual(await readdir(outside), ["editor.key"]);
  });
});

test("the session's attachments folder swapped for a link before a sent attachment is kept takes no copy outside it", async (t) => {
  await withTemporaryRoot(async (root) => {
    const { attachments, outside, store, upload } = await fixture(root);
    const uploaded = await upload("attachment bytes");
    assert.equal(uploaded.ok, true);
    const kept = path.join(store.paths("one").artifactsRoot, "attachments");
    await mkdir(kept, { recursive: true });
    const swapped = swapFolderBeforeOpening(t, {
      name: uploaded.attachmentId, folder: kept, target: outside, aside: path.join(root, "attachments-aside")
    });
    await attachments.prepareMessage({ sessionId: "one" }, { message: "Inspect", attachmentIds: [uploaded.attachmentId] }, {
      conversationId: "c1"
    }).catch(() => null);
    assert.equal(swapped(), true);
    assert.deepEqual(await readdir(outside), ["editor.key"]);
  });
});
