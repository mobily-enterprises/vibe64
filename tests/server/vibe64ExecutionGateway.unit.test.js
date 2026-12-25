import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { promisify } from "node:util";

import {
  runVibe64Command
} from "../../packages/vibe64-execution/src/server/runVibe64Command.js";
import {
  runPtyCommand
} from "../../packages/vibe64-execution/src/server/engines/pty.js";
import {
  closeTerminalSession,
  readTerminalSession
} from "../../packages/vibe64-execution/src/server/engines/terminalSessions.js";
import {
  assertActorHomeEnv,
  assertManagedSourceFilesystemActor,
  processMatchesActor,
  realUserActorRequiresInstalledHelper
} from "../../packages/vibe64-execution/src/server/policy/permissionPolicy.js";
import { pathInsideOrEqual } from "../../packages/vibe64-execution/src/server/normalize.js";
import {
  helperOperationForRequest,
  helperPayload,
  runHelperCommand
} from "../../packages/vibe64-execution/src/server/engines/helperClient.js";
import {
  databaseEnv
} from "../../packages/vibe64-execution/src/server/env/databaseEnv.js";
import {
  githubGitAuthScript
} from "../../packages/vibe64-execution/src/server/env/githubGitAuthShell.js";

import {
  installVibe64ManagedExecutionProvider
} from "../../packages/vibe64-execution/src/server/managedExecution.js";

import { resolveCommandEnv } from "../../packages/vibe64-execution/src/server/env/resolveCommandEnv.js";
import { helperChildEnv } from "../../packages/vibe64-execution/src/host/commandEnvironment.js";
import { readEnvUserValues, saveEnvUserValues } from "../../packages/vibe64-core/src/server/envUserValues.js";
import { RUNTIME_CONFIG_SCOPES, runtimeConfigEnv } from "../../packages/vibe64-core/src/server/runtimeConfig.js";
import { currentActorUser } from "../../packages/vibe64-execution/src/server/actor/userIdentity.js";
import { configureVibe64Host, hostIsManaged } from "../../packages/vibe64-execution/src/server/hostProfile.js";
import { linuxProcessStat, processEnded } from "../../packages/vibe64-execution/src/server/runtime/processEnded.js";

