// The editor at a real size (25 Dec 2026: with ten busy sessions an editor's plan reads took tens of seconds, a turn's
// start waited and the page said "Loading assistant…"). Each busy session has its Main chat's native Claude Code
// conversation of about 400 MB over 2,001 transcripts, 200,000 reads in its read coverage, 300 archived plans and a
// source of 2,000 files; 20 helpers each read the plan, read a file (its transcript grows and its hook records the
// read), mark the files they read through read coverage and write Progress, each a few seconds after the last, through the
// session's control socket; 10 open pages per session read the plan's summary after every plan change; its Main chat
// starts a turn every few seconds (JSKIT's real goal read over the native transcript, a fake engine) and its Review tries
// to complete the plan. The editor is a process of its own (editorLoadWorker.js), measured at 2 sessions and at 10 over
// a window that opens once every helper has had its first plan read answered and closes once it has answered five
// commands per helper (about 20 s, a helper's commands a few seconds apart): its CPU per wall second, its event
// loop's delay, each command's time, and what it read and parsed per request. The bar is the owner's: event-loop
// delay p99 under 100 ms, plan read p95 under 500 ms, turn start p95 under 1 s, under one core-second of CPU per wall
// second; and the bytes and parses a request costs at 10 sessions within half again of their cost at 2, since each
// session's history is the same size in both. A complete is timed in two (28 Dec 2026, editorLoadBar.js): its own work
// under the plan's lock, held to 1 s at p95, and its wait for the lock behind other writers, which follows the machine's
// disk (the same code's 10-session complete p95 ranged from 17 to 878 ms across runs on one machine, its work 1 to 3 ms):
// past 1 s it warns, past 3 s it fails, the owner's time rule. A turn start takes no lock a helper holds (its chat's
// routing has a plan of its own), so its time stays whole.
// A machine whose disk can't hold 10 sessions (about 470 MB each) runs as many as it holds, each of the real size, and
// says so.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { appendFile, mkdtemp, readFile, rm, statfs } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import test, { after, before } from "node:test";
import { fileURLToPath } from "node:url";

import { manageWorkPlan } from "../../packages/vibe64-terminals/src/server/assistantWorkPlan.js";
import { requestUnixJsonCommand } from "../../packages/vibe64-terminals/src/server/unixJsonCommand.js";
import { judgeLocked } from "../fixtures/editorLoadBar.js";
import {
  HELPER_FILES, MAIN_BYTES, SOURCE_FILES, STORED_READS, ARCHIVED_PLANS, helperId, readEntry, readHookEvent, sourceName, writeBusySessions
} from "../fixtures/editorLoadSessions.js";

const WORKER = fileURLToPath(new URL("../fixtures/editorLoadWorker.js", import.meta.url));
// Set to profile each window's editor CPU and print its top functions (a diagnosis run only: profiling costs CPU).
const PROFILE = false;
const SESSIONS = 10;
const HELPERS = 20;
const PAGES_PER_SESSION = 10;
const SESSION_DISK_BYTES = 470 * 1024 * 1024;
const THINK_MS = 4000;
// The window's commands per helper: about 20 s of each helper's work (four commands took 16 s, check 49a98b5b).
const MEASURED_COMMANDS_PER_HELPER = 5;
const DRAIN_MS = 60_000;
const BAR = Object.freeze({ eventLoopP99: 100, planReadP95: 500, completeP95: 1000, turnStartP95: 1000, cpuPerWallSecond: 1 });
const PLAN = ["# The editor stays light", "", "What the session builds.", "",
  ...Array.from({ length: 40 }, (_, index) => `- [ ] ${index + 1}. Item ${index + 1}\n  Depends on: none\n  Tests: refactor`), ""].join("\n");

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const jitter = (ms) => ms / 2 + Math.random() * ms;
/** A promise and the function that settles it, for a window that closes on what it has answered. */
function signal() {
  let resolve;
  const promise = new Promise((settle) => { resolve = settle; });
  return { promise, resolve };
}

