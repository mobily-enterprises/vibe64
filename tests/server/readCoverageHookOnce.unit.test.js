import assert from "node:assert/strict";
import crypto from "node:crypto";
import fsPromises, { appendFile, mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import os from "node:os";
import path from "node:path";
import sqlite from "node:sqlite";
import test from "node:test";
import { createReadCoverage } from "../../packages/vibe64-terminals/src/server/readCoverage/readCoverage.js";
import { recordHookEvent } from "../../packages/vibe64-terminals/src/server/readCoverage/readCoverageHooks.js";
import { codexTranscripts } from "../../packages/vibe64-terminals/src/server/readCoverage/readCoverageReads.js";

// 25 Dec 2026: a busy session's helpers made the editor prove each read twice: its hook read and hashed the file as the
// tool ended, and the refresh that read the helper's transcript read and hashed it again (three hashes each time), and
// every refresh of a Codex session opened Codex's state database and ran its recursive query again. A read is proven
// once, a transcript is read in fixed chunks, and an unchanged database is opened once.

// What the readers do, through their own module calls: opens and whole-file reads of one file, the largest single read of
// another, SHA-256 updates of a megabyte or more, and Codex databases opened.
const watched = { file: null, opens: 0, transcript: null, largestRead: 0, hashes: 0, databases: 0 };
const { open: realOpen, readFile: realReadFile } = fsPromises;
fsPromises.readFile = async (file, ...rest) => {
  if (file === watched.file) watched.opens += 1;
  return realReadFile(file, ...rest);
};
// The session's files are opened (coveragePlaces' bounded read of the opened file) or read whole: both count.
fsPromises.open = async (file, ...rest) => {
  if (file === watched.file) watched.opens += 1;
  const handle = await realOpen(file, ...rest);
  if (file !== watched.transcript) return handle;
  const read = handle.read.bind(handle);
  handle.read = async (...args) => {
    const result = await read(...args);
    watched.largestRead = Math.max(watched.largestRead, result.bytesRead);
    return result;
  };
  return handle;
};
const realCreateHash = crypto.createHash;
crypto.createHash = (...args) => {
  const hash = realCreateHash(...args);
  const update = hash.update.bind(hash);
  hash.update = (data, ...rest) => {
    if (data.length >= 1024 * 1024) watched.hashes += 1;
    return update(data, ...rest);
  };
  return hash;
};
syncBuiltinESMExports();
// A Codex database opened and queried: its class's own prepare, which every reader's query goes through (a builtin's
// class export cannot be swapped under a module that imported it by name).
const RealDatabase = sqlite.DatabaseSync;
const realPrepare = RealDatabase.prototype.prepare;
RealDatabase.prototype.prepare = function counted(...args) {
  watched.databases += 1;
  return realPrepare.apply(this, args);
};

async function fixture(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-read-once-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const source = path.join(root, "source");
  await mkdir(source, { recursive: true });
  const main = path.join(root, "claude", "conversation.jsonl");
  const helper = path.join(root, "claude", "conversation", "subagents", "agent-h1.jsonl");
  await mkdir(path.dirname(helper), { recursive: true });
  await writeFile(main, `${JSON.stringify({ type: "user", message: { role: "user", content: "Review it." } })}\n`);
  await writeFile(helper, `${JSON.stringify({ type: "user", isSidechain: true, message: { role: "user", content: "Read big.js." } })}\n`);
  const state = path.join(root, "state");
  const coverage = createReadCoverage({ sourceRoot: source, connectedRoots: [], transcripts: async () => ({ main: [main], helpers: [helper] }),
    stateDirectory: state, resolveTurn: async () => null });
  return { root, source, main, helper, state, coverage };
}

const numberedLines = (lines) => lines.map((line, index) => `${index + 1}\t${line}`).join("\n");

test("a helper's Read of a 2 MB file, recorded by its hook, is opened and hashed once across the record and the refresh", async (t) => {
  const f = await fixture(t);
  const big = path.join(f.source, "big.js");
  const lines = Array.from({ length: 30_000 }, (_, index) => `export const line${index} = "${"x".repeat(48)}";`);
  const text = `${lines.join("\n")}\n`;
  assert.ok(text.length > 2 * 1024 * 1024);
  await writeFile(big, text);
  // A file the same helper read with no hook (history from before the hooks): its transcript still proves it.
  const small = path.join(f.source, "small.js");
  await writeFile(small, "export const small = 1;\n");
  watched.file = big;
  watched.opens = 0;
  watched.hashes = 0;
  const toolUse = (id, file) => appendFile(f.helper, `${JSON.stringify({ type: "assistant", isSidechain: true, cwd: f.source,
    message: { role: "assistant", content: [{ type: "tool_use", id, name: "Read", input: { file_path: file } }] } })}\n`);
  // A helper's transcript keeps only the numbered lines, the final newline shown as one more, empty, line.
  const toolResult = (id, fileLines) => appendFile(f.helper, `${JSON.stringify({ type: "user", isSidechain: true,
    message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, content: numberedLines([...fileLines, ""]) }] } })}\n`);
  await toolUse("toolu_big", big);
  // Claude Code's PostToolUse runs as the tool ends, before the result is written to the transcript.
  assert.equal(await recordHookEvent({ directory: f.state, sourceRoot: f.source, engine: "claude", event: {
    hook_event_name: "PostToolUse", tool_name: "Read", tool_use_id: "toolu_big", transcript_path: f.main, agent_id: "h1", cwd: f.source,
    tool_input: { file_path: big },
    tool_response: { type: "text", file: { filePath: big, content: text, numLines: lines.length + 1, startLine: 1, totalLines: lines.length + 1 } }
  } }), 1);
  await toolResult("toolu_big", lines);
  await toolUse("toolu_small", small);
  await toolResult("toolu_small", ["export const small = 1;"]);
  const { files } = await f.coverage.readsOf({ files: ["big.js", "small.js"] });
  assert.deepEqual(files.get("big.js").map(({ agent, transcript, start, end, total }) => ({ agent, transcript, start, end, total })),
    [{ agent: "helper", transcript: f.helper, start: 1, end: lines.length, total: lines.length }]);
  assert.deepEqual(files.get("small.js").map(({ agent, end }) => [agent, end]), [["helper", 1]]);
  assert.deepEqual({ opens: watched.opens, hashes: watched.hashes }, { opens: 1, hashes: 1 });
  watched.file = null;
});

test("a first scan reads a transcript in chunks of at most a megabyte, and finds the reads across the chunks' edges", async (t) => {
  const f = await fixture(t);
  await writeFile(path.join(f.source, "a.js"), "export const a = 1;\n");
  await writeFile(path.join(f.source, "b.js"), "export const b = 2;\n");
  let calls = 0;
  const readLines = (name, content) => {
    const id = `toolu_${++calls}`;
    const file = path.join(f.source, name);
    return [
      JSON.stringify({ type: "assistant", cwd: f.source, message: { role: "assistant", content: [{ type: "tool_use", id, name: "Read", input: { file_path: file } }] } }),
      JSON.stringify({ type: "user", toolUseResult: { type: "text", file: { filePath: file, content, numLines: 1, startLine: 1, totalLines: 1 } },
        message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, content: `1\t${content}` }] } })
    ].join("\n");
  };
  const text = (size) => JSON.stringify({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "y".repeat(size) }] } });
  // Replies up to just short of the first megabyte, so the first Read's lines cross its edge; then one reply longer than
  // a chunk, and the second Read after it.
  const lines = [];
  let bytes = 0;
  while (bytes < 1024 * 1024 - 300) {
    lines.push(text(997));
    bytes += lines.at(-1).length + 1;
  }
  lines.push(readLines("a.js", "export const a = 1;"), text(2_500_000), readLines("b.js", "export const b = 2;"));
  await appendFile(f.main, `${lines.join("\n")}\n`);
  watched.transcript = f.main;
  watched.largestRead = 0;
  const { files } = await f.coverage.readsOf({ files: ["a.js", "b.js"] });
  watched.transcript = null;
  assert.deepEqual([files.get("a.js")?.length, files.get("b.js")?.length], [1, 1]);
  assert.ok(watched.largestRead > 0 && watched.largestRead <= 1024 * 1024, `largest read of the transcript: ${watched.largestRead} bytes`);
});

