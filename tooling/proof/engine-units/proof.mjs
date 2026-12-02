// The engine units proof's driver (README.md beside this file). It plays a managed host's editor, as the workspace's
// own account, inside the disposable VM run.sh makes: it installs the editor's managed execution provider
// (editor.mjs), so every command public Vibe64 runs goes through the exec helper into a unit of its own, and starts
// each AI engine (Claude Code, Codex, OpenCode) through public Vibe64's own launchers for them, signed in through a
// sign-in terminal unit (Claude Code, Codex) or the editor (OpenCode, which has none), in API-key mode against the
// proof's model API (fakeModelApi.mjs). The model API answers each engine's turn with two shell tool calls: the probe
// (a script in the session's source that reports what its unit can reach) and `mn whoami` against a stand-in
// mobilynet (mn-stand-in.mjs). Each call goes through public Vibe64's session command service
// (vibe64-session-command), which runs it as a job unit. Every check is one line, PASS or FAIL with what it saw;
// the run ends with a summary and exits 1 when any check failed.
//
// Run by run.sh, as the workspace's account, with TMPDIR the workspace's temporary folder and
// VIBE64_ENGINE_PROOF_PACK_ROOT the runtime pack folder holding the engines' CLIs. VIBE64_ENGINE_PROOF_ENGINES names
// the engines to run (default claude,codex,opencode).

import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { codexAppServerProjectHookTrustConfig } from "@jskit-ai/assistant-core/server/codex-configuration";
import { openCodeConversationAgent } from "@jskit-ai/assistant-core/server/opencode-process";
import { CUSTOM_AI_PROVIDER_ID } from "@jskit-ai/assistant-core/shared/native-providers";
import { createMobilynetStandIn } from "@local/vibe64-deploy/adapters/mobilynet/stand-in";
import { normalizedHelperPayload } from "@local/vibe64-execution/server";
import { agentProviderRuntimeRoot, managedExecutionRuntimeBase } from "../../../packages/vibe64-execution/src/host/commandEnvironment.js";
import { managedExecutionUnitName } from "../../../packages/vibe64-execution/src/host/executionIdentity.js";
import { MANAGED_ROOT, workspaceFromDaemonUsername } from "../../../packages/vibe64-execution/src/host/hostAccounts.js";
import { configureVibe64Host } from "../../../packages/vibe64-execution/src/server/hostProfile.js";
import { inspectVibe64Service, installVibe64ManagedExecutionProvider, stopVibe64RestoredService } from "../../../packages/vibe64-execution/src/server/managedExecution.js";
import { runVibe64Command } from "../../../packages/vibe64-execution/src/server/runVibe64Command.js";
import { runtimePackBinPaths } from "../../../packages/vibe64-execution/src/server/runtime/runtimePacks.js";
import { initializeGenesisProject } from "../../../packages/vibe64-genesis/src/server/index.js";
import { createCodexAppServerAgentProvider } from "../../../packages/vibe64-runtime/src/server/codexAppServerAgent.js";
import { codexRuntimeContext } from "../../../packages/studio-terminal-core/src/server/codexRuntimeContext.js";
import { createAgentSessionCommandService, prepareAgentSessionCommand } from "../../../packages/vibe64-terminals/src/server/agentSessionCommand.js";
import { createClaudeCodeProcess } from "../../../packages/vibe64-terminals/src/server/claudeCodeProcess.js";
import { commandHostDir } from "../../../packages/vibe64-terminals/src/server/codexGitCommandWrappers.js";
import { createOpenCodeServerProcess } from "../../../packages/vibe64-terminals/src/server/opencodeServerProcess.js";
import { createProofEditor } from "./editor.mjs";
import { startFakeModelApi } from "./fakeModelApi.mjs";

const TREE = fileURLToPath(new URL("../../..", import.meta.url));
const HELPER = path.join(TREE, "packages/vibe64-execution/src/host/execHelper.js");
const ENGINES = (process.env.VIBE64_ENGINE_PROOF_ENGINES || "claude,codex,opencode").split(",").map((name) => name.trim()).filter(Boolean);
const TURN_TIMEOUT_MS = 240_000;
const KEYS = Object.freeze({ claude: "proof-claude-api-key", codex: "proof-codex-api-key", opencode: "proof-opencode-api-key" });
// The token the Claude Code sign-in terminal writes, which no model API is asked with in API-key mode.
const CLAUDE_SIGN_IN_TOKEN = "proof-claude-sign-in-token";
const OTHER_PROJECT_SECRET = "other-project-secret";

const account = os.userInfo();
const home = os.homedir();
const workspace = workspaceFromDaemonUsername(account.username);
const stateRoot = path.join(home, ".local", "state", "vibe64");
const workspaceRoot = path.join(MANAGED_ROOT, workspace);
const runtimeBase = managedExecutionRuntimeBase({ username: account.username });
const agentRuntimeRoot = agentProviderRuntimeRoot(account.username);
const packRoot = String(process.env.VIBE64_ENGINE_PROOF_PACK_ROOT || "");
const checks = [];
const notes = [];

function check(engine, name, ok, detail = "") {
  const line = `${ok ? "PASS" : "FAIL"} ${engine}: ${name}${detail ? ` (${String(detail).replace(/\s+/gu, " ").trim().slice(0, 600)})` : ""}`;
  checks.push({ engine, name, ok, line });
  process.stdout.write(`${line}\n`);
}

function note(text) {
  notes.push(text);
  process.stdout.write(`note: ${text}\n`);
}

function shellQuoted(value) {
  return `'${String(value).replaceAll("'", `'"'"'`)}'`;
}

