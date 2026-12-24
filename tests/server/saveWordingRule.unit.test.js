import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

// Save saves the session's work to the project's main: it commits and pushes to GitHub. "Publish" and "deploy" are for
// placing code on a server (the owner, 23 Oct 2026: "the saving scripts (disk icon) say 'publishing' which is wrong").
// Save's stage ids `publishing`/`published` and its event kind `publish` stay internal (the client shows "pushing" and
// "pushed"); no text a person or the AI reads says Save publishes. This reads every source file, and the Program and
// docs that agents and Colleague read, and refuses such text.
const REPO_ROOT = fileURLToPath(new URL("../..", import.meta.url));
const SOURCE_FOLDERS = Object.freeze(["packages", "src", "genesis", "docs"]);
const SKIPPED_FOLDERS = new Set([".git", "dist", "node_modules"]);
const SOURCE_FILE = /\.(?:c?js|mjs|ts|vue|md)$/u;
const PUBLISHING_SAVE = /\bSave(?:'s)? (?:publish(?:es|ed|ing)?|publication)\b/giu;

async function sourceFiles(folder) {
  const entries = await readdir(folder, { withFileTypes: true }).catch((error) => {
    if (error.code === "ENOENT") return [];
    throw error;
  });
  const files = [];
  for (const entry of entries) {
    if (SKIPPED_FOLDERS.has(entry.name)) continue;
    const full = path.join(folder, entry.name);
    if (entry.isDirectory()) files.push(...await sourceFiles(full));
    else if (SOURCE_FILE.test(entry.name)) files.push(full);
  }
  return files;
}

test("no text a person or the AI reads says Save publishes: Save saves, and pushes to GitHub", async () => {
  const found = [];
  for (const folder of SOURCE_FOLDERS) {
    for (const file of await sourceFiles(path.join(REPO_ROOT, folder))) {
      const text = await readFile(file, "utf8");
      for (const match of text.matchAll(PUBLISHING_SAVE)) {
        const line = text.slice(0, match.index).split("\n").length;
        found.push(`${path.relative(REPO_ROOT, file)}:${line}: ${match[0]}`);
      }
    }
  }
  assert.deepEqual(found, [], "say what Save does: it saves the work to the project's main, pushing it to GitHub");
});