test("ten refreshes of an unchanged Codex state database open and query it once, and a change is seen", async (t) => {
  // The rollouts sit in the Codex home's own sessions folder, the only place their paths are read from (codexRollout).
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), "vibe64-codex-once-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  const day = path.join(root, "sessions", "2026", "12", "25");
  await mkdir(day, { recursive: true });
  const [t1, t2, t3] = ["t1", "t2", "t3"].map((id) => path.join(day, `rollout-${id}.jsonl`));
  for (const rollout of [t1, t2, t3]) await writeFile(rollout, "");
  const file = path.join(root, "state_5.sqlite");
  const setup = new RealDatabase(file);
  setup.exec(`CREATE TABLE threads (id TEXT PRIMARY KEY, rollout_path TEXT);
    CREATE TABLE thread_spawn_edges (parent_thread_id TEXT, child_thread_id TEXT);
    INSERT INTO thread_spawn_edges VALUES ('t1', 't2');`);
  for (const [id, rollout] of [["t1", t1], ["t2", t2], ["t3", t3]]) setup.prepare("INSERT INTO threads VALUES (?, ?)").run(id, rollout);
  setup.close();
  watched.databases = 0;
  for (let index = 0; index < 10; index += 1) {
    assert.deepEqual(await codexTranscripts({ codexHome: root, threadId: "t1" }), { main: [t1], helpers: [t2] });
  }
  assert.equal(watched.databases, 1);
  // The thread spawns another helper: the database changed, and is read again.
  const change = new RealDatabase(file);
  change.exec("INSERT INTO thread_spawn_edges VALUES ('t2', 't3');");
  change.close();
  assert.deepEqual(await codexTranscripts({ codexHome: root, threadId: "t1" }), { main: [t1], helpers: [t2, t3] });
  assert.equal(watched.databases, 2);
});
