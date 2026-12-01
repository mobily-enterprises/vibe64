import assert from "node:assert/strict";
import { mkdir, symlink, writeFile } from "node:fs/promises";
import path from "node:path";
import process from "node:process";
import test from "node:test";

import { configureStudioProjectContext } from "@local/vibe64-core/server/studioProjectContext";
import { createVibe64SessionStore } from "@local/vibe64-runtime/server/sessionStore";
import { projectRuntimeRoot, sourceMetadata, withTemporaryRoot } from "./vibe64TestHelpers.js";

configureStudioProjectContext({ env: process.env });

// A session's artifacts (its database schema, ERD layout, helper results,
// prompt hints) live in its state, which the session can write. The editor
// reads them back and shows them, so a link the session leaves in an
// artifact's place, or in a folder's, must not get the file it names (the
// editor's own, another project's) read.
async function withSession(callback) {
  await withTemporaryRoot(async (root) => {
    const store = createVibe64SessionStore({ projectContextRoot: root, projectRuntimeRoot: projectRuntimeRoot(root) });
    await store.createSession({ runtimeKind: "genesis", sessionId: "one", metadata: sourceMetadata(root, "one") });
    const outside = path.join(root, "editor-private");
    await mkdir(outside, { recursive: true });
    await writeFile(path.join(outside, "schema.json"), JSON.stringify({ token: "SECRET editor token" }));
    await callback({ artifactsRoot: store.paths("one").artifactsRoot, outside, store });
  });
}

function refusedLink(error) {
  assert.doesNotMatch(String(error.message), /SECRET/u);
  assert.equal(error.code, "vibe64_path_link");
  return true;
}

test("an artifact that is a link is not read", async () => {
  await withSession(async ({ artifactsRoot, outside, store }) => {
    await mkdir(path.join(artifactsRoot, "database"), { recursive: true });
    await symlink(path.join(outside, "schema.json"), path.join(artifactsRoot, "database", "schema.json"));
    const read = store.readArtifact("one", "database/schema.json");
    await assert.rejects(read.then((text) => assert.fail(`read ${text}`)), refusedLink);
  });
});

test("an artifact folder that is a link is not read through", async () => {
  await withSession(async ({ artifactsRoot, outside, store }) => {
    await mkdir(artifactsRoot, { recursive: true });
    await symlink(outside, path.join(artifactsRoot, "database"));
    const read = store.readArtifact("one", "database/schema.json");
    await assert.rejects(read.then((text) => assert.fail(`read ${text}`)), refusedLink);
  });
});

test("an ordinary artifact still reads, and a missing one reads as empty", async () => {
  await withSession(async ({ store }) => {
    await store.writeJsonArtifact("one", "database/schema.json", { tables: [] });
    assert.deepEqual(JSON.parse(await store.readArtifact("one", "database/schema.json")), { tables: [] });
    assert.equal(await store.readArtifact("one", "database/missing.json"), "");
  });
});
