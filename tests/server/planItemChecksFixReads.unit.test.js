import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { sourceGit } from "../../packages/vibe64-terminals/src/server/afterPlanBase.js";
import { createCheckRecords } from "../../packages/vibe64-terminals/src/server/checkRecords.js";
import { createRecordedCheckRunner } from "../../packages/vibe64-terminals/src/server/checkRunnerRecords.js";
import { provePass as runFixTests } from "../../packages/vibe64-terminals/src/server/passProof.js";
import { testRunOutput } from "../fixtures/testRunOutput.js";

// F18, 26 Dec 2026: a pass's fix check whose spec the fix changes answered red exit 0 on the fix's parent. Whether the fix
// commit, or its parent, holds a test file is a Git read of the session's source, and on a managed host those reads go
// through its execution helper, which timed out while the editor was busy. A read that failed answered "not held": the
// fix's changed spec was never laid on the parent, which ran its own old spec and passed; read at the parent, the spec
// counted as new there and "failed" without a run. A read that fails is no answer: the check is refused, naming it.
const STACK = { verification: [{ label: "unit", argv: ["node", "--test"] }], testFiles: [], scripts: {}, browserSuites: [] };
const SPEC = "tests/form.test.js";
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

/**
 * A session's source with a parent commit, whose old spec passes on its own form, and a fix commit that changes both:
 * its spec passes only on the fixed form. A later commit changes the spec again (it expects the later change too, which
 * only HEAD holds) and, unless `laterForm` is false, the fix's line of the form too, so the fix doesn't revert cleanly
 * on HEAD and its check runs on the fix's parent with HEAD's spec laid on (F55's fallback, F67), where these reads are
 * made: HEAD's spec fails there.
 */
