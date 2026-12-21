import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdtemp, mkdir, rm } from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import test from "node:test";
import { createActionCatalogue } from "@jskit-ai/kernel/server/actions";
import { createVibe64ActionPolicy } from "@local/vibe64-core/server/actionContext";
import { VIBE64_SERVICE_DATA_ROOT_ENV } from "@local/vibe64-core/server/studioRoots";
import { configureStudioProjectContext } from "@local/vibe64-core/server/studioProjectContext";
import { VIBE64_RUNTIME_NAMESPACE_ENV } from "@local/studio-terminal-core/server/studioRuntimeIdentity";
import { installVibe64ManagedExecutionProvider } from "../../packages/vibe64-execution/src/server/managedExecution.js";
import { readTerminalSession, startTerminalSession } from "../../packages/vibe64-execution/src/server/engines/terminalSessions.js";
import { Vibe64TerminalsFeature } from "../../packages/vibe64-terminals/src/server/Vibe64TerminalsFeature.js";
import {
  createLaunchPreviewProxyRegistry,
  previewPublicSocketPath
} from "../../packages/vibe64-terminals/src/server/launchPreviewProxy.js";
import { PREVIEW_PROXY_TOKEN_QUERY_PARAM } from "../../packages/vibe64-terminals/src/shared/launchPreviewProtocol.js";
import { outputTargetTerminalNamespace } from "../../packages/vibe64-terminals/src/server/terminalShared.js";
import { Vibe64SessionRuntime } from "../../packages/vibe64-runtime/src/server/runtime.js";

// The server configures the Studio project context before any feature reads it.
configureStudioProjectContext({ env: process.env });
process.env[VIBE64_RUNTIME_NAMESPACE_ENV] = "unit-owner";

const PUBLIC_ORIGIN = "https://v64preview-abcdef123456.shop.preview.example";
const claudeSelection = JSON.stringify({ engineId: "claude", agentId: "claude", modelId: "sonnet", modelProviderId: "anthropic",
  variantId: "high", catalogRevision: `sha256:${"a".repeat(64)}` });

// One project with one active session, as projectRuntimeDormancySweep.unit.test.js sets it up, and the Preview sockets
// in a folder of the test's own under /tmp (a socket path holds at most 107 bytes). `startFeature` starts a terminals
// feature on it, as a server start does; each one shuts down, and the files go, when the test ends.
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
  const project = {
    createSessionStore() { return {}; },
    async createRuntime() { return runtime; },
    createRuntimeWithoutSource(options) { return this.createRuntime(options); },
    currentProjectRuntimeRoot() { return runtimeRoot; }, currentTargetRoot() { return targetRoot; },
    async listPracticeProjectSlugs() { return []; },
    async listProjects() { return { ok: true, projects: [{ slug: "shop", runtime: { open: true } }] }; },
    async readCurrentProject() { return { slug: "shop" }; },
    currentProjectSlug() { return "shop"; },
    async readEnv() { return { env: { records: [] }, ok: true }; },
    runInProjectContext(_slug, operation) { return operation(); },
    async saveEnvUserValues() { return { ok: true }; }
  };
  const session = await runtime.store.createSession({ sessionId: "2026-12-21_09-00-00", runtimeKind: "genesis",
    metadata: { assistant_selection: claudeSelection } });
  const sourcePath = path.join(root, "session-sources", "sessions", "active", session.sessionId, "source");
  await mkdir(sourcePath, { recursive: true });
  await runtime.store.writeMetadataValue(session.sessionId, "source_path", sourcePath);
  await runtime.store.writeMetadataValue(session.sessionId, "source_path_authority", "managed_session_source");
  await runtime.store.writeMetadataValue(session.sessionId, "source_kind", "session_clone");
  await runtime.store.writeStatus(session.sessionId, "active");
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
  return {
    metadata: (name) => runtime.store.readMetadataValue(session.sessionId, name),
    sessionId: session.sessionId,
    socketPath: previewPublicSocketPath(PUBLIC_ORIGIN, env),
    startFeature
  };
}

/**
 * What the Preview's address answers, through its socket as the host's ingress reaches it: by default a page load
 * without the Preview's access.
 * @param {string} socketPath
 * @param {{ headers?: Record<string, string>, method?: string, path?: string }} [request]
 */
function visitPreview(socketPath, { headers = {}, method = "GET", path: requestPath = "/" } = {}) {
  return new Promise((resolve, reject) => {
    const request = http.request({
      headers: { accept: "text/html", host: new URL(PUBLIC_ORIGIN).host, "sec-fetch-dest": "document", ...headers },
      method,
      path: requestPath,
      socketPath
    }, (response) => {
      let body = "";
      response.setEncoding("utf8");
      response.on("data", (chunk) => { body += chunk; });
      response.on("end", () => resolve({
        body,
        retryAfter: response.headers["retry-after"],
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
  assert.deepEqual((await restarted.terminals.recoverSleepingPreviews()).reopened, []);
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
  const awake = await registry.ensure({ previewPublicOrigin: PUBLIC_ORIGIN, sessionId: "session-wake" }, "http://127.0.0.1:9/");
  const token = new URL(awake.href).searchParams.get(PREVIEW_PROXY_TOKEN_QUERY_PARAM);
  assert.equal(await registry.sleep({ label: "Shop & Co", previewPublicOrigin: PUBLIC_ORIGIN, sessionId: "session-wake", wake }), true);
  const socketPath = previewPublicSocketPath(PUBLIC_ORIGIN, env);
  return {
    errors,
    nextError: () => new Promise((resolve) => logged.push(resolve)),
    registry,
    socketPath,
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
  assert.deepEqual(await visitStatus(preview.socketPath), REFUSED, "a page load without the Preview's access");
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
