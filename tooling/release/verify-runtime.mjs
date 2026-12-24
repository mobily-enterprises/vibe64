import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { mkdtemp, mkdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";

import { buildServerBundle } from "./server-build.mjs";

const execute = promisify(execFile);

async function verifyNativeTerminal(appRoot, { cwd = appRoot } = {}) {
  const require = createRequire(path.join(appRoot, "package.json"));
  const pty = require("node-pty");
  await new Promise((resolve, reject) => {
    const terminal = pty.spawn(process.execPath, ["-e", "console.log('native-pty-ok')"], { cwd });
    let output = "";
    const timeout = setTimeout(() => { terminal.kill(); reject(new Error("Native terminal timed out")); }, 10000);
    terminal.onData(chunk => { output += chunk; });
    terminal.onExit(({ exitCode }) => {
      clearTimeout(timeout);
      if (exitCode === 0 && output.includes("native-pty-ok")) resolve();
      else reject(new Error(`Native terminal failed: ${output}`));
    });
  });
}

// The first frame of a WebSocket handshake: Engine.IO's open packet (0{"sid"...) when realtime takes the connection.
async function realtimeHandshake(address) {
  const socket = new WebSocket(`${address.replace(/^http/u, "ws")}/socket.io/?EIO=4&transport=websocket`);
  try {
    return await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("Realtime WebSocket handshake timed out")), 10000);
      socket.addEventListener("message", event => { clearTimeout(timer); resolve(String(event.data)); });
      socket.addEventListener("error", () => { clearTimeout(timer); reject(new Error("Realtime WebSocket handshake failed")); });
    });
  } finally {
    socket.close();
  }
}

