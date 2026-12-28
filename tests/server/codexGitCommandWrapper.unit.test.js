// The generated git, gh and vibe64-github wrapper as a process: how it is written, which control identity it takes,
// the request it sends, the answers it reads, the stdin it reads, and how it runs real Git as the answer says. Each
// case of git runs against both git clients, the Node script and the native client; a case of the wrapper's own
// mechanics runs the Node script as gh and the native client as git, the only command it is.

import { silentLogger } from "@jskit-ai/kernel/server/runtime/logger";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { chmod, copyFile, mkdtemp, open, readFile, rm, stat, symlink, utimes, writeFile } from "node:fs/promises";
import net from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import test, { after, before } from "node:test";
import { pathToFileURL } from "node:url";

import { VIBE64_RUNTIME_NAMESPACE_ENV } from "@local/studio-terminal-core/server/studioRuntimeIdentity";
import { prepareCodexGitCommand } from "@local/vibe64-terminals/server/codexGitCommand";
import { realGitPath } from "../../packages/vibe64-terminals/src/server/codexGitCommandLocal.js";
import { buildCodexGitCommandClient, wrapperScriptSource } from "../../packages/vibe64-terminals/src/server/codexGitCommandWrappers.js";
import { agentShellEnv, runWithOpenStdin } from "./codexGitCommandFixtures.js";
import { withTemporaryRoot } from "./vibe64TestHelpers.js";

process.env[VIBE64_RUNTIME_NAMESPACE_ENV] = "unit-owner";

const SPEC_LINE = "Before you report it or repeat a write: vibe64-helper spec managed-git\n";

// The two git clients: the Node script the editor writes, and the native client installed as git in its place.
// `command` runs a case that needs only the editor's answer read and printed: gh for the Node script, git for the
// native client.
const CLIENTS = Object.freeze([
  Object.freeze({ name: "Node script", native: false, command: "gh" }),
  Object.freeze({ name: "native client", native: true, command: "git" })
]);

// The native client, built once for this file into its own folder. A missing C compiler fails here, naming it.
let buildDir = "";
let nativeClient = "";
before(async () => {
  buildDir = await mkdtemp(path.join(tmpdir(), "vibe64-native-git-"));
  nativeClient = await buildCodexGitCommandClient({ outputDir: buildDir, env: process.env });
});
after(async () => {
  if (buildDir) await rm(buildDir, { force: true, recursive: true });
});

// The session's wrappers, served by a stand-in command service that records each request and answers as `answer`
// says; its git is the case's client: the Node script, or the native client (the editor installs the native one
// wherever a C compiler is reachable).
async function prepareWrappers(root, sessionId, answer = () => ({ ok: true, exitCode: 0, stdout: "ok" }), client = CLIENTS[0]) {
  const calls = [];
  const service = { answer };
  const prepared = await prepareCodexGitCommand({
    commandService: { logger: silentLogger,
      async run(input) {
        calls.push(input);
        return service.answer(input);
      }
    },
    env: { VIBE64_CODEX_ATTACHMENTS_ROOT: path.join(root, "attachments") },
    sessionId,
    stateRoot: root
  });
  // The editor puts its own git in place once its native client is settled; this test's client goes in after.
  await prepared.gitClient;
  const git = path.join(prepared.hostWrapperDir, "git");
  if (client.native) {
    await copyFile(nativeClient, git);
  } else {
    await writeFile(git, wrapperScriptSource(path.join(prepared.hostWrapperDir, "controls", "git.json")));
  }
  await chmod(git, 0o755);
  assert.equal((await readFile(git)).subarray(0, 2).toString("latin1") === "#!", !client.native, `git is the ${client.name}`);
  const shellEnv = agentShellEnv();
  // A test run inside a session must not take its own agent shell for this one's.
  delete shellEnv.VIBE64_CODEX_GIT_COMMAND_NO_STDIN_PARENT_PID;
  return {
    calls,
    env: { ...shellEnv, HOME: root, GIT_CEILING_DIRECTORIES: path.dirname(root), ...prepared.env },
    prepared,
    service,
    wrapper: (command) => path.join(prepared.hostWrapperDir, command)
  };
}

