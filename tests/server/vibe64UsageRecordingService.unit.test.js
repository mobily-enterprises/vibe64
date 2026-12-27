import assert from "node:assert/strict";
import fs, { appendFile, chmod, mkdir, mkdtemp, readFile, readdir, realpath, rm, stat, symlink, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";

import { currentProjectRequestContext, runWithProjectRequestContext } from "@local/vibe64-core/server/projectRequestContext";
import { activeUsageRecording, stopActiveUsageRecording } from "@local/vibe64-usage-recording/server/activeRecordings";
import { installVibe64ManagedExecutionProvider, runVibe64Command } from "@local/vibe64-execution/server";
import { configureVibe64Host } from "@local/vibe64-execution/server/hostProfile";
import { mergePrependEnvironment } from "@local/vibe64-usage-recording/server/tracers";
import nodejs from "../../packages/vibe64-usage-recording/src/server/tracers/nodejs.js";
import { PHP_USAGE_INI_NAME, phpUsageScanDirectory } from "../../packages/vibe64-usage-recording/runtime/php/module.js";
import python from "../../packages/vibe64-usage-recording/src/server/tracers/python.js";
import { admitUsageRecording } from "../../packages/vibe64-usage-recording/src/server/admission.js";
import { createService } from "../../packages/vibe64-usage-recording/src/server/service.js";
import { USAGE_RECORDING_LIMITS } from "@local/vibe64-usage-recording/shared/contract";
import { matchRoutes } from "../../packages/vibe64-system-graph/src/server/usageWeb.js";

const HASH = `sha256:${"b".repeat(64)}`;
const SESSION_ID = "session-one";
const SCOPE = "project:demo";
const NOT_LOADED = "The application did not load the recorder. This Output target may not run a supported runtime directly.";
const TARGETS = Object.freeze([
  { id: "web", label: "Web app", web: true, available: true, disabledReason: "", runtimes: ["nodejs"], parameters: [] },
  { id: "sessions-cli", label: "List sessions", web: false, available: true, disabledReason: "", runtimes: ["nodejs"],
    parameters: [{ id: "limit", label: "Limit", required: false, default: "10" }] },
  { id: "docs", label: "Build docs", web: false, available: true, disabledReason: "", runtimes: ["go"], parameters: [] }
]);

const inProject = (operation) => runWithProjectRequestContext({ slug: "demo" }, operation);

async function waitFor(read, predicate, label, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  let value = await read();
  while (!predicate(value)) {
    if (Date.now() > deadline) assert.fail(`Timed out waiting for ${label}: ${JSON.stringify(value)}`);
    await delay(15);
    value = await read();
  }
  return value;
}

async function recorder(t, { status = "active", startResult = null, admission, timing = {}, limits, targets = TARGETS } = {}) {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-usage-service-"));
  const sourceRoot = path.join(root, "state/sessions/active", SESSION_ID, "source");
  const sessionRoot = path.join(root, "state/roots", SESSION_ID);
  await mkdir(sourceRoot, { recursive: true });
  await mkdir(sessionRoot, { recursive: true });
  const session = {
    sessionId: SESSION_ID, status, sessionRoot,
    metadata: { source_kind: "session_clone", source_path: sourceRoot, source_path_authority: "managed_session_source" }
  };
  const starts = [];
  const published = [];
  const warnings = [];
  const service = createService({
    admission: admission ?? admitUsageRecording,
    events: { publish: async (event) => published.push(event) },
    logger: { warn: (fields, message) => warnings.push(message) },
    project: { createRuntime: async () => ({ getSession: async () => session, getSessionWithoutSource(sessionId) { return this.getSession(sessionId); } }), createRuntimeWithoutSource(options) { return this.createRuntime(options); } },
    terminals: {
      usageRecordingTargets: async () => ({ ok: true, previewTargetId: "web", targets }),
      startOutputTargetTerminal: async (sessionId, input) => {
        starts.push(input);
        return startResult ? startResult(input) : { ok: true };
      }
    },
    limits,
    timing: { durationMs: 60_000, eventMs: 0, pollMs: 10, readyMs: 5000, stopIdleMs: 150, ...timing }
  });
  // The service stops what it still records and waits until each recording has finished writing, so nothing writes
  // into the folder once it is gone.
  t.after(async () => {
    try {
      await service.close();
    } finally {
      await rm(root, { force: true, recursive: true });
    }
  });
  const call = (method, input = {}) => inProject(() => service[method]({ sessionId: SESSION_ID, ...input }));
  const current = async () => (await call("readCurrent")).recording;
  return { call, current, published, root, service, session, sessionRoot, sourceRoot, starts, warnings };
}

// A stand-in tracer: the lines a recorder writes into the recording directory.
function tracer(directory, pid = 4242) {
  const file = path.join(directory, `hits-nodejs-${pid}.ndjson`);
  const write = (lines) => appendFile(file, lines.map((line) => `${JSON.stringify(line)}\n`).join(""));
  const at = new Date().toISOString();
  return {
    file,
    ready: () => write([
      { type: "header", schema: "vibe64.usage-trace.v1", runtime: "nodejs", runtimeVersion: "26.5.0", pid, startedAt: at },
      { type: "tracer", state: "ready" },
      { type: "file", fileIndex: 0, path: "lib/routes.mjs", hash: HASH },
      { type: "function", functionIndex: 0, fileIndex: 0, name: "listSessions", start: { line: 3, column: 1 }, end: { line: 6, column: 2 } }
    ]),
    hit: (scope, kind = "request", label) => write([
      { type: "scope", scope, kind, ...(label ? { label } : {}), startedAt: at },
      { type: "hits", scope, counts: [[0, 2]] }
    ]),
    write,
    idle: () => write([{ type: "tracer", state: "idle" }])
  };
}

const launchOf = (input) => activeUsageRecording(SCOPE, SESSION_ID)?.launch(input) || null;
const readJson = async (file) => JSON.parse(await readFile(file, "utf8"));

test("prepended tracer variables keep both values' segments", () => {
  const merge = (value, existing) => mergePrependEnvironment({ NAME: value },
    existing === undefined ? {} : { NAME: existing }, ":").NAME;
  assert.equal(merge("/ours:", undefined), "/ours:");
  assert.equal(merge("/ours:", ""), "/ours:");
  assert.equal(merge("/ours:", ":/extra"), "/ours::/extra");
  assert.equal(merge("/ours:", "/x"), "/ours:/x");
  assert.equal(merge("/py", "/a"), "/py:/a");
  assert.equal(merge("/py", ":/a"), "/py::/a");
  assert.equal(merge("/py", undefined), "/py");
  assert.deepEqual(mergePrependEnvironment({ PATH: "C:\\ours" }, { PATH: "C:\\theirs" }, ";"), { PATH: "C:\\ours;C:\\theirs" });
  assert.deepEqual(mergePrependEnvironment({}, { PYTHONPATH: "/app" }), {});
});

test("a prepended variable joins the value the recorded process would inherit", async (t) => {
  const saved = process.env.PYTHONPATH;
  process.env.PYTHONPATH = "/inherited/site";
  t.after(() => {
    if (saved === undefined) delete process.env.PYTHONPATH;
    else process.env.PYTHONPATH = saved;
  });
  const pythonRun = { id: "py-run", label: "Python run", web: false, available: true, disabledReason: "", runtimes: ["python"], parameters: [] };
  const { call } = await recorder(t, { targets: [...TARGETS, pythonRun] });
  await call("start", { targetId: "output:py-run" });
  const ours = python.prepare({}).prependEnvironment.PYTHONPATH;
  // The server's own value, unless the launch sets one itself.
  assert.equal(launchOf({ outputTargetId: "py-run" }).environment.PYTHONPATH, `${ours}${path.delimiter}/inherited/site`);
  assert.equal(launchOf({ outputTargetId: "py-run", environment: { PYTHONPATH: "/project" } }).environment.PYTHONPATH,
    `${ours}${path.delimiter}/project`);
  assert.equal(launchOf({ outputTargetId: "py-run", environment: { PYTHONPATH: "" } }).environment.PYTHONPATH, ours);
});

test("a PHP launch follows its scan folder with the one its runtime's PHP wrapper declares, and runs no php", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-usage-php-bin-"));
  const saved = process.env.VIBE64_USAGE_PHP_MODULE_CACHE;
  process.env.VIBE64_USAGE_PHP_MODULE_CACHE = path.join(root, "cache");
  // A server started without a PHP_INI_SCAN_DIR of its own, whichever the host's tests run with (12 Dec 2026: a host
  // running its editor with its PHP pack's folder there gave that folder instead of the launched php's).
  const savedScanFolder = process.env.PHP_INI_SCAN_DIR;
  delete process.env.PHP_INI_SCAN_DIR;
  // The execution gateway's provider: the environment it resolved for the launch, and for one of its terminals.
  let observed = null;
  const release = installVibe64ManagedExecutionProvider({
    async runCommand(request, context) {
      observed = { env: context.env, terminal: context.resolveEnv({ id: "terminal-1" }) };
      return { execution: request.execution, ok: true };
    },
    async stopExecution() {
      return { ok: true, scopeEmpty: true };
    }
  });
  t.after(async () => {
    release();
    configureVibe64Host(null);
    if (saved === undefined) delete process.env.VIBE64_USAGE_PHP_MODULE_CACHE;
    else process.env.VIBE64_USAGE_PHP_MODULE_CACHE = saved;
    if (savedScanFolder !== undefined) process.env.PHP_INI_SCAN_DIR = savedScanFolder;
    await rm(root, { force: true, recursive: true });
  });
  const ours = phpUsageScanDirectory();
  await mkdir(ours, { recursive: true });
  await writeFile(path.join(ours, PHP_USAGE_INI_NAME), "extension=/nowhere/vibe64_usage.so\n");
  // A Nix php.withExtensions, as makeWrapper writes it: its own scan folder only while PHP_INI_SCAN_DIR is unset, which
  // holds the extensions it is installed with. It marks a file if anything runs it.
  const ran = path.join(root, "ran");
  const wrapper = async (bin, folder) => {
    await mkdir(bin, { recursive: true });
    await mkdir(folder, { recursive: true });
    await writeFile(path.join(bin, "php"), `#!/bin/sh\necho "$0" >> '${ran}'\n` +
      `export PHP_INI_SCAN_DIR=\${PHP_INI_SCAN_DIR-'${folder}'}\necho "Scan for additional .ini files in: $PHP_INI_SCAN_DIR"\n`,
    { mode: 0o755 });
  };
  // The host's PHP runtime pack, and the project's own php, first on a PATH its Env names.
  const packs = path.join(root, "packs");
  const packFolder = path.join(root, "pack-php", "lib");
  await wrapper(path.join(packs, "php", "bin"), packFolder);
  const projectBin = path.join(root, "project", "bin");
  await wrapper(projectBin, path.join(root, "project", "php.d"));
  configureVibe64Host({ runtimePackRoot: packs });
  const phpRun = { id: "php-run", label: "PHP run", web: false, available: true, disabledReason: "", runtimes: ["php"], parameters: [] };
  const { call } = await recorder(t, { targets: [...TARGETS, phpRun] });
  await call("start", { targetId: "output:php-run" });
  // As the Output launcher starts it: the recorder for the launch's variables, then the gateway, which resolves the
  // launch's PATH for its runtimes.
  const launched = async (environment) => {
    const usageLaunch = launchOf({ outputTargetId: "php-run", environment });
    const result = await runVibe64Command({
      command: "php",
      env: () => ({ ...usageLaunch.environment }),
      mode: "pty",
      purpose: "output",
      runtimes: ["php"],
      usageRecordingEnvironment: usageLaunch.usageRecordingEnvironment
    });
    assert.equal(result.ok, true, result.error);
    return observed;
  };
  const { env, terminal } = await launched({ PATH: `${projectBin}${path.delimiter}${process.env.PATH}` });
  // The pack's own folder follows the module's, for the launch and each terminal, so the extensions it is installed
  // with keep loading; never the project's php's.
  assert.equal(env.PHP_INI_SCAN_DIR, `${ours}${path.delimiter}${packFolder}`);
  assert.equal(terminal.PHP_INI_SCAN_DIR, `${ours}${path.delimiter}${packFolder}`);
  // A value the launch sets is all PHP reads without recording, and stays as it is.
  assert.equal((await launched({ PHP_INI_SCAN_DIR: "/project/php.d" })).terminal.PHP_INI_SCAN_DIR,
    `${ours}${path.delimiter}/project/php.d`);
  await assert.rejects(readFile(ran, "utf8"), { code: "ENOENT" }, "the server ran a php");
});

