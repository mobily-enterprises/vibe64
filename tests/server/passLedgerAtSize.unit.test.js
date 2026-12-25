// A pass's ledger at a real pass's size (24 Dec 2026): a large project's Review ledgered 6,123 files by hand, another
// project's Data pass 5,726, and plan commands of the deep run it replaces took 80 s and more at that size. Here a
// source of 6,303 files (6,300 to read, three left out) has its pass started, 20 helpers' transcripts read 300 files
// each in full, and 20 helpers, each a process of its own, tick their files at once, a batch of 50 at a time; halfway
// an editor starts again (a new process: new module instances, empty caches) and reads the ledger while the rest of
// the ticks land.
// Every tick lands once, the counts every process folds agree with no recount, and an editor just started answers a
// plan read, a refused complete, a plan write and a tick of 300 files each within twice its measured time: the work it
// took (its main thread's CPU time and its Git's, commandWork.js), never the time it waited for a CPU while the test
// machine ran other files.
// The reads are real transcripts' (Claude Code's Read results), indexed by read coverage once before the helpers tick, as
// the editor's earlier commands leave its index: the editor is the index's one writer, and the helpers' ticks here
// only read it, as their commands do once nothing new was read.
import assert from "node:assert/strict";
import { execFile, execFileSync, spawn } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import test, { after, before } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import { manageWorkPlan, planDirectory } from "../../packages/vibe64-terminals/src/server/assistantWorkPlan.js";
import { passLedgerFolder, readPassLedger } from "../../packages/vibe64-terminals/src/server/passLedger.js";
import { startPassLedger } from "../../packages/vibe64-terminals/src/server/passLedgerStart.js";
import { createReadCoverage } from "../../packages/vibe64-terminals/src/server/readCoverage/readCoverage.js";
import { timedWork } from "../fixtures/commandWork.js";
import { coverItems } from "../fixtures/planItemCoverage.js";

const WORKER = fileURLToPath(new URL("../fixtures/passLedgerAtSizeWorker.js", import.meta.url));
const TICKER = fileURLToPath(new URL("../fixtures/passLedgerTicker.js", import.meta.url));
const HELPERS = 20;
const PER_HELPER = 300;
// A helper's files are ticked after each batch it reads: six ticks each, three before the editor starts again.
const BATCH = 50;
const LINES = 8;
const PASS = "review";
const REQUEST = "Review the whole app.";
const SESSION_ID = "pass-at-size";
const LEFT_OUT = 3;
// Each command's bound, in ms of work (timedWork's workMs): twice its slowest time measured on 2-CPU test machines
// (checks 028ef538, 4318fcea and 5cb1c1ae, 24 Dec 2026, wall-clock times of the file run alone, so at least its work),
// each under the item's 2 s: the pass's start over 6,303 files 376 to 480 ms; the slowest of
// 120 helpers' ticks of 50 files, 20 at once, 479 to 616 ms; a just-started editor's first plan read 37 to 63 ms; then
// a plan read 3 to 6 ms, a refused complete 3 to 4 ms, a plan write (with the source's Git status) 148 to 213 ms, a
// tick of 300 files 72 to 99 ms. A time under 50 ms gets 100 ms: at that size a garbage collection or a busy
// neighbour on a shared machine moves it by tens of ms, and 100 ms still fails any command that goes back to reading
// the source or every transcript. Wall-clock times are printed beside them, never bounded: on a test machine running
// other files at once a 40 ms read took 156 and 197 ms waiting for a CPU (checks b515196d and d762c1ad).
const BOUNDS = Object.freeze({ start: 960, tickCall: 1240, coldRead: 130, read: 100, complete: 100, write: 430, tick: 200 });
const PLAN = (intro) => ["# Review", "", intro, "",
  ...Array.from({ length: 40 }, (_, index) => `- [x] ${index + 1}. Fix finding ${index + 1} of the review`), ""].join("\n");

const fileName = (helper, index) => `src/h${String(helper).padStart(2, "0")}/f${String(index).padStart(3, "0")}.js`;
const mainFile = (index) => `src/main/f${String(index).padStart(3, "0")}.js`;
const fileText = (name) => Array.from({ length: LINES }, (_, line) => `export const line${line} = ${JSON.stringify(`${name}:${line}`)};`).join("\n") + "\n";

