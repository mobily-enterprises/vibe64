import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, open, realpath, rm, symlink, truncate, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import {
  codexTranscripts, scanTranscript, shellCommandsFrom
} from "../../packages/vibe64-terminals/src/server/readCoverage/readCoverageReads.js";

// 24 Dec 2026, security pass: a Codex thread's rollouts are where the state database in the session's Codex home says,
// and the session can write that database. A rollout path naming any other file got the editor to read it, whole and
// however large, as a transcript. Rollouts are read only from that Codex home's own sessions folder, and a transcript
// is read at most 64 MiB at a time.
const TRANSCRIPT_READ_MAX_BYTES = 64 * 1024 * 1024;

async function codexHomeFixture(t) {
  const base = await realpath(await mkdtemp(path.join(os.tmpdir(), "vibe64-codex-rollouts-")));
  t.after(() => rm(base, { recursive: true, force: true }));
  const home = path.join(base, "codex");
  const outside = path.join(base, "private");
  await mkdir(path.join(home, "sessions", "2026", "12", "24"), { recursive: true });
  await mkdir(outside);
  return { base, home, outside };
}

function writeThreads(home, threads, edges = []) {
  const database = new DatabaseSync(path.join(home, "state_5.sqlite"));
  try {
    database.exec("CREATE TABLE threads (id TEXT PRIMARY KEY, rollout_path TEXT); CREATE TABLE thread_spawn_edges (parent_thread_id TEXT, child_thread_id TEXT);");
    for (const [id, rolloutPath] of threads) database.prepare("INSERT INTO threads VALUES (?, ?)").run(id, rolloutPath);
    for (const [parent, child] of edges) database.prepare("INSERT INTO thread_spawn_edges VALUES (?, ?)").run(parent, child);
  } finally {
    database.close();
  }
}

test("a Codex rollout is read only from its Codex home's sessions folder, never a file the state database names elsewhere", async (t) => {
  const { home, outside } = await codexHomeFixture(t);
  const day = path.join(home, "sessions", "2026", "12", "24");
  const main = path.join(day, "rollout-main.jsonl");
  const helper = path.join(day, "rollout-helper.jsonl");
  await writeFile(main, "");
  await writeFile(helper, "");
  const secret = path.join(outside, "editor-secret.jsonl");
  await writeFile(secret, "{}\n");
  await symlink(secret, path.join(day, "rollout-link.jsonl"));
  await mkdir(path.join(outside, "folder"));
  await writeFile(path.join(outside, "folder", "rollout-through.jsonl"), "{}\n");
  await symlink(path.join(outside, "folder"), path.join(day, "linked-folder"));
  let fifo = "";
  try {
    fifo = path.join(day, "rollout-pipe.jsonl");
    execFileSync("mkfifo", [fifo]);
  } catch {
    fifo = "";
  }
  writeThreads(home, [
    ["main", main],
    ["helper", helper],
    ["outside", secret],
    ["climbs", path.join(home, "sessions", "..", "..", "private", "editor-secret.jsonl")],
    ["link", path.join(day, "rollout-link.jsonl")],
    ["through", path.join(day, "linked-folder", "rollout-through.jsonl")],
    ["relative", "sessions/2026/12/24/rollout-helper.jsonl"],
    ["home", path.join(home, "state.jsonl")],
    ...(fifo ? [["pipe", fifo]] : [])
  ], ["helper", "outside", "climbs", "link", "through", "relative", "home", "pipe"].map((child) => ["main", child]));
  await writeFile(path.join(home, "state.jsonl"), "{}\n");

  assert.deepEqual(await codexTranscripts({ codexHome: home, threadId: "main" }), { main: [main], helpers: [helper] });
});

test("a Codex home whose sessions folder is a link has no rollouts read", async (t) => {
  const { home, outside } = await codexHomeFixture(t);
  await rm(path.join(home, "sessions"), { recursive: true });
  await writeFile(path.join(outside, "rollout.jsonl"), "{}\n");
  await symlink(outside, path.join(home, "sessions"));
  writeThreads(home, [["main", path.join(home, "sessions", "rollout.jsonl")]]);

  assert.deepEqual(await codexTranscripts({ codexHome: home, threadId: "main" }), { main: [], helpers: [] });
});

test("a transcript is read at most its limit at a time, and a link in its place is not read", async (t) => {
  const { base, outside } = await codexHomeFixture(t);
  // Sparse: no disk is used, and no line ends in it.
  const large = path.join(base, "large.jsonl");
  await writeFile(large, "");
  await truncate(large, TRANSCRIPT_READ_MAX_BYTES * 3);
  const probe = await open(large);
  const FileHandle = Object.getPrototypeOf(probe);
  await probe.close();
  const { read, readFile } = FileHandle;
  let bytesRead = 0;
  FileHandle.read = async function countedRead(...args) {
    const result = await read.apply(this, args);
    bytesRead += result.bytesRead;
    return result;
  };
  FileHandle.readFile = async function countedReadFile(...args) {
    const result = await readFile.apply(this, args);
    bytesRead += Buffer.byteLength(result);
    return result;
  };
  try {
    const commands = await shellCommandsFrom(large, 0);
    assert.ok(bytesRead <= TRANSCRIPT_READ_MAX_BYTES, `read ${bytesRead} bytes`);
    assert.deepEqual(commands.commands, []);
    assert.equal(commands.end, TRANSCRIPT_READ_MAX_BYTES, "a read goes on past a line longer than it takes");
    bytesRead = 0;
    const state = {};
    await scanTranscript(large, state, () => {}, null);
    assert.ok(bytesRead <= TRANSCRIPT_READ_MAX_BYTES, `read ${bytesRead} bytes`);
    assert.equal(state.offset, TRANSCRIPT_READ_MAX_BYTES);
  } finally {
    Object.assign(FileHandle, { read, readFile });
  }

  const secret = path.join(outside, "secret.jsonl");
  await writeFile(secret, `${JSON.stringify({ payload: { type: "function_call", name: "exec_command", arguments: JSON.stringify({ cmd: "cat x" }) } })}\n`);
  const linked = path.join(base, "linked.jsonl");
  await symlink(secret, linked);
  assert.deepEqual(await shellCommandsFrom(linked, 0), { commands: [], from: 0, end: 0, ino: null });
  assert.equal((await shellCommandsFrom(secret, 0)).commands.length, 1, "the same file, named as itself, is read");
});