test("a recording appends its logs to no file but its own, and a refused append stops no other line", async (t) => {
  const { call, root, warnings } = await recorder(t);
  const { recording } = await call("start", { targetId: "preview" });
  const directory = launchOf({ web: true, outputTargetId: "web" }).environment.VIBE64_USAGE_RECORDING_DIR;
  const outside = path.join(root, "outside.ndjson");
  await writeFile(outside, "");
  await symlink(outside, path.join(directory, "interactions.ndjson"));
  await call("recordInteraction", { recordingId: recording.id, id: "i_0001", at: new Date().toISOString(), label: "button" });
  assert.equal(await readFile(outside, "utf8"), "");
  assert.ok(warnings.some((message) => /could not append/u.test(message)), JSON.stringify(warnings));
  // The refused append is logged, and the recording's next line is still written.
  activeUsageRecording(SCOPE, SESSION_ID).proxyRequest({ method: "GET", path: "/api/after" }).finish({ status: 200 });
  await waitFor(() => readFile(path.join(directory, "requests.ndjson"), "utf8").catch(() => ""),
    (text) => text.includes("/api/after"), "the next request line");
});

test("request paths keep no query and hide long ids and tokens, and still match their routes", async (t) => {
  const { call } = await recorder(t);
  const { recording } = await call("start", { targetId: "preview" });
  const directory = launchOf({ web: true, outputTargetId: "web" }).environment.VIBE64_USAGE_RECORDING_DIR;
  const active = activeUsageRecording(SCOPE, SESSION_ID);
  const paths = {
    "/reset/3f2b8c9d4e5f6a7b8c9d0e1f2a3b4c5d?next=/home": "/reset/[redacted]",
    "/api/notes/123e4567-e89b-12d3-a456-426614174000": "/api/notes/[redacted]",
    "/files/s/AbCdEfGh1234_-IjKlMnOp5678/view": "/files/s/[redacted]/view",
    "/api/notes/42/comments/7": "/api/notes/42/comments/7",
    "/api/app/demo/architecture-inspection": "/api/app/demo/architecture-inspection",
    "/api/sessions/session-one": "/api/sessions/session-one"
  };
  for (const requestPath of Object.keys(paths)) active.proxyRequest({ method: "GET", path: requestPath }).finish({ status: 200 });
  const log = path.join(directory, "requests.ndjson");
  const logged = await waitFor(async () => (await readFile(log, "utf8").catch(() => "")).trim().split("\n").filter(Boolean),
    (lines) => lines.length === 6, "the request log");
  assert.deepEqual(logged.map((line) => JSON.parse(line).path), Object.values(paths));
  // A path a tracer labelled itself is shown the same way.
  const trace = tracer(directory);
  await trace.ready();
  await trace.hit("l_4242_1", "local-request", "POST /verify/eyJhbGciOiJIUzI1NiJ9xyz123");
  const rows = await waitFor(async () => (await call("readRequests", { recordingId: recording.id })).requests,
    (value) => value.length === 1, "the local request");
  assert.equal(rows[0].path, "/verify/[redacted]");
  // A replaced segment still matches its route's parameter.
  const scan = { entries: [{ kind: "route", title: "GET /api/notes/:noteId" }, { kind: "route", title: "GET /files/s/:token/view" }] };
  assert.deepEqual(matchRoutes(scan, { requests: [{ method: "GET", path: "/api/notes/[redacted]" }, { method: "GET", path: "/files/s/[redacted]/view" }] }).templates,
    ["/api/notes/:noteId", "/files/s/:token/view"]);
});

