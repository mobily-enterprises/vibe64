import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { provePass } from "../../packages/vibe64-terminals/src/server/passProof.js";
import { testRunOutput } from "../fixtures/testRunOutput.js";

// F82, 27 Dec 2026: a Test pass's fix changed a test file (a CLI test reading its standard input) so that a guard test,
// one that scans the project's test sources for a rule they break, passes; the guard is the finding's named test, and
// the fix doesn't change it. Its proof kept every test file the fix changed as HEAD has it on the red side (F67's
// helpers), so with the fix reverted the guard still read the fixed test file, passed, and the fix was refused as not
// red. A fix that changes none of its named tests has no new test code for a helper to support: every other file it
// changed, under the test folders too, is the code its tests protect, and red runs without it, on HEAD with it reverted
// or on the fix's parent, as Genesis's behaviour red has it (the parent with the named tests laid on).
const GIT_ENV = {
  ...process.env,
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_AUTHOR_NAME: "Ada",
  GIT_AUTHOR_EMAIL: "a@example.invalid",
  GIT_COMMITTER_NAME: "Ada",
  GIT_COMMITTER_EMAIL: "a@example.invalid"
};
const git = (cwd, ...args) => execFileSync("git", args, { cwd, env: GIT_ENV, encoding: "utf8" }).trim();
const GUARD = "tests/server/noFixedSleeps.test.js";
const GUARDED = "tests/server/cliStdin.test.js";
const STACK = { verification: [{ label: "unit", argv: ["node", "--test"] }], testFiles: [], scripts: {}, browserSuites: [] };

/**
 * A session's source whose guard test refuses a fixed sleep in the test sources: the parent's CLI test holds one
 * (`before`), the fix commit changes it (`after`); with `later`, a later commit changes the same line again, so the fix
 * no longer reverts on HEAD.
 */
async function world(t, { before, after, later = "" }) {
  const root = await mkdtemp(path.join(os.tmpdir(), "v64-pass-proof-guard-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const sourceRoot = path.join(root, "sessions", "active", "session-1", "source");
  await mkdir(path.join(sourceRoot, "tests", "server"), { recursive: true });
  git(sourceRoot, "init", "-q");
  const commit = async (text, message) => {
    await writeFile(path.join(sourceRoot, GUARDED), text);
    git(sourceRoot, "add", "-A");
    git(sourceRoot, "commit", "-qm", message);
    return git(sourceRoot, "rev-parse", "HEAD");
  };
  await writeFile(path.join(sourceRoot, GUARD), "// no test source sleeps a fixed time\n");
  const parent = await commit(before, "Before the fix");
  const fix = await commit(after, "Wait for the CLI's answer");
  const head = later ? await commit(later, "Name the answer awaited") : fix;
  const session = {
    sessionId: "session-1",
    metadata: { source_path: sourceRoot, source_path_authority: "managed_session_source", source_kind: "session_clone" }
  };
  return { session, parent, fix, head };
}

/** A host's check runner whose guard test passes where the CLI test in its folder sleeps no fixed time. */
function guardRunner() {
  const runs = [];
  return {
    runs,
    async runNamedFiles({ cwd, red, files }) {
      const guarded = await readFile(path.join(cwd, GUARDED), "utf8");
      const passes = !guarded.includes("stall(");
      runs.push({ red, files, guarded });
      return { command: `node --test ${files.join(" ")}`, counts: null, exit: passes ? 0 : 1,
        runId: `${red ? "red" : "green"}-${runs.length}`, output: testRunOutput({ files, passes }) };
    }
  };
}

const prove = ({ session, fix, parent, head, runner }) =>
  provePass(session, [GUARD], { commit: fix, parent, head }, { runner, stack: async () => STACK });

test("a fix to test code that its unchanged guard test catches is red with the fix reverted on HEAD, the test code too", async (t) => {
  const { session, parent, fix, head } = await world(t, { before: "await stall();\n", after: "await answered;\n" });
  const runner = guardRunner();
  const proved = await prove({ session, fix, parent, head, runner });
  assert.equal(proved.refusal, undefined, JSON.stringify(proved.refusal));
  assert.equal(proved.mode, "current-tree");
  assert.deepEqual(runner.runs.map(({ red, files, guarded }) => [red, files, guarded]),
    [[false, [GUARD], "await answered;\n"], [true, [GUARD], "await stall();\n"]]);
  assert.deepEqual([proved.green.exit, proved.red.exit, proved.verdicts.green.ok, proved.verdicts.red.ok], [0, 1, true, true]);
});

test("a fix to test code that no longer reverts on HEAD is red on its parent with only its named guard laid on", async (t) => {
  const { session, parent, fix, head } = await world(t,
    { before: "await stall();\n", after: "await answered;\n", later: "await answered; // the CLI's answer\n" });
  const runner = guardRunner();
  const proved = await prove({ session, fix, parent, head, runner });
  assert.equal(proved.refusal, undefined, JSON.stringify(proved.refusal));
  assert.equal(proved.mode, "fallback-parent-with-todays-tests");
  assert.deepEqual(runner.runs.map(({ red, guarded }) => [red, guarded]),
    [[false, "await answered; // the CLI's answer\n"], [true, "await stall();\n"]]);
  assert.deepEqual([proved.green.exit, proved.red.exit, proved.verdicts.green.ok, proved.verdicts.red.ok], [0, 1, true, true]);
});

test("a fix to test code whose guard already passed on its parent is still not red", async (t) => {
  const { session, parent, fix, head } = await world(t, { before: "await answered;\n", after: "await answered; // the CLI's answer\n" });
  const runner = guardRunner();
  const proved = await prove({ session, fix, parent, head, runner });
  assert.equal(proved.refusal, undefined, JSON.stringify(proved.refusal));
  assert.deepEqual(runner.runs.map(({ red, guarded }) => [red, guarded]), [[false, "await answered; // the CLI's answer\n"], [true, "await answered;\n"]]);
  // The verdict against the fix, which the caller gives Genesis to judge (PASS_FIX_NOT_RED), as for any red that passed.
  assert.deepEqual([proved.red.exit, proved.verdicts.red.ok, proved.verdicts.red.proven], [0, false, true]);
});