// Runs one wrapper with its stdin a closed pipe holding `input`, or a file descriptor, killed at `limitMs`.
function runWrapper(command, args, { cwd, env, input = "", stdin, limitMs = 8000 }) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      cwd, env, killSignal: "SIGKILL", timeout: limitMs, stdio: [stdin ?? "pipe", "pipe", "pipe"]
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => { stdout += chunk; });
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    child.once("error", reject);
    child.once("close", (exitCode, signal) => resolve({ exitCode, pid: child.pid, signal, stderr, stdout }));
    if (stdin === undefined) {
      child.stdin.on("error", () => {});
      child.stdin.end(input);
    }
  });
}

async function withFileStdin(filePath, callback) {
  const handle = await open(filePath, "r");
  try {
    return await callback(handle.fd);
  } finally {
    await handle.close();
  }
}

// A control socket answering with raw bytes: `respond(socket, request)` gets each whole request's head lines and
// JSON body.
async function rawControl(root, name, respond) {
  const requests = [];
  const sockets = new Set();
  const server = net.createServer((socket) => {
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
    socket.on("error", () => {});
    let bytes = Buffer.alloc(0);
    let answered = false;
    socket.on("data", (chunk) => {
      bytes = Buffer.concat([bytes, chunk]);
      const split = bytes.indexOf("\r\n\r\n");
      if (answered || split < 0) return;
      const lines = bytes.subarray(0, split).toString("latin1").split("\r\n");
      const length = Number(/^content-length:\s*(\d+)/imu.exec(lines.join("\n"))?.[1] || 0);
      if (bytes.length < split + 4 + length) return;
      answered = true;
      const request = { body: JSON.parse(bytes.subarray(split + 4, split + 4 + length).toString("utf8")), lines };
      requests.push(request);
      respond(socket, request);
    });
  });
  const socketPath = path.join(root, `${name}.sock`);
  server.listen(socketPath);
  await once(server, "listening");
  return {
    requests,
    socketPath,
    async close() {
      for (const socket of sockets) socket.destroy();
      await new Promise((resolve) => server.close(resolve));
    }
  };
}

function jsonResponse(payload) {
  const body = Buffer.from(typeof payload === "string" ? payload : JSON.stringify(payload));
  return Buffer.concat([Buffer.from(`HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: ${body.length}\r\n\r\n`), body]);
}

function identityEnv(socketPath, { generationId = "raw-generation", sessionId = "raw-session", token = "raw-token" } = {}) {
  return {
    VIBE64_CODEX_GIT_COMMAND_GENERATION: generationId,
    VIBE64_CODEX_GIT_COMMAND_SESSION_ID: sessionId,
    VIBE64_CODEX_GIT_COMMAND_SOCKET: socketPath,
    VIBE64_CODEX_GIT_COMMAND_TOKEN: token
  };
}

test("git, gh and vibe64-github are written executable, and a wrapper whose mode alone changed is repaired in place", async () => {
  await withTemporaryRoot(async (root) => {
    const { prepared } = await prepareWrappers(root, "mode-session");
    // The editor's own git, as it left it: prepareWrappers puts this file's client in its place.
    const own = await prepareCodexGitCommand({ commandService: { logger: silentLogger, run: async () => ({}) },
      env: { VIBE64_CODEX_ATTACHMENTS_ROOT: path.join(root, "attachments"), PATH: process.env.PATH }, sessionId: "mode-session-own", stateRoot: root });
    assert.equal((await stat(path.join(own.hostWrapperDir, "git"))).mode & 0o777, 0o755, "the editor's git, before its client is settled");
    assert.equal(await own.gitClient, "native");
    assert.equal((await stat(path.join(own.hostWrapperDir, "git"))).mode & 0o777, 0o755, "the editor's git, once its client is settled");
    for (const command of ["git", "gh", "vibe64-github"]) {
      assert.equal((await stat(path.join(prepared.hostWrapperDir, command))).mode & 0o777, 0o755, command);
    }
    const gh = path.join(prepared.hostWrapperDir, "gh");
    const past = new Date("2026-01-02T03:04:05Z");
    await chmod(gh, 0o644);
    await utimes(gh, past, past);
    await prepareWrappers(root, "mode-session");
    const repaired = await stat(gh);
    assert.equal(repaired.mode & 0o777, 0o755);
    assert.equal(repaired.mtimeMs, past.getTime(), "its content was not written again");
  });
});