async function verifyRuntime(appRoot, { serverEntry = "server.bundle.mjs" } = {}) {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-runtime-proof-"));
  const project = path.join(root, "project");
  const previousNamespace = process.env.VIBE64_RUNTIME_NAMESPACE;
  process.env.VIBE64_RUNTIME_NAMESPACE = `release-proof-${process.pid}`;
  // The release runs as its start command runs it: production, unless the environment names one (a test run's).
  const previousEnvironment = { APP_ENV: process.env.APP_ENV, NODE_ENV: process.env.NODE_ENV };
  if (!String(process.env.APP_ENV || "").trim()) Object.assign(process.env, { APP_ENV: "production", NODE_ENV: "production" });
  let server;
  let cliProcess;
  let cliExit;
  try {
    await mkdir(project);
    const require = createRequire(path.join(appRoot, "package.json"));
    const knex = require("knex");
    for (const client of ["mysql2", "pg"]) {
      const database = knex({ client, connection: {}, pool: { min: 0, max: 1 } });
      await database.destroy();
    }
    await verifyNativeTerminal(appRoot, { cwd: project });
    const module = await import(pathToFileURL(path.join(appRoot, serverEntry)).href);
    server = await module.createServer({ runtimeMode: "local", targetRoot: project, systemRoot: path.join(root, "state"), logLevel: "silent" });
    assert.equal((await server.inject("/api/health")).statusCode, 200);
    // Search results are paged; follow nextOffset as Colleague does.
    const planTopics = [];
    for (let offset = 0; offset !== undefined;) {
      const usageTopics = await server.inject(`/api/vibe64/colleague/usage/topics?query=plan&offset=${offset}`);
      assert.equal(usageTopics.statusCode, 200);
      planTopics.push(...usageTopics.json().topics);
      offset = usageTopics.json().nextOffset;
    }
    assert.ok(planTopics.some(topic => topic.topicId === "plans"));
    const planGuide = await server.inject("/api/vibe64/colleague/usage/guide?topicId=plans");
    assert.equal(planGuide.statusCode, 200);
    assert.equal(planGuide.json().text, await readFile(path.join(appRoot, "docs/colleague-usage/plans.md"), "utf8"));
    const html = await server.inject("/app");
    assert.equal(html.statusCode, 200);
    const asset = html.body.match(/src="([^"]+\.js)"/u)?.[1];
    assert.ok(asset, "Built frontend must reference a JavaScript asset");
    const script = await server.inject(asset);
    assert.equal(script.statusCode, 200);
    assert.match(script.headers["content-type"], /javascript/u);
    const address = await server.listen({ host: "127.0.0.1", port: 0 });
    // Realtime is WebSocket only, as every client connects: JSKIT refuses long-polling, whose addresses carry the session id.
    const polling = await fetch(`${address}/socket.io/?EIO=4&transport=polling`);
    assert.equal(polling.status, 400, "Realtime must refuse long-polling");
    assert.match(await polling.text(), /Transport unknown/u);
    assert.match(await realtimeHandshake(address), /^0\{/u);
    await execute("git", ["init", "--quiet", project]);
    const genesis = path.join(appRoot, "node_modules/@local/vibe64-genesis/bin/genesis");
    const cli = (...args) => execute(process.execPath, [genesis, ...args], {
      cwd: project, env: { ...process.env, GENESIS_PARSER_ROOT: path.join(root, "parsers"), GENESIS_PARSER_AUTO_INSTALL: "0" }
    });
    await cli("init");
    await writeFile(path.join(project, "genesis/blueprint.md"), "# Blueprint\n\nA small JavaScript greeting example for developers.\n");
    await writeFile(path.join(project, "hello.js"), "export function greeting() { return 'hello'; }\n");
    await cli("stack", "add", "nodejs");
    await cli("index", "hello.js");
    assert.match(await readFile(path.join(project, ".genesis/machine-city.json"), "utf8"), /greeting/u);
    const runner = await import(pathToFileURL(path.join(appRoot, "bin/run.js")).href);
    assert.equal(runner.SERVER_ENTRYPOINT, path.join(appRoot, "bin/server.js"));
    await server.close();
    server = null;
    // The CLI takes VIBE64_SYSTEM_ROOT as its own only with VIBE64_SELF_TARGET_SYSTEM_ROOT (server/lib/runtimeEnv.js).
    cliProcess = spawn(process.execPath, [runner.SERVER_ENTRYPOINT, "--project", project, "--no-open"], {
      cwd: project,
      env: {
        ...process.env, HOST: "127.0.0.1", PORT: "0",
        VIBE64_SYSTEM_ROOT: path.join(root, "cli-state"), VIBE64_SELF_TARGET_SYSTEM_ROOT: "1"
      },
      stdio: ["ignore", "pipe", "pipe"]
    });
    cliExit = new Promise(resolve => cliProcess.once("close", resolve));
    // The CLI picks its own free port (PORT 0) and says where it listens, so no number is taken from a closed server.
    const cliAddress = await new Promise((resolve, reject) => {
      let output = "";
      const timer = setTimeout(() => reject(new Error(`Packaged CLI did not start: ${output}`)), 30000);
      const fail = error => { clearTimeout(timer); reject(error); };
      cliProcess.once("error", fail);
      cliProcess.once("exit", code => fail(new Error(`Packaged CLI exited ${code}: ${output}`)));
      for (const stream of [cliProcess.stdout, cliProcess.stderr]) stream.on("data", chunk => {
        output = (output + chunk).slice(-16000);
        const running = /Vibe64 is running at (http:\/\/\S+)/u.exec(output)?.[1];
        if (running) { clearTimeout(timer); resolve(new URL(running).origin); }
      });
    });
    assert.equal((await fetch(`${cliAddress}/api/health`)).status, 200);
    console.log("Runtime proof passed: database drivers, server, release usage guides, frontend asset, realtime WebSocket handshake with long-polling refused, native PTY, Genesis catalog and index, packaged CLI startup.");
  } finally {
    if (cliProcess && cliProcess.exitCode === null) {
      cliProcess.kill("SIGTERM");
      const force = setTimeout(() => cliProcess.kill("SIGKILL"), 5000);
      await cliExit;
      clearTimeout(force);
    }
    await server?.close();
    if (previousNamespace === undefined) delete process.env.VIBE64_RUNTIME_NAMESPACE;
    else process.env.VIBE64_RUNTIME_NAMESPACE = previousNamespace;
    for (const [name, value] of Object.entries(previousEnvironment)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    await rm(root, { recursive: true, force: true });
  }
}

const SERVER_START_TIMEOUT_MS = 60_000;

// The answer to an upgrade to a path nothing serves, read until the server closes the connection.
async function upgradeAnswer(address, pathname) {
  const { hostname, port } = new URL(address);
  const socket = net.connect({ host: hostname, port: Number(port) });
  try {
    let answer = "";
    socket.on("data", chunk => { answer += chunk; });
    socket.write([`GET ${pathname} HTTP/1.1`, `Host: ${hostname}`, "Connection: Upgrade", "Upgrade: websocket",
      "Sec-WebSocket-Version: 13", "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==", "", ""].join("\r\n"));
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`No answer to an upgrade to ${pathname}: ${answer}`)), 10_000);
      socket.once("close", () => { clearTimeout(timer); resolve(); });
    });
    return answer;
  } finally {
    socket.destroy();
  }
}