test("targets list Preview and each terminal Output target with what can be recorded", async (t) => {
  const { call } = await recorder(t);
  const expected = await readJson(new URL("../fixtures/usage-map/recording/api/targets.json", import.meta.url));
  assert.deepEqual(await call("readTargets"), expected);
});

test("a Preview recording numbers requests, follows its tracers and stops with results", async (t) => {
  const { call, current, published, starts } = await recorder(t);
  const { recording } = await call("start", { targetId: "preview" });
  assert.equal(recording.state, "starting");
  assert.deepEqual(recording.target, { id: "preview", kind: "web", label: "Preview" });
  assert.deepEqual(recording.tracers, [{ runtime: "nodejs", state: "starting", reason: "" }]);
  await waitFor(async () => starts.length, (count) => count === 1, "the Preview restart");
  assert.deepEqual(starts[0], { restartPreview: true, requestedBy: "usage-recording" });
  await assert.rejects(call("start", { targetId: "preview" }), { statusCode: 409, code: "vibe64_usage_recording_active" });

  // Every web launch of the session carries the recorder; terminal targets do not.
  assert.equal(launchOf({ web: false, outputTargetId: "sessions-cli" }), null);
  const launch = launchOf({ web: true, outputTargetId: "web", environment: { PYTHONPATH: "/app" } });
  const directory = launch.environment.VIBE64_USAGE_RECORDING_DIR;
  assert.equal(launch.environment.VIBE64_USAGE_TARGET_KIND, "web");
  assert.equal(launch.usageRecordingPreload, await realpath(nodejs.prepare({}).nodePreload));
  assert.equal("NODE_OPTIONS" in launch.environment, false);
  const stored = await readJson(path.join(directory, "recording.json"));
  assert.equal(stored.target.label, "Preview");
  assert.deepEqual(await readJson(path.join(directory, "control.json")), { state: "recording" });
  assert.equal((await stat(directory)).mode & 0o7777, 0o2770);

  // The proxy's numbering: sequential ids, a valid interaction only, no query.
  const active = activeUsageRecording(SCOPE, SESSION_ID);
  const first = active.proxyRequest({ method: "get", path: "/api/sessions?token=secret#x", interaction: "i_0001" });
  const second = active.proxyRequest({ method: "POST", path: "/api/sessions", interaction: "i_1;drop" });
  assert.deepEqual([first.requestId, first.interaction, second.requestId, second.interaction], ["r_000001", "i_0001", "r_000002", null]);
  first.finish({ status: 200 });
  second.finish({ status: 201 });

  const trace = tracer(directory);
  await trace.ready();
  await trace.hit("r_000001");
  const recordingNow = await waitFor(current, (value) => value?.state === "recording" && value.counts.requests === 1, "recording");
  assert.deepEqual(recordingNow.tracers, [{ runtime: "nodejs", state: "ready", reason: "" }]);
  // The state changes before its record is written and published.
  await waitFor(async () => published.some((event) => event.realtime.payload.state === "recording" && event.realtime.payload.projectSlug === "demo"),
    Boolean, "the recording event");
  assert.equal(published.at(-1).realtime.event, "vibe64.usage-recording.changed");
  assert.deepEqual(published.at(-1).realtime.audience, { room: `vibe64:project:demo:session:${SESSION_ID}` });

  // Stop always agrees at once, and again.
  const stopping = (await call("stop", { recordingId: recording.id })).recording;
  assert.equal(stopping.state, "stopping");
  assert.equal(stopping.stopReason, "person");
  assert.equal((await call("stop", { recordingId: recording.id })).recording.state, "stopping");
  assert.deepEqual(await readJson(path.join(directory, "control.json")), { state: "stopping" });
  assert.equal(activeUsageRecording(SCOPE, SESSION_ID), null);
  await trace.idle();
  const stopped = await waitFor(current, (value) => value?.state === "stopped", "stopped");
  assert.equal(stopped.stopReason, "person");
  assert.deepEqual(stopped.tracers, [{ runtime: "nodejs", state: "idle", reason: "" }]);
  assert.equal((await call("stop", { recordingId: recording.id })).recording.state, "stopped");

  const requests = await call("readRequests", { recordingId: recording.id });
  assert.deepEqual(requests.requests.map(({ id, method, path: requestPath, status, functionCount }) => ({ id, method, path: requestPath, status, functionCount })),
    [{ id: "r_000001", method: "GET", path: "/api/sessions", status: 200, functionCount: 1 }]);
  assert.equal((await call("readRequests", { recordingId: recording.id, includeEmpty: true })).requests.length, 2);
  assert.deepEqual((await call("readRequestFunctions", { recordingId: recording.id, requestId: "r_000001" })).functions,
    [{ path: "lib/routes.mjs", hash: HASH, name: "listSessions", start: { line: 3, column: 1 }, end: { line: 6, column: 2 }, count: 2, plumbing: false }]);
  assert.ok((await readdir(directory)).includes("index.json"));

  await call("dismiss", { recordingId: recording.id });
  assert.equal(await current(), null);
  assert.equal((await call("list")).recordings[0].dismissedAt !== null, true);
  assert.deepEqual(await call("delete", { recordingId: recording.id }), { ok: true });
  assert.deepEqual((await call("list")).recordings, []);
});

