import assert from "node:assert/strict";
import { access, cp, lstat, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { createServer as createNetServer } from "node:net";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { createInstalledRuntime } from "@jskit-ai/kernel/server/platform";
import { LOCALHOST_CHECK_BYPASS_ENV } from "@local/vibe64-core/server/localhostCheckBypass";
import {
  VIBE64_PROJECTS_ROOT_ENV,
  VIBE64_SELF_TARGET_SYSTEM_ROOT_ENV,
  VIBE64_SYSTEM_ROOT_ENV
} from "@local/vibe64-core/server/studioRoots";
import {
  VIBE64_RUNTIME_NAMESPACE_ENV
} from "@local/studio-terminal-core/server/studioRuntimeIdentity";
import { CONVERSATIONS_ONE_SERVER_ENV } from "@local/vibe64-core/server/conversationTurnLeases";
import { configureVibe64Host } from "../../packages/vibe64-execution/src/server/hostProfile.js";
import { ownEditorRoots } from "../fixtures/ownEditorRoots.js";
import { createServer, resolveListenTarget, startServer } from "../../server.js";
import { resolveRuntimeEnv } from "../../server/lib/runtimeEnv.js";
import { assertSafeLocalModeListenTarget } from "../../server/lib/runtimeProfile.js";

process.env[VIBE64_RUNTIME_NAMESPACE_ENV] = "unit-owner";

const sourceRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

test("server defaults to loopback host", () => {
  const previousHost = process.env.HOST;
  const previousPort = process.env.PORT;
  delete process.env.HOST;
  delete process.env.PORT;
  try {
    assert.equal(resolveRuntimeEnv().HOST, "127.0.0.1");
    assert.equal(resolveRuntimeEnv().PORT, "");
    assert.equal(resolveListenTarget({ env: resolveRuntimeEnv() }).transport, "socket");
    // PORT=0 asks for a port the system picks as the server listens, never the default one, which another server may
    // hold (a release's start-up check on a machine where 3000 is taken).
    process.env.PORT = "0";
    assert.equal(resolveRuntimeEnv().PORT, "0");
    assert.equal(resolveListenTarget({ env: resolveRuntimeEnv() }).port, 0);
  } finally {
    if (previousHost == null) {
      delete process.env.HOST;
    } else {
      process.env.HOST = previousHost;
    }
    if (previousPort == null) {
      delete process.env.PORT;
    } else {
      process.env.PORT = previousPort;
    }
  }
});

// A TCP port is reachable from the whole network unless the server binds loopback: the local editor refuses any other
// host before it starts anything, and refuses to start with no folder to edit.
test("the local editor refuses to listen anywhere but loopback, and to start with no target folder", async (t) => {
  const previousBypass = process.env[LOCALHOST_CHECK_BYPASS_ENV];
  delete process.env[LOCALHOST_CHECK_BYPASS_ENV];
  t.after(() => {
    if (previousBypass === undefined) delete process.env[LOCALHOST_CHECK_BYPASS_ENV];
    else process.env[LOCALHOST_CHECK_BYPASS_ENV] = previousBypass;
  });
  const roots = await ownEditorRoots(t);
  for (const host of ["0.0.0.0", "::", "192.168.1.20", "person.example.test"]) {
    await assert.rejects(startServer({ ...roots, host, port: 0, strictPort: false }), { code: "vibe64_local_mode_public_host" }, host);
  }
  const local = { mode: "local" };
  for (const host of ["127.0.0.1", "localhost", "::1", "[::1]", "LOCALHOST"]) {
    assert.doesNotThrow(() => assertSafeLocalModeListenTarget(local, { transport: "tcp", host }), host);
  }
  assert.doesNotThrow(() => assertSafeLocalModeListenTarget(local, { transport: "socket", socketPath: path.join(roots.systemRoot, "editor.sock") }));
  await assert.rejects(
    createServer({ ...roots, runtimeProfile: { local: true, mode: "local", singleTargetRoot: "" } }),
    { code: "vibe64_local_mode_target_required" }
  );
});

// A start whose port is taken fails, and leaves nothing of the editor behind: its runtime is closed and its stop
// handlers are gone, as when its socket cannot be bound.
test("a TCP start whose port is taken closes the editor it made before failing", async (t) => {
  const holder = createNetServer();
  await new Promise((resolve) => holder.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => holder.close(resolve)));
  const signals = () => [process.listenerCount("SIGINT"), process.listenerCount("SIGTERM")];
  const before = signals();
  await assert.rejects(
    startServer({ ...await ownEditorRoots(t), host: "127.0.0.1", port: holder.address().port, strictPort: true }),
    { code: "EADDRINUSE" }
  );
  assert.deepEqual(signals(), before, "the failed start's stop handlers are removed");
});