for (const client of CLIENTS) {
  test(`a wrapper linked under another name refuses to run (${client.name})`, async () => {
    await withTemporaryRoot(async (root) => {
      const { calls, env, wrapper } = await prepareWrappers(root, "name-session", undefined, client);
      const other = path.join(root, "hub");
      await symlink(wrapper("git"), other);
      const result = await runWrapper(other, ["status"], { cwd: root, env });
      assert.equal(result.exitCode, 1);
      assert.equal(result.stderr, "Codex git command wrapper was invoked with an unsupported command.\n");
      assert.equal(calls.length, 0);
    });
  });
}

for (const client of CLIENTS) {
  test(`the wrapper sends one POST naming the route, with exactly the command's fields, trimmed identity and forwarded Git names (${client.name})`, async () => {
    await withTemporaryRoot(async (root) => {
      const { env, wrapper } = await prepareWrappers(root, "request-session", undefined, client);
      const control = await rawControl(root, "request", (socket) => socket.end(jsonResponse({ ok: true, exitCode: 0, stdout: "sent" })));
      try {
        const padded = Object.fromEntries(Object.entries(identityEnv(control.socketPath)).map(([name, value]) => [name, `  ${value}\t`]));
        const result = await runWrapper(wrapper(client.command), ["issue", "list"], {
          cwd: root,
          env: { ...env, ...padded, VIBE64_CODEX_GIT_COMMAND_CONTRACT_VERSION: "7", FOO: "bar", GIT_DIR: "x", GIT_TRACE: "1",
            XDG_CONFIG_HOME: path.join(root, "config") }
        });
        assert.equal(result.exitCode, 0, result.stderr);
        assert.equal(result.stdout, "sent");
        const [{ body, lines }] = control.requests;
        assert.deepEqual(lines, [
          "POST /codex-git-command/run HTTP/1.1",
          "Host: localhost",
          "Content-Type: application/json",
          `Content-Length: ${Buffer.byteLength(JSON.stringify(body))}`,
          "Connection: close"
        ]);
        assert.deepEqual(Object.keys(body).sort(),
          ["args", "command", "cwd", "env", "generationId", "inputBase64", "runsLocally", "sessionId", "token"]);
        // And the HOME and XDG_CONFIG_HOME whose global config the place check's Git reads.
        assert.deepEqual(body.env, { GIT_DIR: "x", HOME: root, XDG_CONFIG_HOME: path.join(root, "config") });
        assert.equal(body.generationId, "raw-generation");
        assert.equal(body.sessionId, "raw-session");
        assert.equal(body.token, "raw-token");
      } finally {
        await control.close();
      }
    });
  });
}

for (const client of CLIENTS) {
  test(`a complete environment identity is used over any control file; an incomplete or unreadable file falls back to the environment (${client.name})`, async () => {
    await withTemporaryRoot(async (root) => {
      const { env, prepared, wrapper } = await prepareWrappers(root, "identity-session", undefined, client);
      const controlFile = path.join(prepared.hostWrapperDir, "controls", "git.json");
      const control = await rawControl(root, "identity", (socket) => socket.end(jsonResponse({ ok: true, exitCode: 0, stdout: "answered" })));
      const gh = (extra) => runWrapper(wrapper(client.command), ["issue", "list"], { cwd: root, env: { ...env, ...extra } });
      try {
        const fileIdentity = { generationId: "file-generation", sessionId: "file-session", socketPath: control.socketPath, token: "file-token" };
        for (const content of ["not json{", JSON.stringify(fileIdentity)]) {
          await writeFile(controlFile, content);
          const result = await gh(identityEnv(control.socketPath, { sessionId: "env-session" }));
          assert.equal(result.exitCode, 0, result.stderr);
          assert.equal(control.requests.at(-1).body.sessionId, "env-session");
        }
        // The environment's identity is incomplete (a blanked token): a complete file names the control.
        const result = await gh(identityEnv(control.socketPath, { token: "" }));
        assert.equal(result.exitCode, 0, result.stderr);
        assert.equal(control.requests.at(-1).body.sessionId, "file-session");
        const requests = control.requests.length;
        for (const content of ["not json{", JSON.stringify({ ...fileIdentity, token: "   " }), JSON.stringify({ ...fileIdentity, generationId: 5 })]) {
          await writeFile(controlFile, content);
          const refused = await gh(identityEnv(control.socketPath, { token: "" }));
          assert.equal(refused.exitCode, 1, content);
          assert.match(refused.stderr, /^vibe64_agent_control_unavailable: Managed Git control identity is unavailable\./u, content);
        }
        assert.equal(control.requests.length, requests, "nothing was sent without a complete identity");
      } finally {
        await control.close();
      }
    });
  });
}