test("module and asset loads are counted, and a full request log says so", async (t) => {
  const { call, current } = await recorder(t);
  const { recording } = await call("start", { targetId: "preview" });
  assert.deepEqual(recording.requestLog, { assets: 0, full: false });
  const directory = launchOf({ web: true }).environment.VIBE64_USAGE_RECORDING_DIR;
  const active = activeUsageRecording(SCOPE, SESSION_ID);
  // Every append to the request log, to compare a burst of 3 lines with one of 19,997; while held, an append waits.
  const appends = [];
  let held = null;
  const realOpen = fs.open;
  fs.open = async (target, flags, ...rest) => {
    if (String(target).endsWith("requests.ndjson") && typeof flags === "number" && flags & fs.constants.O_APPEND) {
      appends.push(target);
      await held?.promise;
    }
    return realOpen(target, flags, ...rest);
  };
  syncBuiltinESMExports();
  t.after(() => { held?.resolve(); fs.open = realOpen; syncBuiltinESMExports(); });
  const assets = [
    { path: "/@vite/client" }, { path: "/@fs/app/node_modules/vue/index.js" }, { path: "/@id/virtual:icons" },
    { path: "/node_modules/.vite/deps/vue.js" }, { path: "/src/App.vue" }, { path: "/src/main.ts" },
    { path: "/api/logo", fetchDest: "image" }, { path: "/theme", fetchDest: "style" },
    { path: "/fonts/inter", fetchDest: "font" }, { path: "/api/bundle", fetchDest: "script" }
  ];
  for (const asset of assets) assert.equal(active.proxyRequest({ method: "GET", ...asset }), null, asset.path);
  // Requests a page makes itself are listed, whatever their path looks like.
  const listed = [
    active.proxyRequest({ method: "GET", path: "/", fetchDest: "document" }),
    active.proxyRequest({ method: "GET", path: "/api/config.js", fetchDest: "empty" }),
    active.proxyRequest({ method: "POST", path: "/api/sessions" })
  ];
  assert.deepEqual(listed.map((request) => request.requestId), ["r_000001", "r_000002", "r_000003"]);
  listed.forEach((request) => request.finish({ status: 200 }));
  assert.deepEqual((await current()).requestLog, { assets: 10, full: false });
  const logged = await waitFor(async () => (await readFile(path.join(directory, "requests.ndjson"), "utf8").catch(() => "")).trim().split("\n").filter(Boolean),
    (lines) => lines.length === 3, "three logged requests");
  assert.deepEqual(logged.map((line) => JSON.parse(line).path), ["/", "/api/config.js", "/api/sessions"]);
  const appendsForThree = appends.length;

  // The log keeps its line limit, and the recording says it stopped logging.
  held = Promise.withResolvers();
  for (let index = 3; index < 20_000; index += 1) active.proxyRequest({ method: "GET", path: "/api/ping" }).finish({ status: 204 });
  assert.equal((await current()).requestLog.full, false);
  const unlogged = active.proxyRequest({ method: "GET", path: "/api/late" });
  unlogged.finish({ status: 200 });
  assert.deepEqual((await current()).requestLog, { assets: 10, full: true });
  const trace = tracer(directory);
  await trace.ready();
  await trace.hit(unlogged.requestId);
  await waitFor(current, (value) => value?.state === "recording", "recording");
  assert.equal((await call("stop", { recordingId: recording.id })).recording.requestLog.full, true);
  await trace.idle();
  // A stop waits for the lines queued before it: while their append is held, past the stop's idle wait (150 ms here)
  // after which a stop that did not wait would have ended, the recording is still stopping.
  // jskit-test: fixed-wait - the window, past the stop's 150 ms idle wait, in which a stop held behind its queued lines must still be stopping: service.js finish() awaits the queued appends (entry.writes) before its idle loop with no event or state saying it waits there, and a stop that did not wait would end through file reads and writes, not a timer a mock clock could hold; an event or recording state for "waiting for queued lines" would let the test wait for it
  await delay(500);
  assert.equal((await current()).state, "stopping");
  held.resolve();
  await waitFor(current, (value) => value?.state === "stopped", "stopped");
  // Its log then holds every line queued before the stop, in the order the requests finished, and the 19,997 lines
  // that queued together took as many appends as the first 3.
  const lines = (await readFile(path.join(directory, "requests.ndjson"), "utf8")).split("\n").filter(Boolean);
  assert.equal(lines.length, 20_000);
  assert.ok(lines.every((line, index) => JSON.parse(line).seq === index + 1), "the log is in finishing order");
  assert.equal(appends.length - appendsForThree, appendsForThree, "a burst of lines is one append, however long");
  const { requests } = await call("readRequests", { recordingId: recording.id });
  // A request the full log missed still shows what ran, without a made-up path.
  assert.deepEqual(requests.map(({ id, method, path: requestPath }) => ({ id, method, path: requestPath })),
    [{ id: unlogged.requestId, method: null, path: null }]);
  assert.equal((await readJson(path.join(directory, "recording.json"))).requestLog.full, true);
});

test("a recording keeps the scan it ran against: the Machine City's architecture.sourceHash", async (t) => {
  const { call, sourceRoot } = await recorder(t);
  const sourceHash = `sha256:${"a".repeat(64)}`;
  // Genesis writes sorted keys, so sourceHash follows large sections, and
  // look-alike keys sit deeper and in strings.
  const files = Array.from({ length: 2000 }, (_, index) => ({ path: `src/f${index}.js`, sourceHash: `sha256:${"b".repeat(64)}`, text: "\\\"{[\"sourceHash\":\"x\"]}" }));
  const city = { architecture: { callWeb: null, files, program: { sourceHash: `sha256:${"c".repeat(64)}` }, sourceHash, subsystems: [] }, schema: "genesis.machine-city.v1" };
  await mkdir(path.join(sourceRoot, ".genesis"), { recursive: true });
  await writeFile(path.join(sourceRoot, ".genesis/machine-city.json"), JSON.stringify(city));
  assert.ok(JSON.stringify(city).indexOf(`"sourceHash":"${sourceHash}"`) > 256 * 1024);
  const { recording } = await call("start", { targetId: "preview" });
  assert.equal(recording.sourceIdentity, sourceHash);
  await call("stop", { recordingId: recording.id });
});

test("a recording takes no scan from a Machine City reached through a link out of the source", async (t) => {
  const { call, root, sourceRoot } = await recorder(t);
  const outside = path.join(root, "private-genesis");
  await mkdir(outside);
  await writeFile(path.join(outside, "machine-city.json"), JSON.stringify({ architecture: { sourceHash: `sha256:${"d".repeat(64)}` } }));
  await symlink(outside, path.join(sourceRoot, ".genesis"));
  const { recording } = await call("start", { targetId: "preview" });
  assert.equal(recording.sourceIdentity, null, "the recording read a Machine City outside the source");
  await call("stop", { recordingId: recording.id });
});

test("stop during starting succeeds, and a session that ends stops its recording", async (t) => {
  const { call, current } = await recorder(t);
  const { recording } = await call("start", { targetId: "preview" });
  assert.equal((await call("stop", { recordingId: recording.id })).recording.state, "stopping");
  const stopped = await waitFor(current, (value) => value?.state === "stopped", "stopped");
  assert.equal(stopped.stopReason, "person");
  assert.deepEqual(stopped.tracers, [{ runtime: "nodejs", state: "unavailable", reason: NOT_LOADED }]);

  const next = (await call("start", { targetId: "preview" })).recording;
  await inProject(() => stopActiveUsageRecording(SCOPE, SESSION_ID));
  const ended = await waitFor(current, (value) => value?.id === next.id && value.state === "stopped", "session end");
  assert.equal(ended.stopReason, "session-ended");
});

test("a dismiss while a recording saves that it stopped keeps both the stop and the dismissal", async (t) => {
  const { call, service, starts } = await recorder(t);
  const recordingId = (await call("start", { targetId: "preview" })).recording.id;
  await waitFor(async () => starts.length, (count) => count === 1, "the Preview restart");
  const directory = launchOf({ web: true }).environment.VIBE64_USAGE_RECORDING_DIR;
  // The record that says the recording stopped waits, written but not yet in place, until a dismiss has been asked.
  const reached = Promise.withResolvers();
  const held = Promise.withResolvers();
  let holding = true;
  const realRename = fs.rename;
  fs.rename = async (from, to, ...rest) => {
    if (holding && String(to).endsWith("recording.json") && JSON.parse(await readFile(from, "utf8")).state === "stopped") {
      holding = false;
      reached.resolve();
      await held.promise;
    }
    return realRename(from, to, ...rest);
  };
  syncBuiltinESMExports();
  t.after(() => { held.resolve(); fs.rename = realRename; syncBuiltinESMExports(); });

  await call("stop", { recordingId });
  await reached.promise;
  const dismissing = call("dismiss", { recordingId });
  // One turn of the event loop: the dismiss has read the recording it changes.
  await new Promise((resolve) => setImmediate(resolve));
  held.resolve();
  await dismissing;
  await service.close();
  const stored = await readJson(path.join(directory, "recording.json"));
  assert.deepEqual([stored.state, stored.stopReason, typeof stored.dismissedAt], ["stopped", "person", "string"]);
});

