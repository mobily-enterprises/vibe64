import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import path from "node:path";
import process from "node:process";
import { pathToFileURL } from "node:url";

import { withHostPathGuard, withoutHostSession, withRunHome, withTestAppEnvironment } from "./run-targeted-tests.mjs";

const VITEST = path.join(path.dirname(createRequire(import.meta.url).resolve("vitest/package.json")), "vitest.mjs");

// The environment every client test run gets, as every server run does (docs/testing.md, "What every test process
// loads"): without the Vibe64 session the shell belongs to, in a home of the run's own, under the host path guard
// naming the account's state roots (from `env`, the environment the runner started with), and as APP_ENV=test. It
// throws where APP_ENV is staging or production, where no test runs.
export function clientTestEnvironment(env = process.env) {
  return withTestAppEnvironment(withHostPathGuard(withRunHome(withoutHostSession(env)), env));
}

// npm run test:client: Vitest runs every client test file (vite.config.mjs's test.include), as many at once as the
// machine's test budget allows, or only the files given after it (npm run test:client -- tests/client/<name>.vitest.js).
export function clientTestRun(argv = [], env = process.env) {
  return { args: [VITEST, "run", ...argv], env: clientTestEnvironment(env) };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const { args, env } = clientTestRun(process.argv.slice(2));
    const result = spawnSync(process.execPath, args, { env, stdio: "inherit" });
    if (result.error) throw result.error;
    process.exitCode = result.status ?? 1;
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
