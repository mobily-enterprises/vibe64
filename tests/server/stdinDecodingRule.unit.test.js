import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

// A process reading its standard input gets it in pipe reads whose edges fall anywhere, inside a character of several
// bytes too. Decoding each read on its own (`text += chunk` on a Buffer) turns such a character into replacement
// characters: the session work child once did so with the commit messages, paths and file names it was sent. This reads
// every program and refuses a reader of `process.stdin` that neither sets its encoding (Node then decodes across reads)
// nor joins its bytes before decoding them (`Buffer.concat`), or hands it to a reader that does.
const REPO_ROOT = fileURLToPath(new URL("../..", import.meta.url));
const PROGRAM_FOLDERS = Object.freeze(["bin", "packages", "server", "src", "tooling"]);
const SKIPPED_FOLDERS = new Set([".git", "dist", "node_modules"]);
const SOURCE_FILE = /\.(?:c?js|mjs|ts)$/u;
const READS_STDIN = /of process\.stdin\)|process\.stdin\.on\(\s*["']data/u;
const DECODES_WHOLE = /process\.stdin\.setEncoding\(|Buffer\.concat\(/u;
// A reader allowed here still decodes each pipe read on its own: each entry says why it is not fixed yet, and goes
// once it is (the rule fails while an entry names a reader that decodes its input whole).
const ALLOWED = Object.freeze({
  // `vibe64-helper plan` decodes each read of its JSON input on its own, so a character split across two reads reaches
  // the plan as replacement characters. Its owner keeps this file to itself while rewriting it: the fix,
  // `process.stdin.setEncoding('utf8');` before its read loop, waits for that owner, and this entry goes with it.
  "packages/vibe64-terminals/src/server/agentPlanCommand.js": "its fix waits for the file's owner, who is rewriting it"
});

async function programFiles(folder) {
  const entries = await readdir(folder, { withFileTypes: true }).catch((error) => {
    if (error.code === "ENOENT") return [];
    throw error;
  });
  const files = [];
  for (const entry of entries) {
    const entryPath = path.join(folder, entry.name);
    if (entry.isDirectory() && !SKIPPED_FOLDERS.has(entry.name)) files.push(...await programFiles(entryPath));
    // Programs in a bin folder have no extension.
    if (entry.isFile() && (SOURCE_FILE.test(entry.name) || path.basename(folder) === "bin")) files.push(entryPath);
  }
  return files;
}

test("every reader of standard input decodes it whole, never one pipe read at a time", async () => {
  const readers = [];
  for (const folder of PROGRAM_FOLDERS) {
    for (const file of await programFiles(path.join(REPO_ROOT, folder))) {
      const text = await readFile(file, "utf8");
      if (READS_STDIN.test(text)) readers.push({ decodesWhole: DECODES_WHOLE.test(text), file: path.relative(REPO_ROOT, file).split(path.sep).join("/") });
    }
  }
  assert.ok(readers.some(({ file }) => file === "packages/vibe64-execution/src/server/gitTurnCheckpointCommand.js"), "the scan finds the readers");
  assert.deepEqual(readers.filter(({ decodesWhole, file }) => !decodesWhole && !ALLOWED[file]).map(({ file }) => file), []);
  assert.deepEqual(Object.keys(ALLOWED).filter((file) => !readers.some((reader) => reader.file === file && !reader.decodesWhole)), [],
    "an allowed reader that decodes its input whole now, or reads none, leaves ALLOWED");
});
