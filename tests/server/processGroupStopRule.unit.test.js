import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

// A test stops a process group it started through one helper, stopProcessGroup (tests/fixtures/processGroupMembers.js):
// SIGTERM to the group, then SIGKILL to what of it still runs after the grace time, the leader exited or not. Stops
// written in place once timed their SIGKILL from SIGTERM and dropped it (clearTimeout, or a timer left unref'd) as soon
// as the leader exited, so a member that ignored SIGTERM outlived the test. This reads every test file and refuses a
// timed group SIGKILL anywhere else, so a new stop written that way fails here.
const TESTS_ROOT = fileURLToPath(new URL("..", import.meta.url));
const SKIPPED_FOLDERS = new Set(["node_modules", "test-results"]);
const SOURCE_FILE = /\.(?:c?js|mjs|ts)$/u;
const TIMED_GROUP_KILL = /setTimeout\([^\n]*process\.kill\(\s*-[^\n]*SIGKILL/u;
const ALLOWED = Object.freeze({
  "fixtures/processGroupMembers.js": "the helper itself"
});

async function testFiles(folder) {
  const files = [];
  for (const entry of await readdir(folder, { withFileTypes: true })) {
    const entryPath = path.join(folder, entry.name);
    if (entry.isDirectory() && !SKIPPED_FOLDERS.has(entry.name)) files.push(...await testFiles(entryPath));
    if (entry.isFile() && SOURCE_FILE.test(entry.name)) files.push(entryPath);
  }
  return files;
}

test("only stopProcessGroup times a SIGKILL to a test's process group", async () => {
  const self = path.relative(TESTS_ROOT, fileURLToPath(import.meta.url)).split(path.sep).join("/");
  const found = [];
  for (const file of await testFiles(TESTS_ROOT)) {
    const relative = path.relative(TESTS_ROOT, file).split(path.sep).join("/");
    if (relative === self || ALLOWED[relative]) continue;
    const lines = (await readFile(file, "utf8")).split("\n");
    lines.forEach((line, index) => {
      if (TIMED_GROUP_KILL.test(line)) found.push(`tests/${relative}:${index + 1}: ${line.trim()}`);
    });
  }
  assert.deepEqual(found, [], "stop a process group with stopProcessGroup (tests/fixtures/processGroupMembers.js)");
});