test("vibe64-github never reads stdin, and gh sends a regular file given as stdin", async () => {
  await withTemporaryRoot(async (root) => {
    const { calls, env, wrapper } = await prepareWrappers(root, "file-stdin-session");
    const inputFile = path.join(root, "input.txt");
    await writeFile(inputFile, "file payload");
    const github = await withFileStdin(inputFile, (fd) => runWrapper(wrapper("vibe64-github"), ["refresh"], { cwd: root, env, stdin: fd }));
    assert.equal(github.exitCode, 0, github.stderr);
    assert.equal(calls.at(-1).command, "vibe64-github");
    assert.equal(calls.at(-1).inputBase64, "");
    const openPipe = await runWithOpenStdin(wrapper("vibe64-github"), ["refresh"], { cwd: root, env });
    assert.equal(openPipe.exitCode, 0, openPipe.stderr);
    assert.equal(openPipe.fallbackEndedInput, false);
    assert.equal(calls.at(-1).inputBase64, "");
    const gh = await withFileStdin(inputFile, (fd) => runWrapper(wrapper("gh"), ["issue", "list"], { cwd: root, env, stdin: fd }));
    assert.equal(gh.exitCode, 0, gh.stderr);
    assert.equal(Buffer.from(calls.at(-1).inputBase64, "base64").toString("utf8"), "file payload");
  });
});

for (const client of CLIENTS) {
  test(`gh reads a piped stdin only for a command that takes its input, and git only for fetch --stdin (${client.name})`, async () => {
    await withTemporaryRoot(async (root) => {
      const { calls, env, wrapper } = await prepareWrappers(root, "pipe-stdin-session", undefined, client);
      for (const [command, args] of [
        ["gh", ["api", "--input=-", "repos/o/r/issues"]],
        ["gh", ["api", "-F", "body=@-", "repos/o/r/issues"]],
        ["gh", ["secret", "set", "NAME"]],
        ["gh", ["variable", "set", "NAME", "--repo", "o/r"]],
        ["gh", ["ssh-key", "add"]],
        ["gh", ["gpg-key", "add"]],
        ["gh", ["gist", "create"]],
        ["gh", ["workflow", "run", "ci.yml", "--json"]],
        ["git", ["fetch", "--stdin", "origin"]]
      ].filter(([command]) => !client.native || command === "git")) {
        const result = await runWrapper(wrapper(command), args, { cwd: root, env, input: "piped input" });
        assert.equal(result.exitCode, 0, result.stderr);
        assert.equal(Buffer.from(calls.at(-1).inputBase64, "base64").toString("utf8"), "piped input", `${command} ${args.join(" ")}`);
      }
      // gh's own cases run on the Node script only.
      for (const args of client.native ? [] : [
        ["secret", "set", "NAME", "-b", "value"],
        ["secret", "set", "NAME", "--body=value"],
        ["variable", "set", "NAME", "-f", "values.env"],
        ["secret", "set", "--env-file", "values.env"],
        ["ssh-key", "add", "key.pub"],
        ["gpg-key", "add", "key.asc"],
        ["gist", "create", "notes.txt"],
        ["workflow", "run", "ci.yml"]
      ]) {
        const result = await runWithOpenStdin(wrapper("gh"), args, { cwd: root, env });
        assert.equal(result.exitCode, 0, result.stderr);
        assert.equal(result.fallbackEndedInput, false, `gh ${args.join(" ")} waited for its stdin`);
        assert.equal(calls.at(-1).inputBase64, "");
      }
    });
  });
}