// The gateway reads the person's Git identity with each command's own env and
// drops the server's GIT_* variables, so a developer's ~/.gitconfig would win
// over the stand-in. Commands given this env stand for a person with no Git config.
const NO_PERSON_GIT_CONFIG_ENV = Object.freeze({ GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" });

// These tests describe a host with pinned tool packs and a shared cache; a
// managed host adds a privileged helper. Each lives in a temporary directory.
const HOST_ROOT = await mkdtemp(path.join(os.tmpdir(), "v64-gateway-host-"));
const RUNTIME_PACKS = path.join(HOST_ROOT, "runtime-packs");
const PACK_HOST = Object.freeze({
  runtimePackRoot: RUNTIME_PACKS,
  sharedCacheRoot: path.join(HOST_ROOT, "cache")
});
const MANAGED_HOST = Object.freeze({
  ...PACK_HOST,
  execHelperPath: path.join(HOST_ROOT, "exec-helper")
});
configureVibe64Host(PACK_HOST);
after(async () => {
  configureVibe64Host(null);
  await rm(HOST_ROOT, { recursive: true, force: true });
});

// These tests describe a person's own computer, where Vibe64 runs as its person, in their account's own group. A host
// may start them in another (a host machine may run a session's commands in a shared group), where this
// process is not the account's own identity: a command as the account then needs the helper, and none keeps the
// launching shell's PATH or runtime directory. Such a test runs in the account's own group, on any machine.
function inAccountsOwnGroup(t) {
  const { gid } = os.userInfo();
  t.mock.method(process, "getgid", () => gid);
}

function useHost(t, profile) {
  configureVibe64Host(profile);
  t.after(() => configureVibe64Host(PACK_HOST));
}

function usePackRoot(t, runtimePackRoot) {
  useHost(t, { ...PACK_HOST, runtimePackRoot });
}

const execFileAsync = promisify(execFile);

// Commands read the person's Git identity with the git on their PATH. These
// tests describe a person without one, so the pack's git ignores the
// developer's own global and system Git config.
const REAL_GIT = (await execFileAsync("sh", ["-c", "command -v git"], { encoding: "utf8" })).stdout.trim();
await mkdir(path.join(RUNTIME_PACKS, "policy-bin"), { recursive: true });
await writeFile(
  path.join(RUNTIME_PACKS, "policy-bin", "git"),
  `#!/bin/sh\nGIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_NOSYSTEM=1 exec ${REAL_GIT} "$@"\n`,
  { mode: 0o755 }
);

async function git(cwd, args, options = {}) {
  return execFileAsync("git", args, {
    cwd,
    encoding: "utf8",
    ...options
  });
}

async function existingDifferentUsername() {
  const currentUsername = os.userInfo().username;
  for (const username of ["root", "nobody", "daemon"]) {
    if (username === currentUsername) {
      continue;
    }
    try {
      await execFileAsync("getent", ["passwd", username], {
        encoding: "utf8"
      });
      return username;
    } catch {
      // Keep looking for a stable system account available in this environment.
    }
  }
  return "";
}

// How long a wait helper polls before it fails with its own message, inside the 10 s a test gets, so a fixture that
// never starts is reported by name and not as a bare "test timed out".
const HANG_BOUND_MS = 8_000;

// Waits until the file holds what its writer wrote: writeFileSync creates it empty before its one write, so an empty
// read waits on. Only a writer that never writes, or a fresh process that never starts, reaches the hang bound.
async function waitForFile(filePath, message = "Timed out waiting for file.") {
  const hangAt = Date.now() + HANG_BOUND_MS;
  while (Date.now() < hangAt) {
    const text = await readFile(filePath, "utf8").catch(() => "");
    if (text) return text;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(message);
}

async function writeExecutable(filePath, content = "") {
  await mkdir(path.dirname(filePath), {
    recursive: true
  });
  await writeFile(filePath, content, "utf8");
  await chmod(filePath, 0o755);
}

// A stand-in for sudo that prints and then runs until its terminal closes, as the helper it would start does.
const FIXTURE_SUDO_UNTIL_CLOSED = `#!${process.execPath}\nprocess.stdout.write("fixture-sudo-only\\n");\n` +
  "setInterval(() => {}, 1000);\n";

// node-pty as the terminal engine loads it, so a test can make a terminal's start fail.
const nodePty = createRequire(new URL("../../packages/vibe64-execution/src/server/engines/terminalSessions.js",
  import.meta.url))("node-pty");

// Waits until the terminal reads `status`, or is gone.
async function waitForTerminalStatus(id, namespace, status) {
  const hangAt = Date.now() + HANG_BOUND_MS;
  while (Date.now() < hangAt) {
    const snapshot = readTerminalSession(id, { namespace });
    if (!snapshot.ok || snapshot.status === status) return snapshot;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  return readTerminalSession(id, { namespace });
}

// Waits until the terminal's output shows the text, or its command has ended (its output is then complete). A fixed
// one-second wait failed on a busy host, where the command (a login shell, say) had not printed yet.
async function waitForTerminalOutput(id, namespace, expectedText = "") {
  // Only a command that hangs, neither printing nor ending, reaches it.
  const hangAt = Date.now() + HANG_BOUND_MS;
  while (Date.now() < hangAt) {
    const snapshot = readTerminalSession(id, {
      namespace
    });
    if (String(snapshot.output || "").includes(expectedText) || !snapshot.ok) {
      return snapshot;
    }
    if (snapshot.exitCode !== null && snapshot.exitCode !== undefined) {
      // Output the terminal had read when the command ended is in the next snapshot.
      await new Promise((resolve) => setImmediate(resolve));
      break;
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  return readTerminalSession(id, {
    namespace
  });
}

test("execution gateway reports capture timeouts as failures", async () => {
  const result = await runVibe64Command({
    args: [
      "-e",
      "setInterval(() => {}, 1000)"
    ],
    command: process.execPath,
    runtimes: [],
    timeout: 100
  });

  assert.equal(result.ok, false);
  assert.equal(result.exitCode, 1);
  assert.equal(result.timedOut, true);
  assert.equal(result.signal, "SIGTERM");
  assert.equal(result.code, "vibe64_command_capture_timed_out");
  assert.match(result.output, /timed out/iu);
});

test("capture cancellation drains the command and its child before returning", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-capture-cancel-"));
  t.after(() => rm(root, { force: true, recursive: true }));
  const marker = path.join(root, "child-pid");
  const cancellation = new AbortController();
  const running = runVibe64Command({
    command: process.execPath,
    args: ["--input-type=module", "-e", `
      import { spawn } from 'node:child_process';
      import { writeFileSync } from 'node:fs';
      const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)']);
      process.stdout.write('test command started\\n', () => {
        writeFileSync(${JSON.stringify(marker)}, String(child.pid));
      });
      setInterval(() => {}, 1000);
    `],
    runtimes: [], signal: cancellation.signal, timeout: 10000
  });
  t.after(() => cancellation.abort());
  const pid = Number(await waitForFile(marker, "Cancellation fixture did not start."));
  // A pid that is not one would read no /proc entry and pass the check below without checking anything.
  assert.ok(Number.isSafeInteger(pid) && pid > 0, `The fixture wrote no child pid: ${pid}`);
  cancellation.abort();
  cancellation.abort();
  const result = await running;
  assert.equal(result.code, "vibe64_command_cancelled");
  assert.equal(result.ok, false);
  assert.match(result.stdout, /test command started/u);
  // Linux may briefly retain a reparented zombie; it is no longer executable.
  const stat = await readFile(`/proc/${pid}/stat`, "utf8").catch(() => "");
  assert.ok(!stat || processEnded(linuxProcessStat(stat)), stat);
});

test("an already cancelled capture never starts the command", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-capture-pre-cancel-"));
  t.after(() => rm(root, { force: true, recursive: true }));
  const result = await runVibe64Command({
    command: process.execPath,
    args: ["-e", "require('fs').writeFileSync('started', 'yes')"],
    cwd: root, runtimes: [], signal: AbortSignal.abort()
  });
  assert.equal(result.code, "vibe64_command_cancelled");
  assert.deepEqual(await readdir(root), []);
});

test("execution gateway injects shared tool and fallback git identity env", async () => {
  const currentUser = os.userInfo();
  const result = await runVibe64Command({
    env: NO_PERSON_GIT_CONFIG_ENV,
    command: process.execPath,
    args: [
      "-e",
      "console.log(JSON.stringify({ shared: process.env.VIBE64_SHARED_CACHE_ROOT, browsers: process.env.PLAYWRIGHT_BROWSERS_PATH, npmPrefix: process.env.NPM_CONFIG_PREFIX, path: process.env.PATH, author: process.env.GIT_AUTHOR_NAME, email: process.env.GIT_AUTHOR_EMAIL, committer: process.env.GIT_COMMITTER_NAME, committerEmail: process.env.GIT_COMMITTER_EMAIL }))"
    ],
    project: {
      workspace: "northwind"
    },
    userKey: "kim"
  });

  assert.equal(result.ok, true, result.output);
  const env = JSON.parse(result.stdout);
  assert.equal(env.shared, PACK_HOST.sharedCacheRoot);
  assert.equal(env.browsers, `${RUNTIME_PACKS}/playwright/browsers`);
  assert.equal(env.npmPrefix, path.join(currentUser.homedir, ".local"));
  const pathParts = env.path.split(":");
  assert.equal(pathParts[0], `${RUNTIME_PACKS}/policy-bin`);
  assert.equal(pathParts[1], `${RUNTIME_PACKS}/managed-bin`);
  assert.ok(pathParts.includes(path.join(currentUser.homedir, ".local", "bin")));
  assert.equal(env.author, "kim via Vibe64");
  assert.equal(env.email, "kim@northwind.users.vibe64.invalid");
  assert.equal(env.committer, "Vibe64");
  assert.equal(env.committerEmail, "vibe64@northwind.users.vibe64.invalid");
});

test("a host whose homes cannot start programs gives each login's commands its tool homes, over the server's own and never ~/.local, and a staging account keeps its home's", async (t) => {
  const work = path.join(HOST_ROOT, "work");
  useHost(t, { ...PACK_HOST, loginEnvironment: {
    env: { NPM_CONFIG_PREFIX: `${work}/%u/.tools/npm`, NPM_CONFIG_CACHE: `${work}/%u/.tools/npm-cache`,
      GOPATH: `${work}/%u/.tools/go`, GEM_HOME: `${work}/%u/.tools/gem` },
    path: [`${work}/%u/.tools/npm/bin`, `${work}/%u/.tools/go/bin`]
  } });
  const currentUser = os.userInfo();
  const tools = path.join(work, currentUser.username, ".tools");
  // The server's own PATH may carry the login's ~/.local/bin (a login shell's profile adds it, as GitHub's runners
  // have it): a program found there could not start, so the command never gets it. Tool homes the server's own
  // environment carries (its login's, from such a profile) lose to those the host names for the command's login.
  const server = { PATH: process.env.PATH, GOPATH: process.env.GOPATH, NPM_CONFIG_PREFIX: process.env.NPM_CONFIG_PREFIX };
  Object.assign(process.env, { PATH: [path.join(currentUser.homedir, ".local", "bin"), server.PATH].join(path.delimiter),
    GOPATH: "/srv/server-login/.tools/go", NPM_CONFIG_PREFIX: "/srv/server-login/.tools/npm" });
  t.after(() => {
    for (const [name, value] of Object.entries(server)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });
  const result = await runVibe64Command({
    // A command's own setting wins over the host's.
    env: { ...NO_PERSON_GIT_CONFIG_ENV, GEM_HOME: "/srv/own-gems" },
    command: process.execPath,
    args: ["-e", "const e = process.env; console.log(JSON.stringify({ npmPrefix: e.NPM_CONFIG_PREFIX, npmCache: e.NPM_CONFIG_CACHE, go: e.GOPATH, gems: e.GEM_HOME, path: e.PATH }))"],
    project: { workspace: "northwind" },
    userKey: "person"
  });
  assert.equal(result.ok, true, result.output);
  const env = JSON.parse(result.stdout);
  assert.deepEqual([env.npmPrefix, env.npmCache, env.go, env.gems],
    [path.join(tools, "npm"), path.join(tools, "npm-cache"), path.join(tools, "go"), "/srv/own-gems"]);
  const pathParts = env.path.split(":");
  for (const folder of [path.join(tools, "npm", "bin"), path.join(tools, "go", "bin")]) {
    assert.equal(pathParts.filter((part) => part === folder).length, 1, `${folder} once in ${env.path}`);
  }
  assert.ok(!pathParts.includes(path.join(currentUser.homedir, ".local", "bin")), env.path);

  const application = { username: "v64s_app", home: path.join(HOST_ROOT, "apps", "app", "home") };
  const applicationEnv = resolveCommandEnv({
    actor: { actor: "app", stagingAccount: true, user: application },
    baseEnv: { PATH: "/usr/bin" },
    request: { actor: "app", purpose: "source" },
    resolvedGitIdentityEnv: {}
  });
  assert.equal(applicationEnv.NPM_CONFIG_PREFIX, path.join(application.home, ".local"));
  assert.ok(applicationEnv.PATH.split(":").includes(path.join(application.home, ".local", "bin")));
  assert.equal(applicationEnv.GOPATH, undefined);
  assert.ok(!applicationEnv.PATH.includes(work));
});

// On a host whose homes cannot start programs, a tool that starts what it fetched into its cache (uvx, from
// $XDG_CACHE_HOME/uv) needs the cache folder the host's login environment names: in ~/.cache it fails with
// "Permission denied". The editor resolves a person's command, the exec helper runs it as that person.
test("a login environment's cache folder reaches a person's command through the exec helper, the home's only where nothing names one, and the command's own folders win", (t) => {
  const work = path.join(HOST_ROOT, "work");
  const loginEnvironment = { env: { XDG_CACHE_HOME: `${work}/%u/.cache`, GRADLE_USER_HOME: `${work}/%u/.gradle` }, path: [] };
  useHost(t, { ...PACK_HOST, loginEnvironment });
  const person = { username: "person", home: path.join(HOST_ROOT, "homes", "person") };
  const actor = { actor: "person", requiresRealUser: true, user: person };
  const resolve = (request = {}) => resolveCommandEnv({
    actor, baseEnv: { PATH: "/usr/bin" }, request: { actor: "person", purpose: "source", ...request }, resolvedGitIdentityEnv: {}
  });
  const helperRun = (env, user = person) => helperChildEnv(env, user, "daemon_user", "vibe64-command");
  const folders = (env) => [env.XDG_CACHE_HOME, env.GRADLE_USER_HOME, env.XDG_CONFIG_HOME, env.XDG_DATA_HOME];
  const named = [path.join(work, "person", ".cache"), path.join(work, "person", ".gradle"),
    path.join(person.home, ".config"), path.join(person.home, ".local", "share")];

  // The login environment's folders win over the home's, which fill in what it does not name (XDG_CONFIG_HOME).
  const editor = resolve();
  assert.deepEqual(folders(editor), named, "the editor's resolved env");
  assert.deepEqual(folders(helperRun(editor)), named, "the exec helper's env for it");
  // A command that runs with its login's own home as its credential home, as the AI's processes do.
  assert.deepEqual(folders(helperRun(resolve({ credentialHome: { home: person.home } }))), named,
    "a credential home that is the login's own");
  // The command's own folders win over the login environment's.
  const ownCache = path.join(HOST_ROOT, "own", "cache");
  const ownGradle = path.join(HOST_ROOT, "own", "gradle");
  assert.deepEqual(folders(helperRun(resolve({ credentialHome: { home: person.home, cacheRoot: ownCache },
    env: { GRADLE_USER_HOME: ownGradle } }))), [ownCache, ownGradle, ...named.slice(2)]);
  // A credential home of its own keeps its own folders apart from the login's.
  const toolHome = path.join(HOST_ROOT, "tool-home");
  const tool = resolveCommandEnv({ actor: { actor: "app", user: currentActorUser() }, baseEnv: { PATH: "/usr/bin" },
    request: { actor: "app", credentialHome: { home: toolHome, username: "tool" } }, resolvedGitIdentityEnv: {} });
  assert.deepEqual([tool.XDG_CACHE_HOME, tool.XDG_CONFIG_HOME], [path.join(toolHome, ".cache"), path.join(toolHome, ".config")]);
  // The exec helper gives the home's folders only for those the command names none of, or names relative.
  assert.deepEqual(folders(helperRun({ PATH: "/usr/bin", XDG_CACHE_HOME: named[0], XDG_DATA_HOME: "relative/share" })),
    [named[0], undefined, ...named.slice(2)]);
  // A staging account's stay in its own area.
  const application = { username: "v64s_app", home: path.join(HOST_ROOT, "apps", "app", "home"), stagingAccount: {} };
  assert.equal(helperRun({ PATH: "/usr/bin", XDG_CACHE_HOME: named[0] }, application).XDG_CACHE_HOME,
    path.join(application.home, ".cache"));

  // Without a login environment the home's own folders apply.
  configureVibe64Host(PACK_HOST);
  assert.deepEqual(folders(helperRun(resolve())),
    [path.join(person.home, ".cache"), undefined, ...named.slice(2)]);
});

test("execution gateway gives Codex commands only their declared database env, fallback git identity, shared browser runtime, and actor HOME", async () => {
  const currentUser = os.userInfo();
  const result = await runVibe64Command({
    env: NO_PERSON_GIT_CONFIG_ENV,
    actor: "app",
    command: process.execPath,
    args: [
      "-e",
      [
        "console.log(JSON.stringify({",
        "home: process.env.HOME,",
        "dbHost: process.env.DB_HOST,",
        "dbName: process.env.DB_NAME,",
        "mysqlHost: process.env.MYSQL_HOST,",
        "mysqlDatabase: process.env.MYSQL_DATABASE,",
        "mysqlPort: process.env.MYSQL_TCP_PORT,",
        "mysqlUser: process.env.VIBE64_MYSQL_USER,",
        "browsers: process.env.PLAYWRIGHT_BROWSERS_PATH,",
        "author: process.env.GIT_AUTHOR_NAME,",
        "authorEmail: process.env.GIT_AUTHOR_EMAIL,",
        "committer: process.env.GIT_COMMITTER_NAME,",
        "committerEmail: process.env.GIT_COMMITTER_EMAIL",
        "}));"
      ].join("")
    ],
    project: {
      databaseEnv: {
        DB_CLIENT: "mysql2",
        DB_HOST: "127.0.0.1",
        DB_NAME: "northwind_books",
        DB_PASSWORD: "secret",
        DB_PORT: "24712",
        DB_USER: "vibe64_dev_app"
      },
      workspace: "northwind"
    },
    purpose: "codex",
    userKey: "kim"
  });

  assert.equal(result.ok, true, result.output);
  assert.deepEqual(JSON.parse(result.stdout), {
    author: "kim via Vibe64",
    authorEmail: "kim@northwind.users.vibe64.invalid",
    browsers: `${RUNTIME_PACKS}/playwright/browsers`,
    committer: "Vibe64",
    committerEmail: "vibe64@northwind.users.vibe64.invalid",
    dbHost: "127.0.0.1",
    dbName: "northwind_books",
    home: currentUser.homedir,
  });
});

test("execution gateway gives Codex PTY terminals the same declared DB, Git identity, browser runtime, and HOME env", async () => {
  const currentUser = os.userInfo();
  const namespace = `gateway-codex-env-${Date.now()}`;
  const result = await runVibe64Command({
    env: NO_PERSON_GIT_CONFIG_ENV,
    actor: "app",
    command: process.execPath,
    args: [
      "-e",
      [
        "console.log('VIBE64_ENV:' + JSON.stringify({",
        "home: process.env.HOME,",
        "dbHost: process.env.DB_HOST,",
        "dbName: process.env.DB_NAME,",
        "mysqlHost: process.env.MYSQL_HOST,",
        "mysqlDatabase: process.env.MYSQL_DATABASE,",
        "browsers: process.env.PLAYWRIGHT_BROWSERS_PATH,",
        "author: process.env.GIT_AUTHOR_NAME,",
        "authorEmail: process.env.GIT_AUTHOR_EMAIL",
        "}));"
      ].join("")
    ],
    mode: "pty",
    project: {
      databaseEnv: {
        DB_CLIENT: "mysql2",
        DB_HOST: "127.0.0.1",
        DB_NAME: "northwind_books"
      },
      workspace: "northwind"
    },
    purpose: "codex",
    terminal: {
      commandPreview: "codex-env",
      namespace
    },
    userKey: "kim"
  });

  assert.equal(result.ok, true, result.error || "");
  try {
    const snapshot = await waitForTerminalOutput(result.id, namespace, "VIBE64_ENV:");
    const match = String(snapshot.output || "").match(/VIBE64_ENV:(\{[^\r\n]+\})/u);
    assert.ok(match, snapshot.output);
    assert.deepEqual(JSON.parse(match[1]), {
      author: "kim via Vibe64",
      authorEmail: "kim@northwind.users.vibe64.invalid",
      browsers: `${RUNTIME_PACKS}/playwright/browsers`,
      dbHost: "127.0.0.1",
      dbName: "northwind_books",
      home: currentUser.homedir,
    });
  } finally {
    await closeTerminalSession(result.id, {
      namespace
    });
  }
});

test("execution gateway gives detached Codex app-server commands the shared browser runtime and fallback identity", async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "v64-detached-codex-env-"));
  try {
    const outputPath = path.join(tempDir, "env.json");
    const result = await runVibe64Command({
      env: NO_PERSON_GIT_CONFIG_ENV,
      actor: "app",
      allowedRoots: [tempDir],
      command: process.execPath,
      args: [
        "-e",
        [
          "require('node:fs').writeFileSync(",
          JSON.stringify(outputPath),
          ", JSON.stringify({",
          "browsers: process.env.PLAYWRIGHT_BROWSERS_PATH,",
          "author: process.env.GIT_AUTHOR_NAME,",
          "authorEmail: process.env.GIT_AUTHOR_EMAIL,",
          "committer: process.env.GIT_COMMITTER_NAME,",
          "committerEmail: process.env.GIT_COMMITTER_EMAIL",
          "}));"
        ].join("")
      ],
      cwd: tempDir,
      envPolicy: "auth",
      mode: "detached",
      project: {
        workspace: "northwind"
      },
      purpose: "codex",
      runtimes: ["node26", "git", "playwright"],
      session: {
        metadata: {
          session_git_command_actor_user_key: "kim"
        },
        sessionId: "session-1",
        targetRoot: tempDir
      },
      userKey: "kim"
    });

    assert.equal(result.ok, true, result.error || result.output);
    assert.deepEqual(JSON.parse(await waitForFile(outputPath)), {
      author: "kim via Vibe64",
      authorEmail: "kim@northwind.users.vibe64.invalid",
      browsers: `${RUNTIME_PACKS}/playwright/browsers`,
      committer: "Vibe64",
      committerEmail: "vibe64@northwind.users.vibe64.invalid"
    });
  } finally {
    await rm(tempDir, {
      force: true,
      recursive: true
    });
  }
});

test("execution gateway does not let request env override shared tool cache policy", async () => {
  const result = await runVibe64Command({
    command: process.execPath,
    args: [
      "-e",
      "console.log(JSON.stringify({ shared: process.env.VIBE64_SHARED_CACHE_ROOT, browsers: process.env.PLAYWRIGHT_BROWSERS_PATH, skipDownload: process.env.PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD }))"
    ],
    env: {
      PLAYWRIGHT_BROWSERS_PATH: "/tmp/wrong-playwright",
      PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD: "0",
      VIBE64_SHARED_CACHE_ROOT: "/tmp/wrong-cache"
    }
  });

  assert.equal(result.ok, true, result.output);
  assert.deepEqual(JSON.parse(result.stdout), {
    browsers: `${RUNTIME_PACKS}/playwright/browsers`,
    shared: PACK_HOST.sharedCacheRoot,
    skipDownload: "1"
  });
});

test("execution gateway owner-user actor exposes matching real-user env", async (t) => {
  inAccountsOwnGroup(t);
  const currentUser = os.userInfo();
  const result = await runVibe64Command({
    actor: "owner-user",
    command: process.execPath,
    args: [
      "-e",
      "console.log(JSON.stringify({ home: process.env.HOME, logname: process.env.LOGNAME, user: process.env.USER }))"
    ],
    userKey: currentUser.username
  });

  assert.equal(result.ok, true, result.output);
  assert.deepEqual(JSON.parse(result.stdout), {
    home: currentUser.homedir,
    logname: currentUser.username,
    user: currentUser.username
  });
});

test("execution gateway forbids a human filesystem actor inside managed session source", async () => {
  const currentUser = os.userInfo();
  const sourceRoot = await mkdtemp(path.join(os.tmpdir(), "vibe64-managed-source-actor-"));
  try {
    const result = await runVibe64Command({
      actor: "owner-user",
      allowedRoots: [sourceRoot],
      command: process.execPath,
      cwd: sourceRoot,
      args: ["-e", "console.log('must-not-run')"],
      session: {
        sessionId: "session-1",
        sourceRoot
      },
      userKey: currentUser.username
    });

    assert.equal(result.ok, false);
    assert.equal(result.code, "vibe64_command_managed_source_real_user_forbidden");
    assert.match(result.error, /must run as the editor's own user/u);
  } finally {
    await rm(sourceRoot, {
      force: true,
      recursive: true
    });
  }
});

test("managed source actor policy permits the daemon and rejects a real user", () => {
  const sourceRoot = path.join(os.tmpdir(), "vibe64-source-policy");
  assert.doesNotThrow(() => assertManagedSourceFilesystemActor({
    requiresRealUser: false
  }, {
    session: { sourceRoot }
  }, sourceRoot));
  assert.throws(() => assertManagedSourceFilesystemActor({
    requiresRealUser: true
  }, {
    session: { sourceRoot }
  }, path.join(sourceRoot, "nested")), {
    code: "vibe64_command_managed_source_real_user_forbidden"
  });
  // A child whose name starts with ".." is still inside the source.
  assert.throws(() => assertManagedSourceFilesystemActor({
    requiresRealUser: true
  }, {
    session: { sourceRoot }
  }, path.join(sourceRoot, "..cache")), {
    code: "vibe64_command_managed_source_real_user_forbidden"
  });
  assert.doesNotThrow(() => assertManagedSourceFilesystemActor({
    requiresRealUser: true
  }, {
    session: { sourceRoot }
  }, path.join(sourceRoot, "..", "sibling")));
});

test("execution path containment treats a \"..name\" child as inside", () => {
  const root = path.join(os.tmpdir(), "vibe64-containment");
  assert.equal(pathInsideOrEqual(root, root), true);
  assert.equal(pathInsideOrEqual(root, path.join(root, "..cache", "file")), true);
  assert.equal(pathInsideOrEqual(root, path.join(root, "..")), false);
  assert.equal(pathInsideOrEqual(root, path.join(root, "..", "sibling")), false);
  assert.equal(pathInsideOrEqual(root, ""), false);
});

test("execution gateway permits same-user direct execution only on a host without a helper", (t) => {
  const currentUser = os.userInfo();
  const actor = {
    requiresRealUser: true,
    user: {
      gid: process.getgid(),
      home: currentUser.homedir,
      uid: process.getuid(),
      username: currentUser.username
    }
  };

  assert.equal(hostIsManaged(), false);
  assert.equal(realUserActorRequiresInstalledHelper(actor), false);
  // Workspace env names say nothing about the host; only its profile does.
  const previousWorkspace = process.env.VIBE64_WORKSPACE;
  process.env.VIBE64_WORKSPACE = "northwind";
  t.after(() => {
    if (previousWorkspace === undefined) delete process.env.VIBE64_WORKSPACE;
    else process.env.VIBE64_WORKSPACE = previousWorkspace;
  });
  assert.equal(hostIsManaged(), false);
  assert.equal(realUserActorRequiresInstalledHelper(actor), false);
  useHost(t, MANAGED_HOST);
  assert.equal(hostIsManaged(), true);
  assert.equal(realUserActorRequiresInstalledHelper(actor), true);
  assert.equal(realUserActorRequiresInstalledHelper({ ...actor, requiresRealUser: false }), false);
});

test("execution gateway bars same-user detached real-user commands on a managed host", async (t) => {
  const currentUser = os.userInfo();
  useHost(t, MANAGED_HOST);
  const result = await runVibe64Command({
    actor: "owner-user",
    command: process.execPath,
    args: [
      "-e",
      "console.log('should-not-run')"
    ],
    execution: {
      ownerId: "managed-detached-test"
    },
    mode: "detached",
    userKey: currentUser.username
  });

  assert.equal(result.ok, false);
  assert.equal(result.code, "vibe64_command_detached_real_user_unsupported");
  assert.match(result.error, /helper is required/u);
});

test("execution gateway gives terminal and Codex the same shared Playwright runtime env", async () => {
  const command = process.execPath;
  const args = [
    "-e",
    "console.log(process.env.PLAYWRIGHT_BROWSERS_PATH)"
  ];
  const terminal = await runVibe64Command({
    args,
    command,
    purpose: "terminal"
  });
  const codex = await runVibe64Command({
    args,
    command,
    purpose: "codex"
  });

  assert.equal(terminal.ok, true, terminal.output);
  assert.equal(codex.ok, true, codex.output);
  assert.equal(terminal.stdout.trim(), `${RUNTIME_PACKS}/playwright/browsers`);
  assert.equal(codex.stdout.trim(), terminal.stdout.trim());
});

test("execution gateway gives preview and terminal commands the same runtime PATH policy", async () => {
  const args = [
    "-e",
    "console.log(process.env.PATH)"
  ];
  const terminal = await runVibe64Command({
    args,
    command: process.execPath,
    purpose: "terminal",
    runtimes: ["node26", "git", "mysql", "playwright"]
  });
  const preview = await runVibe64Command({
    args,
    command: process.execPath,
    envPolicy: "preview",
    purpose: "preview",
    runtimes: ["node26", "git", "mysql", "playwright"]
  });

  assert.equal(terminal.ok, true, terminal.output);
  assert.equal(preview.ok, true, preview.output);
  assert.equal(preview.stdout.trim(), terminal.stdout.trim());
});

test("standalone capture and dynamic PTY find tools on the launching shell PATH", async (t) => {
  inAccountsOwnGroup(t);
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-local-tool-path-"));
  t.after(() => rm(root, { force: true, recursive: true }));
  await writeExecutable(path.join(root, "local-editor-tool"), "#!/bin/sh\nprintf 'local-tool-found:%s\\n' \"$TERMINAL_ID\"\n");
  const command = { command: "local-editor-tool", runtimes: [], baseEnv: { PATH: root } };
  const capture = await runVibe64Command(command);
  assert.equal(capture.ok, true, capture.output);
  assert.match(capture.stdout, /local-tool-found:/u);

  // Isolated assistants supply prepared paths without the launching shell PATH.
  const previousPath = process.env.PATH;
  process.env.PATH = root;
  try {
    const isolated = await runVibe64Command({
      command: "local-editor-tool", runtimes: [], inheritProcessEnv: false,
      baseEnv: { PATH: "/usr/bin:/bin" }
    });
    assert.equal(isolated.ok, true, isolated.output);
    assert.match(isolated.stdout, /local-tool-found:/u);
  } finally {
    if (previousPath === undefined) delete process.env.PATH;
    else process.env.PATH = previousPath;
  }

  const namespace = `local-tool-path-${Date.now()}`;
  const terminal = await runVibe64Command({
    ...command,
    mode: "pty",
    env: ({ id }) => ({ TERMINAL_ID: id }),
    terminal: { namespace }
  });
  try {
    assert.equal(terminal.ok, true, terminal.output);
    const snapshot = await waitForTerminalOutput(terminal.id, namespace, "local-tool-found:");
    assert.ok(snapshot.output.includes(`local-tool-found:${terminal.id}`), snapshot.output);
  } finally {
    if (terminal.id) await closeTerminalSession(terminal.id, { namespace });
  }
});

test("PTY terminals get exactly the gateway env, never the server's own variables", async (t) => {
  const saved = { GH_TOKEN: process.env.GH_TOKEN, VIBE64_TEST_SERVER_ONLY: process.env.VIBE64_TEST_SERVER_ONLY };
  process.env.GH_TOKEN = "server-github-token";
  process.env.VIBE64_TEST_SERVER_ONLY = "server-only";
  t.after(() => {
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });
  const namespace = `gateway-pty-exact-env-${Date.now()}`;
  const terminal = await runVibe64Command({
    command: process.execPath,
    args: ["-e", "console.log('PTY_ENV:' + JSON.stringify({ token: process.env.GH_TOKEN || '', " +
      "serverOnly: process.env.VIBE64_TEST_SERVER_ONLY || '', term: process.env.TERM || '' }))"],
    inheritProcessEnv: false,
    baseEnv: { PATH: "/usr/bin:/bin" },
    mode: "pty",
    runtimes: [],
    terminal: { namespace }
  });
  try {
    assert.equal(terminal.ok, true, terminal.output || terminal.error);
    const snapshot = await waitForTerminalOutput(terminal.id, namespace, "PTY_ENV:");
    const match = String(snapshot.output || "").match(/PTY_ENV:(\{[^\r\n]+\})/u);
    assert.ok(match, snapshot.output);
    assert.deepEqual(JSON.parse(match[1]), { token: "", serverOnly: "", term: "xterm-color" });
  } finally {
    if (terminal.id) await closeTerminalSession(terminal.id, { namespace });
  }
});

test("commands never get the server's own NODE_ENV, and the project's own NODE_ENV still applies", async (t) => {
  // A host that serves the editor in production mode.
  const saved = process.env.NODE_ENV;
  process.env.NODE_ENV = "production";
  t.after(() => {
    if (saved === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = saved;
  });
  const print = "process.stdout.write('NODE_ENV:' + (process.env.NODE_ENV ?? 'unset'))";
  async function nodeEnv(request) {
    const result = await runVibe64Command({ command: process.execPath, args: ["-e", print], ...request });
    assert.equal(result.ok, true, result.output);
    return result.stdout;
  }
  // Inherited from the server, or handed over as a caller's base env.
  assert.equal(await nodeEnv({}), "NODE_ENV:unset");
  assert.equal(await nodeEnv({ purpose: "staging" }), "NODE_ENV:unset");
  assert.equal(await nodeEnv({ inheritProcessEnv: false, baseEnv: { NODE_ENV: "production" } }), "NODE_ENV:unset");
  // What the project sets: its Env (Stack defaults and Development Env), a
  // launch's or terminal's own env, and its Staging Env.
  assert.equal(await nodeEnv({ envPolicy: "project", project: { runtimeConfigEnv: { NODE_ENV: "development" } } }), "NODE_ENV:development");
  assert.equal(await nodeEnv({ env: { NODE_ENV: "test" } }), "NODE_ENV:test");
  assert.equal(await nodeEnv({ envPolicy: "staging", purpose: "staging", project: { stagingEnv: { NODE_ENV: "staging" } } }), "NODE_ENV:staging");
  // A terminal or Preview (PTY) starts from the same env.
  const namespace = `gateway-pty-node-env-${Date.now()}`;
  const terminal = await runVibe64Command({ command: process.execPath, args: ["-e", print], mode: "pty", runtimes: [], terminal: { namespace } });
  try {
    assert.equal(terminal.ok, true, terminal.output || terminal.error);
    const snapshot = await waitForTerminalOutput(terminal.id, namespace, "NODE_ENV:");
    assert.match(String(snapshot.output || ""), /NODE_ENV:unset/u);
  } finally {
    if (terminal.id) await closeTerminalSession(terminal.id, { namespace });
  }
});

test("everything a session runs gets APP_ENV=development and V64_MACHINE_PROFILE=development, Preview NODE_ENV=development by default, and a staging command only its host's", async (t) => {
  // A host that serves the editor itself as a production application, on a machine profile of its own (an editor
  // started by a session's Preview has the session's development profile).
  const saved = { APP_ENV: process.env.APP_ENV, V64_MACHINE_PROFILE: process.env.V64_MACHINE_PROFILE };
  Object.assign(process.env, { APP_ENV: "production", V64_MACHINE_PROFILE: "editor-machine" });
  t.after(() => {
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });
  const print = "process.stdout.write(JSON.stringify([process.env.APP_ENV ?? 'unset', process.env.NODE_ENV ?? 'unset', "
    + "process.env.V64_MACHINE_PROFILE ?? 'unset']))";
  async function modes(request) {
    const result = await runVibe64Command({ command: process.execPath, args: ["-e", print], ...request });
    assert.equal(result.ok, true, result.output);
    return JSON.parse(result.stdout);
  }
  assert.deepEqual(await modes({}), ["development", "unset", "development"]);
  assert.deepEqual(await modes({ purpose: "assistant" }), ["development", "unset", "development"]);
  // Preview runs on the workspace's development profile, which its Workspace setup prepared.
  assert.deepEqual(await modes({ purpose: "preview", envPolicy: "preview" }), ["development", "development", "development"]);
  // The project's Env and a launch may change Preview's NODE_ENV, never APP_ENV or the machine profile.
  assert.deepEqual(await modes({ purpose: "preview", envPolicy: "preview",
    project: { runtimeConfigEnv: { APP_ENV: "production", NODE_ENV: "production", V64_MACHINE_PROFILE: "machine" } } }),
  ["development", "production", "development"]);
  assert.deepEqual(await modes({ purpose: "preview", env: { APP_ENV: "staging", NODE_ENV: "test" } }), ["development", "test", "development"]);
  // A staging command gets only what its Staging Env says, never the editor's own.
  assert.deepEqual(await modes({ envPolicy: "staging", purpose: "staging" }), ["unset", "unset", "unset"]);
  assert.deepEqual(await modes({ envPolicy: "staging", purpose: "staging",
    project: { stagingEnv: { APP_ENV: "staging", NODE_ENV: "production", V64_MACHINE_PROFILE: "development" } } }),
  ["staging", "production", "development"]);
});

// Incident 2026-11-21: a host signed people in to the editor itself with a one-time pass (AUTH_PASS_PUBLIC_KEY,
// _AUDIENCE, _RESOURCE in the editor's own env). Every Preview inherited them, and a project on a JSKIT whose local
// sign-in refuses to start with a pass key but nothing to name its accounts could not start its Preview at all.
test("the editor's own sign-in settings never reach what a session runs, and a project's own AUTH_* still do", async (t) => {
  const editor = {
    AUTH_PASS_AUDIENCE: "editor-audience",
    AUTH_PASS_PUBLIC_KEY: "editor-public-key",
    AUTH_PASS_RESOURCE: "editor-workspace",
    // The editor's own GIT_CONFIG_* (a host's safe directories, say) never come with them either.
    GIT_CONFIG_COUNT: "3",
    GIT_CONFIG_KEY_0: "safe.directory",
    GIT_CONFIG_VALUE_0: "/editor"
  };
  const saved = Object.fromEntries(Object.keys(editor).map((name) => [name, process.env[name]]));
  Object.assign(process.env, editor);
  // The project's runtime root is below its state root's projects folder, as the editor keeps it, so its Development Env
  // values are in that state's private folder (privateStores.js's privateProjectRoot).
  const stateRoot = await mkdtemp(path.join(os.tmpdir(), "v64-gateway-auth-env-"));
  const projectRuntimeRoot = path.join(stateRoot, "projects", "shop");
  t.after(async () => {
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    await rm(stateRoot, { force: true, recursive: true });
  });
  const names = ["AUTH_PASS_PUBLIC_KEY", "AUTH_PASS_AUDIENCE", "AUTH_PASS_RESOURCE", "AUTH_GOOGLE_CLIENT_ID",
    "AUTH_LOCAL_STORE_DIR", "GIT_CONFIG_COUNT", "GIT_CONFIG_KEY_0"];
  const print = `process.stdout.write('AUTH_ENV:' + JSON.stringify(Object.fromEntries(${JSON.stringify(names)}
    .map((name) => [name, process.env[name] ?? "unset"]))))`;
  const expected = (values = {}) => ({ ...Object.fromEntries(names.map((name) => [name, "unset"])),
    GIT_CONFIG_COUNT: "0", ...values });
  async function authEnv(request) {
    const result = await runVibe64Command({ command: process.execPath, args: ["-e", print], ...request });
    assert.equal(result.ok, true, result.output);
    return JSON.parse(result.stdout.replace(/^AUTH_ENV:/u, ""));
  }
  // Inherited from the editor, handed over as a caller's base env (as an agent's own env is), in Preview and on
  // Staging alike.
  assert.deepEqual(await authEnv({}), expected());
  assert.deepEqual(await authEnv({ purpose: "preview", envPolicy: "preview" }), expected());
  assert.deepEqual(await authEnv({ inheritProcessEnv: false, baseEnv: { ...editor, PATH: process.env.PATH } }), expected());
  assert.deepEqual(await authEnv({ envPolicy: "staging", purpose: "staging" }), expected());
  // A project's own come from its Development Env, an empty value included (it turns pass sign-in off), ...
  await saveEnvUserValues({
    environment: RUNTIME_CONFIG_SCOPES.DEV,
    projectRuntimeRoot,
    values: {
      AUTH_GOOGLE_CLIENT_ID: { secret: false, value: "project-client" },
      AUTH_PASS_PUBLIC_KEY: { secret: true, value: "" }
    }
  });
  const runtimeConfig = runtimeConfigEnv((await readEnvUserValues({ projectRuntimeRoot })).records);
  assert.deepEqual(await authEnv({ purpose: "preview", envPolicy: "preview", project: { runtimeConfigEnv: runtimeConfig } }),
    expected({ AUTH_GOOGLE_CLIENT_ID: "project-client", AUTH_PASS_PUBLIC_KEY: "" }));
  // ... a launch's or terminal's own env, and a Staging Env.
  assert.deepEqual(await authEnv({ purpose: "preview", envPolicy: "preview", env: { AUTH_LOCAL_STORE_DIR: ".jskit/auth" } }),
    expected({ AUTH_LOCAL_STORE_DIR: ".jskit/auth" }));
  assert.deepEqual(await authEnv({ envPolicy: "staging", purpose: "staging",
    project: { stagingEnv: { AUTH_PASS_PUBLIC_KEY: "staging-key" } } }), expected({ AUTH_PASS_PUBLIC_KEY: "staging-key" }));
  // A terminal or Preview (PTY) starts from the same env.
  const namespace = `gateway-pty-auth-env-${Date.now()}`;
  const terminal = await runVibe64Command({ command: process.execPath, args: ["-e", print], mode: "pty",
    purpose: "preview", envPolicy: "preview", project: { runtimeConfigEnv: runtimeConfig }, runtimes: [], terminal: { namespace } });
  try {
    assert.equal(terminal.ok, true, terminal.output || terminal.error);
    const snapshot = await waitForTerminalOutput(terminal.id, namespace, "}");
    const match = String(snapshot.output || "").match(/AUTH_ENV:(\{[^\r\n]+\})/u);
    assert.ok(match, snapshot.output);
    assert.deepEqual(JSON.parse(match[1]), expected({ AUTH_GOOGLE_CLIENT_ID: "project-client", AUTH_PASS_PUBLIC_KEY: "" }));
  } finally {
    if (terminal.id) await closeTerminalSession(terminal.id, { namespace });
  }
});

// 24 Nov: a managed host's terminals and session commands carried the editor's own service environment: the host's
// variables for the app, the editor's address (HOST, PORT, its public domain), its database and its settings.
test("a managed host's editor environment never reaches what a session runs, but what a session needs, and a Preview its addresses", (t) => {
  const kept = {
    GENESIS_PARSER_ROOT: "/srv/editor/genesis-parsers",
    HTTPS_PROXY: "http://proxy.internal:3128",
    LANG: "C.UTF-8",
    LC_TIME: "C.UTF-8",
    PHP_INI_SCAN_DIR: "/srv/packs/php/lib",
    VIBE64_WORKSPACE: "acme"
  };
  const addresses = {
    VIBE64_PREVIEW_PUBLIC_DOMAIN: "acme.apps.example",
    VIBE64_PUBLIC_PROTOCOL: "https",
    VIBE64_PUBLIC_USER_DOMAIN: "studio.example"
  };
  const dropped = {
    DATABASE_URL: "mysql://editor:editor-password@127.0.0.1/editor",
    DB_HOST: "editor-db",
    DB_PASSWORD: "editor-password",
    HOST: "0.0.0.0",
    // JSKIT's mark on a browser test server, which `jskit browser tests` gives the editor when Vibe64's own browser
    // tests start it: only APP_ENV=test takes it, so a Development command or Preview of a project's JSKIT app that
    // inherited it would stop at its start, and a project's test server would lift its rate limits.
    JSKIT_BROWSER_TEST_SERVER: "1",
    // The editor's say-so that it runs as one server, which its features get: a project's JSKIT app on Staging or
    // Production says that of itself.
    JSKIT_ASSISTANT_CONVERSATIONS_STAGING_OR_PRODUCTION_ACK: "true",
    // The addresses a hosting provider's edge reaches the editor from, which the editor believes as JSKIT reads them.
    MOBILYNET_EDGE_ADDRESSES: "10.64.3.1",
    PORT: "3000",
    SERVICE_APP_RUN: "editor-app-run",
    SERVICE_APP_SETTINGS: "editor-app-run/settings.json",
    TRUSTED_PROXIES: "10.0.0.0/8",
    UV_USE_IO_URING: "0",
    VIBE64_ACCOUNT_ORIGIN: "https://accounts.example",
    VIBE64_RUNTIME_NAMESPACE: "acme",
    VIBE64_STAGING_SSH_POLICY_LINE: "AuthorizedKeysFile editor-keys/%u"
  };
  const editor = { ...kept, ...addresses, ...dropped };
  const saved = Object.fromEntries(Object.keys(editor).map((name) => [name, process.env[name]]));
  Object.assign(process.env, editor);
  t.after(() => {
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });
  const actor = { actor: "app", user: currentActorUser() };
  const resolve = (baseEnv, request) => resolveCommandEnv({ actor, baseEnv, request: { actor: "app", ...request },
    resolvedGitIdentityEnv: {} });
  const names = Object.keys(editor);
  const editorPart = (env) => Object.fromEntries(names.filter((name) => env[name] !== undefined).map((name) => [name, env[name]]));

  useHost(t, MANAGED_HOST);
  // A terminal or command started from the editor's environment.
  const terminal = resolve({ ...process.env }, { envPolicy: "session", purpose: "terminal" });
  assert.deepEqual(editorPart(terminal), kept);
  // An agent started from it, and a command the agent runs with its own environment: what the agent set itself
  // stays, the editor's own does not come back with it, and the project's Env still applies.
  const agent = resolve({ ...process.env, PROVIDER_HOME: "/srv/agent" }, { envPolicy: "auth", purpose: "codex" });
  assert.deepEqual(editorPart(agent), kept);
  const agentCommand = resolve({ ...agent, VIBE64_PUBLIC_USER_DOMAIN: "the-agents-own.example" }, {
    envPolicy: "session",
    project: { runtimeConfigEnv: { DB_HOST: "project-db", PORT: "5173" } },
    purpose: "terminal"
  });
  assert.equal(agentCommand.PROVIDER_HOME, "/srv/agent");
  assert.deepEqual(editorPart(agentCommand), { ...kept, DB_HOST: "project-db", PORT: "5173",
    VIBE64_PUBLIC_USER_DOMAIN: "the-agents-own.example" });
  // A Preview, which may be an editor served behind this one, takes the addresses too, and nothing else.
  const preview = resolve({ ...process.env }, { envPolicy: "preview", purpose: "preview" });
  assert.deepEqual(editorPart(preview), { ...kept, ...addresses });
  // The exec helper runs a person's command with what the editor resolved for it.
  const person = { username: "person", home: path.join(HOST_ROOT, "homes", "person") };
  const personCommand = resolveCommandEnv({ actor: { actor: "person", requiresRealUser: true, user: person },
    baseEnv: { ...process.env }, request: { actor: "person", envPolicy: "session", purpose: "terminal" },
    resolvedGitIdentityEnv: {} });
  assert.deepEqual(editorPart(helperChildEnv(personCommand, person, "daemon_user", "vibe64-command")), kept);
  // The features' env, which a caller may start a process from, holds the one-server say-so with a value the editor's
  // process env lacks: a command started from it still drops it.
  const fromFeatures = resolve({ JSKIT_ASSISTANT_CONVERSATIONS_STAGING_OR_PRODUCTION_ACK: "from-the-features" },
    { envPolicy: "session", purpose: "terminal" });
  assert.equal(Object.hasOwn(fromFeatures, "JSKIT_ASSISTANT_CONVERSATIONS_STAGING_OR_PRODUCTION_ACK"), false);

  // A standalone editor's environment is its person's own shell, but for the editor's own address and server settings.
  configureVibe64Host(PACK_HOST);
  const { HOST: _host, PORT: _port, TRUSTED_PROXIES: _proxies, MOBILYNET_EDGE_ADDRESSES: _edge,
    JSKIT_BROWSER_TEST_SERVER: _browserTestServer, JSKIT_ASSISTANT_CONVERSATIONS_STAGING_OR_PRODUCTION_ACK: _oneServer,
    ...standalone } = editor;
  assert.deepEqual(editorPart(resolve({ ...process.env }, { envPolicy: "session", purpose: "terminal" })), standalone);
});

test("PTY env factories see the execution id like every other gateway command", async () => {
  const namespace = `gateway-pty-execution-id-${Date.now()}`;
  const terminal = await runVibe64Command({
    command: process.execPath,
    args: ["-e", "console.log('PTY_IDS:' + process.env.VIBE64_EXECUTION_ID + '|' + process.env.TERMINAL_ID)"],
    env: ({ id }) => ({ TERMINAL_ID: id }),
    mode: "pty",
    runtimes: [],
    terminal: { namespace }
  });
  try {
    assert.equal(terminal.ok, true, terminal.output || terminal.error);
    assert.ok(terminal.execution?.id);
    const snapshot = await waitForTerminalOutput(terminal.id, namespace, "PTY_IDS:");
    assert.ok(snapshot.output.includes(`PTY_IDS:${terminal.execution.id}|${terminal.id}`), snapshot.output);
  } finally {
    if (terminal.id) await closeTerminalSession(terminal.id, { namespace });
  }
});

test("a provider's runLocal sets a PTY's env exactly", async () => {
  const namespace = `gateway-pty-runlocal-env-${Date.now()}`;
  const release = installVibe64ManagedExecutionProvider({
    runCommand: async (request, context) => {
      policyEnv = context.env;
      return context.runLocal({
        ...request,
        env: {},
        envFactory: null,
        command: process.execPath,
        args: ["-e", "console.log('PTY_ENV:' + JSON.stringify(process.env))"]
      }, {
        actor: { actor: "daemon", requiresRealUser: false },
        env: { ONLY: "1" },
        requiresHelper: false
      });
    },
    stopExecution: async () => ({ ok: true })
  });
  let policyEnv = {};
  let terminal = {};
  try {
    terminal = await runVibe64Command({
      command: "tool",
      env: () => ({ FACTORY_OUTPUT: "factory" }),
      mode: "pty",
      project: {
        databaseEnv: { DB_CLIENT: "mysql2", DB_PASSWORD: "policy-secret" },
        workspace: "northwind"
      },
      purpose: "codex",
      runtimes: [],
      terminal: { namespace }
    });
    assert.equal(terminal.ok, true, terminal.output || terminal.error);
    assert.equal(policyEnv.DB_PASSWORD, "policy-secret");
    const snapshot = await waitForTerminalOutput(terminal.id, namespace, "PTY_ENV:");
    const match = String(snapshot.output || "").match(/PTY_ENV:(\{[^\r\n]+\})/u);
    assert.ok(match, snapshot.output);
    const childEnv = JSON.parse(match[1]);
    assert.equal(childEnv.ONLY, "1");
    assert.equal(childEnv.FACTORY_OUTPUT, undefined);
    assert.equal(childEnv.DB_PASSWORD, undefined);
    assert.equal(childEnv.VIBE64_EXECUTION_ID, undefined);
  } finally {
    release();
    if (terminal.id) await closeTerminalSession(terminal.id, { namespace });
  }
});

test("managed execution does not inherit the launching shell PATH", async () => {
  const customPath = "/tmp/standalone-only-tools";
  const release = installVibe64ManagedExecutionProvider({
    runCommand: async (_request, context) => ({ ok: true, path: context.env.PATH }),
    stopExecution: async () => ({ ok: true })
  });
  try {
    const result = await runVibe64Command({
      command: "tool", runtimes: [], baseEnv: { PATH: customPath }
    });
    assert.equal(result.ok, true);
    assert.ok(!result.path.split(":").includes(customPath));
  } finally {
    release();
  }
  // A host whose profile declares a helper is managed without any provider.
  configureVibe64Host(MANAGED_HOST);
  try {
    const managedHost = await runVibe64Command({
      command: process.execPath,
      args: ["-e", "console.log(process.env.PATH)"],
      runtimes: [],
      baseEnv: { PATH: customPath }
    });
    assert.equal(managedHost.ok, true, managedHost.output);
    assert.ok(!managedHost.stdout.trim().split(":").includes(customPath));
  } finally {
    configureVibe64Host(PACK_HOST);
  }
});

// A command that runs with a Staging Env file (a Staging app's integration setup) starts from no environment of the
// editor's, where a host's runtime pack folder was otherwise inherited, yet its PATH starts with the packs' tool
// wrappers (policy-bin's npm), which find their pack by VIBE64_RUNTIME_PACK_ROOT alone.
test("a command run with a Staging Env file is told the runtime pack folder its PATH's tool wrappers come from", async () => {
  let seen = null;
  const release = installVibe64ManagedExecutionProvider({
    runCommand: async (_request, context) => {
      seen = context.env;
      return { ok: true, output: "" };
    },
    stopExecution: async () => ({ ok: true })
  });
  try {
    const result = await runVibe64Command({
      actor: "app",
      allowedRoots: [HOST_ROOT],
      args: ["run", "integration-setup"],
      command: "npm",
      cwd: HOST_ROOT,
      envPolicy: "staging",
      purpose: "source-editor",
      runtimes: ["node26"],
      stagingEnvironmentFile: path.join(HOST_ROOT, "handover", "r1", "environment")
    });
    assert.equal(result.ok, true, result.error);
  } finally {
    release();
  }
  assert.equal(seen.PATH.split(":")[0], path.join(RUNTIME_PACKS, "policy-bin"));
  assert.equal(seen.VIBE64_RUNTIME_PACK_ROOT, RUNTIME_PACKS);
});

test("execution gateway preserves database env names without projecting aliases", async () => {
  assert.deepEqual(databaseEnv({ DB_PASSWORD: "" }), { DB_PASSWORD: "" });
  assert.deepEqual(databaseEnv({
    DB_CLIENT: "mysql2",
    DB_HOST: "127.0.0.1",
    DB_NAME: "tenant_app",
    DB_PASSWORD: "secret",
    DB_PORT: "3307",
    DB_USER: "vibe64_dev_app"
  }), {
    DB_CLIENT: "mysql2",
    DB_HOST: "127.0.0.1",
    DB_NAME: "tenant_app",
    DB_PASSWORD: "secret",
    DB_PORT: "3307",
    DB_USER: "vibe64_dev_app"
  });

  assert.deepEqual(databaseEnv({
    MYSQL_DATABASE: "legacy_app",
    MYSQL_HOST: "localhost",
    MYSQL_PWD: "legacy-secret",
    MYSQL_TCP_PORT: "3310",
    VIBE64_MYSQL_USER: "root"
  }), {
    MYSQL_DATABASE: "legacy_app",
    MYSQL_HOST: "localhost",
    MYSQL_PWD: "legacy-secret",
    MYSQL_TCP_PORT: "3310",
    VIBE64_MYSQL_USER: "root"
  });

  assert.deepEqual(databaseEnv({
    DB_CLIENT: "pg",
    DB_HOST: "127.0.0.1",
    DB_NAME: "tenant_app",
    DB_PASSWORD: "secret",
    DB_PORT: "5432",
    DB_USER: "tenant_app"
  }), {
    DB_CLIENT: "pg",
    DB_HOST: "127.0.0.1",
    DB_NAME: "tenant_app",
    DB_PASSWORD: "secret",
    DB_PORT: "5432",
    DB_USER: "tenant_app"
  });
});

test("execution gateway transports exact trusted staging names without a database registry", async () => {
  const dbProbeArgs = [
    "-e",
    [
      "console.log(JSON.stringify({",
      "applicationDatabase: process.env.APPLICATION_DATABASE_NAME || '',",
      "db: process.env.DB_NAME,",
      "database: process.env.DB_DATABASE || '',",
      "mysql: process.env.MYSQL_DATABASE || '',",
      "password: process.env.MYSQL_PWD || '',",
      "port: process.env.MYSQL_TCP_PORT || '',",
      "username: process.env.DB_USERNAME || ''",
      "}));"
    ].join("")
  ];
  const preview = await runVibe64Command({
    args: dbProbeArgs,
    command: process.execPath,
    envPolicy: "preview",
    project: {
      runtimeConfigEnv: {
        DB_CLIENT: "mysql2",
        DB_NAME: "preview_db",
        DB_PASSWORD: "preview-secret",
        DB_PORT: "24712"
      }
    },
    purpose: "preview"
  });
  const staging = await runVibe64Command({
    args: dbProbeArgs,
    command: process.execPath,
    envPolicy: "staging",
    project: {
      stagingEnv: {
        APPLICATION_DATABASE_NAME: "catalogue",
        DB_CLIENT: "mysql2",
        DB_DATABASE: "staging_database",
        DB_NAME: "staging_db",
        DB_PASSWORD: "staging-secret",
        DB_PORT: "3306",
        DB_USERNAME: "staging_writer"
      }
    },
    purpose: "staging"
  });

  assert.equal(preview.ok, true, preview.output);
  assert.equal(staging.ok, true, staging.output);
  assert.deepEqual(JSON.parse(preview.stdout), {
    applicationDatabase: "",
    db: "preview_db",
    database: "",
    mysql: "",
    password: "",
    port: "",
    username: ""
  });
  assert.deepEqual(JSON.parse(staging.stdout), {
    applicationDatabase: "catalogue",
    db: "staging_db",
    database: "staging_database",
    mysql: "",
    password: "",
    port: "",
    username: "staging_writer"
  });
});

test("execution gateway env policies keep staging commands away from session-only DB secrets", async () => {
  const result = await runVibe64Command({
    args: [
      "-e",
      [
        "console.log(JSON.stringify({",
        "db: process.env.DB_NAME || '',",
        "password: process.env.DB_PASSWORD || '',",
        "mysqlPassword: process.env.MYSQL_PWD || ''",
        "}));"
      ].join("")
    ],
    baseEnv: {
      DB_NAME: "ambient_session_db",
      DB_PASSWORD: "ambient-session-secret"
    },
    command: process.execPath,
    env: {
      DB_NAME: "caller_session_db",
      DB_PASSWORD: "caller-session-secret"
    },
    envPolicy: "staging",
    project: {
      stagingEnv: {
        DB_CLIENT: "mysql2",
        DB_NAME: "staging_db",
        DB_PASSWORD: "staging-secret"
      }
    },
    purpose: "staging"
  });

  assert.equal(result.ok, true, result.output);
  assert.deepEqual(JSON.parse(result.stdout), {
    db: "staging_db",
    mysqlPassword: "",
    password: "staging-secret"
  });
});

test("execution gateway gives staging commands staging DB env, Git identity, shared cache, and GitHub transport", async (t) => {
  inAccountsOwnGroup(t);
  const currentUser = os.userInfo();
  const result = await runVibe64Command({
    env: NO_PERSON_GIT_CONFIG_ENV,
    actor: "owner-user",
    args: [
      "-e",
      [
        "const config = [];",
        "for (let index = 0; index < Number(process.env.GIT_CONFIG_COUNT || 0); index += 1) {",
        "config.push([process.env[`GIT_CONFIG_KEY_${index}`], process.env[`GIT_CONFIG_VALUE_${index}`]]);",
        "}",
        "console.log(JSON.stringify({",
        "author: process.env.GIT_AUTHOR_NAME,",
        "authorEmail: process.env.GIT_AUTHOR_EMAIL,",
        "browsers: process.env.PLAYWRIGHT_BROWSERS_PATH,",
        "db: process.env.DB_NAME,",
        "gitPrompt: process.env.GIT_TERMINAL_PROMPT,",
        "home: process.env.HOME,",
        "mysql: process.env.MYSQL_DATABASE,",
        "mysqlPassword: process.env.MYSQL_PWD,",
        "transport: config",
        "}));"
      ].join("")
    ],
    command: process.execPath,
    envPolicy: "staging",
    gitTransport: "github-https",
    project: {
      stagingEnv: {
        DB_CLIENT: "mysql2",
        DB_HOST: "127.0.0.1",
        DB_NAME: "prod_northwind_app",
        DB_PASSWORD: "prod-secret",
        DB_PORT: "3306",
        DB_USER: "vibe64_prod_app"
      },
      workspace: "northwind"
    },
    purpose: "staging",
    runtimes: ["git", "gh", "playwright"],
    userKey: currentUser.username
  });

  assert.equal(result.ok, true, result.output);
  const env = JSON.parse(result.stdout);
  assert.equal(env.author, `${currentUser.username} via Vibe64`);
  assert.equal(env.authorEmail, `${currentUser.username}@northwind.users.vibe64.invalid`);
  assert.equal(env.browsers, `${RUNTIME_PACKS}/playwright/browsers`);
  assert.equal(env.db, "prod_northwind_app");
  assert.equal(env.gitPrompt, "0");
  assert.equal(env.home, currentUser.homedir);
  assert.equal(env.mysql, undefined);
  assert.equal(env.mysqlPassword, undefined);
  assert.deepEqual(env.transport, [
    ["url.https://github.com/.insteadOf", "git@github.com:"],
    ["url.https://github.com/.insteadOf", "ssh://git@github.com/"],
    // The empty helper first: no helper the repository names is asked for, or handed, the person's credential.
    ["credential.helper", ""],
    ["credential.https://github.com.helper", "!/usr/bin/env gh auth git-credential"]
  ]);
});

test("execution gateway gives staging commands shared runtimes by default", async () => {
  const result = await runVibe64Command({
    args: [
      "-e",
      "console.log(process.env.PATH)"
    ],
    command: process.execPath,
    purpose: "staging"
  });

  assert.equal(result.ok, true, result.output);
  const pathParts = result.stdout.split(":");
  assert.ok(pathParts.includes(`${RUNTIME_PACKS}/node26/bin`));
  assert.ok(pathParts.includes(`${RUNTIME_PACKS}/git/bin`));
  assert.ok(pathParts.includes(`${RUNTIME_PACKS}/bun/bin`));
  assert.ok(pathParts.includes(`${RUNTIME_PACKS}/playwright/bin`));
});

test("execution gateway streams capture output through onOutput", async () => {
  const chunks = [];
  const result = await runVibe64Command({
    args: [
      "-e",
      "process.stdout.write('alpha\\n'); process.stderr.write('beta\\n');"
    ],
    command: process.execPath,
    onOutput: (chunk) => {
      chunks.push(String(chunk || ""));
    },
    purpose: "staging"
  });

  assert.equal(result.ok, true, result.output);
  assert.match(chunks.join(""), /alpha/u);
  assert.match(chunks.join(""), /beta/u);
});

test("execution gateway project env policy does not inherit session database env", async () => {
  const result = await runVibe64Command({
    args: [
      "-e",
      [
        "console.log(JSON.stringify({",
        "db: process.env.DB_NAME || '',",
        "password: process.env.DB_PASSWORD || '',",
        "mysqlPassword: process.env.MYSQL_PWD || ''",
        "}));"
      ].join("")
    ],
    baseEnv: {
      DB_NAME: "ambient_session_db",
      DB_PASSWORD: "ambient-session-secret"
    },
    command: process.execPath,
    envPolicy: "project",
    project: {
      databaseEnv: {
        DB_NAME: "project_db"
      }
    },
    session: {
      databaseEnv: {
        DB_NAME: "session_db",
        DB_PASSWORD: "session-secret"
      }
    },
    purpose: "source"
  });

  assert.equal(result.ok, true, result.output);
  assert.deepEqual(JSON.parse(result.stdout), {
    db: "project_db",
    mysqlPassword: "",
    password: ""
  });
});

test("execution gateway gives setup commands session secrets only with session env policy", async () => {
  const args = [
    "-e",
    "console.log(JSON.stringify({ db: process.env.DB_NAME || '', password: process.env.DB_PASSWORD || '' }))"
  ];
  const projectPolicy = await runVibe64Command({
    args,
    command: process.execPath,
    envPolicy: "project",
    purpose: "source",
    session: {
      databaseEnv: {
        DB_NAME: "session_only_db",
        DB_PASSWORD: "session-secret"
      }
    }
  });
  const sessionPolicy = await runVibe64Command({
    args,
    command: process.execPath,
    envPolicy: "session",
    purpose: "source",
    session: {
      databaseEnv: {
        DB_NAME: "session_only_db",
        DB_PASSWORD: "session-secret"
      }
    }
  });

  assert.equal(projectPolicy.ok, true, projectPolicy.output);
  assert.equal(sessionPolicy.ok, true, sessionPolicy.output);
  assert.deepEqual(JSON.parse(projectPolicy.stdout), {
    db: "",
    password: ""
  });
  assert.deepEqual(JSON.parse(sessionPolicy.stdout), {
    db: "session_only_db",
    password: "session-secret"
  });
});

test("execution gateway resolves project Env records without inventing database aliases", async () => {
  const result = await runVibe64Command({
    args: [
      "-e",
      [
        "console.log(JSON.stringify({",
        "publicUrl: process.env.APP_PUBLIC_URL,",
        "db: process.env.DB_NAME,",
        "mysql: process.env.MYSQL_DATABASE,",
        "mysqlHost: process.env.MYSQL_HOST,",
        "mysqlPassword: process.env.MYSQL_PWD,",
        "browsers: process.env.PLAYWRIGHT_BROWSERS_PATH",
        "}));"
      ].join("")
    ],
    command: process.execPath,
    envPolicy: "project",
    project: {
      runtimeConfigEnv: {
        APP_PUBLIC_URL: "http://localhost:3000",
        DB_CLIENT: "mysql2",
        DB_HOST: "127.0.0.1",
        DB_NAME: "northwind_books",
        DB_PASSWORD: "runtime-secret"
      }
    },
    purpose: "terminal"
  });

  assert.equal(result.ok, true, result.output);
  assert.deepEqual(JSON.parse(result.stdout), {
    browsers: `${RUNTIME_PACKS}/playwright/browsers`,
    db: "northwind_books",
    publicUrl: "http://localhost:3000"
  });
});

test("execution gateway ignores caller-provided Git identity policy env", async () => {
  const result = await runVibe64Command({
    args: [
      "-e",
      "console.log(JSON.stringify({ name: process.env.GIT_AUTHOR_NAME, email: process.env.GIT_AUTHOR_EMAIL }))"
    ],
    command: process.execPath,
    env: {
      ...NO_PERSON_GIT_CONFIG_ENV,
      GIT_AUTHOR_EMAIL: "wrong@example.invalid",
      GIT_AUTHOR_NAME: "Wrong User"
    },
    project: {
      workspace: "northwind"
    },
    userKey: "kim"
  });

  assert.equal(result.ok, true, result.output);
  assert.deepEqual(JSON.parse(result.stdout), {
    email: "kim@northwind.users.vibe64.invalid",
    name: "kim via Vibe64"
  });
});

test("execution gateway fallback git identity allows local commits without git config", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "v64-exec-git-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await git(root, ["init", "-b", "main"]);
  await writeFile(path.join(root, "README.md"), "hello\n", "utf8");

  const add = await runVibe64Command({
    command: "git",
    args: ["add", "README.md"],
    cwd: root,
    project: {
      workspace: "localworkspace"
    },
    runtimes: ["git"],
    userKey: "localuser"
  });
  assert.equal(add.ok, true, add.output);

  const commit = await runVibe64Command({
    env: NO_PERSON_GIT_CONFIG_ENV,
    command: "git",
    args: ["commit", "-m", "Initial local commit"],
    cwd: root,
    project: {
      workspace: "localworkspace"
    },
    runtimes: ["git"],
    userKey: "localuser"
  });
  assert.equal(commit.ok, true, commit.output);

  const log = await git(root, ["log", "-1", "--format=%an <%ae>|%cn <%ce>"]);
  assert.equal(
    log.stdout.trim(),
    "localuser via Vibe64 <localuser@localworkspace.users.vibe64.invalid>|Vibe64 <vibe64@localworkspace.users.vibe64.invalid>"
  );
});

test("execution gateway preserves dynamic PTY database env through caller env policy", async () => {
  const namespace = `gateway-dynamic-db-${Date.now()}`;
  const result = await runVibe64Command({
    args: [
      "-e",
      [
        "console.log('VIBE64_ENV:' + JSON.stringify({",
        "db: process.env.DB_NAME,",
        "mysql: process.env.MYSQL_DATABASE,",
        "password: process.env.DB_PASSWORD",
        "}));"
      ].join("")
    ],
    command: process.execPath,
    env: () => ({
      DB_CLIENT: "mysql2",
      DB_NAME: "dynamic_db",
      DB_PASSWORD: "dynamic-secret"
    }),
    mode: "pty",
    terminal: {
      commandPreview: "dynamic-db-env",
      namespace
    }
  });

  assert.equal(result.ok, true, result.error || "");
  try {
    const snapshot = await waitForTerminalOutput(result.id, namespace, "VIBE64_ENV:");
    const match = String(snapshot.output || "").match(/VIBE64_ENV:(\{[^\r\n]+\})/u);
    assert.ok(match, snapshot.output);
    assert.deepEqual(JSON.parse(match[1]), {
      db: "dynamic_db",
      password: "dynamic-secret"
    });
  } finally {
    await closeTerminalSession(result.id, {
      namespace
    });
  }
});

test("execution gateway prefers explicitly configured nested Git identity", async () => {
  const result = await runVibe64Command({
    args: [
      "-e",
      "console.log(JSON.stringify({ name: process.env.GIT_AUTHOR_NAME, email: process.env.GIT_AUTHOR_EMAIL, committer: process.env.GIT_COMMITTER_NAME }))"
    ],
    command: process.execPath,
    project: {
      config: {
        git: {
          user: {
            email: "configured@example.invalid",
            name: "Configured User"
          }
        }
      },
      workspace: "northwind"
    },
    userKey: "kim"
  });

  assert.equal(result.ok, true, result.output);
  assert.deepEqual(JSON.parse(result.stdout), {
    committer: "Configured User",
    email: "configured@example.invalid",
    name: "Configured User"
  });
});

test("execution gateway prefers GitHub identity before fallback identity", async () => {
  const result = await runVibe64Command({
    env: NO_PERSON_GIT_CONFIG_ENV,
    args: [
      "-e",
      "console.log(JSON.stringify({ name: process.env.GIT_AUTHOR_NAME, email: process.env.GIT_AUTHOR_EMAIL, committer: process.env.GIT_COMMITTER_NAME }))"
    ],
    command: process.execPath,
    project: {
      githubUser: {
        email: "octo@example.invalid",
        login: "octocat"
      },
      workspace: "northwind"
    },
    userKey: "kim"
  });

  assert.equal(result.ok, true, result.output);
  assert.deepEqual(JSON.parse(result.stdout), {
    committer: "octocat",
    email: "octo@example.invalid",
    name: "octocat"
  });
});

test("execution gateway lets GitHub projects make local commits with fallback identity even without auth", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "v64-exec-github-local-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await git(root, ["init", "-b", "main"]);
  await writeFile(path.join(root, "README.md"), "hello\n", "utf8");

  const add = await runVibe64Command({
    command: "git",
    args: ["add", "README.md"],
    cwd: root,
    gitTransport: "github-https",
    project: {
      workspace: "northwind"
    },
    purpose: "github",
    runtimes: ["git"],
    userKey: "kim"
  });
  assert.equal(add.ok, true, add.output);

  const commit = await runVibe64Command({
    env: NO_PERSON_GIT_CONFIG_ENV,
    command: "git",
    args: ["commit", "-m", "Local GitHub-project commit"],
    cwd: root,
    gitTransport: "github-https",
    project: {
      workspace: "northwind"
    },
    purpose: "github",
    runtimes: ["git"],
    userKey: "kim"
  });
  assert.equal(commit.ok, true, commit.output);

  const log = await git(root, ["log", "-1", "--format=%an <%ae>|%cn <%ce>"]);
  assert.equal(
    log.stdout.trim(),
    "kim via Vibe64 <kim@northwind.users.vibe64.invalid>|Vibe64 <vibe64@northwind.users.vibe64.invalid>"
  );
});

test("execution gateway applies shim and runtime pack PATH in gateway order", async (t) => {
  usePackRoot(t, "/runtime-packs");
  const result = await runVibe64Command({
    command: process.execPath,
    args: [
      "-e",
      "console.log(process.env.PATH)"
    ],
    runtimes: [
      "node26",
      "git",
      "gh",
      "mysql",
      "ripgrep",
      "bun",
      "playwright",
      "operator-clis"
    ],
    shimDirs: [
      "/tmp/vibe64-git-shim"
    ]
  });

  assert.equal(result.ok, true, result.output);
  const parts = result.stdout.split(":");
  assert.equal(parts[0], "/tmp/vibe64-git-shim");
  assert.deepEqual(parts.slice(1, 12), [
    "/runtime-packs/policy-bin",
    "/runtime-packs/node26/bin",
    "/runtime-packs/git/bin",
    "/runtime-packs/gh/bin",
    "/runtime-packs/mariadb/bin",
    "/runtime-packs/ripgrep/bin",
    "/runtime-packs/bun/bin",
    "/runtime-packs/playwright/bin",
    "/runtime-packs/managed-bin",
    "/runtime-packs/operator-clis/bin",
    "/runtime-packs/guard-bin"
  ]);
});

test("execution gateway gives interactive command purposes the shared runtime pack PATH by default", async (t) => {
  usePackRoot(t, "/runtime-packs");
  const result = await runVibe64Command({
    command: process.execPath,
    args: [
      "-e",
      "console.log(process.env.PATH)"
    ],
    purpose: "terminal"
  });

  assert.equal(result.ok, true, result.output);
  const parts = result.stdout.split(":");
  assert.deepEqual(parts.slice(0, 25), [
    "/runtime-packs/policy-bin",
    "/runtime-packs/managed-bin",
    "/runtime-packs/operator-clis/bin",
    "/runtime-packs/node26/bin",
    "/runtime-packs/git/bin",
    "/runtime-packs/gh/bin",
    "/runtime-packs/mariadb/bin",
    "/runtime-packs/postgresql/bin",
    "/runtime-packs/sqlite/bin",
    "/runtime-packs/ripgrep/bin",
    "/runtime-packs/bubblewrap/bin",
    "/runtime-packs/bun/bin",
    "/runtime-packs/php/bin",
    "/runtime-packs/composer/bin",
    "/runtime-packs/awsebcli/bin",
    "/runtime-packs/cpp/bin",
    "/runtime-packs/python/bin",
    "/runtime-packs/ruby/bin",
    "/runtime-packs/go/bin",
    "/runtime-packs/java/bin",
    "/runtime-packs/kotlin/bin",
    "/runtime-packs/csharp/bin",
    "/runtime-packs/rust/bin",
    "/runtime-packs/playwright/bin",
    "/runtime-packs/guard-bin"
  ]);
});

test("execution gateway selects declared language tools and blocks undeclared host tools", async (t) => {
  const runtimeRoot = await mkdtemp(path.join(os.tmpdir(), "v64-language-runtime-"));
  t.after(() => rm(runtimeRoot, { recursive: true, force: true }));
  usePackRoot(t, runtimeRoot);
  for (const [runtime, command] of Object.entries({
    python: "python3", ruby: "ruby", go: "go", java: "javac",
    kotlin: "kotlinc", csharp: "dotnet", rust: "cargo"
  })) {
    await writeExecutable(path.join(runtimeRoot, runtime, "bin", command),
      `#!${process.execPath}\nconsole.log(${JSON.stringify(runtime)});\n`);
    await writeExecutable(path.join(runtimeRoot, "guard-bin", command),
      `#!/bin/sh\necho 'Missing declared ${runtime} runtime' >&2\nexit 127\n`);
    const request = {
      command, args: ["--version"], purpose: "source",
      runtimes: [runtime]
    };
    const selected = await runVibe64Command(request);
    assert.equal(selected.ok, true, selected.output);
    assert.equal(selected.stdout.trim(), runtime);
    const undeclared = await runVibe64Command({ ...request, runtimes: [] });
    assert.equal(undeclared.ok, false);
    assert.match(undeclared.output, new RegExp(`Missing declared ${runtime} runtime`, "u"));
  }
});

test("execution gateway exposes EB and project credentials to coding and terminal commands", async (t) => {
  const runtimeRoot = await mkdtemp(path.join(os.tmpdir(), "v64-runtime-eb-"));
  t.after(() => rm(runtimeRoot, { recursive: true, force: true }));
  usePackRoot(t, runtimeRoot);
  await writeExecutable(path.join(runtimeRoot, "awsebcli/bin/eb"), `#!${process.execPath}
console.log(JSON.stringify({ key: process.env.EB_AWS_ACCESS_KEY_ID, region: process.env.EB_AWS_REGION }));
`);
  for (const purpose of ["assistant", "terminal"]) {
    const result = await runVibe64Command({
      command: "eb", args: ["--version"], purpose,
      envPolicy: "project",
      project: { runtimeConfigEnv: { EB_AWS_ACCESS_KEY_ID: "test-key", EB_AWS_REGION: "ap-southeast-2" } }
    });
    assert.equal(result.ok, true, result.output);
    assert.deepEqual(JSON.parse(result.stdout), { key: "test-key", region: "ap-southeast-2" });
  }
});

test("execution gateway lets declared runtime tools win before guard-bin", async (t) => {
  const runtimeRoot = await mkdtemp(path.join(os.tmpdir(), "v64-runtime-guard-"));
  t.after(() => rm(runtimeRoot, { recursive: true, force: true }));
  usePackRoot(t, runtimeRoot);
  await writeExecutable(
    path.join(runtimeRoot, "node26", "bin", "npm"),
    "#!/usr/bin/env bash\nprintf '%s\\n' vibe64-node26-npm\n"
  );
  await writeExecutable(
    path.join(runtimeRoot, "guard-bin", "npm"),
    "#!/usr/bin/env bash\necho 'guard should not run' >&2\nexit 127\n"
  );

  const result = await runVibe64Command({
    command: "bash",
    args: [
      "-lc",
      "command -v npm && npm --version"
    ],
    purpose: "terminal",
    runtimes: ["node26"]
  });

  assert.equal(result.ok, true, result.output);
  assert.deepEqual(result.stdout.trim().split(/\r?\n/u), [
    path.join(runtimeRoot, "node26", "bin", "npm"),
    "vibe64-node26-npm"
  ]);
});

test("execution gateway blocks managed host tools when runtimes are explicitly empty", async (t) => {
  const runtimeRoot = await mkdtemp(path.join(os.tmpdir(), "v64-runtime-guard-empty-"));
  t.after(() => rm(runtimeRoot, { recursive: true, force: true }));
  usePackRoot(t, runtimeRoot);
  await writeExecutable(
    path.join(runtimeRoot, "guard-bin", "npm"),
    [
      "#!/usr/bin/env bash",
      "echo 'Vibe64 runtime error: npm requires runtime node26.' >&2",
      "echo 'The command did not declare that runtime, so host npm was blocked.' >&2",
      "exit 127"
    ].join("\n")
  );

  const result = await runVibe64Command({
    command: "bash",
    args: [
      "-lc",
      "npm --version"
    ],
    purpose: "terminal",
    runtimes: []
  });

  assert.equal(result.ok, false, result.output);
  assert.match(result.output, /Vibe64 runtime error: npm requires runtime node26\./u);
  assert.match(result.output, /host npm was blocked/u);
});

// The host's guard-bin shim as the runtime guard's contract describes it: its refusal on stderr, and one line, the
// tool and the Stack runtime that provides it, in the record the command's environment names.
function runtimeGuardShim(tool, stackRuntime) {
  return [
    "#!/bin/sh",
    `echo 'Vibe64 runtime error: ${tool} requires runtime ${stackRuntime}.' >&2`,
    "record=\"${VIBE64_BLOCKED_TOOLS_FILE:-}\"",
    `if [ -n "$record" ] && [ -f "$record" ] && [ -w "$record" ]; then printf '%s\\t%s\\n' ${tool} '${stackRuntime}' >> "$record"; fi`,
    "exit 127"
  ].join("\n");
}

test("a failed command names the tool the runtime guard refused it, though the tool that ran it hid the refusal", async (t) => {
  const runtimeRoot = await mkdtemp(path.join(os.tmpdir(), "v64-runtime-guard-record-"));
  const tempDirectory = await mkdtemp(path.join(os.tmpdir(), "v64-runtime-guard-temp-"));
  t.after(() => Promise.all([runtimeRoot, tempDirectory].map((folder) => rm(folder, { recursive: true, force: true }))));
  usePackRoot(t, runtimeRoot);
  await writeExecutable(path.join(runtimeRoot, "guard-bin", "python3"), runtimeGuardShim("python3", "python"));
  await writeExecutable(path.join(runtimeRoot, "guard-bin", "gh"), runtimeGuardShim("gh", ""));
  // As node-gyp does: what the Python it tried printed is dropped, and only its own puzzling line is left.
  const hidingTool = (tool) => `${tool} --version 2>/dev/null || { echo "gyp ERR! find Python - executable path is ''" >&2; exit 1; }`;

  const result = await runVibe64Command({
    command: "sh", args: ["-c", `${hidingTool("python3")}; ${hidingTool("python3")}`],
    purpose: "source", runtimes: ["node26"], tempDirectory
  });

  assert.equal(result.ok, false, result.output);
  assert.doesNotMatch(result.output, /Vibe64 runtime error/u, "the tool that ran python3 hid the guard's own message");
  assert.deepEqual(result.blockedTools, [{ tool: "python3", runtime: "python" }]);
  const lastLine = "Blocked by Vibe64: python3 needs the Stack runtime `python`.";
  assert.equal(result.stderr.trimEnd().split("\n").at(-1), lastLine);
  assert.equal(result.output.trimEnd().split("\n").at(-1), lastLine);
  // The record lives only while its command runs.
  assert.deepEqual(await readdir(tempDirectory), []);

  // A tool no Stack runtime provides is named without a runtime to declare.
  const github = await runVibe64Command({
    command: "sh", args: ["-c", hidingTool("gh")], purpose: "source", runtimes: ["git"], tempDirectory
  });
  assert.deepEqual(github.blockedTools, [{ tool: "gh", runtime: "" }]);
  assert.equal(github.output.trimEnd().split("\n").at(-1), "Blocked by Vibe64: gh is not available to this command.");

  // A command that succeeds says nothing about a tool it tried and did without.
  const recovered = await runVibe64Command({
    command: "sh", args: ["-c", `python3 --version 2>/dev/null || echo 'built without Python'`],
    purpose: "source", runtimes: ["node26"], tempDirectory
  });
  assert.equal(recovered.ok, true, recovered.output);
  assert.equal(recovered.blockedTools, undefined);
  assert.equal(recovered.stdout.trim(), "built without Python");
  assert.deepEqual(await readdir(tempDirectory), []);
});

test("execution gateway owns GitHub transport and safe-directory env", async () => {
  const result = await runVibe64Command({
    command: process.execPath,
    args: [
      "-e",
      "console.log(JSON.stringify(process.env))"
    ],
    gitSafeDirectories: [
      "/srv/host-data/northwind/projects/books",
      "/srv/host-data/northwind/projects/books/sessions/active/one/source"
    ],
    gitTransport: "github-https",
    purpose: "github",
    runtimes: ["git", "gh"]
  });

  assert.equal(result.ok, true, result.output);
  const env = JSON.parse(result.stdout);
  const entries = Array.from({
    length: Number(env.GIT_CONFIG_COUNT || 0)
  }, (_, index) => ({
    key: env[`GIT_CONFIG_KEY_${index}`],
    value: env[`GIT_CONFIG_VALUE_${index}`]
  }));
  assert.equal(env.GH_PROMPT_DISABLED, "1");
  assert.equal(env.GIT_PAGER, "cat");
  assert.equal(env.GIT_TERMINAL_PROMPT, "0");
  assert.ok(entries.some((entry) => entry.key === "url.https://github.com/.insteadOf" && entry.value === "git@github.com:"));
  assert.ok(entries.some((entry) => entry.key === "credential.https://github.com.helper" && entry.value === "!/usr/bin/env gh auth git-credential"));
  assert.ok(entries.some((entry) => entry.key === "safe.directory" && entry.value === "/srv/host-data/northwind/projects/books"));
  assert.ok(entries.some((entry) => entry.key === "safe.directory" && entry.value === "/srv/host-data/northwind/projects/books/sessions/active/one/source"));
});

test("execution gateway owns token-backed GitHub git transport without gh helper", async () => {
  const result = await runVibe64Command({
    command: process.execPath,
    args: [
      "-e",
      "console.log(JSON.stringify(process.env))"
    ],
    gitAuthToken: "github-token",
    gitSafeDirectories: [
      "/srv/host-data/northwind/projects/books"
    ],
    gitTransport: "github-token",
    purpose: "staging",
    runtimes: ["git"]
  });

  assert.equal(result.ok, true, result.output);
  const env = JSON.parse(result.stdout);
  const entries = Array.from({
    length: Number(env.GIT_CONFIG_COUNT || 0)
  }, (_, index) => ({
    key: env[`GIT_CONFIG_KEY_${index}`],
    value: env[`GIT_CONFIG_VALUE_${index}`]
  }));
  assert.equal(env.GIT_TERMINAL_PROMPT, "0");
  assert.equal(env.VIBE64_GIT_AUTH_TOKEN, "github-token");
  assert.equal(env.VIBE64_DECLARED_RUNTIMES, "git");
  assert.ok(entries.some((entry) => entry.key === "url.https://github.com/.insteadOf" && entry.value === "git@github.com:"));
  assert.ok(entries.some((entry) => entry.key === "credential.https://github.com.helper" && entry.value.includes("VIBE64_GIT_AUTH_TOKEN")));
  assert.equal(entries.some((entry) => String(entry.value || "").includes("gh auth git-credential")), false);
  assert.ok(entries.some((entry) => entry.key === "safe.directory" && entry.value === "/srv/host-data/northwind/projects/books"));
});

test("GitHub auth shell preserves an injected token without requiring askpass", async () => {
  const result = await runVibe64Command({
    args: [
      "-lc",
      [
        "set -euo pipefail",
        githubGitAuthScript(),
        "gh() { return 1; }",
        "vibe64_enable_github_git_auth_for_url https://github.com/vibe64/example.git",
        "test \"$VIBE64_GIT_AUTH_TOKEN\" = github-token",
        "test -z \"${GIT_ASKPASS:-}\""
      ].join("\n")
    ],
    command: "bash",
    gitAuthToken: "github-token",
    gitTransport: "github-token",
    purpose: "github",
    runtimes: ["git"]
  });

  assert.equal(result.ok, true, result.output);
});

test("GitHub auth shell fails when it can't write its askpass helper, also for a caller that checks it with if", async () => {
  // Called from if, set -e stops nothing inside the function: the failed write and chmod returned 0, with GIT_ASKPASS
  // naming no helper, and git then failed on a prompt it may not give.
  const script = [
    "set -euo pipefail",
    githubGitAuthScript(),
    "gh() { if [ \"$1 $2\" = 'auth token' ]; then echo gh-token; fi; }",
    "export TMPDIR=/nonexistent/vibe64-askpass",
    "if vibe64_enable_github_git_auth_for_url https://github.com/vibe64/example.git 2> /dev/null; then echo enabled; else echo refused; fi"
  ].join("\n");
  const { stdout } = await execFileAsync("bash", ["-c", script], { env: { PATH: process.env.PATH } });
  assert.equal(stdout.trim(), "refused");
});

test("execution gateway rejects token-backed GitHub git transport without a token", async () => {
  const result = await runVibe64Command({
    command: process.execPath,
    args: [
      "-e",
      "console.log('should not run')"
    ],
    gitTransport: "github-token",
    purpose: "staging",
    runtimes: ["git"]
  });

  assert.equal(result.ok, false, result.output);
  assert.equal(result.code, "vibe64_command_git_auth_token_required");
  assert.match(result.output, /Token-backed GitHub transport requires a gitAuthToken/u);
});

test("execution gateway resolves GitHub credential HOME and transport env together", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "v64-github-credential-home-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const result = await runVibe64Command({
    actor: "app",
    command: process.execPath,
    args: [
      "-e",
      [
        "console.log(JSON.stringify({",
        "home: process.env.HOME,",
        "credentialHome: process.env.VIBE64_CREDENTIAL_HOME,",
        "xdgConfig: process.env.XDG_CONFIG_HOME,",
        "ghPrompt: process.env.GH_PROMPT_DISABLED,",
        "gitPrompt: process.env.GIT_TERMINAL_PROMPT",
        "}));"
      ].join("")
    ],
    credentialHome: {
      home: root,
      username: "github-tool"
    },
    gitTransport: "github-https",
    purpose: "github",
    runtimes: ["git", "gh"]
  });

  assert.equal(result.ok, true, result.output);
  assert.deepEqual(JSON.parse(result.stdout), {
    credentialHome: root,
    ghPrompt: "1",
    gitPrompt: "0",
    home: root,
    xdgConfig: path.join(root, ".config")
  });
});

