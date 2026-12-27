import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { fdatasync, fdatasyncSync, fsync, fsyncSync } from "node:fs";
import { mkdtemp, open, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import test from "node:test";

import { runServerTests, serverTestFiles, serverTestOptions, serverTestRun } from "../../tooling/run-server-tests.mjs";
import { accountStateRoots, targetedTestArguments, withoutHostSession, withTestAppEnvironment } from "../../tooling/run-targeted-tests.mjs";
import { loadTimeBudgets } from "../../tooling/test-time-budgets.mjs";
import { BUDGET_VARIABLE, testConcurrency } from "@jskit-ai/jskit-catalog/test-budget";
import { linuxProcessStat, processEnded } from "../../packages/vibe64-execution/src/server/runtime/processEnded.js";
import { processRuns } from "../fixtures/processGroupMembers.js";

const runnerPath = fileURLToPath(new URL("../../tooling/run-targeted-tests.mjs", import.meta.url));

test("the targeted test runner executes its command-line guard", () => {
  const result = spawnSync(process.execPath, [runnerPath], {
    encoding: "utf8"
  });

  assert.equal(result.status, 1);
  assert.match(result.stderr, /Refusing to run an untargeted test command/u);
});

test("the root test command requires one explicit test file", async () => {
  assert.throws(
    () => targetedTestArguments([]),
    /Refusing to run an untargeted test command/u
  );
  assert.throws(
    () => targetedTestArguments([
      "tests/server/one.unit.test.js",
      "tests/server/two.unit.test.js"
    ]),
    /Pass exactly one test file/u
  );

  const manifest = JSON.parse(await readFile(new URL("../../package.json", import.meta.url)));
  assert.equal(manifest.scripts.test, "node tooling/run-targeted-tests.mjs");
});

test("the targeted test command passes Node test options through to its one file", () => {
  assert.deepEqual(
    targetedTestArguments([
      "--runInBand",
      "--test-name-pattern=closes",
      "tests/server/codexTemporaryConversationLifecycle.unit.test.js"
    ]),
    [
      "--test-name-pattern=closes",
      "tests/server/codexTemporaryConversationLifecycle.unit.test.js"
    ]
  );
});

test("test files run as many at once as the machine's test budget allows", () => {
  // JSKIT's budget: V64_TEST_CONCURRENCY when it is a whole number of at least 1, otherwise half the machine.
  assert.equal(BUDGET_VARIABLE, "V64_TEST_CONCURRENCY");
  assert.equal(testConcurrency({ env: {}, parallelism: 2 }), 1);
  assert.equal(testConcurrency({ env: {}, parallelism: 1 }), 1);
  assert.equal(testConcurrency({ env: {}, parallelism: 8 }), 4);
  assert.equal(testConcurrency({ env: { [BUDGET_VARIABLE]: "3" }, parallelism: 2 }), 3);
  for (const value of [" ", "0", "-1", "1.5", "two"]) {
    assert.equal(testConcurrency({ env: { [BUDGET_VARIABLE]: value }, parallelism: 8 }), 4);
  }
});

test("the full server suite loads the host path guard and the skipped disk flush a single-file run loads, and blocking report writes", () => {
  const guard = `--import=${new URL("../../tooling/test-host-path-guard.mjs", import.meta.url).href}`;
  const flush = `--import=${new URL("../../tooling/test-skip-disk-flush.mjs", import.meta.url).href}`;
  const blocking = `--import=${new URL("../../tooling/test-report-blocking-stdout.mjs", import.meta.url).href}`;
  const { args, env } = serverTestRun({ [BUDGET_VARIABLE]: "3", NODE_OPTIONS: "--no-warnings" });
  // The guard's entry names the run's TMPDIR, which a command a test starts with a TMPDIR of its own still counts, and
  // the Vibe64 state no test may change: the account's (this process's own environment) and the run home's.
  const states = [...new Set([...accountStateRoots(process.env), ...accountStateRoots({ HOME: env.HOME })])];
  const runTemp = `${guard}?run-tmpdir=${encodeURIComponent(os.tmpdir())}` +
    states.map((root) => `&state-root=${encodeURIComponent(root)}`).join("");
  assert.equal(env.NODE_OPTIONS, `--no-warnings ${runTemp} ${flush} ${blocking}`);
  assert.ok(args.includes("--test-concurrency=3"));
  assert.equal(args.at(-1), "tests/server/*.test.js");
  // Preloads already in NODE_OPTIONS are not added twice.
  assert.equal(serverTestRun({ NODE_OPTIONS: `${guard} ${flush} ${blocking}` }).env.NODE_OPTIONS, `${guard} ${flush} ${blocking}`);
});

test("a server test process's file flushes return without waiting for the disk, and still refuse a closed file", async (t) => {
  // This file's own process runs under the preload, as every server test process does.
  const directory = await mkdtemp(path.join(os.tmpdir(), "v64-flush-"));
  t.after(() => rm(directory, { force: true, recursive: true }));
  const handle = await open(path.join(directory, "record.json"), "w");
  const { sync, datasync } = Object.getPrototypeOf(handle);
  assert.deepEqual([sync.name, datasync.name, fsyncSync.name, fdatasyncSync.name],
    ["syncWithoutDiskFlush", "datasyncWithoutDiskFlush", "fsyncSyncWithoutDiskFlush", "fdatasyncSyncWithoutDiskFlush"]);
  await handle.writeFile("{}");
  await handle.sync();
  await handle.datasync();
  const descriptor = handle.fd;
  fsyncSync(descriptor);
  await new Promise((resolve, reject) => fsync(descriptor, (error) => (error ? reject(error) : resolve())));
  await handle.close();
  await assert.rejects(handle.sync(), { code: "EBADF" });
  const neverOpened = 2 ** 30;
  assert.throws(() => fsyncSync(neverOpened), { code: "EBADF" });
  await assert.rejects(new Promise((resolve, reject) => fdatasync(neverOpened, (error) => (error ? reject(error) : resolve()))),
    { code: "EBADF" });
  assert.equal(await readFile(path.join(directory, "record.json"), "utf8"), "{}");
});

test("every test run is APP_ENV=test, as jskit test runs it, and none runs where APP_ENV is staging or production", () => {
  for (const shell of [{}, { APP_ENV: "" }, { APP_ENV: "development" }, { APP_ENV: "test" }]) {
    assert.equal(serverTestRun(shell).env.APP_ENV, "test", JSON.stringify(shell));
    assert.equal(withTestAppEnvironment(shell).APP_ENV, "test", JSON.stringify(shell));
  }
  for (const appEnv of ["staging", "production"]) {
    const refusal = new RegExp(`^Error: Vibe64's tests run with APP_ENV=test, and APP_ENV is ${appEnv} here`, "u");
    assert.throws(() => serverTestRun({ APP_ENV: appEnv }), refusal);
    assert.throws(() => withTestAppEnvironment({ APP_ENV: appEnv }), refusal);
  }
});

// The client suite (npm run test:client, a part of npm run verify and CI's client job) runs as every other runner does:
// without the shell's session, in a home of its own, under the guard naming the account's state, and as APP_ENV=test.
test("the client suite runs without the shell's session, in a home of its own, as APP_ENV=test, and never where APP_ENV is staging or production", async () => {
  const manifest = JSON.parse(await readFile(new URL("../../package.json", import.meta.url)));
  assert.equal(manifest.scripts["test:client"], "node tooling/run-client-tests.mjs");
  const { clientTestRun } = await import("../../tooling/run-client-tests.mjs");
  const shell = { ...process.env, VIBE64_SYSTEM_ROOT: "/host/system", GENESIS_SESSION_ID: "host-session",
    HOME: "/etc/codex/someone", TMPDIR: os.tmpdir(), APP_ENV: "development", NODE_OPTIONS: "" };
  const { args, env } = clientTestRun(["tests/client/a.vitest.js"], shell);
  assert.match(args[0], /vitest\.mjs$/u);
  assert.deepEqual(args.slice(1), ["run", "tests/client/a.vitest.js"], "the files given, and only those");
  assert.equal("VIBE64_SYSTEM_ROOT" in env, false);
  assert.equal("GENESIS_SESSION_ID" in env, false);
  assert.ok(env.HOME.startsWith(`${os.tmpdir()}/`), env.HOME);
  assert.equal(env.APP_ENV, "test");
  assert.match(env.NODE_OPTIONS, /test-host-path-guard\.mjs\?run-tmpdir=[^ ]*&state-root=%2Fhost%2Fsystem/u);
  for (const appEnv of ["staging", "production"]) {
    assert.throws(() => clientTestRun([], { ...shell, APP_ENV: appEnv }), new RegExp(`APP_ENV is ${appEnv} here`, "u"));
  }
});

// A runner of this checkout, outside any test runner, session or check, with `env` added.
function outsideRunner(args, env = {}) {
  const dropped = new Set(["NODE_TEST_CONTEXT", "VIBE64_SESSION_RENAME_CONTROL", "VIBE64_CHECK_ID", "APP_ENV"]);
  const outside = Object.fromEntries(Object.entries(process.env).filter(([name]) => !dropped.has(name)));
  return spawnSync(process.execPath, args, { cwd: fileURLToPath(new URL("../..", import.meta.url)), encoding: "utf8",
    env: { ...outside, ...env }, timeout: 30_000 });
}

test("a single client file runs nowhere APP_ENV is staging or production", () => {
  const refused = outsideRunner(["tooling/run-targeted-client-tests.mjs", "tests/client/missing.vitest.js"], { APP_ENV: "production" });
  assert.equal(refused.status, 1, refused.stderr);
  assert.match(refused.stderr, /APP_ENV is production here/u);
});

test("a single client file that is missing gets the usage line, not a stack", () => {
  const usage = outsideRunner(["tooling/run-targeted-client-tests.mjs", "tests/client/missing.vitest.js"]);
  assert.equal(usage.status, 1, usage.stderr);
  assert.match(usage.stderr, /tests\/client\/missing\.vitest\.js is not a file\. Pass exactly one client test file: /u);
  assert.doesNotMatch(usage.stderr, /^\s+at /mu, "no stack");
});

test("the full server suite gives its run a home of its own inside its TMPDIR, never the account's", () => {
  const { env } = serverTestRun({ ...process.env, HOME: "/etc/codex/someone", TMPDIR: os.tmpdir() });
  assert.ok(env.HOME.startsWith(`${os.tmpdir()}/`), env.HOME);
  assert.equal(env.XDG_CACHE_HOME, undefined, "the account's cache folder is not named, so it follows the run's HOME");
});

test("tests run without the Vibe64 session the shell belongs to, keeping the rest of its environment", () => {
  const wrapper = path.join(os.tmpdir(), "v64-managed-git");
  const shell = {
    VIBE64_SYSTEM_ROOT: "/host/system",
    // The session editor's own application: a Vibe64 a test starts is this checkout's.
    VIBE64_APP_ROOT: "/host/app",
    GENESIS_PROJECT_ROOT: "/host/project",
    GENESIS_SESSION_ID: "host-session",
    VIBE64_CODEX_GIT_COMMAND_WRAPPER_DIR: wrapper,
    VIBE64_CODEX_GIT_COMMAND_SOCKET: "/host/git.sock",
    // The record where the host's runtime guard notes the tools it refuses the check running the tests.
    VIBE64_BLOCKED_TOOLS_FILE: "/host/tmp/vibe64-blocked-tools-check",
    VIBE64_PROJECTS_ROOT: "/kept/projects",
    HOME: "/kept/home",
    PATH: [`${wrapper}${path.sep}`, "/usr/local/bin", "", "/usr/bin"].join(path.delimiter)
  };
  const kept = {
    VIBE64_PROJECTS_ROOT: "/kept/projects",
    HOME: "/kept/home",
    PATH: ["/usr/local/bin", "", "/usr/bin"].join(path.delimiter)
  };
  assert.deepEqual(withoutHostSession(shell), kept);
  assert.equal(shell.VIBE64_SYSTEM_ROOT, "/host/system", "the shell's own environment is left as it was");
  // The full server suite takes the same environment.
  const { env } = serverTestRun(shell);
  for (const name of ["VIBE64_SYSTEM_ROOT", "VIBE64_APP_ROOT", "GENESIS_PROJECT_ROOT", "GENESIS_SESSION_ID", "VIBE64_CODEX_GIT_COMMAND_WRAPPER_DIR",
    "VIBE64_CODEX_GIT_COMMAND_SOCKET", "VIBE64_BLOCKED_TOOLS_FILE"]) {
    assert.equal(name in env, false, name);
  }
  assert.equal(env.PATH, kept.PATH);
  // Without a managed Git wrapper, PATH is left whole.
  assert.equal(withoutHostSession({ PATH: shell.PATH }).PATH, shell.PATH);
});

test("a test file's process ended by --test-force-exit still delivers its whole report", { skip: process.platform === "win32" }, async (t) => {
  // The process exits as --test-force-exit ends it, with process.exit(), right
  // after writing a report larger than a pipe holds, while the runner is too
  // busy to read it.
  const size = 4 * 1024 * 1024;
  const directory = await mkdtemp(path.join(os.tmpdir(), "v64-report-"));
  t.after(() => rm(directory, { force: true, recursive: true }));
  const file = path.join(directory, "report.test.js");
  await writeFile(file, `process.stdout.write(Buffer.alloc(${size}, 120));\nprocess.exit(0);\n`);
  const delivered = async (env, readWhen) => {
    const child = spawn(process.execPath, [file], { env: { ...env, NODE_TEST_CONTEXT: "child-v8" }, stdio: ["ignore", "pipe", "ignore"] });
    await readWhen(child);
    let bytes = 0;
    for await (const chunk of child.stdout) bytes += chunk.length;
    return bytes;
  };
  assert.ok(await delivered({ ...process.env, NODE_OPTIONS: "" }, (child) => once(child, "exit")) < size,
    "without blocking writes, a process that exits before the runner reads loses its report's end");
  // With them its last write waits for the runner, however late it reads.
  assert.equal(await delivered(serverTestRun(process.env).env, () => delay(500)), size);
});

test("the full server suite gives every test a hard deadline and stops at its wall-clock bound", () => {
  const budgets = loadTimeBudgets("server");
  const { args, deadlineMs } = serverTestRun({});
  assert.ok(budgets.testMs > 0 && budgets.testMs < budgets.wallMs);
  assert.ok(args.includes(`--test-timeout=${budgets.testMs}`));
  // A file whose hung test left a server or timer open still ends with its tests.
  assert.ok(args.includes("--test-force-exit"));
  assert.equal(deadlineMs, budgets.wallMs);
});

// 4 Dec: a check of named files (the Stack's ## Test files entry) runs them as npm run test:full does, and lists them
// first with --list, as jskit test --list prints them, running nothing.
test("npm run test:full runs named server test files with the suite's setup, and --list lists them, running nothing", () => {
  assert.deepEqual(serverTestOptions(["tests/server/a.test.js", "./tests/server/b.test.js"]),
    { files: ["tests/server/a.test.js", "./tests/server/b.test.js"] });
  assert.deepEqual(serverTestOptions(["--list"]), { list: true, files: [] });
  assert.deepEqual(serverTestOptions(["--list", "tests/server/a.test.js"]), { list: true, files: ["tests/server/a.test.js"] });
  assert.equal(serverTestOptions(["--list", "--shard=1/2"]), null);
  const named = "tests/server/testCommand.unit.test.js";
  const run = serverTestRun({}, loadTimeBudgets("server"), { files: [named] });
  assert.deepEqual(run.args.slice(-1), [named], "the named file in the pattern's place");
  assert.ok(run.args.includes("--test-force-exit") && /test-host-path-guard/u.test(run.env.NODE_OPTIONS), "with the suite's setup");
  assert.deepEqual(serverTestFiles([`./${named}`, named, "tests/client/x.test.js", "tests/server/missing.test.js", "package.json"]), [named]);
  assert.ok(serverTestFiles().includes(named), "no names: every server test file");
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  const listed = spawnSync(process.execPath, ["tooling/run-server-tests.mjs", "--list", named, "tests/client/x.test.js"], { encoding: "utf8", env });
  assert.equal(listed.status, 0, listed.stderr);
  assert.equal(listed.stdout, `${named}\nTotal: 1 file\n`);
  const refused = spawnSync(process.execPath, ["tooling/run-server-tests.mjs", "package.json"], { encoding: "utf8", env });
  assert.equal(refused.status, 1);
  assert.match(refused.stderr, /package\.json is none/u);
});

// A check reads which tests a run of named files ran from the runner's own per-test report (node's JUnit report beside its
// spec report, vitest's verbose report), so each single-run command takes its runner's reporters before the files.
test("npm run test:full takes node's reporters before named files, adding each it lacks to the suite's own", () => {
  const files = ["tests/server/a.test.js"];
  const junit = ["--test-reporter=junit", "--test-reporter-destination=stderr"];
  assert.deepEqual(serverTestOptions(["--test-reporter=spec", "--test-reporter-destination=stdout", ...junit, ...files]),
    { files, reporters: [["spec", "stdout"], ["junit", "stderr"]] });
  for (const argv of [
    junit, // no file
    ["--list", ...junit, ...files],
    [...files, ...junit], // after the files
    ["--test-reporter=junit", ...files], // no destination
    ["--test-reporter=junit", "--test-reporter-destination=report.xml", ...files], // a file, not a stream
    ["--test-reporter=./mine.mjs", "--test-reporter-destination=stderr", ...files],
    ["--shard=1/2", ...junit]
  ]) {
    assert.equal(serverTestOptions(argv), null, argv.join(" "));
  }
  const { args } = serverTestRun({}, loadTimeBudgets("server"), serverTestOptions(["--test-reporter=spec",
    "--test-reporter-destination=stdout", ...junit, ...files]));
  const pairs = args.filter((arg) => arg.startsWith("--test-reporter"));
  // spec on stdout once, the time budget reporter kept, the JUnit report added.
  assert.deepEqual(pairs, ["--test-reporter=spec", "--test-reporter-destination=stdout",
    "--test-reporter=./tooling/test-time-budget-reporter.mjs", "--test-reporter-destination=stderr", ...junit]);
  assert.deepEqual(args.slice(-1), files);
  assert.deepEqual(serverTestRun({}, loadTimeBudgets("server"), { files }).args.filter((arg) => arg.startsWith("--test-reporter")),
    pairs.slice(0, 4), "no reporters given: the suite's own");
});

test("npm run test:client:file takes vitest's reporters before its file, keeping the config's time budget reporter", async () => {
  const { TIME_BUDGET_REPORTER, clientFileArgs, clientFileOptions } = await import("../../tooling/run-targeted-client-tests.mjs");
  const file = "tests/client/a.vitest.js";
  assert.deepEqual(clientFileOptions([file]), { target: file, reporters: [] });
  assert.deepEqual(clientFileOptions(["--reporter=verbose", file]), { target: file, reporters: ["--reporter=verbose"] });
  for (const argv of [[file, "--reporter=verbose"], ["--reporter=json", file], ["--reporter=verbose", "--reporter=verbose", file],
    ["--grep=x", file], [file, "tests/client/b.vitest.js"]]) {
    assert.equal(clientFileOptions(argv), null, argv.join(" "));
  }
  assert.deepEqual(clientFileArgs("vitest.mjs", clientFileOptions([file])), ["vitest.mjs", "run", file]);
  assert.deepEqual(clientFileArgs("vitest.mjs", clientFileOptions(["--reporter=verbose", file])),
    ["vitest.mjs", "run", "--reporter=verbose", `--reporter=${TIME_BUDGET_REPORTER}`, file]);
  // The reporter vite.config.mjs's reporters hold beside `default`, which a reporter on the command line replaces.
  const config = await readFile(fileURLToPath(new URL("../../vite.config.mjs", import.meta.url)), "utf8");
  assert.ok(config.includes(`reporters: ["default", "${TIME_BUDGET_REPORTER}"]`));
  const refused = outsideRunner(["tooling/run-targeted-client-tests.mjs", "--reporter=json", file]);
  assert.equal(refused.status, 1, refused.stderr);
  assert.match(refused.stderr, /Pass exactly one client test file: /u);
});

test("CI runs the server suite in shards that together run every file once", async (t) => {
  assert.deepEqual(serverTestOptions([]), {});
  assert.deepEqual(serverTestOptions(["--shard=2/4"]), { shard: "2/4" });
  for (const argv of [["--shard=0/4"], ["--shard=5/4"], ["--shard=1"], ["--shard=1/4", "--shard=2/4"], ["tests/server/one.unit.test.js", "--shard=1/2"]]) {
    assert.equal(serverTestOptions(argv), null, argv.join(" "));
  }
  const { args } = serverTestRun({}, loadTimeBudgets("server"), { shard: "2/4" });
  assert.ok(args.includes("--test-shard=2/4"));
  assert.equal(args.at(-1), "tests/server/*.test.js");
  assert.equal(serverTestRun({}).args.some((arg) => arg.startsWith("--test-shard")), false);
  // Node's --test-shard: each file of the pattern runs in exactly one of the shards.
  const directory = await mkdtemp(path.join(os.tmpdir(), "v64-server-shards-"));
  t.after(() => rm(directory, { force: true, recursive: true }));
  const names = ["a", "b", "c", "d", "e"];
  await Promise.all(names.map((name) => writeFile(path.join(directory, `${name}.test.js`),
    `require("node:fs").appendFileSync(${JSON.stringify(path.join(directory, "ran"))}, "${name}\\n");\n`)));
  // This file runs under the test runner itself, whose NODE_TEST_CONTEXT would make the inner runner run nothing.
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  for (const shard of ["1/2", "2/2"]) {
    const result = spawnSync(process.execPath, ["--test", `--test-shard=${shard}`, "*.test.js"], { cwd: directory, encoding: "utf8", env });
    assert.equal(result.status, 0, result.stdout + result.stderr);
  }
  assert.deepEqual((await readFile(path.join(directory, "ran"), "utf8")).trim().split("\n").sort(), names);
});

test("a server run past its deadline is stopped with every process it started", async (t) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "v64-server-run-deadline-"));
  t.after(() => rm(directory, { force: true, recursive: true }));
  const pidFile = path.join(directory, "child.pid");
  const messages = [];
  t.mock.method(console, "error", (message) => messages.push(message));
  // A runner and a child that both ignore SIGTERM, as a wedged run would.
  const runner = [
    "const { spawn } = require('node:child_process');",
    "process.on('SIGTERM', () => {});",
    "const child = spawn(process.execPath, ['-e', \"process.on('SIGTERM', () => {}); setInterval(() => {}, 1000);\"], { stdio: 'ignore' });",
    "require('node:fs').writeFileSync(process.argv[1], String(child.pid));",
    "setInterval(() => {}, 1000);"
  ].join("\n");
  const started = Date.now();
  const exitCode = await runServerTests(
    { args: ["-e", runner, pidFile], deadlineMs: 1_500, env: process.env },
    { graceMs: 100 }
  );
  assert.equal(exitCode, 1);
  assert.ok(Date.now() - started < 10_000);
  assert.match(messages.join("\n"), /ran past its \d+ min wall-clock bound/u);
  const childPid = Number(await readFile(pidFile, "utf8"));
  assert.ok(childPid > 1);
  // A runner that stopped killing its process tree must not leave this SIGTERM-ignoring child running on the machine.
  // Only a process that still runs that child's script is killed, never an unrelated one that reused the number.
  t.after(async () => {
    try {
      if ((await readFile(`/proc/${childPid}/cmdline`, "utf8")).includes("setInterval")) process.kill(childPid, "SIGKILL");
    } catch { /* already gone */ }
  });
  // The child outlived the runner, so its new parent reaps it: PID 1 or a subreaper, neither of them this run, and on
  // a loaded host that can take longer than this test waits. Until then kill(pid, 0) still answers, so on Linux a
  // child that is a zombie, exiting, or has SIGKILL pending counts as stopped too.
  const killedOnLinux = async () => {
    try {
      const stat = await readFile(`/proc/${childPid}/stat`, "utf8");
      const parsed = linuxProcessStat(stat);
      const PF_EXITING = 0x4;
      if (parsed && (processEnded(parsed) || (parsed.flags & PF_EXITING) !== 0)) return true;
      const pending = (await readFile(`/proc/${childPid}/status`, "utf8")).matchAll(/^(?:SigPnd|ShdPnd):\s*([0-9a-f]+)$/gmu);
      return [...pending].some(([, mask]) => (BigInt(`0x${mask}`) & (1n << 8n)) !== 0n);
    } catch {
      return false;
    }
  };
  const childStopped = async () => {
    for (let attempt = 0; attempt < 50; attempt += 1) {
      if (!processRuns(childPid) || await killedOnLinux()) return true;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    return false;
  };
  assert.equal(await childStopped(), true);
});