test("--env-file and --env-file-if-exists among the arguments reach the command untouched, and Node never reads the file", async () => {
  await withTemporaryRoot(async (root) => {
    const { calls, env, wrapper } = await prepareWrappers(root, "env-file-session", () => ({ ok: true, exitCode: 4, stdout: "set" }));
    delete env.GIT_DIR;
    delete env.NODE_OPTIONS;
    const missing = path.join(root, "missing.env");
    const marker = path.join(root, "loaded");
    const loader = path.join(root, "loader.cjs");
    await writeFile(loader, `require("node:fs").writeFileSync(${JSON.stringify(marker)}, "loaded");\n`);
    const values = path.join(root, "values.env");
    await writeFile(values, `GIT_DIR=${path.join(root, "from-env-file")}\nNODE_OPTIONS=--require=${loader}\n`);
    for (const [index, args] of [
      ["secret", "set", "NAME", "--env-file", missing],
      ["secret", "set", "NAME", `--env-file=${missing}`],
      ["secret", "set", "NAME", `--env-file-if-exists=${missing}`],
      ["secret", "set", "NAME", "--env-file", values],
      ["secret", "set", "NAME", `--env-file=${values}`],
      ["secret", "set", "NAME", `--env-file-if-exists=${values}`]
    ].entries()) {
      const result = await runWrapper(wrapper("gh"), args, { cwd: root, env });
      assert.equal(result.exitCode, 4, `${args.join(" ")}: ${result.stderr}`);
      assert.equal(result.stdout, "set");
      assert.equal(result.stderr, "");
      assert.equal(calls.length, index + 1, "the command was sent once");
      assert.equal(calls.at(-1).command, "gh");
      assert.deepEqual(calls.at(-1).args, args);
      assert.equal(calls.at(-1).env.GIT_DIR, undefined, "the file's variables are not the wrapper's");
      await assert.rejects(stat(marker), { code: "ENOENT" }, "the file's NODE_OPTIONS did not run in the wrapper");
    }
  });
});

for (const client of CLIENTS) {
  test(`the wrapper reports a connection error outside the control's own codes as it is (${client.name})`, async () => {
    await withTemporaryRoot(async (root) => {
      const { env, wrapper } = await prepareWrappers(root, "enotdir-session", undefined, client);
      const file = path.join(root, "plain-file");
      await writeFile(file, "");
      const socketPath = path.join(file, "control.sock");
      const result = await runWrapper(wrapper(client.command), ["issue", "list"], { cwd: root, env: { ...env, ...identityEnv(socketPath) } });
      assert.equal(result.exitCode, 1);
      assert.equal(result.stderr, `connect ENOTDIR ${socketPath}\n`);
    });
  });
}

// Review, 22 Dec 2026: an impossible chunk size overflowed the native client's chunk arithmetic. Both clients answer
// it alike, as an answer that never completed, and neither crashes.
test("an impossible chunk size ends both clients alike, as an answer that never completed", async () => {
  await withTemporaryRoot(async (root) => {
    const control = await rawControl(root, "huge-chunk", (socket) =>
      socket.end("HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n7fffffffffffffff\r\n{}\r\n"));
    try {
      const results = [];
      for (const client of CLIENTS) {
        const { env, wrapper } = await prepareWrappers(root, `huge-chunk-${client.native ? "native" : "node"}`, undefined, client);
        results.push(await runWrapper(wrapper(client.command), ["status"], { cwd: root, env: { ...env, ...identityEnv(control.socketPath) } }));
      }
      const [node, native] = results;
      assert.equal(native.signal, null, native.stderr);
      assert.equal(node.exitCode, 1, node.stderr);
      assert.deepEqual([native.exitCode, native.stderr, native.stdout], [node.exitCode, node.stderr, node.stdout]);
    } finally {
      await control.close();
    }
  });
});

