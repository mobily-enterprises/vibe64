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
// A reader is any place a program takes its standard input in pieces: an `await` loop over it, or a "data" listener, on
// `process.stdin` or on a name it was given (`const input = process.stdin`). A `once` listener takes one piece, never a
// whole input, and a sentence of a comment that says "of process.stdin" is no loop.
const STDIN_ALIAS = /\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*process\.stdin\b/gu;
// The text after a reader in which its bytes must be joined before they are decoded.
const JOIN_LINES_AFTER = 40;
const JOIN_LINES_BEFORE = 10;

/**
 * The readers of standard input in a program's text, each with whether it decodes its input whole: the stream's encoding
 * is set before the read (Node then decodes across reads), or the reader's own lines (a few before it, the body after)
 * join its bytes with `Buffer.concat(` before decoding them. A `Buffer.concat(` or `setEncoding(` elsewhere in the file
 * (another stream, another function) proves nothing for a reader.
 * @param {string} text
 * @returns {Array<{ decodesWhole: boolean, line: number }>}
 */
function stdinReaders(text) {
  const names = ["process\\.stdin", ...[...text.matchAll(STDIN_ALIAS)].map((match) => match[1].replaceAll("$", "\\$"))];
  const stream = `(?:${names.join("|")})`;
  const reads = new RegExp(`\\bof\\s+${stream}\\s*\\)|\\b${stream}\\s*\\.\\s*(?:on|addListener)\\(\\s*["'\`]data["'\`]`, "gu");
  const sets = new RegExp(`\\b${stream}\\s*\\.\\s*setEncoding\\(`, "gu");
  const encodings = [...text.matchAll(sets)].map((match) => match.index);
  const lines = text.split("\n");
  const lineStarts = [0];
  for (const line of lines) lineStarts.push(lineStarts.at(-1) + line.length + 1);
  return [...text.matchAll(reads)].map((match) => {
    const line = lineStarts.findLastIndex((start) => start <= match.index);
    const around = lines.slice(Math.max(0, line - JOIN_LINES_BEFORE), line + JOIN_LINES_AFTER + 1).join("\n");
    return { decodesWhole: encodings.some((index) => index < match.index) || around.includes("Buffer.concat("), line: line + 1 };
  });
}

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
      const found = stdinReaders(await readFile(file, "utf8"));
      if (found.length > 0) readers.push({ decodesWhole: found.every((reader) => reader.decodesWhole), file: path.relative(REPO_ROOT, file).split(path.sep).join("/") });
    }
  }
  assert.ok(readers.some(({ file }) => file === "packages/vibe64-execution/src/server/gitTurnCheckpointCommand.js"), "the scan finds the readers");
  assert.deepEqual(readers.filter(({ decodesWhole, file }) => !decodesWhole && !ALLOWED[file]).map(({ file }) => file), []);
  assert.deepEqual(Object.keys(ALLOWED).filter((file) => !readers.some((reader) => reader.file === file && !reader.decodesWhole)), [],
    "an allowed reader that decodes its input whole now, or reads none, leaves ALLOWED");
});

test("the rule sees a reader through an alias and a 'data' listener, and counts only the joining or encoding that belongs to it", () => {
  const unrelated = `const body = Buffer.concat([Buffer.from("a")]);\n${"// filler\n".repeat(60)}`;
  const decoded = (text) => stdinReaders(text).map((reader) => reader.decodesWhole);
  // Decoded per read: a join or an encoding elsewhere in the file does not make it whole.
  assert.deepEqual(decoded(`${unrelated}let text = "";\nfor await (const chunk of process.stdin) text += chunk;\n`), [false]);
  assert.deepEqual(decoded(`const input = process.stdin;\n${unrelated}for await (const chunk of input) text += chunk;\n`), [false]);
  assert.deepEqual(decoded(`${unrelated}process.stdin.on('data', (chunk) => { text += chunk; });\n`), [false]);
  assert.deepEqual(decoded(`other.setEncoding("utf8");\nprocess.stdin.on("data", (chunk) => { text += chunk; });\n`), [false]);
  assert.deepEqual(decoded(`for await (const chunk of process.stdin) text += chunk;\nprocess.stdin.setEncoding("utf8");\n`), [false],
    "an encoding set after the read decodes nothing");
  // Decoded whole.
  assert.deepEqual(decoded(`process.stdin.setEncoding("utf8");\nfor await (const chunk of process.stdin) text += chunk;\n`), [true]);
  assert.deepEqual(decoded(`const input = process.stdin;\ninput.setEncoding("utf8");\nfor await (const chunk of input) text += chunk;\n`), [true]);
  assert.deepEqual(decoded(`const chunks = [];\nprocess.stdin.on("data", (chunk) => chunks.push(chunk));\nprocess.stdin.on("end", () => text = Buffer.concat(chunks).toString());\n`), [true]);
  // Not a reader of its pieces: a look at the first one, a comment, an interface over the stream.
  assert.deepEqual(decoded('process.stdin.once("data", (chunk) => done(chunk.length > 0));\n'), []);
  assert.deepEqual(decoded("// never of process.stdin: opening that makes a pipe non-blocking\n"), []);
  assert.deepEqual(decoded("if (process.stdin.isTTY) return;\nconst rl = createInterface({ input: process.stdin });\n"), []);
});
