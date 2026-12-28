// The editor of editorLoad.unit.test.js, a process of its own: `<setup JSON>`. It serves each busy session's agent
// commands on its control socket (createAgentSessionCommandService + prepareAgentSessionCommand, as the editor does),
// answers every plan change with each open page's summary read (the plan view's: readWorkPlanPage's summary and the files
// changed since its mark, serviceAgentConversations.js readSessionWorkPlan), runs each session's Main chat turns through
// routing with a fake engine whose goal read is JSKIT's real readClaudeHistory over the session's native transcript, and
// tries each session's plan complete as its Review would, timing its wait for the plan's lock apart from its own work
// (editorLoadBar.js timeLocked). It counts what it reads (bytes, through every fs read), what it
// parses (JSON.parse calls and characters) and the folders it lists.
// Lines in: "measure" starts a window (counters, CPU, event-loop delay, timings), "stop" answers the window's numbers,
// "end" closes and exits. Lines out: "ready" with each session's control, then one JSON answer per line in.
// A release without a module or a route this file uses (an older one, measured for comparison) gets what it has: each
// missing piece is named in `missing`.
import fs from "node:fs";
import fsPromises from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import os from "node:os";
import path from "node:path";
import { Session } from "node:inspector/promises";
import { PerformanceObserver, constants as perfConstants, monitorEventLoopDelay } from "node:perf_hooks";
import { createInterface } from "node:readline";

