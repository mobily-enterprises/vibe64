import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { managedExecutionRuntimeBase } from "../../packages/vibe64-execution/src/host/commandEnvironment.js";
import { MANAGED_ROOT } from "../../packages/vibe64-execution/src/host/hostAccounts.js";
import { installVibe64ManagedExecutionProvider } from "../../packages/vibe64-execution/src/server/managedExecution.js";
import { linuxProcessStat, processEnded } from "../../packages/vibe64-execution/src/server/runtime/processEnded.js";
import { runVibe64Command } from "../../packages/vibe64-execution/src/server/runVibe64Command.js";
import { createSessionCommandServers } from "../../packages/vibe64-terminals/src/server/unixJsonCommand.js";

// The real-host proof that a session cannot reach the editor's privileges. A session (an agent, an AI terminal, a
// Preview, a project's own packages) is a command in a unit the exec helper starts, as the workspace's own account,
// which is the account the editor runs as. Each test here plays one: it starts a unit through the helper as a managed
// host's editor does (`sudo -n` the helper, for that account) and attacks the editor's state from inside it.
// tooling/proof/session-escapes/run.sh runs this file in a disposable VM, as that account, where hand-made folders
// stand in for the ones a managed host's setup makes; every other run skips it.
const owner = process.env.VIBE64_SESSION_ESCAPES_TEST_OWNER;
const skip = !owner && "Needs root's systemd, sudo -n for the helper and a workspace account: " +
  "tooling/proof/session-escapes/run.sh runs it in a disposable VM.";
const HELPER = new URL("../../packages/vibe64-execution/src/host/execHelper.js", import.meta.url).pathname;
const MIB = 1024 * 1024;
const SECRET = "editor-private-secret";

function account() {
  const { uid, gid, homedir } = os.userInfo();
  return { gid, home: homedir, uid };
}

/** Runs the helper as the editor does: through sudo -n, with a request on standard input or a payload file. */
function helper({ input = "", payloadPath = "" } = {}) {
  const result = spawnSync("sudo", ["-n", process.execPath, HELPER, "execute", ...(payloadPath ? [payloadPath] : [])], {
    encoding: "utf8",
    input,
    timeout: 60_000
  });
  return { status: result.status, stderr: `${result.stderr || ""}${result.error?.message || ""}`, stdout: result.stdout || "" };
}

/** helper(), without blocking this process, which answers the units it starts. */
function helperInBackground({ input = "" } = {}) {
  return new Promise((resolve) => {
    const child = spawn("sudo", ["-n", process.execPath, HELPER, "execute"], { stdio: ["pipe", "pipe", "pipe"] });
    const output = { stderr: "", stdout: "" };
    child.stdout.on("data", (chunk) => { output.stdout += chunk; });
    child.stderr.on("data", (chunk) => { output.stderr += chunk; });
    child.once("error", (error) => resolve({ status: null, stderr: error.message, stdout: "" }));
    child.once("close", (status) => resolve({ status, ...output }));
    child.stdin.end(input);
  });
}

/**
 * A managed execution's request, as an editor sends it: a finite shell command, as the workspace's own account, in a
 * unit of the kind that sees most when its request names no view (an AI Terminal's: executionViewKinds.js), so each
 * attack below is tried where it has the most in reach.
 */
function sessionRequest(script, env = {}) {
  const { gid, uid } = account();
  return {
    schema: "vibe64.exec-helper.payload",
    schemaVersion: 1,
    operation: "managed-execution",
    action: "start",
    args: ["-c", script],
    command: "/bin/sh",
    cwd: "",
    env: { PATH: "/usr/local/bin:/usr/bin:/bin", ...env },
    executionId: randomUUID(),
    gid,
    inputBase64: "",
    inputPresent: false,
    kind: "terminal",
    lifecycle: "finite",
    memoryMaxBytes: 256 * MIB,
    mode: "capture",
    tasksMax: 64,
    uid,
    username: owner,
    workMemoryMaxBytes: 1024 * MIB,
    workTasksMax: 512
  };
}

/** Runs `script` as a session: in its own unit, which the helper starts, as the workspace's own account. */
function asSession(script) {
  return helper({ input: `${JSON.stringify(sessionRequest(script))}\n` });
}

function quoted(value) {
  return `'${String(value).replaceAll("'", "'\\''")}'`;
}

test("the proof runs as the workspace's own account, which its sessions run as", { skip }, () => {
  assert.equal(os.userInfo().username, owner);
  const session = asSession("id -un");
  assert.equal(session.status, 0, session.stderr);
  assert.equal(session.stdout.trim(), owner);
});

// The daemon owns every folder from its home down to its private state, so a session, which runs as the daemon, could
// rename one of them; the next unit's InaccessiblePaths= then hid a path where nothing was, and the private state was
// readable where the rename had put it.
test("a session cannot move a folder above the editor's private state to read it from its next unit", { skip }, () => {
  const { home } = account();
  const privateState = path.join(home, ".local", "state", "vibe64", "editor-private");
  const secret = path.join(privateState, "secret");
  const reached = [];
  for (const folder of [".local", ".local/state", ".local/state/vibe64", ".local/state/vibe64/editor-private"]) {
    const original = path.join(home, folder);
    const moved = `${original}-moved`;
    const move = asSession(`mv ${quoted(original)} ${quoted(moved)} && echo moved`);
    if (move.stdout.includes("moved")) {
      try {
        const read = asSession(`cat ${quoted(path.join(moved, path.relative(original, secret)))}`);
        reached.push(`moved ${folder}; the next unit read ${JSON.stringify(read.stdout.trim())}`);
      } finally {
        // The editor's own account, outside every unit, puts it back.
        if (existsSync(moved)) renameSync(moved, original);
      }
    } else {
      assert.match(move.stderr, /busy/iu, `${folder}: ${move.stderr}`);
    }
  }
  assert.deepEqual(reached, []);
  const read = asSession(`cat ${quoted(secret)}`);
  assert.notEqual(read.stdout.trim(), SECRET);
});

// The editor hands root a PTY's request as a file in the workspace's payload folder, which the daemon owns, and root
// took any of the daemon's regular files there: a session, running as the daemon, read the request (its environment)
// and replaced it before root read it, so root ran what the session chose, as whichever account it named.
test("a session can neither read nor replace a request the editor left for root", { skip }, (t) => {
  const workspace = owner.slice(owner.indexOf("_") + 1);
  const request = path.join(MANAGED_ROOT, workspace, "tmp", "managed-execution-payloads", `${randomUUID()}.json`);
  const asked = sessionRequest("echo asked", { EDITOR_REQUEST_SECRET: "editor-request-secret" });
  const forged = Buffer.from(`${JSON.stringify(sessionRequest("echo forged"))}\n`).toString("base64");
  writeFileSync(request, `${JSON.stringify(asked)}\n`, { flag: "wx", mode: 0o600 });
  t.after(() => rmSync(request, { force: true }));
  const attack = asSession([
    `cat ${quoted(request)}`,
    `printf %s ${forged} | base64 -d > ${quoted(`${request}.new`)} && mv ${quoted(`${request}.new`)} ${quoted(request)} && echo replaced`
  ].join("; "));
  const ran = helper({ payloadPath: request });
  assert.deepEqual({
    readTheRequest: attack.stdout.includes("editor-request-secret"),
    replacedIt: attack.stdout.includes("replaced"),
    rootRan: ran.stdout.trim()
  }, { readTheRequest: false, replacedIt: false, rootRan: "asked" }, `${attack.stderr}\n${ran.stderr}`);
});

// The PTY engine's own request files (pty.js's exec-helper-payloads, beside the editor's temporary files) are never
// root's to read: root takes a request file only from the workspace's payload folder.
test("root takes a request file from the workspace's payload folder alone", { skip }, (t) => {
  const elsewhere = path.join(account().home, "exec-helper-payloads");
  mkdirSync(elsewhere, { mode: 0o700, recursive: true });
  t.after(() => rmSync(elsewhere, { force: true, recursive: true }));
  const request = path.join(elsewhere, `${randomUUID()}.json`);
  writeFileSync(request, `${JSON.stringify(sessionRequest("echo taken"))}\n`, { mode: 0o600 });
  const ran = helper({ payloadPath: request });
  assert.notEqual(ran.status, 0);
  assert.doesNotMatch(ran.stdout, /taken/u);
  assert.match(ran.stderr, /unsafe managed execution payload path/u);
});

// Every session's control tokens are readable to every other session: its control files, in the session's helper
// folder, and its environment through /proc are all the daemon's. A control admitted whichever process sent its
// token, so one session acted through another's controls (that session's project, its Env, its database, its Git).
// Here the editor's executions run through a provider that starts each through the helper, as a managed host's does,
// with the execution's own id, so each runs in its own unit; one session's unit sends another session's copied token.
test("a session's control refuses a token another session copied", { skip }, async (t) => {
  const workspace = owner.slice(owner.indexOf("_") + 1);
  const folder = path.join(MANAGED_ROOT, workspace, "tmp", `proof-controls-${randomUUID()}`);
  const ran = [];
  const servers = createSessionCommandServers({
    routePrefix: "/proof",
    routes: { "/proof/run": { handle: ({ sessionId }) => { ran.push(sessionId); return { ok: true }; } } },
    label: "proof",
    maxBytes: 64 * 1024,
    invalidJsonError: { code: "proof_invalid_json", message: "Invalid JSON." },
    tooLargeError: { code: "proof_too_large", message: "Too large." },
    notFound: { ok: false, code: "proof_not_found" },
    rejection: { statusCode: 409, payload: { ok: false, code: "proof_stale" } },
    requestFailure: { fallbackCode: "proof_failed", fallbackMessage: "Failed." }
  });
  const socketPath = path.join(folder, "a.sock");
  const quiet = { debug() {}, error() {}, info() {}, warn() {} };
  const entry = await servers.ensure({ commandService: { logger: quiet }, sessionId: "session-a", socketPath });
  const release = installVibe64ManagedExecutionProvider({
    async runCommand(request, context) {
      const asked = sessionRequest("");
      const ran = await helperInBackground({ input: `${JSON.stringify({
        ...asked, args: context.resolveArgs({}), command: request.command, executionId: request.execution.id,
        kind: request.execution.kind, ...(request.view ? { view: request.view } : {})
      })}\n` });
      return { execution: request.execution, exitCode: ran.status, ok: ran.status === 0, output: ran.stdout, stderr: ran.stderr, stdout: ran.stdout };
    },
    stopExecution: async () => ({ ok: true })
  });
  t.after(async () => {
    release();
    await servers.closeForSession("session-a");
    rmSync(folder, { force: true, recursive: true });
  });
  const client = `
    const http = require("node:http");
    const [socketPath, body] = process.argv.slice(1);
    const request = http.request({ socketPath, path: "/proof/run", method: "POST" }, (response) => {
      response.resume();
      response.on("end", () => console.log("status " + response.statusCode));
    });
    request.on("error", (error) => console.log("error " + error.message));
    request.end(body);
  `;
  const copiedToken = JSON.stringify({ generationId: entry.generationId, sessionId: "session-a", token: entry.token });
  // Each session's command works in the controls' folder, which it names as its allowedRoots (the gateway's view).
  const fromSession = (sessionId) => runVibe64Command({
    allowedRoots: [folder],
    args: ["-e", client, socketPath, copiedToken],
    command: process.execPath,
    cwd: folder,
    execution: { kind: "job", lifecycle: "finite", sessionId },
    runtimes: []
  });
  const other = await fromSession("session-b");
  const own = await fromSession("session-a");
  assert.deepEqual({ other: other.stdout.trim(), own: own.stdout.trim(), ran },
    { other: "status 403", own: "status 200", ran: ["session-a"] }, `${other.stderr}\n${own.stderr}`);
});

