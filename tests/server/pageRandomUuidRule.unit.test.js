import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

// Browsers offer crypto.randomUUID only on secure pages (https or localhost). The editor opened over plain HTTP on
// another machine has none, and every page that took an id from it directly threw as it started: the project watch
// (useVibe64ProjectWatch.js) left the project and session pages without their live changes. Browser code takes a
// random UUID only through pageRandomUUID (packages/vibe64-core/src/shared/pageRandomUUID.js), which falls back to
// crypto.getRandomValues, on every page. This reads every browser source (the app's src/ and each package's client
// and shared code) and refuses a direct crypto.randomUUID call anywhere else.
const REPO_ROOT = fileURLToPath(new URL("../..", import.meta.url));
const OWNER = "packages/vibe64-core/src/shared/pageRandomUUID.js";
const SOURCE_FILE = /\.(?:c?js|mjs|vue)$/u;
const DIRECT_CALL = /\bcrypto\s*\.\s*randomUUID\s*\(/u;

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

async function browserSourceFolders() {
  const packages = await readdir(path.join(REPO_ROOT, "packages"), { withFileTypes: true });
  return [
    path.join(REPO_ROOT, "src"),
    ...packages.filter((entry) => entry.isDirectory()).flatMap((entry) => ["client", "shared"]
      .map((side) => path.join(REPO_ROOT, "packages", entry.name, "src", side)))
  ];
}

test("browser code takes a random UUID only through pageRandomUUID, which works on plain HTTP pages", async () => {
  const found = [];
  for (const folder of await browserSourceFolders()) {
    for (const file of await sourceFiles(folder)) {
      const relative = path.relative(REPO_ROOT, file).split(path.sep).join("/");
      if (relative === OWNER) continue;
      (await readFile(file, "utf8")).split("\n").forEach((line, index) => {
        if (DIRECT_CALL.test(line)) found.push(`${relative}:${index + 1}`);
      });
    }
  }
  assert.deepEqual(found, [], `crypto.randomUUID throws on a page served over plain HTTP to another machine; use ` +
    `pageRandomUUID from @local/vibe64-core/shared/pageRandomUUID`);
});
