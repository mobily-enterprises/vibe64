import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

// A harness test's teardown that awaits closeAllForProject() and only then removes the harness's temporary folder
// skips the removal when the close is refused (an unconfirmed Stop or exit), leaving a vibe64-opencode-controller-*
// folder behind. closeControllerHarness (tests/fixtures/opencodeController.js) owns that teardown: it removes the
// folder however each close ends and rethrows the first refusal. This reads every test file and refuses the inline
// close-then-remove shape, so a new teardown cannot be written the old way.
const REPO_ROOT = fileURLToPath(new URL("../..", import.meta.url));
const SKIPPED_FOLDERS = new Set([".git", "dist", "node_modules"]);
const SOURCE_FILE = /\.(?:c?js|mjs|ts)$/u;
const CLOSE_THEN_REMOVE = /closeAllForProject\(\s*\)\s*;\s*(?:await\s+)?rm\(\s*[\w.]+\.root\b/gu;

async function sourceFiles(folder) {
  const files = [];
  for (const entry of await readdir(folder, { withFileTypes: true })) {
    const entryPath = path.join(folder, entry.name);
    if (entry.isDirectory() && !SKIPPED_FOLDERS.has(entry.name)) files.push(...await sourceFiles(entryPath));
    if (entry.isFile() && SOURCE_FILE.test(entry.name)) files.push(entryPath);
  }
  return files;
}

test("the shape it refuses is the one a teardown writes", () => {
  const inline = "t.after(async () => { await h.controller.closeAllForProject(); await rm(h.root, { recursive: true, force: true }); });";
  const spread = "t.after(async () => {\n    await provider.controller.closeAllForProject();\n    await rm(provider.root, { force: true });\n  });";
  for (const text of [inline, spread]) assert.equal([...text.matchAll(CLOSE_THEN_REMOVE)].length, 1, text);
  assert.equal([..."t.after(() => closeControllerHarness(h));".matchAll(CLOSE_THEN_REMOVE)].length, 0);
});

test("every harness teardown removes its folder through closeControllerHarness", async () => {
  const self = fileURLToPath(import.meta.url);
  const found = [];
  for (const file of await sourceFiles(path.join(REPO_ROOT, "tests"))) {
    if (file === self) continue; // its own examples of the shape
    const text = await readFile(file, "utf8");
    for (const match of text.matchAll(CLOSE_THEN_REMOVE)) {
      found.push(`${path.relative(REPO_ROOT, file).split(path.sep).join("/")}:${text.slice(0, match.index).split("\n").length}`);
    }
  }
  assert.deepEqual(found, [], "close and remove through closeControllerHarness, which removes the folder when a close is refused");
});