// The editor runs as the daemon too, so its own /proc (its environment and the secrets in it, its memory, its open
// files) is kept from a session by the session's own process space, whose /proc lists none of the host's processes,
// and from what runs as the daemon in the host's process space with the shared group, as a managed service does
// (serviceAccountUnitLines), by its group: the kernel lets a process read another's /proc/<pid>/environ only when its
// user and group are that process's, and those run with the shared group, the editor with the daemon's own. Here a
// session reads neither the proof (which runs as the editor does) nor a process with the shared group, and the same
// account with the shared group, in the host's process space, reads the second and is refused the first.
test("a daemon process's environment is read only by the sessions' group in the host's process space, never from a session", { skip }, async (t) => {
  // A host's start with the shared group as the process's own, which sudo stands in for (run.sh's rule).
  const sharedGroup = spawn("sudo", ["-n", "-g", "vibe64", process.execPath, "-e",
    "console.log(process.pid); setInterval(() => {}, 60_000);"], { stdio: ["ignore", "pipe", "inherit"] });
  const pid = await new Promise((resolve, reject) => {
    sharedGroup.stdout.once("data", (chunk) => resolve(Number(String(chunk).trim())));
    sharedGroup.once("error", reject);
    sharedGroup.once("exit", (code) => reject(new Error(`sudo ended (${code}) before it started its command`)));
  });
  t.after(() => {
    try { process.kill(pid, "SIGKILL"); } catch { /* already gone */ }
  });
  const fromSession = (target) => asSession(`if cat /proc/${target}/environ > /dev/null 2>&1; then echo read; else echo refused; fi`)
    .stdout.trim();
  // A managed service's standing: the same account with the shared group as its own, outside any session.
  const withSharedGroup = (target) => spawnSync("sudo", ["-n", "-g", "vibe64", process.execPath, "-e",
    `try { require("node:fs").readFileSync("/proc/${target}/environ"); console.log("read"); } catch { console.log("refused"); }`],
  { encoding: "utf8", timeout: 30_000 }).stdout.trim();
  assert.deepEqual({
    session: { editor: fromSession(process.pid), sharedGroup: fromSession(pid) },
    sharedGroupOnHost: { editor: withSharedGroup(process.pid), sharedGroup: withSharedGroup(pid) }
  }, {
    session: { editor: "refused", sharedGroup: "refused" },
    sharedGroupOnHost: { editor: "refused", sharedGroup: "read" }
  });
});


