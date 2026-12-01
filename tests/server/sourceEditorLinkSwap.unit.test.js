import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { sourceEditorFilePolicy } from "../../packages/vibe64-source-editor/src/server/filePolicy.js";
import {
  downloadSessionFile,
  readSourceEditorFile,
  saveSourceEditorFile,
  sourceEditorDirectoryPage
} from "../../packages/vibe64-source-editor/src/server/sourceFiles.js";
import { swapFolderForLinkAfterCheck } from "./linkSwap.js";

// The source editor (and every Files area, which reads through it) checks a
// path for links segment by segment, then opens it. A session that swaps a
// checked folder for a link between the two must not steer the editor's read
// to a file outside the session's source: the editor-private state, or another
// project. The swap lands exactly after the check (linkSwap.js).
async function withSource(callback) {
  const base = await mkdtemp(path.join(tmpdir(), "vibe64-editor-swap-"));
  try {
    const sourceRoot = path.join(base, "source");
    const outside = path.join(base, "editor-private");
    await mkdir(path.join(sourceRoot, "src"), { recursive: true });
    await mkdir(outside);
    await writeFile(path.join(sourceRoot, "src", "app.js"), "export const inside = true;\n");
    await writeFile(path.join(outside, "app.js"), "SECRET editor key\n");
    return await callback({ context: { policy: sourceEditorFilePolicy(), sourceRoot }, outside, sourceRoot });
  } finally {
    await rm(base, { recursive: true, force: true });
  }
}

function refusedWithoutTheSecret(error) {
  assert.doesNotMatch(String(error?.message), /SECRET/u);
  assert.ok(["vibe64_path_link", "vibe64_source_editor_symlink", "vibe64_source_editor_file_changed"].includes(error.code), error.code);
  return true;
}

test("a source folder swapped for a link after the check does not steer a file read outside the source", async (t) => {
  await withSource(async ({ context, outside, sourceRoot }) => {
    const swapped = swapFolderForLinkAfterCheck(t, {
      trigger: path.join(sourceRoot, "src", "app.js"),
      folder: path.join(sourceRoot, "src"),
      target: outside
    });
    const read = readSourceEditorFile(context, "src/app.js");
    await assert.rejects(read.then((file) => assert.fail(`read ${JSON.stringify(file.text)}`)), refusedWithoutTheSecret);
    assert.equal(swapped(), true);
  });
});

test("a source folder swapped for a link after the check does not steer a save's read outside the source", async (t) => {
  await withSource(async ({ context, outside, sourceRoot }) => {
    const swapped = swapFolderForLinkAfterCheck(t, {
      trigger: path.join(sourceRoot, "src", "app.js"),
      folder: path.join(sourceRoot, "src"),
      target: outside
    });
    // A save answers with the current hash when the base differs: it must not hash the outside file.
    const save = saveSourceEditorFile(context, { path: "src/app.js", baseHash: "0".repeat(64), text: "changed\n" });
    await assert.rejects(save.then((file) => assert.fail(`saved ${JSON.stringify(file)}`)), (error) => {
      assert.notEqual(error.code, "vibe64_source_editor_conflict", "the save read the file outside the source");
      return refusedWithoutTheSecret(error);
    });
    assert.equal(swapped(), true);
  });
});

test("a source folder swapped for a link after the check does not list a folder outside the source", async (t) => {
  await withSource(async ({ context, outside, sourceRoot }) => {
    await writeFile(path.join(outside, "editor.key"), "SECRET");
    const swapped = swapFolderForLinkAfterCheck(t, {
      trigger: path.join(sourceRoot, "src"),
      folder: path.join(sourceRoot, "src"),
      target: outside
    });
    const page = sourceEditorDirectoryPage(context, { path: "src" });
    await assert.rejects(page.then((listed) => assert.fail(`listed ${listed.children.map((child) => child.name)}`)), refusedWithoutTheSecret);
    assert.equal(swapped(), true);
  });
});

test("a source folder swapped for a link after the check does not hand out a file outside the source for download", async (t) => {
  await withSource(async ({ context, outside, sourceRoot }) => {
    const swapped = swapFolderForLinkAfterCheck(t, {
      trigger: path.join(sourceRoot, "src", "app.js"),
      folder: path.join(sourceRoot, "src"),
      target: outside
    });
    await assert.rejects(downloadSessionFile(context, "src/app.js").then(async ({ fileHandle }) => {
      const text = await fileHandle.readFile("utf8");
      await fileHandle.close();
      assert.fail(`downloaded ${JSON.stringify(text)}`);
    }), refusedWithoutTheSecret);
    assert.equal(swapped(), true);
  });
});

test("ordinary source files still read, save and list", async () => {
  await withSource(async ({ context }) => {
    const file = await readSourceEditorFile(context, "src/app.js");
    assert.equal(file.text, "export const inside = true;\n");
    const saved = await saveSourceEditorFile(context, { path: "src/app.js", baseHash: file.hash, text: "export const inside = 2;\n" });
    assert.equal(saved.path, "src/app.js");
    assert.equal((await readSourceEditorFile(context, "src/app.js")).text, "export const inside = 2;\n");
    const page = await sourceEditorDirectoryPage(context, { path: "src" });
    assert.deepEqual(page.children.map((child) => child.name), ["app.js"]);
  });
});
