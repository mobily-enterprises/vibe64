import assert from "node:assert/strict";
import { globSync, readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { serverTestFiles } from "../../tooling/run-server-tests.mjs";
import { CLIENT_TEST_FILE } from "../../tooling/run-targeted-client-tests.mjs";

// The runners name their test folders and file patterns themselves. These rules fail when a test file would be left out of
// a whole run, or could not be run alone, so a new folder or file name is never silently skipped or refused.
const root = fileURLToPath(new URL("../../", import.meta.url));
// Fixture projects carry test files of their own, which are data here.
const outsideFixtures = (file) => !file.startsWith("tests/fixtures/");
const found = (pattern) => globSync(pattern, { cwd: root }).map((file) => file.split(path.sep).join("/")).filter(outsideFixtures).sort();

test("every server test file under tests/ is one the whole server run takes", () => {
  const taken = new Set(serverTestFiles([], { cwd: root }));
  assert.ok(taken.size > 100, "the whole run names the server test files");
  assert.deepEqual(found("tests/**/*.test.js").filter((file) => !taken.has(file)), []);
});

test("the targeted client runner takes every client test file the suite's config includes, and the config includes every one", () => {
  const config = readFileSync(path.join(root, "vite.config.mjs"), "utf8");
  const [, declared] = config.match(/\binclude:\s*\[\s*("tests\/[^"]+")\s*\]/u) || [];
  assert.equal(declared, JSON.stringify("tests/client/**/*.vitest.js"), "the client suite's include pattern");
  const included = found(JSON.parse(declared));
  assert.ok(included.length > 100, "the config includes the client test files");
  assert.deepEqual(included.filter((file) => !CLIENT_TEST_FILE.test(file)), [], "client test files test:client:file would refuse");
  assert.deepEqual(found("tests/**/*.vitest.js").filter((file) => !included.includes(file)), [], "vitest files the client suite leaves out");
});