test("runtime env carries the Learning catalogue repository the Training provider installs from", () => {
  const previous = process.env.VIBE64_LEARNING_CATALOG_REPOSITORY;
  try {
    delete process.env.VIBE64_LEARNING_CATALOG_REPOSITORY;
    assert.equal(resolveRuntimeEnv().VIBE64_LEARNING_CATALOG_REPOSITORY, undefined);
    process.env.VIBE64_LEARNING_CATALOG_REPOSITORY = " example/catalogue ";
    assert.equal(resolveRuntimeEnv().VIBE64_LEARNING_CATALOG_REPOSITORY, "example/catalogue");
  } finally {
    if (previous == null) delete process.env.VIBE64_LEARNING_CATALOG_REPOSITORY;
    else process.env.VIBE64_LEARNING_CATALOG_REPOSITORY = previous;
  }
});

test("runtime env files load into the one runtime env, with the server's own settings resolved", async () => {
  const keys = [
    "HOST",
    "PORT",
    "JSKIT_REALTIME_DEBUG",
    VIBE64_RUNTIME_NAMESPACE_ENV,
    VIBE64_PROJECTS_ROOT_ENV,
    VIBE64_SELF_TARGET_SYSTEM_ROOT_ENV,
    VIBE64_SYSTEM_ROOT_ENV,
    "VIBE64_LISTEN_SOCKET"
  ];
  const previous = new Map(keys.map((key) => [key, process.env[key]]));
  const envRoot = await mkdtemp(path.join(tmpdir(), "vibe64-runtime-env-"));
  const appEnvFile = path.join(envRoot, ".env");

  try {
    for (const key of keys) {
      delete process.env[key];
    }
    await writeFile(appEnvFile, [
      "HOST=0.0.0.0",
      "PORT=3939",
      `${VIBE64_RUNTIME_NAMESPACE_ENV}=unit-owner`,
      `${VIBE64_PROJECTS_ROOT_ENV}=/tmp/vibe64-file-projects-root`,
      "VIBE64_LISTEN_SOCKET=/tmp/vibe64-file.sock",
      `${VIBE64_SYSTEM_ROOT_ENV}=/tmp/vibe64-file-system-root`,
      "JSKIT_REALTIME_DEBUG=1"
    ].join("\n"), "utf8");

    // The app root's .env loads once per process; this file stands in for it.
    process.loadEnvFile(appEnvFile);

    assert.equal(process.env.HOST, "0.0.0.0");
    assert.equal(process.env.PORT, "3939");
    assert.equal(process.env[VIBE64_PROJECTS_ROOT_ENV], "/tmp/vibe64-file-projects-root");
    assert.equal(process.env[VIBE64_SYSTEM_ROOT_ENV], "/tmp/vibe64-file-system-root");
    assert.equal(process.env.VIBE64_LISTEN_SOCKET, "/tmp/vibe64-file.sock");

    const runtimeEnv = resolveRuntimeEnv();
    assert.equal(runtimeEnv.HOST, "0.0.0.0");
    assert.equal(runtimeEnv.PORT, "3939");
    assert.equal(runtimeEnv[VIBE64_PROJECTS_ROOT_ENV], "/tmp/vibe64-file-projects-root");
    assert.equal(runtimeEnv[VIBE64_SYSTEM_ROOT_ENV], undefined);
    // Every process variable reaches the features, PATH included.
    assert.equal(runtimeEnv.VIBE64_LISTEN_SOCKET, "/tmp/vibe64-file.sock");
    assert.equal(runtimeEnv.PATH, process.env.PATH);
    assert.equal(runtimeEnv.JSKIT_REALTIME_DEBUG, "1");
    process.env.JSKIT_REALTIME_DEBUG = "0";
    assert.equal(resolveRuntimeEnv().JSKIT_REALTIME_DEBUG, "0");
    delete process.env.JSKIT_REALTIME_DEBUG;
    assert.equal(resolveRuntimeEnv().JSKIT_REALTIME_DEBUG, undefined);

    process.env[VIBE64_SELF_TARGET_SYSTEM_ROOT_ENV] = "1";
    const selfTargetRuntimeEnv = resolveRuntimeEnv();
    assert.equal(selfTargetRuntimeEnv[VIBE64_SYSTEM_ROOT_ENV], "/tmp/vibe64-file-system-root");
  } finally {
    for (const [key, value] of previous.entries()) {
      if (value == null) {
        delete process.env[key];
      } else {
        process.env[key] = value;
      }
    }
    await rm(envRoot, {
      force: true,
      recursive: true
    });
  }
});
/**
 * The address and protocol a request reaches a server created with `trustedProxies` as TRUSTED_PROXIES (unset when
 * undefined), for each of `requests`.
 * @param {{ managedSourceRoot: string, systemRoot: string }} roots the server's own folders (ownEditorRoots)
 * @param {string | undefined} trustedProxies
 * @param {Array<{ remoteAddress: string, headers?: Record<string, string> }>} requests
 */