const children = new Set();
/** The editor worker: its answers one line at a time, failing once it exits early. */
function startWorker(setup, env) {
  const child = spawn(process.execPath, [WORKER, JSON.stringify(setup)], { stdio: ["pipe", "pipe", "pipe"], env: { ...process.env, ...env } });
  children.add(child);
  let stderr = "";
  child.stderr.on("data", (chunk) => { stderr = (stderr + chunk).slice(-20_000); });
  const queued = [];
  const waiting = [];
  let ended = null;
  createInterface({ input: child.stdout }).on("line", (line) => waiting.length ? waiting.shift().resolve(line) : queued.push(line));
  const exited = new Promise((resolve) => child.once("close", (code) => {
    children.delete(child);
    ended = new Error(`The editor worker exited ${code}: ${stderr}`);
    for (const waiter of waiting.splice(0)) waiter.reject(ended);
    resolve(code);
  }));
  const next = () => queued.length ? Promise.resolve(queued.shift())
    : ended ? Promise.reject(ended) : new Promise((resolve, reject) => waiting.push({ resolve, reject }));
  return {
    next,
    answer: async (line) => {
      child.stdin.write(`${line}\n`);
      return JSON.parse(await next());
    },
    /** Ends the editor: its exit code and how long it took to close, killed after 60 s (code null). */
    end: async () => {
      const began = performance.now();
      child.stdin.end();
      const timer = setTimeout(() => child.kill("SIGKILL"), 60_000);
      const code = await exited;
      clearTimeout(timer);
      return { code, ms: Math.round(performance.now() - began), ...(code === 0 ? {} : { stderr: stderr.slice(-2000) }) };
    },
    /** Waits for `promise`, failing with the editor's exit should it end first. */
    whileRunning: (promise) => Promise.race([promise, exited.then(() => { throw ended; })]),
    kill: () => child.kill("SIGKILL")
  };
}

let f;
const results = {};

before(async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-editor-load-"));
  const disk = await statfs(root);
  const free = Number(disk.bavail) * Number(disk.bsize);
  const sessions = Math.max(2, Math.min(SESSIONS, Math.floor((free - 1024 ** 3) / SESSION_DISK_BYTES)));
  const began = performance.now();
  const written = await writeBusySessions(root, sessions, {
    newPlan: (context) => manageWorkPlan(context, { operation: "new", text: PLAN }, "senior")
  });
  f = { root, ...written, count: sessions, free, generatedMs: Math.round(performance.now() - began) };
}, { timeout: 900_000 });

after(async () => {
  for (const child of children) child.kill("SIGKILL");
  if (f) await rm(f.root, { recursive: true, force: true, maxRetries: 5 });
});