test("execution gateway allows declared non-home credential homes for app actors", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "v64-credential-home-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const result = await runVibe64Command({
    actor: "app",
    command: process.execPath,
    args: [
      "-e",
      "console.log(JSON.stringify({ home: process.env.HOME, marker: process.env.VIBE64_CREDENTIAL_HOME, xdg: process.env.XDG_CONFIG_HOME }))"
    ],
    credentialHome: {
      home: root,
      username: "tool"
    }
  });

  assert.equal(result.ok, true, result.output);
  assert.deepEqual(JSON.parse(result.stdout), {
    home: root,
    marker: root,
    xdg: path.join(root, ".config")
  });
});

test("execution gateway rejects /home credential homes without matching real-user actor", async () => {
  const result = await runVibe64Command({
    actor: "app",
    command: process.execPath,
    args: ["-e", ""],
    credentialHome: {
      home: "/home/not-the-process-user",
      username: "not-the-process-user"
    }
  });

  assert.equal(result.ok, false);
  assert.equal(result.code, "vibe64_command_credential_home_real_user_required");
});

test("execution gateway allows app credential homes inside the current actor home", async () => {
  const credentialHome = path.join(os.homedir(), ".codex");
  const result = await runVibe64Command({
    actor: "app",
    command: process.execPath,
    args: [
      "-e",
      "console.log(JSON.stringify({ home: process.env.HOME, marker: process.env.VIBE64_CREDENTIAL_HOME }))"
    ],
    credentialHome: {
      home: credentialHome,
      username: os.userInfo().username
    }
  });

  assert.equal(result.ok, true, result.output);
  assert.deepEqual(JSON.parse(result.stdout), {
    home: credentialHome,
    marker: credentialHome
  });
});

