// How the editor gives a session the native git client: built with the C compiler once per key (its source, generated
// header and compiler) and kept under the attachments root, copied into each session's folder as git, with gh and
// vibe64-github the Node script; and git as the Node script, said once, when the editor has no C compiler.

import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { access, chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { constants } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import test, { after, before } from "node:test";
import { promisify } from "node:util";
import { silentLogger } from "@jskit-ai/kernel/server/runtime/logger";

import { VIBE64_RUNTIME_NAMESPACE_ENV } from "@local/studio-terminal-core/server/studioRuntimeIdentity";
import { prepareCodexGitCommand, removeCodexGitCommandSession } from "@local/vibe64-terminals/server/codexGitCommand";
import { commandHostDir, nativeGitClient } from "../../packages/vibe64-terminals/src/server/codexGitCommandWrappers.js";

process.env[VIBE64_RUNTIME_NAMESPACE_ENV] = "unit-owner";

const execute = promisify(execFile);
const WRAPPERS_URL = new URL("../../packages/vibe64-terminals/src/server/codexGitCommandWrappers.js", import.meta.url).href;

// The module as a new editor process loads it: nothing built or said yet.
const freshEditor = (name) => import(`${WRAPPERS_URL}?${name}`);

let root = "";
let env = {};
let compilerLog = "";

// The C compiler on this machine's PATH, behind a cc of the test's own that records each call.
before(async () => {
  root = await mkdtemp(path.join(tmpdir(), "vibe64-native-git-"));
  let realCc = "";
  for (const directory of String(process.env.PATH || "").split(path.delimiter).filter(Boolean)) {
    const candidate = path.join(directory, "cc");
    if (await access(candidate, constants.X_OK).then(() => true, () => false)) {
      realCc = candidate;
      break;
    }
  }
  assert.ok(realCc, "these tests build the native git client: put a C compiler (cc) on PATH");
  const bin = path.join(root, "bin");
  await mkdir(bin);
  compilerLog = path.join(root, "cc.log");
  await writeFile(path.join(bin, "cc"), `#!/bin/sh\nprintf '%s\\n' "$*" >> '${compilerLog}'\nexec '${realCc}' "$@"\n`);
  await chmod(path.join(bin, "cc"), 0o755);
  env = { VIBE64_CODEX_ATTACHMENTS_ROOT: path.join(root, "attachments"), PATH: `${bin}${path.delimiter}${process.env.PATH}` };
});
after(async () => {
  if (root) await rm(root, { force: true, recursive: true });
});

/** How many times cc has compiled the client (its other calls ask its version). */
async function builds() {
  const calls = (await readFile(compilerLog, "utf8").catch(() => "")).split("\n").filter(Boolean);
  return calls.filter((call) => call !== "--version").length;
}

const commandService = { logger: silentLogger, async run() { return { exitCode: 0, ok: true, stdout: "" }; } };

test("a prepare installs the native client as the session's git, gh stays the Node script, and the next builds nothing", async () => {
  const built0 = await builds();
  const sessions = ["native-a", "native-b"];
  try {
    const first = await prepareCodexGitCommand({ commandService, env, sessionId: sessions[0], stateRoot: root });
    assert.equal(await first.gitClient, "native");
    const git = await readFile(path.join(first.hostWrapperDir, "git"));
    assert.equal(git.subarray(0, 4).toString("latin1"), "\x7fELF");
    for (const command of ["gh", "vibe64-github"]) {
      assert.match(await readFile(path.join(first.hostWrapperDir, command), "utf8"), /^#!/u);
    }
    const { stdout: key } = await execute(path.join(first.hostWrapperDir, "git"), ["--vibe64-client-version"]);
    const kept = path.join(env.VIBE64_CODEX_ATTACHMENTS_ROOT, "codex-git-command", ".native", key.trim().slice(0, 16), "git");
    assert.deepEqual(await readFile(kept), git);
    assert.equal(await builds(), built0 + 1);

    const second = await prepareCodexGitCommand({ commandService, env, sessionId: sessions[1], stateRoot: root });
    assert.equal(await second.gitClient, "native");
    assert.notEqual(second.hostWrapperDir, first.hostWrapperDir);
    assert.deepEqual(await readFile(path.join(second.hostWrapperDir, "git")), git);
    assert.equal(await builds(), built0 + 1);
  } finally {
    for (const sessionId of sessions) await removeCodexGitCommandSession({ env, sessionId, stateRoot: root });
  }
});

test("a new editor process takes the kept client that says its key, and rebuilds one that does not", async () => {
  const built = await nativeGitClient({ env });
  const built0 = await builds();
  const taken = await (await freshEditor("kept")).nativeGitClient({ env });
  assert.equal(taken.programPath, built.programPath);
  assert.deepEqual(taken.program, built.program);
  assert.equal(await builds(), built0);

  await writeFile(built.programPath, "#!/bin/sh\necho another-key\n");
  const rebuilt = await (await freshEditor("stale")).nativeGitClient({ env });
  assert.equal(rebuilt.key, built.key);
  assert.equal(await builds(), built0 + 1);
  const { stdout } = await execute(built.programPath, ["--vibe64-client-version"]);
  assert.equal(stdout.trim(), built.key);
});

test("a changed generated header is a new key, built into its own folder", async () => {
  const current = await nativeGitClient({ env });
  const built0 = await builds();
  const changed = await nativeGitClient({ env, responseDeadlineMs: 1234 });
  assert.notEqual(changed.key, current.key);
  assert.notEqual(path.dirname(changed.programPath), path.dirname(current.programPath));
  assert.equal(path.basename(path.dirname(changed.programPath)), changed.key.slice(0, 16));
  assert.equal(await builds(), built0 + 1);
});

// The canary's release check, 22 Dec 2026: a fresh editor's first session waited 5 s in its prepare for the native
// client's build, which moved the editor's own Preview start into the moment the check clicked Start preview. A prepare
// never waits for the build: the session's git is the Node script until the native client is ready, then the native one.
test("a prepare never waits for the native client's build: git is the Node script until the build is done", async () => {
  const { writeWrappers } = await freshEditor("slow-compiler");
  const slowBin = path.join(root, "slow-bin");
  await mkdir(slowBin, { recursive: true });
  await writeFile(path.join(slowBin, "cc"), `#!/bin/sh\nsleep 2\nexec '${path.join(root, "bin", "cc")}' "$@"\n`);
  await chmod(path.join(slowBin, "cc"), 0o755);
  const slow = { VIBE64_CODEX_ATTACHMENTS_ROOT: path.join(root, "slow-attachments"), PATH: `${slowBin}${path.delimiter}${process.env.PATH}` };
  const options = { env: slow, sessionId: "slow-a", stateRoot: root, logger: silentLogger };
  const gitPath = path.join(commandHostDir(options), "git");
  const startedAt = Date.now();
  const written = await writeWrappers(options);
  assert.ok(Date.now() - startedAt < 1500, `the wrappers were written in ${Date.now() - startedAt} ms, not after the build`);
  assert.match(await readFile(gitPath, "utf8"), /^#!/u, "git is the Node script while the native client builds");
  assert.equal(await written.gitClient, "native");
  assert.equal((await readFile(gitPath)).subarray(0, 4).toString("latin1"), "\x7fELF");
});

test("with no C compiler on PATH, git is the Node script and the editor says so once", async () => {
  const { writeWrappers } = await freshEditor("no-compiler");
  const said = [];
  const logger = { info: (message) => said.push(message) };
  const noCompiler = { VIBE64_CODEX_ATTACHMENTS_ROOT: env.VIBE64_CODEX_ATTACHMENTS_ROOT, PATH: path.join(root, "empty") };
  const built0 = await builds();
  for (const sessionId of ["node-a", "node-b"]) {
    assert.equal(await (await writeWrappers({ env: noCompiler, sessionId, stateRoot: root, logger })).gitClient, "node");
    const sessionDir = commandHostDir({ env: noCompiler, sessionId, stateRoot: root });
    const git = await readFile(path.join(sessionDir, "git"), "utf8");
    assert.match(git, /^#!/u);
    assert.equal(git, await readFile(path.join(sessionDir, "gh"), "utf8"));
  }
  assert.deepEqual(said, ["Managed git uses the Node client: no cc is on PATH."]);
  assert.equal(await builds(), built0);
});

// Starts `program` as the editor's AI shell starts git (no stdin) and resolves once it has ended.
function start(program, startEnv) {
  return new Promise((resolve, reject) => {
    const child = spawn(program, ["status"], { env: startEnv, stdio: ["ignore", "ignore", "pipe"] });
    let stderr = "";
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    child.once("error", reject);
    child.once("close", (exitCode) => resolve({ exitCode, stderr }));
  });
}

// The median time of `calls` calls of `once`, one after another, in ms.
async function medianCall(calls, once) {
  const times = [];
  for (let index = 0; index < calls; index += 1) {
    const startedAt = performance.now();
    await once();
    times.push(performance.now() - startedAt);
  }
  times.sort((a, b) => a - b);
  return times[Math.floor(calls / 2)];
}

// Every git command the AI runs starts the client, asks the editor and, for a local plan, becomes real Git: the
// client's own share stays a few bare process starts, whether a run makes 5 calls or 50. The Node script failed this
// (bare start 1.4 ms, a call 44 ms at 5 and 49 ms at 50): its boot alone is many bare starts.
test("the native client costs at most 3 bare process starts + 5 ms per call, flat from 5 to 50", async (t) => {
  const dir = await mkdtemp(path.join(root, "speed-"));
  const { programPath } = await nativeGitClient({ env });
  const plan = { ok: true, exitCode: 0, local: { git: "/bin/true", env: {}, unset: [], config: [] } };
  const body = Buffer.from(JSON.stringify(plan));
  const answer = Buffer.concat([Buffer.from(`HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: ${body.length}\r\n\r\n`), body]);
  // A stand-in editor that answers each whole request with the local plan.
  const server = net.createServer((socket) => {
    socket.on("error", () => {});
    let bytes = Buffer.alloc(0);
    socket.on("data", (chunk) => {
      bytes = Buffer.concat([bytes, chunk]);
      const split = bytes.indexOf("\r\n\r\n");
      if (split < 0) return;
      const length = Number(/^content-length:\s*(\d+)/imu.exec(bytes.subarray(0, split).toString("latin1"))?.[1] || 0);
      if (bytes.length >= split + 4 + length) socket.end(answer);
    });
  });
  const socketPath = path.join(dir, "control.sock");
  server.listen(socketPath);
  await once(server, "listening");
  try {
    const callEnv = {
      PATH: process.env.PATH,
      VIBE64_CODEX_GIT_COMMAND_GENERATION: "speed-generation",
      VIBE64_CODEX_GIT_COMMAND_SESSION_ID: "speed-session",
      VIBE64_CODEX_GIT_COMMAND_SOCKET: socketPath,
      VIBE64_CODEX_GIT_COMMAND_TOKEN: "speed-token"
    };
    const call = async () => {
      const result = await start(programPath, callEnv);
      assert.equal(result.exitCode, 0, result.stderr);
    };
    const bare = async () => assert.equal((await start("/bin/true", callEnv)).exitCode, 0);
    // One untimed start of each, so neither pays a first load.
    await call();
    await bare();
    const bareMs = await medianCall(10, bare);
    const few = await medianCall(5, call);
    const many = await medianCall(50, call);
    const costs = JSON.stringify({ bareMs, few, many });
    t.diagnostic(`median ms: ${costs}`);
    assert.ok(few <= bareMs * 3 + 5, `5 calls cost ${costs} ms each`);
    assert.ok(many <= bareMs * 3 + 5, `50 calls cost ${costs} ms each`);
    assert.ok(many <= few * 1.5, `the cost per call grows with calls: ${costs}`);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});
