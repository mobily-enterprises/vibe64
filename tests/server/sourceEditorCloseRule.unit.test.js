import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

// The source editor's close is async (packages/vibe64-source-editor/src/server/service.js): it waits for its explanations,
// which own their temporary folder, and its search index to close. A test that removed its folders after calling close
// without awaiting it raced that shutdown, so a late write could fail the removal (ENOTEMPTY) and a refused close went
// unreported. This reads every test file that starts the source editor and refuses a close called as a statement of its
// own, neither awaited nor returned, so a new one fails here.
const REPO_ROOT = fileURLToPath(new URL("../..", import.meta.url));
const SKIPPED_FOLDERS = new Set(["node_modules", "test-results"]);
const TEST_FILE = /\.(?:c?js|mjs|ts)$/u;
// Its service, by its path or its package's export.
const STARTS_SOURCE_EDITOR = /vibe64-source-editor\/(?:src\/)?server\/service(?:\.js)?["']/u;
const UNAWAITED_CLOSE = /(?:^|[;{])\s*((?:[\w$]+\.)*(?:service|sourceEditor)\.close\(\));/gu;

async function testFiles(folder) {
  const files = [];
  for (const entry of await readdir(folder, { withFileTypes: true })) {
    const entryPath = path.join(folder, entry.name);
    if (entry.isDirectory() && !SKIPPED_FOLDERS.has(entry.name)) files.push(...await testFiles(entryPath));
    if (entry.isFile() && TEST_FILE.test(entry.name)) files.push(entryPath);
  }
  return files;
}

test("every test that starts the source editor awaits its close", async () => {
  const closes = [];
  let starters = 0;
  for (const file of await testFiles(path.join(REPO_ROOT, "tests"))) {
    const text = await readFile(file, "utf8");
    if (!STARTS_SOURCE_EDITOR.test(text)) continue;
    starters += 1;
    const relative = path.relative(REPO_ROOT, file).split(path.sep).join("/");
    text.split("\n").forEach((line, index) => {
      for (const match of line.matchAll(UNAWAITED_CLOSE)) closes.push({ file: relative, line: index + 1, text: match[1] });
    });
  }
  assert.ok(starters > 0, "the scan finds the tests that start the source editor");
  assert.deepEqual(closes, [], "each awaits the source editor's close before removing what it wrote");
});
