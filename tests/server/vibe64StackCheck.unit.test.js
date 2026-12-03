import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { promisify } from "node:util";

import { VIBE64_GENESIS_AGENT_SPECS } from "@local/vibe64-genesis/server/agentSpecs";
import {
  VIBE64_CHECKED_STACK_SECTIONS,
  checkVibe64StackSections,
  initializeGenesisProject
} from "@local/vibe64-genesis/server";
import { runAgentSpecCli } from "../../server/lib/agentSpecCli.js";
import { withTemporaryRoot } from "./vibe64TestHelpers.js";

const execFileAsync = promisify(execFile);
const ARTIFACT = "- Artifact: `packages/agent-docs/site/.vitepress/dist`";

function stack(deployment) {
  return ["# Stack", "", "## Components", "", "## Deployment", "", ...deployment, ""].join("\n");
}

async function cli(args, cwd) {
  const out = [];
  const err = [];
  const code = await runAgentSpecCli(args, { cwd, write: (text) => out.push(text), writeError: (text) => err.push(text) });
  return { code, stdout: out.join("\n"), stderr: err.join("\n") };
}

test("the Stack check reads every Vibe64 section that has a grammar", () => {
  const withGrammar = VIBE64_GENESIS_AGENT_SPECS.filter(({ section }) => section).map(({ section }) => section);
  assert.deepEqual([...VIBE64_CHECKED_STACK_SECTIONS], [...withGrammar].sort());
});

// A Deployment entry outside the grammar used to wait unnoticed until a step read the section (Staging, Production,
// or a test machine building its container, which then never ran a check).
test("spec --check refuses a Deployment entry outside the grammar with its line, entry and the allowed entries", async () => {
  await withTemporaryRoot(async (projectRoot) => {
    await execFileAsync("git", ["init", "--initial-branch=main"], { cwd: projectRoot });
    await initializeGenesisProject({ projectRoot });
    const stackPath = path.join(projectRoot, "genesis", "stack.md");
    const valid = ["- Runtimes: `nodejs`", "- Ready when: `GET` `/health` returns `200`", "- Serve `Start`: `node` `server.js`"];
    await writeFile(stackPath, stack([valid[0], ARTIFACT, ...valid.slice(1)]), "utf8");
    await mkdir(path.join(projectRoot, "src"));

    const { problems } = await checkVibe64StackSections({ projectRoot });
    assert.equal(problems.length, 1);
    assert.deepEqual({ ...problems[0], message: undefined }, {
      section: "Deployment",
      source: "project",
      file: "genesis/stack.md",
      line: 8,
      sectionLine: 2,
      entry: ARTIFACT,
      code: "VIBE64_DEPLOYMENT_INVALID",
      message: undefined
    });

    // From a folder inside the project, as an agent runs it.
    const refused = await cli(["--check"], path.join(projectRoot, "src"));
    assert.equal(refused.code, 1);
    assert.equal(refused.stdout, "");
    assert.match(refused.stderr, /^Stack check: 1 problem in the Stack's Vibe64 sections\./u);
    assert.ok(refused.stderr.includes(`\ngenesis/stack.md:8, ## Deployment: ${ARTIFACT}\n  Unknown Deployment entry: ${ARTIFACT}. Use one of: - Workdir: \`path\`;`));
    assert.match(refused.stderr, / Exact grammar: vibe64-helper spec deployment\.$/u);

    // A problem of the whole section has no line.
    await writeFile(stackPath, stack([valid[0]]), "utf8");
    const whole = await cli(["--check", projectRoot], "/");
    assert.equal(whole.code, 1);
    assert.match(whole.stderr, /\ngenesis\/stack\.md, ## Deployment\n {2}## Deployment needs at least one command or exactly `- Nothing\.`\./u);

    await writeFile(stackPath, stack(valid), "utf8");
    const passed = await cli(["--check"], projectRoot);
    assert.deepEqual(passed, {
      code: 0,
      stdout: `Stack check: every Vibe64 section of the Stack reads with its grammar (${VIBE64_CHECKED_STACK_SECTIONS.join(", ")}).`,
      stderr: ""
    });

    assert.equal((await cli(["--check", projectRoot, "extra"], projectRoot)).code, 2);
    const outside = await cli(["--check", path.join(projectRoot, "src")], projectRoot);
    assert.equal(outside.code, 2);
    assert.match(outside.stderr, /^No genesis\/stack\.md in /u);
  });
});