async function clientsSeen(roots, trustedProxies, requests) {
  const previous = process.env.TRUSTED_PROXIES;
  if (trustedProxies === undefined) delete process.env.TRUSTED_PROXIES;
  else process.env.TRUSTED_PROXIES = trustedProxies;
  try {
    const app = await createServer(roots);
    app.get("/__test/client-address", (request) => ({ ip: request.ip, protocol: request.protocol }));
    try {
      const seen = [];
      for (const { remoteAddress, headers = {} } of requests) {
        seen.push((await app.inject({ method: "GET", url: "/__test/client-address", remoteAddress, headers })).json());
      }
      return seen;
    } finally {
      await app.close();
    }
  } finally {
    if (previous === undefined) delete process.env.TRUSTED_PROXIES;
    else process.env.TRUSTED_PROXIES = previous;
  }
}

test("the editor believes X-Forwarded-For and -Proto only from the proxies TRUSTED_PROXIES names", async (t) => {
  const roots = await ownEditorRoots(t);
  // A host's edge ends TLS and sends the visitor's address; a visitor's own header changes nothing.
  const edge = "203.0.113.40";
  assert.deepEqual(await clientsSeen(roots, `loopback,${edge}`, [
    { remoteAddress: edge, headers: { "x-forwarded-for": "198.51.100.7", "x-forwarded-proto": "https" } },
    { remoteAddress: edge, headers: { "x-forwarded-for": "127.0.0.1, 198.51.100.7", "x-forwarded-proto": "https" } },
    { remoteAddress: "198.51.100.9", headers: { "x-forwarded-for": "127.0.0.1", "x-forwarded-proto": "https" } }
  ]), [
    { ip: "198.51.100.7", protocol: "https" },
    { ip: "198.51.100.7", protocol: "https" },
    { ip: "198.51.100.9", protocol: "http" }
  ]);
  // Unset, only a proxy on the machine itself is believed (JSKIT's default).
  assert.deepEqual(await clientsSeen(roots, undefined, [
    { remoteAddress: edge, headers: { "x-forwarded-for": "198.51.100.7" } },
    { remoteAddress: "127.0.0.1", headers: { "x-forwarded-for": "198.51.100.7" } }
  ]), [
    { ip: edge, protocol: "http" },
    { ip: "198.51.100.7", protocol: "http" }
  ]);
});