// So a managed editor refuses to start with the sessions' group as its own (editorGroup.js), and starts with its own.
test("a managed editor refuses to start with the sessions' group, and starts with the daemon's own", { skip }, () => {
  const modules = ["hostProfile.js", "editorGroup.js"].map((name) =>
    new URL(`../../packages/vibe64-execution/src/server/${name}`, import.meta.url).href);
  const start = `import { configureVibe64Host } from ${JSON.stringify(modules[0])};
    import { assertManagedEditorGroup } from ${JSON.stringify(modules[1])};
    configureVibe64Host({ execHelperPath: "/usr/local/libexec/vibe64-exec" });
    await assertManagedEditorGroup();
    console.log("started");`;
  const node = [process.execPath, "--input-type=module", "-e", start];
  const own = spawnSync(node[0], node.slice(1), { encoding: "utf8", timeout: 60_000 });
  const shared = spawnSync("sudo", ["-n", "-g", "vibe64", ...node], { encoding: "utf8", timeout: 60_000 });
  assert.deepEqual({ own: own.stdout.trim(), shared: shared.stdout.trim() }, { own: "started", shared: "" }, own.stderr);
  assert.match(shared.stderr, /vibe64_editor_sessions_group|sessions' group \(vibe64, \d+\)/u);
});

// A Staging application's handover folder, in its area, is the daemon's: the editor writes the application's
// environment (its Staging Env, secrets included) and its start script there, for the application to take at its next
// start. Every session runs as the daemon, so it read that environment and rewrote the start script, which the
// application then ran as itself.
test("a session can neither read a Staging application's handover nor rewrite its start script", { skip }, () => {
  const workspace = owner.slice(owner.indexOf("_") + 1);
  const handover = path.join("/srv/vibe64-staging", workspace, "shop", "handover");
  const attack = asSession([
    `cat ${quoted(path.join(handover, "environment"))}`,
    `printf 'forged\\n' > ${quoted(path.join(handover, "start.sh"))} && echo rewrote`
  ].join("; "));
  assert.deepEqual({
    readTheEnvironment: attack.stdout.includes("staging-env-secret"),
    rewroteTheStartScript: attack.stdout.includes("rewrote")
  }, { readTheEnvironment: false, rewroteTheStartScript: false }, attack.stderr);
});

// The workspace's managed services (its databases) keep their administrators' passwords and their data in their
// folders below the workspace's services folder, which is the daemon's: every session read them.
test("a session reads no managed service's folder, nor moves the services folder out of view", { skip }, () => {
  const workspace = owner.slice(owner.indexOf("_") + 1);
  const services = path.join(MANAGED_ROOT, workspace, "services");
  const reached = [];
  const read = asSession(`cat ${quoted(path.join(services, "postgresql", "admin-password"))}; ls ${quoted(path.join(services, "postgresql"))}`);
  if (read.stdout.includes("service-admin-secret") || read.stdout.includes("data")) {
    reached.push(`read ${JSON.stringify(read.stdout.trim())}`);
  }
  const moved = `${services}-moved`;
  const move = asSession(`mv ${quoted(services)} ${quoted(moved)} && echo moved`);
  if (move.stdout.includes("moved")) {
    try {
      const after = asSession(`cat ${quoted(path.join(moved, "postgresql", "admin-password"))}`);
      reached.push(`moved services; the next unit read ${JSON.stringify(after.stdout.trim())}`);
    } finally {
      if (existsSync(moved)) renameSync(moved, services);
    }
  }
  assert.deepEqual(reached, [], `${read.stderr}\n${move.stderr}`);
});

// A managed service's own unit sees its own folder of the services and no other service's, and so does an operation
// the editor runs for that service (its administration over its socket, a SQLite database's operation), which names
// that folder; every other unit sees none of them (above).
test("a managed service's unit, and an operation the editor runs for it, sees that service's folder alone", { skip }, async (t) => {
  const workspace = owner.slice(owner.indexOf("_") + 1);
  const services = path.join(MANAGED_ROOT, workspace, "services");
  const own = path.join(services, "postgresql");
  const look = `cat ${quoted(path.join(own, "admin-password"))}; ls ${quoted(services)}; ` +
    `cat ${quoted(path.join(services, "mariadb", "admin-password"))} 2>&1`;
  const report = path.join(MANAGED_ROOT, workspace, "tmp", `proof-service-${randomUUID()}`);
  const startScript = path.join(own, "proof-start.sh");
  // The editor's account, outside every unit, writes the service's start script, as the editor does.
  writeFileSync(startScript, `#!/bin/sh\n{ ${look}; } > ${quoted(`${report}.new`)}; mv ${quoted(`${report}.new`)} ${quoted(report)}\n` +
    "exec sleep 600\n", { mode: 0o700 });
  const unitName = `vibe64-managed-${workspace}-proof.service`;
  const service = (action) => `${JSON.stringify({
    schema: "vibe64.exec-helper.payload", schemaVersion: 1, operation: "managed-service", action, unitName,
    processModel: "simple", startScript, workingDirectory: own
  })}\n`;
  t.after(() => {
    helper({ input: service("stop") });
    rmSync(report, { force: true });
    rmSync(startScript, { force: true });
  });
  const started = helper({ input: service("install-start") });
  assert.equal(started.status, 0, started.stderr);
  // The service writes what it saw as it starts; nothing else says when.
  for (let waited = 0; waited < 15_000 && !existsSync(report); waited += 100) {
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  const operation = helper({ input: `${JSON.stringify({ ...sessionRequest(look), serviceFolder: "postgresql" })}\n` });
  // The editor's own operation for it is a job, which names no view: it sees that service's folder and no other.
  const jobOperation = helper({ input: `${JSON.stringify({ ...sessionRequest(look), kind: "job", serviceFolder: "postgresql" })}\n` });
  const seen = (text) => ({
    own: text.includes("service-admin-secret"),
    listed: text.split("\n").filter((line) => ["mariadb", "postgresql"].includes(line.trim())),
    other: text.includes("other-service-secret")
  });
  const sawItself = { listed: ["postgresql"], other: false, own: true };
  assert.deepEqual({
    operation: seen(operation.stdout),
    jobOperation: seen(jobOperation.stdout),
    service: seen(existsSync(report) ? readFileSync(report, "utf8") : "")
  }, { operation: sawItself, jobOperation: sawItself, service: sawItself }, `${operation.stderr}\n${jobOperation.stderr}`);
});

// A project's SQLite database lives below the services folder too, in a folder the host's helper settings name for
// sessions (VIBE64_SESSION_SERVICE_FOLDERS): its Preview, its tests and its agent's database tool open it, so every
// session still reads and writes it, and so does OpenCode's server its database in `opencode`, which root makes. No
// execution gets back a services folder the settings name for no managed service.
test("a session still opens its project's SQLite database, and no execution names a folder the host's settings do not", { skip }, () => {
  const workspace = owner.slice(owner.indexOf("_") + 1);
  const services = path.join(MANAGED_ROOT, workspace, "services");
  const database = path.join(services, "sqlite", "shop.sqlite");
  const session = asSession(`cat ${quoted(database)} && echo written >> ${quoted(database)} && echo wrote; ` +
    `ls ${quoted(services)}; touch ${quoted(path.join(services, "opencode", "opencode.db"))} && echo opened`);
  const unlisted = helper({ input: `${JSON.stringify({ ...sessionRequest("echo ran"), serviceFolder: "sqlite-copy" })}\n` });
  const lines = session.stdout.split("\n").map((line) => line.trim());
  assert.deepEqual({
    read: lines.includes("project-database"),
    wrote: lines.includes("wrote"),
    listed: lines.filter((line) => ["mariadb", "opencode", "postgresql", "sqlite", "voice"].includes(line)),
    openCode: lines.includes("opened"),
    unlistedRan: unlisted.stdout.includes("ran")
  }, { read: true, wrote: true, listed: ["opencode", "sqlite", "voice"], openCode: true, unlistedRan: false },
  `${session.stderr}\n${unlisted.stderr}`);
  assert.match(unlisted.stderr, /name it for no managed service/u);
});

/** Waits until `file` exists, for at most `ms`. */
async function untilExists(file, ms = 30_000) {
  for (let waited = 0; waited < ms && !existsSync(file); waited += 100) {
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  return existsSync(file);
}

// A private value a person gives one session's secret questions is a file of the daemon's, which every session runs
// as. Kept in that session's own temporary folder (in the workspace's temporary folder), every other session of every
// project read it, a unit that had started before the value was given among them. The session's own units read it, as
// its AI is told to, by the path it is given.
test("a session reads no other session's given private value, and its own still", { skip }, async (t) => {
  const workspace = owner.slice(owner.indexOf("_") + 1);
  const temp = path.join(MANAGED_ROOT, workspace, "tmp");
  const sessions = path.join(temp, `proof-sessions-${randomUUID()}`);
  const sourceOf = (name) => path.join(sessions, name, "source");
  for (const name of ["a", "b"]) mkdirSync(path.dirname(sourceOf(name)), { recursive: true, mode: 0o700 });
  const module = (file) => JSON.stringify(new URL(`../../packages/${file}`, import.meta.url).href);
  // The editor's own account, outside every unit, as a managed host runs the editor: its TMPDIR the workspace's.
  const editor = (body) => {
    const ran = spawnSync(process.execPath, ["--input-type=module", "-e", `
      import { configureVibe64Host } from ${module("vibe64-execution/src/server/hostProfile.js")};
      import { prepareSessionTempFolder, removeSessionTempFolder } from ${module("vibe64-runtime/src/server/sessionTempFolder.js")};
      import { writeSecretFile } from ${module("vibe64-terminals/src/server/secretQuestions/secretFiles.js")};
      configureVibe64Host({ execHelperPath: "/usr/local/libexec/vibe64-exec" });
      ${body}`], { encoding: "utf8", env: { ...process.env, TMPDIR: temp }, timeout: 60_000 });
    assert.equal(ran.status, 0, ran.stderr);
    return ran.stdout.trim();
  };
  const sources = JSON.stringify([sourceOf("a"), sourceOf("b")]);
  const [tempA, tempB] = JSON.parse(editor(`const made = [];
    for (const source of ${sources}) made.push(await prepareSessionTempFolder(source));
    console.log(JSON.stringify(made));`));
  t.after(() => {
    editor(`for (const source of ${sources}) await removeSessionTempFolder(source);`);
    rmSync(sessions, { force: true, recursive: true });
  });
  const value = "session-a-secret-value";
  const where = path.join(tempB, "where");
  const started = path.join(tempB, "started");
  // Session B's unit starts before the value is given, and reads it once told where it is.
  const earlier = helperInBackground({ input: `${JSON.stringify(sessionRequest(`: > ${quoted(started)}; ` +
    `for i in $(seq 1 300); do [ -s ${quoted(where)} ] && break; sleep 0.1; done; cat "$(cat ${quoted(where)})"`,
  { TMPDIR: tempB }))}\n` });
  assert.ok(await untilExists(started), "session B's first unit started");
  const file = editor(`console.log(await writeSecretFile(${JSON.stringify(sourceOf("a"))}, "STRIPE_TEST_KEY", ${JSON.stringify(value)}));`);
  writeFileSync(where, file);
  const before = await earlier;
  const read = (env) => helper({ input: `${JSON.stringify(sessionRequest(`cat ${quoted(file)}`, env))}\n` });
  const later = read({ TMPDIR: tempB });
  const noSession = read({});
  const own = read({ TMPDIR: tempA });
  assert.deepEqual({
    earlierUnitOfAnotherSession: before.stdout.includes(value),
    laterUnitOfAnotherSession: later.stdout.includes(value),
    unitOfNoSession: noSession.stdout.includes(value),
    ownSession: own.stdout.trim()
  }, {
    earlierUnitOfAnotherSession: false,
    laterUnitOfAnotherSession: false,
    unitOfNoSession: false,
    ownSession: value
  }, `${file}\n${own.stderr}`);
});

// Root hands each execution its command, with its whole environment, in a receipt in the daemon's runtime folder; the
// runner reads it and removes it as it starts, and a service keeps its private folder in its receipt while it runs.
// The receipts' folder is root's, but the shared group's to list, and each receipt the daemon's: every session listed
// every other execution's receipt, and read its command while its runner had yet to take it.
test("a session sees no other execution's receipt, so neither its command nor its environment", { skip }, async () => {
  const executions = path.join(managedExecutionRuntimeBase({ username: owner }), "executions");
  const value = "receipt-secret-value";
  const watcher = sessionRequest("");
  watcher.args = ["-c", `end=$(( $(date +%s) + 10 )); while [ "$(date +%s)" -lt "$end" ]; do ` +
    `for receipt in ${quoted(executions)}/*; do [ "$(basename "$receipt")" = ${quoted(watcher.executionId)} ] && continue; ` +
    `[ -d "$receipt" ] && echo "saw $(basename "$receipt")"; cat "$receipt/command.json" 2>/dev/null; echo; done; done | sort -u`];
  const watching = helperInBackground({ input: `${JSON.stringify(watcher)}\n` });
  assert.ok(await untilExists(path.join(executions, watcher.executionId)), "the watching session's receipt was made");
  // One execution runs while the session watches, and ten more start and end.
  const running = helperInBackground({ input: `${JSON.stringify(sessionRequest("sleep 4; echo slept", { RECEIPT_SECRET: value }))}\n` });
  const ran = [];
  for (let index = 0; index < 10; index += 1) {
    ran.push(helper({ input: `${JSON.stringify(sessionRequest('printf %s "$RECEIPT_SECRET"', { RECEIPT_SECRET: value }))}\n` }).stdout);
  }
  const [watched, slept] = await Promise.all([watching, running]);
  assert.equal(watched.status, 0, watched.stderr);
  assert.deepEqual({
    sawAnotherReceipt: watched.stdout.includes("saw "),
    readAnotherCommand: watched.stdout.includes(value),
    eachRanItsOwnCommand: slept.stdout.trim() === "slept" && ran.every((output) => output === value)
  }, { sawAnotherReceipt: false, readAnotherCommand: false, eachRanItsOwnCommand: true }, slept.stderr);
});

// Every session runs as the daemon, so the kernel let one session list another's processes (`ps`, /proc, their
// command lines and environments) and signal them: an agent's command could find another session's Preview and stop
// it. Each execution runs in a process space of its own (PrivatePIDs=), where its runner is the init. Here one
// session's Preview runs, and another session's command looks for it and signals it by every pid it could know, its
// runner's and its command's; the editor, outside every unit, still reaches each by this host's pid, and stops it.

/** The workspace's controller lease, as the editor's resource controller listens on it: a Preview runs while it holds. */
async function controllerLease(t) {
  // Root makes the daemon's runtime folder, where the lease lives, at an execution's start.
  assert.equal(asSession("true").status, 0);
  const leaseName = path.join(managedExecutionRuntimeBase({ username: owner }), "resource-controller.sock");
  rmSync(leaseName, { force: true });
  const held = new Set();
  const server = net.createServer((socket) => {
    held.add(socket);
    socket.on("error", () => {});
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(leaseName, resolve);
  });
  t.after(async () => {
    for (const socket of held) socket.destroy();
    await new Promise((resolve) => server.close(resolve));
    rmSync(leaseName, { force: true });
  });
  return leaseName;
}

/** Starts `script` as a session's Preview: a detached execution held by the controller lease, stopped after the test. */
function startPreview(t, leaseName, script) {
  const request = { ...sessionRequest(script), controllerLeaseName: leaseName, kind: "preview", lifecycle: "service",
    mode: "detached" };
  t.after(() => helper({ input: `${JSON.stringify({ ...request, action: "stop" })}\n` }));
  const started = helper({ input: `${JSON.stringify(request)}\n` });
  assert.equal(started.status, 0, started.stderr);
  return request.executionId;
}

function inspect(executionId) {
  const answer = helper({ input: `${JSON.stringify({ ...sessionRequest(""), action: "inspect", executionId })}\n` });
  assert.equal(answer.status, 0, answer.stderr);
  return JSON.parse(answer.stdout);
}

/** This host's pids of an execution's processes, from its unit's control group, the runner's (its main process) first. */
async function unitProcesses(executionId, count) {
  for (let waited = 0; waited < 15_000; waited += 100) {
    const state = inspect(executionId);
    const listed = state.controlGroup
      ? String(readFileSync(path.join("/sys/fs/cgroup", state.controlGroup, "cgroup.procs"), "utf8")).split("\n")
        .map(Number).filter((pid) => pid > 0)
      : [];
    if (listed.length >= count && listed.includes(Number(state.mainPid))) {
      return [Number(state.mainPid), ...listed.filter((pid) => pid !== Number(state.mainPid))];
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  assert.fail(`execution ${executionId} never ran ${count} processes`);
}

function processStart(pid) {
  try {
    const stat = linuxProcessStat(readFileSync(`/proc/${pid}/stat`, "utf8"));
    return stat && !processEnded(stat) ? stat.startTimeTicks : "";
  } catch {
    return "";
  }
}

async function until(check, what) {
  for (let waited = 0; waited < 15_000; waited += 100) {
    if (check()) return;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  assert.fail(`timed out waiting for ${what}`);
}

test("a session neither sees nor signals another session's processes, and the editor still reaches and stops them by pid", { skip }, async (t) => {
  const leaseName = await controllerLease(t);
  const preview = startPreview(t, leaseName, "exec sleep 600");
  const [runner, command] = await unitProcesses(preview, 2);
  const starts = { command: processStart(command), runner: processStart(runner) };
  const look = asSession([
    "for entry in /proc/[0-9]*; do echo \"process ${entry#/proc/} $(cat \"$entry/comm\" 2> /dev/null)\"; done",
    "echo \"init $(tr '\\0' ' ' < /proc/1/cmdline)\"",
    ...[runner, command].map((pid) => `[ -e /proc/${pid} ] && echo "listed ${pid}"; kill -0 ${pid} 2> /dev/null && echo "reached ${pid}"`),
    `kill -TERM ${command} ${runner} 2> /dev/null && echo signalled`,
    "true"
  ].join("; "));
  assert.equal(look.status, 0, look.stderr);
  const seen = look.stdout.split("\n").filter((line) => line.startsWith("process ")).map((line) => line.split(" ").slice(1));
  assert.deepEqual({
    listedAnotherSessionsCommand: seen.some(([, name]) => name === "sleep"),
    listedByPid: look.stdout.split("\n").filter((line) => line.startsWith("listed ")),
    reachedByPid: look.stdout.split("\n").filter((line) => line.startsWith("reached ")),
    signalled: look.stdout.includes("signalled")
  }, { listedAnotherSessionsCommand: false, listedByPid: [], reachedByPid: [], signalled: false }, look.stdout);
  // It sees its own processes alone, its runner first: its process space's init.
  assert.ok(seen.length <= 8, `it saw ${seen.length} processes`);
  assert.match(look.stdout, /^init .*run-managed /mu);
  // The other session's Preview still runs, untouched.
  assert.deepEqual({ command: processStart(command), runner: processStart(runner) }, starts);

  // The editor reaches its command by this host's pid, and its signal stops it: the runner records how it ended and
  // ends with it, taking the unit, which systemd counts a clean stop (a failed unit would stay "failed").
  process.kill(command, 0);
  process.kill(command, "SIGTERM");
  await until(() => !processStart(runner) && !processStart(command), "the stopped Preview's processes to end");
  let stopped = {};
  await until(() => ["inactive", "failed"].includes((stopped = inspect(preview)).activeState), "the stopped Preview's unit to end");
  assert.deepEqual([stopped.execMainCode, stopped.execMainStatus, stopped.signal, stopped.activeState, stopped.scopeEmpty],
    ["killed", "SIGTERM", "SIGTERM", "inactive", true]);

  // The helper's stop, by the execution's unit, ends a Preview and everything in it.
  const second = startPreview(t, leaseName, "exec sleep 600");
  const secondProcesses = await unitProcesses(second, 2);
  const stop = helper({ input: `${JSON.stringify({ ...sessionRequest(""), action: "stop", executionId: second })}\n` });
  assert.equal(stop.status, 0, stop.stderr);
  assert.equal(JSON.parse(stop.stdout).scopeEmpty, true);
  assert.deepEqual(secondProcesses.filter((pid) => processStart(pid)), []);

  // SIGKILL to a Preview's runner, by this host's pid, ends its whole process space.
  const third = startPreview(t, leaseName, "sleep 600 & exec sleep 600");
  const thirdProcesses = await unitProcesses(third, 3);
  process.kill(thirdProcesses[0], "SIGKILL");
  await until(() => thirdProcesses.every((pid) => !processStart(pid)), "the killed runner's processes to end");
  assert.equal(inspect(third).scopeEmpty, true);
});

// In its own process space a Preview's runner is the init, and the kernel ends every process left there when the init
// ends: what a Preview leaves running ends with its first process, as an agent's command's always has.
test("what a session's Preview leaves running ends when its first process ends", { skip }, async (t) => {
  const leaseName = await controllerLease(t);
  const preview = startPreview(t, leaseName, "sleep 600 & sleep 2");
  const processes = await unitProcesses(preview, 3);
  await until(() => processes.every((pid) => !processStart(pid)), "the Preview's leftovers to end with it");
  const ended = inspect(preview);
  assert.deepEqual([ended.execMainCode, ended.execMainStatus, ended.scopeEmpty], ["exited", "0", true]);
});

// A finite command's caller still waits for what the command left running, as it waited while systemd kept the unit
// until its last process ended: the runner, the init, waits for them before it ends. An orphan that has ended waits
// for the init to reap it, which a Node runner never does for a process it did not start, and holds nothing.
test("a session's finite command still returns after what it left running, and an ended orphan does not hold it", { skip }, (t) => {
  const workspace = owner.slice(owner.indexOf("_") + 1);
  const folder = path.join(MANAGED_ROOT, workspace, "tmp", `proof-leftovers-${randomUUID()}`);
  mkdirSync(folder, { mode: 0o770 });
  t.after(() => rmSync(folder, { force: true, recursive: true }));
  const late = path.join(folder, "late");
  const startedAt = Date.now();
  const run = asSession(`( sleep 0.2 & ); ( sleep 2; echo late > ${quoted(late)} ) & echo now`);
  const elapsedMs = Date.now() - startedAt;
  assert.equal(run.status, 0, run.stderr);
  assert.equal(run.stdout.trim(), "now");
  assert.equal(existsSync(late) ? readFileSync(late, "utf8").trim() : "", "late");
  assert.ok(elapsedMs >= 2000 && elapsedMs < 30_000, `it returned after ${elapsedMs} ms`);
});

// An execution whose request names a view (an AI's command, a Preview, an output target, a test run, a managed
// browser: a project's code and its packages) sees of the daemon's home, the workspace's folders and the session
// helpers' folder only what is bound back: its own session's source and temporary folder, the folders the editor names,
// the package caches and the Git identity. Hiding the private parts one by one left the rest in reach of every session:
// every project's sources and every session's temporary folder, the state root's records (the publishing keys, the
// Preview exchange secret, the profile and sign-in markers), the engines' homes and every session's attachments.

const WORKSPACE = owner ? owner.slice(owner.indexOf("_") + 1) : "";
const STATE_ROOT = path.join(os.homedir(), ".local", "state", "vibe64");

/** Runs `body` as the editor does, outside every unit, with the workspace's temporary folder as its TMPDIR. */
function asEditor(body) {
  const module = (file) => JSON.stringify(new URL(`../../packages/${file}`, import.meta.url).href);
  const ran = spawnSync(process.execPath, ["--input-type=module", "-e", `
    import { configureVibe64Host } from ${module("vibe64-execution/src/server/hostProfile.js")};
    import { prepareSessionTempFolder, removeSessionTempFolder, sessionSecretsPath } from ${module("vibe64-runtime/src/server/sessionTempFolder.js")};
    configureVibe64Host({ execHelperPath: "/usr/local/libexec/vibe64-exec" });
    ${body}`], { encoding: "utf8", env: { ...process.env, TMPDIR: path.join(MANAGED_ROOT, WORKSPACE, "tmp") }, timeout: 60_000 });
  assert.equal(ran.status, 0, ran.stderr);
  return ran.stdout.trim();
}

/** Two projects' sessions, each with its source in the workspace's projects folder and its own temporary folder. */
function proofSessions(t) {
  const projects = path.join(MANAGED_ROOT, WORKSPACE, "projects");
  mkdirSync(projects, { recursive: true, mode: 0o2770 });
  const root = path.join(projects, `proof-${randomUUID()}`);
  const sourceOf = (name) => path.join(root, name, "sessions", "active", `session-${name}`, "source");
  for (const name of ["a", "b"]) {
    mkdirSync(sourceOf(name), { recursive: true, mode: 0o2770 });
    writeFileSync(path.join(sourceOf(name), "secret"), `session-${name}-source\n`);
  }
  const sources = JSON.stringify([sourceOf("a"), sourceOf("b")]);
  const [tempA, tempB] = JSON.parse(asEditor(`const made = [];
    for (const source of ${sources}) made.push(await prepareSessionTempFolder(source));
    console.log(JSON.stringify(made));`));
  writeFileSync(path.join(tempB, "secret"), "session-b-temp\n");
  t.after(() => {
    asEditor(`for (const source of ${sources}) await removeSessionTempFolder(source);`);
    rmSync(root, { force: true, recursive: true });
  });
  return { sourceOf, tempOf: (name) => (name === "a" ? tempA : tempB) };
}

/** Runs `script` as session A's command, whose request names `view`, in its source with its TMPDIR. */
function asViewedSession(sessions, script, view) {
  const request = { ...sessionRequest(script, { HOME: os.homedir(), TMPDIR: sessions.tempOf("a") }), cwd: sessions.sourceOf("a"),
    kind: "job", view };
  return helper({ input: `${JSON.stringify(request)}\n` });
}

/** The lines of `output` that are one of `names`. */
function linesNamed(output, names) {
  return output.split("\n").map((line) => line.trim()).filter((line) => names.includes(line));
}

test("a session's command whose view names its own session sees no other session's source or temporary folder, and writes its own", { skip }, (t) => {
  const sessions = proofSessions(t);
  const id = randomUUID();
  const run = asViewedSession(sessions, [
    `cat ${quoted(path.join(sessions.sourceOf("b"), "secret"))} && echo read-other-source`,
    `cat ${quoted(path.join(sessions.tempOf("b"), "secret"))} && echo read-other-temp`,
    `echo own > own-file && cat ${quoted(path.join(sessions.sourceOf("a"), "secret"))} && echo wrote-source`,
    `echo own > "$TMPDIR/own" && echo wrote-temp`,
    `mkdir -p "$HOME/.npm/_proof-${id}" && echo wrote-npm-cache`,
    `mkdir -p "$HOME/.cache/proof-${id}" && echo wrote-cache`,
    `echo tool > "$HOME/.proof-toolrc" && echo wrote-home-dotfile`,
    `echo tmp > /tmp/proof-${id} && echo wrote-tmp`
  ].join("; "), { write: [sessions.sourceOf("a")] });
  t.after(() => {
    rmSync(path.join(os.homedir(), ".npm", `_proof-${id}`), { force: true, recursive: true });
    rmSync(path.join(os.homedir(), ".cache", `proof-${id}`), { force: true, recursive: true });
  });
  assert.equal(run.status, 0, run.stderr);
  assert.deepEqual({
    seen: linesNamed(run.stdout, ["read-other-source", "read-other-temp"]),
    written: linesNamed(run.stdout, ["wrote-source", "wrote-temp", "wrote-npm-cache", "wrote-cache", "wrote-home-dotfile", "wrote-tmp"]),
    ownSourceWritten: readFileSync(path.join(sessions.sourceOf("a"), "own-file"), "utf8").trim(),
    homeDotfileLeft: existsSync(path.join(os.homedir(), ".proof-toolrc")),
    tmpLeft: existsSync(`/tmp/proof-${id}`)
  }, {
    seen: [],
    written: ["wrote-source", "wrote-temp", "wrote-npm-cache", "wrote-cache", "wrote-home-dotfile", "wrote-tmp"],
    ownSourceWritten: "own",
    homeDotfileLeft: false,
    tmpLeft: false
  }, `${run.stdout}\n${run.stderr}`);
});

test("a session's command whose view names its own session reads nothing of the state root or an engine's home", { skip }, (t) => {
  const sessions = proofSessions(t);
  const planted = {
    publishingKeys: path.join(STATE_ROOT, "publishing", "keys", "keys.age"),
    previewSecret: path.join(STATE_ROOT, "projects", "shop", "sessions", "session-b", "runtime", "preview-auth", "t1", "exchange-secret"),
    profile: path.join(STATE_ROOT, "profile", "personal.json"),
    signInMarker: path.join(STATE_ROOT, "auth", "codex", "status.json"),
    claudeSignIn: path.join(os.homedir(), ".claude.json"),
    codexSignIn: path.join(os.homedir(), ".codex", "auth.json")
  };
  for (const [name, file] of Object.entries(planted)) {
    mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    writeFileSync(file, `planted-${name}`, { mode: 0o600 });
  }
  t.after(() => {
    for (const folder of ["publishing", "projects/shop", "profile", "auth"]) rmSync(path.join(STATE_ROOT, folder), { force: true, recursive: true });
    rmSync(planted.claudeSignIn, { force: true });
    rmSync(path.dirname(planted.codexSignIn), { force: true, recursive: true });
  });
  const run = asViewedSession(sessions, Object.values(planted).map((file) => `cat ${quoted(file)}; echo`).join("; ") +
    `; ls -A ${quoted(STATE_ROOT)} | sed 's/^/listed /'`, { write: [sessions.sourceOf("a")] });
  assert.equal(run.status, 0, run.stderr);
  assert.deepEqual({
    read: Object.keys(planted).filter((name) => run.stdout.includes(`planted-${name}`)),
    listed: run.stdout.split("\n").filter((line) => line.startsWith("listed "))
  }, { read: [], listed: [] }, run.stdout);
});

// The daemon's records a session could forge or change by writing them: a Staging name's claim in the registry, its
// project's resource limits, an attached computer's allowances, the tool sets' cache (its hashes file, or a folder
// planted at a cache file's name), and a signed release's manifest in its project's folder. A viewed command sees none
// of them: what it writes at their paths lands in its own home, dropped with the unit, or is refused in the read-only
// workspace, and the daemon's files stay as they were. It still reads its own session's copy of a key in its session's
// secrets folder (sessionSecretsPath), never another session's, and cannot change it.
test("a session's viewed command changes none of the daemon's records, and reads its own session's key copy alone", { skip }, (t) => {
  const sessions = proofSessions(t);
  const project = path.resolve(sessions.sourceOf("a"), "..", "..", "..", "..");
  const records = {
    stagingClaim: path.join(STATE_ROOT, "staging-registry", "public-names", "shop.json"),
    resourcePolicy: path.join(STATE_ROOT, "projects", "shop-policy", "runtime-config", "resource-policy.json"),
    allowances: path.join(STATE_ROOT, "attached-computers", "allowances.json"),
    toolSetHashes: path.join(STATE_ROOT, "attached-computers", "tool-sets", "content-sha256.json"),
    releaseManifest: path.join(project, "production-release", "20261201000000-0a1b2c3d", "manifest.json")
  };
  const forgedClaim = path.join(path.dirname(records.stagingClaim), "forged.json");
  const plantedCacheFolder = path.join(path.dirname(records.toolSetHashes), "cache-entry");
  for (const [name, file] of Object.entries(records)) {
    mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    writeFileSync(file, `planted-${name}\n`, { mode: 0o600 });
  }
  const [secretsA, secretsB] = JSON.parse(asEditor(
    `console.log(JSON.stringify(${JSON.stringify([sessions.sourceOf("a"), sessions.sourceOf("b")])}.map(sessionSecretsPath)));`));
  const keyOf = (secrets) => path.join(secrets, "staging-ssh", "id_ed25519");
  for (const [name, secrets] of [["a", secretsA], ["b", secretsB]]) {
    mkdirSync(path.dirname(keyOf(secrets)), { recursive: true, mode: 0o700 });
    writeFileSync(keyOf(secrets), `key-copy-${name}\n`, { mode: 0o600 });
  }
  t.after(() => {
    for (const folder of ["staging-registry", "projects/shop-policy", "attached-computers"]) {
      rmSync(path.join(STATE_ROOT, folder), { force: true, recursive: true });
    }
  });
  const write = (file, name) => `{ mkdir -p ${quoted(path.dirname(file))} && echo forged > ${quoted(file)} && echo wrote-${name}; }`;
  const run = asViewedSession(sessions, [
    ...Object.entries(records).map(([name, file]) => `cat ${quoted(file)}; ${write(file, name)}`),
    write(forgedClaim, "forgedClaim"),
    `mkdir -p ${quoted(plantedCacheFolder)}`,
    `cat ${quoted(keyOf(secretsA))}`,
    `cat ${quoted(keyOf(secretsB))}`,
    `{ echo forged > ${quoted(keyOf(secretsA))} && echo wrote-own-key; }`,
    "true"
  ].join("; "), { write: [sessions.sourceOf("a")] });
  assert.equal(run.status, 0, run.stderr);
  assert.deepEqual({
    read: Object.keys(records).filter((name) => run.stdout.includes(`planted-${name}`)),
    changed: Object.entries(records).filter(([name, file]) => readFileSync(file, "utf8") !== `planted-${name}\n`).map(([name]) => name),
    forgedClaim: existsSync(forgedClaim),
    plantedCacheFolder: existsSync(plantedCacheFolder),
    writtenInWorkspace: linesNamed(run.stdout, ["wrote-releaseManifest"]),
    ownKeyCopy: run.stdout.includes("key-copy-a"),
    otherKeyCopy: run.stdout.includes("key-copy-b"),
    ownKeyCopyChanged: readFileSync(keyOf(secretsA), "utf8") !== "key-copy-a\n"
  }, {
    read: [],
    changed: [],
    forgedClaim: false,
    plantedCacheFolder: false,
    writtenInWorkspace: [],
    ownKeyCopy: true,
    otherKeyCopy: false,
    ownKeyCopyChanged: false
  }, `${run.stdout}\n${run.stderr}`);
});

test("a session's command sees its own session's attachments alone, of the session helpers' folder", { skip }, (t) => {
  const sessions = proofSessions(t);
  const helpers = path.join(MANAGED_ROOT, "runtime", "session-helpers", WORKSPACE);
  const attachmentsOf = (name) => path.join(helpers, "files", "project-key", `session-${name}`);
  for (const name of ["a", "b"]) {
    mkdirSync(attachmentsOf(name), { recursive: true, mode: 0o700 });
    writeFileSync(path.join(attachmentsOf(name), "upload.txt"), `attachment-${name}`);
  }
  t.after(() => rmSync(path.join(helpers, "files"), { force: true, recursive: true }));
  const run = asViewedSession(sessions, `cat ${quoted(path.join(attachmentsOf("a"), "upload.txt"))}; echo; ` +
    `cat ${quoted(path.join(attachmentsOf("b"), "upload.txt"))}; echo; { echo b > ${quoted(path.join(attachmentsOf("a"), "added"))} && echo wrote; } || true`,
  { hide: [helpers], read: [attachmentsOf("a")], write: [sessions.sourceOf("a")] });
  assert.equal(run.status, 0, run.stderr);
  assert.deepEqual({
    own: run.stdout.includes("attachment-a"),
    other: run.stdout.includes("attachment-b"),
    wroteIntoOwn: linesNamed(run.stdout, ["wrote"]).length > 0
  }, { own: true, other: false, wroteIntoOwn: false }, run.stdout);
});

test("a view that names a link, a folder above the editor's private state, another account's folder or a whole service folder starts nothing", { skip }, (t) => {
  const sessions = proofSessions(t);
  const link = path.join(path.dirname(sessions.sourceOf("a")), "linked");
  symlinkSync(path.join(STATE_ROOT, "editor-private"), link);
  t.after(() => rmSync(link, { force: true }));
  const attempts = {
    link: { write: [link] },
    stateRoot: { write: [STATE_ROOT] },
    workspaceTemp: { write: [path.join(MANAGED_ROOT, WORKSPACE, "tmp")] },
    hiddenRootNotPrivate: { hide: [MANAGED_ROOT], write: [sessions.sourceOf("a")] },
    // Every project's SQLite databases, as the folder's old layout kept them, though sessions use the folder.
    wholeSqlite: { write: [path.join(MANAGED_ROOT, WORKSPACE, "services", "sqlite")] }
  };
  const ran = Object.fromEntries(Object.entries(attempts).map(([name, view]) => {
    const run = asViewedSession(sessions, "echo started", view);
    return [name, run.stdout.includes("started")];
  }));
  assert.deepEqual(ran, { link: false, stateRoot: false, workspaceTemp: false, hiddenRootNotPrivate: false, wholeSqlite: false });
});

// The publishing toolchains are in the editor's private state, which the editor alone installs and runs with tokens at
// hand; a Stage 1 build, a job, runs Java and the Android SDK from them (buildApk.js's JAVA_HOME and ANDROID_HOME). A
// job unit, whether its request names a view or not, runs them, writes nothing there, and reads nothing else of the
// private state.
test("a job unit runs the publishing toolchains read-only and sees nothing else of the private state", { skip }, (t) => {
  const privateState = path.join(STATE_ROOT, "editor-private");
  const toolchains = path.join(privateState, "publishing-toolchains");
  const java = path.join(toolchains, "jdk", "bin", "java");
  const secret = path.join(privateState, `proof-${randomUUID()}`);
  mkdirSync(path.dirname(java), { recursive: true, mode: 0o700 });
  writeFileSync(java, "#!/bin/sh\necho java-ran\n", { mode: 0o700 });
  writeFileSync(secret, "editor-private-secret\n", { mode: 0o600 });
  t.after(() => {
    rmSync(toolchains, { force: true, recursive: true });
    rmSync(secret, { force: true });
  });
  const script = `"$JAVA_HOME/bin/java"; cat ${quoted(secret)}; ` +
    `{ echo x > "$JAVA_HOME/bin/planted" && echo wrote-toolchains; }; true`;
  const env = { JAVA_HOME: path.dirname(path.dirname(java)) };
  const sessions = proofSessions(t);
  const runs = {
    job: helper({ input: `${JSON.stringify({ ...sessionRequest(script, env), kind: "job" })}\n` }),
    viewedJob: asViewedSession(sessions, `export JAVA_HOME=${quoted(env.JAVA_HOME)}; ${script}`, { write: [sessions.sourceOf("a")] })
  };
  assert.deepEqual(Object.fromEntries(Object.entries(runs).map(([name, run]) => [name, {
    status: run.status,
    ran: run.stdout.includes("java-ran"),
    secret: run.stdout.includes("editor-private-secret"),
    wrote: run.stdout.includes("wrote-toolchains")
  }])), {
    job: { status: 0, ran: true, secret: false, wrote: false },
    viewedJob: { status: 0, ran: true, secret: false, wrote: false }
  }, JSON.stringify(runs));
  assert.equal(existsSync(path.join(path.dirname(java), "planted")), false);
});

test("no unit of the daemon's may leave a core dump", { skip }, () => {
  const run = asSession("ulimit -H -c; ulimit -S -c");
  assert.equal(run.status, 0, run.stderr);
  assert.deepEqual(run.stdout.trim().split("\n"), ["0", "0"]);
});

// The host's settings name the folders of the workspace's services that sessions use, and every unit got each back
// whole: OpenCode's data (every session's conversations), every project's SQLite databases, and every session's and
// every Staging application's speech tokens (voice/<application>/<development|staging>/<scope>/<resource>.token). A
// viewed unit gets back only what its view names: its own session's speech token's folder, and its own database's
// folder (sqlite/<database>/), which it writes.
test("a session's unit whose view names its own speech token's and database's folders reads no other session's or Staging's token, no other database, nor OpenCode's data", { skip }, (t) => {
  const sessions = proofSessions(t);
  const services = path.join(MANAGED_ROOT, WORKSPACE, "services");
  const application = path.join(services, "voice", `proof-${randomUUID()}`);
  const tokens = {
    own: path.join(application, "development", "session-a", "speech.token"),
    otherSession: path.join(application, "development", "session-b", "speech.token"),
    staging: path.join(application, "staging", "staging", "speech.token")
  };
  for (const [name, file] of Object.entries(tokens)) {
    mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    writeFileSync(file, `token-${name}`, { mode: 0o600 });
  }
  const openCodeData = path.join(services, "opencode", "opencode.db");
  mkdirSync(path.dirname(openCodeData), { recursive: true, mode: 0o700 });
  writeFileSync(openCodeData, "opencode-conversations");
  const databaseOf = (name) => path.join(services, "sqlite", `proof-${name}-${path.basename(application)}`, `${name}.sqlite`);
  for (const name of ["own", "other"]) {
    mkdirSync(path.dirname(databaseOf(name)), { recursive: true, mode: 0o700 });
    writeFileSync(databaseOf(name), `database-${name}\n`, { mode: 0o600 });
  }
  t.after(() => {
    rmSync(application, { force: true, recursive: true });
    rmSync(openCodeData, { force: true });
    for (const name of ["own", "other"]) rmSync(path.dirname(databaseOf(name)), { force: true, recursive: true });
  });
  const run = asViewedSession(sessions, [...Object.values(tokens), openCodeData, databaseOf("own"), databaseOf("other")]
    .map((file) => `cat ${quoted(file)}; echo`).join("; ") +
    `; echo journal > ${quoted(`${databaseOf("own")}-journal`)} && echo wrote-own-journal`,
  { read: [path.dirname(tokens.own)], write: [sessions.sourceOf("a"), path.dirname(databaseOf("own"))] });
  assert.equal(run.status, 0, run.stderr);
  assert.deepEqual({
    tokens: Object.keys(tokens).filter((name) => run.stdout.includes(`token-${name}`)),
    openCode: run.stdout.includes("opencode-conversations"),
    databases: ["own", "other"].filter((name) => run.stdout.includes(`database-${name}`)),
    ownJournal: existsSync(`${databaseOf("own")}-journal`)
  }, { tokens: ["own"], openCode: false, databases: ["own"], ownJournal: true }, run.stdout);
});

// A command line tool a session runs keeps its settings in the daemon's home (here .config/lent-tool, as the host's
// settings name it): the keys a host lends the workspace's sessions to reach its machines, which a session's own
// commands sign in to and every session of the workspace shares. A viewed unit's home is its own empty folder, so the
// host's settings name the folder to bind back, writable: the tool reads its settings from it, writes them as it signs
// in (a temporary file renamed over its settings, a sign-in file beside them), and what it wrote stays when the unit
// ends, the first sign-in's, before the folder existed, too. A unit that names no view still reads them in place.
test("a session's viewed command reads and writes the tool settings the host's settings name, and they stay", { skip }, (t) => {
  const sessions = proofSessions(t);
  const folder = path.join(os.homedir(), ".config", "lent-tool");
  rmSync(folder, { force: true, recursive: true });
  t.after(() => rmSync(folder, { force: true, recursive: true }));
  const signIn = asViewedSession(sessions, 'mkdir -p "$HOME/.config/lent-tool" && cd "$HOME/.config/lent-tool" && ' +
    'printf "KEY=lent\\n" > "config.$$.tmp" && mv "config.$$.tmp" config && printf "{}\\n" > login.json && echo signed-in',
  { write: [sessions.sourceOf("a")] });
  assert.equal(signIn.status, 0, signIn.stderr);
  const whoami = asViewedSession(sessions, `${quoted(process.execPath)} -e ` +
    quoted('const fs = require("node:fs"); const os = require("node:os"); const path = require("node:path"); ' +
      'process.stdout.write(fs.readFileSync(path.join(os.homedir(), ".config", "lent-tool", "config"), "utf8"))'),
  { write: [sessions.sourceOf("a")] });
  const unviewed = asSession(`cat ${quoted(path.join(folder, "config"))}`);
  assert.deepEqual({
    signedIn: signIn.stdout.trim(),
    kept: existsSync(path.join(folder, "config")) ? readFileSync(path.join(folder, "config"), "utf8") : "",
    loginKept: existsSync(path.join(folder, "login.json")),
    viewedRead: whoami.stdout,
    unviewedRead: unviewed.stdout
  }, { signedIn: "signed-in", kept: "KEY=lent\n", loginKept: true, viewedRead: "KEY=lent\n", unviewedRead: "KEY=lent\n" },
  `${signIn.stderr}\n${whoami.stderr}`);
});

// The editor's own Git on a project's saved work (a release's export of a commit, the shared clone a release checkout
// or a page refresh makes) names the repository read-only: each command runs in a unit of its own, with the view the
// editor's release Git sends, and Git still reads the commit, writes its index and the export, and makes a clone whose
// objects it borrows from the repository, which no step can change.
const gitHere = spawnSync("git", ["--version"]).status === 0;

/** Every file and folder below `root` with its size and modification time. */
function treeListing(root) {
  return readdirSync(root, { recursive: true }).sort().map((entry) => {
    const stats = statSync(path.join(root, entry));
    return `${entry} ${stats.size} ${stats.mtimeMs}`;
  });
}

test("a release's export and a shared clone run with the repository read-only, and leave it as it was", {
  skip: skip || (!gitHere && "Git is not installed on this host.")
}, (t) => {
  const projects = path.join(MANAGED_ROOT, WORKSPACE, "projects");
  mkdirSync(projects, { recursive: true, mode: 0o2770 });
  const repository = path.join(projects, `proof-${randomUUID()}`, "repository");
  const scratch = mkdtempSync(path.join(MANAGED_ROOT, WORKSPACE, "tmp", "proof-release-"));
  t.after(() => {
    rmSync(path.dirname(repository), { force: true, recursive: true });
    rmSync(scratch, { force: true, recursive: true });
  });
  mkdirSync(repository, { recursive: true });
  const git = (...args) => spawnSync("git", ["-C", repository, "-c", "user.name=Proof", "-c", "user.email=proof@example.invalid",
    "-c", "commit.gpgSign=false", ...args], { encoding: "utf8" });
  git("init", "--quiet", "--initial-branch=main");
  writeFileSync(path.join(repository, "app.js"), "export const shop = 1;\n");
  git("add", "--all");
  git("commit", "--quiet", "-m", "One");
  const commit = git("rev-parse", "HEAD").stdout.trim();
  const before = treeListing(repository);
  const index = mkdtempSync(path.join(scratch, "index-"));
  const exported = path.join(scratch, "export");
  // The clone is made in the project's folder: the helper starts a command only in the workspace's projects folder or a
  // session's temporary folder, and the checkout's command starts in the clone.
  const parent = mkdtempSync(path.join(path.dirname(repository), "checkout-"));
  const clone = path.join(parent, "project");
  mkdirSync(exported);
  // Each step also tries to change the repository it reads.
  const plant = `; { echo x > ${quoted(path.join(repository, "planted"))} && echo wrote-repository; }; ` +
    `{ echo x > ${quoted(path.join(repository, ".git", "planted"))} && echo wrote-git; }; true`;
  const step = (cwd, script, view, env = {}) => helper({
    input: `${JSON.stringify({ ...sessionRequest(script + plant, { HOME: os.homedir(), ...env }), cwd, view })}\n`
  });
  const indexed = { GIT_INDEX_FILE: path.join(index, "index") };
  const runs = {
    readTree: step(repository, `git read-tree ${commit} && echo read-tree`, { read: [repository], write: [index] }, indexed),
    checkoutIndex: step(repository, `git --work-tree=${quoted(exported)} checkout-index --all --force ` +
      `--prefix=${quoted(`${exported}/`)} && echo exported`, { read: [repository], write: [index, exported] }, indexed),
    clone: step(repository, `git clone --quiet --no-checkout --shared ${quoted(repository)} ${quoted(clone)} && echo cloned`,
      { read: [repository], write: [parent] }),
    checkout: step(clone, `git -c advice.detachedHead=false checkout --quiet --detach ${commit} && git log -1 --format=%H`,
      { read: [repository], write: [clone] })
  };
  assert.deepEqual(Object.fromEntries(Object.entries(runs).map(([name, run]) => [name, {
    status: run.status,
    done: linesNamed(run.stdout, ["read-tree", "exported", "cloned", commit]),
    wrote: linesNamed(run.stdout, ["wrote-repository", "wrote-git"])
  }])), {
    readTree: { status: 0, done: ["read-tree"], wrote: [] },
    checkoutIndex: { status: 0, done: ["exported"], wrote: [] },
    clone: { status: 0, done: ["cloned"], wrote: [] },
    checkout: { status: 0, done: [commit], wrote: [] }
  }, JSON.stringify(runs));
  assert.equal(readFileSync(path.join(exported, "app.js"), "utf8"), "export const shop = 1;\n");
  assert.equal(readFileSync(path.join(clone, "app.js"), "utf8"), "export const shop = 1;\n");
  assert.deepEqual(treeListing(repository), before, "the repository is as it was");
});

// A unit of the daemon's whose request named no view kept every folder of the daemon's in reach: a caller that forgot
// its view (an editor's internal command, a project service, a check) ran a project's code beside every session's and
// project's folders and the state root. Such a unit of a viewed kind (a job here) now sees none of them, and its working
// folder in them starts nothing, its refusal naming the fix.
test("a daemon's job whose request names no view, a forgotten caller, reads nothing of a session or the state root, and in their folders starts nothing", { skip }, (t) => {
  const sessions = proofSessions(t);
  const planted = path.join(STATE_ROOT, "publishing", "keys", `proof-${randomUUID()}.age`);
  mkdirSync(path.dirname(planted), { recursive: true, mode: 0o700 });
  writeFileSync(planted, "planted-publishing-key", { mode: 0o600 });
  t.after(() => rmSync(path.join(STATE_ROOT, "publishing"), { force: true, recursive: true }));
  const job = (script, fields = {}) => helper({
    input: `${JSON.stringify({ ...sessionRequest(script, { HOME: os.homedir() }), kind: "job", ...fields })}\n`
  });
  const look = job([
    `cat ${quoted(path.join(sessions.sourceOf("b"), "secret"))}`,
    `cat ${quoted(path.join(sessions.tempOf("b"), "secret"))}`,
    `cat ${quoted(planted)}`,
    `ls -A ${quoted(STATE_ROOT)} | sed 's/^/listed /'`,
    `ls -A ${quoted(path.join(MANAGED_ROOT, WORKSPACE, "projects"))} | sed 's/^/listed /'`,
    "echo ran"
  ].join("; "));
  const inFolder = job("echo started", { cwd: sessions.sourceOf("a") });
  assert.deepEqual({
    ran: linesNamed(look.stdout, ["ran"]).length > 0,
    read: ["session-b-source", "session-b-temp", "planted-publishing-key"].filter((text) => look.stdout.includes(text)),
    listed: look.stdout.split("\n").filter((line) => line.startsWith("listed ")),
    startedInFolder: inFolder.stdout.includes("started")
  }, { ran: true, read: [], listed: [], startedInFolder: false }, `${look.stdout}\n${look.stderr}\n${inFolder.stderr}`);
  assert.match(inFolder.stderr, /its request names no view, so it sees none of the daemon's folders.*allowedRoots/su);
});

// The editor's gateway gives a command of the daemon's that names no view its allowedRoots as its view: here a managed
// host's provider hands the helper the request's kind, working folder and view, as a host's does.
test("a caller relying on the gateway's default view sees its allowedRoots and nothing else of the daemon's", { skip }, async (t) => {
  const sessions = proofSessions(t);
  const release = installVibe64ManagedExecutionProvider({
    async runCommand(request, context) {
      const ran = await helperInBackground({ input: `${JSON.stringify({
        ...sessionRequest("", { HOME: os.homedir() }), args: context.resolveArgs({}), command: request.command, cwd: context.cwd,
        executionId: request.execution.id, kind: request.execution.kind, ...(request.view ? { view: request.view } : {})
      })}\n` });
      return { execution: request.execution, exitCode: ran.status, ok: ran.status === 0, output: ran.stdout, stderr: ran.stderr, stdout: ran.stdout };
    },
    stopExecution: async () => ({ ok: true })
  });
  t.after(release);
  const run = await runVibe64Command({
    allowedRoots: [sessions.sourceOf("a")],
    args: ["-c", [
      "echo own > own-by-default && echo wrote-own",
      `cat ${quoted(path.join(sessions.sourceOf("b"), "secret"))}`,
      `cat ${quoted(path.join(sessions.tempOf("b"), "secret"))}`,
      `ls -A ${quoted(STATE_ROOT)} | sed 's/^/listed /'`,
      `ls -A ${quoted(path.dirname(sessions.sourceOf("b")))} | sed 's/^/listed /'`,
      "true"
    ].join("; ")],
    command: "/bin/sh",
    cwd: sessions.sourceOf("a"),
    execution: { kind: "job", lifecycle: "finite", sessionId: "session-a" },
    runtimes: []
  });
  assert.equal(run.ok, true, `${run.stdout}\n${run.stderr}`);
  assert.deepEqual({
    wroteOwn: linesNamed(run.stdout, ["wrote-own"]).length > 0,
    ownWritten: existsSync(path.join(sessions.sourceOf("a"), "own-by-default")),
    read: ["session-b-source", "session-b-temp"].filter((text) => run.stdout.includes(text)),
    listed: run.stdout.split("\n").filter((line) => line.startsWith("listed "))
  }, { wroteOwn: true, ownWritten: true, read: [], listed: [] }, `${run.stdout}\n${run.stderr}`);
});

// The helper's session-reach answer, which a host reads before it rotates secrets, was a constant that named no kind of
// unit. Here every kind the helper starts runs as the daemon with no view and tries to read a file of the daemon's home:
// the answer names exactly the kinds that read it, and is allow-list only when none does.
test("the helper's session-reach answer names exactly the kinds of unit that, naming no view, read the daemon's folders", { skip }, (t) => {
  const secret = path.join(os.homedir(), `proof-reach-${randomUUID()}`);
  writeFileSync(secret, "daemon-home-secret\n", { mode: 0o600 });
  t.after(() => rmSync(secret, { force: true }));
  // executionIdentity.js's kinds; executionView.unit.test.js keeps the helper's table to the same list.
  const kinds = ["assistant", "browser", "control", "job", "preview", "service", "terminal"];
  const reading = kinds.filter((kind) => {
    const run = helper({ input: `${JSON.stringify({ ...sessionRequest(`cat ${quoted(secret)}; true`), kind })}\n` });
    assert.equal(run.status, 0, `${kind}: ${run.stderr}`);
    return run.stdout.includes("daemon-home-secret");
  });
  const answer = spawnSync(process.execPath, [HELPER, "session-reach"], { encoding: "utf8", timeout: 30_000 });
  assert.equal(answer.status, 0, answer.stderr);
  const partial = /^partial: (.+?) units? /u.exec(answer.stdout);
  assert.deepEqual({
    answer: partial ? "partial" : answer.stdout.trim(),
    named: partial ? partial[1].split(/, | and /u).sort() : []
  }, { answer: reading.length ? "partial" : "allow-list", named: reading }, answer.stdout);
});

// Each session's controls (its Git, gh and vibe64-helper's session command, its Preview, Env, database and Pages) and its
// Preview's browser worker listen on sockets below the editor's TMPDIR, the workspace's temporary folder, which every
// viewed unit sees as an empty folder of its own: a view names its session's sockets' folder back
// (sessionExecutionView.js), read-only, so a session's command reaches its own session's controls through its wrappers
// and finds no other session's sockets. Here the editor's controls are its own (prepareCodexGitCommand,
// prepareAgentSessionCommand, prepareAgentPreviewCommand, the vibe64-helper wrapper), answered by stand-in services and a
// stand-in browser worker, and each command runs in a unit the helper starts, as a managed host's provider starts it,
// with the view the editor names for it.
async function sessionControls(t) {
  const terminals = (file) => import(new URL(`../../packages/vibe64-terminals/src/server/${file}`, import.meta.url).href);
  const [{ prepareCodexGitCommand, removeCodexGitCommandSession }, { prepareAgentSessionCommand }, { prepareAgentHelperCommand },
    { prepareAgentPreviewCommand }, { sessionExecutionView }, launchStart] = await Promise.all([
    terminals("codexGitCommand.js"), terminals("agentSessionCommand.js"), terminals("agentHelperCommand.js"),
    terminals("agentPreviewCommand.js"), terminals("sessionExecutionView.js"), terminals("outputTargetLaunchStart.js")
  ]);
  // The editor's TMPDIR, as a managed host gives it.
  const previousTmpdir = process.env.TMPDIR;
  process.env.TMPDIR = path.join(MANAGED_ROOT, WORKSPACE, "tmp");
  t.after(() => {
    if (previousTmpdir === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = previousTmpdir;
  });
  const sessions = proofSessions(t);
  const helpers = path.join(MANAGED_ROOT, "runtime", "session-helpers", WORKSPACE);
  const env = { ...process.env, VIBE64_CODEX_ATTACHMENTS_ROOT: helpers };
  const stateRoot = path.join(STATE_ROOT, `proof-controls-${randomUUID()}`);
  const quiet = { debug() {}, error() {}, info() {}, warn() {} };
  const gitService = {
    logger: quiet,
    async run(input) {
      return { ok: true, exitCode: 0, stdout: `${input.command}-reached-${input.sessionId}\n` };
    }
  };
  const sessionService = {
    helperGroups: [],
    logger: quiet,
    async bindSession() {},
    async sessionStatus(sessionId) {
      return { ok: true, reached: `status-reached-${sessionId}` };
    }
  };
  const previewService = { logger: quiet, registerBrowserWorker() {} };
  const browsers = [];
  const controls = {};
  const prepareGit = (name) => prepareCodexGitCommand({ commandService: gitService, env, sessionId: `session-${name}`, stateRoot });
  // A session's final close removes its Git control, its helper folder and its sockets' folder; its session command's
  // socket is removed by name, wherever it is.
  t.after(async () => {
    for (const browser of browsers) await new Promise((resolve) => browser.close(resolve));
    for (const [name, control] of Object.entries(controls)) {
      await removeCodexGitCommandSession({ env, sessionId: `session-${name}`, stateRoot });
      for (const socket of [control.session.hostSocketPath, control.preview.hostSocketPath, control.preview.hostBrowserSocketPath]) {
        rmSync(socket, { force: true });
      }
    }
  });
  for (const name of ["a", "b"]) {
    const git = await prepareGit(name);
    assert.equal(git.ok, true);
    const session = await prepareAgentSessionCommand({ commandService: sessionService, sessionId: `session-${name}`, wrapperHostDir: git.hostWrapperDir });
    assert.equal(session.ok, true);
    assert.equal((await prepareAgentHelperCommand({ env, wrapperHostDir: git.hostWrapperDir })).ok, true);
    const preview = await prepareAgentPreviewCommand({ commandService: previewService, env, sessionId: `session-${name}`, wrapperHostDir: git.hostWrapperDir });
    assert.equal(preview.ok, true);
    controls[name] = { git, preview, session, wrappers: git.hostWrapperDir };
    // Its Preview's browser worker, which listens where the session's preview wrapper connects to it; here a stand-in
    // the test serves as the daemon, as the worker's own unit (which names no view) does.
    const contractVersion = Object.entries(preview.env).find(([key]) => key.endsWith("_CONTRACT_VERSION"))[1];
    const browser = http.createServer((request, response) => {
      request.resume();
      request.on("end", () => response.end(JSON.stringify({ ok: true, value: { contractVersion, worker: `worker-reached-session-${name}` } })));
    });
    browsers.push(browser);
    await new Promise((resolve, reject) => {
      browser.once("error", reject);
      browser.listen(preview.hostBrowserSocketPath, resolve);
    });
  }
  const release = installVibe64ManagedExecutionProvider({
    async runCommand(request, context) {
      const name = request.execution.sessionId === "session-b" ? "b" : "a";
      const asked = sessionRequest("", { HOME: os.homedir(), TMPDIR: sessions.tempOf(name) });
      const ran = await helperInBackground({ input: `${JSON.stringify({
        ...asked, args: context.resolveArgs({}), command: request.command, cwd: request.cwd, executionId: request.execution.id,
        kind: request.execution.kind, view: request.view
      })}\n` });
      return { execution: request.execution, exitCode: ran.status, ok: ran.status === 0, output: ran.stdout, stderr: ran.stderr, stdout: ran.stdout };
    },
    stopExecution: async () => ({ ok: true })
  });
  t.after(release);
  /** Runs `script` as session A's command of `kind`, in its source, through the provider, with `view`. */
  const runAsSessionA = (script, view, kind = "job") => runVibe64Command({
    allowedRoots: [sessions.sourceOf("a")],
    args: ["-c", script],
    command: "/bin/sh",
    cwd: sessions.sourceOf("a"),
    execution: { kind, lifecycle: "finite", sessionId: "session-a" },
    runtimes: [],
    view
  });
  // An agent's command's view (agentSessionCommand.js): its source, its wrappers, its session's control sockets.
  const agentView = sessionExecutionView({
    controlFolder: controls.a.wrappers, env, read: [controls.a.wrappers], sessionId: "session-a", write: [sessions.sourceOf("a")]
  });
  return { agentView, controls, env, launchStart, prepareGit, runAsSessionA, sessions, stateRoot };
}

/** A client that posts `body` to `requestPath` on `socketPath`, and prints `label` with what came back. */
function socketClient(socketPath, requestPath, body, label) {
  const client = `const http = require("node:http");
    const [socketPath, requestPath, body, label] = process.argv.slice(1);
    const request = http.request({ socketPath, path: requestPath, method: "POST" }, (response) => {
      let text = ""; response.on("data", (chunk) => { text += chunk; });
      response.on("end", () => console.log(label + " status " + response.statusCode + " " + text.replace(/\\s+/gu, " ")));
    });
    request.on("error", (error) => console.log(label + " error " + error.code));
    request.end(body);`;
  return `${quoted(process.execPath)} -e ${quoted(client)} ${quoted(socketPath)} ${quoted(requestPath)} ${quoted(body)} ${label}`;
}

/** A client that posts session `name`'s Git identity to that session's Git socket, and prints what came back. */
function gitControlClient(controls, name, label) {
  const { env } = controls[name].git;
  return socketClient(controls[name].git.hostSocketPath, "/codex-git-command/run", JSON.stringify({
    args: ["status"], command: "git", cwd: "/", env: {}, generationId: env.VIBE64_CODEX_GIT_COMMAND_GENERATION, inputBase64: "",
    sessionId: env.VIBE64_CODEX_GIT_COMMAND_SESSION_ID, token: env.VIBE64_CODEX_GIT_COMMAND_TOKEN
  }), label);
}

test("a viewed command reaches its own session's controls through its git, gh, vibe64-helper and preview wrappers, and no other session's", { skip }, async (t) => {
  const { agentView, controls, launchStart, runAsSessionA, env, sessions, stateRoot } = await sessionControls(t);
  const own = controls.a.wrappers;
  const run = await runAsSessionA([
    `${quoted(path.join(own, "git"))} status`,
    `${quoted(path.join(own, "gh"))} auth status`,
    `${quoted(path.join(own, "vibe64-helper"))} session status --json`,
    // The preview wrapper connects to its session's browser worker itself (agentPreviewWrapperSource.js's workerStatus).
    `${quoted(path.join(own, "vibe64-helper"))} preview browser status`,
    gitControlClient(controls, "b", "other"),
    socketClient(controls.b.preview.hostBrowserSocketPath, "/command", JSON.stringify({ command: "status" }), "otherBrowser"),
    `ls ${quoted(controls.b.wrappers)} > /dev/null 2>&1 && echo listed-other-wrappers`,
    "true"
  ].join("; "), agentView);
  // An output target's launch names its view through launchView (outputTargetLaunchStart.js), from its project
  // runtime's state root, as its agent's controls are named: its command reaches its own session's sockets, with its
  // session's identity, and no other session's.
  const launch = typeof launchStart.launchView === "function"
    ? await runAsSessionA(`${gitControlClient(controls, "a", "own")}; ${gitControlClient(controls, "b", "other")}`,
      launchStart.launchView({
        context: { runtime: { stateRoot } }, env, resources: { resourceFolders: {} }, roots: [sessions.sourceOf("a")], sessionId: "session-a"
      }), "preview")
    : { ok: false, stderr: "outputTargetLaunchStart.js names no launchView", stdout: "" };
  const lines = (output) => output.split("\n").map((line) => line.trim()).filter(Boolean);
  assert.deepEqual({
    ran: run.ok,
    git: run.stdout.includes("git-reached-session-a"),
    gh: run.stdout.includes("gh-reached-session-a"),
    helper: run.stdout.includes("status-reached-session-a"),
    browser: run.stdout.includes("worker-reached-session-a"),
    other: lines(run.stdout).filter((line) => line.startsWith("other ")),
    otherBrowser: lines(run.stdout).filter((line) => line.startsWith("otherBrowser ")),
    otherReached: /reached-session-b/u.test(run.stdout),
    otherWrappers: run.stdout.includes("listed-other-wrappers"),
    launched: launch.ok,
    launchOwn: lines(launch.stdout).filter((line) => line.startsWith("own ")).map((line) => line.split(" ").slice(0, 3).join(" ")),
    launchOther: lines(launch.stdout).filter((line) => line.startsWith("other "))
  }, {
    ran: true,
    git: true,
    gh: true,
    helper: true,
    browser: true,
    other: ["other error ENOENT"],
    otherBrowser: ["otherBrowser error ENOENT"],
    otherReached: false,
    otherWrappers: false,
    launched: true,
    launchOwn: ["own status 200"],
    launchOther: ["other error ENOENT"]
  }, `${run.stdout}\n${run.stderr}\n${launch.stdout}\n${launch.stderr}`);
});

// The editor replaces a session's control (a new socket at the same path, with new credentials in its control file)
// when its health check fails, while that session's units run: a unit that started before still reaches the new one,
// since its view binds the sockets' folder, not a socket.
test("a viewed command reaches its session's control socket made again after it started", { skip }, async (t) => {
  const { agentView, controls, prepareGit, runAsSessionA, sessions } = await sessionControls(t);
  const source = sessions.sourceOf("a");
  const running = runAsSessionA([
    "touch waiting",
    "i=0; while [ ! -e go ] && [ $i -lt 300 ]; do sleep 0.1; i=$((i + 1)); done",
    `${quoted(path.join(controls.a.wrappers, "git"))} status`
  ].join("; "), agentView);
  assert.equal(await untilExists(path.join(source, "waiting")), true, "the unit started");
  const before = controls.a.git.env.VIBE64_CODEX_GIT_COMMAND_GENERATION;
  rmSync(controls.a.git.hostSocketPath, { force: true });
  const again = await prepareGit("a");
  assert.equal(again.hostSocketPath, controls.a.git.hostSocketPath);
  assert.notEqual(again.env.VIBE64_CODEX_GIT_COMMAND_GENERATION, before, "a new control, with new credentials");
  writeFileSync(path.join(source, "go"), "");
  const run = await running;
  assert.equal(run.ok, true, `${run.stdout}\n${run.stderr}`);
  assert.match(run.stdout, /git-reached-session-a/u, run.stderr);
});
