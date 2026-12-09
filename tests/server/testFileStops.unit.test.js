import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, test } from "node:test";

import { readTestTimeBounds } from "@jskit-ai/jskit-catalog/test-time-bounds";

// 9 Dec 2026: a session's `npm test -- <file>` of an 11 s file never ended, twice, because something its tests left
// open kept the file's process alive, and the person waited half an hour for an outer timeout. A test file that never
// ends now fails within seconds, by name: in a single-file run (`jskit test` under the repository's own
// test-time-bounds.json), and in the whole server suite at twice its budget (JSKIT's file stop).
const repositoryRoot = fileURLToPath(new URL("../..", import.meta.url));
const runner = fileURLToPath(new URL("../../tooling/run-targeted-tests.mjs", import.meta.url));
const repositoryBounds = fileURLToPath(new URL("../../test-time-bounds.json", import.meta.url));
const serverRunner = new URL("../../tooling/run-server-tests.mjs", import.meta.url).href;
const serverBudgets = new URL("../../tooling/test-time-budgets.mjs", import.meta.url).href;
const clientRunner = new URL("../../tooling/run-targeted-client-tests.mjs", import.meta.url).href;
// A run still going by then is held by a file that never ends: this test reports that instead of waiting on it.
const GIVE_UP_MS = 45_000;

const FIXTURES = {
  "passes.test.js": [
    "import test from \"node:test\";",
    "test(\"passes\", () => {});"
  ],
  "lingers.test.js": [
    "import test from \"node:test\";",
    "test(\"passes and leaves an interval running\", () => {",
    "  setInterval(() => {}, 1000);",
    "});"
  ],
  "stuck.test.js": [
    "import { createServer } from \"node:http\";",
    "import test from \"node:test\";",
    "test(\"waits for a request that never comes\", async () => {",
    "  const server = createServer();",
    "  await new Promise((resolve) => server.listen(0, \"127.0.0.1\", resolve));",
    "  await new Promise(() => {});",
    "});"
  ],
  "never-starts.test.js": [
    "import { createServer } from \"node:http\";",
    "import test from \"node:test\";",
    "const server = createServer();",
    "await new Promise((resolve) => server.listen(0, \"127.0.0.1\", resolve));",
    "await new Promise(() => {});",
    "test(\"never declared\", () => {});"
  ]
};

async function writeFixtures(t) {
  const directory = await mkdtemp(path.join(os.tmpdir(), "v64-test-file-stops-"));
  t.after(() => rm(directory, { force: true, recursive: true }));
  for (const [name, lines] of Object.entries(FIXTURES)) await writeFile(path.join(directory, name), `${lines.join("\n")}\n`);
  return directory;
}

// Runs `node <args>` in `cwd`, in a process group of its own, and resolves to its exit code, its output and how long it
// took; a run past GIVE_UP_MS is killed with all it started, and says so.
function runNode(cwd, args) {
  const env = { ...process.env, VIBE64_DEVELOPMENT_COMPOSED: "1" };
  // This file runs under the test runner, whose context would make the inner run run nothing.
  delete env.NODE_TEST_CONTEXT;
  const started = performance.now();
  const child = spawn(process.execPath, args, { cwd, env, detached: true, stdio: ["ignore", "pipe", "pipe"] });
  let output = "";
  child.stdout.on("data", (chunk) => { output += chunk; });
  child.stderr.on("data", (chunk) => { output += chunk; });
  let gaveUp = false;
  const giveUp = setTimeout(() => {
    gaveUp = true;
    try {
      process.kill(-child.pid, "SIGKILL");
    } catch {
      // The group has already exited.
    }
  }, GIVE_UP_MS);
  return new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("close", (code) => {
      clearTimeout(giveUp);
      resolve({ code, gaveUp, output, seconds: (performance.now() - started) / 1000 });
    });
  });
}

const report = (run) => `${run.gaveUp ? `still running after ${GIVE_UP_MS / 1000} s, killed\n` : ""}${run.output}`;

