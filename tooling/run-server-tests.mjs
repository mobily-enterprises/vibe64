import { spawn } from "node:child_process";
import { globSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { pathToFileURL } from "node:url";

import { withHostPathGuard, withoutHostSession, withPreload, withRunHome, withSkippedDiskFlush, withTestAppEnvironment } from "./run-targeted-tests.mjs";
import { sessionTestsRefusal } from "./session-tests.mjs";
import { loadTimeBudgets } from "./test-time-budgets.mjs";
import { testConcurrency } from "@jskit-ai/jskit-catalog/test-budget";

// Past the run's deadline, the runner has this long to report the files still
// running before its whole process group is killed.
const DEADLINE_GRACE_MS = 10_000;
const REPORT_BLOCKING_STDOUT = new URL("./test-report-blocking-stdout.mjs", import.meta.url).href;
const SERVER_TEST_FILES = "tests/server/*.test.js";
const SERVER_TEST_FILE = /^tests\/server\/[^/]+\.test\.js$/u;
// JSKIT's file stop, the preload `jskit test` gives its files (@jskit-ai/jskit-catalog's scripts/testing/file-stop.mjs):
// in a test file's process it stops the file at the time the stops file gives it, naming it and, when its tests have
// ended, what it still holds open. A single-file run is `jskit test` under test-time-bounds.json; the whole suite runs
// its files beside each other, so it stops each at twice its budget instead (writeServerFileStops). As in jskit test, it
// is the runner's own node option, which node --test gives each file's process, never NODE_OPTIONS: its import of
// node:process opens stdin, which would make a pipe shared with every Node process a test starts non-blocking.
const JSKIT_CATALOG = path.dirname(createRequire(import.meta.url).resolve("@jskit-ai/jskit-catalog/package.json"));
const FILE_STOP = pathToFileURL(path.join(JSKIT_CATALOG, "scripts", "testing", "file-stop.mjs")).href;
const { STOPS_VARIABLE } = await import(FILE_STOP);

// npm run test:full: every server test file, as many at once as the machine's
// test budget allows (JSKIT's testConcurrency()), with the time budgets of
// tooling/test-time-budgets.json, each file under the host path guard, without
// waiting for disk flushes and with the APP_ENV=test that a single-file run
// gets too. Node expands the file pattern itself.
//
// A hang fails the run quickly instead of holding it: each test has the
// suite's testMs as a hard deadline, after which Node fails it by name; its
// file then ends as soon as its other tests have (--test-force-exit), even
// when the hung test left a server, child or timer open; and the whole run
// stops at the suite's wall-clock bound, wallMs. A file that never ends
// otherwise, because its module never reaches its tests or its after hooks
// never finish, is stopped at twice its budget by JSKIT's file stop, named
// (`stopsFile`, from writeServerFileStops). That force exit would drop
// the end of a file's report still waiting for the runner to read it, so each
// file's process writes its report with blocking writes
// (tooling/test-report-blocking-stdout.mjs).
//
// CI runs the suite in parallel jobs, one part each: with `shard` "I/N"
// (npm run test:full -- --shard=I/N), Node's --test-shard runs every Nth
// file from the Ith, so the N parts together run every file once.
//
// With `files` (npm run test:full -- <file>...), it runs only those server
// test files, with the same setup: a check of named files (the Stack's
// `## Test files` entry). `npm run test:full -- --list [<file>...]` prints
// the files such a run would take, one per line, then `Total: N file(s)`,
// running nothing, as `jskit test --list` does. A run of named files may
// also take node's reporters before them, each `--test-reporter=<name>`
// then its `--test-reporter-destination=<stdout|stderr>` (`npm run test:full
// -- --test-reporter=junit --test-reporter-destination=stderr <file>...`),
// which a check gives it to read which tests ran: the run adds each one it
// does not already have to its own (`reporters`).
export function serverTestRun(env = process.env, budgets = loadTimeBudgets("server"), { shard = "", files = [], stopsFile = "", reporters = [] } = {}) {
  const own = [
    ["--test-reporter=spec", "--test-reporter-destination=stdout"],
    ["--test-reporter=./tooling/test-time-budget-reporter.mjs", "--test-reporter-destination=stderr"]
  ];
  const added = reporters
    .map(([name, destination]) => [`--test-reporter=${name}`, `--test-reporter-destination=${destination}`])
    .filter(([reporter, destination]) => !own.some(([ownReporter, ownDestination]) => ownReporter === reporter && ownDestination === destination));
  return {
    args: [
      `--import=${FILE_STOP}`,
      "--test",
      `--test-concurrency=${testConcurrency({ env })}`,
      `--test-timeout=${budgets.testMs}`,
      "--test-force-exit",
      ...(shard ? [`--test-shard=${shard}`] : []),
      ...[...own, ...added].flat(),
      ...(files.length ? files : [SERVER_TEST_FILES])
    ],
    deadlineMs: budgets.wallMs,
    env: withPreload(withSkippedDiskFlush(withHostPathGuard(withTestAppEnvironment(withRunHome(withoutHostSession(
      stopsFile ? { ...env, [STOPS_VARIABLE]: stopsFile } : env
    ))))), REPORT_BLOCKING_STDOUT)
  };
}

// Writes in `directory` when JSKIT's file stop stops each of `files` (paths from the working directory): twice its
// budget after it starts, or after its last test while its after hooks still run. Returns the stops file.
export function writeServerFileStops(files, budgets, directory) {
  const stops = Object.fromEntries(files.map((file) => {
    const budgetMs = budgets.fileMs?.[plainFile(file)] ?? budgets.defaultFileMs;
    const ms = 2 * budgetMs;
    const reason = `past twice its ${budgetMs / 1000} s budget (tooling/test-time-budgets.json)`;
    return [path.resolve(file), { file, ms, lingerMs: ms, reason }];
  }));
  const stopsFile = path.join(directory, "file-stops.json");
  writeFileSync(stopsFile, JSON.stringify(stops));
  return stopsFile;
}

// Node's own reporters a run of named files takes (node:test/reporters), each
// to a stream, never a file.
const REPORTER = /^--test-reporter=(spec|tap|dot|junit)$/u;
const DESTINATION = /^--test-reporter-destination=(stdout|stderr)$/u;

// The command line takes nothing, one --shard=I/N with 1 <= I <= N, server
// test files, those files after reporters (serverTestRun's `reporters`), or
// --list and any files; anything else answers null.
export function serverTestOptions(argv = []) {
  if (argv.length === 0) return {};
  const shard = argv.length === 1 ? /^--shard=([1-9]\d*)\/([1-9]\d*)$/u.exec(argv[0]) : null;
  if (shard) return Number(shard[1]) <= Number(shard[2]) ? { shard: `${shard[1]}/${shard[2]}` } : null;
  const list = argv[0] === "--list";
  const reporters = [];
  let at = list ? 1 : 0;
  for (; !list && REPORTER.test(argv[at] || "") && DESTINATION.test(argv[at + 1] || ""); at += 2) {
    reporters.push([REPORTER.exec(argv[at])[1], DESTINATION.exec(argv[at + 1])[1]]);
  }
  const files = argv.slice(at);
  if (files.some((word) => word.startsWith("-")) || (reporters.length && files.length === 0)) return null;
  if (list) return { list, files };
  return reporters.length ? { files, reporters } : { files };
}

// A file as the project names it: `./tests/server/a.test.js` is `tests/server/a.test.js`.
const plainFile = (file) => path.posix.normalize(file.replaceAll("\\", "/")).replace(/^\.\//u, "");

// The files a run of these names would take: each one that is a server test
// file (tests/server/*.test.js) of `cwd`, or every server test file when none
// is named.
export function serverTestFiles(files = [], { cwd = process.cwd() } = {}) {
  if (files.length === 0) return globSync(SERVER_TEST_FILES, { cwd }).map((file) => file.split(path.sep).join("/")).sort();
  return [...new Set(files.map(plainFile))]
    .filter((file) => SERVER_TEST_FILE.test(file) && statSync(path.join(cwd, file), { throwIfNoEntry: false })?.isFile());
}

// Runs the suite in its own process group, so that its deadline stops the
// runner and every test file process it started. Resolves to the exit code:
// the runner's, or 1 past the deadline.
export function runServerTests({ args, deadlineMs, env }, options = {}) {
  const pastDeadline = `The server suite ran past its ${Math.round(deadlineMs / 60_000)} min wall-clock bound `
    + "(wallMs in tooling/test-time-budgets.json) and was stopped: something is clearly broken, "
    + "such as a test that never returns. Node's runner lists the files still running.";
  return runWithDeadline({ args, deadlineMs, env, pastDeadline }, options);
}

// Runs `node <args>` in its own process group: past `deadlineMs` it prints
// `pastDeadline`, stops the command, then, `graceMs` later, every process it
// started. Resolves to the command's exit code, or 1 past the deadline.
export function runWithDeadline({ args, deadlineMs, env, pastDeadline }, { graceMs = DEADLINE_GRACE_MS } = {}) {
  const runner = spawn(process.execPath, args, { detached: true, env, stdio: ["ignore", "inherit", "inherit"] });
  const signalGroup = (signal) => {
    try {
      process.kill(-runner.pid, signal);
    } catch {
      // The group has already exited.
    }
  };
  // A person's Ctrl-C, or a stopping CI job, reaches the detached run too.
  const forwarded = ["SIGINT", "SIGTERM", "SIGHUP"].map((signal) => [signal, () => signalGroup(signal)]);
  for (const [signal, forward] of forwarded) process.on(signal, forward);
  let stopped = false;
  let forceKill = null;
  const deadline = setTimeout(() => {
    stopped = true;
    console.error(pastDeadline);
    // The runner stops first, so it reports the files still running.
    runner.kill("SIGTERM");
    forceKill = setTimeout(() => signalGroup("SIGKILL"), graceMs);
  }, deadlineMs);
  const settle = () => {
    clearTimeout(deadline);
    clearTimeout(forceKill);
    for (const [signal, forward] of forwarded) process.off(signal, forward);
  };
  return new Promise((resolve, reject) => {
    runner.on("error", (error) => {
      settle();
      reject(error);
    });
    runner.on("exit", (code) => {
      settle();
      // Whatever a stopped run left behind goes with it.
      if (stopped) signalGroup("SIGKILL");
      resolve(stopped ? 1 : code ?? 1);
    });
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const options = serverTestOptions(process.argv.slice(2));
  const taken = options?.files ? serverTestFiles(options.files) : [];
  const untaken = (options?.files || []).filter((file) => !taken.includes(plainFile(file)));
  // A run, never a listing, goes through the session's check in a session's own shell (session-tests.mjs).
  const words = process.argv.slice(2);
  const refusal = options?.list ? "" : sessionTestsRefusal(`npm run test:full${words.length ? ` -- ${words.join(" ")}` : ""}`);
  if (refusal) {
    console.error(refusal);
    process.exitCode = 1;
  } else if (options?.list) {
    process.stdout.write(`${[...taken, `Total: ${taken.length} ${taken.length === 1 ? "file" : "files"}`].join("\n")}\n`);
  } else if (options && untaken.length === 0) {
    const budgets = loadTimeBudgets("server");
    const directory = mkdtempSync(path.join(os.tmpdir(), "v64-server-file-stops-"));
    try {
      const stopsFile = writeServerFileStops(taken.length > 0 ? taken : serverTestFiles(), budgets, directory);
      process.exitCode = await runServerTests(serverTestRun(process.env, budgets, { ...options, stopsFile }));
    } finally {
      rmSync(directory, { force: true, recursive: true });
    }
  } else {
    console.error(untaken.length ? `npm run test:full runs server test files (tests/server/*.test.js): ${untaken.join(", ")} is none.`
      : "npm run test:full runs every server test file, one part of them (npm run test:full -- --shard=2/4), or the server "
        + "test files named after it (npm run test:full -- tests/server/<name>.test.js), node's reporters before them "
        + "(--test-reporter=junit --test-reporter-destination=stderr); --list first lists them, running nothing.");
    process.exitCode = 1;
  }
}