test("GET /api/health returns built-in health response", async (t) => {
  const app = await createServer(await ownEditorRoots(t));
  try {
    const response = await app.inject({
      method: "GET",
      url: "/api/health"
    });

    assert.equal(response.statusCode, 200);
    assert.equal(response.json().ok, true);
  } finally {
    await app.close();
  }
});

test("local single-folder server redirects / and /app to the startup project route", async () => {
  const targetRoot = await mkdtemp(path.join(tmpdir(), "vibe64-local-target-"));
  const systemRoot = await mkdtemp(path.join(tmpdir(), "vibe64-local-system-"));
  let app = null;

  try {
    app = await createServer({
      runtimeMode: "local",
      startupSlug: "local-target",
      systemRoot,
      targetRoot
    });
    const response = await app.inject({
      method: "GET",
      url: "/app?from=test"
    });

    assert.equal(response.statusCode, 302);
    assert.equal(response.headers.location, "/app/project/local-target?from=test");
    const root = await app.inject({ method: "GET", url: "/" });
    assert.equal(root.statusCode, 302);
    assert.equal(root.headers.location, "/app/project/local-target");
  } finally {
    await app?.close();
    await rm(targetRoot, {
      force: true,
      recursive: true
    });
    await rm(systemRoot, {
      force: true,
      recursive: true
    });
  }
});

test("server first start records the release baseline only for a fresh state root", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "vibe64-baseline-"));
  const fresh = path.join(root, "fresh");
  const existing = path.join(root, "existing");
  await mkdir(path.join(existing, "users"), { recursive: true });
  await writeFile(path.join(existing, "users/owner.json"), "{}\n");
  try {
    for (const systemRoot of [fresh, existing, fresh]) {
      const app = await createServer({ runtimeMode: "local", startupSlug: "local-target", systemRoot, targetRoot: root });
      await app.close();
    }
    const ledger = JSON.parse(await readFile(path.join(fresh, "editor-private/upgrades/applied.json"), "utf8"));
    assert.ok(ledger.applied.length > 0);
    assert.equal(ledger.applied.at(0).id, "20260923-codex-login-id");
    await assert.rejects(lstat(path.join(existing, "upgrades")), { code: "ENOENT" });
    await assert.rejects(lstat(path.join(existing, "editor-private")), { code: "ENOENT" });
  } finally {
    await rm(root, { force: true, recursive: true });
  }
});

// A local installation's state an editor before 1 Dec 2026 wrote keeps its ledger in upgrades/: the next editor's start
// moves it into the private state, where this release's upgrade command reads it, before anything else.
test("server start moves a ledger an editor before 1 Dec 2026 left in upgrades/ into the private state, and records no baseline over it", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "vibe64-ledger-start-"));
  const systemRoot = path.join(root, "existing");
  const ledger = `${JSON.stringify({ version: 1, applied: [{ id: "20260923-codex-login-id", completedAt: "2026-11-20T00:00:00.000Z" }] })}\n`;
  await mkdir(path.join(systemRoot, "upgrades"), { recursive: true });
  await writeFile(path.join(systemRoot, "upgrades/applied.json"), ledger);
  await mkdir(path.join(systemRoot, "users"), { recursive: true });
  await writeFile(path.join(systemRoot, "users/owner.json"), "{}\n");
  try {
    const app = await createServer({ runtimeMode: "local", startupSlug: "local-target", systemRoot, targetRoot: root });
    await app.close();
    assert.equal(await readFile(path.join(systemRoot, "editor-private/upgrades/applied.json"), "utf8"), ledger);
    await assert.rejects(lstat(path.join(systemRoot, "upgrades/applied.json")), { code: "ENOENT" });
  } finally {
    await rm(root, { force: true, recursive: true });
  }
});

