import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";

const ROOT = path.resolve(import.meta.dirname, "../..");
// The guidance public ships: its docs and usage guides, its own Genesis Stack and Program, and its examples.
const GUIDANCE_FOLDERS = ["docs", "genesis", "examples"];
// A Stack line's runtimes: a step's or a custom runner's `with` list, or Deployment's `- Runtimes:` line.
const RUNTIME_LIST = /(?:\bwith|- Runtimes:)((?:[ \t]+`[a-z0-9-]+`)+)/gu;

/** The Markdown files below `folder`, never inside an installed `node_modules` or a hidden folder. */
async function markdownFiles(folder) {
  const files = [];
  for (const entry of await readdir(path.join(ROOT, folder), { withFileTypes: true })) {
    const relative = path.join(folder, entry.name);
    if (entry.isDirectory() && entry.name !== "node_modules" && !entry.name.startsWith(".")) {
      files.push(...await markdownFiles(relative));
    } else if (entry.isFile() && entry.name.endsWith(".md")) {
      files.push(relative);
    }
  }
  return files;
}

test("guidance that declares a Node.js native build declares python beside cpp, since node-gyp runs Python to configure it", async () => {
  const offenders = [];
  let nativeBuilds = 0;
  for (const file of (await Promise.all(GUIDANCE_FOLDERS.map(markdownFiles))).flat()) {
    const lines = (await readFile(path.join(ROOT, file), "utf8")).split("\n");
    lines.forEach((line, index) => {
      for (const [, list] of line.matchAll(RUNTIME_LIST)) {
        const runtimes = [...list.matchAll(/`([a-z0-9-]+)`/gu)].map(([, runtime]) => runtime);
        if (!runtimes.includes("nodejs") || !runtimes.includes("cpp")) continue;
        nativeBuilds += 1;
        if (!runtimes.includes("python")) offenders.push(`${file}:${index + 1}: ${line.trim()}`);
      }
    });
  }
  // The pattern must still read the Stack's runtimes lists: genesis/stack.md itself declares Node.js native builds.
  assert.ok(nativeBuilds > 0, "the guidance's Node.js native build declarations are found (RUNTIME_LIST still matches the Stack's grammar)");
  assert.deepEqual(offenders, []);
});