const setup = JSON.parse(process.argv[2]);
const counters = { bytes: 0, parses: 0, parsedCharacters: 0, folderLists: 0, byKind: {} };
// What a read's bytes were of, by the file's name: the read index, the hooks' log, a transcript, a plan file, or other.
const kindOf = (file) => {
  const name = typeof file === "string" ? path.basename(file) : "";
  if (["reads.jsonl", "index.json", "hook-reads.jsonl"].includes(name)) return name;
  if (name.endsWith(".jsonl")) return "transcript";
  if (typeof file === "string" && file.includes(`${path.sep}plans${path.sep}`)) return "plan";
  return typeof file === "string" ? "other" : "unnamed";
};
// Each read of over 1 MB of a read index's reads file: when (ms from the editor's start), whose, how much and from where,
// so a window's whole-index read can be told from one before it.
const startedAt = performance.now();
const bigReads = [];
const counted = (file, bytes) => {
  counters.bytes += bytes;
  if (bytes > 1024 * 1024 && path.basename(String(file)) === "reads.jsonl") {
    bigReads.push({ at: Math.round(performance.now() - startedAt), session: path.basename(path.dirname(path.dirname(path.dirname(String(file))))),
      bytes, stack: new Error().stack.split("\n").slice(3, 11).map((line) => line.trim().replace(/\(?file:\/\/.*?\/public\//u, "(")) });
  }
  const kind = kindOf(file);
  counters.byKind[kind] = (counters.byKind[kind] || 0) + bytes;
};
const HANDLE_FILE = Symbol("file");

// Every read's bytes: fs/promises' readFile and its handles' read and readFile (streams from a handle read through it),
// and fs's read and readFileSync (streams from a path read through fs.read).
const { readFile: realReadFile, readdir: realReaddir, open: realOpen } = fsPromises;
fsPromises.readFile = async (...args) => {
  const value = await realReadFile(...args);
  counted(args[0]?.[HANDLE_FILE] ?? args[0], typeof value === "string" ? Buffer.byteLength(value) : value.length);
  return value;
};
fsPromises.open = async (file, ...rest) => {
  const handle = await realOpen(file, ...rest);
  handle[HANDLE_FILE] = String(file);
  return handle;
};
fsPromises.readdir = async (...args) => {
  counters.folderLists += 1;
  return realReaddir(...args);
};
const probe = await fsPromises.open(process.argv[1], "r");
const handlePrototype = Object.getPrototypeOf(probe);
await probe.close();
const { read: realHandleRead, readFile: realHandleReadFile } = handlePrototype;
handlePrototype.read = async function read(...args) {
  const result = await realHandleRead.apply(this, args);
  counted(this[HANDLE_FILE], result.bytesRead);
  return result;
};
handlePrototype.readFile = async function readFile(...args) {
  const value = await realHandleReadFile.apply(this, args);
  counted(this[HANDLE_FILE], typeof value === "string" ? Buffer.byteLength(value) : value.length);
  return value;
};
const realRead = fs.read;
fs.read = function read(...args) {
  const callback = args.at(-1);
  return realRead.apply(this, [...args.slice(0, -1), (error, bytesRead, buffer) => {
    if (!error) counted(null, bytesRead);
    callback(error, bytesRead, buffer);
  }]);
};
const realReadFileSync = fs.readFileSync;
fs.readFileSync = function readFileSync(...args) {
  const value = realReadFileSync.apply(this, args);
  counted(args[0], typeof value === "string" ? Buffer.byteLength(value) : value.length);
  return value;
};
syncBuiltinESMExports();
const realParse = JSON.parse;
JSON.parse = function parse(text, reviver) {
  counters.parses += 1;
  if (typeof text === "string") counters.parsedCharacters += text.length;
  return realParse(text, reviver);
};

const missing = [];
const optional = async (specifier) => import(specifier).catch((error) => {
  missing.push(`${specifier}: ${error.message.split("\n")[0]}`);
  return {};
});
const server = "../../packages/vibe64-terminals/src/server/";
const { createAgentSessionCommandService, prepareAgentSessionCommand } = await import(`${server}agentSessionCommand.js`);
const { manageWorkPlan, readWorkPlan, readWorkPlanPage } = await import(`${server}assistantWorkPlan.js`);
const { planChangesSinceMark } = await optional(`${server}planSourceChanges.js`);
const { readClaudeHistory } = await import("@jskit-ai/assistant-core/server/claude-history");
const { silentLogger } = await import("@jskit-ai/kernel/server/runtime/logger");
const { fixture: routingFixture } = await optional("./assistantRouting.js");
const { timeLocked } = await import("./editorLoadBar.js");

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const jitter = (ms) => ms / 2 + Math.random() * ms;
const print = (value) => process.stdout.write(`${typeof value === "string" ? value : JSON.stringify(value)}\n`);
let ending = false;
let window = null;
const timed = (kind, ms) => window?.times[kind]?.push(Math.round(ms));

const homes = { claudeConfigRoot: () => setup.configRoot, codexHome: "" };
const sessions = setup.sessions.map((entry) => {
  const metadata = { ...entry.metadata };
  const store = {
    paths: () => ({ sessionRoot: entry.sessionRoot, conversationsRoot: path.join(entry.sessionRoot, "conversations") }),
    readSessionSourceDescriptor: async () => ({ sessionId: entry.sessionId, metadata }),
    readMetadataValue: async (_id, name) => metadata[name] ?? "",
    writeMetadataValue: async (_id, name, value) => { metadata[name] = value; },
    readSession: async () => ({ sessionId: entry.sessionId, metadata }),
    readBackgroundTask: async () => null
  };
  const context = { runtime: { store, stateRoot: path.dirname(entry.sessionRoot) }, session: { sessionId: entry.sessionId, metadata } };
  return { ...entry, metadata, store, context, pages: Array.from({ length: setup.pagesPerSession }, () => ({ reading: false, again: false })) };
});
const byId = new Map(sessions.map((session) => [session.sessionId, session]));

/** One open page's plan view read after a change: its summary, and the files changed since the plan's mark. */
async function pageRead(session) {
  const began = performance.now();
  const page = await readWorkPlanPage(session.context, { summary: true });
  if (page.current?.status === "active" && planChangesSinceMark) await planChangesSinceMark(session.context).catch(() => null);
  timed("page", performance.now() - began);
  if (window) window.pageReads += 1;
}

/** A page reads again after each change; one already reading reads once more when it ends. */
function followChange(session) {
  for (const page of session.pages) {
    if (page.reading) {
      page.again = true;
      continue;
    }
    page.reading = true;
    void (async () => {
      do {
        page.again = false;
        await pageRead(session).catch(() => { if (window) window.pageFailures += 1; });
      } while (page.again && !ending);
      page.reading = false;
    })();
  }
}

const commandService = createAgentSessionCommandService({
  logger: silentLogger,
  publishSessionChanged: async (sessionId, change) => {
    if (change?.reason === "work-plan-changed" && byId.has(sessionId)) followChange(byId.get(sessionId));
  },
  project: {
    readCurrentProject: async () => ({ slug: "shop", projectRoot: setup.root }),
    createSessionStore: async ({ sessionId }) => byId.get(sessionId).store,
    runInProjectContext: async (_slug, operation) => operation()
  },
  waitForWorkspaceSetup: () => null,
  reportWorkflowOutcome: async () => ({ ok: true }),
  startPlan: async () => ({ ok: true, started: false }),
  noteAgent: async () => {},
  transcriptHomes: homes,
  // An older release's name for the same homes (its deep runs read the transcripts).
  deepRunHomes: homes
});

const controls = [];
for (const session of sessions) {
  const prepared = await prepareAgentSessionCommand({ commandService, sessionId: session.sessionId, wrapperHostDir: session.wrapperDir });
  controls.push({ sessionId: session.sessionId, ...JSON.parse(prepared.env.VIBE64_SESSION_RENAME_CONTROL) });
}

// Each session's Main chat: routing, a fake engine, and JSKIT's goal read over the session's own native transcript, its
// parsed history held as a live conversation holds it (ownClaudeHistory) while it works; its first read, before any
// window, parses the whole transcript.
const cleanups = [];
const coldGoalReads = [];
for (const session of sessions) {
  if (!routingFixture) break;
  const history = { path: "", value: null, reading: null, projection: null };
  const readGoal = () => readClaudeHistory({ configRoot: setup.configRoot, workdir: session.source, conversationId: session.conversationId, history });
  const began = performance.now();
  await readGoal();
  coldGoalReads.push(Math.round(performance.now() - began));
  const f = await routingFixture({ after: (fn) => cleanups.push(fn) }, { mode: "senior" }, { readyPlan: false });
  f.agent.readGoal = async () => {
    const read = performance.now();
    await readGoal();
    timed("goalRead", performance.now() - read);
    return { goal: null };
  };
  if (typeof f.restart !== "function") {
    missing.push("routing fixture restart: no turn timings");
    break;
  }
  f.service = f.restart({ onTiming: ({ stages, elapsedMs }) => {
    if (!window || !Number.isFinite(stages?.["deliver-validated"]) || !Number.isFinite(stages?.["selection-saved"])) return;
    timed("turnStart", stages["selection-saved"] - stages["deliver-validated"]);
    timed("turnSend", elapsedMs);
  } });
  session.routing = f;
}

/** Each session's Main chat sends a message, and its turn ends, every few seconds. */
async function turns(session) {
  for (let index = 0; !ending; index += 1) {
    await sleep(jitter(setup.turnEveryMs));
    if (ending) break;
    const f = session.routing;
    await f.service.send("session-1", { messageId: `load-${index}`, message: `Go on with item ${index}.`, submissionKind: "send" }, f.context)
      .then(() => f.service.afterTurn("session-1", { payload: { agentRun: { active: false, state: "completed", providerTurnId: f.state()?.turnId || "" } } }, f.context))
      .catch(() => { if (window) window.turnFailures += 1; });
  }
}

/** Each session's plan Review tries to complete the plan every few seconds; the open pass refuses it. */
async function completes(session) {
  while (!ending) {
    await sleep(jitter(setup.completeEveryMs));
    if (ending) break;
    const plan = await readWorkPlan(session.context).catch(() => null);
    if (!plan) continue;
    const { lockWaitMs, workMs } = await timeLocked((stages) => manageWorkPlan(session.context, {
      operation: "complete", expectedRevision: plan.revision, expectedProgressRevision: plan.progressRevision || ""
    }, "review", { stages }));
    timed("complete", lockWaitMs + workMs);
    timed("completeLockWait", lockWaitMs);
    timed("completeWork", workMs);
  }
}

const loops = sessions.flatMap((session) => [completes(session), ...(session.routing ? [turns(session)] : [])]);

function percentiles(values) {
  const sorted = [...values].sort((a, b) => a - b);
  const at = (share) => sorted.length ? sorted[Math.min(sorted.length - 1, Math.ceil(share * sorted.length) - 1)] : null;
  return { count: sorted.length, p50: at(0.5), p95: at(0.95), max: sorted.at(-1) ?? null };
}

// The window's garbage collections: how many, and the longest and total pause of the major (mark-compact) ones.
const gcPauses = [];
new PerformanceObserver((list) => {
  if (!window) return;
  for (const entry of list.getEntries()) {
    gcPauses.push({ major: entry.detail?.kind === perfConstants.NODE_PERFORMANCE_GC_MAJOR, ms: entry.duration,
      at: Math.round(entry.startTime - startedAt) });
  }
}).observe({ entryTypes: ["gc"] });

function startWindow() {
  gcPauses.length = 0;
  const delay = monitorEventLoopDelay({ resolution: 5 });
  delay.enable();
  window = {
    beganAt: Math.round(performance.now() - startedAt), began: performance.now(), cpu: process.cpuUsage(),
    faults: process.resourceUsage().majorPageFault, utilization: performance.eventLoopUtilization(), counters: { ...counters, byKind: { ...counters.byKind } }, delay,
    pageReads: 0, pageFailures: 0, turnFailures: 0,
    times: { page: [], turnStart: [], turnSend: [], goalRead: [], complete: [], completeLockWait: [], completeWork: [] }
  };
}

function stopWindow() {
  const ended = window;
  window = null;
  ended.delay.disable();
  const wallMs = performance.now() - ended.began;
  const cpu = process.cpuUsage(ended.cpu);
  const ms = (ns) => Math.round(ns / 1e5) / 10;
  return {
    wallMs: Math.round(wallMs),
    cpuPerWallSecond: Math.round((cpu.user + cpu.system) / 1000 / wallMs * 1000) / 1000,
    eventLoopDelay: { p50: ms(ended.delay.percentile(50)), p99: ms(ended.delay.percentile(99)), max: ms(ended.delay.max) },
    bytesRead: counters.bytes - ended.counters.bytes,
    gc: (() => {
      const major = gcPauses.filter((pause) => pause.major);
      return { count: gcPauses.length, major: major.length, majorMaxMs: Math.round(Math.max(0, ...major.map((pause) => pause.ms))),
        majorTotalMs: Math.round(major.reduce((sum, pause) => sum + pause.ms, 0)),
        longest: [...gcPauses].sort((a, b) => b.ms - a.ms).slice(0, 3).map((pause) => ({ ...pause, ms: Math.round(pause.ms) })) };
    })(),
    // Whole-index reads by the editor's clock, with the window's start and end on it.
    indexReads: { windowFrom: ended.beganAt, windowTo: Math.round(performance.now() - startedAt), reads: bigReads.splice(0) },
    bytesReadByKind: Object.fromEntries(Object.entries(counters.byKind)
      .map(([kind, bytes]) => [kind, bytes - (ended.counters.byKind[kind] || 0)])),
    parses: counters.parses - ended.counters.parses,
    parsedCharacters: counters.parsedCharacters - ended.counters.parsedCharacters,
    folderLists: counters.folderLists - ended.counters.folderLists,
    pageReads: ended.pageReads,
    pageFailures: ended.pageFailures,
    turnFailures: ended.turnFailures,
    times: Object.fromEntries(Object.entries(ended.times).map(([kind, values]) => [kind, percentiles(values)])),
    memoryMb: Math.round(process.memoryUsage().rss / 1048576),
    // Pages the editor waited for the disk to give back (swapped out or dropped), and the machine's memory.
    majorPageFaults: process.resourceUsage().majorPageFault - ended.faults,
    machineMemoryMb: { total: Math.round(os.totalmem() / 1048576), free: Math.round(os.freemem() / 1048576) },
    // How much of the window the event loop was running a callback (not waiting in the poll), against the CPU it got: a
    // loop busy far more than its CPU was waiting for the machine. The machine's load over the last minute, and its CPUs.
    eventLoopUtilization: Math.round(performance.eventLoopUtilization(ended.utilization).utilization * 1000) / 1000,
    machine: { load1: Math.round(os.loadavg()[0] * 100) / 100, cpus: os.availableParallelism() }
  };
}

// With `profileDir`, the window's CPU profile (the inspector's sampling profiler, started and stopped with the window, so
// the setup's first reads are not in it) is written there as editor-<sessions>.cpuprofile.
let profiler = null;
async function startProfile() {
  if (!setup.profileDir) return;
  profiler = new Session();
  profiler.connect();
  await profiler.post("Profiler.enable");
  await profiler.post("Profiler.setSamplingInterval", { interval: 1000 });
  await profiler.post("Profiler.start");
}
async function stopProfile() {
  if (!profiler) return;
  const { profile } = await profiler.post("Profiler.stop");
  profiler.disconnect();
  profiler = null;
  await fsPromises.mkdir(setup.profileDir, { recursive: true });
  await fsPromises.writeFile(path.join(setup.profileDir, `editor-${sessions.length}.cpuprofile`), JSON.stringify(profile));
}

print({ ready: true, controls, coldGoalReads, missing });
for await (const line of createInterface({ input: process.stdin })) {
  if (line === "measure") {
    await startProfile();
    startWindow();
    print({ measuring: true });
  } else if (line === "stop") {
    const measured = stopWindow();
    await stopProfile();
    print(measured);
  } else if (line === "end") {
    break;
  }
}
ending = true;
await Promise.race([Promise.allSettled(loops), sleep(10_000)]);
for (const session of sessions) await Promise.resolve().then(() => commandService.closeAllForSession?.(session.sessionId)).catch(() => {});
for (const cleanup of cleanups) await cleanup();
process.exit(0);