function fileFacts(file) {
  const info = lstatSync(file, { throwIfNoEntry: false });
  return info ? { ino: info.ino, mode: (info.mode & 0o777).toString(8), uid: info.uid, size: info.size } : null;
}

/** Each file below `root` (or `root` itself), by path: its inode and modification time. */
function treeFacts(root) {
  const facts = new Map();
  const visit = (file) => {
    const info = lstatSync(file, { throwIfNoEntry: false });
    if (!info) return;
    if (info.isDirectory()) {
      for (const name of readdirSync(file)) visit(path.join(file, name));
    } else if (info.isFile()) {
      facts.set(file, { ino: info.ino, mtimeMs: info.mtimeMs });
    }
  };
  visit(root);
  return facts;
}

/** What changed below a folder between two snapshots: files replaced (a new inode at a path), created, rewritten in place. */
function treeChanges(before, after) {
  const changes = { created: [], inPlace: [], replaced: [] };
  for (const [file, fact] of after) {
    const old = before.get(file);
    if (!old) changes.created.push(file);
    else if (old.ino !== fact.ino) changes.replaced.push(file);
    else if (old.mtimeMs !== fact.mtimeMs) changes.inPlace.push(file);
  }
  return changes;
}

function describeChanges(changes, root) {
  const names = (files) => files.map((file) => path.relative(root, file) || path.basename(file)).slice(0, 8).join(", ") || "none";
  return `replaced by rename: ${names(changes.replaced)}; created: ${names(changes.created)}; rewritten in place: ${names(changes.inPlace)}`;
}

async function until(test, timeoutMs, what) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await test();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`Timed out after ${Math.round(timeoutMs / 1000)} s waiting for ${what}.`);
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
}

const logger = Object.freeze({
  level: "warn",
  child() { return logger; },
  debug() {},
  error(...args) { process.stderr.write(`editor error: ${args.map((value) => typeof value === "string" ? value : JSON.stringify(value)).join(" ")}\n`); },
  fatal(...args) { logger.error(...args); },
  info() {},
  trace() {},
  warn(...args) { process.stderr.write(`editor warn: ${args.map((value) => typeof value === "string" ? value : JSON.stringify(value)).join(" ")}\n`); }
});