test("execution gateway detached mode starts a long-running process and returns its pid", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "v64-exec-detached-"));
  let pid = 0;
  // Registered first, so the process is gone before its folder is, whether the test passed or failed.
  t.after(() => {
    try { process.kill(pid, "SIGKILL"); } catch { /* it ended on its own, as a passing test has it do */ }
  });
  t.after(() => rm(root, { recursive: true, force: true }));
  const markerPath = path.join(root, "marker.txt");
  const releasePath = path.join(root, "release.txt");
  const finishedPath = path.join(root, "finished.txt");
  const logPath = path.join(root, "detached.log");
  // The process says it started, then runs until the test releases it, long after the call has returned.
  const script = `
    const fs = require("node:fs");
    fs.writeFileSync(${JSON.stringify(markerPath)}, "started\\n");
    const poll = setInterval(() => {
      if (!fs.existsSync(${JSON.stringify(releasePath)})) return;
      clearInterval(poll);
      fs.writeFileSync(${JSON.stringify(finishedPath)}, "finished\\n");
    }, 10);
  `;
  const result = await runVibe64Command({
    command: process.execPath,
    args: ["-e", script],
    cwd: root,
    execution: {
      ownerId: "detached-test"
    },
    logPath,
    mode: "detached",
    purpose: "codex"
  });

  assert.equal(result.ok, true, result.output);
  assert.equal(Number.isSafeInteger(result.pid), true);
  pid = result.pid;
  assert.equal(await waitForFile(markerPath), "started\n");
  // The call has returned and the process is still running: it was not waited for, nor stopped with the call.
  assert.doesNotThrow(() => process.kill(pid, 0), "the detached process is alive after the call returned");
  assert.equal(await readFile(path.join(root, "finished.txt"), "utf8").catch(error => error.code), "ENOENT", "it is still waiting for its release");
  await writeFile(releasePath, "go\n");
  assert.equal(await waitForFile(finishedPath, "The detached process did not finish after its release."), "finished\n");
  assert.equal(await readFile(logPath, "utf8"), "");
});

