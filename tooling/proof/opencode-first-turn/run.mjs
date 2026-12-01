// How long a host's first OpenCode turn waits after each start of the shared OpenCode server (README.md beside
// this file). It starts the server through the editor's own path for it (createOpenCodeHostPreparation's
// prepareSharedProcess, then the prepared create), against a local model API that speaks OpenAI's Chat Completions,
// and asks each source folder for a turn as a session does: prepare the folder (with the editor's 30 s limit),
// create the conversation, send the prompt, and wait for the model call. Then it stops the server and starts it
// again on the same host folders, as a restart does.
//   node tooling/proof/opencode-first-turn/run.mjs <path to the opencode CLI>
// PROOF_ROUNDS sets the number of starts (2), PROOF_TURN_LIMIT_MS how long one turn may wait (420000). It exits 0
// only when every turn's folder was ready within the editor's 30 s and its model call came.
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";

import { createOpenCodeSharedRuntime } from "@jskit-ai/assistant-core/server/opencode-process";
import { createOpenCodeHostPreparation, requireOpenCodeConnection } from "../../../packages/vibe64-terminals/src/server/openCodeHostPreparation.js";
import { createOpenCodeServerProcess } from "../../../packages/vibe64-terminals/src/server/opencodeServerProcess.js";

const [command] = process.argv.slice(2);
if (!command) {
  console.error("usage: node tooling/proof/opencode-first-turn/run.mjs <path to the opencode CLI>");
  process.exit(2);
}
const rounds = Number(process.env.PROOF_ROUNDS || 2);
const turnLimitMs = Number(process.env.PROOF_TURN_LIMIT_MS || 420_000);
const root = mkdtempSync(path.join(os.tmpdir(), "opencode-first-turn-"));
const seconds = (ms) => `${(ms / 1000).toFixed(1)} s`;

// The model API: every chat completion is answered with one line of text, which ends the turn.
const modelCalls = [];
const api = http.createServer((request, response) => {
  request.resume();
  request.on("end", () => {
    const route = new URL(request.url, "http://loopback").pathname;
    if (request.method === "POST" && route.endsWith("/chat/completions")) {
      modelCalls.push(Date.now());
      const chunk = (delta, finish = null) => ({ id: "chatcmpl-proof", object: "chat.completion.chunk",
        created: Math.floor(Date.now() / 1000), model: "proof-model", choices: [{ index: 0, delta, finish_reason: finish }] });
      response.writeHead(200, { "cache-control": "no-cache", "content-type": "text/event-stream" });
      for (const event of [chunk({ role: "assistant", content: "" }), chunk({ content: "Done." }), chunk({}, "stop"),
        { ...chunk({}), choices: [], usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 } }]) {
        response.write(`data: ${JSON.stringify(event)}\n\n`);
      }
      response.end("data: [DONE]\n\n");
      return;
    }
    response.writeHead(route.endsWith("/models") ? 200 : 404, { "content-type": "application/json" });
    response.end(JSON.stringify({ data: [], object: "list" }));
  });
});
await new Promise((resolve) => api.listen(0, "127.0.0.1", resolve));

// The owner's own model server, as a saved OpenCode connection names it.
const connection = { apiKey: "proof-key", modelProviderId: "custom", customProvider: { custom: true, id: "custom",
  label: "Proof", baseUrl: `http://127.0.0.1:${api.address().port}/v1`, models: [{ id: "proof-model", contextWindow: 32768 }] } };
const env = { HOME: path.join(root, "home"), LANG: "C.UTF-8", PATH: process.env.PATH,
  VIBE64_AGENT_RUNTIME_DIR: path.join(root, "agent-providers") };
mkdirSync(env.HOME);
const sharedRuntime = createOpenCodeSharedRuntime({});
const host = createOpenCodeHostPreparation({
  command,
  createServerProcess: createOpenCodeServerProcess,
  env,
  getAssistantManager: () => null,
  listConnections: async () => [connection],
  project: { currentServiceDataRoot: () => path.join(root, "service-data") },
  resolveConnection: async () => connection,
  sharedRuntime
});

// A session's source: a Git repository, and for a project with OpenCode settings of its own, a `.opencode` folder
// with a plugin file, as every Genesis project has.
function source(name, { projectSettings }) {
  const dir = path.join(root, "sources", name);
  mkdirSync(dir, { recursive: true });
  execFileSync("git", ["init", "--quiet", dir]);
  writeFileSync(path.join(dir, "README.md"), `# ${name}\n`);
  if (projectSettings) {
    mkdirSync(path.join(dir, ".opencode", "plugins"), { recursive: true });
    writeFileSync(path.join(dir, ".opencode", "plugins", "project-guidance.js"), "export const ProjectGuidance = async () => ({});\n");
  }
  return dir;
}