/** Claude Code's Read of a whole file, as its transcript records it, at `at`. */
function readEntry(source, name, id, at) {
  const file = path.join(source, name);
  const lines = fileText(name).replace(/\n$/u, "").split("\n");
  return [
    { type: "assistant", timestamp: at, cwd: source, message: { role: "assistant", content: [{ type: "tool_use", id, name: "Read", input: { file_path: file } }] } },
    { type: "user", timestamp: at, toolUseResult: { type: "text", file: { filePath: file, content: lines.join("\n"), numLines: lines.length, startLine: 1, totalLines: lines.length } },
      message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, content: lines.map((line, index) => `${index + 1}\t${line}`).join("\n") }] } }
  ].map((entry) => JSON.stringify(entry) + "\n").join("");
}

// The workers started, stopped at the end whatever happened.
const children = new Set();

/** A worker process (passLedgerAtSizeWorker.js): its answers one line at a time, failing once it exits early. */
function startWorker(mode, setup) {
  const child = spawn(process.execPath, [WORKER, mode, JSON.stringify(setup)], { stdio: ["pipe", "pipe", "pipe"] });
  children.add(child);
  let stderr = "";
  child.stderr.on("data", (chunk) => { stderr += chunk; });
  const queued = [];
  const waiting = [];
  let ended = null;
  createInterface({ input: child.stdout }).on("line", (line) => waiting.length ? waiting.shift().resolve(line) : queued.push(line));
  const exited = new Promise((resolve) => child.once("close", (code) => {
    children.delete(child);
    ended = new Error(`The ${mode} worker exited ${code}: ${stderr}`);
    for (const waiter of waiting.splice(0)) waiter.reject(ended);
    resolve(code);
  }));
  const next = () => queued.length ? Promise.resolve(queued.shift())
    : ended ? Promise.reject(ended) : new Promise((resolve, reject) => waiting.push({ resolve, reject }));
  const send = (line) => child.stdin.write(`${line}\n`);
  return {
    next,
    send,
    /** Sends a line and answers the worker's JSON answer to it. */
    answer: async (line) => {
      send(line);
      return JSON.parse(await next());
    },
    end: async () => {
      child.stdin.end();
      assert.equal(await exited, 0, stderr);
    }
  };
}

let f;

before(async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-pass-at-size-"));
  const source = path.join(root, "sessions", "active", SESSION_ID, "source");
  const stateRoot = path.join(root, "state");
  const helperFiles = Array.from({ length: HELPERS }, (_, helper) => Array.from({ length: PER_HELPER }, (_, index) => fileName(helper, index)));
  const mainFiles = Array.from({ length: PER_HELPER }, (_, index) => mainFile(index));
  // The source is one commit written by one `git fast-import` and checked out, rather than 6,303 files written and
  // each hashed by `git add`: the same commit and working tree, in a fraction of the time.
  const blob = (text) => `data ${Buffer.byteLength(text)}\n${text}\n`;
  const files = [...helperFiles.flat(), ...mainFiles].map((name) => [name, fileText(name)]);
  files.push(["package-lock.json", "{}\n"], ["assets/logo.png", "PNG\0image\n"], ["src/empty.js", ""]);
  const commit = [`commit refs/heads/main\ncommitter Test <test@example.com> ${Math.floor(Date.now() / 1000)} +0000\n${blob("start")}`,
    ...files.map(([name, text]) => `M 100644 inline ${name}\n${blob(text)}`)].join("");
  await mkdir(source, { recursive: true });
  execFileSync("git", ["init", "-q", "-b", "main", source]);
  execFileSync("git", ["-C", source, "config", "gc.auto", "0"]);
  execFileSync("git", ["-C", source, "config", "maintenance.auto", "false"]);
  execFileSync("git", ["-C", source, "fast-import", "--quiet"], { input: commit, maxBuffer: 64 * 1024 * 1024 });
  execFileSync("git", ["-C", source, "reset", "-q", "--hard"]);

  const session = { sessionId: SESSION_ID, metadata: { source_path: source, source_path_authority: "managed_session_source", source_kind: "session_clone" } };
  const context = { session, runtime: { store: { paths: () => ({ sessionRoot: stateRoot, conversationsRoot: path.join(stateRoot, "conversations") }) } } };
  const { result: started, ms: startMs, workMs: startWorkMs } = await timedWork(() => startPassLedger(context, {
    pass: PASS, request: REQUEST, listPasses: async () => ({ passes: [{ id: PASS, runs: [{ request: REQUEST }] }] }), listTests: async () => ({ files: [] })
  }));

  // Each helper's transcript: its brief, then its 300 files read in full; the main chat's reads its own 300.
  const claude = path.join(root, "claude");
  const transcripts = {
    main: [path.join(claude, "main.jsonl")],
    helpers: helperFiles.map((_, helper) => path.join(claude, "subagents", `agent-${helper}.jsonl`)),
    unmeasured: []
  };
  await mkdir(path.join(claude, "subagents"), { recursive: true });
  const at = new Date().toISOString();
  const said = (content) => JSON.stringify({ type: "user", timestamp: at, message: { role: "user", content } }) + "\n";
  await writeFile(transcripts.main[0], said(REQUEST) + mainFiles.map((name, index) => readEntry(source, name, `toolu_main_${index}`, at)).join(""));
  await Promise.all(helperFiles.map((names, helper) => writeFile(transcripts.helpers[helper],
    said(`Reader ${helper}: read src/h${helper}/ in full.`) + names.map((name, index) => readEntry(source, name, `toolu_${helper}_${index}`, at)).join(""))));
  const coverageDirectory = path.join(stateRoot, "read-coverage");
  const indexed = performance.now();
  await createReadCoverage({ sourceRoot: source, connectedRoots: [], transcripts: async () => transcripts, stateDirectory: coverageDirectory, resolveTurn: async () => null })
    .readsOf({ files: [] });
  const indexMs = Math.round(performance.now() - indexed);

  await manageWorkPlan(context, { operation: "new", text: PLAN("The whole app, read through the pass's ledger.") }, "senior");
  await coverItems(context);
  f = { root, source, session, context, planFolder: planDirectory(context), started, startMs, startWorkMs, indexMs, helperFiles, mainFiles, transcripts,
    common: { session, source, stateRoot, transcripts, coverageDirectory, pass: PASS } };
});

