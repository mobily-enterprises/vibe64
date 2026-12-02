// An experiment, outside the helper: how long OpenCode takes to start a turn in a fresh private folder (README.md,
// "What was learned about OpenCode's wait"). Runs `opencode serve` with the environment public Vibe64 gives it and
// asks it for a session and a turn against the fake model API, then lists its locks and configuration folder.
// Variants: vibe64 (public Vibe64's session plugin), trivial (a plugin that does nothing), none (no plugin), twice
// (public Vibe64's plugin, then a second server on the same private folder), offline (no package installs) and
// noaudit (npm_config_audit=false). REPRO_TIMEOUT_MS sets each call's limit.
//   node tooling/proof/engine-units/opencode-repro.mjs <variant> <path to the opencode CLI>
import { spawn, execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

import { __testables } from "../../../packages/vibe64-terminals/src/server/opencodeServerProcess.js";
import { startFakeModelApi } from "./fakeModelApi.mjs";

const [variant = "vibe64", opencode] = process.argv.slice(2);
const root = mkdtempSync(path.join(os.tmpdir(), "oc-repro-"));
const dirs = Object.fromEntries(["private", "cache", "workspace", "db", "source"].map((name) => {
  const dir = path.join(root, name);
  mkdirSync(dir, { recursive: true });
  return [name, dir];
}));
execFileSync("git", ["init", "--quiet", dirs.source]);
const key = "proof-opencode-api-key";
const api = await startFakeModelApi({ commands: new Map([[key, ["echo hello-from-opencode"]]]) });
const registry = path.join(root, "session-environments.json");
writeFileSync(registry, JSON.stringify({ sessions: [] }));
const connection = { apiKey: key, modelProviderId: "custom",
  customProvider: { custom: true, id: "custom", label: "Proof", baseUrl: `${api.url}/v1`, models: [{ id: "proof-model", contextWindow: 32768 }] } };
const npmDir = path.dirname(execFileSync("sh", ["-c", "command -v npm"], { encoding: "utf8" }).trim());
const basePath = `${npmDir}:/usr/bin:/bin`;
const env = __testables.safeOpenCodeEnvironment({ PATH: basePath, LANG: "C.UTF-8" }, {
  cacheRoot: dirs.cache, dbPath: path.join(dirs.db, "opencode.db"), modelProviderId: "custom", privateRoot: dirs.private,
  packageInstalls: variant !== "offline",
  providerConnections: [connection], sessionEnvironmentRegistry: variant === "none" ? "" : registry, shimDirs: []
});
if (variant === "noaudit") env.npm_config_audit = "false";
if (variant === "trivial") {
  const trivial = path.join(root, "trivial-plugin.js");
  writeFileSync(trivial, "export const Trivial = async () => ({});\n");
  const config = JSON.parse(env.OPENCODE_CONFIG_CONTENT);
  config.plugin = [pathToFileURL(trivial).href];
  env.OPENCODE_CONFIG_CONTENT = JSON.stringify(config);
}
console.log(`variant ${variant}: plugins ${JSON.stringify(JSON.parse(env.OPENCODE_CONFIG_CONTENT).plugin || [])}`);

async function freePort() {
  return new Promise((resolve) => {
    const server = net.createServer().listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

async function serve(round) {
  const port = await freePort();
  const child = spawn(opencode, ["serve", "--hostname", "127.0.0.1", "--port", String(port), "--mdns=false", "--print-logs", "--log-level", "DEBUG"],
    { cwd: dirs.workspace, env, stdio: ["ignore", "pipe", "pipe"] });
  let logs = "";
  child.stdout.on("data", (chunk) => { logs += chunk; });
  child.stderr.on("data", (chunk) => { logs += chunk; });
  const started = Date.now();
  const stamp = () => `round ${round} ${((Date.now() - started) / 1000).toFixed(1)}s`;
  async function call(method, route, body, directory, timeoutMs = Number(process.env.REPRO_TIMEOUT_MS || 45_000)) {
    const response = await fetch(`http://127.0.0.1:${port}${route}`, {
      method, signal: AbortSignal.timeout(timeoutMs),
      headers: { accept: "application/json", ...(directory ? { "x-opencode-directory": directory } : {}),
        ...(body ? { "content-type": "application/json" } : {}) },
      body: body ? JSON.stringify(body) : undefined
    });
    const text = await response.text();
    console.log(`${stamp()} ${method} ${route} -> ${response.status} ${text.slice(0, 160)}`);
    return text ? JSON.parse(text) : null;
  }
  try {
    for (let i = 0; i < 100 && !/listening/u.test(logs); i++) await new Promise((resolve) => setTimeout(resolve, 200));
    await call("PUT", "/auth/custom", { type: "api", key });
    const session = await call("POST", "/api/session", { title: "repro" }, dirs.source);
    const id = session?.data?.id || session?.id;
    writeFileSync(registry, JSON.stringify({ sessions: [{ upstreamSessionId: id, workdir: dirs.source, env: { PATH: basePath },
      modelProviderId: "custom", promptContext: null, sessionId: "repro" }] }));
    const calls = api.requests.length;
    await call("POST", `/session/${id}/prompt_async`, { agent: "jskit-assistant-coding", model: { providerID: "custom", modelID: "proof-model" },
      parts: [{ type: "text", text: "go" }] }, dirs.source);
    for (let i = 0; i < 300 && !api.requests.slice(calls).some((entry) => entry.callTool === false && (entry.offered || []).length > 0); i++) await new Promise((resolve) => setTimeout(resolve, 200));
    console.log(`${stamp()} model calls: ${JSON.stringify(api.requests.slice(calls).map((entry) => ({ route: entry.route, callTool: entry.callTool, offered: (entry.offered || []).join(" "), results: entry.toolResults })))}`);
  } catch (error) {
    console.log(`${stamp()} failed: ${error.message}${error.cause ? ` (${error.cause.message})` : ""}`);
  } finally {
    child.kill("SIGTERM");
    await new Promise((resolve) => { child.once("close", resolve); setTimeout(resolve, 5000); });
    const lines = logs.split("\n").filter((line) => !/message=loading path=/u.test(line));
    console.log(`--- round ${round} logs, last 25 lines ---\n${lines.slice(-25).join("\n").slice(-5000)}`);
  }
}

await serve(1);
if (variant === "twice") await serve(2);
await api.close();
try {
  console.log(`--- locks ---\n${execFileSync("sh", ["-c", "for f in \"$1\"/state/opencode/locks/*; do echo \"$f: $(cat \"$f\" | head -c 300)\"; done", "sh", dirs.private], { encoding: "utf8" })}`);
  console.log(`--- config dir ---\n${execFileSync("ls", ["-la", path.join(dirs.private, "config", "opencode")], { encoding: "utf8" })}`);
  console.log(readFileSync(path.join(dirs.private, "config", "opencode", "package.json"), "utf8"));
} catch (error) { console.log(`inspect: ${error.message.split("\n")[0]}`); }