async function turn(server, round, name, dir) {
  const sessionId = `proof-${round}-${name}`;
  host.sessionEnvironments.set(sessionId, { env: { PATH: env.PATH }, helperModelId: "", modelProviderId: "custom",
    pathEntries: [], projectContextRoot: dir, promptContext: null, sessionId, upstreamSessionId: "", workdir: dir });
  await host.writeSessionEnvironmentRegistry();
  const client = server.client.forDirectory(dir);
  const started = Date.now();
  const failures = [];
  // The editor prepares the folder with a 30 s limit before it creates the conversation; a turn that passes it
  // fails. The proof keeps asking, to see how long the folder really takes.
  for (;;) {
    try {
      await client.prepareDirectory();
      break;
    } catch (error) {
      failures.push(`${seconds(Date.now() - started)}: ${String(error.message || error.name).slice(0, 80)}`);
      if (Date.now() - started > turnLimitMs) {
        return { round, name, prepared: "never", failures, firstModelCall: "never" };
      }
    }
  }
  const prepared = Date.now() - started;
  const session = await client.createSession({ agent: "jskit-assistant-coding", location: { directory: dir },
    model: { id: "proof-model", providerID: "custom" } });
  host.sessionEnvironments.get(sessionId).upstreamSessionId = session.id;
  await host.writeSessionEnvironmentRegistry();
  const calls = modelCalls.length;
  const prompted = Date.now();
  await client.prompt(session.id, { agent: "jskit-assistant-coding", model: { modelID: "proof-model", providerID: "custom" },
    prompt: { text: "Say done." } });
  while (modelCalls.length === calls && Date.now() - prompted < turnLimitMs) {
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return { round, name, prepared: seconds(prepared), failures,
    firstModelCall: modelCalls.length > calls ? seconds(modelCalls[calls] - started) : "never" };
}

function listing(dir) {
  try {
    return readdirSync(dir).sort().join(" ") || "(empty)";
  } catch (error) {
    return `(${error.code})`;
  }
}

const results = [];
const plain = source("plain", { projectSettings: false });
const project = source("project", { projectSettings: true });
try {
  for (let round = 1; round <= rounds; round++) {
    const prepared = await host.prepareSharedProcess({}, {}, requireOpenCodeConnection(connection, "custom"));
    const startedAt = Date.now();
    const server = await prepared.create(prepared.options);
    console.log(`start ${round}: the server answered after ${seconds(Date.now() - startedAt)}`);
    // A session without OpenCode settings of its own, a project's session with them that the last start served
    // too, and a new session of that project (a new source).
    const sessions = [["plain", plain], ["project", project], [`new-${round}`, source(`new-${round}`, { projectSettings: true })]];
    const folders = [["the server's configuration folder", path.join(server.privateRoot, "config", "opencode")],
      ...sessions.filter(([, dir]) => dir !== plain).map(([name, dir]) => [`${name}'s .opencode`, path.join(dir, ".opencode")])];
    // OpenCode's package install into a folder ends with that folder's package-lock.json.
    const installs = new Map();
    const watch = setInterval(() => {
      for (const [name, dir] of folders) {
        const lock = statSync(path.join(dir, "package-lock.json"), { throwIfNoEntry: false });
        if (!installs.has(name) && lock && lock.mtimeMs >= startedAt) installs.set(name, seconds(Date.now() - startedAt));
      }
    }, 250);
    try {
      for (const [name, dir] of sessions) {
        const result = await turn(server, round, name, dir);
        results.push(result);
        console.log(`start ${round} ${name}: folder prepared after ${result.prepared}, first model call ${result.firstModelCall}` +
          `${result.failures.length ? `; the editor's preparation failed ${result.failures.length} time(s): ${result.failures.join(", ")}` : ""}`);
      }
      for (const [name, dir] of folders) console.log(`start ${round}: ${name} holds ${listing(dir)}`);
      console.log(`start ${round}: installs that finished, after the start: ${[...installs].map(([name, at]) => `${name} ${at}`).join(", ") || "none"}`);
    } finally {
      clearInterval(watch);
      const stopped = await server.stop();
      console.log(`start ${round}: stopped (${stopped.exited ? "exited" : "did not exit"})`);
    }
  }
} finally {
  api.closeAllConnections();
  api.close();
  rmSync(root, { force: true, recursive: true });
}
// A turn whose folder takes longer than the editor's 30 s preparation fails in the editor.
console.log("summary");
for (const result of results) {
  const passed = result.failures.length === 0 && result.firstModelCall !== "never";
  if (!passed) process.exitCode = 1;
  console.log(`  ${passed ? "PASS" : "FAIL"} start ${result.round} ${result.name.padEnd(8)} folder prepared ` +
    `${String(result.prepared).padStart(8)}  first model call ${String(result.firstModelCall).padStart(8)}  ` +
    `the editor's 30 s preparation failed ${result.failures.length} time(s)`);
}
