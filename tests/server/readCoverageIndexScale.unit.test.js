import assert from "node:assert/strict";
import fsPromises, { appendFile, mkdir, mkdtemp, open, readFile, rm, stat, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createReadCoverage } from "../../packages/vibe64-terminals/src/server/readCoverage/readCoverage.js";
import { fileLines, rangeHash } from "../../packages/vibe64-terminals/src/server/readCoverage/readCoverageReads.js";

// The bytes read from the indexes' reads files while `counted.on`, through the index's own fs/promises calls.
const counted = { on: false, bytes: 0 };
const isReadsFile = (file) => counted.on && typeof file === "string" && path.basename(file) === "reads.jsonl";
const { open: realOpen, readFile: realReadFile } = fsPromises;
fsPromises.open = async (file, ...rest) => {
  const handle = await realOpen(file, ...rest);
  if (!isReadsFile(file)) return handle;
  const read = handle.read.bind(handle);
  handle.read = async (...args) => {
    const result = await read(...args);
    counted.bytes += result.bytesRead;
    return result;
  };
  return handle;
};
fsPromises.readFile = async (file, ...rest) => {
  const result = await realReadFile(file, ...rest);
  if (isReadsFile(file)) counted.bytes += typeof result === "string" ? Buffer.byteLength(result) : result.length;
  return result;
};
syncBuiltinESMExports();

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

// 25 Dec 2026: the editor kept four sessions' indexes; with more busy sessions each tick of a fifth parsed its whole reads
// file again (up to 250,000 reads) and walked every stored read for the few files it asked about. A tick asks about the
// five files a pass's helper just read, and the index holds many other files' reads.
const TICKED = Array.from({ length: 5 }, (_, index) => `src/tick${index}.js`);
const TICKED_READS = 10;
const HASH = "a".repeat(64);

/** A session whose index (schema 3) holds `count` reads: TICKED_READS of each ticked file among other files' reads. */
async function storedSession(t, count) {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-coverage-busy-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const source = path.join(root, "source");
  const main = path.join(root, "main.jsonl");
  await writeFile(main, JSON.stringify({ type: "user", message: { role: "user", content: "Run the pass." } }) + "\n");
  const state = path.join(root, "state");
  await mkdir(state);
  const read = (name) => ({ transcript: main, engine: "claude", agent: "helper", file: path.join(source, name), start: 1, end: 3,
    total: 3, hash: HASH, offset: 0, at: "2026-12-25T10:00:00.000Z" });
  const every = Math.floor(count / (TICKED.length * TICKED_READS));
  const lines = Array.from({ length: count }, (_, index) => JSON.stringify(index % every === 0 && index / every < TICKED.length * TICKED_READS
    ? read(TICKED[(index / every) % TICKED.length]) : read(`src/other/file${index % 2_000}.js`)) + "\n");
  const readsFile = path.join(state, "reads.jsonl");
  await writeFile(readsFile, lines.join(""));
  const { size, ino } = await stat(main);
  const writeState = (reads) => writeFile(path.join(state, "index.json"), JSON.stringify({ schemaVersion: 3,
    transcripts: { [main]: { offset: size, ino, kind: "main" } }, hooks: { offset: 0, ino: null, engines: [] }, reads, appended: reads }));
  await writeState(count);
  const coverage = createReadCoverage({ sourceRoot: source, connectedRoots: [], transcripts: async () => ({ main: [main], helpers: [] }),
    stateDirectory: state, resolveTurn: async () => null });
  return { read, readsFile, writeState, bytes: (await stat(readsFile)).size, tick: async () => (await coverage.readsOf({ files: TICKED })).files };
}

test("six busy sessions ticked in turn: the second round reads no stored read again, and another writer's appended read alone", async (t) => {
  const sessions = [];
  for (let index = 0; index < 6; index += 1) sessions.push(await storedSession(t, 40_000));
  const round = async () => {
    counted.bytes = 0;
    counted.on = true;
    try {
      for (const session of sessions) {
        const files = await session.tick();
        assert.deepEqual(TICKED.map((name) => files.get(name)?.length), TICKED.map(() => TICKED_READS));
      }
    } finally {
      counted.on = false;
    }
    return counted.bytes;
  };
  const stored = sessions.reduce((sum, session) => sum + session.bytes, 0);
  assert.equal(await round(), stored, "the first round reads each session's reads once");
  assert.equal(await round(), 0, "the second round reads none again");
  // Another writer appends a read to the first session's reads file and writes its index: only that line is read.
  const [first] = sessions;
  const line = JSON.stringify(first.read(TICKED[0])) + "\n";
  await appendFile(first.readsFile, line);
  await first.writeState(40_001);
  counted.bytes = 0;
  counted.on = true;
  try {
    assert.equal((await first.tick()).get(TICKED[0]).length, TICKED_READS + 1);
  } finally {
    counted.on = false;
  }
  assert.equal(counted.bytes, Buffer.byteLength(line));
});

/** How many Map and Set lookups an operation makes: the work that walked every stored read made three for each. */
async function lookups(operation) {
  let count = 0;
  const originals = [[Map.prototype, "get"], [Map.prototype, "has"], [Set.prototype, "has"]].map(([owner, name]) => [owner, name, owner[name]]);
  for (const [owner, name, original] of originals) {
    owner[name] = function counting(...args) {
      count += 1;
      return original.apply(this, args);
    };
  }
  try {
    await operation();
  } finally {
    for (const [owner, name, original] of originals) owner[name] = original;
  }
  return count;
}

test("a tick of five files looks at the same at 4,000 stored reads as at 40,000", async (t) => {
  const counts = [];
  for (const size of [4_000, 40_000]) {
    const session = await storedSession(t, size);
    await session.tick();
    counts.push(await lookups(async () => {
      const files = await session.tick();
      assert.deepEqual(TICKED.map((name) => files.get(name)?.length), TICKED.map(() => TICKED_READS));
    }));
  }
  const [small, large] = counts;
  assert.ok(large - small < 50 && large < 1_000, `lookups at 4,000 and 40,000 stored reads: ${small} and ${large}`);
});
