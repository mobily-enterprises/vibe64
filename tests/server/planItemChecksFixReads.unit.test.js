import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { sourceGit } from "../../packages/vibe64-terminals/src/server/afterPlanBase.js";
import { runFixTests } from "../../packages/vibe64-terminals/src/server/planItemChecks.js";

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
 * its spec passes only on the fixed form, so it fails on the parent once it is laid there.
 */
async function world(t) {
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
  const session = {
    sessionId: "session-1",
    metadata: { source_path: sourceRoot, source_path_authority: "managed_session_source", source_kind: "session_clone" }
  };
  // A runner whose spec passes when the form in its folder is the one the spec there expects.
  const runs = [];
  const runner = {
    async runNamedFiles({ argv, cwd, red, files }) {
      const form = await readFile(path.join(cwd, "src", "form.js"), "utf8");
      const spec = await readFile(path.join(cwd, SPEC), "utf8");
      runs.push({ red, spec });
      const passes = form.includes(spec.replace("// expects ", "").trim());
      return { command: [...argv, ...files].join(" "), counts: null, exit: passes ? 0 : 1, runId: red ? "red-1" : "green-1" };
    },
    async runWhole() {
      return { command: "verify", counts: null, exit: 0, runId: "whole" };
    }
  };
  return { session, parent, fix, runs, runner };
}

/** Git as the session's source answers it, but a read naming `commit` and `file` fails as a helper's timeout does. */
const failingRead = (commit, file) => (root, args) => (args.some((arg) => arg.includes(commit)) && args.some((arg) => arg.includes(file))
  ? Promise.resolve({ code: "timeout", ok: false, output: "the command timed out after 15 s", retryable: true, stdout: "", stderr: "" })
  : sourceGit(root, args));

test("a fix's changed spec is laid on its parent, where it runs and fails", async (t) => {
  const { session, parent, fix, runs, runner } = await world(t);
  const ran = await runFixTests(session, [SPEC], { commit: fix, parent }, { runner, stack: async () => STACK });
  assert.equal(ran.green.exit, 0);
  assert.equal(ran.red.exit, 1, "the fix's spec fails on the parent's form");
  assert.deepEqual(runs, [{ red: false, spec: "// expects required\n" }, { red: true, spec: "// expects required\n" }]);
});

test("a Git read of the fix's spec that fails refuses the fix check, never runs the parent's own spec as the fix's", async (t) => {
  const { session, parent, fix, runs, runner } = await world(t);
  const ran = await runFixTests(session, [SPEC], { commit: fix, parent }, { runner, stack: async () => STACK, git: failingRead(fix, SPEC) });
  assert.equal(ran.red, undefined, `no red run answers it: ${JSON.stringify(ran)}`);
  assert.match(ran.refusal?.reason || "", new RegExp(`couldn't read ${SPEC} at ${fix.slice(0, 12)}: the command timed out`, "u"));
  assert.match(ran.refusal.fix, /run the check again/u);
  assert.equal(runs.filter((run) => run.red).length, 0, "nothing ran on the parent");
});

test("a Git read of the spec at the parent that fails refuses the fix check, never counts the spec as new there", async (t) => {
  const { session, parent, fix, runs, runner } = await world(t);
  const ran = await runFixTests(session, [SPEC], { commit: fix, parent }, { runner, stack: async () => STACK, git: failingRead(parent, SPEC) });
  assert.equal(ran.red, undefined, `no red record answers it: ${JSON.stringify(ran)}`);
  assert.match(ran.refusal?.reason || "", new RegExp(`couldn't read ${SPEC} at ${parent.slice(0, 12)}`, "u"));
  assert.equal(runs.filter((run) => run.red).length, 0);
});
