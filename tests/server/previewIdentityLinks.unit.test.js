import assert from "node:assert/strict";
import { lstat, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import {
  readPreviewApplicationIdentities, savePreviewApplicationIdentities
} from "../../packages/vibe64-project/src/server/previewApplicationIdentities.js";

// A session's managed app identities are read from its own source and shown
// to the person and the AI, with the start of a JSON error when the file does
// not parse. The session can write its source, so a link there, in the file's
// place or its folder's, must not get the editor to read a file of its own or
// another project's.
async function withSource(callback) {
  const base = await mkdtemp(path.join(tmpdir(), "vibe64-preview-identities-"));
  try {
    const sourceRoot = path.join(base, "source");
    const outside = path.join(base, "editor-private");
    await Promise.all([mkdir(sourceRoot), mkdir(outside)]);
    await writeFile(path.join(outside, "preview-identities.json"), "SECRET editor token, not JSON");
    return await callback({ outside, sourceRoot });
  } finally {
    await rm(base, { recursive: true, force: true });
  }
}

function refusedOutside(error) {
  assert.doesNotMatch(String(error.message), /SECRET/u);
  assert.equal(error.code, "vibe64_path_outside_root");
  return true;
}

test("managed app identities behind a link out of the source are not read", async () => {
  await withSource(async ({ outside, sourceRoot }) => {
    await mkdir(path.join(sourceRoot, ".vibe64"));
    await symlink(path.join(outside, "preview-identities.json"), path.join(sourceRoot, ".vibe64", "preview-identities.json"));
    const read = readPreviewApplicationIdentities({ sourceRoot });
    await assert.rejects(read.then((state) => assert.fail(`read ${JSON.stringify(state)}`)), refusedOutside);
  });
});

test("managed app identities in a folder linked out of the source are not read", async () => {
  await withSource(async ({ outside, sourceRoot }) => {
    await symlink(outside, path.join(sourceRoot, ".vibe64"));
    const read = readPreviewApplicationIdentities({ sourceRoot });
    await assert.rejects(read.then((state) => assert.fail(`read ${JSON.stringify(state)}`)), refusedOutside);
  });
});

test("managed app identities in the source still read, and none is none", async () => {
  await withSource(async ({ sourceRoot }) => {
    assert.deepEqual((await readPreviewApplicationIdentities({ sourceRoot })).identities, []);
    await mkdir(path.join(sourceRoot, ".vibe64"));
    await writeFile(path.join(sourceRoot, ".vibe64", "preview-identities.json"), "{");
    assert.match((await readPreviewApplicationIdentities({ sourceRoot })).fileProblem, /not valid JSON/u);
  });
});

// 24 Dec 2026, security pass: the save wrote through a `.vibe64` the session had linked to another folder the editor
// can write (another project's source), changing that project's identities.
const IDENTITIES = [{ name: "Admin", type: "email", value: "someone@example.com" }];

test("managed app identities are never saved through a folder linked out of the source", async () => {
  await withSource(async ({ outside, sourceRoot }) => {
    await symlink(outside, path.join(sourceRoot, ".vibe64"));
    await assert.rejects(savePreviewApplicationIdentities({ identities: IDENTITIES, sourceRoot }),
      (error) => error.code === "vibe64_path_outside_root");
    assert.equal(await readFile(path.join(outside, "preview-identities.json"), "utf8"), "SECRET editor token, not JSON");
  });
});

test("a link in the saved file's place is replaced, never written through, and a save in the source still writes", async () => {
  await withSource(async ({ outside, sourceRoot }) => {
    await mkdir(path.join(sourceRoot, ".vibe64"));
    const file = path.join(sourceRoot, ".vibe64", "preview-identities.json");
    await symlink(path.join(outside, "preview-identities.json"), file);
    await savePreviewApplicationIdentities({ identities: IDENTITIES, sourceRoot });
    assert.equal(await readFile(path.join(outside, "preview-identities.json"), "utf8"), "SECRET editor token, not JSON");
    assert.equal((await lstat(file)).isFile(), true);
    assert.deepEqual((await readPreviewApplicationIdentities({ sourceRoot })).identities.map((identity) => identity.value),
      ["someone@example.com"]);
  });
});