// A recording an earlier run of the service saved, stopped, with its trace and, when given, its index.
async function savedRecording(sessionRoot, id, { index = null } = {}) {
  const directory = path.join(sessionRoot, "usage-recordings", id);
  await mkdir(directory, { recursive: true });
  const startedAt = new Date(Date.now() - 60_000).toISOString();
  await writeFile(path.join(directory, "recording.json"), JSON.stringify({
    schema: "vibe64.usage-recording.v1", id, sessionId: SESSION_ID, state: "stopped",
    target: { id: "preview", kind: "web", label: "Preview" }, runtimes: ["nodejs"], tracers: [], startedAt,
    stoppedAt: startedAt, stopReason: "person", counts: { requests: 1, functions: 1 }, truncated: false, dismissedAt: null, sourceIdentity: null
  }));
  const trace = tracer(directory);
  await trace.ready();
  await trace.hit("r_000001");
  await trace.idle();
  if (index) await writeFile(path.join(directory, "index.json"), JSON.stringify(index));
  return directory;
}

// Counts the opens of each saved recording's file of this name, by recording. A recording's files are opened through
// its folder held open (/proc/self/fd/<n>/<name> on Linux), so the recording is the folder that path leads to.
function countOpens(t, name) {
  const opened = new Map();
  const realOpen = fs.open;
  fs.open = async (target, ...options) => {
    if (path.basename(String(target)) === name) {
      const id = path.basename(await realpath(path.dirname(String(target))));
      opened.set(id, (opened.get(id) || 0) + 1);
    }
    return realOpen(target, ...options);
  };
  syncBuiltinESMExports();
  t.after(() => { fs.open = realOpen; syncBuiltinESMExports(); });
  return (id) => opened.get(id) || 0;
}

test("reads of a stopped recording at once share one reading of its trace, for 1 read as for 3", async (t) => {
  const { call, sessionRoot } = await recorder(t);
  const opens = countOpens(t, "hits-nodejs-4242.ndjson");
  const readsFor = async (id, reads) => {
    await savedRecording(sessionRoot, id);
    const answers = await Promise.all(Array.from({ length: reads }, () => call("readRequestFunctions", { recordingId: id, requestId: "r_000001" })));
    assert.deepEqual(answers.map((answer) => answer.functions.map((fn) => fn.name)), Array.from({ length: reads }, () => ["listSessions"]));
    return opens(id);
  };
  assert.equal(await readsFor("rec_threethreethreethree", 3), await readsFor("rec_oneoneoneoneoneoneon", 1));
});

test("a stopped recording's pages of requests read its index once, for 1 page as for 5", async (t) => {
  const { call, sessionRoot } = await recorder(t);
  const opens = countOpens(t, "index.json");
  const requests = Array.from({ length: 50 }, (_, index) => ({
    id: `r_${String(index + 1).padStart(6, "0")}`, method: "GET", path: `/api/items/${index}`, status: 200,
    startedAt: new Date(Date.parse("2026-10-30T10:00:00.000Z") + index * 1000).toISOString(), durationMs: 1, interaction: null,
    functionCount: 1, fileCount: 1
  }));
  const index = { schema: "vibe64.usage-recording.v1", counts: { requests: 50, functions: 1 }, requests };
  const opensFor = async (id, pages) => {
    await savedRecording(sessionRoot, id, { index });
    const read = [];
    for (let page = 0; page < pages; page += 1) {
      read.push(...(await call("readRequests", { recordingId: id, cursor: String(page * 10), limit: 10 })).requests.map((row) => row.id));
    }
    assert.deepEqual(read, requests.slice(0, pages * 10).map((row) => row.id), "the pages come from the index, in order");
    return opens(id);
  };
  assert.equal(await opensFor("rec_fivefivefivefivefive", 5), await opensFor("rec_oneoneoneoneoneoneon", 1));
});

test("deleting a recording that still records stops it, and removes its folder only once its last writes are done", async (t) => {
  const { call, current, published, warnings } = await recorder(t);
  const { recording } = await call("start", { targetId: "preview" });
  const directory = launchOf({ web: true }).environment.VIBE64_USAGE_RECORDING_DIR;
  activeUsageRecording(SCOPE, SESSION_ID).proxyRequest({ method: "GET", path: "/api/sessions" }).finish({ status: 200 });
  // A tracer that never goes idle: the stop waits out its idle wait before it writes the recording's last files.
  const trace = tracer(directory);
  await trace.ready();
  await trace.hit("r_000001");
  await waitFor(current, (value) => value?.state === "recording" && value.counts.requests === 1, "recording");
  assert.deepEqual(await call("delete", { recordingId: recording.id }), { ok: true });
  // The stop had finished, its last state saved and published, before the folder went: nothing it writes later
  // can land in a folder that is gone, or bring it back.
  const states = published.filter((event) => event.realtime.payload.recordingId === recording.id).map((event) => event.realtime.payload.state);
  assert.deepEqual(states.slice(-2), ["stopping", "stopped"]);
  assert.equal(activeUsageRecording(SCOPE, SESSION_ID), null);
  await assert.rejects(stat(directory), { code: "ENOENT" });
  assert.deepEqual((await call("list")).recordings, []);
  assert.equal(await current(), null);
  assert.deepEqual(warnings, []);
});

test("server shutdown stops every running recording, so none stays registered", async (t) => {
  const { call, current, service } = await recorder(t);
  const { recording } = await call("start", { targetId: "preview" });
  assert.equal(activeUsageRecording(SCOPE, SESSION_ID).recordingId, recording.id);
  await service.close();
  assert.equal(activeUsageRecording(SCOPE, SESSION_ID), null);
  const stopped = await current();
  assert.deepEqual([stopped.id, stopped.state, stopped.stopReason], [recording.id, "stopped", "error"]);
});

test("a terminal target records its run and stops when it exits", async (t) => {
  const { call, current, starts } = await recorder(t);
  await assert.rejects(call("start", { targetId: "output:sessions-cli", parameters: { unknown: "1" } }),
    { statusCode: 422, code: "vibe64_usage_recording_parameters_invalid" });
  const { recording } = await call("start", { targetId: "output:sessions-cli", parameters: { limit: "5" } });
  await waitFor(async () => starts.length, (count) => count === 1, "the target start");
  assert.deepEqual(starts[0], {
    forceRestart: true, outputParameters: { limit: "5" }, outputTargetId: "sessions-cli", requestedBy: "usage-recording"
  });
  assert.equal(launchOf({ web: true, outputTargetId: "web" }), null);
  const launch = launchOf({ web: false, outputTargetId: "sessions-cli" });
  assert.equal(launch.environment.VIBE64_USAGE_TARGET_KIND, "terminal");
  // Parameter values are passed to the launch only, never stored.
  const directory = launch.environment.VIBE64_USAGE_RECORDING_DIR;
  assert.equal((await readFile(path.join(directory, "recording.json"), "utf8")).includes("\"5\""), false);
  const trace = tracer(directory, 77);
  await trace.ready();
  await trace.hit("run_77", "run");
  launch.exited();
  const stopped = await waitFor(current, (value) => value?.state === "stopped", "target exit");
  assert.equal(stopped.stopReason, "target-exited");
  assert.equal(stopped.counts.requests, 1);
  const { requests } = await call("readRequests", { recordingId: recording.id });
  assert.deepEqual(requests.map(({ id, method, path: requestPath }) => ({ id, method, path: requestPath })),
    [{ id: "run_77", method: null, path: "List sessions" }]);

  // A run that exits without loading the recorder has nothing to show.
  await call("start", { targetId: "output:sessions-cli" });
  await waitFor(async () => starts.length, (count) => count === 2, "the second start");
  launchOf({ web: false, outputTargetId: "sessions-cli" }).exited();
  const unavailable = await waitFor(current, (value) => value?.state === "unavailable", "unavailable");
  assert.deepEqual(unavailable.tracers, [{ runtime: "nodejs", state: "unavailable", reason: NOT_LOADED }]);
});