// Review, 22 Dec 2026: the native client dropped what a non-blocking stdout could not take at once (EAGAIN). A reader
// that starts late still gets an answer bigger than the pipe holds, whole.
for (const client of CLIENTS) {
  test(`an answer bigger than the pipe reaches a late reader of a non-blocking stdout whole (${client.name})`, async () => {
    await withTemporaryRoot(async (root) => {
      const big = "y".repeat(1 << 20);
      const { env, wrapper } = await prepareWrappers(root, "nonblocking-session", () => ({ ok: true, exitCode: 0, stdout: big }), client);
      const reader = [
        "import fcntl, os, subprocess, sys, time",
        "r, w = os.pipe()",
        "fcntl.fcntl(w, fcntl.F_SETFL, fcntl.fcntl(w, fcntl.F_GETFL) | os.O_NONBLOCK)",
        "child = subprocess.Popen(sys.argv[1:], stdin=subprocess.DEVNULL, stdout=w)",
        "os.close(w)",
        "time.sleep(0.3)",
        "total = 0",
        "while True:",
        "    data = os.read(r, 65536)",
        "    if not data:",
        "        break",
        "    total += len(data)",
        "print(total, child.wait())"
      ].join("\n");
      const result = await runWrapper("python3", ["-c", reader, wrapper(client.command), "status"], { cwd: root, env });
      assert.equal(result.stdout.trim(), `${big.length} 0`, result.stderr);
    });
  });
}

for (const client of CLIENTS) {
  test(`the wrapper reads chunked answers, answers with no length as they arrive, and refuses a body that is no object (${client.name})`, async () => {
    await withTemporaryRoot(async (root) => {
      const { env, wrapper } = await prepareWrappers(root, "response-session", undefined, client);
      const answer = JSON.stringify({ ok: true, exitCode: 0, stdout: "chunked answer" });
      const chunked = `HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n${(10).toString(16)}\r\n${answer.slice(0, 10)}\r\n`
        + `${(answer.length - 10).toString(16)}\r\n${answer.slice(10)}\r\n0\r\n\r\n`;
      const responses = [
        (socket) => socket.end(chunked),
        // The last chunk's final byte comes in a later write, which needs a pause to arrive on its own.
        (socket) => {
          socket.write(chunked.slice(0, -1));
          setTimeout(() => socket.end("\n"), 100);
        },
        // No Content-Length and no chunks: whatever came with the head is the answer, the connection still open.
        (socket) => socket.write(`HTTP/1.1 200 OK\r\n\r\n${JSON.stringify({ ok: true, exitCode: 0, stdout: "unframed answer" })}`),
        (socket) => socket.end(jsonResponse("[]"))
      ];
      const control = await rawControl(root, "response", (socket) => responses.shift()(socket));
      const gh = () => runWrapper(wrapper(client.command), ["issue", "list"], { cwd: root, env: { ...env, ...identityEnv(control.socketPath) } });
      try {
        for (const expected of ["chunked answer", "chunked answer", "unframed answer"]) {
          const result = await gh();
          assert.equal(result.exitCode, 0, result.stderr);
          assert.equal(result.stdout, expected);
        }
        const array = await gh();
        assert.equal(array.exitCode, 1);
        assert.match(array.stderr, /^vibe64_codex_git_command_response_invalid: Managed Git returned an incomplete response\./u);
      } finally {
        await control.close();
      }
    });
  });
}

