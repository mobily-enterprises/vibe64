import { statSync } from "node:fs";
import { dirname, join } from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";
import { runSourceDevelopment, sourceDevelopmentSelected } from "./development/run.mjs";
import { runWithDeadline } from "./run-server-tests.mjs";
import { withHostPathGuard, withoutHostSession, withRunHome } from "./run-targeted-tests.mjs";
import { loadTimeBudgets } from "./test-time-budgets.mjs";
import { sessionTestsRefusal } from "./session-tests.mjs";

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

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [target, ...extra] = process.argv.slice(2);
  // In a session's own shell, the file runs through the session's check (session-tests.mjs).
  const refusal = sessionTestsRefusal(`npm run test:client:file -- ${target || "<test file>"}`);
  if (refusal) {
    console.error(refusal);
    process.exitCode = 1;
  } else if (extra.length || !/^tests\/client\/[a-zA-Z0-9_-]+\.vitest\.js$/u.test(target || "") || !statSync(target).isFile()) {
    console.error("Pass exactly one client test file: npm run test:client:file -- tests/client/example.vitest.js");
    process.exitCode = 1;
  } else {
    const require = createRequire(import.meta.url);
    const env = withHostPathGuard(withRunHome(withoutHostSession()));
    if (sourceDevelopmentSelected()) {
      process.exitCode = await runSourceDevelopment({
        publicRoot: dirname(dirname(fileURLToPath(import.meta.url))),
        command: process.execPath, args: ["tooling/run-targeted-client-tests.mjs", target], env
      });
    } else {
      const args = [join(dirname(require.resolve("vitest/package.json")), "vitest.mjs"), "run", target];
      process.exitCode = await runWithDeadline({ args, env, ...clientFileDeadline(target) }, { graceMs: 2_000 });
    }
  }
}
