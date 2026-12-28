import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import http from "node:http";
import crypto from "node:crypto";
import { existsSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readFile, rm, symlink, utimes, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { promisify } from "node:util";

import {
  __testables as launchTargetTerminalTestables,
  createVibe64WebLaunchTargetTerminalSpec
} from "../../packages/vibe64-terminals/src/server/launchTargetTerminal.js";
import { portBelowEphemeralRange } from "../fixtures/portBelowEphemeralRange.js";
import {
  VIBE64_RUNTIME_NAMESPACE_ENV
} from "@local/studio-terminal-core/server/studioRuntimeIdentity";
import {
  createLaunchPreviewProxyRegistry,
  previewPublicSocketPath
} from "../../packages/vibe64-terminals/src/server/launchPreviewProxy.js";
import {
  __testables as previewHeaderTestables,
  previewTokenHash
} from "../../packages/vibe64-terminals/src/server/launchPreviewHeaders.js";
import { createOutputTargetTerminalController } from "../../packages/vibe64-terminals/src/server/outputTargetTerminal.js";
import { previewStartedBefore } from "../../packages/vibe64-terminals/src/server/outputTargetLaunchStart.js";
import { createServiceSessionTerminals } from "../../packages/vibe64-terminals/src/server/serviceSessionTerminals.js";
import {
  __testables as launchRestartTestables,
  createLaunchRestartBaseline
} from "../../packages/vibe64-terminals/src/server/launchRestart.js";
import {
  launchReadinessMarkerLineSeen,
  repairLaunchReadinessFromOutput
} from "../../packages/vibe64-terminals/src/server/launchPreviewReadiness.js";
import {
  launchActionsChanged,
  launchActionsFromOutput,
  outputTargetExecutionDescriptor
} from "../../packages/vibe64-terminals/src/server/outputTargetLaunchTerminals.js";
import { previewIdentityCommandRunnerForLaunchTerminal } from "../../packages/vibe64-terminals/src/server/launchPreviewAuth.js";
import {
  previewEditorOrigin,
  previewPublicOriginForLaunch
} from "../../packages/vibe64-terminals/src/server/previewPublicOrigin.js";
import {
  addGenesisStack,
  initializeGenesisProject,
  inspectVibe64WorkspaceSetup
} from "../../packages/vibe64-genesis/src/server/index.js";
import {
  closeTerminalSession,
  freezeTerminalNamespaceAdmission,
  readTerminalSession,
  startTerminalSession,
  thawTerminalNamespaceAdmission
} from "../../packages/vibe64-execution/src/server/engines/terminalSessions.js";
import {
  outputTargetTerminalNamespace
} from "../../packages/vibe64-terminals/src/server/terminalShared.js";
import {
  SESSION_SOURCE_PATH_AUTHORITY_MANAGED
} from "../../packages/vibe64-core/src/server/sessionSourcePath.js";
import {
  runWithProjectRequestContext
} from "../../packages/vibe64-core/src/server/projectRequestContext.js";
import {
  launchRestartRulesMatcher
} from "../../packages/vibe64-core/src/server/launchRestartRules.js";
import { processRuns } from "../fixtures/processGroupMembers.js";
import { readFileBeneath } from "@local/vibe64-execution/server/filesBeneath";

const { launchRestartState } = launchRestartTestables;
const { commandWithHttpReadiness, httpReadinessProbeCommand } = launchTargetTerminalTestables;
const { previewTokenCookieName } = previewHeaderTestables;
process.env[VIBE64_RUNTIME_NAMESPACE_ENV] = "unit-owner";

const execFileAsync = promisify(execFile);

test("preview status, open, identity selection, its check and a browser test's sign-in reject frozen sessions before project access", async (t) => {
  let projectReads = 0;
  const frozen = {
    code: "vibe64_session_renewal_quiesced",
    error: "Session renewal has frozen preview access.",
    ok: false
  };
  const controller = createOutputTargetTerminalController({ env: process.env, ensureWorkspacePrepared: async () => ({ ok: true }), stopPreviewBrowsers: async () => ({ ok: true }), ensureProjectServices: async () => {}, openProjectForStart: async () => ({ ok: true }), publishSessionChanged: async () => null,
    project: {
      async createRuntime() {
        projectReads += 1;
        throw new Error("Frozen preview must not read the project.");
      },
      createRuntimeWithoutSource(options) { return this.createRuntime(options); }
    },
    sessionAdmissionFailure() {
      return frozen;
    }
  });
  t.after(() => controller.close());

  const status = await controller.launchStatus("session-frozen");
  const start = await controller.startTerminal("session-frozen", { outputTargetId: "app" });
  const opened = await controller.openOutputTarget("session-frozen");
  const identity = await controller.selectPreviewIdentity("session-frozen", {
    identity: "guest"
  });
  const verified = await controller.verifyPreviewIdentity("session-frozen", { identityName: "developer" });
  // A browser test's sign-in, which the editor makes itself, is refused too.
  const signedIn = await controller.signedInState("session-frozen", { mode: "identity", identityName: "developer", worker: 0 });

  assert.deepEqual(status, frozen);
  assert.deepEqual(start, frozen);
  assert.deepEqual(opened, frozen);
  assert.equal(identity.ok, false);
  assert.equal(identity.code, frozen.code);
  assert.deepEqual([verified.ok, verified.code], [false, frozen.code]);
  assert.deepEqual([signedIn.ok, signedIn.code, signedIn.storageState], [false, frozen.code, undefined]);
  assert.equal(projectReads, 0);
});

test("explicit Preview Stop persists and refuses incidental startup before preparation", async (t) => {
  const sessionId = `session-stop-${crypto.randomUUID()}`;
  const metadata = {};
  let prepared = 0;
  let browsersClosed = 0;
  const store = {
    async mutateSession(_id, update) { return update(); },
    async readMetadataValue(_id, key) { return metadata[key]; },
    async writeMetadataValue(_id, key, value) { metadata[key] = value; }
  };
  const controller = createOutputTargetTerminalController({ env: process.env, ensureProjectServices: async () => {}, openProjectForStart: async () => ({ ok: true }), publishSessionChanged: async () => null, sessionAdmissionFailure: () => null,
    ensureWorkspacePrepared() { prepared += 1; throw new Error("Stop must not prepare a workspace."); },
    project: { currentProjectSlug: () => "", async createRuntime() { return {
      store,
      async getSession() { return { sessionId, metadata }; },
      getSessionWithoutSource(sessionId) { return this.getSession(sessionId); }
    }; }, createRuntimeWithoutSource(options) { return this.createRuntime(options); } },
    stopPreviewBrowsers() { browsersClosed += 1; return { ok: true }; }
  });
  t.after(() => controller.close());

  assert.equal((await controller.stopTerminal(sessionId, "")).ok, true);
  assert.equal(metadata.output_target_preview_stopped, "true");
  assert.equal(browsersClosed, 1);
  const incidental = await controller.startTerminal(sessionId, { automatic: true, outputTargetId: "app" });
  assert.equal(incidental.ok, false);
  assert.equal(incidental.code, "vibe64_preview_stopped");
  assert.equal(prepared, 0);
  assert.equal((await controller.stopTerminal(sessionId, "")).ok, true);
});

test("a Stop that names a run a newer one replaced is refused, changes nothing, and leaves the newer run running", async (t) => {
  const sessionId = `session-stale-stop-${crypto.randomUUID()}`;
  const namespace = outputTargetTerminalNamespace(sessionId);
  const metadata = {};
  let browsersClosed = 0;
  const store = {
    async mutateSession(_id, update) { return update(); },
    async readMetadataValue(_id, key) { return metadata[key]; },
    async writeMetadataValue(_id, key, value) { metadata[key] = value; }
  };
  const controller = createOutputTargetTerminalController({ env: process.env, ensureProjectServices: async () => {}, openProjectForStart: async () => ({ ok: true }), publishSessionChanged: async () => null, sessionAdmissionFailure: () => null,
    ensureWorkspacePrepared() { throw new Error("Stop must not prepare a workspace."); },
    project: { currentProjectSlug: () => "", async createRuntime() { return {
      store,
      async getSession() { return { sessionId, metadata }; },
      getSessionWithoutSource(id) { return this.getSession(id); }
    }; }, createRuntimeWithoutSource(options) { return this.createRuntime(options); } },
    stopPreviewBrowsers() { browsersClosed += 1; return { ok: true }; }
  });
  t.after(() => controller.close());
  const run = async () => {
    const terminal = await startTerminalSession({ args: ["-e", "setInterval(() => {}, 1000)"], command: process.execPath, commandPreview: "preview app", namespace });
    t.after(() => closeTerminalSession(terminal.id, { namespace }));
    return terminal;
  };
  const older = await run();
  // The newer run is the one created later: its clock must have moved past the older run's.
  const deadline = Date.now() + 5000;
  while (Date.now() <= Date.parse(older.createdAt)) {
    if (Date.now() > deadline) assert.fail("the clock did not move past the older run's start");
    await new Promise((resolve) => setImmediate(resolve));
  }
  const newer = await run();
  assert.ok(Date.parse(newer.createdAt) > Date.parse(older.createdAt));

  const refused = await controller.stopTerminal(sessionId, older.id);
  assert.deepEqual([refused.ok, refused.code, refused.error], [false, "vibe64_preview_run_changed",
    "A newer Preview run is active. Refresh its status before stopping it."]);
  assert.equal(readTerminalSession(newer.id, { namespace }).status, "running", "the newer run still runs");
  assert.equal(metadata.output_target_preview_stopped, undefined, "no Stop was recorded");
  assert.equal(browsersClosed, 0, "no Preview browser was closed");

  assert.equal((await controller.stopTerminal(sessionId, newer.id)).ok, true, "the Stop that names the newest run stops it");
  assert.notEqual(readTerminalSession(newer.id, { namespace }).status, "running");
  assert.equal(metadata.output_target_preview_stopped, "true");
});

test("a Stop ends the sleep idle cleanup left the Preview in, and stops it", async (t) => {
  const sessionId = `session-asleep-stop-${crypto.randomUUID()}`;
  const metadata = {
    output_target_preview_asleep: "2026-12-21T09:00:00.000Z",
    output_target_preview_asleep_origin: "https://v64preview-abcdef123456.shop.preview.example",
    output_target_preview_asleep_token_hash: "a".repeat(64)
  };
  // The project's runtime state, whose sleeping Previews record the Stop reads (previewSleep.unit.test.js proves it).
  const stateRoot = await mkdtemp(path.join(os.tmpdir(), "vibe64-asleep-stop-"));
  t.after(() => rm(stateRoot, { force: true, recursive: true }));
  const controller = createOutputTargetTerminalController({ env: process.env, ensureProjectServices: async () => {}, openProjectForStart: async () => ({ ok: true }), publishSessionChanged: async () => null, sessionAdmissionFailure: () => null,
    ensureWorkspacePrepared() { throw new Error("Stop must not prepare a workspace."); },
    project: { currentProjectSlug: () => "", async createRuntime() { return {
      store: {
        async mutateSession(_id, update) { return update(); },
        paths() { return { stateRoot }; },
        async readMetadataValue(_id, key) { return metadata[key]; },
        async writeMetadataValue(_id, key, value) { metadata[key] = value; }
      },
      async getSession() { return { sessionId, metadata }; },
      getSessionWithoutSource(sessionId) { return this.getSession(sessionId); }
    }; }, createRuntimeWithoutSource(options) { return this.createRuntime(options); } },
    stopPreviewBrowsers: async () => ({ ok: true })
  });
  t.after(() => controller.close());

  assert.equal((await controller.stopTerminal(sessionId, "")).ok, true);
  assert.equal(metadata.output_target_preview_stopped, "true");
  assert.equal(metadata.output_target_preview_asleep, "");
  assert.equal(metadata.output_target_preview_asleep_origin, "");
  assert.equal(metadata.output_target_preview_asleep_token_hash, "", "the access it had before a restart ends with it");
});

test("opening a sleeping Preview opens its project, then asks an automatic start, which a Stop refuses; a running one is left as it is", async (t) => {
  const sessionId = `session-wake-${crypto.randomUUID()}`;
  const publicOrigin = "https://v64preview-abcdef123456.shop.preview.example";
  const socketDir = await mkdtemp(path.join("/tmp", "v64-wake-"));
  const env = { VIBE64_PREVIEW_PROXY_SOCKET_DIR: socketDir };
  // The access a browser held when the Preview fell asleep, which its sleeping address admits after a restart.
  const token = "token-the-browser-held";
  const metadata = {
    output_target_preview_asleep: "2026-12-21T09:00:00.000Z",
    output_target_preview_asleep_origin: publicOrigin,
    output_target_preview_asleep_token_hash: previewTokenHash(token, { projectScope: "global", publicOrigin, sessionId })
  };
  const steps = [];
  const wakes = [];
  const controller = createOutputTargetTerminalController({ env, ensureProjectServices: async () => {}, publishSessionChanged: async () => null, sessionAdmissionFailure: () => null, stopPreviewBrowsers: async () => ({ ok: true }),
    async openProjectForStart() { steps.push("open project"); return { ok: true }; },
    ensureWorkspacePrepared(_sessionId, { rerunFailedSetup }) {
      steps.push(rerunFailedSetup ? "start" : "automatic start");
      return { ok: false, error: "This test starts no app." };
    },
    project: { currentProjectSlug: () => "shop",
      // The wake runs in the project the Preview fell asleep in: what it answers is kept for the test.
      runInProjectContext(slug, operation) {
        const woken = Promise.resolve().then(operation);
        wakes.push({ slug, woken });
        return woken;
      },
      async createRuntime() { return {
        store: {
          async mutateSession(_id, update) { return update(); },
          async writeMetadataValue(_id, key, value) { metadata[key] = value; }
        },
        async getSession() { return { sessionId, metadata }; },
        getSessionWithoutSource(id) { return this.getSession(id); }
      }; }, createRuntimeWithoutSource(options) { return this.createRuntime(options); } }
  });
  t.after(async () => {
    await controller.close();
    await rm(socketDir, { force: true, recursive: true });
  });
  // A server restart's sleeping address, and a page load there by the browser that held the access.
  const sleepAgain = async () => assert.deepEqual(
    await controller.reopenSleepingPreview(sessionId, { previewPublicOrigin: publicOrigin }), { ok: true, listening: true });
  const open = () => new Promise((resolve, reject) => {
    const request = http.request({
      headers: { accept: "text/html", cookie: `${previewTokenCookieName(publicOrigin)}=${token}`,
        host: new URL(publicOrigin).host, "sec-fetch-dest": "document" },
      path: "/",
      socketPath: previewPublicSocketPath(publicOrigin, env)
    }, (response) => {
      response.resume();
      response.on("end", () => resolve(response.statusCode));
    });
    request.on("error", reject);
    request.end();
  });

  await sleepAgain();
  assert.equal(await open(), 503);
  assert.equal(wakes.length, 1);
  assert.equal(wakes[0].slug, "shop");
  assert.match((await wakes[0].woken).error, /This test starts no app\./u);
  assert.deepEqual(steps, ["open project", "automatic start"]);

  metadata.output_target_preview_stopped = "true";
  await sleepAgain();
  assert.equal(await open(), 503);
  assert.equal((await wakes[1].woken).code, "vibe64_preview_stopped", "a Stop is never undone");
  assert.deepEqual(steps.slice(2), ["open project"]);
  delete metadata.output_target_preview_stopped;

  await sleepAgain();
  const namespace = outputTargetTerminalNamespace(sessionId);
  const running = startTerminalSession({
    args: ["-e", "setInterval(() => {}, 1000)"],
    command: process.execPath,
    commandPreview: "preview app",
    metadata: { outputPresentationKind: "web" },
    namespace
  });
  try {
    assert.equal(await open(), 503);
    assert.deepEqual(await wakes[2].woken, { ok: true, running: true });
    assert.equal(steps.length, 3, "a Preview running again has nothing to wake");
  } finally {
    await closeTerminalSession(running.id, { namespace });
  }
});

test("Preview Stop drains before queued recovery and isolates other session cleanup", async (t) => {
  const stoppingId = `stop-drain-${crypto.randomUUID()}`;
  const otherId = `stop-other-${crypto.randomUUID()}`;
  const metadata = new Map([[stoppingId, {}], [otherId, {}]]);
  const entered = Promise.withResolvers();
  const drain = Promise.withResolvers();
  const cleaned = [];
  const controller = createOutputTargetTerminalController({ env: process.env, ensureProjectServices: async () => {}, openProjectForStart: async () => ({ ok: true }), publishSessionChanged: async () => null, sessionAdmissionFailure: () => null,
    ensureWorkspacePrepared() { assert.fail("Queued automatic recovery must not prepare after Stop."); },
    project: { currentProjectSlug: () => "", async createRuntime() { return {
      store: {
        async mutateSession(_id, operation) { return operation(); },
        async readMetadataValue(id, key) { return metadata.get(id)[key]; },
        async writeMetadataValue(id, key, value) { metadata.get(id)[key] = value; }
      },
      async getSession(id) { return { sessionId: id, metadata: metadata.get(id) }; },
      getSessionWithoutSource(sessionId) { return this.getSession(sessionId); }
    }; }, createRuntimeWithoutSource(options) { return this.createRuntime(options); } },
    async stopPreviewBrowsers(id) {
      cleaned.push(id);
      if (id === stoppingId) { entered.resolve(); await drain.promise; }
      return { ok: true };
    }
  });
  t.after(() => controller.close());
  let stopFinished = false;
  const stop = controller.stopTerminal(stoppingId, "").then(result => { stopFinished = true; return result; });
  await entered.promise;
  const recovery = controller.startTerminal(stoppingId, { automatic: true });
  try {
    assert.equal(metadata.get(stoppingId).output_target_preview_stopped, "true");
    assert.deepEqual(metadata.get(otherId), {}, "Stop only changes its own session");
    assert.equal((await controller.stopTerminal(otherId, "")).ok, true);
    assert.equal(stopFinished, false, "Stop waits for its owned browser drain");
    assert.deepEqual(cleaned, [stoppingId, otherId], "another session is not held by this drain");
  } finally {
    drain.resolve();
    assert.equal((await stop).ok, true);
    assert.equal((await recovery).code, "vibe64_preview_stopped");
  }
});

test("invalid saved Preview Stop state refuses startup without preparation or metadata repair", async (t) => {
  for (const value of ["invalid", true, null]) {
    let prepared = 0;
    let writes = 0;
    const metadata = { output_target_preview_stopped: value };
    const controller = createOutputTargetTerminalController({ env: process.env, stopPreviewBrowsers: async () => ({ ok: true }), ensureProjectServices: async () => {}, openProjectForStart: async () => ({ ok: true }), publishSessionChanged: async () => null, sessionAdmissionFailure: () => null,
      ensureWorkspacePrepared() { prepared += 1; },
      project: { currentProjectSlug: () => "", async createRuntime() { return {
        store: { async mutateSession() { writes += 1; } },
        async getSession() { return { metadata }; },
        getSessionWithoutSource(sessionId) { return this.getSession(sessionId); }
      }; }, createRuntimeWithoutSource(options) { return this.createRuntime(options); } }
    });
    t.after(() => controller.close());
    const result = await controller.startTerminal(`invalid-stop-${crypto.randomUUID()}`, { automatic: true });
    assert.equal(result.code, "vibe64_preview_stop_state_invalid");
    assert.equal(prepared, 0);
    assert.equal(writes, 0);
    assert.equal(metadata.output_target_preview_stopped, value);
  }
});

test("an explicit Preview start reruns a failed setup; an automatic one does not", async (t) => {
  const requests = [];
  const controller = createOutputTargetTerminalController({ env: process.env, stopPreviewBrowsers: async () => ({ ok: true }), ensureProjectServices: async () => {}, openProjectForStart: async () => ({ ok: true }), publishSessionChanged: async () => null, sessionAdmissionFailure: () => null,
    ensureWorkspacePrepared(_sessionId, context) {
      requests.push(context.rerunFailedSetup);
      return { ok: false, error: "Workspace preparation failed." };
    },
    project: { currentProjectSlug: () => "", async createRuntime() { return {
      store: {},
      async getSession(sessionId) { return { sessionId, metadata: {} }; },
      getSessionWithoutSource(sessionId) { return this.getSession(sessionId); }
    }; }, createRuntimeWithoutSource(options) { return this.createRuntime(options); } }
  });
  t.after(() => controller.close());
  const sessionId = `setup-rerun-${crypto.randomUUID()}`;
  for (const input of [{ automatic: true }, {}, { ensurePreview: true }]) {
    const result = await controller.startTerminal(sessionId, input);
    assert.equal(result.ok, false);
    assert.match(result.error, /Workspace preparation failed/u);
  }
  assert.deepEqual(requests, [false, true, true]);
});

test("failed Preview browser cleanup retains Stop across controllers and retries through its owner", async (t) => {
  const sessionId = `stop-recovery-${crypto.randomUUID()}`;
  const metadata = {};
  let failCleanup = true;
  let attempts = 0;
  const options = { env: process.env, ensureProjectServices: async () => {}, openProjectForStart: async () => ({ ok: true }), publishSessionChanged: async () => null, sessionAdmissionFailure: () => null,
    ensureWorkspacePrepared() { assert.fail("Stopped Preview must not prepare a workspace."); },
    project: { currentProjectSlug: () => "", async createRuntime() { return {
      store: {
        async mutateSession(_id, operation) { return operation(); },
        async readMetadataValue(_id, key) { return metadata[key]; },
        async writeMetadataValue(_id, key, value) { metadata[key] = value; }
      },
      async getSession() { return { sessionId, metadata }; },
      getSessionWithoutSource(sessionId) { return this.getSession(sessionId); }
    }; }, createRuntimeWithoutSource(options) { return this.createRuntime(options); } },
    async stopPreviewBrowsers() {
      attempts += 1;
      return failCleanup ? { ok: false, error: "browser drain failed" } : { ok: true };
    }
  };
  const first = createOutputTargetTerminalController(options);
  t.after(() => first.close());
  const failed = await first.stopTerminal(sessionId, "");
  assert.equal(failed.code, "vibe64_preview_stop_incomplete");
  assert.match(failed.error, /browser drain failed/u);
  assert.equal(metadata.output_target_preview_stopped, "true");
  const reopened = createOutputTargetTerminalController(options);
  t.after(() => reopened.close());
  assert.equal((await reopened.startTerminal(sessionId, { automatic: true })).code, "vibe64_preview_stopped");
  failCleanup = false;
  assert.equal((await reopened.stopTerminal(sessionId, "")).ok, true);
  assert.equal(attempts, 2);
  assert.equal(metadata.output_target_preview_stopped, "true");
  assert.equal((await reopened.startTerminal(sessionId, { automatic: true })).code, "vibe64_preview_stopped");
});

test("a run's first ten lines of output name its action links, which are trimmed, de-duplicated and only real web addresses", () => {
  const output = [
    "starting the app",
    "\u001b[32mready action:url:https://example.com/app).\u001b[0m",
    "action:https://example.com/app",
    "   action:url:http://localhost:4100/admin;   ",
    "action:url:ftp://example.com/files",
    "action:url:https://",
    "action:url:https://[broken",
    "not an action: https://example.com/not-an-action",
    "",
    "action:url:https://example.com/in-line-ten",
    "action:url:https://example.com/line-eleven"
  ].join("\n");
  const actions = launchActionsFromOutput(output);
  assert.deepEqual(actions.map(({ href, kind, label }) => ({ href, kind, label })), [
    { href: "https://example.com/app", kind: "url", label: "example.com" },
    { href: "http://localhost:4100/admin", kind: "url", label: "localhost:4100" },
    { href: "https://example.com/in-line-ten", kind: "url", label: "example.com" }
  ]);
  assert.ok(actions.every(({ id }) => /^url-/u.test(id)));
  assert.equal(new Set(actions.map(({ id }) => id)).size, 3, "each address has an id of its own");
  assert.deepEqual(launchActionsFromOutput("no action here"), []);
  assert.deepEqual(launchActionsFromOutput(""), []);
  assert.equal(launchActionsChanged(actions, launchActionsFromOutput(output)), false);
  assert.equal(launchActionsChanged(actions, actions.slice(1)), true);
});

test("output targets declare the managed workload kind independently of their PTY transport", () => {
  assert.deepEqual(outputTargetExecutionDescriptor({ label: "Build binary" }, {
    metadata: {
      outputMode: "finite",
      outputPresentationKind: "none"
    }
  }), {
    kind: "job",
    label: "Build binary"
  });
  assert.deepEqual(outputTargetExecutionDescriptor({ label: "Run CLI" }, {
    metadata: {
      outputMode: "interactive",
      outputPresentationKind: "terminal"
    }
  }), {
    kind: "terminal",
    label: "Run CLI"
  });
  assert.deepEqual(outputTargetExecutionDescriptor({ label: "Run app" }, {
    metadata: {
      outputMode: "interactive",
      outputPresentationKind: "web"
    }
  }), {
    kind: "preview",
    label: "Run app"
  });
});

test("HTTP launch readiness requires the declared exact success status", async () => {
  const { createServer } = await import("node:http");
  const server = createServer((request, response) => {
    response.writeHead(request.url === "/ready" ? 204 : 401);
    response.end();
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const { port } = server.address();
    const marker = "[[READY-EXACT]]";
    const command = httpReadinessProbeCommand({
      expectedStatus: 204,
      href: `http://127.0.0.1:${port}/ready`,
      marker,
      method: "GET",
      timeoutSeconds: 1
    });
    const { stdout } = await execFileAsync("bash", ["-lc", command]);
    assert.match(stdout, /\[\[READY-EXACT\]\]/u);
  } finally {
    await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  }
});

test("HTTP launch readiness names itself to the recorder only while its launch records", async () => {
  const { createServer } = await import("node:http");
  const seen = [];
  const server = createServer((request, response) => {
    seen.push(request.headers["x-vibe64-recording-request"] ?? null);
    response.writeHead(200);
    response.end();
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const command = httpReadinessProbeCommand({ href: `http://127.0.0.1:${server.address().port}/api/health`, marker: "[[READY]]", timeoutSeconds: 5 });
    const { VIBE64_USAGE_RECORDING_DIR: _unused, ...unrecorded } = process.env;
    await execFileAsync("bash", ["-lc", command], { env: unrecorded });
    await execFileAsync("bash", ["-lc", command], { env: { ...unrecorded, VIBE64_USAGE_RECORDING_DIR: "/recording" } });
    assert.deepEqual(seen, [null, "r_000000"]);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test("HTTP launch readiness allows slow startup and still enforces its deadline", async (t) => {
  const { createServer } = await import("node:http");
  for (const ready of [true, false]) {
    await t.test(ready ? "ready after two minutes" : "unready after five minutes", async () => {
      const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-readiness-clock-"));
      const clock = path.join(root, "clock");
      const preload = path.join(root, "clock.cjs");
      await writeFile(clock, "0");
      await writeFile(preload, `Date.now = () => Number(require('node:fs').readFileSync(${JSON.stringify(clock)}, 'utf8'));`);
      let requests = 0;
      const server = createServer(async (_request, response) => {
        requests += 1;
        await writeFile(clock, String(requests * 60_000));
        response.writeHead(ready && requests >= 3 ? 200 : 503);
        response.end();
      });
      await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
      try {
        const command = httpReadinessProbeCommand({
          href: `http://127.0.0.1:${server.address().port}/api/health`,
          marker: "[[SLOW-READY]]"
        });
        const completion = execFileAsync("bash", ["-lc", command], {
          env: { ...process.env, NODE_OPTIONS: `--require=${preload}` }, timeout: 10_000
        });
        if (ready) {
          assert.match((await completion).stdout, /\[\[SLOW-READY\]\]/u);
          assert.equal(requests, 3);
        } else {
          await assert.rejects(completion, (error) => {
            assert.equal(error.code, 1);
            assert.match(error.stderr, /did not become ready/u);
            return true;
          });
          assert.equal(requests, 5);
        }
      } finally {
        await new Promise((resolve) => server.close(resolve));
        await rm(root, { recursive: true, force: true });
      }
    });
  }
});

// A long first start (a workspace copy of several GB) took longer than five minutes while it kept printing progress,
// and the probe stopped it. A launch that reports progress keeps the probe waiting: its five minutes count from the
// latest report. Here the launch reports until minute 6 (the server touches the file the wrapper gave the launch), so
// the probe gives up at minute 11, not 5.
test("HTTP launch readiness counts its limit from the launch's latest progress report", async (t) => {
  const { createServer } = await import("node:http");
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-readiness-progress-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const clock = path.join(root, "clock");
  const preload = path.join(root, "clock.cjs");
  const named = path.join(root, "progress-file");
  await writeFile(clock, "0");
  await writeFile(preload, `Date.now = () => Number(require('node:fs').readFileSync(${JSON.stringify(clock)}, 'utf8'));`);
  let requests = 0;
  const server = createServer(async (_request, response) => {
    requests += 1;
    const now = requests * 60_000;
    await writeFile(clock, String(now));
    if (requests <= 6 && existsSync(named)) {
      const progress = await readFile(named, "utf8");
      if (progress) await utimes(progress, now / 1000, now / 1000);
    }
    response.writeHead(503);
    response.end();
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const command = commandWithHttpReadiness({
    command: `printf '%s' "$VIBE64_LAUNCH_PROGRESS_FILE" > ${JSON.stringify(named)}; exec sleep 60`,
    expectedStatus: 200,
    href: `http://127.0.0.1:${server.address().port}/api/health`,
    marker: "[[NEVER-READY]]",
    method: "GET"
  });
  await assert.rejects(execFileAsync("bash", ["-c", command], {
    env: { ...process.env, NODE_OPTIONS: `--require=${preload}` }, timeout: 9_000
  }), (error) => {
    assert.equal(error.code, 1);
    assert.match(error.stderr, /did not become ready/u);
    return true;
  });
  assert.equal(requests, 11);
});

test("HTTP readiness stops probing a launch that exited before the probe started", async () => {
  const { stdout: launchPid } = await execFileAsync(process.execPath, ["-e", "process.stdout.write(String(process.pid))"]);
  const command = httpReadinessProbeCommand({ href: "http://127.0.0.1:9/api/health", timeoutSeconds: 30 });
  await assert.rejects(execFileAsync("bash", ["-lc", command], {
    env: { ...process.env, VIBE64_READINESS_LAUNCH_PID: launchPid }, timeout: 2000
  }), (error) => {
    assert.equal(error.killed, false, "The probe must observe launch exit without waiting for external termination.");
    assert.equal(error.code, 1);
    return true;
  });
});

test("HTTP launch readiness stops immediately when the server exits, with its status whatever the login shell's logout does", async (t) => {
  // The launch runs in a login shell, whose `exit` reads ~/.bash_logout.
  // Ubuntu's runs clear_console in a top-level shell, which fails without a
  // console; this one fails wherever it runs.
  const home = await mkdtemp(path.join(os.tmpdir(), "vibe64-launch-logout-"));
  t.after(() => rm(home, { force: true, recursive: true }));
  await writeFile(path.join(home, ".bash_logout"), "false\n");
  const command = commandWithHttpReadiness({
    command: "printf '[[LAUNCH-STARTED]]\\n'; exit 23",
    expectedStatus: 200,
    href: "http://127.0.0.1:9/api/health",
    marker: "[[NEVER-READY]]",
    method: "GET",
    timeoutSeconds: 30
  });
  // The launch exits with 23 at once (the test takes about 0.03 s on a test machine, 24 Dec 2026), so a wrapper that went on
  // probing to its 30 s deadline would run on: the 9 s limit (inside the test's 10 s) stops it and fails the code
  // check below, and no bound on the elapsed time is needed.
  await assert.rejects(
    new Promise((resolve, reject) => {
      execFile("bash", ["-lc", command], { env: { ...process.env, HOME: home }, timeout: 9_000 }, (error, stdout) => {
        if (error) {
          error.stdout = stdout;
          reject(error);
          return;
        }
        resolve({ stdout });
      });
    }),
    (error) => {
      assert.equal(error.code, 23);
      assert.match(error.stdout, /\[\[LAUNCH-STARTED\]\]/u);
      return true;
    }
  );
});

// A host stops a target terminal by hanging it up: SIGHUP to the wrapper, then SIGTERM to its process group, SIGKILL
// 3 s later. A wrapper that died on the hang-up hung the terminal up under the launch, whose writes then failed (EIO), and
// a JSKIT browser-test-server stopped that way never dropped its database copies. The wrapper stops the launch and waits
// for it to finish its own cleanup, so its terminal stays up meanwhile.
test("HTTP launch readiness wrapper, hung up, stops the launch and waits while it cleans up before it exits", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-launch-hangup-"));
  t.after(() => rm(root, { force: true, recursive: true }));
  const launch = path.join(root, "launch.mjs");
  await writeFile(launch, `import { writeFileSync } from "node:fs";
process.once("SIGTERM", () => setTimeout(() => { writeFileSync("cleaned", String(Date.now())); process.exit(0); }, 600));
writeFileSync("started", "");
setInterval(() => {}, 1000);
`);
  const command = commandWithHttpReadiness({
    command: `exec ${JSON.stringify(process.execPath)} ${JSON.stringify(launch)}`,
    expectedStatus: 200,
    href: "http://127.0.0.1:9/api/health",
    marker: "[[NEVER-READY]]",
    method: "GET",
    timeoutSeconds: 30
  });
  const wrapper = spawn("bash", ["-c", command], { cwd: root, detached: true, stdio: "ignore" });
  t.after(() => { try { process.kill(-wrapper.pid, "SIGKILL"); } catch { /* the group has ended */ } });
  for (let tries = 0; !existsSync(path.join(root, "started")); tries++) {
    assert.ok(tries < 200, "the launch started");
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  const exited = new Promise((resolve) => wrapper.once("exit", () => resolve(Date.now())));
  wrapper.kill("SIGHUP");
  let deadline;
  const exitedAt = await Promise.race([exited, new Promise((resolve) => { deadline = setTimeout(resolve, 5_000, 0); })])
    .finally(() => clearTimeout(deadline));
  assert.ok(exitedAt > 0, "the wrapper exits once the launch has cleaned up");
  assert.ok(existsSync(path.join(root, "cleaned")), "the launch was stopped and cleaned up before the wrapper exited");
  assert.ok(Number(await readFile(path.join(root, "cleaned"), "utf8")) <= exitedAt);
});

// The developer's own Git settings (a signing key, template hooks, a hooks path) never reach these repositories.
const ISOLATED_GIT_ENV = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };

async function runGit(cwd, args) {
  await execFileAsync("git", args, {
    cwd,
    env: ISOLATED_GIT_ENV
  });
}

test("launch start awaits preparation, publishes proxied ingress, and cannot retain its preview child", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-launch-workspace-"));
  const sessionId = "session-workspace";
  const projectContextRoot = path.join(root, "project-namespace");
  // A Unix socket path holds at most 107 bytes and TMPDIR can be a long path (macOS
  // gives each user one), so the sockets get a folder under /tmp, as Vibe64's own fallback does.
  const previewSocketDir = await mkdtemp(path.join(process.platform === "win32" ? os.tmpdir() : "/tmp", "v64-sockets-"));
  const sourceRoot = path.join(root, "sessions", "active", sessionId, "source");
  const sessionRoot = path.join(root, "state", sessionId);
  await mkdir(sourceRoot, {
    recursive: true
  });
  await mkdir(sessionRoot, {
    recursive: true
  });

  let controller;
  let releaseLaunchCleanupPublication = () => null;
  try {
    await runGit(sourceRoot, ["init", "--initial-branch=main"]);
    await writeFile(path.join(sourceRoot, "package.json"), JSON.stringify({
      scripts: {
        develop: "node server.js"
      }
    }, null, 2));
    await initializeGenesisProject({
      projectRoot: sourceRoot
    });
    await addGenesisStack({
      pieces: ["jskit"],
      projectRoot: sourceRoot
    });
    const stackPath = path.join(sourceRoot, "genesis", "stack.md");
    const stack = await readFile(stackPath, "utf8");
    // The Preview gets its own free port, not a shared fixed one: test files run
    // at the same time, and a port another file's Preview chose between its check
    // and its start is lost.
    const outputsStart = stack.indexOf("## Outputs\n");
    const outputsEnd = stack.indexOf("\n## ", outputsStart + 1);
    assert.notEqual(outputsStart, -1);
    assert.notEqual(outputsEnd, -1);
    await writeFile(
      stackPath,
      `${stack.slice(0, outputsStart)}## Outputs\n\n### Target \`app\`: Run app\n\n- Default.\n- Mode: \`interactive\`\n- Runtimes: \`nodejs\`\n- Run \`Develop\`: \`npm\` \`run\` \`develop\`\n\n#### Presentation\n\n- Kind: \`web\`\n- Preferred port: \`${await portBelowEphemeralRange()}\`\n- URL path: \`/\`\n- Ready when: \`GET\` \`/api/health\` returns \`200\`\n${stack.slice(outputsEnd)}`,
      "utf8"
    );
    const currentSetup = await inspectVibe64WorkspaceSetup({
      environment: {},
      projectRoot: sourceRoot
    });
    assert.equal(currentSetup.status, "ready");

    const session = {
      metadata: {
        source_kind: "session_clone",
        source_path: sourceRoot,
        source_path_authority: SESSION_SOURCE_PATH_AUTHORITY_MANAGED
      },
      sessionId,
      sessionRoot,
      sourceInspection: null,
      targetRoot: sourceRoot,
      workspaceSetup: {
        recipeHash: "sha256:retired-contract",
        status: "succeeded"
      }
    };
    const events = [];
    const workflowStarts = [];
    const workflowPhases = [];
    const workflowFinishes = [];
    let workflowRejection = null;
    let finishPreparation;
    let preparationStarted;
    const preparationStartedPromise = new Promise((resolve) => {
      preparationStarted = resolve;
    });
    const preparationCompletion = new Promise((resolve) => {
      finishPreparation = resolve;
    });
    let previewIdentityInput = null;
    let environmentPreparations = 0;
    let blockProjectEnvironment = false;
    let capturedLaunchExecution = null;
    let capturedLaunchProject = null;
    let capturedLaunchTerminal = null;
    let capturedLaunchEnv = null;
    // A host's part in the launch (previewLaunchHost.js): what each new web Preview process gets, and its end.
    const hostLaunches = [];
    const hostEnds = [];
    const previewLaunchHost = {
      async environment(launch) {
        hostLaunches.push(launch);
        return { HOST_PREVIEW_PROOF: `proof-${hostLaunches.length}` };
      },
      requestHeaders: async () => ({}),
      async ended(ended) { hostEnds.push(ended); }
    };
    let cleanupTerminalId = "terminal-workspace";
    let holdLaunchCleanupPublication = false;
    let projectEnvironmentStarted = null;
    let releaseProjectEnvironment = null;
    let changeStackDuringEnvironment = null;
    let changeStackDuringAdmission = null;
    const launchCleanupPublication = new Promise((resolve) => {
      releaseLaunchCleanupPublication = resolve;
    });
    const metadataWrites = [];
    const runtime = {
      async resolvePromptEnvironment() { return {}; },
      async getSession() {
        return session;
      },
      getSessionWithoutSource(sessionId) { return this.getSession(sessionId); },
      store: {
        async deleteMetadataValue() {},
        async mutateSession(_sessionId, operation) {
          return operation();
        },
        async readMetadataValue(_sessionId, name) {
          return name === "output_target_terminal_id" ? cleanupTerminalId : "";
        },
        async writeMetadataValue(_sessionId, name, value) {
          metadataWrites.push([name, value]);
          return null;
        }
      }
    };
    const project = {
      async createRuntime() {
        return runtime;
      },
      createRuntimeWithoutSource(options) { return this.createRuntime(options); },
      inspectWorkspaceSetup: inspectVibe64WorkspaceSetup,
      currentProjectSlug: () => "",
      currentServiceDataRoot() {
        return path.join(root, "service");
      },
      currentTargetRoot() {
        return projectContextRoot;
      },
      async projectExecutionEnvironment() {
        environmentPreparations += 1;
        return {};
      },
      async projectInspectionEnvironment(input) {
        if (blockProjectEnvironment) {
          projectEnvironmentStarted?.();
          await new Promise((resolve) => {
            releaseProjectEnvironment = resolve;
          });
        }
        if (input.includeResourceConfiguration) await changeStackDuringEnvironment?.();
        return input.includeResourceConfiguration
          ? { environment: {}, resourceConfigurationFingerprint: "a".repeat(64) }
          : {};
      },
      async readPreviewApplicationIdentities(input) {
        previewIdentityInput = input;
        return {
          identities: [],
          ok: true
        };
      },
      selectedProject: {},
      targetRoot: projectContextRoot
    };
    controller = createOutputTargetTerminalController({ stopPreviewBrowsers: async () => ({ ok: true }), ensureProjectServices: async () => {}, openProjectForStart: async () => ({ ok: true }), sessionAdmissionFailure: () => null,
      previewLaunchHost,
      async startWorkflow(input) {
        workflowStarts.push(input);
        await changeStackDuringAdmission?.();
        if (workflowRejection) return workflowRejection;
        return { ok: true, workflow: { id: `workflow-${workflowStarts.length}` } };
      },
      async setWorkflowPhase(id, phase) { workflowPhases.push({ id, phase }); },
      async finishWorkflow(id, options) { workflowFinishes.push({ id, ...options }); },
      env: {
        VIBE64_PREVIEW_PROXY_SOCKET_DIR: previewSocketDir,
        VIBE64_PUBLIC_PROTOCOL: "https",
        VIBE64_PUBLIC_USER_DOMAIN: "studio.example",
        VIBE64_WORKSPACE: "kim"
      },
      async ensureWorkspacePrepared() {
        events.push("prepare-started");
        preparationStarted();
        return {
          completion: preparationCompletion.then(() => {
            session.workspaceSetup = {
              recipeHash: currentSetup.recipeHash,
              status: "succeeded"
            };
            events.push("prepare-completed");
            return session.workspaceSetup;
          })
        };
      },
      project,
      async publishSessionChanged(_sessionId, event = {}) {
        if (holdLaunchCleanupPublication && event.reason === "output-target-stale-cleared") {
          await launchCleanupPublication;
        }
      },
      async runCommand(input) {
        events.push("launch-started");
        assert.equal(session.workspaceSetup.recipeHash, currentSetup.recipeHash);
        capturedLaunchExecution = input.execution;
        capturedLaunchProject = input.project;
        capturedLaunchTerminal = input.terminal;
        // A launch's env the command resolves per terminal is a function; what it gives a terminal is what the process gets.
        // readable-check: allow method-probe - input validation: a launch's env is a record or a function of the terminal input
        capturedLaunchEnv = typeof input.env === "function" ? input.env({}) : input.env;
        return {
          id: "terminal-workspace",
          metadata: {
            ...input.terminal.metadata,
            launchReady: true
          },
          ok: true,
          running: true,
          status: "running"
        };
      }
    });

    // A Preview idle cleanup left asleep says so, and since when, until a run starts.
    const asleepSince = "2026-12-21T09:00:00.000Z";
    session.metadata.output_target_preview_asleep = asleepSince;
    const asleepStatus = await controller.launchStatus(sessionId);
    assert.deepEqual([asleepStatus.preview.state, asleepStatus.preview.asleepSince], ["asleep", asleepSince]);
    // A wake whose run failed leaves the sleep recorded: the failure, and its error, show rather than asleep.
    const runs = outputTargetTerminalNamespace(sessionId);
    const crashed = startTerminalSession({
      args: ["-e", "process.exit(1)"],
      command: process.execPath,
      commandPreview: "preview app",
      metadata: { outputPresentationKind: "web" },
      namespace: runs
    });
    await waitForLaunchTest(() => readTerminalSession(crashed.id, { namespace: runs }).status === "exited", { timeoutMs: 5000 });
    const failedWake = await controller.launchStatus(sessionId);
    assert.equal(failedWake.preview.state, "failed");
    assert.match(failedWake.preview.message, /^The preview process exited with code 1/u);
    assert.equal((await closeTerminalSession(crashed.id, { namespace: runs })).closed, true);

    const starting = runWithProjectRequestContext({
      slug: "launch-project",
      targetRoot: projectContextRoot
    }, () => controller.startTerminal(sessionId, {
      outputTargetId: "app"
    }));
    await preparationStartedPromise;
    // The session's close no longer waits for the preparation, and would end the waiting start
    // (previewStartLaunchQueue.unit.test.js): here it comes once the start has ended, as it used to run.
    finishPreparation();

    const terminal = await starting;
    await controller.closeAllForSession(sessionId);

    assert.equal(terminal.ok, true, JSON.stringify(terminal));
    assert.equal(capturedLaunchProject.slug, "launch-project");
    // The new web Preview process got what the host adds, asked for this session's target in its project (this fixture's
    // names none) with no person (none signed in).
    assert.equal(capturedLaunchEnv.HOST_PREVIEW_PROOF, "proof-1");
    // Beside the launch's own variables, which the host's never replace.
    assert.match(String(capturedLaunchEnv.VIBE64_LAUNCH_AGENT_HREF), /^https?:\/\//u);
    assert.deepEqual(hostLaunches[0], { projectSlug: "", sessionId, outputTargetId: "app", person: null });
    assert.deepEqual(capturedLaunchExecution, {
      kind: "preview",
      label: "Run app",
      workflowId: "workflow-1"
    });
    assert.deepEqual(workflowStarts[0].operation, { kind: "output", targetId: "app" });
    assert.equal(workflowStarts[0].sourceRoot, sourceRoot);
    assert.equal(workflowStarts[0].environment, "development");
    assert.equal(workflowStarts[0].configuration.environmentFingerprint, "a".repeat(64));
    assert.equal(workflowStarts[0].configuration.mode, "interactive");
    assert.deepEqual(workflowStarts[0].steps, [{ argv: ["npm", "run", "develop"], role: "run", workdir: "." }]);
    assert.deepEqual(workflowPhases, [{ id: "workflow-1", phase: "running" }]);
    assert.deepEqual(previewIdentityInput, {
      sessionId
    });
    assert.deepEqual(events, [
      "prepare-started",
      "prepare-completed",
      "launch-started"
    ]);
    assert.deepEqual(metadataWrites.filter(([name]) => name === "output_target_preview_asleep"),
      [["output_target_preview_asleep", ""]], "the run that started ended the sleep");
    delete session.metadata.output_target_preview_asleep;
    const readyTerminal = await controller.startTerminal(sessionId, {
      outputTargetId: "app"
    });
    const previewPublicOrigin = readyTerminal.metadata.previewPublicOrigin;
    assert.match(previewPublicOrigin, /^https:\/\/v64preview-[a-z0-9]{12}\.kim\.studio\.example$/u);
    assert.equal(existsSync(previewPublicSocketPath(previewPublicOrigin, {
      VIBE64_PREVIEW_PROXY_SOCKET_DIR: previewSocketDir
    })), true);

    const environmentStarted = new Promise((resolve) => {
      projectEnvironmentStarted = resolve;
    });
    blockProjectEnvironment = true;
    const preparationsBeforeStatus = environmentPreparations;
    const status = controller.launchStatus(sessionId);
    await environmentStarted;
    const namespace = outputTargetTerminalNamespace(sessionId);
    const owner = "session-renewal:preview-status";
    assert.deepEqual(freezeTerminalNamespaceAdmission(namespace, {
      code: "vibe64_session_renewal_quiesced",
      error: "Session renewal has frozen preview access.",
      owner
    }), {
      code: "terminal_admission_busy",
      error: "A terminal operation is still finishing.",
      ok: false
    });
    blockProjectEnvironment = false;
    releaseProjectEnvironment();
    assert.equal((await status).ok, true);
    assert.equal(environmentPreparations, preparationsBeforeStatus);
    assert.equal(freezeTerminalNamespaceAdmission(namespace, {
      code: "vibe64_session_renewal_quiesced",
      error: "Session renewal has frozen preview access.",
      owner
    }).ok, true);
    assert.equal(thawTerminalNamespaceAdmission(namespace, { owner }).ok, true);

    assert.equal(typeof capturedLaunchTerminal?.onStop, "function");
    assert.equal(typeof capturedLaunchTerminal?.onClose, "function");
    holdLaunchCleanupPublication = true;
    const realLaunchTerminal = startTerminalSession({
      args: [
        "-lc",
        `"${process.execPath}" -e 'process.stdin.resume(); setInterval(() => {}, 1000);' & ` +
          "child=$!; printf 'SHELL:%s CHILD:%s\\n' \"$$\" \"$child\"; wait \"$child\""
      ],
      command: "bash",
      commandPreview: "bash launch cleanup",
      metadata: readyTerminal.metadata,
      namespace,
      onClose: capturedLaunchTerminal.onClose,
      onStop: capturedLaunchTerminal.onStop
    });
    cleanupTerminalId = realLaunchTerminal.id;
    await waitForLaunchTest(() => /SHELL:\d+ CHILD:\d+/u.test(
      readTerminalSession(realLaunchTerminal.id, { namespace }).output
    ));
    const launchProcessIds = /SHELL:(\d+) CHILD:(\d+)/u.exec(
      readTerminalSession(realLaunchTerminal.id, { namespace }).output
    ).slice(1).map(Number);

    const startsBeforeReuse = workflowStarts.length;
    const reused = await controller.startTerminal(sessionId, { outputTargetId: "app", ensurePreview: true });
    assert.equal(reused.id, realLaunchTerminal.id, JSON.stringify(reused));
    assert.equal(workflowStarts.length, startsBeforeReuse, "reusing the ready preview does not create another accounting group");

    const launchedEnv = capturedLaunchEnv;
    assert.match(launchedEnv.HOST_PREVIEW_PROOF, /^proof-\d+$/u);
    assert.equal((await closeTerminalSession(realLaunchTerminal.id, { namespace })).closed, true);
    await waitForLaunchTest(() => launchProcessIds.every((pid) => !processIsAlive(pid)));
    // Its end is the host's word to withdraw what it gave that process, once.
    await waitForLaunchTest(() => hostEnds.some(({ environment }) => environment.HOST_PREVIEW_PROOF === launchedEnv.HOST_PREVIEW_PROOF));
    assert.equal(hostEnds.filter(({ environment }) => environment.HOST_PREVIEW_PROOF === launchedEnv.HOST_PREVIEW_PROOF).length, 1);
    assert.equal(workflowFinishes.some((item) => item.id === "workflow-2" && item.outcome === "stopped" && item.defer), true);
    assert.equal(readTerminalSession(realLaunchTerminal.id, { namespace }).ok, false);
    // Notification delivery remains held while required cleanup and replacement finish.
    const replacement = await controller.startTerminal(sessionId, { outputTargetId: "app", forceRestart: true });
    assert.equal(replacement.ok, true, JSON.stringify(replacement));
    assert.notEqual(replacement.id, realLaunchTerminal.id);
    releaseLaunchCleanupPublication();

    const declaredStack = await readFile(stackPath, "utf8");
    const stackChanges = [
      ["command", declaredStack.replace("`npm` `run` `develop`", "`npm` `run` `serve`")],
      ["target identity with the same label", declaredStack.replace("Target `app`", "Target `other`")],
      ["workspace setup", declaredStack.replace(/## Workspace setup\n[\s\S]*?(?=\n## |$)/u, "## Workspace setup\n\n- Nothing.\n")],
      ["resource estimates", `${declaredStack.replace(/## Resource estimates\n[\s\S]*?(?=\n## |$)/u, "")}\n## Resource estimates\n\n### Output \`app\`\n- Startup typical MiB: \`128\`\n- Startup high MiB: \`256\`\n- Running typical MiB: \`64\`\n- Running high MiB: \`128\`\n`]
    ];
    for (const [phase, name, changedStack] of ["environment preparation", "admission"].flatMap((phase) =>
      stackChanges.map(([name, changedStack]) => [phase, name, changedStack]))) {
      await t.test(`launch rejects stale ${name} after ${phase}`, async () => {
        assert.notEqual(changedStack, declaredStack);
        const startsBeforeChange = workflowStarts.length;
        const finishesBeforeChange = workflowFinishes.length;
        const commandsBeforeChange = events.filter((event) => event === "launch-started").length;
        if (phase === "environment preparation") changeStackDuringEnvironment = () => writeFile(stackPath, changedStack);
        else changeStackDuringAdmission = () => writeFile(stackPath, changedStack);
        try {
          const stale = await controller.startTerminal(sessionId, { outputTargetId: "app", forceRestart: true });
          assert.equal(stale.ok, false);
          assert.equal(stale.code, "VIBE64_STACK_CHANGED");
          assert.match(stale.error, /Stack changed.*Retry/u);
          assert.equal(workflowStarts.length, startsBeforeChange + (phase === "admission" ? 1 : 0));
          if (phase === "admission") assert.deepEqual(workflowFinishes.slice(finishesBeforeChange), [{
            id: `workflow-${workflowStarts.length}`, outcome: "failed", defer: true
          }]);
          assert.equal(events.filter((event) => event === "launch-started").length, commandsBeforeChange);
          const diagnostic = JSON.parse(await readFile(path.join(sessionRoot, "preview-last.json"), "utf8"));
          assert.equal(diagnostic.error.code, "VIBE64_STACK_CHANGED");
          assert.equal(diagnostic.reason, "terminal_start_failed");
        } finally {
          changeStackDuringEnvironment = null;
          changeStackDuringAdmission = null;
          await writeFile(stackPath, declaredStack);
        }
      });
    }

    workflowRejection = {
      ok: false, code: "vibe64_capacity_rejected", error: "The preview fits only with reduced peak headroom.",
      admission: { id: crypto.randomUUID(), outcome: "tight", availableBytes: 1600 * 1024 ** 2, actions: ["start-anyway"] }
    };
    const commandsBeforeRefusal = events.filter((event) => event === "launch-started").length;
    const refusal = await controller.startTerminal(sessionId, { outputTargetId: "app", forceRestart: true });
    assert.equal(refusal.ok, false);
    assert.equal(refusal.code, "vibe64_capacity_rejected");
    assert.deepEqual(refusal.details.admission, workflowRejection.admission);
    assert.equal(events.filter((event) => event === "launch-started").length, commandsBeforeRefusal);
    const diagnostic = JSON.parse(await readFile(path.join(sessionRoot, "preview-last.json"), "utf8"));
    assert.equal(diagnostic.error.resourceAdmissionId, workflowRejection.admission.id);
    assert.equal(diagnostic.reason, "terminal_start_failed");
    const diagnosticLog = await readFile(path.join(sessionRoot, "preview-log.jsonl"), "utf8");
    assert.deepEqual(JSON.parse(diagnosticLog.trim().split("\n").at(-1)), diagnostic);
    const refusedStatus = await controller.launchStatus(sessionId);
    assert.equal(refusedStatus.resourceAdmissionId, workflowRejection.admission.id);
    assert.equal(refusedStatus.preview.state, "failed");
    assert.equal(refusedStatus.preview.message, workflowRejection.error);
    for (const stale of [
      { ...diagnostic, sessionId: "another-session" },
      { ...diagnostic, outputTargetId: "removed-target" },
      { ...diagnostic, status: "ready" },
      { ...diagnostic, error: { ...diagnostic.error, resourceAdmissionId: "invalid" } }
    ]) {
      await writeFile(path.join(sessionRoot, "preview-last.json"), JSON.stringify(stale));
      assert.equal((await controller.launchStatus(sessionId)).resourceAdmissionId, undefined);
    }
    await writeFile(path.join(sessionRoot, "preview-last.json"), "{broken");
    assert.equal((await controller.launchStatus(sessionId)).resourceAdmissionId, undefined);

    await t.test("late diagnostics cannot recreate a removed session directory", async () => {
      await rm(sessionRoot, { recursive: true });
      const lateRefusal = await controller.startTerminal(sessionId, { outputTargetId: "app", forceRestart: true });
      assert.equal(lateRefusal.ok, false);
      assert.equal(lateRefusal.code, "vibe64_capacity_rejected");
      assert.equal(existsSync(sessionRoot), false);
    });
  } finally {
    releaseLaunchCleanupPublication?.();
    await controller?.close();
    await rm(root, {
      force: true,
      recursive: true
    });
    await rm(previewSocketDir, {
      force: true,
      recursive: true
    });
  }
});

async function waitForLaunchTest(predicate, {
  intervalMs = 25,
  timeoutMs = 2000
} = {}) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
  assert.fail("Timed out waiting for launch terminal state.");
}

// A process that has exited but waits to be reaped has ended (processEnded, the one rule): the launch's child, orphaned
// when its shell ends, waits for its process space's init, which under a host's managed runner never reaps it.
function processIsAlive(pid) {
  return processRuns(pid);
}

async function createLaunchSpecFixture() {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-launch-spec-"));
  const sessionId = `session-${crypto.randomUUID()}`;
  const sessionRoot = path.join(root, "state", "sessions", "active", sessionId);
  const worktree = path.join(root, "managed-source", "sessions", "active", sessionId, "source");
  await mkdir(worktree, {
    recursive: true
  });
  return {
    cleanup: () => rm(root, {
      force: true,
      recursive: true
    }),
    session: {
      completedSteps: ["source_created"],
      metadata: {
        source_kind: "session_clone",
        source_path: worktree,
        source_path_authority: SESSION_SOURCE_PATH_AUTHORITY_MANAGED
      },
      sessionId,
      sessionRoot,
      targetRoot: worktree
    },
    targetRoot: worktree
  };
}

function previewIdentityCapability() {
  return {
    command: ["tools/preview-identity"],
    environment: {
      enabled: "APP_PREVIEW_IDENTITY_ENABLED",
      secret: "APP_PREVIEW_IDENTITY_SECRET"
    },
    identityTypes: ["email", "user-id"],
    protocol: "vibe64.preview-identity.command.v1",
    runtimes: ["node26"],
    timeoutMs: 10_000
  };
}

async function installPreviewIdentityExecutable(targetRoot, {
  includeExecutable = true
} = {}) {
  if (!includeExecutable) {
    return;
  }
  const executablePath = path.join(targetRoot, "tools", "preview-identity");
  await mkdir(path.dirname(executablePath), {
    recursive: true
  });
  await writeFile(executablePath, "#!/usr/bin/env bash\nexit 0\n", "utf8");
  await chmod(executablePath, 0o755);
}

test("launch restart rules match their include globs, less their exclude globs", () => {
  const matcher = launchRestartRulesMatcher({
    exclude: ["node_modules/**", ".git/**", "server/generated/"],
    include: ["src/**/*.server.js", "server/**", ".env.*"]
  });
  const paths = {
    "src/direct.server.js": true,
    "src/nested/direct.server.js": true,
    "src/page.js": false,
    "server/routes/index.js": true,
    "server/generated/routes.js": false,
    ".env.local": true,
    "node_modules/server/index.js": false,
    ".git/server/index.js": false
  };

  assert.deepEqual(Object.fromEntries(Object.keys(paths).map((filePath) => [filePath, matcher(filePath)])), paths);
});

function createSpec({
  launch = {},
  preferredPort,
  session,
  targetRoot
}) {
  return createVibe64WebLaunchTargetTerminalSpec({
    launchTarget: {
      id: "dev",
      label: "Run app"
    },
    preferredPort,
    resolveLaunch: async () => ({
      command: "node -e \"setInterval(() => {}, 1000)\"",
      env: {
        APP_PUBLIC_URL: "http://localhost:4100",
        AUTH_SUPABASE_PUBLISHABLE_KEY: "pk_test_value",
        DB_PASSWORD: "database-password",
        VISIBLE_VALUE: "visible"
      },
      ...launch,
      waitForReadiness: false
    }),
    session,
    targetRoot
  });
}

test("web launch resolves preview identity from the explicit launch declaration", async () => {
  const fixture = await createLaunchSpecFixture();
  let spec;
  try {
    await installPreviewIdentityExecutable(fixture.targetRoot);
    spec = await createSpec({
      launch: {
        previewIdentity: previewIdentityCapability()
      },
      preferredPort: await portBelowEphemeralRange(),
      session: fixture.session,
      targetRoot: fixture.targetRoot
    });

    assert.equal(spec.ok, true);
    assert.equal(spec.metadata.previewAuth, "application-command");
    assert.deepEqual(spec.metadata.previewIdentity.command, ["tools/preview-identity"]);
    assert.deepEqual(spec.metadata.previewIdentity.identityTypes, ["email", "user-id"]);
    assert.equal(spec.metadata.previewIdentity.sourceRoot, fixture.targetRoot);
    const env = spec.env({ id: "terminal-preview-identity" });
    assert.equal(env.APP_PREVIEW_IDENTITY_ENABLED, "true");
    assert.match(env.APP_PREVIEW_IDENTITY_SECRET, /^[a-f0-9]{64}$/u);
    assert.equal(env.VIBE64_PREVIEW_IDENTITY_ENABLED, undefined);
    assert.equal(env.VIBE64_PREVIEW_IDENTITY_SECRET, undefined);
  } finally {
    spec?.releasePortReservation?.();
    await fixture.cleanup();
  }
});

test("preview identity exchange does not reload or provision the project environment", async () => {
  const fixture = await createLaunchSpecFixture();
  let spec;
  try {
    await installPreviewIdentityExecutable(fixture.targetRoot);
    spec = await createSpec({
      launch: {
        previewIdentity: previewIdentityCapability()
      },
      preferredPort: await portBelowEphemeralRange(),
      session: fixture.session,
      targetRoot: fixture.targetRoot
    });
    const terminalId = "terminal-preview-identity";
    spec.env({ id: terminalId });
    let invocation;
    const runner = previewIdentityCommandRunnerForLaunchTerminal({
      context: {
        projectContextRoot: fixture.targetRoot,
        session: fixture.session,
        targetRoot: fixture.targetRoot
      },
      runCommand: async (input) => {
        invocation = input;
        const request = JSON.parse(input.input);
        return {
          ok: true,
          stdout: JSON.stringify({
            identity: {
              email: "ada@example.com",
              userId: "42"
            },
            ok: true,
            protocol: request.protocol,
            requestId: request.requestId,
            setCookie: ["app_session=native-session; Path=/; HttpOnly; SameSite=Lax"],
            signedOut: false
          })
        };
      },
      targetHref: "http://127.0.0.1:4100/home",
      terminal: {
        id: terminalId,
        metadata: spec.metadata
      }
    });

    assert.equal(typeof runner, "function");
    const result = await runner({
      operation: "login-as",
      selector: {
        type: "email",
        value: "ada@example.com"
      }
    });
    assert.deepEqual(Object.keys(invocation.env).sort(), [
      "APP_PREVIEW_IDENTITY_ENABLED",
      "APP_PREVIEW_IDENTITY_SECRET"
    ]);
    assert.deepEqual(invocation.project.runtimeConfigEnv, {});
    assert.equal(result.identity.email, "ada@example.com");
  } finally {
    spec?.releasePortReservation?.();
    await fixture.cleanup();
  }
});

test("web launch rejects a declared preview identity without its executable", async () => {
  const fixture = await createLaunchSpecFixture();
  try {
    await installPreviewIdentityExecutable(fixture.targetRoot, {
      includeExecutable: false
    });
    const spec = await createSpec({
      launch: {
        previewIdentity: previewIdentityCapability()
      },
      preferredPort: await portBelowEphemeralRange(),
      session: fixture.session,
      targetRoot: fixture.targetRoot
    });

    assert.equal(spec.ok, false);
    assert.match(spec.message, /missing or is not executable/u);
  } finally {
    await fixture.cleanup();
  }
});

test("web launch rejects preview identity executable symlinks", async () => {
  const fixture = await createLaunchSpecFixture();
  try {
    await installPreviewIdentityExecutable(fixture.targetRoot, {
      includeExecutable: false
    });
    // Where the launch looks: the declared command, tools/preview-identity, here a symlink to an executable file.
    const executablePath = path.join(fixture.targetRoot, "tools", "preview-identity");
    const externalExecutable = path.join(path.dirname(fixture.targetRoot), "external-preview-identity");
    await mkdir(path.dirname(executablePath), {
      recursive: true
    });
    await writeFile(externalExecutable, "#!/usr/bin/env bash\nexit 0\n", "utf8");
    await chmod(externalExecutable, 0o755);
    await symlink(externalExecutable, executablePath);

    const spec = await createSpec({
      launch: {
        previewIdentity: previewIdentityCapability()
      },
      preferredPort: await portBelowEphemeralRange(),
      session: fixture.session,
      targetRoot: fixture.targetRoot
    });

    assert.equal(spec.ok, false);
    assert.match(spec.message, /missing or is not executable/u);
  } finally {
    await fixture.cleanup();
  }
});

test("the browser's own editor origin wins over rewritten routing headers", async () => {
  // A dev container rewrites Host to a proxied name while the browser shows the
  // editor on an outer Preview origin; the bridge must talk to the latter.
  const editorOrigin = previewEditorOrigin({
    editorOrigin: "https://v64preview-abc.acme.users.example",
    env: { VIBE64_PUBLIC_PROTOCOL: "https" },
    publicHost: "acme.users.example",
    publicProtocol: "https"
  });
  assert.equal(editorOrigin, "https://v64preview-abc.acme.users.example");
  assert.equal(previewEditorOrigin({ editorOrigin: "javascript:alert(1)", env: {}, publicHost: "localhost:3000",
    publicProtocol: "http" }), "http://localhost:3000", "an unusable browser origin falls back to the request host");

  const target = http.createServer((_request, response) => {
    response.writeHead(200, { "Content-Type": "text/html" });
    response.end("<!doctype html><html><head></head><body>app</body></html>");
  });
  await new Promise(resolve => target.listen(0, "127.0.0.1", resolve));
  const registry = createLaunchPreviewProxyRegistry({ env: process.env });
  try {
    const preview = await registry.ensure({
      editorOrigin,
      sessionId: "session-browser-origin",
      targetHref: `http://127.0.0.1:${target.address().port}/`,
      terminalSessionId: "terminal-browser-origin"
    });
    const body = await (await fetch(preview.href, { redirect: "follow" })).text();
    assert.match(body, /"parentOrigins":\["https:\/\/v64preview-abc\.acme\.users\.example"\]/u);
  } finally {
    await registry.closeAll();
    await new Promise(resolve => target.close(resolve));
  }
});

test("without a browser origin the editor origin comes from the editor's own request", () => {
  assert.equal(previewEditorOrigin({ env: {}, publicHost: "localhost:3000", publicProtocol: "http" }),
    "http://localhost:3000");
  assert.equal(previewEditorOrigin({
    env: { VIBE64_PUBLIC_PROTOCOL: "https" },
    publicHost: "acme.users.example",
    publicProtocol: "http"
  }), "https://acme.users.example", "a configured public protocol wins for a public editor host");
  assert.equal(previewEditorOrigin({
    env: { VIBE64_PUBLIC_PROTOCOL: "https" },
    publicHost: "127.0.0.1:3000",
    publicProtocol: "http"
  }), "http://127.0.0.1:3000", "a loopback editor keeps its request protocol");
  for (const publicHost of ["", "evil.example/path", "user@evil.example", "evil.example?x"]) {
    assert.equal(previewEditorOrigin({ env: {}, publicHost, publicProtocol: "https" }), "");
  }
  assert.equal(previewEditorOrigin({ env: {}, publicHost: "acme.example", publicProtocol: "javascript" }), "");
});

test("preview public origin nests the Preview under its editor host", () => {
  const publicOrigin = previewPublicOriginForLaunch({
    env: {},
    publicHost: "kim.studio.example",
    sessionId: "2026-06-19_14-44-21",
    targetHref: "http://127.0.0.1:4100/home",
    terminalSessionId: "38a93bff-7956-47f7-a2df-fd2906498869"
  });

  assert.match(publicOrigin, /^https:\/\/v64preview-[a-z0-9]{12}\.kim\.studio\.example$/u);
});

test("preview public origin follows the Studio HTTPS protocol by default", () => {
  const publicOrigin = previewPublicOriginForLaunch({
    env: {
      VIBE64_PREVIEW_PUBLIC_DOMAIN: "studio.example",
      VIBE64_PUBLIC_PROTOCOL: "https",
      VIBE64_PUBLIC_USER_DOMAIN: "studio.example"
    },
    publicHost: "pass.studio.example",
    publicProtocol: "https",
    sessionId: "2026-07-10_05-25-34",
    targetHref: "http://127.0.0.1:4102/",
    terminalSessionId: "preview-terminal"
  });

  assert.match(publicOrigin, /^https:\/\/v64preview-[a-z0-9]{12}\.pass\.studio\.example$/u);
});

test("independent editor namespaces keep cloned session preview routes distinct", () => {
  const options = { publicHost: "pass.studio.example", sessionId: "same-cloned-session" };
  const origin = (namespace) => previewPublicOriginForLaunch({ ...options,
    env: { VIBE64_PREVIEW_PUBLIC_NAMESPACE: namespace } });
  assert.equal(origin(""), previewPublicOriginForLaunch({ ...options, env: {} }));
  assert.equal(origin("first"), origin("first"));
  assert.notEqual(origin("first"), origin("second"));
  assert.match(origin("first"), /^https:\/\/v64preview-[a-z0-9]{12}\.pass\.studio\.example$/u);
});

test("preview public origin uses workspace configuration without a request host", () => {
  const env = {
    VIBE64_PREVIEW_PUBLIC_DOMAIN: "studio.example",
    VIBE64_PUBLIC_PROTOCOL: "https",
    VIBE64_PUBLIC_USER_DOMAIN: "studio.example",
    VIBE64_WORKSPACE: "pass"
  };
  const sessionId = "2026-07-10_05-25-34";

  assert.equal(
    previewPublicOriginForLaunch({ env, sessionId }),
    previewPublicOriginForLaunch({
      env,
      publicHost: "pass.studio.example",
      sessionId
    })
  );
});

test("preview public origin rejects invalid workspace configuration", () => {
  assert.equal(previewPublicOriginForLaunch({
    env: {
      VIBE64_PREVIEW_PUBLIC_DOMAIN: "studio.example",
      VIBE64_PUBLIC_PROTOCOL: "https",
      VIBE64_PUBLIC_USER_DOMAIN: "studio.example",
      VIBE64_WORKSPACE: "invalid.workspace"
    },
    sessionId: "2026-07-10_05-25-34"
  }), "");
});

test("preview public origin follows the configured public protocol", () => {
  const publicOrigin = previewPublicOriginForLaunch({
    env: {
      VIBE64_PREVIEW_PUBLIC_DOMAIN: "studio.example",
      VIBE64_PREVIEW_PUBLIC_PROTOCOL: "http",
      VIBE64_PUBLIC_PROTOCOL: "https",
      VIBE64_PUBLIC_USER_DOMAIN: "studio.example"
    },
    publicHost: "kim.studio.example",
    sessionId: "2026-06-19_14-44-21",
    targetHref: "http://127.0.0.1:4100/home",
    terminalSessionId: "38a93bff-7956-47f7-a2df-fd2906498869"
  });

  assert.match(publicOrigin, /^https:\/\/v64preview-[a-z0-9]{12}\.kim\.studio\.example$/u);
});

test("preview public origin stays stable across terminal restarts", () => {
  const input = {
    env: {},
    publicHost: "kim.studio.example",
    sessionId: "2026-06-19_14-44-21"
  };

  assert.equal(
    previewPublicOriginForLaunch({
      ...input,
      targetHref: "http://127.0.0.1:4100/home",
      terminalSessionId: "terminal-one"
    }),
    previewPublicOriginForLaunch({
      ...input,
      targetHref: "http://127.0.0.1:4999/home",
      terminalSessionId: "terminal-two"
    })
  );
});

test("preview public origin supports explicit localhost proxy routing config", () => {
  const publicOrigin = previewPublicOriginForLaunch({
    env: {},
    previewPublicDomain: "users.localhost:3000",
    publicHost: "kim.users.localhost:3000",
    publicProtocol: "http",
    publicUserDomain: "users.localhost:3000",
    sessionId: "2026-07-07_12-20-30",
    targetHref: "http://127.0.0.1:4100/home",
    terminalSessionId: "38a93bff-7956-47f7-a2df-fd2906498869"
  });

  assert.match(publicOrigin, /^http:\/\/v64preview-[a-z0-9]{12}\.kim\.users\.localhost:3000$/u);
});

test("preview public origin supports env-driven localhost proxy routing config", () => {
  const publicOrigin = previewPublicOriginForLaunch({
    env: {
      VIBE64_PUBLIC_PROTOCOL: "http",
      VIBE64_PUBLIC_USER_DOMAIN: "users.localhost:3000"
    },
    publicHost: "kim.users.localhost:3000",
    sessionId: "2026-07-07_12-21-30",
    targetHref: "http://127.0.0.1:4100/home",
    terminalSessionId: "38a93bff-7956-47f7-a2df-fd2906498869"
  });

  assert.match(publicOrigin, /^http:\/\/v64preview-[a-z0-9]{12}\.kim\.users\.localhost:3000$/u);
});

test("preview public origin isolates localhost instances by public port", () => {
  const input = {
    env: {
      VIBE64_PUBLIC_PROTOCOL: "http"
    },
    publicProtocol: "http",
    sessionId: "2026-07-07_12-21-30"
  };
  const port3000Origin = previewPublicOriginForLaunch({
    ...input,
    publicHost: "kim.users.localhost:3000"
  });
  const port3001Origin = previewPublicOriginForLaunch({
    ...input,
    publicHost: "kim.users.localhost:3001"
  });

  assert.notEqual(new URL(port3000Origin).hostname, new URL(port3001Origin).hostname);
  assert.match(port3000Origin, /^http:\/\/v64preview-[a-z0-9]{12}\.kim\.users\.localhost:3000$/u);
  assert.match(port3001Origin, /^http:\/\/v64preview-[a-z0-9]{12}\.kim\.users\.localhost:3001$/u);
});

test("web launch target port allocation reserves ports during concurrent spec creation", async () => {
  const fixture = await createLaunchSpecFixture();
  const preferredPort = await portBelowEphemeralRange();
  let firstSpec;
  let secondSpec;
  let releasedSpec;

  try {
    [firstSpec, secondSpec] = await Promise.all([
      createSpec({
        preferredPort,
        session: fixture.session,
        targetRoot: fixture.targetRoot
      }),
      createSpec({
        preferredPort,
        session: fixture.session,
        targetRoot: fixture.targetRoot
      })
    ]);

    assert.equal(firstSpec.ok, true);
    assert.equal(secondSpec.ok, true);
    assert.notEqual(firstSpec.metadata.port, secondSpec.metadata.port);

    const firstPort = firstSpec.metadata.port;
    firstSpec.releasePortReservation();
    secondSpec.releasePortReservation();

    releasedSpec = await createSpec({
      preferredPort: firstPort,
      session: fixture.session,
      targetRoot: fixture.targetRoot
    });

    assert.equal(releasedSpec.ok, true);
    assert.equal(releasedSpec.metadata.port, firstPort);
  } finally {
    firstSpec?.releasePortReservation?.();
    secondSpec?.releasePortReservation?.();
    releasedSpec?.releasePortReservation?.();
    await fixture.cleanup();
  }
});

test("web launch target passes resolved env to the host launch command and redacts command preview", async () => {
  const fixture = await createLaunchSpecFixture();
  let spec;

  try {
    spec = await createSpec({
      preferredPort: await portBelowEphemeralRange(),
      session: fixture.session,
      targetRoot: fixture.targetRoot
    });

    assert.equal(spec.ok, true);
    const agentTarget = new URL(spec.metadata.agentTargetHref);
    assert.equal(agentTarget.hostname, "127.0.0.1");
    assert.equal(agentTarget.port, String(spec.metadata.port));
    assert.equal(agentTarget.pathname, "/");
    assert.equal(spec.command, "bash");
    assert.equal(spec.metadata.terminalOwner.ownerScope, "app");
    assert.equal(spec.metadata.terminalOwner.ownerUserKey, "launch-target");
    assert.equal(spec.metadata.terminalGithubActor.scope, "none");
    assert.equal(spec.metadata.terminalGithubActor.reason, "launch-target");
    const env = spec.env({
      id: "terminal-1"
    });
    assert.equal(env.VIBE64_LAUNCH_AGENT_HOST, "127.0.0.1");
    assert.equal(env.VIBE64_LAUNCH_AGENT_HREF, spec.metadata.agentTargetHref);
    assert.equal(env.APP_PUBLIC_URL, "http://localhost:4100");
    assert.equal(env.AUTH_SUPABASE_PUBLISHABLE_KEY, "pk_test_value");
    assert.equal(env.DB_PASSWORD, "database-password");
    assert.equal(env.VISIBLE_VALUE, "visible");
    const fingerprintEnv = spec.env({ fingerprint: true });
    assert.equal(fingerprintEnv.VIBE64_LAUNCH_AGENT_HREF, "http://127.0.0.1:0/");
    assert.equal(fingerprintEnv.VISIBLE_VALUE, env.VISIBLE_VALUE);
    assert.equal(fingerprintEnv.DB_PASSWORD, env.DB_PASSWORD);
    const args = spec.args({
      id: "terminal-1"
    });

    assert.ok(args.join("\n").includes("HOST=127.0.0.1"));
    assert.ok(args.join("\n").includes(`PORT=${spec.metadata.port}`));
    assert.equal(args.includes("APP_PUBLIC_URL=http://localhost:4100"), false);
    assert.equal(args.includes("AUTH_SUPABASE_PUBLISHABLE_KEY=pk_test_value"), false);
    assert.equal(args.includes("DB_PASSWORD=database-password"), false);
    assert.equal(args.includes(`VIBE64_LAUNCH_AGENT_HREF=${spec.metadata.agentTargetHref}`), false);
    assert.equal(args.includes("VISIBLE_VALUE=visible"), false);

    const commandPreview = spec.commandPreview;
    assert.match(commandPreview, /node -e/u);
    assert.doesNotMatch(commandPreview, /database-password/u);
    assert.doesNotMatch(commandPreview, /pk_test_value/u);
  } finally {
    spec?.releasePortReservation?.();
    await fixture.cleanup();
  }
});

test("launch restart state marks relevant server file changes stale", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-launch-restart-"));
  try {
    await runGit(root, ["init", "--initial-branch=main"]);
    await runGit(root, ["config", "user.email", "vibe64@example.test"]);
    await runGit(root, ["config", "user.name", "Vibe64 Test"]);
    await mkdir(path.join(root, "server"), {
      recursive: true
    });
    await mkdir(path.join(root, "src"), {
      recursive: true
    });
    await writeFile(path.join(root, "server", "app.js"), "export const value = 1;\n");
    await writeFile(path.join(root, "src", "page.vue"), "<template>One</template>\n");
    await runGit(root, ["add", "."]);
    await runGit(root, ["commit", "-m", "Initial app"]);

    const baseline = await createLaunchRestartBaseline({
      restartOnChange: {
        include: ["server/**", "src/**/*.server.js"],
        label: "server files"
      },
      worktreePath: root
    });

    await writeFile(path.join(root, "src", "page.vue"), "<template>Two</template>\n");
    assert.equal((await launchRestartState({
      baseline,
      worktreePath: root
    })).stale, false);

    await writeFile(path.join(root, "src", "direct.server.js"), "export const server = true;\n");
    const directServerState = await launchRestartState({
      baseline,
      worktreePath: root
    });
    assert.equal(directServerState.stale, true);
    assert.deepEqual(directServerState.changedFiles, ["src/direct.server.js"]);

    await runGit(root, ["add", "."]);
    await runGit(root, ["commit", "-m", "Add direct server file"]);
    const committedDirectServerBaseline = await createLaunchRestartBaseline({
      restartOnChange: {
        include: ["server/**", "src/**/*.server.js"],
        label: "server files"
      },
      worktreePath: root
    });

    await writeFile(path.join(root, "server", "app.js"), "export const value = 2;\n");
    const staleState = await launchRestartState({
      baseline: committedDirectServerBaseline,
      worktreePath: root
    });
    assert.equal(staleState.stale, true);
    assert.deepEqual(staleState.changedFiles, ["server/app.js"]);
    assert.equal(staleState.reason, "server_source_changed");
  } finally {
    await rm(root, {
      force: true,
      recursive: true
    });
  }
});

test("launch restart state ignores commits of launch-time dirty server content", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-launch-restart-dirty-"));
  try {
    await runGit(root, ["init", "--initial-branch=main"]);
    await runGit(root, ["config", "user.email", "vibe64@example.test"]);
    await runGit(root, ["config", "user.name", "Vibe64 Test"]);
    await mkdir(path.join(root, "server"), {
      recursive: true
    });
    await writeFile(path.join(root, "server", "app.js"), "export const value = 1;\n");
    await runGit(root, ["add", "."]);
    await runGit(root, ["commit", "-m", "Initial app"]);

    await writeFile(path.join(root, "server", "app.js"), "export const value = 2;\n");
    const baseline = await createLaunchRestartBaseline({
      restartOnChange: {
        include: ["server/**"],
        label: "server files"
      },
      worktreePath: root
    });

    await runGit(root, ["add", "."]);
    await runGit(root, ["commit", "-m", "Commit launch-time content"]);
    assert.equal((await launchRestartState({
      baseline,
      worktreePath: root
    })).stale, false);

    await writeFile(path.join(root, "server", "app.js"), "export const value = 3;\n");
    const staleState = await launchRestartState({
      baseline,
      worktreePath: root
    });
    assert.equal(staleState.stale, true);
    assert.deepEqual(staleState.changedFiles, ["server/app.js"]);
  } finally {
    await rm(root, {
      force: true,
      recursive: true
    });
  }
});

test("launch restart state detects first commits that change launch-time server content", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-launch-restart-unborn-"));
  try {
    await runGit(root, ["init", "--initial-branch=main"]);
    await runGit(root, ["config", "user.email", "vibe64@example.test"]);
    await runGit(root, ["config", "user.name", "Vibe64 Test"]);
    await mkdir(path.join(root, "server"), {
      recursive: true
    });
    await writeFile(path.join(root, "server", "app.js"), "export const value = 1;\n");
    const baseline = await createLaunchRestartBaseline({
      restartOnChange: {
        include: ["server/**"],
        label: "server files"
      },
      worktreePath: root
    });

    await runGit(root, ["add", "."]);
    await runGit(root, ["commit", "-m", "Commit launch-time content"]);
    assert.equal((await launchRestartState({
      baseline,
      worktreePath: root
    })).stale, false);

    await writeFile(path.join(root, "server", "app.js"), "export const value = 2;\n");
    await runGit(root, ["add", "."]);
    await runGit(root, ["commit", "-m", "Change server content"]);
    const staleState = await launchRestartState({
      baseline,
      worktreePath: root
    });
    assert.equal(staleState.stale, true);
    assert.deepEqual(staleState.changedFiles, ["server/app.js"]);
  } finally {
    await rm(root, {
      force: true,
      recursive: true
    });
  }
});

async function launchRestartRepository(t, name) {
  const root = await mkdtemp(path.join(os.tmpdir(), `vibe64-launch-restart-${name}-`));
  t.after(() => rm(root, { force: true, recursive: true }));
  await runGit(root, ["init", "--initial-branch=main"]);
  await runGit(root, ["config", "user.email", "vibe64@example.test"]);
  await runGit(root, ["config", "user.name", "Vibe64 Test"]);
  await mkdir(path.join(root, "server"), { recursive: true });
  return root;
}

function serverRestartBaseline(root) {
  return createLaunchRestartBaseline({
    restartOnChange: { include: ["server/**"], label: "server files" },
    worktreePath: root
  });
}

test("launch restart state marks a server file stale when the content it launched with is reverted or deleted", async (t) => {
  const root = await launchRestartRepository(t, "reverted");
  await writeFile(path.join(root, "server", "app.js"), "export const value = 1;\n");
  await runGit(root, ["add", "."]);
  await runGit(root, ["commit", "-m", "Initial app"]);
  // The Preview starts with an edited app.js and a new, untracked helper.js.
  await writeFile(path.join(root, "server", "app.js"), "export const value = 2;\n");
  await writeFile(path.join(root, "server", "helper.js"), "export const helper = true;\n");
  const baseline = await serverRestartBaseline(root);

  await runGit(root, ["checkout", "--", "server/app.js"]);
  const reverted = await launchRestartState({ baseline, worktreePath: root });
  assert.equal(reverted.stale, true, "the server still runs the edit that was reverted");
  assert.deepEqual(reverted.changedFiles, ["server/app.js"]);

  await rm(path.join(root, "server", "helper.js"));
  const deleted = await launchRestartState({ baseline, worktreePath: root });
  assert.equal(deleted.stale, true);
  assert.deepEqual(deleted.changedFiles, ["server/app.js", "server/helper.js"]);
});

test("launch restart state names only the server files that changed since launch, not every dirty one", async (t) => {
  const root = await launchRestartRepository(t, "named");
  await writeFile(path.join(root, "server", "a.js"), "export const a = 1;\n");
  await writeFile(path.join(root, "server", "b.js"), "export const b = 1;\n");
  await runGit(root, ["add", "."]);
  await runGit(root, ["commit", "-m", "Initial app"]);
  await writeFile(path.join(root, "server", "a.js"), "export const a = 2;\n");
  const baseline = await serverRestartBaseline(root);

  await writeFile(path.join(root, "server", "b.js"), "export const b = 2;\n");
  const state = await launchRestartState({ baseline, worktreePath: root });
  assert.equal(state.stale, true);
  assert.deepEqual(state.changedFiles, ["server/b.js"], "a.js is dirty, but as it was when the Preview started");
});

test("a repeated launch restart read reads no server file again while nothing changed, whatever the source's size", async (t) => {
  // A launch started before the first commit compares every tracked server file with what it launched with.
  async function repeatedReads(size) {
    const root = await launchRestartRepository(t, `size-${size}`);
    for (let index = 0; index < size; index += 1) {
      await writeFile(path.join(root, "server", `file-${index}.js`), `export const value = ${index};\n`);
    }
    const baseline = await serverRestartBaseline(root);
    await runGit(root, ["add", "."]);
    await runGit(root, ["commit", "-m", "Commit launch-time content"]);
    let reads = 0;
    const readFile = (...args) => {
      reads += 1;
      return readFileBeneath(...args);
    };
    assert.equal((await launchRestartState({ baseline, worktreePath: root }, { readFile })).stale, false);
    // The counter counts: the first read hashes each launched server file once, through the readFile given.
    assert.equal(reads, size, "the first read reads each server file once");
    reads = 0;
    assert.equal((await launchRestartState({ baseline, worktreePath: root }, { readFile })).stale, false);
    return reads;
  }
  const small = await repeatedReads(3);
  const large = await repeatedReads(30);
  assert.deepEqual({ small, large }, { small: 0, large: 0 });
});

test("a repeated launch restart read hashes no dirty server file again while none changed, however many are dirty", async (t) => {
  // Files dirty at launch stay dirty while the session works; each status read asks whether one changed since.
  async function repeatedReads(size) {
    const root = await launchRestartRepository(t, `dirty-${size}`);
    for (let index = 0; index < size; index += 1) {
      await writeFile(path.join(root, "server", `file-${index}.js`), `export const value = ${index};\n`);
    }
    await runGit(root, ["add", "."]);
    await runGit(root, ["commit", "-m", "Initial app"]);
    const settled = new Date(Date.now() - 60_000);
    for (let index = 0; index < size; index += 1) {
      const file = path.join(root, "server", `file-${index}.js`);
      await writeFile(file, `export const value = ${index + 1000};\n`);
      await utimes(file, settled, settled);
    }
    const baseline = await serverRestartBaseline(root);
    let reads = 0;
    const readFile = (...args) => {
      reads += 1;
      return readFileBeneath(...args);
    };
    assert.equal((await launchRestartState({ baseline, worktreePath: root }, { readFile })).stale, false);
    reads = 0;
    assert.equal((await launchRestartState({ baseline, worktreePath: root }, { readFile })).stale, false);
    const repeated = reads;
    // An edit of the same size is still seen: its file's change time and modification time moved.
    await writeFile(path.join(root, "server", "file-0.js"), "export const value = 2000;\n");
    const edited = await launchRestartState({ baseline, worktreePath: root }, { readFile });
    assert.deepEqual({ changedFiles: edited.changedFiles, stale: edited.stale }, { changedFiles: ["server/file-0.js"], stale: true });
    return repeated;
  }
  const small = await repeatedReads(3);
  const large = await repeatedReads(30);
  assert.deepEqual({ small, large }, { small: 0, large: 0 });
});

test("a launch's readiness marker counts only on a line of its own, whatever spinner and colour surround it", () => {
  const marker = "__VIBE64_LAUNCH_READY__shop_3000";
  assert.equal(launchReadinessMarkerLineSeen(`starting\r\n\u001b[32m⠴ ${marker} ⠦\u001b[0m\r\nlistening\n`, marker), true);
  assert.equal(launchReadinessMarkerLineSeen(`starting\rwaiting\r${marker}\r`, marker), true);
  assert.equal(launchReadinessMarkerLineSeen(`echo "${marker}"\n`, marker), false, "a command that names the marker is not the marker");
  assert.equal(launchReadinessMarkerLineSeen(`${marker}\n`, ""), false);
});

test("a status read repairs a running launch's readiness from its output, and not one that exited", async () => {
  const marker = "__VIBE64_LAUNCH_READY__shop_3000";
  const launch = (patch = {}) => ({
    id: "terminal-1",
    metadata: { readinessMarker: marker },
    output: `building\n⠴ ${marker}\n`,
    status: "running",
    ...patch
  });
  const calls = [];
  const markReady = (answer) => async (input) => {
    calls.push(input);
    return answer;
  };
  const readyTerminal = { id: "terminal-1", status: "running" };

  assert.equal(await repairLaunchReadinessFromOutput({
    markReady: markReady({ ready: true, terminal: readyTerminal }),
    sessionId: "session-1",
    terminal: launch()
  }), readyTerminal);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].source, "marker-repair");
  assert.equal(calls[0].terminalSession.id, "terminal-1");

  // The launch exited while it was being marked ready: it is not ready.
  calls.length = 0;
  assert.equal(await repairLaunchReadinessFromOutput({
    markReady: markReady({ ready: false, terminal: { ...readyTerminal, status: "exited" } }),
    sessionId: "session-1",
    terminal: launch()
  }), null);
  assert.equal(calls.length, 1);

  // Nothing to repair: exited, already ready, or the marker not on a line of its own.
  calls.length = 0;
  for (const terminal of [
    launch({ status: "exited" }),
    launch({ metadata: { launchReady: true, readinessMarker: marker } }),
    launch({ output: `echo ${marker}\n` })
  ]) {
    assert.equal(await repairLaunchReadinessFromOutput({
      markReady: markReady({ ready: true, terminal: readyTerminal }),
      sessionId: "session-1",
      terminal
    }), null);
  }
  assert.equal(calls.length, 0);
});

test("launch restart baseline is unavailable outside git worktrees", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-launch-no-git-"));
  try {
    await mkdir(path.join(root, "server"), {
      recursive: true
    });
    await writeFile(path.join(root, "server", "app.js"), "export const value = 1;\n");

    assert.equal(await createLaunchRestartBaseline({
      restartOnChange: {
        include: ["server/**"]
      },
      worktreePath: root
    }), null);
  } finally {
    await rm(root, {
      force: true,
      recursive: true
    });
  }
});

/** A process in a new session's Preview namespace, as a launch starts one, closed when the test ends. */
function launchRun(t, metadata) {
  const sessionId = `started-before-${crypto.randomUUID()}`;
  const namespace = outputTargetTerminalNamespace(sessionId);
  const run = startTerminalSession({
    args: ["-e", "setInterval(() => {}, 1000)"],
    command: process.execPath,
    commandPreview: "preview app",
    metadata,
    namespace
  });
  let closed = false;
  const close = async () => {
    if (closed) return;
    closed = true;
    await closeTerminalSession(run.id, { namespace });
  };
  t.after(close);
  assert.ok(run.createdAt, "a launch run has its start time");
  return { close, sessionId, at: (offset) => new Date(Date.parse(run.createdAt) + offset).toISOString() };
}

// A managed Preview counts as running old code (Update's answer, the restart after a workspace preparation) only when
// its process started before the time asked: one started at or after it, a stopped one and an output that is no web
// Preview never do.
test("a Preview counts as started before a time only when its running web process started earlier", async (t) => {
  const web = launchRun(t, { outputPresentationKind: "web" });
  assert.equal(previewStartedBefore(web.sessionId, web.at(1)), true, "started a moment before");
  assert.equal(previewStartedBefore(web.sessionId, web.at(0)), false, "started at that time");
  assert.equal(previewStartedBefore(web.sessionId, web.at(-1)), false, "started after it");
  assert.equal(previewStartedBefore(web.sessionId, ""), false, "no time asked");
  const other = launchRun(t, { outputPresentationKind: "terminal" });
  assert.equal(previewStartedBefore(other.sessionId, other.at(1)), false, "an output that is no web Preview");
  const stopped = launchRun(t, { outputPresentationKind: "web" });
  await stopped.close();
  assert.equal(previewStartedBefore(stopped.sessionId, stopped.at(1)), false, "a stopped Preview");
  assert.equal(previewStartedBefore(`started-before-${crypto.randomUUID()}`, new Date().toISOString()), false, "no Preview");
});

test("the restart after a workspace preparation leaves a Preview started after it finished, and a session with none, unprepared", async (t) => {
  let prepared = 0;
  const controller = createOutputTargetTerminalController({ env: process.env, stopPreviewBrowsers: async () => ({ ok: true }), ensureProjectServices: async () => {}, openProjectForStart: async () => ({ ok: true }), publishSessionChanged: async () => null, sessionAdmissionFailure: () => null,
    ensureWorkspacePrepared() {
      prepared += 1;
      return { ok: false, error: "This test starts no app." };
    },
    project: { currentProjectSlug: () => "", async createRuntime() { return {
      store: {},
      async getSession(sessionId) { return { sessionId, metadata: {} }; },
      getSessionWithoutSource(sessionId) { return this.getSession(sessionId); }
    }; }, createRuntimeWithoutSource(options) { return this.createRuntime(options); } }
  });
  t.after(() => controller.close());
  const web = launchRun(t, { outputPresentationKind: "web" });
  assert.deepEqual(await controller.restartPreviewAfterWorkspaceSetup(web.sessionId, { finishedAt: web.at(-1) }), { ok: true, restarted: false });
  assert.deepEqual(await controller.restartPreviewAfterWorkspaceSetup(`started-before-${crypto.randomUUID()}`, { finishedAt: new Date().toISOString() }),
    { ok: true, restarted: false });
  assert.equal(prepared, 0, "neither asks for a preparation or a start");
});

// After a check's workspace preparation (a plan's check, Fix it with AI's add-service check), the check reads whether
// Preview runs on what it prepared: a Stop leaves it not running, any other refusal says why, and a running web
// Preview is waited for until it is ready or reported when it exits first.
test("the restart after a check's preparation answers running, not running, or why Preview is not ready", async () => {
  const finishedAt = "2026-12-23T08:05:00.000Z";
  const run = { id: "run-1", createdAt: "2026-12-23T08:00:00.000Z", status: "running", metadata: { outputPresentationKind: "web", outputTargetId: "app" } };
  const answer = async (restarted, statuses) => {
    const asked = [];
    const terminals = createServiceSessionTerminals({ outputTarget: {
      async restartPreviewAfterWorkspaceSetup(sessionId, setup) {
        asked.push([sessionId, setup]);
        return restarted;
      },
      async launchStatus() { return statuses.length > 1 ? statuses.shift() : statuses[0]; }
    } });
    const result = await terminals.restartPreviewAfterSetup("session-1", { finishedAt });
    assert.deepEqual(asked, [["session-1", { finishedAt }]]);
    return result;
  };
  const ready = { ok: true, activeTerminal: run, previewTarget: { href: "https://preview.example/" } };
  const starting = { ok: true, activeTerminal: run, previewTarget: { href: "" } };
  const exited = { ok: true, activeTerminal: { ...run, status: "exited" }, preview: { message: "The app exited with code 1." } };
  assert.deepEqual(await answer({ ok: false, code: "vibe64_preview_stopped", error: "Preview was stopped explicitly." }, [ready]),
    { ok: true, running: false }, "a stopped Preview stays stopped, and nothing is wrong");
  assert.deepEqual(await answer({ ok: false, error: "Workspace preparation failed." }, [ready]),
    { ok: false, code: "vibe64_preview_not_ready", error: "Workspace preparation failed." });
  assert.deepEqual(await answer({ ok: true, restarted: false }, [{ ok: true, activeTerminal: null }]), { ok: true, running: false });
  assert.deepEqual(await answer({ ok: true, restarted: false }, [{ ok: true, activeTerminal: { ...run, metadata: { outputPresentationKind: "terminal" } } }]),
    { ok: true, running: false }, "an output that is no web Preview is not waited for");
  assert.deepEqual(await answer({ ok: true, restarted: false }, [ready]), { ok: true, running: true });
  assert.deepEqual(await answer(run, [starting, exited]), { ok: false, code: "vibe64_preview_not_ready", error: "The app exited with code 1." });
});

test("HTTP launch readiness of a test target with several app servers waits for every one, and names the one that never answered", async () => {
  const { createServer } = await import("node:http");
  const requests = [0, 0];
  const servers = [0, 1].map((index) => createServer((request, response) => {
    requests[index] += 1;
    // The second server answers only on its third probe, and /never never.
    response.writeHead(request.url === "/never" ? 503 : index === 0 || requests[1] >= 3 ? 200 : 503);
    response.end();
  }));
  await Promise.all(servers.map((server) => new Promise((resolve) => server.listen(0, "127.0.0.1", resolve))));
  try {
    const [first, second] = servers.map((server) => `http://127.0.0.1:${server.address().port}/api/health`);
    const ready = httpReadinessProbeCommand({ href: first, moreHrefs: [second], marker: "[[ALL-READY]]", timeoutSeconds: 10 });
    assert.match((await execFileAsync("bash", ["-lc", ready])).stdout, /\[\[ALL-READY\]\]/u);
    assert.deepEqual(requests, [1, 3], "an answered server is not probed again; the launch waits for the last");
    const never = `http://127.0.0.1:${servers[1].address().port}/never`;
    const unready = httpReadinessProbeCommand({ href: first, moreHrefs: [never], marker: "[[ALL-READY]]", timeoutSeconds: 1 });
    await assert.rejects(execFileAsync("bash", ["-lc", unready], { timeout: 10_000 }), (error) => {
      assert.equal(error.code, 1);
      assert.doesNotMatch(error.stdout, /ALL-READY/u);
      assert.match(error.stderr, new RegExp(`GET ${never.replace(/[.]/gu, "\\.")} did not return 200`, "u"));
      return true;
    });
  } finally {
    await Promise.all(servers.map((server) => new Promise((resolve) => server.close(resolve))));
  }
});
