import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { namedFilesPlan } from "../../packages/vibe64-genesis/src/server/testFileRunners.js";
import { fixVerdict, readTestResults } from "../../packages/vibe64-genesis/src/server/testFileResults.js";

// The results readers' conformance: each runner, run for real on a tiny project of its own in a folder of the test's
// own under the system's temporary folder, with public's installed runners (its node_modules, linked), must give red
// ok on the failing version of a named file, green ok on the passing one, and refuse a named file it runs no test of.

const PUBLIC = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
// A runner process's bound: a vitest or Playwright start took 1 to 3 s alone and over 8 s on a 2-CPU test machine running
// other files beside it (26 Dec 2026); each test that starts runners has RUNNER_TEST_MS.
const RUN_LIMIT_MS = 20_000;
const RUNNER_TEST_MS = 25_000;

/** public's installed command `name`. */
const bin = (name) => path.join(PUBLIC, "node_modules", ".bin", name);

// What runners write into node_modules as they run (caches, recorded times): the fixture's own, never public's.
const RUN_CACHES = new Set([".cache", ".vite", ".vite-temp", ".vitest-cache"]);

/**
 * A fixture project holding `files` (path → text), whose node_modules links each of public's installed packages, so
 * what a runner writes there stays the fixture's; `remove()` takes it away.
 */
function fixtureProject(prefix, files) {
  // Its real path, as runners print the files they ran.
  const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), `${prefix}-`)));
  const modules = path.join(root, "node_modules");
  mkdirSync(modules);
  for (const name of readdirSync(path.join(PUBLIC, "node_modules"))) {
    if (!RUN_CACHES.has(name)) symlinkSync(path.join(PUBLIC, "node_modules", name), path.join(modules, name));
  }
  writeFileSync(path.join(root, "package.json"), JSON.stringify({ name: prefix, private: true, type: "module" }));
  for (const [file, text] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    writeFileSync(path.join(root, file), text);
  }
  return { root, remove: () => rmSync(root, { recursive: true, force: true }) };
}

// The environment a check's run has: no colours, no TTY, CI set, none of this test runner's own context.
function runEnv() {
  const env = { ...process.env, CI: "1", FORCE_COLOR: "0", NO_COLOR: "1" };
  for (const name of ["NODE_TEST_CONTEXT", "NODE_OPTIONS", "VITEST", "VITEST_WORKER_ID", "TEST_WORKER_INDEX"]) delete env[name];
  return env;
}

/** Runs argv in `cwd` to its end: its exit code and its output, stdout then stderr as a check's output has both. */
function runArgv(argv, cwd) {
  return new Promise((resolve, reject) => {
    const child = spawn(argv[0], argv.slice(1), { cwd, env: runEnv(), stdio: ["ignore", "pipe", "pipe"] });
    let output = "";
    child.stdout.on("data", (chunk) => {
      output += chunk;
    });
    child.stderr.on("data", (chunk) => {
      output += chunk;
    });
    const timer = setTimeout(() => child.kill("SIGKILL"), RUN_LIMIT_MS);
    child.on("error", reject);
    child.on("close", (code, signal) => {
      clearTimeout(timer);
      resolve({ exit: code, signal, output });
    });
  });
}

/**
 * The named files run as a fix check runs them: the runner table's plan for `argv` and the files, its command with its
 * results reader's options (`resultsArgv`), then that reader and the verdict for `want`.
 */
async function proofRun({ argv, files, root, want }) {
  const plan = namedFilesPlan({ argv, files });
  if (plan.refusal) throw new Error(`the plan refused: ${plan.refusal.reason}`);
  const ran = await runArgv(plan.resultsArgv, root);
  const results = readTestResults({ runner: plan.results.runner, output: ran.output, files, cwd: root });
  const verdict = fixVerdict({ want, files, results, runner: plan.results.runner });
  return { plan, ran, results, verdict };
}

/** What a proof run says, for an assertion's message. */
const shown = ({ ran, results, verdict }) => JSON.stringify({ exit: ran.exit, verdict, results, output: ran.output.slice(-2500) }, null, 2);

export { RUNNER_TEST_MS, bin, fixtureProject, proofRun, runArgv, shown };
