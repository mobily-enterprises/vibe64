import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { fixture, planCommands, publishPlanFixture } from "../fixtures/assistantRouting.js";
import { readWorkPlan } from "../../packages/vibe64-terminals/src/server/assistantWorkPlan.js";
import { testRunOutput } from "../fixtures/testRunOutput.js";

// A plan item's run before its change runs in a worktree of the base commit, which has no installed packages of its
// own: it gets the session's. A source can hold several npm roots (an app beside a library, each with its own
// package.json and node_modules), and a run in either needs that root's packages, or it fails for the wrong reason
// (15 Dec 2026: only the top folder's node_modules was mirrored, so a root in a subfolder had none).

const PLAN = "Status: active\n# Required name\n\nA blank name is refused.\n\n" +
  "- [~] Refuse a blank name\n  Depends on: none\n  Tests: `tests/form.test.js`\n\n## Technical details\nCheck in form.js.\n";
const STACK = { verification: [{ label: "unit", argv: ["node", "--test"] }], testFiles: [], scripts: {} };
const ROOTS = ["app", "library"];

/** A check runner that reads, in the folder it runs in, each npm root's installed tool, and passes once form.js says required. */
function runner() {
  const seen = [];
  return {
    seen,
    async runNamedFiles({ argv, cwd, red, files }) {
      if (red) {
        for (const root of ROOTS) {
          seen.push(await readFile(path.join(cwd, root, "node_modules", "tool", "index.js"), "utf8").catch(() => null));
        }
      }
      const passes = (await readFile(path.join(cwd, "form.js"), "utf8")).includes("required");
      return { command: argv.join(" "), counts: { pass: passes ? 1 : 0, fail: passes ? 0 : 1 }, exit: passes ? 0 : 1, runId: "run",
        output: testRunOutput({ files, passes }) };
    },
    async runWhole() {
      return { command: "verify", counts: { pass: 1, fail: 0 }, exit: 0, runId: "whole" };
    }
  };
}

test("the run before the change gets every npm root's installed packages, and says which root's lockfile differs", async (t) => {
  const f = await fixture(t, { mode: "auto" }, { readyPlan: false, source: true });
  await publishPlanFixture(f.context, PLAN);
  const source = f.source.source;
  const git = async (...args) => (await promisify(execFile)("git", args, { cwd: source })).stdout.trim();
  for (const root of ROOTS) {
    await mkdir(path.join(source, root, "node_modules", "tool"), { recursive: true });
    await writeFile(path.join(source, root, "package.json"), `{ "name": "${root}" }\n`);
    await writeFile(path.join(source, root, "package-lock.json"), "{ \"lockfileVersion\": 3 }\n");
    await writeFile(path.join(source, root, "node_modules", "tool", "index.js"), `export const root = "${root}";\n`);
  }
  await mkdir(path.join(source, "tests"), { recursive: true });
  await writeFile(path.join(source, "tests", "form.test.js"), "// the blank name is refused\n");
  const committed = ["tests/form.test.js", ...ROOTS.flatMap((root) => [`${root}/package.json`, `${root}/package-lock.json`])];
  await git("add", "--", ...committed);
  await git("commit", "--quiet", "-m", "Before the plan", "--", ...committed);
  await f.context.runtime.store.writeMetadataValue("session-1", "after_plan_base", await git("rev-parse", "HEAD"));
  await writeFile(path.join(source, "form.js"), "export const form = { name: 'required' };\n");
  const saved = await readWorkPlan(f.context);
  await f.service.send("session-1", { messageId: "implement-1", message: "Implement the plan.", submissionKind: "send", planRevision: saved.revision }, f.context);
  const checks = runner();
  const { plan } = await planCommands(f, { checkRunner: checks, planCheckStack: async () => STACK });

  const same = (await plan({ operation: "check", item: 1 })).check;
  assert.equal(same.passed, true, JSON.stringify(same));
  assert.deepEqual(checks.seen, ['export const root = "app";\n', 'export const root = "library";\n']);
  assert.equal(same.red.dependencies, undefined, "each root's lockfile is the base's");

  // One root's lockfile changed since the base: the run still goes, and names that root's lockfile.
  await writeFile(path.join(source, "library", "package-lock.json"), "{ \"lockfileVersion\": 3, \"packages\": {} }\n");
  const differ = (await plan({ operation: "check", item: 1 })).check;
  assert.equal(differ.passed, true, JSON.stringify(differ));
  assert.equal(differ.red.dependencies, "base dependencies differ from the session's (library/package-lock.json)");
});
