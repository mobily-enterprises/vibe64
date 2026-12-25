import { mkdirSync, rmSync, statSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";
import os from "node:os";
import path from "node:path";
import { readTestTimeBounds } from "@jskit-ai/jskit-catalog/test-time-bounds";
import { runSourceDevelopment, sourceDevelopmentSelected } from "./development/run.mjs";
import { sessionTestsRefusal } from "./session-tests.mjs";

const TEST_FILE_PATTERN = /\.test\.(?:c|m)?js$/u;
const HOST_PATH_GUARD = new URL("./test-host-path-guard.mjs", import.meta.url).href;
const SKIP_DISK_FLUSH = new URL("./test-skip-disk-flush.mjs", import.meta.url).href;

// Adds the module to NODE_OPTIONS once, so the process and each Node child it starts load it.
export function withPreload(env, moduleUrl) {
  const option = `--import=${moduleUrl}`;
  const current = String(env.NODE_OPTIONS || "");
  return { ...env, NODE_OPTIONS: current.includes(option) ? current : `${current} ${option}`.trim() };
}

// Every test process, and each Node child it starts, loads the host path guard. Its entry names the run's TMPDIR, which
// a command a test starts keeps as it keeps NODE_OPTIONS (even through the command spawner, which passes a command only
// NODE_OPTIONS and TMPDIR of the editor's): such a command may run with a TMPDIR of its own (a session's Preview), yet
// change the folders the test gave it below the run's (12 Dec 2026: a host keeps a run's TMPDIR below /var/lib, and
// every Preview a test-target test started was refused its own source folder). An entry already there stays.
// The entry also names the Vibe64 state roots the guard refuses every test to change (accountStateRoots): the account's,
// from `account`, the environment the runner was started with, and the run home's own (withRunHome), the default a test
// that names no state root of its own would share with every other file of the run.
// An entry of the guard's state scope alone (withStateRootGuard, inherited from a host project's test that runs these tests)
// gives way to the whole guard.
export function withHostPathGuard(env = process.env, account = process.env) {
  const stateOnly = new RegExp(`(?:^|\\s)--import=${RegExp.escape(`${HOST_PATH_GUARD}?scope=state`)}\\S*`, "gu");
  const current = String(env.NODE_OPTIONS || "").replace(stateOnly, "").trim();
  if (current.includes(`--import=${HOST_PATH_GUARD}`)) return { ...env };
  const runTemp = encodeURIComponent(path.resolve(String(env.TMPDIR || os.tmpdir())));
  return withPreload({ ...env, NODE_OPTIONS: current },
    `${HOST_PATH_GUARD}?run-tmpdir=${runTemp}${stateRootParameters(account, env)}`);
}

// The Vibe64 state folders the account's own environment names: its system root (VIBE64_SYSTEM_ROOT, or the one below
// VIBE64_PROJECTS_ROOT) and its state folder below XDG_STATE_HOME or HOME. A runner gives its tests a home and a session
// of their own (withRunHome, withoutHostSession), so the guard, loaded in the tests' processes, would no longer see
// them: the runner names them in the guard's entry. The guard adds the account's passwd home's own, whatever HOME says.
export function accountStateRoots(env = process.env) {
  const named = (value) => {
    const folder = String(value || "").trim();
    return path.isAbsolute(folder) ? path.resolve(folder) : "";
  };
  const projects = named(env.VIBE64_PROJECTS_ROOT);
  const stateHome = named(env.XDG_STATE_HOME);
  const home = named(env.HOME);
  return [...new Set([named(env.VIBE64_SYSTEM_ROOT), projects && path.join(projects, ".vibe64-demon"),
    stateHome && path.join(stateHome, "vibe64"), home && path.join(home, ".local", "state", "vibe64")].filter(Boolean))];
}

function stateRootParameters(account, env) {
  return [...new Set([...accountStateRoots(account), ...accountStateRoots(env)])]
    .map((root) => `&state-root=${encodeURIComponent(root)}`).join("");
}

// For a project whose tests may change system locations, which loads the guard only for the account's own Vibe64
// state (a host project's runners): the guard's state scope, with the account's state roots. Its tests run without the
// account's VIBE64_SYSTEM_ROOT and XDG_STATE_HOME, so a state root a test does not name follows HOME, as in
// withRunHome (a test that sets its own HOME keeps its state there), and one that still reaches the account's is
// refused by the guard, naming the path.
export function withStateRootGuard(env = process.env, account = process.env) {
  const own = Object.fromEntries(Object.entries(env)
    .filter(([name]) => name !== "VIBE64_SYSTEM_ROOT" && name.toLowerCase() !== "xdg_state_home"));
  if (String(env.NODE_OPTIONS || "").includes(`--import=${HOST_PATH_GUARD}`)) return own;
  return withPreload(own, `${HOST_PATH_GUARD}?scope=state${stateRootParameters(account, own)}`);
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
// 6 ms for plain Git; a test file on throwaway repositories took 915 s with it and 119 s without), nor the record
// where the host's runtime guard notes a tool it refuses the check running these tests (VIBE64_BLOCKED_TOOLS_FILE, set
// on a host machine): a test's own refused tools would be written into the check's failure, and the code under test
// would hand it to its commands (12 Dec 2026). A test that needs one of these sets its own.
export function withoutHostSession(env = process.env) {
  const own = { ...env };
  const managedGitDirectory = String(own.VIBE64_CODEX_GIT_COMMAND_WRAPPER_DIR || "").trim();
  for (const name of Object.keys(own)) {
    if (name === "VIBE64_SYSTEM_ROOT" || name === "VIBE64_APP_ROOT" || name === "VIBE64_BLOCKED_TOOLS_FILE" ||
        name.startsWith("GENESIS_") || name.startsWith("VIBE64_CODEX_GIT_COMMAND_")) {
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

// The run homes this process made, removed when it exits.
const RUN_HOMES = new Set();

// Each test run's own home, inside its TMPDIR, so no test reads the account's Git identity, npm or tool settings, on a
// test machine or a person's computer (11 Dec 2026: a test machine keeps its check account's home under /var/cache, and
// 207 tests running Git there for its identity were refused). The account's XDG config, cache, data and state folders
// are dropped rather than named, so each follows HOME: the run's, or the one a test gives itself (12 Dec 2026: with
// XDG_STATE_HOME named, a test that set its own HOME still kept its state in the run's shared home). A test that needs
// a Git identity sets its own. What tests truly need from the account stays reachable, each with its reason:
// - PLAYWRIGHT_BROWSERS_PATH: Playwright's browsers, installed once in the account's cache (or where the host names them),
//   which the browser tests start.
// npm's cache is the run's too (a host may name the account's in npm_config_cache, which npm then writes). Nor does a
// test inherit the account's npm prefix (12 Dec 2026: a host named the account's tool home in NPM_CONFIG_PREFIX, and the
// execution gateway's commands took it for the prefix a test gives them); npm's default prefix, or the one a test names,
// is what tests see. Nor the account's npm settings files (npm passes its own userconfig and globalconfig to the scripts
// it runs). Nor does a test's Git read the system's settings file, or any GIT_* variable of the account's: the settings
// an environment passes Git (GIT_CONFIG_COUNT with its keys and values, GIT_CONFIG_PARAMETERS, which `git -c` hands its
// children, GIT_CONFIG_GLOBAL), those that act as settings (GIT_TEMPLATE_DIR, whose hooks every `git init` copies), the
// identity a person names (GIT_AUTHOR_*, GIT_COMMITTER_*), and the repository a runner started from a Git hook inherits
// (GIT_DIR, GIT_WORK_TREE, GIT_INDEX_FILE and the rest), which would decide every test that runs real Git (catch-up
// reviews 130 F1 and 140 F1, 23 Dec 2026).
const RUN_HOME_DROPPED = new Set(["npm_config_cache", "npm_config_prefix", "npm_config_userconfig",
  "npm_config_globalconfig", "npm_config_init_module", "xdg_config_home", "xdg_cache_home", "xdg_data_home",
  "xdg_state_home", "email"]);
// The home goes when the runner's process ends.
export function withRunHome(env = process.env) {
  const accountHome = String(env.HOME || os.homedir());
  const accountCache = String(env.XDG_CACHE_HOME || (process.platform === "darwin"
    ? path.join(accountHome, "Library", "Caches") : path.join(accountHome, ".cache")));
  const home = path.join(String(env.TMPDIR || os.tmpdir()), `vibe64-test-home-${process.pid}`);
  if (!RUN_HOMES.has(home)) {
    mkdirSync(home, { recursive: true, mode: 0o700 });
    if (!RUN_HOMES.size) process.once("exit", () => { for (const made of RUN_HOMES) rmSync(made, { recursive: true, force: true }); });
    RUN_HOMES.add(home);
  }
  const own = Object.fromEntries(Object.entries(env).filter(([name]) => (
    !RUN_HOME_DROPPED.has(name.toLowerCase()) && !name.toUpperCase().startsWith("GIT_"))));
  return {
    ...own,
    GIT_CONFIG_NOSYSTEM: "1",
    HOME: home,
    npm_config_cache: path.join(home, ".npm"),
    PLAYWRIGHT_BROWSERS_PATH: String(env.PLAYWRIGHT_BROWSERS_PATH || path.join(accountCache, "ms-playwright"))
  };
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

// The --test-timeout a run of `target` gives each of its tests, after which one still running fails by name: its file's
// own bound in `cwd`'s test-time-bounds.json, as JSKIT reads it (a number of milliseconds or { ms, reason }), or none,
// so jskit test gives them the file's testMs (JSKIT's 10 s unless it sets one). A command naming its own
// --test-timeout keeps it.
export function testTimeoutArgument(target, { cwd = process.cwd() } = {}) {
  const name = path.relative(cwd, path.resolve(cwd, target)).split(path.sep).join("/");
  const own = readTestTimeBounds(cwd).files[name];
  return own === undefined ? null : `--test-timeout=${own}`;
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

  if (!statSync(target, { throwIfNoEntry: false })?.isFile()) {
    throw new Error(`Targeted test path is not a file: ${target} (looked from ${process.cwd()}). Name one test file, for example tests/server/example.unit.test.js.`);
  }

  const env = withTestAppEnvironment(withSkippedDiskFlush(withHostPathGuard(withRunHome(withoutHostSession()))));
  if (sourceDevelopmentSelected()) {
    // The same command, in the app composed from the selected sources.
    process.exitCode = await runSourceDevelopment({
      publicRoot: path.resolve(path.dirname(fileURLToPath(import.meta.url)), ".."),
      command: process.execPath, args: ["tooling/run-targeted-tests.mjs", ...testArguments], env
    });
    return;
  }

  const timeout = testArguments.some((argument) => argument.startsWith("--test-timeout"))
    ? null
    : testTimeoutArgument(target);
  const timed = timeout ? [timeout, ...testArguments] : testArguments;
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
