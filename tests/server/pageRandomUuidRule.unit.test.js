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
// Every way browser code reaches the platform's randomUUID: a member of crypto (called, passed on or read through
// optional chaining or brackets, over one line or several), or randomUUID named in an import of crypto or taken out of
// the global crypto by destructuring.
const DIRECT_USES = [
  /\bcrypto\s*\??\.\s*randomUUID\b/gu,
  /\bcrypto\s*(?:\?\.)?\s*\[\s*["'`]randomUUID["'`]\s*\]/gu,
  /\{[^{}]*\brandomUUID\b[^{}]*\}\s*(?:=\s*(?:(?:globalThis|window|self)\s*\.\s*)?crypto\b|from\s*["'](?:node:)?crypto["'])/gu
];

/** The 1-based lines of `text` where browser code takes a random UUID from the platform directly. */
function directRandomUuidLines(text) {
  const lines = new Set();
  for (const pattern of DIRECT_USES) {
    for (const match of text.matchAll(pattern)) lines.add(text.slice(0, match.index).split("\n").length);
  }
  return [...lines].sort((a, b) => a - b);
}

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
      for (const line of directRandomUuidLines(await readFile(file, "utf8"))) found.push(`${relative}:${line}`);
    }
  }
  assert.deepEqual(found, [], `crypto.randomUUID throws on a page served over plain HTTP to another machine; use ` +
    `pageRandomUUID from @local/vibe64-core/shared/pageRandomUUID`);
});

test("the rule sees each way around pageRandomUUID, and nothing else", () => {
  const bypasses = {
    call: "const id = crypto.randomUUID();",
    "global call": "const id = globalThis.crypto.randomUUID();",
    "optional chain": "const id = window.crypto?.randomUUID?.();",
    "split over lines": "const id = crypto\n  .randomUUID(\n  );",
    brackets: "const id = crypto[\"randomUUID\"]();",
    "named import": "import { randomUUID } from \"node:crypto\";",
    "aliased import": "import { randomUUID as uuid, webcrypto } from \"crypto\";",
    destructured: "const { randomUUID } = crypto;",
    "destructured from the window": "const { getRandomValues, randomUUID } = window.crypto;"
  };
  for (const [name, source] of Object.entries(bypasses)) {
    assert.deepEqual(directRandomUuidLines(`// before\n${source}`), [2], name);
  }
  assert.deepEqual(directRandomUuidLines("import { pageRandomUUID } from \"@local/vibe64-core/shared/pageRandomUUID\";\nconst id = pageRandomUUID();\nconst bytes = crypto.getRandomValues(new Uint8Array(16));"), []);
});
