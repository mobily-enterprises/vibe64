import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { FIX_HARNESS, proveHarness } from "../../packages/vibe64-terminals/src/server/passProof.js";

// F69, 27 Dec 2026: a harness fix (it changes how the tests run, never what they prove) was refused by every fix check.
// Pass contract addendum 1: its tests pass on the fix's parent as it stands and after it, the same test names, no more
// skipped, each run's time recorded; Vibe64 sends both runs to Genesis as `--results` `before` and `after`.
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
const SPEC = "tests/form.test.js";
const HELPER = "tests/support/app.js";
const NODE_STACK = { verification: [{ label: "unit", argv: ["node", "--test"] }], testFiles: [], scripts: {}, browserSuites: [] };
const stack = async () => NODE_STACK;
const STACK_FILE = "genesis/stack.md";
// A Stack reader that routes the named files only where genesis/stack.md declares how they run: a tree without that
// declaration routes none of them, as a Stack missing its `## Test files` entry for their runner does.
const DECLARED = "## Test files\n\n- node --test: results like node --test\n";
const declaredStack = async (folder) => {
  const text = await readFile(path.join(folder, STACK_FILE), "utf8").catch(() => "");
  return text.includes(DECLARED) ? NODE_STACK : { ...NODE_STACK, verification: [] };
};

/**
 * A session's source with three commits: the parent, the harness fix (its test helper rewritten), and a later commit.
 * Each test file is written as its lines, `pass: <name>`, `fail: <name>` or `skip: <name>`, the tests a run of it runs.
 * @param {{ parent: string, fix: string, later?: string, parentHolds?: boolean, stackLater?: string }} specs the spec's
 *   lines at each commit; `stackLater`: a genesis/stack.md only the later commit adds
 */
