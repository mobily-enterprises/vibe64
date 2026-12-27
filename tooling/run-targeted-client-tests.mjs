import { statSync } from "node:fs";
import { dirname, join } from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";
import { runSourceDevelopment, sourceDevelopmentSelected } from "./development/run.mjs";
import { clientTestEnvironment } from "./run-client-tests.mjs";
import { runWithDeadline } from "./run-server-tests.mjs";
import { loadTimeBudgets } from "./test-time-budgets.mjs";
import { sessionTestsRefusal } from "./session-tests.mjs";

// The client test files `test:client:file` takes (one file, in the folder the suite's own include pattern names).
export const CLIENT_TEST_FILE = /^tests\/client\/[a-zA-Z0-9_-]+\.vitest\.js$/u;
// A vitest reporter of its own the file's run may take before the file (`--reporter=verbose`), which a check gives it to
// read which tests ran. It takes the place of vite.config.mjs's `default`, beside the config's time budget reporter, which
// a reporter on vitest's command line would otherwise drop.
const REPORTER = /^--reporter=(default|verbose|dot)$/u;
export const TIME_BUDGET_REPORTER = "./tooling/vitest-time-budget-reporter.mjs";

/**
 * The command line's file and its reporters: `[--reporter=<name>]... <file>`; null for anything else.
 * @param {string[]} argv
 * @returns {{ target: string, reporters: string[] } | null}
 */
export function clientFileOptions(argv) {
  const reporters = argv.slice(0, -1);
  const target = argv.at(-1) || "";
  if (target.startsWith("-") || !reporters.every((word) => REPORTER.test(word)) || new Set(reporters).size !== reporters.length) return null;
  return { target, reporters };
}

/** Vitest's arguments for one file's run: with reporters, those and the time budget reporter in the config's. */
export const clientFileArgs = (vitest, { target, reporters }) => [vitest, "run",
  ...(reporters.length ? [...reporters, `--reporter=${TIME_BUDGET_REPORTER}`] : []), target];

// Vitest fails a stuck test (testTimeout) or hook (hookTimeout) by name, and ends a run whose workers do not close
// (teardownTimeout), but waits forever on a file whose import never settles. So a single file's run stops at the file's
// budget in tooling/test-time-budgets.json (about five times its measured time; defaultFileMs without its own), naming it.
export function clientFileDeadline(target, budgets = loadTimeBudgets("client")) {
  const deadlineMs = budgets.fileMs?.[target] ?? budgets.defaultFileMs;
  return {
    deadlineMs,
    pastDeadline: `${target} ran past its ${deadlineMs / 1000} s budget (tooling/test-time-budgets.json) and was stopped: `
      + "something in it never ends, such as an import or a top-level await that never settles."
  };
}

// The environment the file runs in (clientTestEnvironment), or the reason no test runs here: APP_ENV is staging or
// production.
function testEnvironment() {
  try {
    return { env: clientTestEnvironment() };
  } catch (error) {
    return { refusal: error.message };
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const options = clientFileOptions(process.argv.slice(2));
  const target = options?.target ?? process.argv.at(-1);
  const usage = "Pass exactly one client test file: "
    + "npm run test:client:file -- [--reporter=verbose] tests/client/example.vitest.js";
  // In a session's own shell, the file runs through the session's check (session-tests.mjs).
  const refusal = sessionTestsRefusal(`npm run test:client:file -- ${target || "<test file>"}`);
  const { env, refusal: appEnvRefusal } = refusal ? {} : testEnvironment();
  if (refusal || appEnvRefusal) {
    console.error(refusal || appEnvRefusal);
    process.exitCode = 1;
  } else if (!options || !CLIENT_TEST_FILE.test(target || "")) {
    console.error(usage);
    process.exitCode = 1;
  } else if (!statSync(target, { throwIfNoEntry: false })?.isFile()) {
    console.error(`${target} is not a file. ${usage}`);
    process.exitCode = 1;
  } else {
    const require = createRequire(import.meta.url);
    if (sourceDevelopmentSelected()) {
      process.exitCode = await runSourceDevelopment({
        publicRoot: dirname(dirname(fileURLToPath(import.meta.url))),
        command: process.execPath, args: ["tooling/run-targeted-client-tests.mjs", ...process.argv.slice(2)], env
      });
    } else {
      const args = clientFileArgs(join(dirname(require.resolve("vitest/package.json")), "vitest.mjs"), options);
      process.exitCode = await runWithDeadline({ args, env, ...clientFileDeadline(target) }, { graceMs: 2_000 });
    }
  }
}
