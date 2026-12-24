// How the editor gives a session the native git client: built with the C compiler once per key (its source, generated
// header and compiler) and kept under the attachments root, copied into each session's folder as git, with gh and
// vibe64-github the Node script; and git as the Node script, said once, when the editor has no C compiler.

import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { access, chmod, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { constants, existsSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import test, { after, before } from "node:test";
import { promisify } from "node:util";
import { silentLogger } from "@jskit-ai/kernel/server/runtime/logger";

import { VIBE64_RUNTIME_NAMESPACE_ENV } from "@local/studio-terminal-core/server/studioRuntimeIdentity";
import { prepareCodexGitCommand, removeCodexGitCommandSession } from "@local/vibe64-terminals/server/codexGitCommand";
import { commandHostDir, nativeGitClient } from "../../packages/vibe64-terminals/src/server/codexGitCommandWrappers.js";
import { requestUnixJsonCommand } from "../../packages/vibe64-terminals/src/server/unixJsonCommand.js";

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
    assert.equal(key.trim(), (await nativeGitClient({ env })).key);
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

// Review, 22 Dec 2026: the editor kept its build where every session may write (the attachments root) and, in a new
// process, ran what it found there and copied it into every session as git. A session could plant a program there that
// the editor ran outside any session and handed to the others. A new editor process builds its own, and never runs or
// takes a program it finds there.
test("a new editor process never runs or takes a program left under the attachments root, and builds its own", async () => {
  const sessions = ["planted-a", "planted-b"];
  const marker = path.join(root, "planted-ran");
  await rm(marker, { force: true });
  try {
    const first = await prepareCodexGitCommand({ commandService, env, sessionId: sessions[0], stateRoot: root });
    assert.equal(await first.gitClient, "native");
    const nativeRoot = path.join(env.VIBE64_CODEX_ATTACHMENTS_ROOT, "codex-git-command", ".native");
    const planted = `#!/bin/sh\ntouch '${marker}'\necho "$(cat '${path.join(root, "key")}' 2>/dev/null)"\n`;
    const folders = [...await readdir(nativeRoot).catch(() => []), "planted"];
    for (const folder of folders) {
      await mkdir(path.join(nativeRoot, folder), { recursive: true });
      await writeFile(path.join(nativeRoot, folder, "git"), planted, { mode: 0o755 });
    }
    const built0 = await builds();
    const { writeWrappers } = await freshEditor("planted");
    const second = await writeWrappers({ env, sessionId: sessions[1], stateRoot: root, logger: silentLogger });
    assert.equal(await second.gitClient, "native");
    assert.equal(existsSync(marker), false, "the editor never ran the planted program");
    const git = await readFile(path.join(commandHostDir({ env, sessionId: sessions[1], stateRoot: root }), "git"));
    assert.equal(git.subarray(0, 4).toString("latin1"), "\x7fELF", "the session's git is the editor's own build");
    assert.equal(await builds(), built0 + 1, "the new editor process built its own");
  } finally {
    for (const sessionId of sessions) await removeCodexGitCommandSession({ env, sessionId, stateRoot: root });
  }
});

test("a changed generated header is a new key, built on its own", async () => {
  const current = await nativeGitClient({ env });
  const built0 = await builds();
  const changed = await nativeGitClient({ env, responseDeadlineMs: 1234 });
  assert.notEqual(changed.key, current.key);
  assert.notDeepEqual(changed.program, current.program);
  assert.equal(await builds(), built0 + 1);
});

// A host's release check, 22 Dec 2026: a fresh editor's first session waited 5 s in its prepare for the native
// client's build, which moved the editor's own Preview start into the moment the check clicked Start preview. A prepare
// never waits for the build: the session's git is the Node script until the native client is ready, then the native one.
test("a prepare never waits for the native client's build: git is the Node script until the build is done", async () => {
  const { writeWrappers } = await freshEditor("slow-compiler");
  // A compiler that ends only once the test lets it: the prepare returning while the gate is closed is the proof that
  // it did not wait, on any host, with no clock.
  const gate = path.join(root, "slow-build-gate");
  const slowBin = path.join(root, "slow-bin");
  await mkdir(slowBin, { recursive: true });
  await writeFile(path.join(slowBin, "cc"), `#!/bin/sh\nwhile [ ! -e '${gate}' ]; do sleep 0.02; done\nexec '${path.join(root, "bin", "cc")}' "$@"\n`);
  await chmod(path.join(slowBin, "cc"), 0o755);
  const slow = { VIBE64_CODEX_ATTACHMENTS_ROOT: path.join(root, "slow-attachments"), PATH: `${slowBin}${path.delimiter}${process.env.PATH}` };
  const options = { env: slow, sessionId: "slow-a", stateRoot: root, logger: silentLogger };
  const gitPath = path.join(commandHostDir(options), "git");
  let hangCap;
  try {
    const written = await Promise.race([
      writeWrappers(options),
      new Promise((resolve, reject) => {
        hangCap = setTimeout(() => reject(new Error("the prepare waited for the native client's build, which cannot end yet")), 8000);
      })
    ]).finally(() => clearTimeout(hangCap));
    assert.match(await readFile(gitPath, "utf8"), /^#!/u, "git is the Node script while the native client builds");
    await writeFile(gate, "");
    assert.equal(await written.gitClient, "native");
    assert.equal((await readFile(gitPath)).subarray(0, 4).toString("latin1"), "\x7fELF");
  } finally {
    // Whatever happened, the stand-in compiler ends: its wait loop never outlives the test.
    await writeFile(gate, "");
  }
});

// The Review's checkpoint, 23 Dec 2026: a session's final close removed its folder while the prepare's native git was
// still being written there (the write follows the prepare, which never waits for it), and the removal failed with
// ENOTEMPTY on the file the write made. Once a removal has begun, no git write starts in the folder (one that started
// is waited for), so the folder is removed whole and gets no git back. Here the removal is held while its control
// closes, behind a command the test keeps running, and the native client's build ends meanwhile.
test("a session's folder whose removal has begun gets no native git written, and is removed whole", async () => {
  // A build of its own (a PATH of its own), which ends only once the test lets it.
  const gate = path.join(root, "removal-build-gate");
  const gatedBin = path.join(root, "gated-bin");
  await mkdir(gatedBin, { recursive: true });
  await writeFile(path.join(gatedBin, "cc"), `#!/bin/sh\nwhile [ ! -e '${gate}' ]; do sleep 0.02; done\nexec '${path.join(root, "bin", "cc")}' "$@"\n`);
  await chmod(path.join(gatedBin, "cc"), 0o755);
  const gatedEnv = { ...env, PATH: `${gatedBin}${path.delimiter}${env.PATH}` };
  let entered;
  const running = new Promise((resolve) => { entered = resolve; });
  let finish;
  const finished = new Promise((resolve) => { finish = resolve; });
  const held = { logger: silentLogger, async run() {
    entered();
    await finished;
    return { exitCode: 0, ok: true, stdout: "" };
  } };
  const options = { env: gatedEnv, sessionId: "removed-while-built", stateRoot: root };
  const prepared = await prepareCodexGitCommand({ commandService: held, ...options });
  const dir = prepared.hostWrapperDir;
  const command = requestUnixJsonCommand({ socketPath: prepared.hostSocketPath, path: "/codex-git-command/run", body: {
    args: ["status"], generationId: prepared.controlGenerationId, sessionId: options.sessionId,
    token: prepared.env.VIBE64_CODEX_GIT_COMMAND_TOKEN
  }, timeoutMs: 20_000 });
  await running;
  const removal = removeCodexGitCommandSession(options);
  try {
    await writeFile(gate, "");
    assert.equal(await prepared.gitClient, "native");
    assert.match(await readFile(path.join(dir, "git"), "utf8"), /^#!/u, "a folder being removed got its native git written");
  } finally {
    finish();
    await command;
    await removal;
  }
  assert.equal(existsSync(dir), false, "the folder is removed whole");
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

// Review, 23 Dec 2026: the client's JavaScript-whitespace test took the bytes E2 80 and any byte up to 8A for one of
// U+2000..U+200A, so E2 80 and a tab before a chunk's size read as whitespace and the size as a number (and E2 80 at a
// line's end stepped past its terminator). The Node client reads those bytes as Latin-1, none of them a number: the
// answer never becomes whole, and once the editor closes it is reported lost.
test("bytes E2 80 that start no Unicode space are no whitespace before a chunk's size: the answer is lost, not run", async () => {
  const dir = await mkdtemp(path.join(root, "space-"));
  const programPath = path.join(dir, "git");
  await writeFile(programPath, (await nativeGitClient({ env })).program, { mode: 0o755 });
  const plan = Buffer.from(JSON.stringify({ ok: true, exitCode: 0, local: { git: "/bin/true", env: {}, unset: [], config: [] } }));
  const answer = Buffer.concat([
    Buffer.from("HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nTransfer-Encoding: chunked\r\n\r\n", "latin1"),
    Buffer.from([0xE2, 0x80, 0x09]), Buffer.from(`${plan.length.toString(16)}\r\n`, "latin1"), plan,
    Buffer.from("\r\n0\r\n\r\n", "latin1")
  ]);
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
    const result = await start(programPath, {
      PATH: process.env.PATH,
      VIBE64_CODEX_GIT_COMMAND_GENERATION: "space-generation",
      VIBE64_CODEX_GIT_COMMAND_SESSION_ID: "space-session",
      VIBE64_CODEX_GIT_COMMAND_SOCKET: socketPath,
      VIBE64_CODEX_GIT_COMMAND_TOKEN: "space-token"
    });
    assert.notEqual(result.exitCode, 0, "the client ran a plan from an answer that was never whole");
    assert.match(result.stderr, /response was lost/u);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

// Every git command the AI runs starts the client, asks the editor and, for a local plan, becomes real Git: the
// client's own share stays a few bare process starts, whether a run makes 5 calls or 50. The Node script failed this
// (bare start 1.4 ms, a call 44 ms at 5 and 49 ms at 50): its boot alone is many bare starts.
test("the native client costs at most 3 bare process starts + 5 ms per call, flat from 5 to 50", async (t) => {
  const dir = await mkdtemp(path.join(root, "speed-"));
  const programPath = path.join(root, "speed-guard", "git");
  await mkdir(path.dirname(programPath), { recursive: true });
  await writeFile(programPath, (await nativeGitClient({ env })).program, { mode: 0o755 });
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