test("recordings stop at their duration, request and size limits, and on a read error", async (t) => {
  await t.test("time-limit", async (t2) => {
    const { call, current } = await recorder(t2, { timing: { durationMs: 80 } });
    await call("start", { targetId: "preview" });
    assert.equal((await waitFor(current, (value) => value?.state === "stopped", "time limit")).stopReason, "time-limit");
  });
  await t.test("request-limit", async (t2) => {
    const { call, current } = await recorder(t2);
    await call("start", { targetId: "preview" });
    const trace = tracer(launchOf({ web: true }).environment.VIBE64_USAGE_RECORDING_DIR);
    await trace.ready();
    const lines = [];
    for (let index = 1; index <= 2000; index += 1) {
      const scope = `r_${String(index).padStart(6, "0")}`;
      lines.push({ type: "scope", scope, kind: "request", startedAt: new Date().toISOString() }, { type: "hits", scope, counts: [[0, 1]] });
    }
    await trace.write(lines);
    const stopped = await waitFor(current, (value) => value?.state === "stopped", "request limit");
    assert.equal(stopped.stopReason, "request-limit");
    assert.equal(stopped.counts.requests, 2000);
  });
  await t.test("size-limit", async (t2) => {
    // The service's cap, lowered through its `limits` option so the test writes kilobytes.
    const { call, current } = await recorder(t2, { limits: { ...USAGE_RECORDING_LIMITS, hitsBytesPerRecording: 256 * 1024 } });
    await call("start", { targetId: "preview" });
    const directory = launchOf({ web: true }).environment.VIBE64_USAGE_RECORDING_DIR;
    const diagnostic = `${JSON.stringify({ type: "diagnostic", code: "PARSE_FAILED", path: `lib/${"x".repeat(60 * 1024)}.mjs` })}\n`;
    for (const pid of [11, 12, 13]) {
      const trace = tracer(directory, pid);
      await trace.ready();
      await appendFile(trace.file, diagnostic.repeat(2));
    }
    assert.equal((await waitFor(current, (value) => value?.state === "stopped", "size limit", 15_000)).stopReason, "size-limit");
  });
  await t.test("error", { skip: process.getuid?.() === 0 ? "a root process reads any file, so chmod 0 cannot make a read fail: run this file as a user other than root (no declared run does, so one that runs as root has no proof of the error stop)" : false }, async (t2) => {
    const { call, current } = await recorder(t2);
    await call("start", { targetId: "preview" });
    const trace = tracer(launchOf({ web: true }).environment.VIBE64_USAGE_RECORDING_DIR);
    await trace.ready();
    await chmod(trace.file, 0);
    assert.equal((await waitFor(current, (value) => value?.state === "stopped", "read error")).stopReason, "error");
  });
});

test("a target that cannot start or never loads the recorder ends without results", async (t) => {
  await t.test("launch refused", async (t2) => {
    const { call, current } = await recorder(t2, { startResult: () => ({ ok: false, error: "Output target is disabled." }) });
    await call("start", { targetId: "preview" });
    const failed = await waitFor(current, (value) => value?.state === "failed", "failure");
    assert.deepEqual(failed.tracers, [{ runtime: "nodejs", state: "failed", reason: "Output target is disabled." }]);
    assert.equal(activeUsageRecording(SCOPE, SESSION_ID), null);
  });
  await t.test("recorder never ready", async (t2) => {
    const { call, current } = await recorder(t2, { timing: { readyMs: 100 } });
    await call("start", { targetId: "preview" });
    const unavailable = await waitFor(current, (value) => value?.state === "unavailable", "readiness timeout");
    assert.deepEqual(unavailable.tracers, [{ runtime: "nodejs", state: "unavailable", reason: NOT_LOADED }]);
  });
  await t.test("recorder explains itself", async (t2) => {
    const { call, current } = await recorder(t2, { timing: { readyMs: 150 } });
    await call("start", { targetId: "preview" });
    const trace = tracer(launchOf({ web: true }).environment.VIBE64_USAGE_RECORDING_DIR);
    await trace.write([
      { type: "header", schema: "vibe64.usage-trace.v1", runtime: "nodejs", runtimeVersion: "20.1.0", pid: 4242, startedAt: new Date().toISOString() },
      { type: "diagnostic", code: "NODE_TOO_OLD" }
    ]);
    const unavailable = await waitFor(current, (value) => value?.state === "unavailable", "diagnostic");
    assert.equal(unavailable.tracers[0].reason, "Recording needs Node.js 22.15 or later.");
  });
  await t.test("previously started Preview", async (t2) => {
    const { call, starts } = await recorder(t2, {
      startResult: (input) => (input.restartPreview ? { ok: false, code: "vibe64_preview_not_started", error: "No Preview yet." } : { ok: true })
    });
    await call("start", { targetId: "preview" });
    await waitFor(async () => starts.length, (count) => count === 2, "the first Preview start");
    assert.deepEqual(starts[1], { ensurePreview: true, outputTargetId: "web", requestedBy: "usage-recording" });
  });
});

test("start is refused for inactive sessions, unknown or unavailable targets and by the host", async (t) => {
  const archived = await recorder(t, { status: "archived" });
  await assert.rejects(archived.call("start", { targetId: "preview" }), { statusCode: 409, code: "vibe64_usage_recording_session_inactive" });
  const decisions = [];
  const refused = await recorder(t, {
    admission: async (input) => {
      decisions.push(input);
      return { admitted: false, reason: "Another recording is running in demo. Stop it first." };
    }
  });
  await assert.rejects(refused.call("start", { targetId: "nope" }), { statusCode: 422, code: "vibe64_usage_recording_target_unknown" });
  await assert.rejects(refused.call("start", { targetId: "output:docs" }), { statusCode: 422, message: "Recording not available for `go`" });
  await assert.rejects(refused.call("start", { targetId: "preview", parameters: { limit: "1" } }), { statusCode: 422 });
  await assert.rejects(refused.call("start", { targetId: "preview" }), {
    statusCode: 503,
    code: "vibe64_usage_recording_refused",
    message: "Another recording is running in demo. Stop it first.",
    details: { reason: "Another recording is running in demo. Stop it first." }
  });
  assert.deepEqual(decisions, [{ sessionId: SESSION_ID, projectSlug: "demo", targetKind: "web", runtimes: ["nodejs"] }]);
  // A refusal starts nothing and writes nothing.
  assert.deepEqual(await readdir(path.join(refused.sessionRoot)), []);
});

test("interactions are recorded only while Preview records, validated and capped", async (t) => {
  const { call, current } = await recorder(t);
  const { recording } = await call("start", { targetId: "preview" });
  assert.equal(recording.highestInteraction, 0);
  const directory = launchOf({ web: true }).environment.VIBE64_USAGE_RECORDING_DIR;
  const interaction = (id, extra = {}) => call("recordInteraction", {
    recordingId: recording.id, id, at: "2026-10-30T10:00:19.800Z", label: "button \"Add\"", componentFile: "src/components/SessionList.vue", ...extra
  });
  const taken = (nextInteraction) => ({ statusCode: 409, code: "vibe64_usage_recording_interaction_taken", details: { nextInteraction } });
  assert.deepEqual(await interaction("i_0001"), { ok: true });
  assert.equal((await current()).highestInteraction, 1, "a Preview page that loads now continues after i_0001");
  // A page that numbered from the start again (a reload, a second tab) is
  // refused, with the next free number.
  await assert.rejects(interaction("i_0001"), taken(2));
  for (const invalid of [{ componentFile: "/etc/passwd" }, { componentFile: "../x.vue" }, { at: "yesterday" }, { label: "x".repeat(81) }, { kind: "hover" }]) {
    await assert.rejects(interaction("i_0002", invalid), { statusCode: 422 }, JSON.stringify(invalid));
  }
  await assert.rejects(interaction("x_0002"), { statusCode: 422 });
  for (let index = 2; index <= 499; index += 1) await interaction(`i_${String(index).padStart(4, "0")}`, index === 2 ? { kind: "enter" } : {});
  assert.deepEqual(await interaction("i_0700"), { ok: true });
  assert.equal((await current()).highestInteraction, 700, "the highest number, not the count");
  await assert.rejects(interaction("i_0002"), taken(701));
  await assert.rejects(interaction("i_0501"), { statusCode: 422, code: "vibe64_usage_recording_interaction_limit" });
  const lines = (await readFile(path.join(directory, "interactions.ndjson"), "utf8")).trim().split("\n");
  assert.equal(lines.length, 500);
  assert.deepEqual(JSON.parse(lines[0]), { id: "i_0001", at: "2026-10-30T10:00:19.800Z", label: "button \"Add\"", kind: "click", componentFile: "src/components/SessionList.vue" });
  assert.equal(JSON.parse(lines[1]).kind, "enter");
  await call("stop", { recordingId: recording.id });
  await waitFor(current, (value) => value?.state === "stopped", "stopped");
  await assert.rejects(interaction("i_0600"), { statusCode: 409 });
});

