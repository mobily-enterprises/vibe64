import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

// A browser spec writes its screenshots and other files where Playwright keeps them for that test,
// testInfo.outputPath(...), never to a fixed name in the machine's temporary folder. Specs once saved screenshots as
// /tmp/integration-chat-<width>.png and the like on every run: a passing run left them behind, and two runs on one
// test machine (browser shards, or two sessions) wrote over each other's. This reads every browser spec and its
// support files and refuses a text that starts with /tmp/ or /var/tmp/, except the one place specs only name.
const REPO_ROOT = fileURLToPath(new URL("../..", import.meta.url));
const BROWSER_TESTS = path.join(REPO_ROOT, "tests", "e2e");
const SOURCE_FILE = /\.(?:c?js|mjs|ts)$/u;
const FIXED_TEMPORARY_PATH = /[`"'](?:\/var)?\/tmp\/(?!vibe64-attachments\/)/u;
// /tmp/vibe64-attachments/ is where the editor keeps a message's uploads: mocked upload replies quote it as the
// server's answer, and no spec writes there.

async function sourceFiles(folder) {
  const entries = await readdir(folder, { withFileTypes: true }).catch((error) => {
    if (error.code === "ENOENT") return [];
    throw error;
  });
  const files = [];
  for (const entry of entries) {
    const entryPath = path.join(folder, entry.name);
    if (entry.isDirectory() && entry.name !== "node_modules") files.push(...await sourceFiles(entryPath));
    if (entry.isFile() && SOURCE_FILE.test(entry.name)) files.push(entryPath);
  }
  return files;
}

test("browser specs write their files through testInfo.outputPath, never to a fixed temporary path", async () => {
  const files = await sourceFiles(BROWSER_TESTS);
  assert.ok(files.length > 0, "the scan finds the browser specs");
  const found = [];
  for (const file of files) {
    const relative = path.relative(REPO_ROOT, file).split(path.sep).join("/");
    (await readFile(file, "utf8")).split("\n").forEach((line, index) => {
      if (FIXED_TEMPORARY_PATH.test(line)) found.push(`${relative}:${index + 1}`);
    });
  }
  assert.deepEqual(found, [], "a fixed temporary path outlives a passing run and is shared by every run on the " +
    "machine; write it to testInfo.outputPath(...), which Playwright keeps per test");
});