async function world(t, { parent, fix, later = fix, parentHolds = true, stackLater = null }) {
  const root = await mkdtemp(path.join(os.tmpdir(), "v64-pass-harness-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const sourceRoot = path.join(root, "sessions", "active", "session-1", "source");
  await mkdir(path.join(sourceRoot, "tests", "support"), { recursive: true });
  git(sourceRoot, "init", "-q");
  const commit = async (spec, helper, message, stackText = null) => {
    if (stackText !== null) {
      await mkdir(path.join(sourceRoot, "genesis"), { recursive: true });
      await writeFile(path.join(sourceRoot, STACK_FILE), stackText);
    }
    if (spec === null) await rm(path.join(sourceRoot, SPEC), { force: true });
    else await writeFile(path.join(sourceRoot, SPEC), spec);
    await writeFile(path.join(sourceRoot, HELPER), helper);
    git(sourceRoot, "add", "-A");
    git(sourceRoot, "commit", "-qm", message);
    return git(sourceRoot, "rev-parse", "HEAD");
  };
  const before = await commit(parentHolds ? parent : null, "// starts the app per test\n", "Before the fix");
  const commitSha = await commit(fix, "// starts the app once per file\n", "Start the app once per file");
  const head = await commit(later, "// starts the app once per file\n// and closes it\n", "A later fix", stackLater);
  const session = {
    sessionId: "session-1",
    metadata: { source_path: sourceRoot, source_path_authority: "managed_session_source", source_kind: "session_clone" }
  };
  return { session, fix: { commit: commitSha, parent: before, head } };
}

const xml = (text) => text.replaceAll("&", "&amp;").replaceAll('"', "&quot;").replaceAll("<", "&lt;");

/**
 * A host's check runner that runs each named file's tests as its lines say, in the folder it is given, and answers with
 * node's JUnit report (the one `node --test` prints for a proof), so each verdict comes from the tests it ran. It keeps
 * which helper each run saw, so a test can tell the tree it ran on.
 */
function linesRunner() {
  const runs = [];
  return {
    runs,
    async runNamedFiles({ cwd, red, files, proof }) {
      const cases = [];
      for (const file of files) {
        const text = await readFile(path.join(cwd, file), "utf8").catch(() => "");
        for (const [, outcome, name] of text.matchAll(/^(pass|fail|skip): (.+)$/gmu)) {
          const inner = outcome === "fail" ? "<failure message=\"no\">no</failure>" : outcome === "skip" ? "<skipped/>" : "";
          cases.push(`<testcase name="${xml(name)}" time="0.001" classname="test" file="${file}">${inner}</testcase>`);
        }
      }
      const helper = await readFile(path.join(cwd, HELPER), "utf8");
      runs.push({ red, proof, files, helper });
      const failed = cases.some((line) => line.includes("<failure"));
      return {
        command: "node --test", counts: null, exit: failed ? 1 : 0, runId: `run-${runs.length}`,
        output: `<?xml version="1.0" encoding="utf-8"?>\n<testsuites>\n${cases.join("\n")}\n<!-- tests ${cases.length} -->\n</testsuites>\n`
      };
    },
    async runWhole() {
      return { command: "verify", counts: null, exit: 0, runId: "whole" };
    }
  };
}

/** A clock that moves `step` milliseconds each time it is read. */
const clock = (step) => {
  let at = 1_000;
  return () => (at += step);
};

test("a harness fix whose tests pass on its parent and on HEAD, the same tests, is proven with both runs' times", async (t) => {
  const spec = "pass: saves a form\npass: refuses a blank name\nskip: imports a file\n";
  const { session, fix } = await world(t, { parent: spec, fix: spec, later: `${spec}// a comment\n` });
  const runner = linesRunner();
  const proved = await proveHarness(session, [SPEC], fix, { runner, stack, now: clock(250) });
  assert.equal(proved.refusal, undefined, JSON.stringify(proved.refusal));
  assert.equal(proved.mode, FIX_HARNESS);
  assert.deepEqual(runner.runs.map(({ helper, red, proof }) => [helper, red, proof]), [
    ["// starts the app per test\n", false, true],
    ["// starts the app once per file\n// and closes it\n", false, true]
  ], "before ran on the parent with its own helper, after on HEAD; both proof runs, both asked green");
  const tests = [`${SPEC} > refuses a blank name`, `${SPEC} > saves a form`];
  const side = { runner: "node --test", passed: 2, failed: 0, skipped: 1, failing: [], tests, durationMs: 250 };
  assert.deepEqual(proved.results, { before: side, after: side });
  assert.deepEqual([proved.before.runId, proved.after.runId, proved.before.exit, proved.after.exit], ["run-1", "run-2", 0, 0]);
  assert.deepEqual([proved.commit, proved.parent, proved.head], [fix.commit, fix.parent, fix.head]);
  assert.deepEqual(proved.addedSinceParent, []);
});

test("a harness fix that renames or drops a test is refused naming it; one HEAD only adds to, passing, is proven naming the added", async (t) => {
  const parent = "pass: saves a form\npass: refuses a blank name\n";
  const renamed = await world(t, { parent, fix: "pass: saves a form\npass: refuses an empty name\n" });
  const refused = await proveHarness(renamed.session, [SPEC], renamed.fix, { runner: linesRunner(), stack });
  assert.equal(refused.refusal?.code, "tests_changed", JSON.stringify(refused));
  assert.deepEqual(refused.refusal.removed, [`${SPEC} > refuses a blank name`]);
  const dropped = await world(t, { parent, fix: "pass: saves a form\n" });
  const gone = await proveHarness(dropped.session, [SPEC], dropped.fix, { runner: linesRunner(), stack });
  assert.equal(gone.refusal?.code, "tests_changed");
  assert.deepEqual(gone.refusal.removed, [`${SPEC} > refuses a blank name`]);
  assert.match(gone.refusal.reason, /gone: tests\/form\.test\.js > refuses a blank name/u);
  // A later commit of the run added a test that passes on HEAD: Genesis is sent the parent's tests, each passed on HEAD.
  const grown = await world(t, { parent, fix: parent, later: `${parent}pass: trims a name\n` });
  const proved = await proveHarness(grown.session, [SPEC], grown.fix, { runner: linesRunner(), stack, now: clock(10) });
  assert.equal(proved.refusal, undefined, JSON.stringify(proved.refusal));
  const tests = [`${SPEC} > refuses a blank name`, `${SPEC} > saves a form`];
  assert.deepEqual(proved.addedSinceParent, [`${SPEC} > trims a name`]);
  assert.deepEqual(proved.results.after, { runner: "node --test", passed: 2, failed: 0, skipped: 0, failing: [], tests, durationMs: 10 });
  assert.deepEqual(proved.results.before.tests, tests);
  // HEAD is still all green: an added test that fails there refuses.
  const broken = await world(t, { parent, fix: parent, later: `${parent}fail: trims a name\n` });
  const failing = await proveHarness(broken.session, [SPEC], broken.fix, { runner: linesRunner(), stack });
  assert.equal(failing.refusal?.code, "not_green", JSON.stringify(failing));
  assert.match(failing.refusal.reason, /^on HEAD, /u);
});

test("a harness fix whose tests fail on either side, or run none, is refused saying where", async (t) => {
  const spec = "pass: saves a form\npass: refuses a blank name\n";
  const failingBefore = await world(t, { parent: "pass: saves a form\nfail: refuses a blank name\n", fix: spec });
  const runner = linesRunner();
  const before = await proveHarness(failingBefore.session, [SPEC], failingBefore.fix, { runner, stack });
  assert.equal(before.refusal?.code, "not_green", JSON.stringify(before));
  assert.match(before.refusal.reason, /^on the fix's parent, /u);
  assert.equal(runner.runs.length, 1, "HEAD never ran once the parent failed");
  const failingAfter = await world(t, { parent: spec, fix: spec, later: "pass: saves a form\nfail: refuses a blank name\n" });
  const after = await proveHarness(failingAfter.session, [SPEC], failingAfter.fix, { runner: linesRunner(), stack });
  assert.equal(after.refusal?.code, "not_green");
  assert.match(after.refusal.reason, /^on HEAD, /u);
  const none = await world(t, { parent: "// no tests yet\n", fix: "// no tests yet\n" });
  const ranNone = await proveHarness(none.session, [SPEC], none.fix, { runner: linesRunner(), stack });
  assert.equal(ranNone.refusal?.code, "no_named_test_ran", JSON.stringify(ranNone));
  assert.match(ranNone.refusal.reason, /^on the fix's parent, /u);
});

test("a harness fix that skips more tests than its parent, or whose parent lacks a named test, is refused", async (t) => {
  const spec = "pass: saves a form\n";
  const skipping = await world(t, { parent: spec, fix: `${spec}skip: imports a file\n` });
  const skipped = await proveHarness(skipping.session, [SPEC], skipping.fix, { runner: linesRunner(), stack });
  assert.equal(skipped.refusal?.code, "more_skipped", JSON.stringify(skipped));
  const added = await world(t, { parent: spec, fix: spec, parentHolds: false });
  const runner = linesRunner();
  const missing = await proveHarness(added.session, [SPEC], added.fix, { runner, stack });
  assert.equal(missing.refusal?.code, "tests_missing", JSON.stringify(missing));
  assert.deepEqual([missing.refusal.missing, runner.runs], [[SPEC], []]);
});

// F80, 27 Dec 2026: the pass added the Stack's declaration of how its tests run and are read after its base, so each
// harness fix's parent, read with its own Stack, routed none of the named tests and every harness fix was refused. Both
// sides run with HEAD's Stack, the parent's own tests and helpers kept, as a behaviour fix's red run does.
test("a harness fix whose parent lacks the Stack's test declaration HEAD has is judged with HEAD's on both sides", async (t) => {
  const spec = "pass: saves a form\npass: refuses a blank name\n";
  const { session, fix } = await world(t, { parent: spec, fix: spec, stackLater: DECLARED });
  const runner = linesRunner();
  const proved = await proveHarness(session, [SPEC], fix, { runner, stack: declaredStack, now: clock(5) });
  assert.equal(proved.refusal, undefined, JSON.stringify(proved.refusal));
  assert.equal(proved.mode, FIX_HARNESS);
  assert.deepEqual(runner.runs.map(({ helper }) => helper), [
    "// starts the app per test\n", "// starts the app once per file\n// and closes it\n"
  ], "the parent ran with its own helper, only the Stack laid on from HEAD");
  const tests = [`${SPEC} > refuses a blank name`, `${SPEC} > saves a form`];
  assert.deepEqual([proved.results.before.tests, proved.results.after.tests], [tests, tests]);
  // The same-test-names rule still holds with HEAD's Stack on the parent.
  const renamed = await world(t, { parent: spec, fix: "pass: saves a form\npass: refuses an empty name\n", stackLater: DECLARED });
  const refused = await proveHarness(renamed.session, [SPEC], renamed.fix, { runner: linesRunner(), stack: declaredStack });
  assert.equal(refused.refusal?.code, "tests_changed", JSON.stringify(refused));
  assert.deepEqual(refused.refusal.removed, [`${SPEC} > refuses a blank name`]);
});
