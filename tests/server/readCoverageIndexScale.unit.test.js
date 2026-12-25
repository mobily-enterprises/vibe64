import assert from "node:assert/strict";
import { appendFile, mkdir, mkdtemp, open, readFile, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createReadCoverage } from "../../packages/vibe64-terminals/src/server/readCoverage/readCoverage.js";
import { fileLines, rangeHash } from "../../packages/vibe64-terminals/src/server/readCoverage/readCoverageReads.js";

// 23 Dec 2026: on a release whose index held every read inline, each query of a busy session parsed its whole index
// and wrote it back whenever the running turn's transcript had grown (about 1 s at 50,000 reads, 4 s at 200,000), so a
// Master pass's plan commands queued for minutes. A query costs what is new: a new read appends one line, the index it
// writes is as small at 40,000 stored reads as at 2,000, and a query with nothing new reads no stored read again.
const FILES = 20;

/** Claude Code's Read of a whole file, as its transcript records it. */
async function recordRead(main, source, name, id) {
  const file = path.join(source, name);
  const lines = fileLines(await readFile(file, "utf8"));
  await appendFile(main, JSON.stringify({ type: "assistant", cwd: source, timestamp: "2026-12-23T16:00:00.000Z",
    message: { role: "assistant", content: [{ type: "tool_use", id, name: "Read", input: { file_path: file } }] } }) + "\n");
  await appendFile(main, JSON.stringify({ type: "user", timestamp: "2026-12-23T16:00:01.000Z",
    toolUseResult: { type: "text", file: { filePath: file, content: lines.join("\n"), numLines: lines.length, startLine: 1, totalLines: lines.length } },
    message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, content: lines.map((line, index) => `${index + 1}\t${line}`).join("\n") }] } }) + "\n");
}

/** A session whose index, as the earlier release stored it (reads inline), holds `count` reads of its files. */
async function session(t, count) {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-coverage-scale-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const source = path.join(root, "source");
  await mkdir(path.join(source, "src"), { recursive: true });
  const text = "const a = 1;\nconst b = 2;\nconst c = 3;\n";
  for (let index = 0; index < FILES; index += 1) await writeFile(path.join(source, "src", `file${index}.js`), text);
  const main = path.join(root, "main.jsonl");
  await writeFile(main, JSON.stringify({ type: "user", message: { role: "user", content: "Read the source." } }) + "\n");
  const state = path.join(root, "state");
  await mkdir(state);
  const lines = fileLines(text);
  const hash = rangeHash(lines, 1, lines.length);
  const reads = Array.from({ length: count }, (_, index) => ({ transcript: main, engine: "claude", agent: "main",
    file: path.join(source, "src", `file${index % FILES}.js`), start: 1, end: 3, total: 3, hash, offset: 0, at: "2026-12-23T10:00:00.000Z" }));
  const { size, ino } = await stat(main);
  await writeFile(path.join(state, "index.json"), JSON.stringify({ schemaVersion: 2, transcripts: { [main]: { offset: size, ino, kind: "main" } },
    hooks: { offset: 0, ino: null, engines: [] }, reads }));
  const coverage = createReadCoverage({ sourceRoot: source, connectedRoots: [], transcripts: async () => ({ main: [main], helpers: [] }),
    stateDirectory: state, resolveTurn: async () => null });
  const full = async (files) => (await coverage.read({ files })).files.filter((file) => file.status === "full").map((file) => file.path);
  return { source, main, state, full };
}

const lineCount = async (file) => (await readFile(file, "utf8")).split("\n").length - 1;

async function costs(t, count) {
  const s = await session(t, count);
  const index = path.join(s.state, "index.json");
  const reads = path.join(s.state, "reads.jsonl");
  // The first query takes the earlier release's index as it is, its reads written to the reads file once.
  assert.equal((await s.full(["src/**"])).length, FILES);
  assert.equal(await lineCount(reads), count);
  // A new read: one line appended, and the index written small.
  await writeFile(path.join(s.source, "src", "new.js"), "export const n = 1;\n");
  await recordRead(s.main, s.source, "src/new.js", "toolu_new");
  assert.deepEqual(await s.full(["src/new.js"]), ["src/new.js"]);
  const appended = await lineCount(reads) - count;
  const indexBytes = (await stat(index)).size;
  // Nothing new (the running turn's transcript grew with a text line): no stored read is read again. The reads file is
  // made unreadable in place, its size and inode kept: a query that parsed it would lose every stored read.
  await appendFile(s.main, JSON.stringify({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "Next." }] } }) + "\n");
  const before = await readFile(reads);
  const handle = await open(reads, "r+");
  await handle.write(Buffer.alloc(before.length, "#"), 0, before.length, 0);
  await handle.close();
  assert.equal((await s.full(["src/**"])).length, FILES + 1);
  assert.equal(await readFile(reads, "utf8"), "#".repeat(before.length), "a query that found no read writes no read");
  return { appended, indexBytes };
}

test("a query costs what is new: at 40,000 stored reads as at 2,000, a new read appends one line and writes a small index", async (t) => {
  const small = await costs(t, 2_000);
  const large = await costs(t, 40_000);
  assert.deepEqual([small.appended, large.appended], [1, 1]);
  // The index holds the cursors and counts only: the larger history adds a digit to its counts, nothing more.
  assert.ok(large.indexBytes - small.indexBytes < 16, `index of ${small.indexBytes} and ${large.indexBytes} bytes`);
  assert.ok(large.indexBytes < 4096, `index of ${large.indexBytes} bytes`);
});
