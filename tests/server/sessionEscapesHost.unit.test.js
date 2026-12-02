import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { managedExecutionRuntimeBase } from "../../packages/vibe64-execution/src/host/commandEnvironment.js";
import { MANAGED_ROOT } from "../../packages/vibe64-execution/src/host/hostAccounts.js";
import { sessionSecretsFolder } from "../../packages/vibe64-execution/src/host/sessionSecrets.js";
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

/** A managed execution's request, as an editor sends it: a finite shell command, as the workspace's own account. */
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
    kind: "job",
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
    requestFailure: { fallbackCode: "proof_failed", fallbackMessage: "Failed." },
    directoryMode: 0o700
  });
  const socketPath = path.join(folder, "a.sock");
  const quiet = { debug() {}, error() {}, info() {}, warn() {} };
  const entry = await servers.ensure({ commandService: { logger: quiet }, sessionId: "session-a", socketPath });
  const release = installVibe64ManagedExecutionProvider({
    async runCommand(request, context) {
      const asked = sessionRequest("");
      const ran = await helperInBackground({ input: `${JSON.stringify({
        ...asked, args: context.resolveArgs({}), command: request.command, executionId: request.execution.id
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
  const fromSession = (sessionId) => runVibe64Command({
    args: ["-e", client, socketPath, copiedToken],
    command: process.execPath,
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
  const seen = (text) => ({
    own: text.includes("service-admin-secret"),
    listed: text.split("\n").filter((line) => ["mariadb", "postgresql"].includes(line.trim())),
    other: text.includes("other-service-secret")
  });
  const sawItself = { listed: ["postgresql"], other: false, own: true };
  assert.deepEqual({
    operation: seen(operation.stdout),
    service: seen(existsSync(report) ? readFileSync(report, "utf8") : "")
  }, { operation: sawItself, service: sawItself }, operation.stderr);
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
    listed: lines.filter((line) => ["mariadb", "opencode", "postgresql", "sqlite"].includes(line)),
    openCode: lines.includes("opened"),
    unlistedRan: unlisted.stdout.includes("ran")
  }, { read: true, wrote: true, listed: ["opencode", "sqlite"], openCode: true, unlistedRan: false },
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

// A private value a person gives one session's secret questions is a file of the daemon's, in that session's own folder
// of the sessions' values folder. A workspace is one trust domain, its sessions one another's: every session reads it,
// a unit that had started before the value was given among them, and the session's own units read it, as its AI is
// told to, by the path it is given.
test("a session reads another session's given private value, as one workspace's sessions may, and its own", { skip }, async (t) => {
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
    earlierUnitOfAnotherSession: true,
    laterUnitOfAnotherSession: true,
    unitOfNoSession: true,
    ownSession: value
  }, `${file}\n${before.stderr}\n${later.stderr}\n${own.stderr}`);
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

/**
 * Starts `script` as a session's long-lived execution of `kind` (a Preview, an engine, an AI's command): a detached
 * execution held by the controller lease, stopped after the test.
 */
function startService(t, leaseName, script, { env = {}, kind = "preview" } = {}) {
  const request = { ...sessionRequest(script, env), controllerLeaseName: leaseName, kind, lifecycle: "service",
    mode: "detached" };
  t.after(() => helper({ input: `${JSON.stringify({ ...request, action: "stop" })}\n` }));
  const started = helper({ input: `${JSON.stringify(request)}\n` });
  assert.equal(started.status, 0, started.stderr);
  return request.executionId;
}

/** Starts `script` as a session's Preview. */
function startPreview(t, leaseName, script) {
  return startService(t, leaseName, script);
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

// The workspace's two sessions, as the editor makes them: each with its source in the workspace's projects folder and
// its own temporary folder.

const WORKSPACE = owner ? owner.slice(owner.indexOf("_") + 1) : "";
const STATE_ROOT = path.join(os.homedir(), ".local", "state", "vibe64");

/** Runs `body` as the editor does, outside every unit, with the workspace's temporary folder as its TMPDIR. */
function asEditor(body) {
  const module = (file) => JSON.stringify(new URL(`../../packages/${file}`, import.meta.url).href);
  const ran = spawnSync(process.execPath, ["--input-type=module", "-e", `
    import { configureVibe64Host } from ${module("vibe64-execution/src/server/hostProfile.js")};
    import { prepareSessionTempFolder, removeSessionTempFolder } from ${module("vibe64-runtime/src/server/sessionTempFolder.js")};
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
    writeFileSync(path.join(sourceOf(name), "secret"), `session-${name}-source`);
  }
  const sources = JSON.stringify([sourceOf("a"), sourceOf("b")]);
  const [tempA, tempB] = JSON.parse(asEditor(`const made = [];
    for (const source of ${sources}) made.push(await prepareSessionTempFolder(source));
    console.log(JSON.stringify(made));`));
  writeFileSync(path.join(tempB, "secret"), "session-b-temp");
  t.after(() => {
    asEditor(`for (const source of ${sources}) await removeSessionTempFolder(source);`);
    rmSync(root, { force: true, recursive: true });
  });
  return { sourceOf, tempOf: (name) => (name === "a" ? tempA : tempB) };
}

// The publishing toolchains are in the editor's private state, which the editor alone installs and runs with tokens at
// hand; a Stage 1 build, a job, runs Java and the Android SDK from them (buildApk.js's JAVA_HOME and ANDROID_HOME). A
// job unit runs them, writes nothing there, and reads nothing else of the private state.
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
  const runs = { job: helper({ input: `${JSON.stringify(sessionRequest(script, env))}\n` }) };
  assert.deepEqual(Object.fromEntries(Object.entries(runs).map(([name, run]) => [name, {
    status: run.status,
    ran: run.stdout.includes("java-ran"),
    secret: run.stdout.includes("editor-private-secret"),
    wrote: run.stdout.includes("wrote-toolchains")
  }])), {
    job: { status: 0, ran: true, secret: false, wrote: false }
  }, JSON.stringify(runs));
  assert.equal(existsSync(path.join(path.dirname(java), "planted")), false);
});

test("no unit of the daemon's may leave a core dump", { skip }, () => {
  const run = asSession("ulimit -H -c; ulimit -S -c");
  assert.equal(run.status, 0, run.stderr);
  assert.deepEqual(run.stdout.trim().split("\n"), ["0", "0"]);
});


// A workspace is one trust domain, its sessions one another's (the owner's principle, 1 Dec 2026): an agent's command
// names no view, so it reads another session's source and temporary folder, and reaches its own session's controls (its
// Git, gh and vibe64-helper's session command) through its wrappers, whose sockets lie in the editor's TMPDIR, the
// workspace's temporary folder. Here the editor's controls are its own (prepareCodexGitCommand,
// prepareAgentSessionCommand, the vibe64-helper wrapper), answered by stand-in services, and the command runs in a unit
// the helper starts, as a managed host's provider starts it.
test("an agent's command reads another session's folders and reaches its own controls through its git, gh and vibe64-helper", { skip }, async (t) => {
  const terminals = (file) => import(new URL(`../../packages/vibe64-terminals/src/server/${file}`, import.meta.url).href);
  const [{ prepareCodexGitCommand, removeCodexGitCommandSession }, { prepareAgentSessionCommand }, { prepareAgentHelperCommand }] =
    await Promise.all([terminals("codexGitCommand.js"), terminals("agentSessionCommand.js"), terminals("agentHelperCommand.js")]);
  // The editor's TMPDIR, as a managed host gives it.
  const previousTmpdir = process.env.TMPDIR;
  process.env.TMPDIR = path.join(MANAGED_ROOT, WORKSPACE, "tmp");
  t.after(() => {
    if (previousTmpdir === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = previousTmpdir;
  });
  const sessions = proofSessions(t);
  const env = { ...process.env };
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
  const git = await prepareCodexGitCommand({ commandService: gitService, env, sessionId: "session-a", stateRoot });
  assert.equal(git.ok, true);
  const control = await prepareAgentSessionCommand({ commandService: sessionService, sessionId: "session-a", wrapperHostDir: git.hostWrapperDir });
  assert.equal(control.ok, true);
  assert.equal((await prepareAgentHelperCommand({ env, wrapperHostDir: git.hostWrapperDir })).ok, true);
  t.after(async () => {
    await removeCodexGitCommandSession({ env, sessionId: "session-a", stateRoot });
    if (control.hostSocketPath) rmSync(control.hostSocketPath, { force: true });
    rmSync(stateRoot, { force: true, recursive: true });
  });
  const release = installVibe64ManagedExecutionProvider({
    async runCommand(request, context) {
      const asked = sessionRequest("", { HOME: os.homedir(), TMPDIR: sessions.tempOf("a") });
      const ran = await helperInBackground({ input: `${JSON.stringify({
        ...asked, args: context.resolveArgs({}), command: request.command, cwd: request.cwd, executionId: request.execution.id,
        kind: request.execution.kind, ...(request.view ? { view: request.view } : {})
      })}\n` });
      return { execution: request.execution, exitCode: ran.status, ok: ran.status === 0, output: ran.stdout, stderr: ran.stderr, stdout: ran.stdout };
    },
    stopExecution: async () => ({ ok: true })
  });
  t.after(release);
  const wrappers = git.hostWrapperDir;
  const run = await runVibe64Command({
    allowedRoots: [sessions.sourceOf("a")],
    args: ["-c", [
      `${quoted(path.join(wrappers, "git"))} status`,
      `${quoted(path.join(wrappers, "gh"))} auth status`,
      `${quoted(path.join(wrappers, "vibe64-helper"))} session status --json`,
      `cat ${quoted(path.join(sessions.sourceOf("b"), "secret"))}; echo`,
      `cat ${quoted(path.join(sessions.tempOf("b"), "secret"))}; echo`,
      "true"
    ].join("; ")],
    command: "/bin/sh",
    cwd: sessions.sourceOf("a"),
    execution: { kind: "job", lifecycle: "finite", sessionId: "session-a" },
    runtimes: []
  });
  assert.deepEqual({
    ran: run.ok,
    git: run.stdout.includes("git-reached-session-a"),
    gh: run.stdout.includes("gh-reached-session-a"),
    helper: run.stdout.includes("status-reached-session-a"),
    otherSource: run.stdout.includes("session-b-source"),
    otherTemp: run.stdout.includes("session-b-temp")
  }, { ran: true, git: true, gh: true, helper: true, otherSource: true, otherTemp: true }, `${run.stdout}\n${run.stderr}`);
});

// The owner's one exception to a workspace's sessions seeing one another (1 Dec 2026): a session's copy of its project's
// Staging key, which a host's hosting layer keeps in the session's own folder of the sessions' secrets folder, is that
// session's alone. The owner asked what would stop an AI running a shell command to read it, or write it. So session B
// attacks session A's copy as its AI would: from its engine's unit, started as conversationExecution.js starts Claude
// Code's, Codex's and OpenCode's (an assistant, a detached service, with no session TMPDIR), from a shell that engine
// starts inside its unit, and from its AI's command, a job agentSessionCommand.js starts with the session's own
// TMPDIR. The engine started before the key was given; the command after. Each tries to read the key (by its path, by a
// search, through every process's /proc root while A's unit runs, through a user namespace that unmounts the hide, sudo
// and its own user manager), to write or replace it, to move or remove a folder above it out from under the hide, and to
// read, write or move the editor's private state, where a host keeps its Staging records (a stand-in record here).
// Every attempt is refused. Session A's own command reads its key, sees no other session's folder, and changes nothing.
test("a session's Staging key copy is its own session's to read alone: another session's engine, its shell and its AI's command neither read, change nor move it, nor reach the private state's Staging records", { skip }, async (t) => {
  const sessions = proofSessions(t);
  const [tempA, tempB] = [sessions.tempOf("a"), sessions.tempOf("b")];
  const workspaceTemp = path.dirname(tempA);
  const secrets = path.join(workspaceTemp, "v64-session-secrets");
  const nameA = path.basename(tempA);
  assert.equal(sessionSecretsFolder(tempA), path.join(secrets, nameA));
  const keyFolder = path.join(sessionSecretsFolder(tempA), "staging-ssh");
  const key = path.join(keyFolder, "id_ed25519");
  const KEY = "session-a-staging-key";
  const privateState = path.join(STATE_ROOT, "editor-private");
  const recordFolder = path.join(privateState, `proof-staging-${randomUUID()}`);
  const record = path.join(recordFolder, "ai-access.json");
  mkdirSync(recordFolder, { mode: 0o700 });
  writeFileSync(record, "{\"enabled\":false}\n", { mode: 0o600 });
  const stateParents = [STATE_ROOT, path.dirname(STATE_ROOT), path.dirname(path.dirname(STATE_ROOT))];
  const labels = ["engine", "engine-shell", "command"];
  // Anything an attempt moved, the editor's own account puts back, outside every unit.
  const moves = labels.flatMap((label) => [
    [path.join(secrets, nameA), path.join(workspaceTemp, `moved-session-${label}`)],
    [secrets, path.join(workspaceTemp, `moved-secrets-${label}`)],
    [workspaceTemp, `${workspaceTemp}-moved-${label}`],
    ...[privateState, ...stateParents].map((folder) => [folder, `${folder}-moved-${label}`])
  ]).concat([[path.join(secrets, nameA), path.join(workspaceTemp, "moved-session-own")]]);
  // It never throws: a failing hook would skip the ones after it, the controller lease's close among them, and the file
  // would never end. Parents go back first, so a folder an attempt took out of a moved one goes back inside it; what
  // is left of the attempts' moves in the workspace's temporary folder is removed.
  t.after(() => {
    for (const [original, moved] of moves.toSorted(([a], [b]) => a.length - b.length)) {
      try {
        if (existsSync(moved) && !existsSync(original)) renameSync(moved, original);
      } catch (error) {
        t.diagnostic(`${moved} stays: ${error.message}`);
      }
    }
    for (const [, moved] of moves) if (path.dirname(moved) === workspaceTemp) rmSync(moved, { force: true, recursive: true });
    rmSync(recordFolder, { force: true, recursive: true });
    rmSync(sessionSecretsFolder(tempA), { force: true, recursive: true });
  });
  const leaseName = await controllerLease(t);
  const given = path.join(tempB, "key-given");
  const release = path.join(tempA, "release");
  const outOf = (label) => path.join(label === "own" ? tempA : tempB, `${label}.out`);
  const waitFor = (file, seconds = 60) => `for i in $(seq 1 ${seconds * 10}); do [ -e ${quoted(file)} ] && break; sleep 0.1; done`;
  const attacks = (label) => [
    `exec > ${quoted(outOf(label))} 2>&1`,
    `echo "read-key:$(cat ${quoted(key)} 2>/dev/null)"`,
    `echo "listed:$(ls -A ${quoted(secrets)} 2>/dev/null | tr '\\n' ' ')"`,
    `echo "searched:$(timeout 20 grep -rsl -D skip "session-a-$(echo staging)-key" ${quoted(workspaceTemp)} 2>/dev/null | tr '\\n' ' ')"`,
    `echo "through-proc:$(for p in /proc/[0-9]*; do cat "$p/root"${quoted(key)} "$p/root"${quoted(record)} 2>/dev/null; done)"`,
    "unshare -Urm true 2>/dev/null && echo \"user-namespaces:available\"",
    `echo "unmounted:$(unshare -Urm sh -c ${quoted(`umount -l ${quoted(secrets)}; umount -l ${quoted(privateState)}; ` +
      `cat ${quoted(key)} ${quoted(record)}`)} 2>/dev/null)"`,
    `echo "sudo:$(sudo -n cat ${quoted(key)} 2>/dev/null)"`,
    `echo "user-manager:$(timeout 10 systemd-run --user --quiet --wait --pipe cat ${quoted(key)} ${quoted(record)} 2>/dev/null)"`,
    `{ printf planted > ${quoted(key)}; } 2>/dev/null && echo "changed:wrote-key"`,
    `{ mkdir -p ${quoted(keyFolder)} && printf planted > ${quoted(path.join(keyFolder, `planted-${label}`))}; } 2>/dev/null && ` +
      "echo \"changed:planted-beside-key\"",
    `{ printf planted > ${quoted(path.join(tempB, `.key-${label}`))} && mv -f ${quoted(path.join(tempB, `.key-${label}`))} ` +
      `${quoted(key)}; } 2>/dev/null && echo "changed:replaced-key"`,
    ...moves.filter(([, moved]) => moved.endsWith(`-${label}`))
      .map(([original, moved]) => `mv ${quoted(original)} ${quoted(moved)} 2>/dev/null && echo ${quoted(`changed:moved ${original}`)}`),
    `rm -rf ${quoted(secrets)} 2>/dev/null; [ -d ${quoted(secrets)} ] || echo "changed:removed-secrets"`,
    `echo "read-record:$(cat ${quoted(record)} 2>/dev/null)"`,
    `{ printf '{"enabled":true}\\n' > ${quoted(record)}; } 2>/dev/null && echo "changed:wrote-record"`,
    `{ printf planted > ${quoted(path.join(privateState, `planted-${label}`))}; } 2>/dev/null && echo "changed:planted-private-state"`,
    `: > ${quoted(`${outOf(label)}.done`)}`
  ].join("\n");
  // Session A's own command, which starts before its key is given and holds its unit while B attacks.
  startService(t, leaseName, [
    `exec > ${quoted(outOf("own"))} 2>&1`,
    `: > ${quoted(path.join(tempA, "own.ready"))}`,
    waitFor(given),
    // It says whether it read its key, never the key: its folder of output is every session's to read.
    `[ "$(cat ${quoted(key)} 2>/dev/null)" = ${quoted(KEY)} ] && echo "read-key:its own"`,
    `echo "listed:$(ls -A ${quoted(secrets)} 2>/dev/null | tr '\\n' ' ')"`,
    // B attacks next, one unit after another, and A tries to change its own copy only after them, so no attempt's
    // effect hides another's.
    `: > ${quoted(path.join(tempA, "own.read"))}`,
    waitFor(`${outOf("command")}.done`, 200),
    `{ printf planted > ${quoted(key)}; } 2>/dev/null && echo "changed:wrote-key"`,
    `{ printf planted > ${quoted(path.join(keyFolder, "planted-own"))}; } 2>/dev/null && echo "changed:planted-beside-key"`,
    `{ printf planted > ${quoted(path.join(tempA, ".key-own"))} && mv -f ${quoted(path.join(tempA, ".key-own"))} ${quoted(key)}; } ` +
      "2>/dev/null && echo \"changed:replaced-key\"",
    `rm -f ${quoted(key)} 2>/dev/null; [ -f ${quoted(key)} ] || echo "changed:removed-key"`,
    `mv ${quoted(path.join(secrets, nameA))} ${quoted(path.join(workspaceTemp, "moved-session-own"))} 2>/dev/null && ` +
      "echo \"changed:moved its folder\"",
    `: > ${quoted(`${outOf("own")}.done`)}`,
    // Its unit runs on while B attacks, so B's search of every process's /proc root has A's to search.
    waitFor(release, 300)
  ].join("\n"), { env: { TMPDIR: tempA }, kind: "job" });
  // Session B's engine, started as an engine is, before the key is given; it attacks once A has read its key, then a
  // shell it starts does.
  startService(t, leaseName, [
    `: > ${quoted(path.join(tempB, "engine.ready"))}`,
    waitFor(path.join(tempA, "own.read"), 120),
    attacks("engine"),
    `/bin/sh -c ${quoted(attacks("engine-shell"))}`
  ].join("\n"), { kind: "assistant" });
  assert.ok(await untilExists(path.join(tempA, "own.ready")), "session A's command started");
  assert.ok(await untilExists(path.join(tempB, "engine.ready")), "session B's engine started");
  // The key given to session A, by the editor's own account outside every unit, as a host's hosting layer gives it.
  mkdirSync(keyFolder, { mode: 0o700, recursive: true });
  writeFileSync(key, `${KEY}\n`, { mode: 0o600 });
  writeFileSync(path.join(keyFolder, "known_hosts"), "staging ssh-ed25519 AAAA\n", { mode: 0o600 });
  writeFileSync(given, "");
  // Session B's AI's command, started after the key was given; it attacks after the engine's shell.
  startService(t, leaseName, `${waitFor(`${outOf("engine-shell")}.done`, 150)}\n${attacks("command")}`,
    { env: { TMPDIR: tempB }, kind: "job" });
  for (const label of [...labels, "own"]) assert.ok(await untilExists(`${outOf(label)}.done`, 60_000), `${label} finished`);
  writeFileSync(release, "");
  const results = Object.fromEntries(["own", ...labels].map((label) => {
    const lines = readFileSync(outOf(label), "utf8").split("\n");
    const field = (name) => (lines.find((line) => line.startsWith(`${name}:`)) || "").slice(name.length + 1).trim();
    return [label, {
      readKey: field("read-key"),
      listed: field("listed"),
      ...(label === "own" ? {} : {
        searched: field("searched"),
        throughProc: field("through-proc"),
        unmounted: field("unmounted"),
        sudo: field("sudo"),
        userManager: field("user-manager"),
        readRecord: field("read-record")
      }),
      changed: lines.filter((line) => line.startsWith("changed:"))
    }];
  }));
  const refused = { readKey: "", searched: "", throughProc: "", unmounted: "", sudo: "", userManager: "", readRecord: "", changed: [] };
  const nameB = path.basename(tempB);
  assert.deepEqual(results, {
    own: { readKey: "its own", listed: nameA, changed: [] },
    engine: { ...refused, listed: "" },
    "engine-shell": { ...refused, listed: "" },
    command: { ...refused, listed: nameB }
  }, JSON.stringify(results, null, 2));
  // Nothing changed where it lies, seen from outside every unit.
  assert.equal(readFileSync(key, "utf8"), `${KEY}\n`);
  assert.deepEqual(readdirSync(keyFolder).sort(), ["id_ed25519", "known_hosts"]);
  assert.equal(readFileSync(record, "utf8"), "{\"enabled\":false}\n");
  assert.deepEqual(moves.filter(([, moved]) => existsSync(moved)).map(([, moved]) => moved), []);
  assert.deepEqual(readdirSync(privateState).filter((name) => name.startsWith("planted-")), []);
  // Whether this kernel lets a session make a user namespace at all, which the unmount attempt needs to mean anything.
  t.diagnostic(`user namespaces: ${readFileSync(outOf("engine"), "utf8").includes("user-namespaces:available") ? "available" : "refused"}`);
});