test("composed server startup removes the private state of a project whose namespace is gone", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "vibe64-orphan-sweep-"));
  const systemRoot = path.join(root, "system");
  const projectsRoot = path.join(root, "projects");
  // Each project's record is in its private folder (Core's projectState.js), beside its runtime state's folder.
  const orphanRuntime = path.join(systemRoot, "projects", "gone-app");
  const orphanRecord = path.join(systemRoot, "editor-private", "projects", "gone-app", "project.json");
  const keptRecord = path.join(systemRoot, "editor-private", "projects", "kept-app", "project.json");
  await mkdir(orphanRuntime, { recursive: true });
  await mkdir(path.join(systemRoot, "projects", "kept-app"), { recursive: true });
  await mkdir(path.dirname(orphanRecord), { recursive: true });
  await mkdir(path.dirname(keptRecord), { recursive: true });
  await mkdir(path.join(projectsRoot, "kept-app"), { recursive: true });
  await writeFile(orphanRecord, "{}\n");
  await writeFile(keptRecord, "{}\n");
  let app = null;
  try {
    app = await createServer({
      projectsRoot,
      runtimeProfile: Object.freeze({
        authRequired: false,
        local: false,
        mode: "composed",
        projectCatalogEnabled: true,
        singleTargetRoot: ""
      }),
      systemRoot
    });
    await assert.rejects(access(orphanRuntime), { code: "ENOENT" });
    await assert.rejects(access(path.dirname(orphanRecord)), { code: "ENOENT" });
    await access(keptRecord);
  } finally {
    await app?.close();
    await rm(root, { force: true, recursive: true });
  }
});

/**
 * A composed editor started as production, as a host serves it, with the env its features got. The test restores
 * the process's APP_ENV and NODE_ENV, and must close the editor before removing `systemRoot`.
 * @param {import("node:test").TestContext} t
 */
async function startInProduction(t) {
  const systemRoot = await mkdtemp(path.join(tmpdir(), "vibe64-production-system-"));
  // A production start, which JSKIT refuses without NODE_ENV=production.
  const before = { APP_ENV: process.env.APP_ENV, NODE_ENV: process.env.NODE_ENV };
  Object.assign(process.env, { APP_ENV: "production", NODE_ENV: "production" });
  t.after(() => {
    for (const [name, value] of Object.entries(before)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });
  let featureEnv = null;
  try {
    const app = await createServer({
      runtimeProfile: Object.freeze({
        authRequired: false,
        local: false,
        mode: "composed",
        projectCatalogEnabled: true,
        singleTargetRoot: ""
      }),
      startupSlug: "local-target",
      systemRoot,
      createInstalledRuntime: async (options) => {
        featureEnv = options.env;
        return createInstalledRuntime(options);
      }
    });
    return { app, featureEnv, systemRoot };
  } catch (error) {
    // A failed start has no editor for the caller to close: its folder goes here.
    await rm(systemRoot, { force: true, recursive: true });
    throw error;
  }
}

test("Vibe64 gives its own features no SIDE_EFFECTS, which APP_ENV replaced, and leaves its own APP_ENV to the process", async (t) => {
  const { app, featureEnv, systemRoot } = await startInProduction(t);
  try {
    assert.equal(Object.hasOwn(featureEnv, "SIDE_EFFECTS"), false);
    assert.equal(featureEnv.APP_ENV, "production");
    assert.equal(process.env.APP_ENV, "production");
  } finally {
    await app.close();
    await rm(systemRoot, { force: true, recursive: true });
  }
});

test("a production start with Colleague starts, telling only its own features that it runs as one server", async (t) => {
  assert.equal(process.env[CONVERSATIONS_ONE_SERVER_ENV], undefined, "The host sets nothing for it");
  // Colleague keeps its conversations in a storage without turn leases, which JSKIT's assistant runtime refuses in
  // production unless the app says it runs as one server.
  const { app, featureEnv, systemRoot } = await startInProduction(t);
  try {
    assert.equal(app.vibe64CapabilityRuntime.diagnostics().capabilityIds.includes("vibe64.colleague"), true);
    assert.equal(featureEnv[CONVERSATIONS_ONE_SERVER_ENV], "true");
    assert.equal(process.env[CONVERSATIONS_ONE_SERVER_ENV], undefined, "Never in the env commands start from");
  } finally {
    await app.close();
    await rm(systemRoot, { force: true, recursive: true });
  }
});

test("composed server does not redirect /app through local startup routing", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "vibe64-composed-system-"));
  const systemRoot = path.join(root, "state");
  let app = null;

  try {
    // An app root with a built page of its own: the checkout's dist/ is a build that a fresh checkout (a test
    // machine's) does not have, and without one every page route answers 404.
    const appRoot = path.join(root, "app");
    await mkdir(appRoot);
    for (const entry of ["app.json", "package.json", "server.js", "server", "bin", "config"]) {
      await cp(path.join(sourceRoot, entry), path.join(appRoot, entry), { recursive: true });
    }
    await symlink(path.join(sourceRoot, "node_modules"), path.join(appRoot, "node_modules"));
    await mkdir(path.join(appRoot, "dist"));
    await writeFile(path.join(appRoot, "dist/index.html"), "<!doctype html><html><head><title>Vibe64</title></head><body></body></html>");
    app = await createServer({
      appRoot,
      runtimeProfile: Object.freeze({
        authRequired: false,
        local: false,
        mode: "composed",
        projectCatalogEnabled: true,
        singleTargetRoot: ""
      }),
      startupSlug: "local-target",
      systemRoot
    });
    const response = await app.inject({
      method: "GET",
      url: "/app"
    });

    assert.equal(response.statusCode, 200, "the composed server answers /app itself");
    assert.equal(response.headers.location, undefined);
  } finally {
    await app?.close();
    await rm(root, {
      force: true,
      recursive: true
    });
  }
});