for (const client of CLIENTS) {
  test(`once connected, the wrapper stops waiting at its deadline and reports the answer lost (${client.name})`, async () => {
    await withTemporaryRoot(async (root) => {
      // A client with a small deadline in the session's client's place; the real one is the command's budget and margin.
      const deadlineMs = 300;
      const { env, prepared, wrapper } = await prepareWrappers(root, "deadline-session", undefined, client);
      if (client.native) {
        const program = await buildCodexGitCommandClient({ outputDir: path.join(root, "deadline-build"), env: process.env, responseDeadlineMs: deadlineMs });
        await copyFile(program, wrapper("git"));
      } else {
        await writeFile(wrapper("gh"), wrapperScriptSource(path.join(prepared.hostWrapperDir, "controls", "git.json"), { responseDeadlineMs: deadlineMs }));
      }
      // A stand-in editor that takes the request and never answers.
      const control = await rawControl(root, "silent", () => {});
      try {
        const started = Date.now();
        const result = await runWrapper(wrapper(client.command), ["issue", "list"], { cwd: root, env: { ...env, ...identityEnv(control.socketPath) } });
        const elapsedMs = Date.now() - started;
        assert.equal(result.stderr, "vibe64_codex_git_command_transport_lost: Managed Git command response was lost (ETIMEDOUT). "
          + "Its outcome is unknown. Check the result before retrying a write.\n");
        assert.equal(result.exitCode, 1);
        assert.equal(control.requests.length, 1, "the request was sent before the wait");
        assert.ok(elapsedMs >= deadlineMs && elapsedMs < deadlineMs + 4000, `ended after ${elapsedMs} ms`);
      } finally {
        await control.close();
      }
    });
  });
}

for (const client of CLIENTS) {
  test(`an answer's local plan runs real Git for git only: its program, environment and config, the shell's editor kept (${client.name})`, async () => {
    await withTemporaryRoot(async (root) => {
      const git = realGitPath();
      const plan = {
        git,
        env: { PROBE: "from-plan" },
        config: [["alias.probe", "!printf '%s|%s|%s' \"$PROBE\" \"$GIT_CONFIG_COUNT\" \"$GIT_EDITOR\""]]
      };
      const { env, service, wrapper } = await prepareWrappers(root, "local-plan-session", () => ({ ok: true, exitCode: 0, stdout: "gh answer", local: plan }), client);
      if (!client.native) {
        const gh = await runWrapper(wrapper("gh"), ["probe"], { cwd: root, env });
        assert.equal(gh.exitCode, 0, gh.stderr);
        assert.equal(gh.stdout, "gh answer");
      }
      // A shell count that is no number starts the plan's config at 0.
      const probe = await runWrapper(wrapper("git"), ["probe"], { cwd: root, env: { ...env, GIT_CONFIG_COUNT: "many", GIT_EDITOR: "shell-editor" } });
      assert.equal(probe.exitCode, 0, probe.stderr);
      assert.equal(probe.stdout, "from-plan|1|shell-editor");

      service.answer = () => ({ ok: true, exitCode: 0, local: { ...plan, git: "git" } });
      const relative = await runWrapper(wrapper("git"), ["probe"], { cwd: root, env });
      assert.equal(relative.exitCode, 1);
      assert.equal(relative.stderr, "vibe64_codex_git_command_response_invalid: Managed Git returned no Git program. The requested command was not submitted.\n");
      service.answer = () => ({ ok: true, exitCode: 0, local: { ...plan, git: "/nonexistent/git" } });
      const missing = await runWrapper(wrapper("git"), ["probe"], { cwd: root, env });
      assert.equal(missing.exitCode, 1);
      assert.equal(missing.stderr, "vibe64_codex_git_command_git_missing: Git could not start (ENOENT).\n");
    });
  });
}

