import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { createSchema } from "@jskit-ai/kernel/shared/validators";

// An array's length is bounded by minItems and maxItems. The validator's minLength and maxLength check strings alone, so
// on an array they bound nothing: Colleague's summary took 7 citations past its "maxLength: 6", and Training's answers,
// topics and results lists declared bounds no request or result was held to (23 Dec 2026). This reads every source file
// and refuses minLength or maxLength among an array definition's own keys, so a new one fails here.
const REPO_ROOT = fileURLToPath(new URL("../..", import.meta.url));
const SOURCE_FOLDERS = Object.freeze(["bin", "packages", "server", "src", "tooling"]);
const SKIPPED_FOLDERS = new Set([".git", "dist", "node_modules"]);
const SOURCE_FILE = /\.(?:c?js|mjs|ts|vue)$/u;
const ARRAY_TYPE = /\btype:\s*["']array["']/gu;
const OPENERS = Object.freeze({ "{": "}", "[": "]", "(": ")" });
const CLOSERS = new Set(Object.values(OPENERS));

async function sourceFiles(folder) {
  const entries = await readdir(folder, { withFileTypes: true }).catch((error) => {
    if (error.code === "ENOENT") return [];
    throw error;
  });
  const files = [];
  for (const entry of entries) {
    const entryPath = path.join(folder, entry.name);
    if (entry.isDirectory() && !SKIPPED_FOLDERS.has(entry.name)) files.push(...await sourceFiles(entryPath));
    if (entry.isFile() && SOURCE_FILE.test(entry.name)) files.push(entryPath);
  }
  return files;
}

/** The object literal around index: its own keys' text, with every nested literal left out. */
function ownText(text, index) {
  let depth = 0;
  let start = index;
  for (; start >= 0; start -= 1) {
    if (CLOSERS.has(text[start])) depth += 1;
    else if (OPENERS[text[start]]) {
      if (depth === 0) break;
      depth -= 1;
    }
  }
  if (text[start] !== "{") return "";
  let own = "";
  depth = 0;
  for (let at = start + 1; at < text.length; at += 1) {
    const character = text[at];
    if (OPENERS[character]) depth += 1;
    else if (CLOSERS.has(character)) {
      if (depth === 0) break;
      depth -= 1;
    } else if (depth === 0) own += character;
  }
  return own;
}

function stringBoundsOnArrays(text) {
  const found = [];
  for (const match of text.matchAll(ARRAY_TYPE)) {
    const keys = [...ownText(text, match.index).matchAll(/\b(minLength|maxLength)\s*:/gu)].map(([, key]) => key);
    if (keys.length) found.push({ line: text.slice(0, match.index).split("\n").length, keys });
  }
  return found;
}

test("the scan reads an array's own keys, on one line or several, and not its items'", () => {
  assert.deepEqual(stringBoundsOnArrays('const a = { type: "array", maxLength: 6, items: { type: "string", maxLength: 128 } };'),
    [{ line: 1, keys: ["maxLength"] }]);
  assert.deepEqual(stringBoundsOnArrays('topics: {\n  type: "array",\n  minLength: 1,\n  items: createSchema({ id: { maxLength: 9 } })\n}'),
    [{ line: 2, keys: ["minLength"] }]);
  assert.deepEqual(stringBoundsOnArrays('ids: { type: "array", maxItems: 50, items: { type: "string", minLength: 1, maxLength: 64 } }'), []);
});

test("an array's bound is maxItems, which the validator holds it to", () => {
  const citations = Array.from({ length: 7 }, (_, index) => `turn-${index}`);
  const counted = createSchema({ citations: { type: "array", required: true, maxItems: 6, items: { type: "string", maxLength: 128 } } });
  assert.match(JSON.stringify(counted.create({ citations }).errors.citations), /MAX_ITEMS/u);
  assert.deepEqual(counted.create({ citations: citations.slice(1) }).errors, {});
});

test("no array definition bounds its length with minLength or maxLength", async () => {
  const found = [];
  for (const folder of SOURCE_FOLDERS) {
    for (const file of await sourceFiles(path.join(REPO_ROOT, folder))) {
      const relative = path.relative(REPO_ROOT, file).split(path.sep).join("/");
      for (const { line, keys } of stringBoundsOnArrays(await readFile(file, "utf8"))) found.push(`${relative}:${line} ${keys.join(", ")}`);
    }
  }
  assert.deepEqual(found, [], "bound an array with minItems and maxItems");
});