test("a recording left running by an earlier server process ends as an error", async (t) => {
  const { call, sessionRoot } = await recorder(t);
  const directory = path.join(sessionRoot, "usage-recordings", "rec_abcdefghijklmnopqrst");
  await mkdir(directory, { recursive: true });
  const startedAt = new Date().toISOString();
  await writeFile(path.join(directory, "recording.json"), JSON.stringify({
    schema: "vibe64.usage-recording.v1", id: "rec_abcdefghijklmnopqrst", sessionId: SESSION_ID, state: "recording",
    target: { id: "preview", kind: "web", label: "Preview" }, runtimes: ["nodejs"], tracers: [], startedAt,
    stoppedAt: null, stopReason: null, counts: { requests: 0, functions: 0 }, truncated: false, dismissedAt: null, sourceIdentity: null
  }));
  await writeFile(path.join(directory, "control.json"), JSON.stringify({ state: "recording" }));
  const { recording } = await call("readCurrent");
  assert.equal(recording.state, "stopped");
  assert.equal(recording.stopReason, "error");
  assert.deepEqual(await readJson(path.join(directory, "control.json")), { state: "stopping" });
  assert.equal((await readJson(path.join(directory, "recording.json"))).state, "stopped");
});

test("reading the current recording reads each saved recording once, and stopping one reads only it", async (t) => {
  const { call, sessionRoot } = await recorder(t);
  const ids = ["rec_aaaaaaaaaaaaaaaaaaaa", "rec_bbbbbbbbbbbbbbbbbbbb", "rec_cccccccccccccccccccc"];
  for (const [index, id] of ids.entries()) {
    const directory = path.join(sessionRoot, "usage-recordings", id);
    await mkdir(directory, { recursive: true });
    const startedAt = new Date(Date.now() - (index + 1) * 60_000).toISOString();
    await writeFile(path.join(directory, "recording.json"), JSON.stringify({
      schema: "vibe64.usage-recording.v1", id, sessionId: SESSION_ID, state: index === 0 ? "recording" : "stopped",
      target: { id: "preview", kind: "web", label: "Preview" }, runtimes: ["nodejs"], tracers: [], startedAt,
      stoppedAt: index === 0 ? null : startedAt, stopReason: index === 0 ? null : "person", counts: { requests: 0, functions: 0 },
      truncated: false, dismissedAt: null, sourceIdentity: null
    }));
  }
  const opened = [];
  const realOpen = fs.open;
  fs.open = async (target, ...options) => {
    // A record is opened through its recording's folder held open (/proc/self/fd/<n>/recording.json on Linux), so
    // the recording is the folder that path leads to.
    if (String(target).endsWith("recording.json")) opened.push(path.basename(await realpath(path.dirname(String(target)))));
    return realOpen(target, ...options);
  };
  syncBuiltinESMExports();
  try {
    assert.equal((await call("readCurrent")).recording.stopReason, "error");
    assert.deepEqual(opened.toSorted(), ids, "retention's read of each recording is the read the current one comes from");

    opened.length = 0;
    assert.equal((await call("stop", { recordingId: ids[1] })).recording.state, "stopped");
    assert.deepEqual(opened, [ids[1]], "stopping a saved recording reads no other recording");
  } finally { fs.open = realOpen; syncBuiltinESMExports(); }
});

test("a usage recordings folder swapped for a link is refused, and nothing it leads to is changed", async (t) => {
  const { call, root, sessionRoot } = await recorder(t);
  const outside = path.join(root, "private");
  const expired = path.join(outside, "rec_aaaaaaaaaaaaaaaaaaaa");
  await mkdir(expired, { recursive: true, mode: 0o700 });
  await chmod(outside, 0o700);
  await writeFile(path.join(expired, "recording.json"), JSON.stringify({
    schema: "vibe64.usage-recording.v1", id: "rec_aaaaaaaaaaaaaaaaaaaa", sessionId: SESSION_ID, state: "stopped",
    target: { id: "preview", kind: "web", label: "Preview" }, runtimes: ["nodejs"], tracers: [],
    startedAt: "2020-01-01T00:00:00.000Z", stoppedAt: "2020-01-01T00:00:01.000Z", stopReason: "person",
    counts: { requests: 0, functions: 0 }, truncated: false, dismissedAt: null, sourceIdentity: null
  }));
  await symlink(outside, path.join(sessionRoot, "usage-recordings"));
  const readCurrent = await call("readCurrent").catch((error) => error);
  const start = await call("start", { targetId: "preview" }).catch((error) => error);
  assert.deepEqual(await readdir(outside), ["rec_aaaaaaaaaaaaaaaaaaaa"], "a recording was made or removed outside the session");
  assert.equal((await stat(outside)).mode & 0o7777, 0o700, "the folder the link leads to was made group-writable");
  assert.equal(readCurrent.code, "vibe64_path_root_link");
  assert.equal(start.code, "vibe64_path_link");
});

test("a recording whose control file cannot be replaced still ends, and no stop rejects", async (t) => {
  // A stop started by a timer or an exiting target is awaited by nobody: a rejection there would end the server.
  const rejections = [];
  const onRejection = (reason) => rejections.push(reason);
  process.on("unhandledRejection", onRejection);
  t.after(() => process.off("unhandledRejection", onRejection));
  // The recorded application can write in its recording's folder: a control.json it made a folder that is not empty
  // (here holding a folder) cannot be replaced by a rename.
  const blockControl = async (directory) => {
    await rm(path.join(directory, "control.json"), { force: true });
    await mkdir(path.join(directory, "control.json", "held"), { recursive: true });
  };
  const ended = async (current, id, state) => waitFor(current, (value) => value?.id === id && value.state === state, state);

  await t.test("a stop the person asks for", async (t2) => {
    const { call, current, warnings } = await recorder(t2);
    const { recording } = await call("start", { targetId: "preview" });
    await blockControl(launchOf({ web: true }).environment.VIBE64_USAGE_RECORDING_DIR);
    assert.equal((await call("stop", { recordingId: recording.id })).recording.state, "stopping");
    assert.equal((await ended(current, recording.id, "stopped")).stopReason, "person");
    assert.equal(activeUsageRecording(SCOPE, SESSION_ID), null);
    assert.ok(warnings.some((message) => /could not tell its tracers to stop/u.test(message)), JSON.stringify(warnings));
    // The session records again.
    await call("start", { targetId: "preview" });
  });
  await t.test("a run that exits", async (t2) => {
    const { call, current } = await recorder(t2);
    const { recording } = await call("start", { targetId: "output:sessions-cli" });
    const launch = launchOf({ web: false, outputTargetId: "sessions-cli" });
    await blockControl(launch.environment.VIBE64_USAGE_RECORDING_DIR);
    launch.exited();
    await ended(current, recording.id, "unavailable");
  });
  await t.test("a launch that fails", async (t2) => {
    const launched = Promise.withResolvers();
    const { call, current } = await recorder(t2, { startResult: () => launched.promise });
    const { recording } = await call("start", { targetId: "preview" });
    await blockControl(launchOf({ web: true }).environment.VIBE64_USAGE_RECORDING_DIR);
    launched.resolve({ ok: false, error: "Output target is disabled." });
    await ended(current, recording.id, "failed");
    assert.equal(activeUsageRecording(SCOPE, SESSION_ID), null);
  });
  await t.test("a recording an earlier server process left running", async (t2) => {
    const { call, sessionRoot } = await recorder(t2);
    const directory = path.join(sessionRoot, "usage-recordings", "rec_abcdefghijklmnopqrst");
    await mkdir(directory, { recursive: true });
    await writeFile(path.join(directory, "recording.json"), JSON.stringify({
      schema: "vibe64.usage-recording.v1", id: "rec_abcdefghijklmnopqrst", sessionId: SESSION_ID, state: "recording",
      target: { id: "preview", kind: "web", label: "Preview" }, runtimes: ["nodejs"], tracers: [], startedAt: new Date().toISOString(),
      stoppedAt: null, stopReason: null, counts: { requests: 0, functions: 0 }, truncated: false, dismissedAt: null, sourceIdentity: null
    }));
    await blockControl(directory);
    const { recording } = await call("readCurrent");
    assert.deepEqual([recording.state, recording.stopReason], ["stopped", "error"]);
  });
  assert.deepEqual(rejections, []);
});