for (const client of CLIENTS) {
  test(`real Git takes the wrapper's own process, or runs as its child with stdin, exit code and signals passed through (${client.name})`, async () => {
    await withTemporaryRoot(async (root) => {
      const plan = {
        git: realGitPath(),
        config: [
          ["alias.parent", "!printf '%s' \"$PPID\""],
          ["alias.echo", "!f() { cat; }; f"],
          ["alias.fail", "!exit 7"],
          ["alias.refuse", "!f() { exit 7; }; f"],
          ["alias.killed", "!kill -KILL $PPID"],
          ["alias.wait", "!trap 'echo got-term; exit 0' TERM; echo ready; i=0; while [ $i -lt 100 ]; do sleep 0.05; i=$((i+1)); done"]
        ]
      };
      const { calls, env, wrapper } = await prepareWrappers(root, "exec-session", () => ({ ok: true, exitCode: 0, local: plan }), client);
      const parent = await runWrapper(wrapper("git"), ["parent"], { cwd: root, env });
      assert.equal(parent.exitCode, 0, parent.stderr);
      assert.equal(parent.stdout, String(parent.pid), "Git replaced the wrapper's process");

      // fetch --stdin's input, already read, reaches Git through a pipe.
      const fetched = await runWrapper(wrapper("git"), ["echo", "fetch", "--stdin"], { cwd: root, env, input: "fetch input" });
      assert.equal(fetched.exitCode, 0, fetched.stderr);
      assert.equal(fetched.stdout, "fetch input");
      assert.equal(Buffer.from(calls.at(-1).inputBase64, "base64").toString("utf8"), "fetch input");
      // Git that ends before it reads its input, more than a pipe holds, gives its own exit; writing it is no crash.
      const refused = await runWrapper(wrapper("git"), ["refuse", "fetch", "--stdin"], { cwd: root, env,
        input: "0000000000000000000000000000000000000000\n".repeat(50_000) });
      assert.equal(refused.exitCode, 7, refused.stderr);
      assert.equal(refused.stderr, "");

      // Without process.execve, Git runs as the wrapper's child.
      const probe = path.join(root, "no-execve.mjs");
      await writeFile(probe, "delete process.execve;\n");
      const childEnv = { ...env, NODE_OPTIONS: `--import=${pathToFileURL(probe).href}` };
      const echoed = await runWrapper(wrapper("git"), ["echo"], { cwd: root, env: childEnv, input: "inherited input" });
      assert.equal(echoed.exitCode, 0, echoed.stderr);
      assert.equal(echoed.stdout, "inherited input");
      const failed = await runWrapper(wrapper("git"), ["fail"], { cwd: root, env: childEnv });
      assert.equal(failed.exitCode, 7);
      const killed = await runWrapper(wrapper("git"), ["killed"], { cwd: root, env: childEnv });
      assert.equal(killed.signal, "SIGKILL", "Git's signal is the wrapper's");

      const child = spawn(wrapper("git"), ["wait"], { cwd: root, env: childEnv, stdio: ["ignore", "pipe", "pipe"] });
      let stdout = "";
      let stderr = "";
      let terminated = false;
      child.stderr.on("data", (chunk) => { stderr += chunk; });
      child.stdout.on("data", (chunk) => {
        stdout += chunk;
        if (!terminated && stdout.startsWith("ready\n")) {
          terminated = true;
          child.kill("SIGTERM");
        }
      });
      const [exitCode, signal] = await once(child, "close");
      assert.equal(stdout, "ready\ngot-term\n", stderr);
      assert.equal(signal, "SIGTERM", `exit ${exitCode}`);
    });
  });
}

for (const client of CLIENTS) {
  test(`the wrapper reports a timeout, a platform failure and an ordinary failure each in its own words (${client.name})`, async () => {
    await withTemporaryRoot(async (root) => {
      const { env, service, wrapper } = await prepareWrappers(root, "failure-session", undefined, client);
      for (const [answer, stderr, exitCode] of [
        [{ ok: false, timedOut: true }, "vibe64_codex_git_command_timed_out: Managed Git command timed out.\n"
          + "The command's effects are unconfirmed. Check the result before retrying a write.\n" + SPEC_LINE, 1],
        [{ ok: false, error: "Plain platform failure." }, `Plain platform failure.\n${SPEC_LINE}`, 1],
        [{ ok: false, code: "vibe64_platform_broke", error: "Hidden error.", stderr: "own stderr\n" }, `own stderr\n${SPEC_LINE}`, 1],
        [{ ok: false, code: "vibe64_codex_git_command_failed", error: "Hidden error.", exitCode: 2, stderr: "git says no\n",
          diagnostic: { commandSubmitted: true, stage: "command" } }, "git says no\n", 2]
      ]) {
        service.answer = () => answer;
        const result = await runWrapper(wrapper(client.command), ["issue", "list"], { cwd: root, env });
        assert.equal(result.stderr, stderr);
        assert.equal(result.exitCode, exitCode);
      }
    });
  });
}