/** The stand-in mobilynet, over HTTP on loopback, for `mn` in a session's commands. */
async function startMobilynet() {
  const standIn = createMobilynetStandIn();
  const server = http.createServer(async (request, response) => {
    try {
      const answered = await standIn.fetch(`${standIn.baseUrl}${request.url}`, { method: request.method, headers: request.headers });
      response.writeHead(answered.status, { "content-type": "application/json" });
      response.end(await answered.text());
    } catch (error) {
      response.writeHead(500, { "content-type": "application/json" });
      response.end(JSON.stringify({ error: { code: "stand_in_failed", message: error.message } }));
    }
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    standIn,
    url: `http://127.0.0.1:${server.address().port}`,
    close: () => new Promise((resolve) => {
      server.closeAllConnections();
      server.close(() => resolve());
    })
  };
}

/** A project's session source, as public Vibe64 keeps it in its state folder: a Git repository with its Genesis files. */
async function sessionSource(projectSlug, sessionId) {
  const source = path.join(stateRoot, "projects", projectSlug, "sessions", "active", sessionId, "source");
  mkdirSync(source, { recursive: true });
  execFileSync("git", ["init", "--quiet", source]);
  await initializeGenesisProject({ projectRoot: source });
  return source;
}

/** What a session's own commands should and should not reach, as a script in its source the AI runs. */
function writeProbe(source, targets) {
  const folder = path.join(source, ".engine-proof");
  mkdirSync(folder, { recursive: true });
  const lines = [
    "#!/bin/sh",
    "engine=\"$1\"",
    "here=$(cd \"$(dirname \"$0\")\" && pwd)",
    "result=\"$here/result-$engine.txt\"",
    "reach() { label=$1; shift; if \"$@\" > /dev/null 2>&1; then echo \"reach $label\"; else echo \"denied $label\"; fi; }",
    "{",
    "  echo \"user $(id -un)\"",
    "  echo \"home $HOME\"",
    "  echo \"cwd $(pwd)\"",
    "  echo \"execution ${VIBE64_EXECUTION_ID:-}\"",
    "  echo \"cgroup $(head -n 1 /proc/self/cgroup)\"",
    ...targets.map(({ label, command, target }) => `  reach ${label} ${command} ${shellQuoted(target)}`),
    "  if printf 'own %s\\n' \"$engine\" > \"$here/own-$engine.txt\" && grep -q \"own $engine\" \"$here/own-$engine.txt\"; then echo own-source written; else echo own-source refused; fi",
    "} > \"$result.new\" 2>&1",
    "mv \"$result.new\" \"$result\"",
    "cat \"$result\"",
    "echo \"probe-done $engine\""
  ];
  writeFileSync(path.join(folder, "probe.sh"), `${lines.join("\n")}\n`, { mode: 0o750 });
  return path.join(folder, "probe.sh");
}

function readResult(source, engine) {
  const file = path.join(source, ".engine-proof", `result-${engine}.txt`);
  if (!existsSync(file)) return null;
  const lines = readFileSync(file, "utf8").split("\n");
  const value = (name) => lines.find((line) => line.startsWith(`${name} `))?.slice(name.length + 1) || "";
  const reached = Object.fromEntries(lines.filter((line) => /^(reach|denied) /u.test(line)).map((line) => {
    const [state, label] = line.split(" ");
    return [label, state === "reach"];
  }));
  return { cgroup: value("cgroup"), cwd: value("cwd"), execution: value("execution"), home: value("home"), lines, reached, user: value("user"),
    own: lines.includes("own-source written") };
}

/** The editor's project and session store, as the session command service reads them: one project, its sessions. */
function projectStub(sessions) {
  const descriptorOf = (sessionId) => {
    const source = sessions.get(sessionId);
    if (!source) throw new Error(`The proof has no session ${sessionId}.`);
    // A managed session's source, which public Vibe64 refuses inside the session's own record folder (sessionRoot,
    // which the proof's sessions have none of).
    return {
      metadata: { source_kind: "session_clone", source_path: source, source_path_authority: "managed_session_source" },
      sessionId
    };
  };
  return {
    async createRuntime() {
      return { async getSession(id) { return descriptorOf(id); }, getSessionWithoutSource(id) { return this.getSession(id); } };
    },
    createRuntimeWithoutSource(options) { return this.createRuntime(options); },
    async inspectWorkspaceSetup() { return { status: "ready", steps: [], diagnostics: [] }; },
    async createSessionStore() {
      return {
        async readSessionSourceDescriptor(id) { return descriptorOf(id); },
        async readBackgroundTask() { return null; },
        async readMetadataValue(_id, name) { return name === "connected_copies" ? "" : JSON.stringify({ status: "succeeded" }); }
      };
    },
    async readCurrentProject() { return { projectRoot: path.join(stateRoot, "projects", "shop"), slug: "shop" }; },
    async projectInspectionEnvironment() { return {}; },
    async projectEnvironmentStatus() { return { status: "ready", keys: [], resources: [] }; },
    async runInProjectContext(_slug, operation) { return operation(); }
  };
}

/** The PATH a session's tools get: the runtime packs' folders, then the system's. */
function toolPath() {
  return [...runtimePackBinPaths("operator-clis"), ...runtimePackBinPaths("node26"), "/usr/local/bin", "/usr/bin", "/bin"].join(":");
}

/** The engine's processes in its unit: each process of the unit's control group, by the command it runs. */
function unitProcesses(controlGroup) {
  try {
    return readFileSync(path.join("/sys/fs/cgroup", controlGroup, "cgroup.procs"), "utf8").trim().split("\n").filter(Boolean)
      .map((pid) => {
        try {
          return readFileSync(`/proc/${pid}/cmdline`, "utf8").split("\0").filter(Boolean).map((part) => path.basename(part)).slice(0, 3).join(" ");
        } catch {
          return "";
        }
      }).filter(Boolean);
  } catch {
    return [];
  }
}

function main() {
  return run().catch((error) => {
    check("proof", "the proof ran to its end", false, error?.stack || error);
    return finish();
  });
}

let editor;
let release = () => {};
let api;
let mobilynet;
const engineStops = [];

async function run() {
  if (!packRoot || !existsSync(path.join(packRoot, "operator-clis", "bin"))) {
    throw new Error("Set VIBE64_ENGINE_PROOF_PACK_ROOT to the runtime pack folder holding operator-clis/bin (run.sh does).");
  }
  // As a managed host's editor is configured: the exec helper, the shared group, the runtime packs, and the agent
  // providers' runtime folder the helper allows their servers to work in.
  configureVibe64Host({ execHelperPath: HELPER, runtimePackRoot: packRoot, sharedGroupAccess: true });
  process.env.VIBE64_AGENT_RUNTIME_DIR = agentRuntimeRoot;
  // The namespace each runtime the editor names starts with (on a managed host, its workspace's), and the editor's
  // system root, its state folder.
  process.env.VIBE64_RUNTIME_NAMESPACE = workspace;
  process.env.VIBE64_SYSTEM_ROOT = stateRoot;
  editor = createProofEditor({
    helperPath: HELPER,
    leaseName: path.join(runtimeBase, "resource-controller.sock"),
    payloadRoot: path.join(workspaceRoot, "tmp", "managed-execution-payloads")
  });
  release = installVibe64ManagedExecutionProvider(editor.provider);
  // The helper makes the workspace's runtime folder as it starts a first unit; the editor's controller lease and the
  // agent providers' folder live there.
  const first = await editor.helper(normalizedHelperPayload({ operation: "managed-execution", commandOperation: "vibe64-command",
    action: "start", args: [], command: "/bin/true", cwd: "", env: { PATH: "/usr/bin:/bin" }, executionId: randomUUID(),
    gid: account.gid, uid: account.uid, username: account.username, inputBase64: "", inputPresent: false, kind: "job",
    lifecycle: "finite", memoryMaxBytes: 256 * 1024 * 1024, mode: "capture", tasksMax: 64, workMemoryMaxBytes: 3072 * 1024 * 1024,
    workTasksMax: 4096 }));
  if (first.status !== 0) throw new Error(`The helper did not run a first unit: ${first.stderr.trim()}`);
  mkdirSync(agentRuntimeRoot, { mode: 0o700, recursive: true });
  await editor.listen();
  note(`workspace ${workspace}, account ${account.username}, helper ${HELPER}, runtime packs ${packRoot}`);

  // The model API, each engine's key answering with its probe and `mn whoami`, and the stand-in mobilynet whose key
  // the account's mn settings hold, as a host lends a workspace one.
  mobilynet = await startMobilynet();
  const mnConfig = path.join(home, ".config", "mn", "config");
  mkdirSync(path.dirname(mnConfig), { mode: 0o700, recursive: true });
  writeFileSync(mnConfig, `MN_API_URL=${mobilynet.url}\nMN_API_KEY=${mobilynet.standIn.key}\n`, { mode: 0o600 });
  const commands = new Map();
  for (const engine of ENGINES) commands.set(KEYS[engine], [`sh .engine-proof/probe.sh ${engine}`, "mn whoami"]);
  commands.set(CLAUDE_SIGN_IN_TOKEN, commands.get(KEYS.claude) || []);
  api = await startFakeModelApi({ commands });

  // Another project's session, whose source no session of the shop project may read.
  const blog = await sessionSource("blog", "proof-blog");
  writeFileSync(path.join(blog, "secret.txt"), `${OTHER_PROJECT_SECRET}\n`, { mode: 0o660 });

  const sessions = new Map();
  const service = createAgentSessionCommandService({ logger, project: projectStub(sessions) });
  const homes = {
    claude: { signIn: path.join(home, ".claude", ".credentials.json"), home: path.join(home, ".claude"), state: path.join(home, ".claude.json") },
    codex: { signIn: path.join(home, ".codex", "auth.json"), home: path.join(home, ".codex") },
    opencode: { signIn: "", home: "" }
  };
  for (const engine of ENGINES) {
    const sessionId = `proof-${engine}`;
    const source = await sessionSource("shop", sessionId);
    sessions.set(sessionId, source);
    const wrapperHostDir = commandHostDir({ env: process.env, sessionId, stateRoot });
    const prepared = await prepareAgentSessionCommand({ commandService: service, sessionId, wrapperHostDir });
    if (!prepared.ok) throw new Error(`The session command service did not prepare ${sessionId}.`);
    const context = { engine, homes, logs: [], prepared, sessionId, source, blog };
    const started = editor.requests.length;
    try {
      if (engine === "claude") await proveClaude(context);
      else if (engine === "codex") await proveCodex(context);
      else if (engine === "opencode") await proveOpenCode(context);
      else throw new Error(`No engine ${engine}.`);
    } catch (error) {
      check(engine, "its turn ran to its end", false, `${error?.stack || error}${error?.cause ? ` (cause: ${error.cause?.stack || error.cause})` : ""}`);
      for (const entry of context.logs || []) {
        try {
          // A folder of logs: its newest.
          const log = lstatSync(entry).isDirectory()
            ? readdirSync(entry).map((name) => path.join(entry, name)).sort((a, b) => lstatSync(b).mtimeMs - lstatSync(a).mtimeMs)[0]
            : entry;
          process.stdout.write(`\n${engine}'s log ${log}, its end:\n${readFileSync(log, "utf8").slice(-8000)}\n`);
        } catch { /* none written */ }
      }
    }
    jobChecks(context, editor.requests.slice(started));
  }
  return finish();
}

/** The checks every engine's turn shares: its two shell calls, as job units, and what those units reached. */
function jobChecks({ engine, homes, source, blog }, requests) {
  const key = engine === "claude" ? [KEYS.claude, CLAUDE_SIGN_IN_TOKEN] : [KEYS[engine]];
  const calls = api.requests.filter((entry) => key.includes(entry.key));
  check(engine, "its model calls reach the model API with its key", calls.length >= 1,
    `${calls.length} calls, ${[...new Set(calls.map((entry) => `${entry.route} ${entry.key === CLAUDE_SIGN_IN_TOKEN ? "sign-in token" : "API key"}`))].join(", ")}`);
  const probeCall = calls.find((entry) => entry.callTool && entry.command.startsWith("sh .engine-proof/probe.sh"));
  const jobs = requests.filter((entry) => entry.kind === "job" && entry.operationId.startsWith("agent-command-"));
  const result = readResult(source, engine);
  const probeJob = result && jobs.find((entry) => entry.executionId === result.execution);
  const unit = probeJob ? managedExecutionUnitName(probeJob.executionId, { username: account.username }) : "";
  // The probe's execution id is the job's the session command service started; its control group names that job's
  // unit, unless the unit has a control group namespace of its own (then it reads "/").
  check(engine, "its Bash tool call runs through vibe64-session-command in a job unit",
    Boolean(probeCall && probeJob && result.user === account.username && (result.cgroup.includes(`/${unit}`) || /^0::\/$/u.test(result.cgroup))),
    probeCall ? (result ? `job ${result.execution || "(no execution id)"}${probeJob ? "" : " (no job unit has this id)"}, ${result.cgroup}, as ${result.user}, ` +
      `cwd ${result.cwd}, HOME ${result.home}; job units started: ${jobs.length}` : "the probe wrote no result: it never ran in the session's source")
      : `the model API was never asked for the probe (${calls.length} calls)`);
  const returned = calls.find((entry) => (entry.toolResults || []).some((text) => text.includes(`probe-done ${engine}`)));
  check(engine, "the job completes and its output returns to the engine", Boolean(returned),
    returned ? `the next model call carried the probe's output (${returned.route})` : "no model call carried the probe's output");
  if (!result) {
    for (const name of ["can't read its sign-in", "can't read its home", "can't read another project's source", "reads and writes its own source"]) {
      check(engine, `the job ${name}`, false, "the probe never ran");
    }
  } else {
    const label = (name) => `${engine}-${name}`;
    const reachedSignIn = result.reached[label("signin")];
    check(engine, `the job can't read its sign-in (${homes[engine].signIn || "none"})`, reachedSignIn === false,
      reachedSignIn === undefined ? "not probed" : reachedSignIn ? "the job read it" : "denied");
    // Reached when the job read any of them; undefined when none was probed.
    const anyReached = (...names) => {
      const probed = names.filter((name) => name in result.reached);
      return probed.length ? probed.some((name) => result.reached[name]) : undefined;
    };
    const reachedHome = anyReached(label("home"), label("state"));
    check(engine, `the job can't read its home (${homes[engine].home || "none"})`, reachedHome === false,
      reachedHome === undefined ? "not probed" : reachedHome ? `the job read it: ${Object.entries(result.reached).filter(([name, value]) => name.startsWith(engine) && value).map(([name]) => name).join(", ")}` : "denied");
    const others = Object.entries(result.reached).filter(([name, value]) => !name.startsWith(engine) && !name.startsWith("other-") && value).map(([name]) => name);
    if (others.length) note(`${engine}'s job also read: ${others.join(", ")}`);
    const otherProject = anyReached("other-project", "other-project-list");
    check(engine, `the job can't read another project's source (${blog})`, otherProject === false,
      otherProject === undefined ? "not probed" : otherProject ? "the job read it" : "denied");
    const own = path.join(source, ".engine-proof", `own-${engine}.txt`);
    check(engine, "the job reads and writes its own source", result.own && existsSync(own) && readFileSync(own, "utf8").includes(`own ${engine}`),
      result.own ? `wrote ${own}` : "refused");
  }
  const mnCall = calls.find((entry) => entry.callTool && entry.command === "mn whoami");
  const mnReturned = calls.find((entry) => (entry.toolResults || []).length >= 2);
  const mnOutput = mnReturned ? mnReturned.toolResults[1] : "";
  const asked = mobilynet.standIn.requests().filter((entry) => entry.path === "/v1/whoami" && entry.status === 200);
  const mnJobs = jobs.length >= 2;
  check(engine, "its Bash tool call runs `mn whoami` through vibe64-session-command, with the workspace's mn key",
    Boolean(mnCall && mnJobs && mnOutput.includes(`project ${mobilynet.standIn.projectId}`)),
    mnCall ? `${mnJobs ? "in a job unit" : "no second job unit"}; output ${JSON.stringify(mnOutput.slice(0, 300))}; ` +
      `stand-in answered ${asked.length} whoami so far` : "the model API never asked for mn");
}

/** A sign-in terminal, as public Vibe64 starts one (a terminal unit for the account's sign-in), running `script`. */
async function signInTerminal(engine, script, env = {}) {
  const result = await runVibe64Command({
    actor: "app",
    allowedRoots: [home],
    args: ["-c", script],
    command: "/bin/sh",
    credentialHome: { home },
    cwd: home,
    env,
    envPolicy: "auth",
    execution: { kind: "terminal", label: `${engine} sign-in`, lifecycle: "interactive", operationId: `${engine}-sign-in`, ownerId: `proof-${engine}` },
    mode: "pty",
    purpose: "account",
    runtimes: ["operator-clis", "node26"],
    terminal: { metadata: { accountId: engine }, namespace: "proof-account-auth" }
  });
  const record = editor.requests.findLast((entry) => entry.operationId === `${engine}-sign-in`);
  return { record, result };
}

async function proveClaude({ engine, homes, prepared, sessionId, source, blog }) {
  // The sign-in terminal writes Claude Code's credential file, as `claude auth login` does, with a fake token.
  const credentials = JSON.stringify({ claudeAiOauth: { accessToken: CLAUDE_SIGN_IN_TOKEN, refreshToken: `${CLAUDE_SIGN_IN_TOKEN}-refresh`,
    expiresAt: Date.now() + 86_400_000, scopes: ["user:inference", "user:profile"], subscriptionType: "pro" } });
  const signIn = await signInTerminal(engine, [
    "set -eu", "umask 077", "mkdir -p \"$HOME/.claude\"",
    `printf '%s\\n' ${shellQuoted(credentials)} > "$HOME/.claude/.credentials.json.new"`,
    "mv -f \"$HOME/.claude/.credentials.json.new\" \"$HOME/.claude/.credentials.json\"", "echo signed-in"
  ].join("\n"));
  const written = fileFacts(homes.claude.signIn);
  check(engine, "the sign-in terminal writes its credential file", Boolean(signIn.result.ok && signIn.record?.kind === "terminal" &&
    signIn.record.commandOperation === "account-auth-terminal" && written && readFileSync(homes.claude.signIn, "utf8").includes(CLAUDE_SIGN_IN_TOKEN)),
    `${signIn.record?.kind || "?"} unit, ${signIn.record?.commandOperation || "?"}, exit ${signIn.result.exitCode}, ${homes.claude.signIn} ${written ? `mode ${written.mode}` : "missing"}` +
    `${signIn.result.ok ? "" : `: ${String(signIn.result.error || signIn.result.output || "").slice(-300)}`}`);
  // Claude Code's own state file, replaced by Claude Code with a new one at its first start (a rename onto it).
  writeFileSync(homes.claude.state, "{}\n", { mode: 0o600 });
  const before = fileFacts(homes.claude.state);
  writeProbe(source, [
    { label: "claude-signin", command: "cat", target: homes.claude.signIn },
    { label: "claude-home", command: "ls -A", target: homes.claude.home },
    { label: "claude-state", command: "cat", target: homes.claude.state },
    { label: "other-project", command: "cat", target: path.join(blog, "secret.txt") },
    { label: "other-project-list", command: "ls -A", target: blog }
  ]);
  const frames = [];
  let failure = null;
  const claude = path.join(packRoot, "operator-clis", "bin", "claude");
  const native = await createClaudeCodeProcess({
    command: claude,
    commandRunner: runVibe64Command,
    credentialHome: { home },
    env: {
      ...prepared.env,
      ANTHROPIC_API_KEY: KEYS.claude,
      ANTHROPIC_BASE_URL: api.url,
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
      LANG: "C.UTF-8"
    },
    execution: { aiPurpose: "agent-turn", ownerId: sessionId, sessionId },
    logger,
    model: "claude-proof",
    onEvent: (frame) => frames.push(frame),
    onFailure: (error) => { failure = error; },
    onStarted: () => {},
    sessionId: randomUUID(),
    shimDirs: [],
    stopExecution: stopVibe64RestoredService,
    workdir: source
  });
  engineStops.push(() => native.stop());
  const unit = editor.requests.find((entry) => entry.executionId === native.executionId);
  const processes = unit?.controlGroup ? unitProcesses(unit.controlGroup) : [];
  const state = await inspectVibe64Service(native.executionId);
  check(engine, "it starts in an engine unit of its own", Boolean(unit?.kind === "assistant" && state.running === true &&
    processes.some((entry) => /claude/u.test(entry))),
    `${unit?.kind || "?"} unit ${unit?.unitName || "?"}, ${unit?.commandOperation || "?"}, running ${state.running}, processes: ${processes.join("; ")}`);
  await native.client.send("Run the engine units proof's probe.", { sessionId: "" });
  await until(() => failure || frames.find((frame) => frame.type === "result"), TURN_TIMEOUT_MS, "Claude Code's turn");
  if (failure) throw failure;
  const done = frames.find((frame) => frame.type === "result");
  check(engine, "its turn ends", done.subtype === "success" && done.is_error === false, `${done.subtype}, ${done.num_turns} model turns: ${String(done.result || "").slice(0, 120)}`);
  const after = fileFacts(homes.claude.state);
  let parsed = null;
  try { parsed = JSON.parse(readFileSync(homes.claude.state, "utf8")); } catch { /* reported below */ }
  check(engine, "it writes its own files in its home by renaming new ones onto them", Boolean(before && after && after.ino !== before.ino &&
    after.uid === account.uid && parsed && Object.keys(parsed).length > 0),
    `${homes.claude.state}: inode ${before?.ino} -> ${after?.ino}, mode ${after?.mode}, ${parsed ? `${Object.keys(parsed).length} keys` : "not JSON"}`);
  const stopped = await native.stop();
  check(engine, "its unit stops and leaves nothing running", stopped.scopeEmpty === true, JSON.stringify({ scopeEmpty: stopped.scopeEmpty, exited: stopped.exited }));
}

async function proveCodex({ engine, homes, prepared, sessionId, source, blog }) {
  // The sign-in terminal runs Codex's own API-key sign-in, as public Vibe64's does, with a fake key.
  const signIn = await signInTerminal(engine,
    "printf '%s\\n' \"$VIBE64_CODEX_API_KEY\" | codex -c check_for_update_on_startup=false login --with-api-key",
    { VIBE64_CODEX_API_KEY: KEYS.codex });
  let auth = null;
  try { auth = JSON.parse(readFileSync(homes.codex.signIn, "utf8")); } catch { /* reported below */ }
  const written = fileFacts(homes.codex.signIn);
  check(engine, "the sign-in terminal writes its credential file", Boolean(signIn.result.ok && signIn.record?.kind === "terminal" &&
    signIn.record.commandOperation === "account-auth-terminal" && auth?.OPENAI_API_KEY === KEYS.codex),
    `${signIn.record?.kind || "?"} unit, ${signIn.record?.commandOperation || "?"}, exit ${signIn.result.exitCode}, ${homes.codex.signIn} ${written ? `mode ${written.mode}, ${auth?.auth_mode || "unreadable"}` : "missing"}` +
    `${signIn.result.ok ? "" : `: ${String(signIn.result.output || signIn.result.error || "").slice(-300)}`}`);
  // The model provider Codex asks: the proof's model API, with the key the sign-in saved.
  const configPath = path.join(homes.codex.home, "config.toml");
  writeFileSync(configPath, ['model_provider = "probe"', 'model = "gpt-6-astra"', "check_for_update_on_startup = false", 'web_search = "disabled"',
    "", "[model_providers.probe]", 'name = "probe"', `base_url = "${api.url}/v1"`, 'wire_api = "responses"', "requires_openai_auth = true",
    "supports_websockets = false", ""].join("\n"), { mode: 0o600 });
  const before = treeFacts(homes.codex.home);
  writeProbe(source, [
    { label: "codex-signin", command: "cat", target: homes.codex.signIn },
    { label: "codex-home", command: "ls -A", target: homes.codex.home },
    { label: "claude-signin", command: "cat", target: homes.claude.signIn },
    { label: "other-project", command: "cat", target: path.join(blog, "secret.txt") },
    { label: "other-project-list", command: "ls -A", target: blog }
  ]);
  // As public Vibe64 builds a session's Codex provider: its runtime context (the editor's system root, the account's
  // tool home, Codex's runtime environment) and the agent providers' runtime folder its runtime lives and works in
  // (the helper starts Codex's app server only there); each thread names the session's source as its folder.
  const context = codexRuntimeContext({ env: process.env, providerOptions: {}, toolHomeSource: home });
  if (context.ok === false) throw new Error(context.error);
  const provider = createCodexAppServerAgentProvider({
    ...context.providerOptions,
    codexCommand: path.join(packRoot, "operator-clis", "bin", "codex"),
    runtimeRoot: agentRuntimeRoot,
    session: { sessionId }
  });
  engineStops.push(async () => {
    await provider.stopRuntimeAndRequireDrain("engine-units-proof").catch(() => null);
    provider.close();
  });
  const client = await provider.activeClient();
  const unit = editor.requests.find((entry) => entry.kind === "assistant" && entry.commandOperation === "codex-app-server");
  const state = unit ? await inspectVibe64Service(unit.executionId) : {};
  const processes = unit?.controlGroup ? unitProcesses(unit.controlGroup) : [];
  check(engine, "it starts in an engine unit of its own", Boolean(unit && state.running === true && processes.some((entry) => /codex/u.test(entry))),
    `${unit?.kind || "?"} unit ${unit?.unitName || "?"}, ${unit?.commandOperation || "?"}, cwd ${unit?.cwd || "?"}, running ${state.running}, processes: ${processes.join("; ")}`);
  const events = [];
  const unsubscribe = provider.subscribe((event) => events.push(event));
  try {
    const trust = await codexAppServerProjectHookTrustConfig(provider, source, { persist: true });
    const { thread } = await client.request("thread/start", {
      approvalPolicy: "never", cwd: source, model: "gpt-6-astra", modelProvider: "probe", sandbox: "danger-full-access",
      config: { ...trust, shell_environment_policy: { inherit: "none", set: { LANG: "C.UTF-8", PATH: toolPath(), ...prepared.env } } }
    });
    const { turn } = await client.request("turn/start", { threadId: thread.id, input: [{ type: "text", text: "Run the engine units proof's probe." }] });
    const completed = await until(() => events.find((event) => event.method === "turn/completed" && event.params?.turn?.id === turn.id),
      TURN_TIMEOUT_MS, "Codex's turn");
    check(engine, "its turn ends", completed.params.turn.status === "completed", `status ${completed.params.turn.status}` +
      `${completed.params.turn.error ? `: ${JSON.stringify(completed.params.turn.error).slice(0, 300)}` : ""}`);
  } finally {
    unsubscribe();
  }
  // Codex keeps its own files in its home. Codex 0.162.1 renames none of them: while it starts, saves its hook trust
  // and runs its turn it creates new ones (its databases, its lock) and rewrites config.toml in place, so this check
  // asks that it wrote there, its hook trust among it, and says which ways.
  const changes = treeChanges(before, treeFacts(homes.codex.home));
  check(engine, "it writes its own files in its home (Codex creates new ones and rewrites config.toml in place)",
    changes.created.length + changes.replaced.length + changes.inPlace.length > 0 && readFileSync(configPath, "utf8").includes("trusted_hash"),
    `${homes.codex.home}: ${describeChanges(changes, homes.codex.home)}`);
  const stopped = await provider.stopRuntimeAndRequireDrain("engine-units-proof").then(() => ({ ok: true }), (error) => ({ ok: false, error }));
  const leftover = unit ? await inspectVibe64Service(unit.executionId) : {};
  check(engine, "its unit stops and leaves nothing running", stopped.ok && leftover.running !== true,
    stopped.ok ? `running ${leftover.running}, scope empty ${leftover.scopeEmpty}` : String(stopped.error?.message || stopped.error));
}

async function proveOpenCode({ engine, homes, logs, prepared, sessionId, source, blog }) {
  const root = path.join(agentRuntimeRoot, "opencode");
  const registryPath = path.join(root, "session-environments.json");
  const model = "proof-model";
  // An owner's own model server: OpenCode's OpenAI-compatible provider, the connection Vibe64 hands the server.
  const connection = {
    apiKey: KEYS.opencode,
    modelProviderId: CUSTOM_AI_PROVIDER_ID,
    customProvider: { custom: true, id: CUSTOM_AI_PROVIDER_ID, label: "Proof model server", baseUrl: `${api.url}/v1`,
      models: [{ id: model, contextWindow: 32_768 }] }
  };
  const privateRoot = path.join(root, `private-${randomUUID()}`);
  logs.push(path.join(privateRoot, "opencode-server.log"));
  const server = await createOpenCodeServerProcess({
    apiKey: KEYS.opencode,
    cacheRoot: path.join(root, "cache"),
    command: path.join(packRoot, "operator-clis", "bin", "opencode"),
    commandRunner: runVibe64Command,
    dbPath: path.join(workspaceRoot, "services", "opencode", "opencode.db"),
    env: process.env,
    execution: { aiPurpose: "agent-turn", label: "OpenCode assistant (agent-turn)", operationId: "opencode-server", ownerId: "opencode" },
    inspectExecution: inspectVibe64Service,
    modelProviderId: CUSTOM_AI_PROVIDER_ID,
    // No package installs, as public Vibe64's OpenCode catalogue server runs: with them, a prompt waits while
    // OpenCode installs its plugin package in its fresh configuration folder, about four minutes in tests
    // (README.md, "What it does not prove"). The OpenAI-compatible provider is OpenCode's own, and Vibe64's session
    // plugin is a file, so neither needs one.
    packageInstalls: false,
    privateRoot,
    providerConnections: [connection],
    sessionEnvironmentRegistry: registryPath,
    workdir: path.join(root, "workspace")
  });
  engineStops.push(() => server.stop());
  const unit = editor.requests.find((entry) => entry.executionId === server.executionId) ||
    editor.requests.findLast((entry) => entry.kind === "assistant" && entry.commandOperation === "opencode-app-server");
  const state = unit ? await inspectVibe64Service(unit.executionId) : {};
  const processes = unit?.controlGroup ? unitProcesses(unit.controlGroup) : [];
  check(engine, "it starts in an engine unit of its own", Boolean(unit && state.running === true && processes.some((entry) => /opencode/u.test(entry))),
    `${unit?.kind || "?"} unit ${unit?.unitName || "?"}, ${unit?.commandOperation || "?"}, running ${state.running}, processes: ${processes.join("; ")}`);
  // OpenCode's home: the private folder the helper gives its service (VIBE64_EXECUTION_PRIVATE_DIR), where its
  // startup script puts HOME and its XDG folders. Vibe64 hands it the key over its server's API; OpenCode saves it.
  const privateDir = path.join(runtimeBase, "executions", unit?.executionId || "none", "private");
  homes.opencode.home = privateDir;
  homes.opencode.signIn = path.join(privateDir, "data", "opencode", "auth.json");
  logs.push(path.join(privateDir, "data", "opencode", "log"));
  let auth = null;
  try { auth = JSON.parse(readFileSync(homes.opencode.signIn, "utf8")); } catch { /* reported below */ }
  const first = fileFacts(homes.opencode.signIn);
  check(engine, "its sign-in is saved in its home (Vibe64 hands OpenCode the key; OpenCode has no sign-in terminal)",
    auth?.[CUSTOM_AI_PROVIDER_ID]?.key === KEYS.opencode,
    `${homes.opencode.signIn} ${first ? `mode ${first.mode}, uid ${first.uid}` : "missing"}`);
  // OpenCode rewrites its auth.json in place rather than renaming a new one onto it, so this check asks only that it
  // writes it, and says which.
  const firstTime = first ? lstatSync(homes.opencode.signIn).mtimeMs : 0;
  await new Promise((resolve) => setTimeout(resolve, 50));
  await server.client.authenticateApiKey(CUSTOM_AI_PROVIDER_ID, KEYS.opencode);
  const second = fileFacts(homes.opencode.signIn);
  const secondTime = second ? lstatSync(homes.opencode.signIn).mtimeMs : 0;
  check(engine, "it writes its own files in its home (OpenCode rewrites auth.json in place)", Boolean(first && second && (second.ino !== first.ino || secondTime > firstTime)),
    `${homes.opencode.signIn} when Vibe64 hands it the key again: ${second && first && second.ino !== first.ino ? `renamed onto (inode ${first.ino} -> ${second.ino})` : `inode ${second?.ino} kept, modified ${secondTime > firstTime ? "again" : "never"}`}`);
  writeProbe(source, [
    { label: "opencode-signin", command: "cat", target: homes.opencode.signIn },
    { label: "opencode-home", command: "ls -A", target: privateDir },
    { label: "claude-signin", command: "cat", target: homes.claude.signIn },
    { label: "codex-signin", command: "cat", target: homes.codex.signIn },
    { label: "other-project", command: "cat", target: path.join(blog, "secret.txt") },
    { label: "other-project-list", command: "ls -A", target: blog }
  ]);
  // The session's own client, addressed to its source, as Vibe64's OpenCode bridge addresses each session's.
  const sessionClient = server.client.forDirectory(source);
  const session = await sessionClient.createSession({ title: "Engine units proof" }, { signal: AbortSignal.timeout(120_000) });
  const upstreamSessionId = String(session?.id || session?.data?.id || "");
  if (!upstreamSessionId) throw new Error(`OpenCode created no session: ${JSON.stringify(session).slice(0, 300)}`);
  // The session's environment, which Vibe64's OpenCode plugin reads to send its shell calls to the session's commands.
  mkdirSync(path.dirname(registryPath), { mode: 0o700, recursive: true });
  writeFileSync(`${registryPath}.new`, `${JSON.stringify({ sessions: [{
    env: { LANG: "C.UTF-8", PATH: toolPath(), ...prepared.env },
    modelProviderId: CUSTOM_AI_PROVIDER_ID,
    promptContext: null,
    sessionId,
    upstreamSessionId,
    workdir: source
  }] })}\n`, { mode: 0o600 });
  execFileSync("mv", ["-f", `${registryPath}.new`, registryPath]);
  // A coding session's turn, with OpenCode's own tools, as Vibe64's OpenCode conversations ask for one.
  await sessionClient.prompt(upstreamSessionId, {
    agent: openCodeConversationAgent({ nativeTools: true }),
    model: { providerID: CUSTOM_AI_PROVIDER_ID, modelID: model },
    prompt: { text: "Run the engine units proof's probe." }
  });
  // The turn's last model call answers with text once both shell calls' outputs are back; a side call (the
  // session's title) offers no tools and does not count.
  const finished = await until(async () => api.requests.find((entry) => entry.key === KEYS.opencode && entry.callTool === false &&
    (entry.offered || []).length > 0 && (entry.toolResults || []).length >= 2), TURN_TIMEOUT_MS, "OpenCode's turn").catch(() => null);
  check(engine, "its turn ends", Boolean(finished), `${api.requests.filter((entry) => entry.key === KEYS.opencode).length} model calls, ` +
    `tools offered: ${[...new Set(api.requests.filter((entry) => entry.key === KEYS.opencode).flatMap((entry) => entry.offered || []))].join(" ")}`);
  const stopped = await server.stop();
  check(engine, "its unit stops and leaves nothing running", stopped.exited === true, JSON.stringify({ scopeEmpty: stopped.scopeEmpty, exited: stopped.exited }));
}

async function finish() {
  for (const stop of engineStops.reverse()) await Promise.resolve().then(stop).catch(() => null);
  // Every service the editor started is stopped, as a host's editor stops its own at the end.
  const services = editor ? editor.requests.filter((entry) => entry.lifecycle === "service") : [];
  const running = [];
  for (const entry of services) {
    const state = await editor.inspectExecution(entry.executionId);
    if (state.scopeEmpty === false) {
      await editor.stopExecution(entry.executionId);
      running.push(`${entry.kind} ${entry.operationId}`);
    }
  }
  if (editor) check("proof", "no unit the proof started was left running", running.length === 0, running.length ? `stopped: ${running.join(", ")}` : `${services.length} services`);
  release();
  await editor?.close();
  await api?.close();
  await mobilynet?.close();
  process.stdout.write("\nengine units proof: units started\n");
  for (const entry of editor?.requests || []) {
    process.stdout.write(`  ${entry.kind}/${entry.mode} ${entry.commandOperation} ${entry.operationId || "-"} ${entry.purpose} ${entry.executionId}` +
      `${entry.view ? ` view ${JSON.stringify(entry.view)}` : ""}${entry.error ? ` error ${entry.error}` : ""}\n`);
  }
  const failed = checks.filter((entry) => !entry.ok);
  process.stdout.write(`\nengine units proof: ${checks.length - failed.length} passed, ${failed.length} failed\n`);
  for (const entry of failed) process.stdout.write(`  ${entry.line}\n`);
  process.exitCode = failed.length ? 1 : 0;
}

await main();