/** A CPU profile's top functions by self and by total time, and its time by file: what a diagnosis run prints. */
async function profileSummary(file, top = 30) {
  const profile = JSON.parse(await readFile(file, "utf8"));
  const nodes = new Map(profile.nodes.map((node) => [node.id, node]));
  const parent = new Map();
  for (const node of profile.nodes) for (const child of node.children || []) parent.set(child, node.id);
  const spent = new Map();
  profile.samples.forEach((id, index) => spent.set(id, (spent.get(id) || 0) + (profile.timeDeltas[index + 1] ?? 0)));
  const where = (node) => `${node.callFrame.functionName || "(anonymous)"} ${node.callFrame.url.replace(/^file:\/\/.*?\/(public|node_modules)\//u, "$1/")}:${node.callFrame.lineNumber + 1}`;
  const self = new Map();
  const total = new Map();
  const files = new Map();
  let all = 0;
  for (const [id, us] of spent) {
    const node = nodes.get(id);
    all += us;
    self.set(where(node), (self.get(where(node)) || 0) + us);
    const fileName = node.callFrame.url.replace(/^file:\/\/.*?\/(public|node_modules)\//u, "$1/") || node.callFrame.functionName;
    files.set(fileName, (files.get(fileName) || 0) + us);
    const seen = new Set();
    for (let current = id; current !== undefined; current = parent.get(current)) {
      const name = where(nodes.get(current));
      if (!seen.has(name)) total.set(name, (total.get(name) || 0) + us);
      seen.add(name);
    }
  }
  const rows = (map, count) => [...map].sort((a, b) => b[1] - a[1]).slice(0, count)
    .map(([name, us]) => `${Math.round(us / 1000)} ms ${(us / all * 100).toFixed(1)}% ${name}`);
  // The longest stretch of samples with no idle one: what held the event loop longest, by the functions in it.
  const idle = new Set(profile.nodes.filter((node) => ["(idle)", "(program)", "(garbage collector)"].includes(node.callFrame.functionName))
    .map((node) => node.id));
  let longest = { us: 0, from: 0, to: 0 };
  let start = 0;
  let us = 0;
  profile.samples.forEach((id, index) => {
    if (idle.has(id)) {
      start = index + 1;
      us = 0;
      return;
    }
    us += profile.timeDeltas[index + 1] ?? 0;
    if (us > longest.us) longest = { us, from: start, to: index };
  });
  const stretch = new Map();
  for (let index = longest.from; index <= longest.to; index += 1) {
    const seen = new Set();
    for (let current = profile.samples[index]; current !== undefined; current = parent.get(current)) {
      const name = where(nodes.get(current));
      if (!seen.has(name)) stretch.set(name, (stretch.get(name) || 0) + (profile.timeDeltas[index + 1] ?? 0));
      seen.add(name);
    }
  }
  return [`sampled ${Math.round(all / 1000)} ms`, "self:", ...rows(self, top), "total:", ...rows(total, top), "files:", ...rows(files, 20),
    `longest busy stretch ${Math.round(longest.us / 1000)} ms:`, ...rows(stretch, 25)];
}

/** A command on a session's control socket, as the agent's vibe64-helper sends it. */
const command = (control, route, input) => requestUnixJsonCommand({
  path: `/agent-session-command/${route}`, socketPath: control.socketPath, timeoutMs: 120_000,
  body: { generationId: control.generationId, sessionId: control.sessionId, token: control.token, ...input }
});

/** Runs the sessions' helpers against an editor of `count` sessions and answers the window's numbers. */
async function phase(count) {
  const tmp = await mkdtemp("/tmp/v64-load-");
  const sessions = f.sessions.slice(0, count).map((session, index) => ({ ...session, wrapperDir: path.join(tmp, `w${index}`) }));
  const editor = startWorker({ root: f.root, configRoot: f.configRoot, pagesPerSession: PAGES_PER_SESSION, turnEveryMs: 5000,
    completeEveryMs: 4000, sessions, ...(PROFILE ? { profileDir: path.join(f.root, "profiles") } : {}) }, { TMPDIR: tmp });
  const world = { stopped: false };
  try {
    return await measuredPhase(count, sessions, editor, world);
  } finally {
    // Whatever happened, no helper goes on once the window's numbers are taken or the editor failed.
    world.stopped = true;
    editor.kill();
    await Promise.race([Promise.allSettled(world.loops || []), sleep(DRAIN_MS)]);
    await rm(tmp, { recursive: true, force: true });
  }
}

/** The window itself, at `count` sessions against `editor`; `world.stopped` ends its helpers. */
async function measuredPhase(count, sessions, editor, world) {
  const ready = JSON.parse(await editor.next());
  const helpers = sessions.length * HELPERS;
  Object.assign(world, { measuring: false, calls: 0, failures: {}, times: { read: [], readHook: [], tick: [], write: [] }, pending: 0,
    started: 0, warm: signal(), target: helpers * MEASURED_COMMANDS_PER_HELPER, measured: signal() });
  const control = (index) => ready.controls[index];
  const tick = (index, files) => command(control(index), "coverage", { args: ["read", ...files] });
  async function op(kind, work) {
    const counted = world.measuring;
    const began = performance.now();
    if (counted) world.pending += 1;
    let failed = false;
    let answer = null;
    try {
      answer = await work();
      failed = !answer || answer.statusCode >= 400 || answer.payload?.ok === false;
    } catch {
      failed = true;
    }
    if (counted) {
      world.pending -= 1;
      world.calls += 1;
      world.times[kind].push(Math.round(performance.now() - began));
      if (failed) world.failures[kind] = (world.failures[kind] || 0) + 1;
      if (world.calls === world.target) world.measured.resolve();
    }
    return answer?.payload;
  }
  async function helper(index, number) {
    const session = sessions[index];
    const id = helperId(number);
    const transcript = path.join(session.subagents, `agent-${id}.jsonl`);
    const read = [];
    for (let step = 0; !world.stopped; step += 1) {
      await sleep(jitter(THINK_MS));
      if (world.stopped) break;
      const page = await op("read", () => command(control(index), "plan", { operation: "read" }));
      if (step === 0 && ++world.started === helpers) world.warm.resolve();
      // Every third step the helper writes what it found in Progress, from the plan it just read through.
      if (step % 3 === 0 && page?.readThrough && !world.stopped) {
        await sleep(jitter(THINK_MS));
        await op("write", () => command(control(index), "plan", { operation: "progress-write", readThrough: page.readThrough,
          progressText: `${page.progressText || "# Progress\n"}\n- Helper ${id}: step ${step}.`,
          expectedRevision: page.revision, expectedProgressRevision: page.progressRevision || "" }));
      } else if (step % 3 === 0) {
        world.unwritable = (world.unwritable || 0) + 1;
      }
      await sleep(jitter(THINK_MS));
      const name = sourceName((number * 100 + step) % SOURCE_FILES);
      read.push(name);
      if (world.stopped) break;
      await appendFile(transcript, readEntry(session.source, name, `toolu_${index}_${id}_${step}`, new Date().toISOString()));
      await op("readHook", () => command(control(index), "read-hook", readHookEvent(session.main, id, session.source, name)));
      await sleep(jitter(THINK_MS));
      await op("tick", () => tick(index, read.slice(-5)));
    }
  }
  // As a busy session's editor has: each session's index read, its reads mapped by file, and its plan read. The
  // warm-up ticks the source's last file, which no helper reads in either window, so it stays unread and every tick of
  // it asks read coverage: a tick of a file already ticked asks nothing, which left the sessions the 2-session window had
  // ticked to be first read inside this one (check 312cb5d1: a whole 97 MB reads file each), and a coverage mark reads
  // the index but maps none of its reads (check 64aa72ee: 10 maps of 200,000 reads built in the window).
  const warmed = await Promise.all(sessions.map(async (_session, index) => {
    const began = performance.now();
    const ticked = await tick(index, [sourceName(SOURCE_FILES - 1)])
      .catch((error) => ({ statusCode: 0, payload: { error: error.message } }));
    await command(control(index), "plan", { operation: "read" }).catch(() => null);
    return { ms: Math.round(performance.now() - began), status: ticked.statusCode, ok: ticked.payload?.ok !== false };
  }));
  const loops = sessions.flatMap((_session, index) => Array.from({ length: HELPERS }, (_, number) => helper(index, number)));
  world.loops = loops;
  // The warm-up lasts until every helper is at work: each has had its first plan read answered.
  await editor.whileRunning(world.warm.promise);
  await editor.answer("measure");
  const clientCpu = process.cpuUsage();
  world.measuring = true;
  await editor.whileRunning(world.measured.promise);
  world.measuring = false;
  const measured = await editor.answer("stop");
  const clientUsed = process.cpuUsage(clientCpu);
  world.stopped = true;
  const drained = await Promise.race([Promise.allSettled(loops).then(() => true), sleep(DRAIN_MS).then(() => false)]);
  const ended = await editor.end();
  const percentiles = (values) => {
    const sorted = [...values].sort((a, b) => a - b);
    const at = (share) => sorted.length ? sorted[Math.min(sorted.length - 1, Math.ceil(share * sorted.length) - 1)] : null;
    return { count: sorted.length, p50: at(0.5), p95: at(0.95), max: sorted.at(-1) ?? null };
  };
  const requests = world.calls + measured.pageReads + measured.times.complete.count + measured.times.turnStart.count;
  return {
    sessions: count,
    editor: measured,
    commands: Object.fromEntries(Object.entries(world.times).map(([kind, values]) => [kind, percentiles(values)])),
    failures: world.failures,
    // Plan reads whose answer gave no readThrough to write from (a release without it writes nothing).
    unwritable: world.unwritable || 0,
    pendingAfterDrain: drained ? 0 : world.pending,
    requests,
    perRequest: {
      bytesRead: Math.round(measured.bytesRead / Math.max(1, requests)),
      parses: Math.round(measured.parses / Math.max(1, requests)),
      parsedCharacters: Math.round(measured.parsedCharacters / Math.max(1, requests)),
      folderLists: Math.round(measured.folderLists / Math.max(1, requests) * 100) / 100
    },
    editorEnded: ended,
    warmUp: warmed,
    // The helpers' and pages' own process (this one) over the window, in core-seconds per second.
    clientCpuPerWallSecond: Math.round((clientUsed.user + clientUsed.system) / 1000 / measured.wallMs * 1000) / 1000,
    coldGoalReadsMs: ready.coldGoalReads,
    missing: ready.missing
  };
}

test("busy sessions at a real size are written", (t) => {
  t.diagnostic(`CPUs ${os.availableParallelism()}; free disk ${Math.round(f.free / 1048576)} MB; sessions ${f.count} of ${SESSIONS}` +
    (f.count < SESSIONS ? ` (the disk holds ${f.count} at ${SESSION_DISK_BYTES / 1048576} MB each with 1 GB to spare)` : ""));
  t.diagnostic(`each session: ${f.nativeFiles} native transcripts, ${Math.round(f.nativeBytes / 1048576)} MB (main ${MAIN_BYTES / 1048576} MB), ` +
    `${STORED_READS} stored reads, ${ARCHIVED_PLANS} archived plans, ${SOURCE_FILES} source files; written in ${f.generatedMs} ms`);
  assert.equal(f.nativeFiles, HELPER_FILES + 1);
  assert.ok(f.nativeBytes >= 400 * 1024 * 1024);
});

for (const [name, count] of [["2 sessions", () => 2], ["every session", () => f.count]]) {
  test(`the editor's work at ${name}`, { timeout: 300_000 }, async (t) => {
    const result = await phase(count());
    results[name] = result;
    const { indexReads, ...editor } = result.editor;
    t.diagnostic(JSON.stringify({ ...result, editor }));
    t.diagnostic(`whole-index reads (editor clock, window ${indexReads.windowFrom} to ${indexReads.windowTo} ms): ` +
      JSON.stringify(indexReads.reads.map(({ stack, ...read }) => read)));
    for (const read of indexReads.reads.filter((entry) => entry.at >= indexReads.windowFrom)) {
      t.diagnostic(`in the window, ${read.session} at ${read.at} ms: ${read.stack.join(" < ")}`);
    }
    if (PROFILE) for (const line of await profileSummary(path.join(f.root, "profiles", `editor-${result.sessions}.cpuprofile`))) t.diagnostic(line);
  });
}

test("the editor holds the owner's bar, and a request costs the same at 2 sessions as at every session", (t) => {
  const small = results["2 sessions"];
  const large = results["every session"];
  assert.ok(small && large, "both windows ran");
  const row = (result) => `${result.sessions} sessions: CPU ${result.editor.cpuPerWallSecond} core-s/s; event-loop delay p50 ` +
    `${result.editor.eventLoopDelay.p50} p99 ${result.editor.eventLoopDelay.p99} max ${result.editor.eventLoopDelay.max} ms; plan read p50 ` +
    `${result.commands.read.p50} p95 ${result.commands.read.p95} ms (${result.commands.read.count}); complete p50 ` +
    `${result.editor.times.complete.p50} p95 ${result.editor.times.complete.p95} ms (own work p50 ${result.editor.times.completeWork.p50} p95 ` +
    `${result.editor.times.completeWork.p95} ms, lock wait p50 ${result.editor.times.completeLockWait.p50} p95 ` +
    `${result.editor.times.completeLockWait.p95} ms); turn start p50 ${result.editor.times.turnStart.p50} p95 ` +
    `${result.editor.times.turnStart.p95} ms (${result.editor.times.turnStart.count}); tick p95 ${result.commands.tick.p95} ms; write p95 ` +
    `${result.commands.write.p95} ms; read hook p95 ${result.commands.readHook.p95} ms; page read p95 ${result.editor.times.page.p95} ms ` +
    `(${result.editor.pageReads}); per request ${result.perRequest.bytesRead} bytes read, ${result.perRequest.parses} parses, ` +
    `${result.perRequest.parsedCharacters} characters parsed, ${result.perRequest.folderLists} folder lists (${result.requests} requests); ` +
    `failures ${JSON.stringify(result.failures)}; pending after the window ${result.pendingAfterDrain}; event loop busy ` +
    `${result.editor.eventLoopUtilization} of the window, the helpers' process ${result.clientCpuPerWallSecond} core-s/s, the ` +
    `machine's load ${result.editor.machine?.load1} on ${result.editor.machine?.cpus} CPUs (a load past the CPUs the check may ` +
    "use means other work shared them)";
  t.diagnostic(row(small));
  t.diagnostic(row(large));
  const failures = [];
  const check = (ok, text) => { if (!ok) failures.push(text); };
  const value = (number) => number ?? Infinity;
  check(large.editor.eventLoopDelay.p99 < BAR.eventLoopP99, `event-loop delay p99 ${large.editor.eventLoopDelay.p99} ms, bar ${BAR.eventLoopP99}`);
  check(value(large.commands.read.p95) < BAR.planReadP95, `plan read p95 ${large.commands.read.p95} ms, bar ${BAR.planReadP95}`);
  const complete = judgeLocked("complete", { workP95: large.editor.times.completeWork.p95,
    lockWaitP95: large.editor.times.completeLockWait.p95 }, BAR.completeP95);
  failures.push(...complete.failures);
  for (const warning of complete.warnings) t.diagnostic(`Warning: ${warning}`);
  check(value(large.editor.times.turnStart.p95) < BAR.turnStartP95, `turn start p95 ${large.editor.times.turnStart.p95} ms, bar ${BAR.turnStartP95}`);
  check(large.editor.cpuPerWallSecond < BAR.cpuPerWallSecond, `CPU ${large.editor.cpuPerWallSecond} core-seconds per second, bar ${BAR.cpuPerWallSecond}`);
  check(large.pendingAfterDrain === 0, `${large.pendingAfterDrain} commands still unanswered ${DRAIN_MS / 1000} s after the window`);
  for (const measure of ["bytesRead", "parsedCharacters"]) {
    check(large.perRequest[measure] <= small.perRequest[measure] * 1.5 + 64 * 1024,
      `${measure} per request ${large.perRequest[measure]} at ${large.sessions} sessions, ${small.perRequest[measure]} at 2`);
  }
  assert.deepEqual(failures, []);
});