test("started server publishes the local app entry URL", async (t) => {
  const app = await startServer({
    ...await ownEditorRoots(t),
    host: "127.0.0.1",
    port: 0,
    strictPort: false
  });

  try {
    const url = new URL(app.vibe64Url);
    assert.equal(url.hostname, "127.0.0.1");
    assert.equal(url.pathname, "/app");
  } finally {
    await app.close();
  }
});

test("started server defaults to Unix socket when PORT is not set", async (t) => {
  const roots = await ownEditorRoots(t);
  const previousPort = process.env.PORT;
  const socketRoot = await mkdtemp(path.join(tmpdir(), "vibe64-listen-socket-"));
  const socketPath = path.join(socketRoot, "server.sock");
  delete process.env.PORT;
  t.after(async () => {
    configureVibe64Host(null);
    await rm(socketRoot, {
      force: true,
      recursive: true
    });
    if (previousPort == null) {
      delete process.env.PORT;
    } else {
      process.env.PORT = previousPort;
    }
  });
  const app = await startServer({
    ...roots,
    listenSocket: socketPath,
    publicOrigin: "https://person.example.test",
    startupSlug: "shop"
  });

  try {
    assert.equal(app.vibe64Listen.transport, "socket");
    assert.equal(app.vibe64Listen.socketPath, socketPath);
    assert.equal(app.vibe64Url, "https://person.example.test/app/project/shop");
    await access(socketPath);
    const socketInfo = await lstat(socketPath);
    assert.equal(socketInfo.mode & 0o777, 0o600, "only this user reaches a local server socket");
  } finally {
    await app.close();
  }

  // A host whose OS users share files through a group keeps its group-readable socket.
  configureVibe64Host({ sharedGroupAccess: true });
  const sharedApp = await startServer({
    ...roots,
    listenSocket: socketPath,
    publicOrigin: "https://person.example.test",
    startupSlug: "shop"
  });
  try {
    assert.equal((await lstat(socketPath)).mode & 0o777, 0o660);
  } finally {
    await sharedApp.close();
  }
});