// A suite's script names no test file or folder: the folder lives only in its runner's config (playwright.config.mjs's
// testDir, vite.config's test.include), so files given to the script (`npm run test:e2e -- <spec>`) are the only ones it
// runs, and a failed final check reruns just its failed files. A subset is picked by tag (--grep) or project, never by
// naming files. tooling/run-targeted-tests.mjs is exempt by design: it runs exactly the one file it is given.
test("a test suite's script names no test file or folder, only its runner's config does", async () => {
  const manifest = JSON.parse(await readFile(new URL("../../package.json", import.meta.url)));
  const suiteRunner = /\b(?:playwright\s+test|vitest|jskit\s+test|run-server-tests\.mjs|run-client-tests\.mjs|node\s+--test)\b/u;
  const testPath = /^(?:\.\/)?tests(?:\/|$)|\.(?:spec|test|vitest)\.[cm]?[jt]s$/u;
  const named = Object.entries(manifest.scripts)
    .filter(([, command]) => suiteRunner.test(command))
    .flatMap(([script, command]) => command.split(/\s+/u).filter((word) => testPath.test(word.replace(/^["']|["']$/gu, "")))
      .map((word) => `${script}: ${word}`));
  assert.deepEqual(named, [], "name the folder only in the runner's config (playwright.config.mjs testDir, vite.config " +
    "test.include) and pick a subset with a tag (--grep) or a Playwright project");
  // The browser suite is the whole suite; its narrower runs pick their tests by tag.
  assert.equal(manifest.scripts["test:e2e"], "playwright test");
  assert.equal(manifest.scripts["test:e2e:preview"], "playwright test --grep @preview-lifecycle");
  assert.equal(manifest.scripts["test:e2e:shell"], "playwright test --grep @base-shell");
  assert.equal(manifest.scripts["test:e2e:smoke"], "playwright test --grep \"@smoke|@preview-lifecycle\"");
});

// The Stack declares each part of npm run verify as its own Verification entry, so a host runs them side by side (on
// its test machines, where it has them) and a whole run, the plan's final check among them, runs every part once, the
// browser suite included. A part in one and not the other is a part one kind of whole run misses.
test("the Stack's Verification declares exactly npm run verify's parts, each its own entry", async () => {
  const manifest = JSON.parse(await readFile(new URL("../../package.json", import.meta.url)));
  const stack = await readFile(new URL("../../genesis/stack.md", import.meta.url), "utf8");
  const section = (name) => stack.split(/^## /mu).find((part) => part.startsWith(`${name}\n`)) || "";
  const words = (line) => [...line.matchAll(/`([^`]+)`/gu)].map((match) => match[1]);
  const verification = section("Verification").split("\n").filter((line) => line.startsWith("- Verify "))
    .map((line) => ({ label: words(line)[0], command: words(line).slice(1).join(" ") }));
  assert.deepEqual(verification.map(({ command }) => command), manifest.jskitVerify.parts.map((part) => `npm run ${part}`),
    "declare one `- Verify` entry per jskitVerify part, in its order, each `npm run <part>`");
  const labels = new Set(verification.map(({ label }) => label));
  for (const line of section("Test files").split("\n").filter((each) => each.startsWith("- Files of "))) {
    assert.ok(labels.has(words(line)[0]), `${line} names a Verification entry`);
  }
});

// A whole run's host sets V64_TEST_MAX_FAILURES on every part, so the browser part stops itself there as the server and
// client parts do; without it Playwright's own default (no limit) holds.
test("the browser suite stops at the whole run's failure limit when the host sets one", async () => {
  const previous = process.env.V64_TEST_MAX_FAILURES;
  const configUrl = new URL("../../playwright.config.mjs", import.meta.url);
  try {
    process.env.V64_TEST_MAX_FAILURES = "20";
    assert.equal((await import(`${configUrl.href}?limit`)).default.maxFailures, 20);
    delete process.env.V64_TEST_MAX_FAILURES;
    assert.equal((await import(`${configUrl.href}?none`)).default.maxFailures, undefined);
  } finally {
    if (previous === undefined) delete process.env.V64_TEST_MAX_FAILURES;
    else process.env.V64_TEST_MAX_FAILURES = previous;
  }
});

test("the full suites run under the machine's test budget", async () => {
  const manifest = JSON.parse(await readFile(new URL("../../package.json", import.meta.url)));
  assert.equal(manifest.scripts["test:full"], "node tooling/run-server-tests.mjs");
  assert.equal(manifest.scripts["test:client"], "node tooling/run-client-tests.mjs");
  for (const [scriptName, command] of Object.entries(manifest.scripts)) {
    assert.doesNotMatch(command, /node --test /u, `${scriptName} must run Node tests through a budgeted runner`);
    assert.doesNotMatch(command, /--test-concurrency|--maxWorkers|--no-file-parallelism|--workers|\s-j\s*\d/u, `${scriptName} must not fix its own concurrency`);
  }
  // npm run verify is jskit verify, which runs these parts in order and never again on a tree and inputs they passed on.
  assert.equal(manifest.scripts.verify, "jskit verify");
  assert.deepEqual(manifest.jskitVerify, {
    parts: ["lint", "verify:genesis", "test:full", "test:client", "test:e2e", "build", "verify:packages"],
    settings: ["VIBE64_*"]
  });
  for (const part of manifest.jskitVerify.parts) {
    assert.equal(typeof manifest.scripts[part], "string", `npm run ${part} is a script`);
    assert.doesNotMatch(manifest.scripts[part], /\bjskit\s+verify\b/u, `${part} doesn't run jskit verify itself`);
  }
});