after(async () => {
  for (const child of children) child.kill();
  if (f) await rm(f.root, { recursive: true, force: true, maxRetries: 5 });
});

// Its own time limit is twice its 5.1 s on a 2-CPU test machine (check 028ef538): 21 processes start and load the
// server's modules there.
test("20 helpers ticking at once and an editor restart midway lose no tick and need no recount", { timeout: 11_000 }, async (t) => {
  t.diagnostic(`CPUs ${os.availableParallelism()}; pass start over ${f.started.total} files ${f.startWorkMs} ms (${f.startMs} ms wall); coverage index of ` +
    `${HELPERS * PER_HELPER + PER_HELPER} reads ${f.indexMs} ms`);
  assert.deepEqual([f.started.total, f.started.unread, f.started.leftOut], [6303, 6300, { lockfile: 1, binary: 1, empty: 1 }]);
  const tickers = f.helperFiles.map((files) => startWorker("tick", { ...f.common, files, batch: BATCH }));
  for (const ticker of tickers) assert.equal(await ticker.next(), "ready");
  const calls = [];
  // One round: every helper ticks its next batch at once.
  const round = async () => {
    for (const ticker of tickers) ticker.send("tick");
    const answers = await Promise.all(tickers.map(async (ticker) => JSON.parse(await ticker.next())));
    calls.push(...answers);
    return answers;
  };
  for (let index = 0; index < 3; index += 1) await round();

  // The editor starts again halfway: its first plan read folds the ledger from nothing.
  const editor = startWorker("editor", f.common);
  const first = JSON.parse(await editor.next());
  const half = HELPERS * PER_HELPER / 2;
  assert.deepEqual(first.pass, { id: PASS, read: half, unread: 6300 - half, leftOut: LEFT_OUT, waiting: 0 });
  // It reads the ledger over and over while the other half of the ticks land: every count it sees lies within its round.
  let last = half;
  for (let index = 0; index < 3; index += 1) {
    editor.send("watch");
    await round();
    editor.send("stop");
    const { reads, seen } = JSON.parse(await editor.next());
    const end = last + HELPERS * BATCH;
    assert.ok(reads > 0);
    for (const count of seen) {
      assert.ok(count >= last && count <= end, `count ${count} seen in a round from ${last} to ${end}`);
      last = count;
    }
    last = end;
  }
  await Promise.all(tickers.map((ticker) => ticker.end()));

  // Each call ticked its whole batch: 6,000 ticks asked for.
  assert.equal(calls.length, HELPERS * PER_HELPER / BATCH);
  assert.ok(calls.every((call) => call.ticked === BATCH), JSON.stringify(calls.filter((call) => call.ticked !== BATCH)));
  // Every tick landed once, whole, with the read of its own helper's transcript. A helper that looks at the file's last
  // byte while another's append is still landing takes it for a line a crash cut short and starts its own on a new line:
  // an empty line, which readers skip (passLedger.js appendLines; check d762c1ad counted 6,002 lines for 6,000 ticks,
  // as passLedgerStore's 20 writers once did). Every other line is one whole tick.
  const all = (await readFile(path.join(passLedgerFolder(f.planFolder, PASS), "ticks.tsv"), "utf8")).split("\n");
  assert.equal(all.pop(), "", "the file ends with a whole line");
  const lines = all.filter(Boolean);
  assert.equal(lines.length, HELPERS * PER_HELPER);
  const byPath = new Map(lines.map((line) => {
    const [file, at, agent, transcript, ...rest] = line.split("\t");
    assert.ok(at && rest.length === 0, line);
    return [file, { agent, transcript }];
  }));
  assert.equal(byPath.size, HELPERS * PER_HELPER);
  f.helperFiles.forEach((files, helper) => {
    for (const file of files) assert.deepEqual(byPath.get(file), { agent: "helper", transcript: f.transcripts.helpers[helper] });
  });

  // The restarted editor, a fresh process and this one fold the same ledger: no recount is needed anywhere.
  const restarted = await editor.answer("fold");
  const fresh = JSON.parse(await promisify(execFile)(process.execPath, [TICKER, "read", f.planFolder, PASS], { maxBuffer: 64 * 1024 * 1024 }).then(({ stdout }) => stdout));
  const here = await readPassLedger(f.planFolder, PASS);
  assert.deepEqual(restarted, fresh);
  assert.deepEqual(fresh, { ...here, files: [...here.files] });
  assert.deepEqual([here.read, here.unread, here.leftOut], [HELPERS * PER_HELPER, PER_HELPER, LEFT_OUT]);
  await editor.end();

  const slowest = Math.max(...calls.map((call) => call.workMs));
  const slowestWall = Math.max(...calls.map((call) => call.ms));
  t.diagnostic(`restarted editor's first plan read ${first.workMs} ms (${first.ms} ms wall); ${calls.length} tick calls of ${BATCH}, ` +
    `the slowest ${slowest} ms (${slowestWall} ms wall); ${all.length - lines.length} empty lines`);
  assert.ok(first.workMs < BOUNDS.coldRead, `the restarted editor's first plan read took ${first.workMs} ms`);
  assert.ok(slowest < BOUNDS.tickCall, `a helper's tick of ${BATCH} files took ${slowest} ms`);
});