test("a session's recordings are its project's own, when another project has a session of the same id", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-usage-projects-"));
  const sessions = new Map();
  for (const slug of ["demo", "shop"]) {
    const sourceRoot = path.join(root, slug, "state/sessions/active", SESSION_ID, "source");
    const sessionRoot = path.join(root, slug, "state/roots", SESSION_ID);
    await mkdir(sourceRoot, { recursive: true });
    await mkdir(sessionRoot, { recursive: true });
    sessions.set(slug, {
      sessionId: SESSION_ID, status: "active", sessionRoot,
      metadata: { source_kind: "session_clone", source_path: sourceRoot, source_path_authority: "managed_session_source" }
    });
  }
  const service = createService({
    admission: admitUsageRecording,
    events: { publish: async () => {} },
    logger: { warn: () => {} },
    // Each project's runtime opens that project's session.
    project: { createRuntime: async () => {
      const session = sessions.get(currentProjectRequestContext()?.slug);
      return { getSession: async () => session };
    } },
    terminals: {
      usageRecordingTargets: async () => ({ ok: true, previewTargetId: "web", targets: TARGETS }),
      startOutputTargetTerminal: async () => ({ ok: true })
    },
    timing: { durationMs: 60_000, eventMs: 0, pollMs: 10, readyMs: 5000, stopIdleMs: 150 }
  });
  t.after(async () => {
    try {
      await service.close();
    } finally {
      await rm(root, { force: true, recursive: true });
    }
  });
  const inProjectNamed = (slug) => (method, input = {}) => runWithProjectRequestContext({ slug },
    () => service[method]({ sessionId: SESSION_ID, ...input }));
  const shop = inProjectNamed("shop");
  const demo = inProjectNamed("demo");
  const { recording } = await shop("start", { targetId: "preview" });
  assert.equal((await demo("readCurrent")).recording, null, "demo's session showed shop's recording");
  assert.deepEqual((await demo("list")).recordings, []);
  const notFound = { statusCode: 404, code: "vibe64_usage_recording_not_found" };
  for (const method of ["stop", "dismiss", "delete", "readRequests"]) {
    await assert.rejects(demo(method, { recordingId: recording.id }), notFound, method);
  }
  // Shop's recording runs on, untouched.
  assert.equal(activeUsageRecording("project:shop", SESSION_ID)?.recordingId, recording.id);
  const shopCurrent = (await shop("readCurrent")).recording;
  assert.deepEqual([shopCurrent.id, shopCurrent.state, shopCurrent.dismissedAt], [recording.id, "starting", null]);
});

test("an old recording that cannot be removed fails neither a start nor a read of the current recording", async (t) => {
  const expiredId = "rec_aaaaaaaaaaaaaaaaaaaa";
  // Its folder cannot be removed: what the recorded application leaves in it can be another account's.
  const realRmdir = fs.rmdir;
  fs.rmdir = async (target, ...rest) => {
    if (String(target).endsWith(expiredId)) throw Object.assign(new Error(`EACCES: permission denied, rmdir '${target}'`), { code: "EACCES" });
    return realRmdir(target, ...rest);
  };
  syncBuiltinESMExports();
  t.after(() => { fs.rmdir = realRmdir; syncBuiltinESMExports(); });
  const { call, current, sessionRoot, starts, warnings } = await recorder(t);
  const expired = path.join(sessionRoot, "usage-recordings", expiredId);
  await mkdir(expired, { recursive: true });
  await writeFile(path.join(expired, "recording.json"), JSON.stringify({
    schema: "vibe64.usage-recording.v1", id: expiredId, sessionId: SESSION_ID, state: "stopped",
    target: { id: "preview", kind: "web", label: "Preview" }, runtimes: ["nodejs"], tracers: [],
    startedAt: "2020-01-01T00:00:00.000Z", stoppedAt: "2020-01-01T00:00:01.000Z", stopReason: "person",
    counts: { requests: 0, functions: 0 }, truncated: false, dismissedAt: null, sourceIdentity: null
  }));
  const { recording } = await call("start", { targetId: "preview" });
  await waitFor(async () => starts.length, (count) => count === 1, "the Preview restart");
  assert.equal((await current()).id, recording.id);
  assert.ok(warnings.some((message) => /could not remove an old recording/u.test(message)), JSON.stringify(warnings));
});

test("deleting a recording the server cannot remove is refused in plain words and logged, never a raw file error", async (t) => {
  const keptId = "rec_bbbbbbbbbbbbbbbbbbbb";
  // Its folder cannot be removed: what the recorded application leaves in it can be another account's.
  const realRmdir = fs.rmdir;
  fs.rmdir = async (target, ...rest) => {
    if (String(target).endsWith(keptId)) throw Object.assign(new Error(`EACCES: permission denied, rmdir '${target}'`), { code: "EACCES" });
    return realRmdir(target, ...rest);
  };
  syncBuiltinESMExports();
  t.after(() => { fs.rmdir = realRmdir; syncBuiltinESMExports(); });
  const { call, sessionRoot, warnings } = await recorder(t);
  const kept = path.join(sessionRoot, "usage-recordings", keptId);
  await mkdir(kept, { recursive: true });
  const startedAt = new Date().toISOString();
  await writeFile(path.join(kept, "recording.json"), JSON.stringify({
    schema: "vibe64.usage-recording.v1", id: keptId, sessionId: SESSION_ID, state: "stopped",
    target: { id: "preview", kind: "web", label: "Preview" }, runtimes: ["nodejs"], tracers: [],
    startedAt, stoppedAt: startedAt, stopReason: "person",
    counts: { requests: 0, functions: 0 }, truncated: false, dismissedAt: null, sourceIdentity: null
  }));
  await assert.rejects(call("delete", { recordingId: keptId }), (error) => {
    assert.equal(error.status ?? error.statusCode, 409);
    assert.equal(error.code, "vibe64_usage_recording_delete_failed");
    assert.match(error.message, /cannot remove/u);
    assert.doesNotMatch(error.message, /EACCES|rmdir|usage-recordings/u);
    return true;
  });
  assert.ok(warnings.some((message) => /could not delete a recording/u.test(message)), JSON.stringify(warnings));
});
