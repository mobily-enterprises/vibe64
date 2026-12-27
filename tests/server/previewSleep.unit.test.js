import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import fs, { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import http from "node:http";
import { syncBuiltinESMExports } from "node:module";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import test from "node:test";
import { createActionCatalogue } from "@jskit-ai/kernel/server/actions";
import { createVibe64ActionPolicy } from "@local/vibe64-core/server/actionContext";
import { writeJsonFileAtomic } from "@local/vibe64-core/server/atomicFile";
import { VIBE64_SERVICE_DATA_ROOT_ENV } from "@local/vibe64-core/server/studioRoots";
import { configureIsolatedStudioProjectContext } from "./isolatedStudioContext.js";
import { VIBE64_RUNTIME_NAMESPACE_ENV } from "@local/studio-terminal-core/server/studioRuntimeIdentity";
import { installVibe64ManagedExecutionProvider } from "../../packages/vibe64-execution/src/server/managedExecution.js";
import { closeTerminalSessionsForNamespace, readTerminalSession, startTerminalSession } from "../../packages/vibe64-execution/src/server/engines/terminalSessions.js";
import { Vibe64TerminalsFeature } from "../../packages/vibe64-terminals/src/server/Vibe64TerminalsFeature.js";
import {
  createLaunchPreviewProxyRegistry,
  previewPublicSocketPath
} from "../../packages/vibe64-terminals/src/server/launchPreviewProxy.js";
import { __testables as previewHeaderTestables } from "../../packages/vibe64-terminals/src/server/launchPreviewHeaders.js";
import { PREVIEW_PROXY_TOKEN_QUERY_PARAM } from "../../packages/vibe64-terminals/src/shared/launchPreviewProtocol.js";
import { outputTargetTerminalNamespace } from "../../packages/vibe64-terminals/src/server/terminalShared.js";
import { readSleepingPreviews } from "../../packages/vibe64-terminals/src/server/previewSleepRecord.js";
import { Vibe64SessionRuntime } from "../../packages/vibe64-runtime/src/server/runtime.js";

// The server configures the Studio project context before any feature reads it.
await configureIsolatedStudioProjectContext();
process.env[VIBE64_RUNTIME_NAMESPACE_ENV] = "unit-owner";

const PUBLIC_ORIGIN = "https://v64preview-abcdef123456.shop.preview.example";
const EDITOR_ORIGIN = "https://shop.editor.example";
const { previewTokenCookieName } = previewHeaderTestables;
const claudeSelection = JSON.stringify({ engineId: "claude", agentId: "claude", modelId: "sonnet", modelProviderId: "anthropic",
  variantId: "high", catalogRevision: `sha256:${"a".repeat(64)}` });

// One project with one active session, as projectRuntimeDormancySweep.unit.test.js sets it up, and the Preview sockets
// in a folder of the test's own under /tmp (a socket path holds at most 107 bytes). `startFeature` starts a terminals
// feature on it, as a server start does; each one shuts down, and the files go, when the test ends. `listProjects(n)`
// makes the catalogue list n projects: the session's ("shop") and closed ones with nothing asleep, each in a context
// of its own whose runtime state is empty. `sessionListings` counts every listing of a project's sessions, full or
// summaries, and `sessionReads` names each session read on its own. `addOpenSessions(n)` adds n more active sessions,
// none asleep, and answers their ids; `writeAgentRuns(sessionId, n)` gives a session n finished agent runs.
async function startSleepFixture(t) {
  const cleanups = [];
  t.after(async () => {
    for (const cleanup of cleanups.reverse()) await cleanup();
  });
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-preview-sleep-"));
  cleanups.push(() => rm(root, { force: true, recursive: true }));
  const socketDir = await mkdtemp(path.join("/tmp", "v64-sleep-"));
  cleanups.push(() => rm(socketDir, { force: true, recursive: true }));
  const runtimeRoot = path.join(root, "runtime"), targetRoot = path.join(root, "project");
  await mkdir(targetRoot, { recursive: true });
  cleanups.push(installVibe64ManagedExecutionProvider({
    async stopExecution() { return { ok: true }; },
    async runCommand() { return { ok: false, code: "test_no_commands", error: "no commands in this test" }; }
  }));
  const runtime = new Vibe64SessionRuntime({
    projectContextRoot: targetRoot,
    projectRuntimeRoot: runtimeRoot,
    promptEnvironment: process.env,
    inspectSourceByDefault: false
  });
  let sessionListings = 0;
  for (const listing of ["listSessions", "listSessionSummaries"]) {
    const list = runtime[listing].bind(runtime);
    runtime[listing] = (...input) => {
      sessionListings += 1;
      return list(...input);
    };
  }
  const sessionReads = [];
  const getSessionWithoutSource = runtime.getSessionWithoutSource.bind(runtime);
  runtime.getSessionWithoutSource = (sessionId, ...input) => {
    sessionReads.push(sessionId);
    return getSessionWithoutSource(sessionId, ...input);
  };
  let otherSlugs = [];
  let contextSlug = "shop";
  const otherRuntimeRoot = () => path.join(root, "other-runtimes", contextSlug);
  const project = {
    createSessionStore() { return {}; },
    async createRuntime() {
      if (contextSlug === "shop") return runtime;
      const none = async () => { sessionListings += 1; return []; };
      return { stateRoot: otherRuntimeRoot(), listSessions: none, listSessionSummaries: none };
    },
    createRuntimeWithoutSource(options) { return this.createRuntime(options); },
    currentProjectRuntimeRoot() { return contextSlug === "shop" ? runtimeRoot : otherRuntimeRoot(); },
    currentTargetRoot() { return targetRoot; },
    async listPracticeProjectSlugs() { return []; },
    async listProjects() {
      return { ok: true, projects: [{ slug: "shop", runtime: { open: true } }, ...otherSlugs.map((slug) => ({ slug, runtime: { open: false } }))] };
    },
    async readCurrentProject() { return { slug: "shop" }; },
    currentProjectSlug() { return "shop"; },
    async readEnv() { return { env: { records: [] }, ok: true }; },
    async runInProjectContext(slug, operation) {
      const outer = contextSlug;
      contextSlug = slug;
      try {
        return await operation();
      } finally {
        contextSlug = outer;
      }
    },
    async saveEnvUserValues() { return { ok: true }; }
  };
  async function createOpenSession(sessionId) {
    const created = await runtime.store.createSession({ sessionId, runtimeKind: "genesis", metadata: { assistant_selection: claudeSelection } });
    const sourcePath = path.join(root, "session-sources", "sessions", "active", sessionId, "source");
    await mkdir(sourcePath, { recursive: true });
    await runtime.store.writeMetadataValue(sessionId, "source_path", sourcePath);
    await runtime.store.writeMetadataValue(sessionId, "source_path_authority", "managed_session_source");
    await runtime.store.writeMetadataValue(sessionId, "source_kind", "session_clone");
    await runtime.store.writeStatus(sessionId, "active");
    return created;
  }
  const session = await createOpenSession("2026-12-21_09-00-00");
  let addedSessions = 0;
  const env = { [VIBE64_SERVICE_DATA_ROOT_ENV]: path.join(root, "services"), VIBE64_PREVIEW_PROXY_SOCKET_DIR: socketDir };
  async function startFeature() {
    const dependencies = {
      actionCatalogue: createActionCatalogue({ policy: createVibe64ActionPolicy({ localhostCheckBypassed: false }) }), env,
      events: { async publish(event) { return event; } },
      fastify: { addHook() {}, get() {} }, http: { router: { register() {} } },
      logger: { error() {}, info() {}, warn() {} },
      project, uploads: { readSingleMultipartFile() {} }
    };
    const outputs = await Vibe64TerminalsFeature.setup(dependencies, { profile: "test" });
    let stopped = false;
    const shutdown = async () => {
      if (stopped) return;
      stopped = true;
      await Vibe64TerminalsFeature.shutdown(dependencies, { outputs, profile: "test" });
    };
    cleanups.push(shutdown);
    return { shutdown, terminals: outputs.terminals };
  }
  // The Preview's app is a real process the tests start in the session's namespace: whatever way a test ends, it stops
  // (a cleanup that runs before the feature's shutdown and the folders' removal).
  cleanups.push(() => closeTerminalSessionsForNamespace(outputTargetTerminalNamespace(session.sessionId)));
  return {
    async addOpenSessions(count) {
      const added = [];
      for (let index = 0; index < count; index += 1) {
        addedSessions += 1;
        added.push((await createOpenSession(`2026-12-21_10-00-${String(addedSessions).padStart(2, "0")}`)).sessionId);
      }
      return added;
    },
    async writeAgentRuns(sessionId, count) {
      const folder = runtime.store.paths(sessionId).agentRunsRoot;
      await mkdir(folder, { recursive: true });
      await Promise.all(Array.from({ length: count }, (_, index) => writeFile(path.join(folder, `run_${index}.json`),
        JSON.stringify({ events: [], id: `run_${index}`, state: "completed", updatedAt: "2026-12-21T10:00:00.000Z" }))));
    },
    listProjects(count) {
      otherSlugs = Array.from({ length: count - 1 }, (_, index) => `closed-${index + 1}`);
    },
    metadata: (name) => runtime.store.readMetadataValue(session.sessionId, name),
    readSession: () => runtime.getSessionWithoutSource(session.sessionId),
    runtimeRoot,
    sessionListings: () => sessionListings,
    sessionReads: () => [...sessionReads],
    sleepingPreviews: () => readSleepingPreviews(runtimeRoot),
    sessionId: session.sessionId,
    socketPath: previewPublicSocketPath(PUBLIC_ORIGIN, env),
    startFeature
  };
}

/**
 * What the Preview's address answers, through its socket as the host's ingress reaches it: by default a page load
 * without the Preview's access.
 * @param {string} socketPath
 * @param {{ headers?: Record<string, string | undefined>, method?: string, path?: string }} [request]
 */
function visitPreview(socketPath, { headers = {}, method = "GET", path: requestPath = "/" } = {}) {
  return new Promise((resolve, reject) => {
    const request = http.request({
      // A header given as undefined is one the request leaves out.
      headers: Object.fromEntries(Object.entries({
        accept: "text/html", host: new URL(PUBLIC_ORIGIN).host, "sec-fetch-dest": "document", ...headers
      }).filter(([, value]) => value !== undefined)),
      method,
      path: requestPath,
      socketPath
    }, (response) => {
      let body = "";
      response.setEncoding("utf8");
      response.on("data", (chunk) => { body += chunk; });
      response.on("end", () => resolve({
        body,
        contentType: response.headers["content-type"],
        retryAfter: response.headers["retry-after"],
        setCookie: response.headers["set-cookie"] || [],
        status: response.statusCode,
        waking: response.headers["x-vibe64-waking"]
      }));
    });
    request.on("error", reject);
    request.end();
  });
}

/** The answer's status and Retry-After alone. */
async function visitStatus(socketPath, request) {
  const { retryAfter, status } = await visitPreview(socketPath, request);
  return { retryAfter, status };
}

// A sleeping Preview's address refuses a page load without its access, as the Preview awake does, and wakes nothing.
const REFUSED = { retryAfter: undefined, status: 403 };

test("idle cleanup puts a running Preview to sleep at its address, a restart listens there again, and a Close retires it", async (t) => {
  const fixture = await startSleepFixture(t);
  const first = await fixture.startFeature();
  const namespace = outputTargetTerminalNamespace(fixture.sessionId);
  const run = startTerminalSession({
    args: ["-e", "setInterval(() => {}, 1000)"],
    command: process.execPath,
    commandPreview: "preview app",
    metadata: { outputPresentationKind: "web", previewPublicOrigin: PUBLIC_ORIGIN },
    namespace
  });
  assert.equal(readTerminalSession(run.id, { namespace }).status, "running");
  await first.terminals.openProjectRuntime();

  const idle = await first.terminals.closeDormantProjectRuntimes({ nowMs: Date.now() + 31 * 60 * 1000 });
  assert.deepEqual(idle.results.map((result) => [result.reason, result.dormant, result.ok]), [["idle-timeout", true, true]]);
  assert.notEqual(readTerminalSession(run.id, { namespace }).status, "running", "the app stops with its project");
  assert.match(await fixture.metadata("output_target_preview_asleep"), /^\d{4}-\d{2}-\d{2}T/u);
  assert.equal(await fixture.metadata("output_target_preview_asleep_origin"), PUBLIC_ORIGIN);
  // The hash of the access the Preview had, so a restart's sleeping proxy still admits it: never the token itself.
  assert.match(await fixture.metadata("output_target_preview_asleep_token_hash"), /^[a-f0-9]{64}$/u);
  assert.notEqual(await fixture.metadata("output_target_preview_stopped"), "true", "sleep is no Stop");
  assert.deepEqual(await visitStatus(fixture.socketPath), REFUSED);

  // A read that finds the project closed leaves the sleeping Preview listening.
  const closedStatus = await first.terminals.outputTargetStatus(fixture.sessionId);
  assert.equal(closedStatus.preview.state, "project_closed");
  assert.deepEqual(await visitStatus(fixture.socketPath), REFUSED);

  await first.shutdown();
  assert.equal(existsSync(fixture.socketPath), false, "the server's stop closes the address");
  const restarted = await fixture.startFeature();
  const recovered = await restarted.terminals.recoverSleepingPreviews();
  assert.deepEqual(recovered, { failed: [], ok: true, reopened: [{ projectSlug: "shop", sessionId: fixture.sessionId }] });
  assert.deepEqual(await visitStatus(fixture.socketPath), REFUSED);

  const closed = await restarted.terminals.closeProjectRuntime({ reason: "project-close" });
  assert.equal(closed.ok, true);
  assert.equal(existsSync(fixture.socketPath), false, "a Close someone asks for retires the sleeping Preview");
  assert.equal(await fixture.metadata("output_target_preview_asleep"), "");
  assert.equal(await fixture.metadata("output_target_preview_asleep_token_hash"), "", "a Close ends the access it had");
  assert.deepEqual((await restarted.terminals.recoverSleepingPreviews()).reopened, []);
});

// A web Preview running in the fixture's session, as a launch leaves it, put to sleep by the project's idle cleanup.
async function putRunningPreviewToSleep(fixture, terminals) {
  startTerminalSession({
    args: ["-e", "setInterval(() => {}, 1000)"],
    command: process.execPath,
    commandPreview: "preview app",
    metadata: { outputPresentationKind: "web", previewPublicOrigin: PUBLIC_ORIGIN },
    namespace: outputTargetTerminalNamespace(fixture.sessionId)
  });
  await terminals.openProjectRuntime();
  const idle = await terminals.closeDormantProjectRuntimes({ nowMs: Date.now() + 31 * 60 * 1000 });
  assert.deepEqual(idle.results.map((result) => [result.dormant, result.ok]), [[true, true]]);
  assert.equal(existsSync(fixture.socketPath), true);
}

test("archiving a session closes its sleeping Preview and ends the sleep", async (t) => {
  const fixture = await startSleepFixture(t);
  const { terminals } = await fixture.startFeature();
  await putRunningPreviewToSleep(fixture, terminals);

  // As the archive stops a session's work: with the session it read.
  await terminals.closeSessionTerminals(fixture.sessionId, { session: await fixture.readSession() });
  assert.equal(existsSync(fixture.socketPath), false, "nothing answers at the archived session's Preview address");
  assert.equal(await fixture.metadata("output_target_preview_asleep"), "");
  assert.equal(await fixture.metadata("output_target_preview_asleep_origin"), "");
  assert.equal(await fixture.metadata("output_target_preview_asleep_token_hash"), "");
});

test("a restart's recovery reads one small record per project and lists no project's sessions, however many projects there are", async (t) => {
  const fixture = await startSleepFixture(t);
  const first = await fixture.startFeature();
  await putRunningPreviewToSleep(fixture, first.terminals);
  assert.deepEqual(await fixture.sleepingPreviews(), [fixture.sessionId], "falling asleep names the session in its project's record");
  await first.shutdown();

  const listings = [];
  for (const projectCount of [2, 20]) {
    fixture.listProjects(projectCount);
    const restarted = await fixture.startFeature();
    const before = fixture.sessionListings();
    assert.deepEqual(await restarted.terminals.recoverSleepingPreviews(),
      { failed: [], ok: true, reopened: [{ projectSlug: "shop", sessionId: fixture.sessionId }] });
    listings.push(fixture.sessionListings() - before);
    assert.deepEqual(await visitStatus(fixture.socketPath), REFUSED);
    await restarted.shutdown();
  }
  assert.deepEqual(listings, [0, 0], "recovery lists no project's sessions, with 2 projects or 20");
});

test("a sleep that a Close or a Stop ends leaves its project's record, and recovery drops an entry whose session no longer sleeps", async (t) => {
  const fixture = await startSleepFixture(t);
  const { terminals } = await fixture.startFeature();

  await putRunningPreviewToSleep(fixture, terminals);
  assert.deepEqual(await fixture.sleepingPreviews(), [fixture.sessionId]);
  assert.equal((await terminals.closeProjectRuntime({ reason: "project-close" })).ok, true);
  assert.equal(await fixture.metadata("output_target_preview_asleep"), "");
  assert.deepEqual(await fixture.sleepingPreviews(), [], "a Close ends the sleep and its entry");

  await putRunningPreviewToSleep(fixture, terminals);
  assert.deepEqual(await fixture.sleepingPreviews(), [fixture.sessionId]);
  assert.equal((await terminals.stopOutputTargetTerminal(fixture.sessionId, "")).ok, true);
  assert.equal(await fixture.metadata("output_target_preview_asleep"), "");
  assert.deepEqual(await fixture.sleepingPreviews(), [], "a Stop ends the sleep and its entry");

  // An entry left behind, as a sleep's write interrupted after its entry would leave it, is dropped and reopens nothing.
  await writeJsonFileAtomic(path.join(fixture.runtimeRoot, "runtime", "sleeping-previews.json"), { sessionIds: [fixture.sessionId] });
  assert.deepEqual(await terminals.recoverSleepingPreviews(), { failed: [], ok: true, reopened: [] });
  assert.deepEqual(await fixture.sleepingPreviews(), []);
});

// The session's metadata is the truth, and a restart's recovery repairs the record (outputTargetMetadata.js,
// writeSleepingPreviewRecord): a sleep, Close or Stop that meets a record it cannot read changes the session all the
// same, leaves the record as it is, and warns.
test("a sleep, Close or Stop that meets an unreadable sleeping Previews record goes on, leaving the record as it is, with a warning", async (t) => {
  const fixture = await startSleepFixture(t);
  const { terminals } = await fixture.startFeature();
  const recordPath = path.join(fixture.runtimeRoot, "runtime", "sleeping-previews.json");
  await mkdir(path.dirname(recordPath), { recursive: true });
  await writeFile(recordPath, "{ not json");
  const warn = t.mock.method(console, "warn", () => {});
  const recordWarnings = () => warn.mock.calls.map((call) => String(call.arguments[0]))
    .map((message) => /sleeping Previews record .* could not (name|drop) /u.exec(message)?.[1]).filter(Boolean);

  await putRunningPreviewToSleep(fixture, terminals);
  assert.match(await fixture.metadata("output_target_preview_asleep"), /^\d{4}-\d{2}-\d{2}T/u, "the sleep is written");
  assert.equal((await terminals.closeProjectRuntime({ reason: "project-close" })).ok, true);
  assert.equal(await fixture.metadata("output_target_preview_asleep"), "", "the Close ends the sleep");

  await putRunningPreviewToSleep(fixture, terminals);
  assert.match(await fixture.metadata("output_target_preview_asleep"), /^\d{4}-\d{2}-\d{2}T/u);
  assert.equal((await terminals.stopOutputTargetTerminal(fixture.sessionId, "")).ok, true);
  assert.equal(await fixture.metadata("output_target_preview_asleep"), "", "the Stop ends the sleep");

  assert.equal(await readFile(recordPath, "utf8"), "{ not json", "the record is left for the restart's recovery");
  assert.deepEqual(recordWarnings(), ["name", "drop", "name", "drop"], "each change warns that the record kept its old state");
});

test("a sleeping Previews record that cannot be read is set aside and rebuilt from the project's sessions, never read as empty", async (t) => {
  const fixture = await startSleepFixture(t);
  const first = await fixture.startFeature();
  await putRunningPreviewToSleep(fixture, first.terminals);
  await first.shutdown();
  const recordPath = path.join(fixture.runtimeRoot, "runtime", "sleeping-previews.json");
  await writeFile(recordPath, "{ not json");

  const restarted = await fixture.startFeature();
  const before = fixture.sessionListings();
  const recovered = await restarted.terminals.recoverSleepingPreviews();
  assert.equal(fixture.sessionListings() - before, 1, "the repair lists that one project's sessions once");
  // The repair is reported in `failed`, so the result keeps its shape and a restart's warning names it.
  assert.equal(recovered.ok, false);
  assert.deepEqual(recovered.reopened, [{ projectSlug: "shop", sessionId: fixture.sessionId }]);
  assert.deepEqual(recovered.failed.map(({ ok, projectSlug }) => ({ ok, projectSlug })), [{ ok: false, projectSlug: "shop" }]);
  assert.match(recovered.failed[0].error, /sleeping Previews record .* is not JSON/u);
  const { keptAside, sessionIds } = recovered.failed[0].repaired;
  assert.deepEqual(sessionIds, [fixture.sessionId]);
  assert.equal(path.dirname(keptAside), path.dirname(recordPath));
  assert.match(path.basename(keptAside), /^sleeping-previews\.json\.unreadable-/u);
  assert.equal(await readFile(keptAside, "utf8"), "{ not json", "the unreadable record is kept aside");
  assert.deepEqual(await fixture.sleepingPreviews(), [fixture.sessionId], "the record is written again");
  assert.deepEqual(await visitStatus(fixture.socketPath), REFUSED, "the Preview listens at its address again");
  await restarted.shutdown();

  // The next restart reads the rebuilt record: nothing to repair, no session listed.
  const again = await fixture.startFeature();
  const beforeAgain = fixture.sessionListings();
  assert.deepEqual(await again.terminals.recoverSleepingPreviews(),
    { failed: [], ok: true, reopened: [{ projectSlug: "shop", sessionId: fixture.sessionId }] });
  assert.equal(fixture.sessionListings() - beforeAgain, 0);
});

test("rebuilding an unreadable sleeping Previews record reads none of the project's awake sessions beyond its one listing, with 2 open sessions or 11", async (t) => {
  const fixture = await startSleepFixture(t);
  const first = await fixture.startFeature();
  await putRunningPreviewToSleep(fixture, first.terminals);
  await first.shutdown();
  const recordPath = path.join(fixture.runtimeRoot, "runtime", "sleeping-previews.json");

  const awakeReads = [];
  for (const added of [1, 9]) {
    await fixture.addOpenSessions(added);
    await writeFile(recordPath, "{ not json");
    const restarted = await fixture.startFeature();
    const before = fixture.sessionReads().length;
    const recovered = await restarted.terminals.recoverSleepingPreviews();
    awakeReads.push(fixture.sessionReads().slice(before).filter((sessionId) => sessionId !== fixture.sessionId).length);
    assert.deepEqual(recovered.reopened, [{ projectSlug: "shop", sessionId: fixture.sessionId }]);
    assert.deepEqual(recovered.failed[0].repaired.sessionIds, [fixture.sessionId], "the rebuilt record names the sleeping session alone");
    await restarted.shutdown();
  }
  assert.deepEqual(awakeReads, [0, 0], "the awake sessions are judged from their listing, with 1 of them or 10");
});

// Agent-run files are never pruned while a session lives: the listing that rebuilds the record judges each session from
// its status and metadata, so it reads none of them, at 2 awake sessions of 2 runs or 20 of 50.
test("rebuilding an unreadable sleeping Previews record reads no session's agent runs, however many sessions and runs", async (t) => {
  const fixture = await startSleepFixture(t);
  const first = await fixture.startFeature();
  await putRunningPreviewToSleep(fixture, first.terminals);
  await first.shutdown();
  const recordPath = path.join(fixture.runtimeRoot, "runtime", "sleeping-previews.json");

  const awake = [];
  const runReads = [];
  for (const [sessions, runs] of [[2, 2], [20, 50]]) {
    awake.push(...await fixture.addOpenSessions(sessions - awake.length));
    await Promise.all(awake.map((sessionId) => fixture.writeAgentRuns(sessionId, runs)));
    await writeFile(recordPath, "{ not json");
    const restarted = await fixture.startFeature();
    // Each run file is opened through its agent-runs folder (sessionListRunReads.unit.test.js counts them the same way).
    let reads = 0;
    const originalOpen = fs.open;
    t.mock.method(fs, "open", async (...args) => {
      if (String(args[0]).includes(`${path.sep}agent-runs`)) reads += 1;
      return originalOpen(...args);
    });
    syncBuiltinESMExports();
    let recovered;
    try {
      recovered = await restarted.terminals.recoverSleepingPreviews();
    } finally {
      t.mock.restoreAll();
      syncBuiltinESMExports();
    }
    runReads.push(reads);
    assert.deepEqual(recovered.failed[0].repaired.sessionIds, [fixture.sessionId], "the rebuilt record names the sleeping session alone");
    await restarted.shutdown();
  }
  assert.deepEqual(runReads, [0, 0], "no agent-run file is read, at 2 sessions of 2 runs or 20 of 50");
});

// The sleeping Preview of one session, as the proxy registry keeps it: the access the Preview had awake (its token, read
// from the address `ensure` gave it), the label its waking page names, and `wake`, which the test supplies. Its socket
// sits in a folder of the test's own under /tmp; the registry closes and the files go when the test ends.
async function startSleepingPreview(t, wake) {
  const socketDir = await mkdtemp(path.join("/tmp", "v64-wake-"));
  const env = { VIBE64_PREVIEW_PROXY_SOCKET_DIR: socketDir };
  const errors = [];
  const logged = [];
  const logger = {
    debug() {}, info() {}, warn() {},
    error(fields, message) {
      errors.push({ fields, message });
      for (const resolve of logged.splice(0)) resolve();
    }
  };
  const registry = createLaunchPreviewProxyRegistry({ env, logger });
  t.after(async () => {
    await registry.closeAll();
    await rm(socketDir, { force: true, recursive: true });
  });
  const awake = await registry.ensure({ editorOrigin: EDITOR_ORIGIN, previewPublicOrigin: PUBLIC_ORIGIN, sessionId: "session-wake" },
    "http://127.0.0.1:9/");
  const token = new URL(awake.href).searchParams.get(PREVIEW_PROXY_TOKEN_QUERY_PARAM);
  assert.equal(await registry.sleep({ label: "Shop & Co", previewPublicOrigin: PUBLIC_ORIGIN, sessionId: "session-wake", wake }), true);
  const socketPath = previewPublicSocketPath(PUBLIC_ORIGIN, env);
  return {
    errors,
    nextError: () => new Promise((resolve) => logged.push(resolve)),
    registry,
    socketPath,
    /** The Preview's address of `requestPath` with its access, as a page there sends it as its Referer. */
    address: (requestPath = "/") => `${PUBLIC_ORIGIN}${requestPath}?${PREVIEW_PROXY_TOKEN_QUERY_PARAM}=${encodeURIComponent(token)}`,
    /** One request with the Preview's access: a page load unless `request` says otherwise. */
    visit: (request = {}) => visitPreview(socketPath, {
      ...request,
      path: `${request.path || "/"}?${PREVIEW_PROXY_TOKEN_QUERY_PARAM}=${encodeURIComponent(token)}`
    })
  };
}

test("one page load wakes a sleeping Preview once, however many arrive while it wakes, and gets the waking page", async (t) => {
  const woken = Promise.withResolvers();
  let wakes = 0;
  const preview = await startSleepingPreview(t, () => {
    wakes += 1;
    return woken.promise;
  });

  const pages = await Promise.all(Array.from({ length: 10 }, () => preview.visit()));
  assert.equal(wakes, 1, "ten page loads at once start one wake");
  for (const page of pages) {
    assert.equal(page.status, 503);
    assert.equal(page.retryAfter, "2");
    assert.equal(page.waking, "preview");
  }
  const [page] = pages;
  assert.match(page.body, /<h1 id="waiting-heading">Waking up Shop &amp; Co<\/h1>/u, "the Preview's name, escaped");
  assert.match(page.body, /This takes a few seconds\. This page carries on by itself\./u);
  assert.match(page.body, /role="status" aria-live="polite"/u);
  assert.match(page.body, /prefers-color-scheme:dark/u);
  assert.match(page.body, /prefers-reduced-motion:reduce/u);
  assert.doesNotMatch(page.body, /(?:src|href)="(?:https?:)?\/\//u, "the page fetches nothing");
  assert.doesNotMatch(page.body, /<html[^>]* data-state="failed"/u);
  woken.resolve({ ok: true });
  assert.equal(preview.errors.length, 0);
});

test("the waking page's checks never wake a sleeping Preview again; only a page load does", async (t) => {
  const woken = Promise.withResolvers();
  let wakes = 0;
  const preview = await startSleepingPreview(t, () => {
    wakes += 1;
    return woken.promise;
  });
  // The waking page's script asks for its own address with Accept: text/html, which the browser names as no document,
  // sent from that address.
  const check = () => preview.visit({ headers: { accept: "text/html", referer: preview.address("/"), "sec-fetch-dest": "empty" } });

  assert.equal((await preview.visit()).waking, "preview");
  assert.equal(wakes, 1);
  // The wake's start answered, yet the Preview still sleeps: its app crashed before it was ready.
  woken.resolve({ ok: true });
  await woken.promise;
  await new Promise(setImmediate);

  const checks = await Promise.all(Array.from({ length: 10 }, check));
  assert.equal(wakes, 1, "ten checks of the waking page start no further wake");
  for (const answer of checks) {
    assert.deepEqual([answer.status, answer.waking], [503, "preview"]);
    assert.doesNotMatch(answer.body, /<html[^>]* data-state="failed"/u);
  }
  assert.equal((await preview.visit()).waking, "preview");
  assert.equal(wakes, 2, "a page load someone makes wakes it again");
});

test("a sleeping Preview that only its waking page's checks reach wakes on the first, and not again once that wake ended", async (t) => {
  const woken = Promise.withResolvers();
  let wakes = 0;
  const preview = await startSleepingPreview(t, () => {
    wakes += 1;
    return woken.promise;
  });
  // A waking page loaded before a server restart, or one the host served, only checks its address, from that address,
  // without the check header: nothing loads it.
  const check = () => preview.visit({ headers: { accept: "text/html", referer: preview.address("/"), "sec-fetch-dest": "empty" } });

  const first = await Promise.all(Array.from({ length: 5 }, check));
  assert.equal(wakes, 1, "the first check wakes a Preview no wake was tried for, once");
  for (const answer of first) assert.deepEqual([answer.status, answer.waking], [503, "preview"]);
  // The wake's start answered, yet the Preview still sleeps: its app crashed before it was ready.
  woken.resolve({ ok: true });
  await woken.promise;
  await new Promise(setImmediate);

  for (let count = 0; count < 5; count += 1) assert.equal((await check()).waking, "preview");
  assert.equal(wakes, 1, "once a wake ended, checks start no other: a crashing app is not started again and again");
});

test("a check that names itself is no page load, even from a browser that sends no Sec-Fetch headers", async (t) => {
  const woken = Promise.withResolvers();
  let wakes = 0;
  const preview = await startSleepingPreview(t, () => {
    wakes += 1;
    return woken.promise;
  });

  const page = await preview.visit();
  assert.equal(wakes, 1);
  // The waking page's script names its checks with the check header.
  assert.match(page.body, /fetch\(location\.href, \{[^}]*headers: \{ Accept: "text\/html", "X-Vibe64-Preview-Check": "1" \}/u);
  woken.resolve({ ok: true });
  await woken.promise;
  await new Promise(setImmediate);

  // A plain-HTTP origin, or an older Safari, sends no Sec-Fetch-Dest: the check header alone tells it from a page load.
  const check = await preview.visit({ headers: { "sec-fetch-dest": undefined, "x-vibe64-preview-check": "1" } });
  assert.deepEqual([check.status, check.waking], [503, "preview"]);
  assert.equal(wakes, 1, "a check wakes nothing once a wake ended");
  assert.equal((await preview.visit({ headers: { "sec-fetch-dest": undefined } })).waking, "preview");
  assert.equal(wakes, 2, "the same request without the check header is a page load, which wakes it");
});

test("a page's own script asking a sleeping Preview for HTML is no check of a waking page, and wakes nothing", async (t) => {
  let wakes = 0;
  const preview = await startSleepingPreview(t, async () => {
    wakes += 1;
    return { ok: true };
  });
  // A tab left open on the app polls a partial (Turbo, htmx, a fetch asking for HTML) from the page it shows.
  const partial = { accept: "text/html, application/xhtml+xml", "sec-fetch-dest": "empty", "sec-fetch-mode": "cors" };
  for (const referer of [preview.address("/dashboard"), undefined]) {
    const answer = await preview.visit({ headers: { ...partial, referer }, path: "/partials/orders" });
    assert.deepEqual([answer.status, answer.retryAfter, answer.waking, answer.contentType],
      [503, "2", undefined, "text/plain; charset=utf-8"]);
  }
  assert.equal(wakes, 0, "the tab's background requests start no Preview nobody looks at");
  assert.equal((await preview.visit()).waking, "preview");
  assert.equal(wakes, 1, "a page load someone makes wakes it");
});

test("a refused page load links the editor the Preview was shown in last, and never a loopback one when another is known", async (t) => {
  const preview = await startSleepingPreview(t, async () => ({ ok: true }));
  // The Preview is put to sleep again after its editors showed it: an old one, a loopback one, the current one, and the
  // loopback one again.
  await preview.registry.closeAll();
  const session = { previewPublicOrigin: PUBLIC_ORIGIN, sessionId: "session-wake" };
  for (const editorOrigin of ["https://old.editor.example", "http://127.0.0.1:3000", EDITOR_ORIGIN, "http://localhost:3000"]) {
    await preview.registry.ensure({ ...session, editorOrigin }, "http://127.0.0.1:9/");
  }
  assert.equal(await preview.registry.sleep({ ...session, wake: async () => ({ ok: true }) }), true);

  const refused = await visitPreview(preview.socketPath);
  assert.equal(refused.status, 403);
  assert.match(refused.body, new RegExp(`<a class="action" href="${EDITOR_ORIGIN}/">Open the editor</a>`, "u"));
});

test("a sleeping Preview's assets, API calls, upgrades and loads without its access wake nothing", async (t) => {
  let wakes = 0;
  const preview = await startSleepingPreview(t, async () => {
    wakes += 1;
    return { ok: true };
  });

  const asset = await preview.visit({ headers: { accept: "*/*", "sec-fetch-dest": "script" }, path: "/assets/app.js" });
  assert.deepEqual([asset.status, asset.retryAfter, asset.waking], [503, "2", undefined]);
  const api = await preview.visit({ headers: { accept: "application/json", "sec-fetch-dest": "empty" }, method: "POST", path: "/api/orders" });
  assert.deepEqual([api.status, api.retryAfter], [503, "2"]);
  const upgrade = await preview.visit({ headers: { connection: "Upgrade", upgrade: "websocket" }, path: "/hmr" });
  assert.equal(upgrade.status, 503);
  // A page load without the Preview's access is told where to open it: the editor the Preview was shown in.
  const refused = await visitPreview(preview.socketPath);
  assert.deepEqual([refused.status, refused.retryAfter, refused.waking], [403, undefined, undefined]);
  assert.match(refused.contentType, /^text\/html/u);
  assert.match(refused.body, /<h1 id="waiting-heading">Open this Preview from the editor<\/h1>/u);
  assert.match(refused.body, new RegExp(`<a class="action" href="${EDITOR_ORIGIN}/">Open the editor</a>`, "u"));
  assert.doesNotMatch(refused.body, /<script/u, "the page asks for nothing");
  const refusedAsset = await visitPreview(preview.socketPath, { headers: { accept: "*/*", "sec-fetch-dest": "script" } });
  assert.deepEqual([refusedAsset.status, refusedAsset.contentType], [403, "text/plain; charset=utf-8"]);
  assert.equal(wakes, 0);
});

test("a wake that fails is logged, the next page load shows the failure, and a later one tries again", async (t) => {
  let wakes = 0;
  const preview = await startSleepingPreview(t, async () => {
    wakes += 1;
    return wakes === 1 ? { ok: false, code: "vibe64_preview_start_failed", error: "The app would not start." } : { ok: true };
  });

  const failure = preview.nextError();
  assert.equal((await preview.visit()).waking, "preview");
  await failure;
  assert.equal(preview.errors.length, 1);
  assert.equal(preview.errors[0].fields.event, "vibe64.preview_sleep.wake_failed");
  assert.equal(preview.errors[0].fields.sessionId, "session-wake");
  assert.match(JSON.stringify(preview.errors[0].fields.error), /The app would not start\./u);

  const failed = await preview.visit();
  assert.deepEqual([failed.status, failed.waking], [503, "preview"]);
  assert.match(failed.body, /<html[^>]* data-state="failed"/u);
  assert.match(failed.body, /This Preview could not wake up\./u);
  assert.match(failed.body, /<button id="waiting-retry" type="button">Try again<\/button>/u);
  assert.equal(wakes, 1, "the page that shows the failure wakes nothing");

  const again = await preview.visit();
  assert.doesNotMatch(again.body, /<html[^>]* data-state="failed"/u);
  assert.equal(wakes, 2, "a later page load tries again");
});

test("a stopped Preview is never woken: Stop closes its sleeping address", async (t) => {
  let wakes = 0;
  const preview = await startSleepingPreview(t, async () => {
    wakes += 1;
    return { ok: true };
  });

  await preview.registry.stop({ sessionId: "session-wake" });
  assert.equal(existsSync(preview.socketPath), false);
  await assert.rejects(preview.visit(), (error) => ["ECONNREFUSED", "ENOENT"].includes(error.code));
  assert.equal(wakes, 0);
});

test("after a server restart a sleeping Preview admits the browsers that held its access, until a Stop or a Close", async (t) => {
  const socketDir = await mkdtemp(path.join("/tmp", "v64-restart-"));
  const env = { VIBE64_PREVIEW_PROXY_SOCKET_DIR: socketDir };
  const registries = [];
  t.after(async () => {
    for (const registry of registries) await registry.closeAll();
    await rm(socketDir, { force: true, recursive: true });
  });
  const startServer = () => {
    const registry = createLaunchPreviewProxyRegistry({ env });
    registries.push(registry);
    return registry;
  };
  const session = { previewPublicOrigin: PUBLIC_ORIGIN, sessionId: "session-restart" };
  let wakes = 0;
  const wake = async () => {
    wakes += 1;
    return { ok: true };
  };
  const cookieName = previewTokenCookieName(PUBLIC_ORIGIN);
  const socketPath = previewPublicSocketPath(PUBLIC_ORIGIN, env);
  /** A request whose browser holds `token` in the Preview's access cookie: a page load unless `request` says otherwise. */
  const visitWith = (token, request = {}) => visitPreview(socketPath, {
    ...request,
    headers: { cookie: `${cookieName}=${token}`, ...request.headers }
  });

  const before = startServer();
  const awake = await before.ensure(session, "http://127.0.0.1:9/");
  const token = new URL(awake.href).searchParams.get(PREVIEW_PROXY_TOKEN_QUERY_PARAM);
  // What falling asleep records of the access: its hash.
  const tokenHash = before.accessTokenHash(session);
  assert.match(tokenHash, /^[a-f0-9]{64}$/u);
  assert.equal(await before.sleep({ ...session, wake }), true);
  await before.closeAll();

  const after = startServer();
  assert.equal(await after.sleep({ ...session, formerTokenHash: tokenHash, wake }), true);
  const stranger = await visitWith("not-the-token");
  assert.deepEqual([stranger.status, stranger.waking], [403, undefined]);
  assert.match(stranger.body, /Open this Preview from the editor/u);
  assert.doesNotMatch(stranger.body, /<a /u, "after a restart the Preview knows no editor to link");
  const strangerAsset = await visitWith("not-the-token", { headers: { accept: "*/*", "sec-fetch-dest": "script" } });
  assert.deepEqual([strangerAsset.status, strangerAsset.body], [403, "Launch preview token is missing or invalid."]);
  assert.equal(wakes, 0, "a refused request wakes nothing");

  const held = await visitWith(token);
  assert.deepEqual([held.status, held.waking], [503, "preview"]);
  assert.equal(wakes, 1, "the cookie from before the restart wakes it");
  // The first answer it gets gives the browser the Preview's current access.
  const current = held.setCookie.map((cookie) => new RegExp(`^${cookieName}=([^;]+)`, "u").exec(cookie)?.[1]).find(Boolean);
  assert.ok(current && current !== token);
  // The waking page's check, as its script sends it, is let in with that access.
  const check = { "sec-fetch-dest": "empty", "x-vibe64-preview-check": "1" };
  assert.equal((await visitWith(current, { headers: check })).waking, "preview");

  // A Stop ends the access from before the restart: the Preview started again admits only its current one.
  await after.stop({ sessionId: session.sessionId });
  await after.ensure(session, "http://127.0.0.1:9/");
  assert.equal((await visitWith(token)).status, 403);
  assert.equal((await visitWith(current)).status, 503, "its current access gets the starting page");
  // A Close ends the session's access altogether.
  await after.retire({ sessionId: session.sessionId });
  assert.equal(await after.sleep({ ...session, wake }), true);
  assert.equal((await visitWith(current)).status, 403);
  assert.equal(wakes, 1);
});

test("a restart's recovery admits the browsers that held the Preview's access even when its new access already exists", async (t) => {
  const socketDir = await mkdtemp(path.join("/tmp", "v64-existing-"));
  const env = { VIBE64_PREVIEW_PROXY_SOCKET_DIR: socketDir };
  const registries = [];
  t.after(async () => {
    for (const registry of registries) await registry.closeAll();
    await rm(socketDir, { force: true, recursive: true });
  });
  const session = { previewPublicOrigin: PUBLIC_ORIGIN, sessionId: "session-existing" };
  let wakes = 0;
  const wake = async () => {
    wakes += 1;
    return { ok: true };
  };
  const socketPath = previewPublicSocketPath(PUBLIC_ORIGIN, env);

  const before = createLaunchPreviewProxyRegistry({ env });
  registries.push(before);
  const awake = await before.ensure(session, "http://127.0.0.1:9/");
  const token = new URL(awake.href).searchParams.get(PREVIEW_PROXY_TOKEN_QUERY_PARAM);
  const tokenHash = before.accessTokenHash(session);
  assert.equal(await before.sleep({ ...session, wake }), true);
  await before.closeAll();

  const after = createLaunchPreviewProxyRegistry({ env });
  registries.push(after);
  // Something asked for the Preview's access (a status read) before recovery put it to sleep again.
  assert.notEqual(after.accessTokenHash(session), tokenHash);
  assert.equal(await after.sleep({ ...session, formerTokenHash: tokenHash, wake }), true);
  const held = await visitPreview(socketPath, { headers: { cookie: `${previewTokenCookieName(PUBLIC_ORIGIN)}=${token}` } });
  assert.deepEqual([held.status, held.waking], [503, "preview"]);
  assert.equal(wakes, 1, "the cookie from before the restart wakes it");
});
