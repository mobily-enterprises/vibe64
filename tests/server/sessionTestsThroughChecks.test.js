import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

// In a Vibe64 session whose host runs checks (its vibe64-helper has a `check` group), tests run only through that check,
// which runs every file it names at once and shows them in the session's check terminal: run in the session's shell or a
// helper's, one file per call, they ran out of sight and the session looked stuck. So the test runners refuse there,
// naming the check to run, unless they run in a check (VIBE64_CHECK_ID); a session whose host runs no checks, and
// anywhere outside a session, runs them as before.

const ROOT = path.resolve(import.meta.dirname, "../..");
const SESSION = { VIBE64_SESSION_RENAME_CONTROL: "{\"sessionId\":\"ses_1\"}" };
const CHECK = { VIBE64_CHECK_ID: "6f1d2c3b-0000-4000-8000-000000000001" };
const SERVER_FILE = "tests/server/noSuchFile.test.js";
const CLIENT_FILE = "tests/client/noSuchFile.vitest.js";

/** A vibe64-helper on PATH whose `check --help` answers `status`: 0 for a host that runs checks, 2 for one without. */
async function helperOnPath(t, status) {
  const bin = await mkdtemp(path.join(os.tmpdir(), "v64-session-tests-bin-"));
  t.after(() => rm(bin, { force: true, recursive: true }));
  await writeFile(path.join(bin, "vibe64-helper"), `#!/bin/sh\n[ "$1 $2" = "check --help" ] && exit ${status}\nexit 2\n`);
  await chmod(path.join(bin, "vibe64-helper"), 0o755);
  return { PATH: `${bin}${path.delimiter}${process.env.PATH}` };
}

/** Runs a test runner of this checkout outside any test runner, session or check, with `env` added. */
function runner(args, env) {
  const dropped = new Set(["NODE_TEST_CONTEXT", ...Object.keys(SESSION), ...Object.keys(CHECK)]);
  const outside = Object.fromEntries(Object.entries(process.env).filter(([name]) => !dropped.has(name)));
  return new Promise((resolve) => {
    execFile(process.execPath, args, { cwd: ROOT, env: { ...outside, ...env }, timeout: 60_000 },
      (error, stdout, stderr) => resolve({ exit: error ? error.code ?? 1 : 0, stdout, stderr }));
  });
}

test("the test runners refuse in the shell of a session whose host runs checks, naming the check, and run elsewhere", async (t) => {
  const checks = await helperOnPath(t, 0);
  const noChecks = await helperOnPath(t, 2);
  const runs = [
    [["tooling/run-targeted-tests.mjs", SERVER_FILE], `npm run test:full -- ${SERVER_FILE}`],
    [["tooling/run-server-tests.mjs", SERVER_FILE], `npm run test:full -- ${SERVER_FILE}`],
    [["tooling/run-targeted-client-tests.mjs", CLIENT_FILE], `npm run test:client:file -- ${CLIENT_FILE}`]
  ];
  for (const [args, check] of runs) {
    const refused = await runner(args, { ...SESSION, ...checks });
    assert.equal(refused.exit, 1, args.join(" "));
    assert.ok(refused.stderr.includes(`\n  vibe64-helper check -- ${check}\n`), `${args.join(" ")}: ${refused.stderr}`);
    // In a check, in a session whose host runs no checks, and outside a session, the runner goes on (here to say the
    // file is none).
    for (const env of [{ ...SESSION, ...CHECK, ...checks }, { ...SESSION, ...noChecks }, checks]) {
      const ran = await runner(args, env);
      assert.doesNotMatch(ran.stderr, /vibe64-helper check/u, args.join(" "));
      assert.match(ran.stderr, /noSuchFile/u, args.join(" "));
    }
  }
  // A listing runs no test: it lists in the session's shell too.
  const listed = await runner(["tooling/run-server-tests.mjs", "--list", "tests/server/planItemChecks.test.js"], { ...SESSION, ...checks });
  assert.equal(listed.exit, 0, listed.stderr);
  assert.equal(listed.stdout, "tests/server/planItemChecks.test.js\nTotal: 1 file\n");
});