test("execution gateway rejects detached real-user commands when the process is not that user", async () => {
  const username = await existingDifferentUsername();
  // A machine without one can not prove this refusal, so it fails, naming what it lacks, instead of passing unchecked.
  assert.ok(username, "This test needs an account other than the one running it: root, nobody or daemon.");

  const result = await runVibe64Command({
    actor: "named-user",
    command: process.execPath,
    args: [
      "-e",
      "console.log('should not run')"
    ],
    execution: {
      ownerId: "real-user-detached-test"
    },
    mode: "detached",
    purpose: "codex",
    userKey: username
  });

  assert.equal(result.ok, false);
  assert.equal(result.code, "vibe64_command_detached_real_user_unsupported");
});

test("execution gateway preserves captured streams and normalizes the display result", async () => {
  const result = await runVibe64Command({
    command: process.execPath,
    args: [
      "-e",
      "process.stdout.write('out\\n'); process.stderr.write('err\\n'); process.exit(7);"
    ]
  });

  assert.equal(result.ok, false);
  assert.equal(result.exitCode, 7);
  assert.equal(result.stdout, "out\n");
  assert.equal(result.stderr, "err\n");
  assert.match(result.output, /out/u);
  assert.match(result.output, /err/u);
});

test("execution gateway applies capture maxBuffer centrally", async () => {
  const result = await runVibe64Command({
    command: process.execPath,
    args: [
      "-e",
      "process.stdout.write('x'.repeat(8192));"
    ],
    maxBuffer: 1024
  });

  // The command exits 0, but its output was cut at the limit, so the capture failed and says why.
  assert.equal(result.ok, false, result.output);
  assert.equal(result.exitCode, 0);
  assert.equal(result.code, "vibe64_command_capture_output_too_large");
  assert.match(result.error, /^Command's stdout was larger than 1024 characters: .+\nmaxBuffer exceeded$/u);
  assert.equal(result.stdout, "x".repeat(1024));
});

test("execution gateway captures binary output without text decoding", async () => {
  const expected = Buffer.from([0x00, 0xff, 0x80, 0x0a, 0x0d, 0x41]);
  const result = await runVibe64Command({
    command: process.execPath,
    args: [
      "-e",
      `process.stdout.write(Buffer.from([${[...expected].join(",")}]))`
    ],
    outputEncoding: "base64"
  });

  assert.equal(result.ok, true, result.output);
  assert.equal(result.outputEncoding, "base64");
  assert.equal(result.stdout, expected.toString("base64"));
  assert.deepEqual(Buffer.from(result.stdout, "base64"), expected);
});

test("capture preserves stdout and stderr whitespace on success and failure", async () => {
  for (const exitCode of [0, 7]) {
    for (const expected of ["", "no newline", " \t\nvalue\n\n \t", "nul\0terminated\0"]) {
      const result = await runVibe64Command({
        command: process.execPath,
        args: ["-e", `process.stdout.write(${JSON.stringify(expected)}); process.stderr.write(${JSON.stringify(expected)}); process.exitCode = ${exitCode};`]
      });
      assert.equal(result.exitCode, exitCode);
      assert.equal(result.stdout, expected);
      assert.equal(result.stderr, expected);
    }
  }
});

test("execution gateway rejects an actor HOME mismatch", () => {
  assert.throws(() => assertActorHomeEnv({
    user: {
      home: "/home/northwind-daemon"
    }
  }, {
    HOME: "/home/kim"
  }), {
    code: "vibe64_command_home_actor_mismatch"
  });
});

test("execution gateway owner-user actor resolves to the OS user home", async (t) => {
  inAccountsOwnGroup(t);
  const user = os.userInfo();
  const result = await runVibe64Command({
    actor: "owner-user",
    command: process.execPath,
    args: [
      "-e",
      "console.log(JSON.stringify({ user: process.env.USER, home: process.env.HOME }))"
    ],
    userKey: user.username
  });

  assert.equal(result.ok, true, result.output);
  assert.deepEqual(JSON.parse(result.stdout), {
    user: user.username,
    home: user.homedir
  });
});

test("execution helper operation policy distinguishes account auth from GitHub workflow commands", () => {
  assert.equal(helperOperationForRequest({
    envPolicy: "auth",
    mode: "pty",
    purpose: "account"
  }), "account-auth-terminal");
  assert.equal(helperOperationForRequest({
    envPolicy: "auth",
    mode: "pty",
    purpose: "github"
  }), "account-auth-terminal");
  assert.equal(helperOperationForRequest({
    envPolicy: "auth",
    mode: "pty",
    purpose: "assistant"
  }), "vibe64-command");
  assert.equal(helperOperationForRequest({
    envPolicy: "auth",
    mode: "pty",
    purpose: "codex"
  }), "vibe64-command");
  assert.equal(helperOperationForRequest({
    purpose: "account"
  }), "account-status");
  assert.equal(helperOperationForRequest({
    purpose: "github"
  }), "github-workflow-command");
  assert.equal(helperOperationForRequest({
    purpose: "github-api"
  }), "github-api-command");
  assert.equal(helperOperationForRequest({
    purpose: "health"
  }), "health-status");
  assert.equal(helperOperationForRequest({ purpose: "workspace-cache" }), "workspace-cache-command");
  assert.equal(helperOperationForRequest({
    purpose: "codex"
  }), "vibe64-command");
  assert.equal(helperOperationForRequest({
    envPolicy: "auth",
    mode: "capture",
    purpose: "codex"
  }), "codex-app-server");
  assert.equal(helperOperationForRequest({
    execution: {
      kind: "assistant",
      lifecycle: "service"
    },
    mode: "detached",
    purpose: "codex"
  }), "codex-app-server");
  assert.equal(helperOperationForRequest({
    execution: {
      kind: "assistant",
      lifecycle: "service",
      operationId: "opencode-server"
    },
    mode: "detached",
    purpose: "assistant"
  }), "opencode-app-server");
  assert.equal(helperOperationForRequest({
    execution: {
      kind: "assistant",
      lifecycle: "service",
      operationId: "opencode-catalog"
    },
    mode: "detached",
    purpose: "assistant"
  }), "opencode-app-server");
  assert.equal(helperOperationForRequest({
    execution: {
      kind: "assistant",
      lifecycle: "finite",
      operationId: "opencode-catalog"
    },
    mode: "capture",
    purpose: "assistant"
  }), "opencode-app-server");
});

test("execution helper client sends normalized payloads through sudo helper", async () => {
  const signal = new AbortController().signal;
  const payload = helperPayload({
    actor: {
      user: {
        gid: 1001,
        home: "/home/kim",
        uid: 1001,
        username: "kim"
      }
    },
    args: ["status", "--short"],
    command: "git",
    cwd: "/srv/host-data/northwind/projects/app",
    env: {
      GIT_AUTHOR_NAME: "kim via Vibe64"
    },
    input: "stdin text",
    operation: "github-workflow-command"
  });
  const calls = [];
  const result = await runHelperCommand(payload, {
    env: {
      HELPER_ENV_PROBE: "passed-through"
    },
    helperPath: "/tmp/vibe64-exec-helper",
    outputEncoding: "base64",
    signal,
    runCapture(command, args, options) {
      calls.push({
        args,
        command,
        options
      });
      return {
        ok: true
      };
    },
    timeout: 1234
  });

  assert.equal(result.ok, true);
  assert.equal(payload.inputBase64, Buffer.from("stdin text").toString("base64"));
  assert.equal(payload.schema, "vibe64.exec-helper.payload");
  assert.equal(payload.schemaVersion, 1);
  assert.deepEqual(calls, [
    {
      args: ["-n", "/tmp/vibe64-exec-helper", "execute"],
      command: "sudo",
      options: {
        env: {
          HELPER_ENV_PROBE: "passed-through"
        },
        input: `${JSON.stringify(payload)}\n`,
        outputEncoding: "base64",
        signal,
        timeout: 1234
      }
    }
  ]);
});

test("execution helper client preserves captured stdout and stderr", async () => {
  const payload = helperPayload({
    actor: {
      user: {
        gid: 1001,
        home: "/home/kim",
        uid: 1001,
        username: "kim"
      }
    },
    args: ["status"],
    command: "git",
    cwd: "/srv/host-data/northwind/projects/app",
    operation: "github-workflow-command"
  });
  const result = await runHelperCommand(payload, {
    env: {},
    helperPath: "/tmp/vibe64-exec-helper",
    runCapture() {
      return {
        exitCode: 9,
        ok: false,
        output: "stdout text\nstderr text",
        stderr: "stderr text",
        stdout: "stdout text"
      };
    }
  });

  assert.deepEqual(result, {
    exitCode: 9,
    ok: false,
    output: "stdout text\nstderr text",
    stderr: "stderr text",
    stdout: "stdout text"
  });
});

test("execution gateway rejects caller-owned identity and temp policy", async () => {
  for (const envName of [
    "HOME",
    "PATH",
    "TMPDIR",
    "VIBE64_EXECUTION_ID",
    "VIBE64_MANAGED_EXECUTION_REQUIRED"
  ]) {
    const result = await runVibe64Command({
      command: process.execPath,
      args: ["-e", ""],
      env: {
        [envName]: "/tmp/not-allowed"
      }
    });

    assert.equal(result.ok, false, envName);
    assert.equal(result.code, "vibe64_command_env_policy_reserved", envName);
  }
});

test("execution gateway rejects reserved policy names in trusted staging env", async () => {
  const result = await runVibe64Command({
    args: ["-e", ""],
    command: process.execPath,
    envPolicy: "staging",
    project: {
      stagingEnv: {
        HOME: "/tmp/not-allowed"
      }
    }
  });

  assert.equal(result.ok, false);
  assert.equal(result.code, "vibe64_command_env_policy_reserved");
});

test("execution gateway rejects cwd outside allowed roots", async () => {
  const result = await runVibe64Command({
    allowedRoots: [
      "/tmp/vibe64-allowed-root"
    ],
    command: process.execPath,
    args: ["-e", ""],
    cwd: "/tmp/vibe64-other-root"
  });

  assert.equal(result.ok, false);
  assert.equal(result.code, "vibe64_command_cwd_outside_allowed_roots");
});

test("execution gateway pty mode starts a terminal session with gateway env", async () => {
  const namespace = `v64-exec-pty-${Date.now()}`;
  const result = await runVibe64Command({
    command: process.execPath,
    args: [
      "-e",
      "console.log(process.env.PLAYWRIGHT_BROWSERS_PATH)"
    ],
    mode: "pty",
    terminal: {
      namespace
    }
  });

  assert.equal(result.ok, true, result.error);
  assert.match(result.id, /./u);
  const snapshot = await waitForTerminalOutput(result.id, namespace, `${RUNTIME_PACKS}/playwright/browsers`);
  assert.ok(snapshot.output.includes(`${RUNTIME_PACKS}/playwright/browsers`), snapshot.output);
  await closeTerminalSession(result.id, {
    namespace
  });
});

test("execution gateway pty mode preserves terminal argument factories", async () => {
  const namespace = `v64-exec-pty-factory-${Date.now()}`;
  const result = await runVibe64Command({
    args: ({ id }) => [
      "-lc",
      `printf 'terminal:%s playwright:%s\\n' ${JSON.stringify(id)} "$PLAYWRIGHT_BROWSERS_PATH"`
    ],
    command: "bash",
    mode: "pty",
    purpose: "terminal",
    terminal: {
      namespace
    }
  });

  try {
    assert.equal(result.ok, true, result.output);
    const snapshot = await waitForTerminalOutput(result.id, namespace, `terminal:${result.id}`);
    assert.match(snapshot.output, new RegExp(`terminal:${result.id}`, "u"));
    assert.ok(snapshot.output.includes(`playwright:${RUNTIME_PACKS}/playwright/browsers`), snapshot.output);
  } finally {
    if (result.id) {
      await closeTerminalSession(result.id, {
        namespace
      });
    }
  }
});

test("execution gateway pty mode preserves terminal env factories under gateway policy env", async () => {
  const namespace = `v64-exec-pty-env-factory-${Date.now()}`;
  const envInputs = [];
  const result = await runVibe64Command({
    args: [
      "-e",
      "console.log(JSON.stringify({ dynamic: process.env.DYNAMIC_TERMINAL_ID, browsers: process.env.PLAYWRIGHT_BROWSERS_PATH }))"
    ],
    command: process.execPath,
    env(input = {}) {
      envInputs.push({
        id: input.id || "",
        namespace: input.namespace || ""
      });
      return {
        DYNAMIC_TERMINAL_ID: input.id || "",
        PLAYWRIGHT_BROWSERS_PATH: "/tmp/preview-tried-to-override-playwright"
      };
    },
    mode: "pty",
    purpose: "preview",
    terminal: {
      namespace
    }
  });

  try {
    assert.equal(result.ok, true, result.output);
    const snapshot = await waitForTerminalOutput(result.id, namespace, result.id);
    const line = snapshot.output
      .split(/\r?\n/u)
      .find((candidate) => candidate.includes("DYNAMIC_TERMINAL_ID") || candidate.includes("dynamic")) || "{}";
    assert.deepEqual(JSON.parse(line), {
      browsers: `${RUNTIME_PACKS}/playwright/browsers`,
      dynamic: result.id
    });
    assert.deepEqual(envInputs, [
      {
        id: result.id,
        namespace
      }
    ]);
  } finally {
    if (result.id) {
      await closeTerminalSession(result.id, {
        namespace
      });
    }
  }
});

test("execution gateway dynamic PTY env overrides inherited non-policy env", async () => {
  const namespace = `v64-exec-pty-env-override-${Date.now()}`;
  const result = await runVibe64Command({
    args: [
      "-e",
      "console.log('DYNAMIC_OVERRIDE:' + process.env.DYNAMIC_OVERRIDE)"
    ],
    baseEnv: {
      DYNAMIC_OVERRIDE: "inherited"
    },
    command: process.execPath,
    env: () => ({
      DYNAMIC_OVERRIDE: "launch-spec"
    }),
    mode: "pty",
    purpose: "preview",
    terminal: {
      namespace
    }
  });

  try {
    assert.equal(result.ok, true, result.output);
    const snapshot = await waitForTerminalOutput(result.id, namespace, "DYNAMIC_OVERRIDE:");
    assert.match(snapshot.output, /DYNAMIC_OVERRIDE:launch-spec/u);
  } finally {
    if (result.id) {
      await closeTerminalSession(result.id, {
        namespace
      });
    }
  }
});

test("execution gateway rejects function args outside pty mode", async () => {
  const result = await runVibe64Command({
    args: () => ["-e", "console.log('nope')"],
    command: process.execPath,
    mode: "capture"
  });

  assert.equal(result.ok, false);
  assert.equal(result.code, "vibe64_command_args_function_requires_pty");
});

test("execution gateway rejects function env outside pty mode", async () => {
  const result = await runVibe64Command({
    command: process.execPath,
    env: () => ({
      DYNAMIC: "nope"
    }),
    mode: "capture"
  });

  assert.equal(result.ok, false);
  assert.equal(result.code, "vibe64_command_env_function_requires_pty");
});

test("execution gateway pty mode spools real-user helper payloads centrally", async (t) => {
  useHost(t, MANAGED_HOST);
  const root = await mkdtemp(path.join(os.tmpdir(), "v64-exec-pty-helper-"));
  const namespace = `v64-exec-pty-helper-${Date.now()}`;
  const actorUid = process.getuid() === 1001 ? 1002 : 1001;
  const actorGid = process.getgid() === 1001 ? 1002 : 1001;
  let result;
  t.after(async () => {
    try {
      if (result?.id) await closeTerminalSession(result.id, { namespace });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
  // It runs until its terminal closes, as the helper does: the payload it was given is read while it runs.
  await writeExecutable(path.join(root, "sudo"), FIXTURE_SUDO_UNTIL_CLOSED);
  const previousPath = process.env.PATH;
  process.env.PATH = root;
  try {
    result = await runPtyCommand({
      args: ["auth", "status"],
      command: "gh",
      cwd: "/home/ada",
      envPolicy: "auth",
      mode: "pty",
      purpose: "github",
      terminal: {
        helperPayloadRoot: root,
        namespace
      }
    }, {
      actor: {
        requiresRealUser: true,
        user: {
          gid: actorGid,
          home: "/home/ada",
          uid: actorUid,
          username: "ada"
        }
      },
      cwd: "/home/ada",
      env: {
        GH_PROMPT_DISABLED: "1",
        HOME: "/home/ada",
        LOGNAME: "ada",
        USER: "ada"
      }
    });
  } finally {
    if (previousPath === undefined) delete process.env.PATH;
    else process.env.PATH = previousPath;
  }

  assert.equal(result.ok, true, result.error);
  const terminal = await waitForTerminalOutput(result.id, namespace, "fixture-sudo-only");
  assert.match(terminal.output, /fixture-sudo-only/u);
  const payloadRoot = path.join(root, "exec-helper-payloads");
  const payloadFiles = await readdir(payloadRoot);
  assert.equal(payloadFiles.length, 1);
  const payload = JSON.parse(await readFile(path.join(payloadRoot, payloadFiles[0]), "utf8"));
  assert.equal(payload.command, "gh");
  assert.deepEqual(payload.args, ["auth", "status"]);
  assert.equal(payload.cwd, "/home/ada");
  assert.equal(payload.env.HOME, "/home/ada");
  assert.equal(payload.gid, actorGid);
  assert.equal(payload.home, "/home/ada");
  assert.equal(payload.operation, "account-auth-terminal");
  assert.equal(payload.uid, actorUid);
  assert.equal(payload.username, "ada");
});

test("execution gateway helper-backed pty evaluates terminal args and env factories", async (t) => {
  useHost(t, MANAGED_HOST);
  const root = await mkdtemp(path.join(os.tmpdir(), "v64-exec-pty-helper-dynamic-"));
  const namespace = `v64-exec-pty-helper-dynamic-${Date.now()}`;
  const actorUid = process.getuid() === 1001 ? 1002 : 1001;
  const actorGid = process.getgid() === 1001 ? 1002 : 1001;
  let result;
  t.after(async () => {
    try {
      if (result?.id) await closeTerminalSession(result.id, { namespace });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
  await writeExecutable(path.join(root, "sudo"), FIXTURE_SUDO_UNTIL_CLOSED);
  const previousPath = process.env.PATH;
  process.env.PATH = root;
  try {
    result = await runPtyCommand({
      args: (input = {}) => ["auth", input.id || ""],
      command: "gh",
      cwd: "/home/ada",
      envFactory: (input = {}) => ({
        TERMINAL_ID: input.id || ""
      }),
      envPolicy: "auth",
      mode: "pty",
      purpose: "github",
      terminal: {
        helperPayloadRoot: root,
        namespace
      }
    }, {
      actor: {
        requiresRealUser: true,
        user: {
          gid: actorGid,
          home: "/home/ada",
          uid: actorUid,
          username: "ada"
        }
      },
      cwd: "/home/ada",
      // The gateway resolves the factory per terminal id.
      resolveEnv: (input = {}) => ({
        HOME: "/home/ada",
        LOGNAME: "ada",
        TERMINAL_ID: input.id || "",
        USER: "ada"
      })
    });
  } finally {
    if (previousPath === undefined) delete process.env.PATH;
    else process.env.PATH = previousPath;
  }

  assert.equal(result.ok, true, result.error);
  const terminal = await waitForTerminalOutput(result.id, namespace, "fixture-sudo-only");
  assert.match(terminal.output, /fixture-sudo-only/u);
  const payloadRoot = path.join(root, "exec-helper-payloads");
  const payloadFiles = await readdir(payloadRoot);
  assert.equal(payloadFiles.length, 1);
  const payload = JSON.parse(await readFile(path.join(payloadRoot, payloadFiles[0]), "utf8"));
  assert.deepEqual(payload.args, ["auth", result.id]);
  assert.equal(payload.env.TERMINAL_ID, result.id);
  assert.equal(payload.env.HOME, "/home/ada");
  assert.equal(payload.uid, actorUid);
  assert.equal(payload.gid, actorGid);
});

// A payload holds the command's whole env, a sign-in's secrets among them. The helper removes one it takes; one it
// never takes (sudo -n ended before it ran, with no rule for it, or the terminal never started) stayed on disk for
// good, one more for each failed start.
test("a real-user terminal's helper payload is removed once its terminal ends, or when the terminal never starts", async (t) => {
  useHost(t, MANAGED_HOST);
  const root = await mkdtemp(path.join(os.tmpdir(), "v64-exec-pty-helper-leftover-"));
  const namespace = `v64-exec-pty-helper-leftover-${Date.now()}`;
  const actorUid = process.getuid() === 1001 ? 1002 : 1001;
  const actorGid = process.getgid() === 1001 ? 1002 : 1001;
  let ended;
  t.after(async () => {
    try {
      if (ended?.id) await closeTerminalSession(ended.id, { namespace });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
  // sudo -n with no rule for the helper ends at once, before any helper reads the payload.
  await writeExecutable(path.join(root, "sudo"), `#!${process.execPath}\nprocess.exit(1);\n`);
  const request = {
    args: ["auth", "status"],
    command: "gh",
    cwd: "/home/ada",
    envPolicy: "auth",
    mode: "pty",
    purpose: "github",
    terminal: { helperPayloadRoot: root, namespace }
  };
  const options = {
    actor: { requiresRealUser: true, user: { gid: actorGid, home: "/home/ada", uid: actorUid, username: "ada" } },
    cwd: "/home/ada",
    env: { GH_TOKEN: "fixture-secret", HOME: "/home/ada", LOGNAME: "ada", USER: "ada" }
  };
  const payloadRoot = path.join(root, "exec-helper-payloads");
  const previousPath = process.env.PATH;
  const startPty = async () => {
    process.env.PATH = root;
    try {
      return await runPtyCommand(request, options);
    } finally {
      if (previousPath === undefined) delete process.env.PATH;
      else process.env.PATH = previousPath;
    }
  };

  ended = await startPty();
  assert.equal(ended.ok, true, ended.error);
  // A terminal reads exited once its close step has run.
  assert.equal((await waitForTerminalStatus(ended.id, namespace, "exited")).status, "exited");
  assert.deepEqual(await readdir(payloadRoot), [], "the payload of a terminal whose sudo ended at once stayed");

  const spawnTerminal = nodePty.spawn;
  nodePty.spawn = () => {
    throw Object.assign(new Error("no pseudo-terminal is free"), { code: "EAGAIN" });
  };
  let refused;
  try {
    refused = await startPty();
  } finally {
    nodePty.spawn = spawnTerminal;
  }
  assert.equal(refused.ok, false);
  assert.match(refused.error, /no pseudo-terminal is free/u);
  assert.deepEqual(await readdir(payloadRoot), [], "the payload of a terminal that never started stayed");
});


// 12 Dec 2026: a managed host ran the editor in a shared group, not the one its account record names, and the
// editor's own commands counted as another identity: they lost their runtime folder (and, off a managed host, the
// launching shell's PATH). A runtime folder and a shell's PATH belong to the account's uid, so the editor's own commands
// keep them; its actor still names the record's group, the only one the host's helper accepts for a managed start
// (executionIdentity.js), and a person's command in the wrong group still counts as another identity.
test("the editor's own commands keep their runtime folder in a group the account record doesn't name, and its actor keeps the record's group", async (t) => {
  const record = os.userInfo();
  t.mock.method(process, "getgid", () => record.gid + 1000);
  assert.equal(currentActorUser().gid, record.gid, "the record's group, which the host's helper checks");
  const runtimeDir = await mkdtemp(path.join(os.tmpdir(), "v64-editor-group-"));
  t.after(() => rm(runtimeDir, { recursive: true, force: true }));
  for (const actor of ["daemon", "app"]) {
    const result = await runVibe64Command({ actor, command: process.execPath,
      args: ["-e", "console.log(JSON.stringify({ runtime: process.env.XDG_RUNTIME_DIR }))"],
      baseEnv: { XDG_RUNTIME_DIR: runtimeDir }, gitIdentity: "none"
    });
    assert.equal(result.ok, true, result.error || result.output);
    assert.deepEqual(JSON.parse(result.stdout), { runtime: runtimeDir }, actor);
  }
  const person = { actor: "owner-user", requiresRealUser: true, user: currentActorUser() };
  assert.equal(processMatchesActor(person), false, "a person's command in another group is still another identity");
  assert.equal(realUserActorRequiresInstalledHelper(person), true);
});

test("execution gateway retains the runtime directory only for the same OS identity", async (t) => {
  inAccountsOwnGroup(t);
  const runtimeDir = await mkdtemp(path.join(os.tmpdir(), "v64-runtime-env-"));
  try {
    // These commands name no one, so nothing reads the account's Git identity.
    for (const actor of ["daemon", "app"]) {
      const result = await runVibe64Command({ actor, command: process.execPath,
        args: ["-e", "console.log(JSON.stringify({ runtime: process.env.XDG_RUNTIME_DIR }))"],
        baseEnv: { XDG_RUNTIME_DIR: runtimeDir }, gitIdentity: "none"
      });
      assert.equal(result.ok, true, result.error || result.output);
      assert.deepEqual(JSON.parse(result.stdout), { runtime: runtimeDir });
    }
    // This OS identity with a home of the test's own, where its Git config is read, never the account's own home.
    const user = { ...currentActorUser(), home: path.join(runtimeDir, "home") };
    await mkdir(user.home);
    assert.equal(resolveCommandEnv({ actor: { user: { ...user, uid: user.uid + 1 } },
      baseEnv: { XDG_RUNTIME_DIR: runtimeDir } }).XDG_RUNTIME_DIR, undefined);
    assert.equal(resolveCommandEnv({ actor: { user },
      baseEnv: { XDG_RUNTIME_DIR: "relative/runtime" } }).XDG_RUNTIME_DIR, undefined);
    assert.throws(() => resolveCommandEnv({ actor: { user },
      baseEnv: { XDG_RUNTIME_DIR: runtimeDir }, request: { env: { XDG_RUNTIME_DIR: "/caller/override" } }
    }), { code: "vibe64_command_env_policy_reserved" });
  } finally {
    await rm(runtimeDir, { recursive: true, force: true });
  }
});