async function world(t, { laterForm = true } = {}) {
  const root = await mkdtemp(path.join(os.tmpdir(), "v64-fix-reads-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  // Where Vibe64 makes a session's source, which is the only place its metadata may name one (sessionSourcePath.js).
  const sourceRoot = path.join(root, "sessions", "active", "session-1", "source");
  await mkdir(path.join(sourceRoot, "src"), { recursive: true });
  await mkdir(path.join(sourceRoot, "tests"), { recursive: true });
  git(sourceRoot, "init", "-q");
  const commit = async (form, spec, message) => {
    await writeFile(path.join(sourceRoot, "src", "form.js"), `export const form = { name: '${form}' };\n`);
    await writeFile(path.join(sourceRoot, SPEC), `// expects ${form === "optional" ? "optional" : spec}\n`);
    git(sourceRoot, "add", "-A");
    git(sourceRoot, "commit", "-qm", message);
    return git(sourceRoot, "rev-parse", "HEAD");
  };
  const parent = await commit("optional", "optional", "Before the fix");
  const fix = await commit("required", "required", "Refuse a blank name");
  // A later commit of the session changes the same spec again: HEAD's spec, which the proof runs on both sides. The
  // parent's own spec passes there, so a red run that took it instead of HEAD's would pass.
  await writeFile(path.join(sourceRoot, SPEC), "// expects trimmed\n");
  if (laterForm) await writeFile(path.join(sourceRoot, "src", "form.js"), "export const form = { name: 'required', trimmed: true };\n");
  git(sourceRoot, "commit", "-qam", "A later change to the spec");
  const head = git(sourceRoot, "rev-parse", "HEAD");
  const session = {
    sessionId: "session-1",
    metadata: { source_path: sourceRoot, source_path_authority: "managed_session_source", source_kind: "session_clone" }
  };
  // A runner whose spec passes when the form in its folder is the one the spec there expects; `lies` makes its next red
  // runs pass whatever they hold, as a run that ran something else than its folder did.
  const runs = [];
  const state = { lies: 0, ran: 0 };
  const runner = {
    async runNamedFiles({ argv, cwd, red, files }) {
      const form = await readFile(path.join(cwd, "src", "form.js"), "utf8");
      const spec = await readFile(path.join(cwd, SPEC), "utf8");
      runs.push({ red, spec });
      state.ran += 1;
      const lied = red && state.lies > 0;
      if (lied) state.lies -= 1;
      const passes = lied || form.includes(spec.replace("// expects ", "").trim());
      return { command: [...argv, ...files].join(" "), counts: null, exit: passes ? 0 : 1, runId: `${red ? "red" : "green"}-${state.ran}`,
        output: testRunOutput({ files, passes }) };
    },
    async runWhole() {
      return { command: "verify", counts: null, exit: 0, runId: "whole" };
    }
  };
  return { root, session, parent, fix, head, runs, runner, state };
}

const TIMED_OUT = { code: "timeout", ok: false, output: "the command timed out after 15 s", retryable: true, stdout: "", stderr: "" };

/**
 * Git as the session's source answers it, but a read of whether a commit holds a file (not the diff of the fix's other
 * changes, which names the file to leave it out) naming `commit` and `file` fails as a helper's timeout does.
 */
const failingRead = (commit, file) => (root, args) => (args[0] !== "diff" && args.some((arg) => arg.includes(commit)) &&
  args.some((arg) => arg.includes(file)) ? Promise.resolve(TIMED_OUT) : sourceGit(root, args));

/** Git as the session's source answers it, but its `command` (diff, apply) fails as a helper's timeout does. */
const failingCommand = (command) => (root, args) => (args[0] === command ? Promise.resolve(TIMED_OUT) : sourceGit(root, args));

test("a fix's changed spec is laid on its parent as HEAD has it, where it runs and fails", async (t) => {
  const { session, parent, fix, head, runs, runner } = await world(t);
  const ran = await runFixTests(session, [SPEC], { commit: fix, parent, head }, { runner, stack: async () => STACK });
  assert.equal(ran.green.exit, 0);
  assert.equal(ran.red.exit, 1, "HEAD's spec fails on the parent's form");
  assert.deepEqual(runs, [{ red: false, spec: "// expects trimmed\n" }, { red: true, spec: "// expects trimmed\n" }]);
  assert.equal(ran.mode, "fallback-parent-with-todays-tests", "the fix's line changed again on HEAD, so the parent ran with HEAD's spec");
});

test("a Git read of HEAD's spec that fails refuses the fix check, never runs the parent's own spec as HEAD's", async (t) => {
  const { session, parent, fix, head, runs, runner } = await world(t);
  const ran = await runFixTests(session, [SPEC], { commit: fix, parent, head }, { runner, stack: async () => STACK, git: failingRead(head, SPEC) });
  assert.equal(ran.red, undefined, `no red run answers it: ${JSON.stringify(ran)}`);
  assert.match(ran.refusal?.reason || "", new RegExp(`couldn't read ${SPEC} at ${head.slice(0, 12)}: the command timed out`, "u"));
  assert.match(ran.refusal.fix, /run the check again/u);
  assert.equal(runs.filter((run) => run.red).length, 0, "nothing ran on the parent");
});

test("a Git read of the spec at the parent that fails refuses the fix check, never counts the spec as new there", async (t) => {
  const { session, parent, fix, head, runs, runner } = await world(t);
  const ran = await runFixTests(session, [SPEC], { commit: fix, parent, head }, { runner, stack: async () => STACK, git: failingRead(parent, SPEC) });
  assert.equal(ran.red, undefined, `no red record answers it: ${JSON.stringify(ran)}`);
  assert.match(ran.refusal?.reason || "", new RegExp(`couldn't read ${SPEC} at ${parent.slice(0, 12)}`, "u"));
  assert.equal(runs.filter((run) => run.red).length, 0);
});

// F18b, 26 Dec 2026: a retried fix check failed at once with "the red run exited 0", and no check of it ran: the plan's
// runs go through the project's check records (checkRunnerRecords.js), whose pass of exactly what a run checks answers
// it, and a red run on the parent that once passed (a run before the F18 fix, which never laid a changed spec, or any
// run that ran other than its folder) answered every retry the same. A run before the change is never answered by a
// stored pass: its pass is the failure a fix check refuses, and only a run of it now says whether it still passes.
test("a fix check's red run is never answered by an earlier red run's stored pass: a retry runs it again", async (t) => {
  const { root, session, parent, fix, head, runs, runner, state } = await world(t);
  const records = createCheckRecords({ stateRoot: async () => path.join(root, "state"), environment: async () => ({}), copiesOf: () => [] });
  const recorded = createRecordedCheckRunner(runner, { records, stack: async () => STACK });
  // An earlier fix check whose red run passed: recorded as a pass of exactly what it checked.
  state.lies = 1;
  const first = await runFixTests(session, [SPEC], { commit: fix, parent, head }, { runner: recorded, stack: async () => STACK });
  assert.equal(first.red.exit, 0);
  const ranBefore = runs.length;
  const retried = await runFixTests(session, [SPEC], { commit: fix, parent, head }, { runner: recorded, stack: async () => STACK });
  assert.deepEqual(runs.slice(ranBefore).filter((run) => run.red), [{ red: true, spec: "// expects trimmed\n" }],
    "the retry ran red again, with HEAD's spec");
  assert.equal(retried.red.exit, 1, "and it fails on the parent");
  assert.notEqual(retried.red.runId, first.red.runId);
});

// F55, 27 Dec 2026: a fix check runs on the session's HEAD, with the fix's other changes reverted for its red run. Whether
// they revert is Git's answer too, and a Git command that never reached its answer (the diff of the fix's changes, or
// their reverse apply, timed out) refuses the check: it never counts as "doesn't revert", which would run the fallback.
test("a fix check whose diff of the fix's changes, or their reverse apply, fails refuses, never falls back", async (t) => {
  for (const command of ["diff", "apply"]) {
    const { session, parent, fix, head, runs, runner } = await world(t, { laterForm: false });
    const ran = await runFixTests(session, [SPEC], { commit: fix, parent, head }, { runner, stack: async () => STACK, git: failingCommand(command) });
    assert.equal(ran.green, undefined, `${command}: nothing answers it: ${JSON.stringify(ran)}`);
    const read = command === "diff" ? `${fix.slice(0, 12)}'s changes` : `whether ${fix.slice(0, 12)} reverts on HEAD`;
    assert.match(ran.refusal?.reason || "", new RegExp(`couldn't read ${read}: the command timed out`, "u"));
    assert.match(ran.refusal.fix, /run the check again/u);
    assert.deepEqual(runs, [], `${command}: nothing ran`);
  }
});