/**
 * The app's server bundle, built minified as a release builds it, started in a process of its own and listening: it
 * answers /api/health, still refuses at once an upgrade nothing serves, and is still running after both. Preview and
 * the tests run the source, where a library's function names survive; the released editor failed to start on 23 Dec
 * 2026 because realtime recognised @fastify/websocket's 'upgrade' listener by names the minified bundle renamed.
 * A caller with a time limit of its own (a test's) gives a start wait and its signal that fit inside it, so a server that
 * never listens fails with its output before the limit, and one still running when the caller stops is stopped then.
 * @param {string} appRoot the app to build (public's source, or a host's composed app); only read
 * @param {{ env?: NodeJS.ProcessEnv, startTimeoutMs?: number, signal?: AbortSignal,
 *   build?: typeof buildServerBundle }} [options] env: the server's environment, this process's unless a host gives
 *   its own; startTimeoutMs: how long the server may take to listen once built; signal: stops the check, and the server
 *   with it; build: how the bundle is built (buildServerBundle; a test of this check gives a bundle of its own)
 */
async function verifyServerBundleStarts(appRoot, {
  env: serverEnv = process.env, startTimeoutMs = SERVER_START_TIMEOUT_MS, signal, build = buildServerBundle
} = {}) {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-server-bundle-start-"));
  const app = path.join(root, "app");
  let child;
  let childExit;
  // A child whose spawn failed (no pid) has no process to stop or wait for.
  const running = () => child?.pid !== undefined && child.exitCode === null && child.signalCode === null;
  const stopChild = () => {
    if (running()) child.kill("SIGTERM");
  };
  try {
    await mkdir(app);
    // The build writes its entry beside the app's own files: a folder of links to them keeps the app untouched.
    for (const entry of ["app.json", "package.json", "server.js", "server", "config", "node_modules"]) {
      await symlink(path.join(appRoot, entry), path.join(app, entry));
    }
    await mkdir(path.join(root, "project"));
    const { outputPath } = await build({ appRoot: app });
    signal?.throwIfAborted();
    const env = { VIBE64_RUNTIME_NAMESPACE: `server-bundle-start-${process.pid}`, ...serverEnv };
    // The editor takes its app root from VIBE64_APP_ROOT before its own folder: a run inside an editor has the editor's.
    delete env.VIBE64_APP_ROOT;
    if (!String(env.APP_ENV || "").trim()) Object.assign(env, { APP_ENV: "production", NODE_ENV: "production" });
    child = spawn(process.execPath, ["--input-type=module", "-e", `
      const { createServer } = await import(${JSON.stringify(pathToFileURL(outputPath).href)});
      const server = await createServer({ runtimeMode: "local", targetRoot: ${JSON.stringify(path.join(root, "project"))},
        systemRoot: ${JSON.stringify(path.join(root, "state"))}, logLevel: "silent" });
      console.log("listening at " + await server.listen({ host: "127.0.0.1", port: 0 }));
    `], { cwd: app, env, stdio: ["ignore", "pipe", "pipe"] });
    childExit = new Promise(resolve => child.once("close", resolve));
    // Stopped, the check stops the server at once: whatever it waits on then ends as the server does.
    signal?.addEventListener("abort", stopChild, { once: true });
    let output = "";
    const address = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`The server bundle did not start within ${startTimeoutMs} ms: ${output}`)),
        startTimeoutMs);
      // A spawn that fails (a missing folder, EMFILE or EAGAIN on a loaded machine) fails the check by name: an 'error'
      // with no listener would end the whole process, and the temporary root would stay behind.
      child.on("error", error => {
        clearTimeout(timer);
        reject(new Error(`The server bundle could not start: ${error.message}`, { cause: error }));
      });
      child.once("exit", (code, signalName) => {
        clearTimeout(timer);
        reject(new Error(signal?.aborted
          ? `The server bundle check was stopped before the server started: ${output}`
          : `The server bundle exited ${code ?? signalName}: ${output}`));
      });
      for (const stream of [child.stdout, child.stderr]) stream.on("data", chunk => {
        output = (output + chunk).slice(-16000);
        const listening = /listening at (http:\/\/\S+)/u.exec(output)?.[1];
        if (listening) { clearTimeout(timer); resolve(listening); }
      });
    });
    assert.equal((await fetch(`${address}/api/health`, { signal })).status, 200);
    assert.match(await upgradeAnswer(address, "/nobody-serves-this"), /^HTTP\/1\.1 404/u);
    assert.equal(child.exitCode, null, `The server bundle ended after it started: ${output}`);
  } finally {
    signal?.removeEventListener("abort", stopChild);
    if (running()) {
      child.kill("SIGTERM");
      const force = setTimeout(() => child.kill("SIGKILL"), 5000);
      await childExit;
      clearTimeout(force);
    }
    await rm(root, { recursive: true, force: true });
  }
}

export { verifyNativeTerminal, verifyRuntime, verifyServerBundleStarts };
