import { existsSync, readFileSync, statSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";
import path from "node:path";
import { runSourceDevelopment, sourceDevelopmentSelected } from "./development/run.mjs";
import { sessionTestsRefusal } from "./session-tests.mjs";

const TEST_FILE_PATTERN = /\.test\.(?:c|m)?js$/u;
// A test still running after this long fails by name (node:test's --test-timeout), unless its file has its own bound in
// test-time-bounds.json, which is then its tests' limit too, or the command names its own --test-timeout.
export const TEST_TIMEOUT_MS = 10_000;
const BOUNDS_FILE = "test-time-bounds.json";
const HOST_PATH_GUARD = new URL("./test-host-path-guard.mjs", import.meta.url).href;
const SKIP_DISK_FLUSH = new URL("./test-skip-disk-flush.mjs", import.meta.url).href;

// Adds the module to NODE_OPTIONS once, so the process and each Node child it starts load it.
export function withPreload(env, moduleUrl) {
  const option = `--import=${moduleUrl}`;
  const current = String(env.NODE_OPTIONS || "");
  return { ...env, NODE_OPTIONS: current.includes(option) ? current : `${current} ${option}`.trim() };
}

// Every test process, and each Node child it starts, loads the host path guard.
export function withHostPathGuard(env = process.env) {
  return withPreload(env, HOST_PATH_GUARD);
}

// Every server test process returns from a file flush without waiting for the disk (test-skip-disk-flush.mjs).
export function withSkippedDiskFlush(env = process.env) {
  return withPreload(env, SKIP_DISK_FLUSH);
}

// Tests run as APP_ENV=test, as `jskit test` runs them, whatever the shell says (a Vibe64 session's commands carry
// development): no test sends real email or acts as a deployed server, and JSKIT starts no server without APP_ENV. A
// shell whose APP_ENV is staging or production is a deployed server's, where no test runs.
export function withTestAppEnvironment(env = process.env) {
  const appEnv = String(env.APP_ENV ?? "").trim();
  if (["staging", "production"].includes(appEnv)) {
    throw new Error(
      `Vibe64's tests run with APP_ENV=test, and APP_ENV is ${appEnv} here: tests never run on a staging or `
      + "production server. Run them where APP_ENV is unset, development or test."
    );
  }
  return { ...env, APP_ENV: "test" };
}

// Tests run without the Vibe64 session the shell may belong to, as CI runs them: its system root and Genesis host
// context never reach the code under test (it would read the host's own state and AI sign-ins), nor does its editor's
// application folder (VIBE64_APP_ROOT, which a server under test would take as its own and boot the host's installed
// release instead of this checkout: its realtime socket answered 404), nor does its managed
// Git wrapper, first on its PATH, which sends each Git call through the editor (2026-12-05: 0.66 s a call against
// 6 ms for plain Git; a test file on throwaway repositories took 915 s with it and 119 s without). A test that needs
// one of these sets its own.
export function withoutHostSession(env = process.env) {
  const own = { ...env };
  const managedGitDirectory = String(own.VIBE64_CODEX_GIT_COMMAND_WRAPPER_DIR || "").trim();
  for (const name of Object.keys(own)) {
    if (name === "VIBE64_SYSTEM_ROOT" || name === "VIBE64_APP_ROOT" || name.startsWith("GENESIS_") || name.startsWith("VIBE64_CODEX_GIT_COMMAND_")) {
      delete own[name];
    }
  }
  if (managedGitDirectory && own.PATH) {
    own.PATH = own.PATH.split(path.delimiter)
      .filter((entry) => !entry || path.resolve(entry) !== path.resolve(managedGitDirectory))
      .join(path.delimiter);
  }
  return own;
}

export function targetedTestArguments(cliArguments) {
  const positionalArguments = cliArguments.filter((argument) => !argument.startsWith("-"));
  const [target] = positionalArguments;

  if (positionalArguments.length !== 1 || !TEST_FILE_PATTERN.test(target || "")) {
    throw new Error([
      "Refusing to run an untargeted test command.",
      "Pass exactly one test file, for example:",
      "  npm test -- tests/server/example.unit.test.js",
      "Write Node test options as --option=value."
    ].join("\n"));
  }

  const runnerOptions = cliArguments
    .filter((argument) => (
      argument.startsWith("-")
      && argument !== "--"
      && argument !== "--runInBand"
    ));

  return [...runnerOptions, target];
}

// The --test-timeout a run of `target` gives each of its tests: its file's own bound in `cwd`'s test-time-bounds.json, or
// TEST_TIMEOUT_MS.
export function testTimeoutArgument(target, { cwd = process.cwd() } = {}) {
  const boundsFile = path.join(cwd, BOUNDS_FILE);
  const own = existsSync(boundsFile) ? JSON.parse(readFileSync(boundsFile, "utf8")).files ?? {} : {};
  const name = path.relative(cwd, path.resolve(cwd, target)).split(path.sep).join("/");
  return `--test-timeout=${own[name] ?? TEST_TIMEOUT_MS}`;
}

// The one file runs through JSKIT's `jskit test`, so a file that never ends fails fast, by name, instead of holding the
// command: jskit test stops a file still running at twice its bound in test-time-bounds.json (fileMs, or the file's own
// entry), and one whose process lives on lingerMs after its last test and after hooks, naming what it left open.
function jskitCommand() {
  const require = createRequire(import.meta.url);
  const manifest = require.resolve("@jskit-ai/jskit-catalog/package.json");
  return path.join(path.dirname(manifest), require(manifest).bin.jskit);
}

async function run() {
  // In a session's own shell, the file runs through the session's check (session-tests.mjs).
  const files = process.argv.slice(2).filter((argument) => !argument.startsWith("-"));
  const refusal = sessionTestsRefusal(`npm run test:full -- ${files.join(" ") || "<test files>"}`);
  if (refusal) throw new Error(refusal);
  const testArguments = targetedTestArguments(process.argv.slice(2));
  const target = testArguments.at(-1);

  if (!statSync(target).isFile()) {
    throw new Error(`Targeted test path is not a file: ${target}`);
  }

  const env = withTestAppEnvironment(withSkippedDiskFlush(withHostPathGuard(withoutHostSession())));
  if (sourceDevelopmentSelected()) {
    // The same command, in the app composed from the selected sources.
    process.exitCode = await runSourceDevelopment({
      publicRoot: path.resolve(path.dirname(fileURLToPath(import.meta.url)), ".."),
      command: process.execPath, args: ["tooling/run-targeted-tests.mjs", ...testArguments], env
    });
    return;
  }

  const timed = testArguments.some((argument) => argument.startsWith("--test-timeout"))
    ? testArguments
    : [testTimeoutArgument(target), ...testArguments];
  const result = spawnSync(process.execPath, [jskitCommand(), "test", ...timed], {
    env,
    stdio: "inherit"
  });

  if (result.error) {
    throw result.error;
  }

  process.exitCode = result.status ?? 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    await run();
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