describe("a test file that never ends fails fast, by name", { concurrency: true }, () => {
  test("a single-file run stops it within seconds, naming what held it, and passes a file that ends", async (t) => {
    const directory = await writeFixtures(t);
    // The repository's own bounds, and one for the file that never starts its tests, so its stop comes in seconds here.
    const bounds = JSON.parse(await readFile(repositoryBounds, "utf8"));
    bounds.files = { "never-starts.test.js": 1_000 };
    await writeFile(path.join(directory, "test-time-bounds.json"), JSON.stringify(bounds));
    const { lingerMs } = readTestTimeBounds(directory);

    const [passes, lingers, stuck, neverStarts] = await Promise.all([
      runNode(directory, [runner, "passes.test.js"]),
      runNode(directory, [runner, "lingers.test.js"]),
      runNode(directory, [runner, "--test-timeout=2000", "stuck.test.js"]),
      runNode(directory, [runner, "never-starts.test.js"])
    ]);
    t.diagnostic(`passes ${passes.seconds.toFixed(1)} s, lingers ${lingers.seconds.toFixed(1)} s, stuck ${stuck.seconds.toFixed(1)} s, `
      + `never-starts ${neverStarts.seconds.toFixed(1)} s`);

    assert.equal(passes.code, 0, report(passes));

    assert.equal(lingers.gaveUp, false, report(lingers));
    assert.equal(lingers.code, 1, report(lingers));
    assert.match(lingers.output, /stopped lingers\.test\.js \d+\.\d s after its last test and after hooks, held open by: Timeout/u);
    assert.ok(lingers.seconds < lingerMs / 1000 + 15, `${lingers.seconds} s`);

    assert.equal(stuck.gaveUp, false, report(stuck));
    assert.equal(stuck.code, 1, report(stuck));
    assert.match(stuck.output, /✖ waits for a request that never comes/u);
    assert.match(stuck.output, /test timed out after 2000ms/u);
    assert.match(stuck.output, /stopped stuck\.test\.js [^\n]*held open by: TCPServerWrap/u);

    assert.equal(neverStarts.gaveUp, false, report(neverStarts));
    assert.equal(neverStarts.code, 1, report(neverStarts));
    assert.match(neverStarts.output, /stopped never-starts\.test\.js after \d+\.\d s, past twice its 1\.0 s bound/u);
  });

  test("the whole server suite stops one that never reaches its tests at twice its budget, and waits on no other", async (t) => {
    const directory = await writeFixtures(t);
    const files = Object.keys(FIXTURES).map((name) => path.join(directory, name));
    // npm run test:full's own run of these files, with a test deadline of 2 s, and a budget of 1 s for the file that never
    // starts (stopped at 2 s) and of 10 s for the others, so the stuck test meets its deadline before its file's stop.
    const script = [
      `import * as serverRunner from ${JSON.stringify(serverRunner)};`,
      `import { loadTimeBudgets } from ${JSON.stringify(serverBudgets)};`,
      "const [directory, ...files] = process.argv.slice(1);",
      "const neverStarts = files.find((file) => file.endsWith(\"never-starts.test.js\"));",
      "const budgets = { ...loadTimeBudgets(\"server\"), testMs: 2000, defaultFileMs: 10000, fileMs: { [neverStarts]: 1000 }, wallMs: 30000 };",
      "const stopsFile = serverRunner.writeServerFileStops?.(files, budgets, directory);",
      "process.exitCode = await serverRunner.runServerTests(serverRunner.serverTestRun(process.env, budgets, { files, stopsFile }));"
    ].join("\n");
    const run = await runNode(repositoryRoot, ["--input-type=module", "--eval", script, directory, ...files]);
    t.diagnostic(`the suite's run took ${run.seconds.toFixed(1)} s`);

    assert.equal(run.gaveUp, false, report(run));
    assert.doesNotMatch(run.output, /wall-clock bound/u, report(run));
    assert.equal(run.code, 1, report(run));
    assert.match(run.output, /stopped [^\n]*never-starts\.test\.js after \d+\.\d s, past twice its 1 s budget/u, report(run));
    // A stuck test fails by name at the suite's test deadline, and its file ends with it.
    assert.match(run.output, /✖ waits for a request that never comes/u);
    assert.match(run.output, /test timed out after 2000ms/u);
    // A file whose test passes but leaves an interval running ends with its tests.
    assert.match(run.output, /✔ passes and leaves an interval running/u);
    assert.match(run.output, /✔ passes \(/u);
    assert.ok(run.seconds < 25, `${run.seconds} s`);
  });
});

test("a single-file run's tests fail by name at 10 s, or at their file's own bound in test-time-bounds.json", async (t) => {
  const { testTimeoutArgument } = await import("../../tooling/run-targeted-tests.mjs");
  // Without a bound of its own, a file's tests get jskit test's testMs from test-time-bounds.json (JSKIT's 10 s unless
  // the file sets one), so the runner passes no --test-timeout for them.
  const { testMs } = readTestTimeBounds(repositoryRoot);
  assert.ok(testMs <= 10_000, `testMs ${testMs}`);
  const directory = await mkdtemp(path.join(os.tmpdir(), "v64-test-timeout-"));
  t.after(() => rm(directory, { force: true, recursive: true }));
  assert.equal(testTimeoutArgument("tests/server/a.test.js", { cwd: directory }), null, "no bounds file");
  await writeFile(path.join(directory, "test-time-bounds.json"), JSON.stringify({ fileMs: 15_000, files: { "tests/server/slow.test.js": 40_000 } }));
  assert.equal(testTimeoutArgument("tests/server/a.test.js", { cwd: directory }), null);
  assert.equal(testTimeoutArgument("tests/server/slow.test.js", { cwd: directory }), "--test-timeout=40000");
  assert.equal(testTimeoutArgument("./tests/server/slow.test.js", { cwd: directory }), "--test-timeout=40000");
  assert.equal(testTimeoutArgument(path.join(directory, "tests/server/slow.test.js"), { cwd: directory }), "--test-timeout=40000");
  // A bound may be written with its reason, as jskit check asks of one added or raised.
  await writeFile(path.join(directory, "test-time-bounds.json"),
    JSON.stringify({ files: { "tests/server/slow.test.js": { ms: 50_000, reason: "measured 21.3 s on CI" } } }));
  assert.equal(testTimeoutArgument("tests/server/slow.test.js", { cwd: directory }), "--test-timeout=50000");
});

// Those bounds stay low, so nobody waits long on a file that never ends: a file without its own entry is stopped by
// 30 s, a lingering one within 5 s. A file that needs more has its own measured entry, above the default. JSKIT's
// readTestTimeBounds() reads each bound in either of its forms, a number of milliseconds or { ms, reason }.
test("single-file runs stop a file without its own bound by 30 s, and a lingering one within seconds", () => {
  const bounds = readTestTimeBounds(repositoryRoot);
  assert.ok(bounds.fileMs > 0 && 2 * bounds.fileMs <= 30_000, `fileMs ${bounds.fileMs}`);
  assert.ok(bounds.lingerMs > 0 && bounds.lingerMs <= 5_000, `lingerMs ${bounds.lingerMs}`);
  for (const [file, ms] of Object.entries(bounds.files)) {
    assert.match(file, /^tests\/server\/[^/]+\.test\.js$/u, file);
    assert.ok(existsSync(path.join(repositoryRoot, file)), `${file} in test-time-bounds.json no longer exists`);
    assert.ok(ms > bounds.fileMs, `${file}: an entry only raises the default bound`);
  }
});

test("the whole server suite stops each file at twice its budget, through JSKIT's file stop", async (t) => {
  const { serverTestRun, writeServerFileStops } = await import(serverRunner);
  const directory = await mkdtemp(path.join(os.tmpdir(), "v64-server-stops-"));
  t.after(() => rm(directory, { force: true, recursive: true }));
  const budgets = { defaultFileMs: 60_000, fileMs: { "tests/server/slow.test.js": 200_000 } };
  const stopsFile = writeServerFileStops(["tests/server/a.test.js", "./tests/server/slow.test.js"], budgets, directory);
  assert.deepEqual(JSON.parse(await readFile(stopsFile, "utf8")), {
    [path.resolve("tests/server/a.test.js")]: {
      file: "tests/server/a.test.js", ms: 120_000, lingerMs: 120_000, reason: "past twice its 60 s budget (tooling/test-time-budgets.json)"
    },
    [path.resolve("tests/server/slow.test.js")]: {
      file: "./tests/server/slow.test.js", ms: 400_000, lingerMs: 400_000, reason: "past twice its 200 s budget (tooling/test-time-budgets.json)"
    }
  });
  const { loadTimeBudgets } = await import(serverBudgets);
  const run = serverTestRun({}, loadTimeBudgets("server"), { stopsFile });
  assert.equal(run.env.JSKIT_TEST_FILE_STOPS, stopsFile);
  assert.equal("JSKIT_TEST_FILE_STOPS" in serverTestRun({}).env, false);
  // The runner's own node option, which node --test gives each file's process, as jskit test gives it: never
  // NODE_OPTIONS, which every Node process a test starts would load, its stdin opened by the stop's import.
  assert.match(run.args[0], /^--import=file:.*\/scripts\/testing\/file-stop\.mjs$/u);
  assert.equal(run.args[1], "--test");
  assert.doesNotMatch(run.env.NODE_OPTIONS, /file-stop/u);
});

// Vitest fails a stuck test or hook by name and ends a run whose workers do not close, but waits forever on a file whose
// import never settles: a single client file's run stops at its budget.
test("a single client file fails a stuck test by 5 s and a stuck hook by 10 s, and stops at its budget", async () => {
  const config = await readFile(path.join(repositoryRoot, "vite.config.mjs"), "utf8");
  assert.match(config, /\btestTimeout: 5_000,/u);
  assert.match(config, /\bhookTimeout: 10_000,/u);
  assert.match(config, /\bteardownTimeout: 10_000,/u);
  const { clientFileDeadline } = await import(clientRunner);
  const budgets = { defaultFileMs: 30_000, fileMs: { "tests/client/slow.vitest.js": 70_000 } };
  assert.equal(clientFileDeadline("tests/client/a.vitest.js", budgets).deadlineMs, 30_000);
  assert.equal(clientFileDeadline("tests/client/slow.vitest.js", budgets).deadlineMs, 70_000);
  assert.match(clientFileDeadline("tests/client/a.vitest.js", budgets).pastDeadline,
    /^tests\/client\/a\.vitest\.js ran past its 30 s budget \(tooling\/test-time-budgets\.json\) and was stopped/u);
});