test("an editor just started answers a plan read, a refused complete, a plan write and a 300-file tick in time", async (t) => {
  const editor = startWorker("editor", { ...f.common, files: f.mainFiles, rewrite: PLAN("The whole app, read through the pass's ledger by 20 helpers.") });
  const first = JSON.parse(await editor.next());
  const measured = await editor.answer("measure");
  await editor.end();
  const both = ({ workMs, ms }) => `${workMs} ms (${ms} ms wall)`;
  t.diagnostic(`pass start ${both({ workMs: f.startWorkMs, ms: f.startMs })}; first plan read ${both(first)}; plan read ${both(measured.read)}; ` +
    `refused complete ${both(measured.complete)}; plan write ${both(measured.write)}; tick of ${PER_HELPER} ${both(measured.tick)}`);

  const total = HELPERS * PER_HELPER + PER_HELPER;
  assert.deepEqual(measured.read.pass, { id: PASS, read: HELPERS * PER_HELPER, unread: PER_HELPER, leftOut: LEFT_OUT, waiting: 0 });
  assert.equal(measured.complete.refused.code, "vibe64_work_plan_pass_unread");
  assert.deepEqual(measured.complete.refused.params, { pass: PASS, unread: PER_HELPER, paths: f.mainFiles.slice(0, 20) });
  assert.equal(measured.write.changed, true);
  assert.deepEqual([measured.tick.asked, measured.tick.ticked], [PER_HELPER, PER_HELPER]);
  assert.deepEqual(measured.tick.counts, { read: total, unread: 0, leftOut: LEFT_OUT, waiting: 0, total: total + LEFT_OUT });
  assert.deepEqual(measured.after.pass, { id: PASS, read: total, unread: 0, leftOut: LEFT_OUT, waiting: 0 });

  const times = {
    start: f.startWorkMs, coldRead: first.workMs, read: measured.read.workMs, complete: measured.complete.workMs, write: measured.write.workMs,
    tick: measured.tick.workMs
  };
  for (const [command, ms] of Object.entries(times)) assert.ok(ms < BOUNDS[command], `${command} took ${ms} ms, over its ${BOUNDS[command]} ms`);
});
