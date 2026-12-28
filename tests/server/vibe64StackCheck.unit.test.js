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
import {
  vibe64StackSectionProblemText,
  vibe64StackSectionProblems
} from "../../packages/vibe64-genesis/src/server/stackSectionCheck.js";
import { runAgentSpecCli } from "../../server/lib/agentSpecCli.js";
import { withTemporaryRoot } from "./vibe64TestHelpers.js";

const execFileAsync = promisify(execFile);
const ARTIFACT = "- Artifact: `packages/agent-docs/site/.vitepress/dist`";
const HASH = "stack-hash";
const ENVIRONMENT = Object.freeze({ stackHash: HASH, resources: [], diagnostics: [], environmentDefaults: [] });
const BLOCKED = Object.freeze({
  status: "blocked",
  source: null,
  lines: [],
  diagnostics: [{ code: "STACK_SECTION_AMBIGUOUS", message: "Two Stack pieces propose this section: choose one." }]
});
const TEST_TARGET = [
  "### Target `test-app`: Test", "- Mode: `interactive`", "- Data: `test`",
  "- Run `Serve`: `node` `server.mjs` `{host}` `{port}`", "#### Presentation", "- Kind: `web`",
  "- Ready when: `GET` `/health` returns `200`"
];
const APP_ESTIMATE = [
  "### Output `test-app`",
  "- Startup typical MiB: `512`", "- Startup high MiB: `1024`", "- Running typical MiB: `256`", "- Running high MiB: `512`"
];
const SETUP_ESTIMATE = ["### Workspace setup", "- Typical MiB: `512`", "- High MiB: `1024`"];

// Genesis's inspection of every checked section, unconfigured unless given; `lines` makes a project section ready.
function sectionsOf(given = {}) {
  return VIBE64_CHECKED_STACK_SECTIONS.map((name) => {
    const section = given[name] || {};
    const ready = Array.isArray(section) ? { status: "ready", source: "project", lines: section } : section;
    return { name, status: "unconfigured", stackHash: HASH, source: null, lines: [], diagnostics: [], ...ready };
  });
}

function problemsOf(given, { stackText = "", verification = [], environment = ENVIRONMENT } = {}) {
  return vibe64StackSectionProblems({ sections: sectionsOf(given), environment, stackText, verification });
}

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

    // Test files labels are read against the Stack's own Verification entries.
    await writeFile(stackPath, `${stack(valid)}\n## Verification\n\n- Verify \`unit\`: \`npm\` \`test\`\n\n## Test files\n\n`
      + "- Files of `unit` matching `*.test.js`: `node` `--test`\n- Files of `units` matching `*.test.js`: `node` `--test`\n", "utf8");
    const labels = await checkVibe64StackSections({ projectRoot });
    assert.deepEqual(labels.problems.map(({ section, line, entry }) => [section, line, entry]),
      [["Test files", 18, "- Files of `units` matching `*.test.js`: `node` `--test`"]]);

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

// The rules the check reads each section by, on Genesis's inspections of every checked section.
test("a section Genesis could not compose is reported by its own diagnostic, and a reader's non-grammar diagnostic is no problem", () => {
  assert.deepEqual(problemsOf({}), [], "every section unconfigured: nothing to report");
  const [problem, ...rest] = problemsOf({ Deployment: { ...BLOCKED, source: "component:shop-web" } });
  assert.deepEqual(rest, []);
  assert.deepEqual(problem, {
    section: "Deployment", source: "component:shop-web", file: "", line: null, sectionLine: null, entry: "",
    code: "STACK_SECTION_AMBIGUOUS", message: BLOCKED.diagnostics[0].message
  });
  assert.equal(vibe64StackSectionProblemText(problem),
    `## Deployment, from the Stack piece shop-web\n  ${BLOCKED.diagnostics[0].message}`);
  assert.match(vibe64StackSectionProblemText({ ...problem, source: null, sectionLine: 2, entry: "- x" }),
    /^## Deployment \(line 2 of the section\), from the Stack piece that proposes it: - x\n/u);

  // What the environment lacks now (a missing resource) is not a Stack problem: only grammar codes are.
  const environment = { ...ENVIRONMENT, diagnostics: [{ code: "STACK_RESOURCE_MISSING", message: "No database yet." }] };
  assert.deepEqual(problemsOf({ Outputs: TEST_TARGET }, { environment }), []);
});

test("a problem's file line is its line in genesis/stack.md only where the file shows that entry there", () => {
  const lines = ["- Runtimes: `nodejs`", ARTIFACT];
  const stackText = stack([...lines, "- Ready when: `GET` `/health` returns `200`", "- Serve `Start`: `node` `server.js`"]);
  const deployment = [...lines, "- Ready when: `GET` `/health` returns `200`", "- Serve `Start`: `node` `server.js`"];
  assert.deepEqual(problemsOf({ Deployment: deployment }, { stackText }).map(({ line, sectionLine, entry }) => [line, sectionLine, entry]),
    [[8, 2, ARTIFACT]]);
  // A file that no longer matches the section Genesis read (edited in between) gives no file line, only the section's.
  const edited = stackText.replace(ARTIFACT, "- Workdir: `.`");
  const [moved] = problemsOf({ Deployment: deployment }, { stackText: edited });
  assert.deepEqual([moved.line, moved.sectionLine], [null, 2]);
  assert.match(vibe64StackSectionProblemText(moved), /^genesis\/stack\.md \(line 2 of the section\), ## Deployment: /u);
});

// A section another section reads (Outputs, Workspace setup) that Genesis blocks is that section's own problem: the reader
// used to take it as declaring nothing, and refused each estimate and suite Target that named it, with the wrong fix.
test("a blocked Outputs or Workspace setup is its own one problem, never an undeclared output, Target or setup step", () => {
  const suite = ["### Suite `e2e`: E2E", "- Run: `pytest`", "- Target: `test-app`"];
  const declared = { Outputs: TEST_TARGET, "Workspace setup": ["- Prepare `Install` with `nodejs`: `npm` `ci`"],
    "Resource estimates": [...APP_ESTIMATE, ...SETUP_ESTIMATE], "Browser suites": suite };
  assert.deepEqual(problemsOf(declared), [], "read against what they name, they pass");

  const blocked = problemsOf({ ...declared, Outputs: BLOCKED, "Workspace setup": BLOCKED });
  assert.deepEqual(blocked.map(({ section, code }) => [section, code]),
    [["Outputs", "STACK_SECTION_AMBIGUOUS"], ["Workspace setup", "STACK_SECTION_AMBIGUOUS"]]);
  // Their own grammar is still read: an interactive estimate's fields, a suite's entries.
  const bad = problemsOf({ ...declared, Outputs: BLOCKED, "Resource estimates": APP_ESTIMATE.slice(0, 3),
    "Browser suites": [...suite, "- Workers: `4`"] });
  assert.deepEqual(bad.map(({ section, sectionLine }) => [section, sectionLine]),
    [["Browser suites", 4], ["Outputs", null], ["Resource estimates", 1]]);
  assert.match(bad[0].message, /Unknown Browser suite entry: - Workers/u);
  assert.match(bad[2].message, /typical and high estimates/u);
  // Unconfigured is the one that declares nothing.
  const noOutputs = problemsOf({ ...declared, Outputs: {} });
  assert.deepEqual(noOutputs.map(({ section }) => section), ["Browser suites", "Resource estimates"]);
  assert.match(noOutputs[0].message, /Target test-app is not a declared web output target/u);
  assert.match(noOutputs[1].message, /undeclared output: test-app/u);
  const noSetup = problemsOf({ ...declared, "Workspace setup": {} });
  assert.deepEqual(noSetup.map(({ section, sectionLine }) => [section, sectionLine]), [["Resource estimates", 6]]);
  assert.match(noSetup[0].message, /undeclared Workspace setup steps/u);
});

// Resource estimates reads Workspace setup too, and its refusal of a bad setup entry came first (sections are read in
// name order) under its own code; Workspace setup's own refusal was then dropped as the same problem.
test("a problem found through another section's reader is reported once, under the section and code it is about", () => {
  const problems = problemsOf({
    "Workspace setup": ["- Prepare `Install` with `nodejs`: `npm` `ci`", "- Install: `npm` `ci`"],
    "Resource estimates": SETUP_ESTIMATE
  });
  assert.deepEqual(problems.map(({ section, sectionLine, code }) => [section, sectionLine, code]),
    [["Workspace setup", 2, "VIBE64_WORKSPACE_SETUP_INVALID"]]);
  assert.match(problems[0].message, / Exact grammar: vibe64-helper spec workspace-setup\.$/u);
});

// An Outputs or Workspace setup whose own grammar refuses it used to stop Resource estimates before its own lines were
// read: its problems showed only on the check after that section was fixed.
test("Resource estimates are read for their own grammar while the Outputs or Workspace setup they name does not read", () => {
  const setup = problemsOf({
    "Workspace setup": ["- Prepare `Install` with `nodejs`: `npm` `ci`", "- Install: `npm` `ci`"],
    "Resource estimates": [...SETUP_ESTIMATE, "- High MiB: `2048`"]
  });
  assert.deepEqual(setup.map(({ section, sectionLine, code }) => [section, sectionLine, code]),
    [["Resource estimates", 4, "VIBE64_RESOURCE_ESTIMATES_INVALID"], ["Workspace setup", 2, "VIBE64_WORKSPACE_SETUP_INVALID"]]);
  assert.match(setup[0].message, /Duplicate resource field: High MiB/u);
  const outputs = problemsOf({
    Outputs: [...TEST_TARGET, "- Unknown: `x`"],
    "Resource estimates": APP_ESTIMATE.slice(0, 3)
  });
  assert.deepEqual(outputs.map(({ section, code }) => [section, code]),
    [["Outputs", "VIBE64_OUTPUTS_INVALID"], ["Resource estimates", "VIBE64_RESOURCE_ESTIMATES_INVALID"]]);
  assert.match(outputs[1].message, /typical and high estimates/u);
});

// A `## Test files` label serves a check the Stack's Verification declares; a typo in one used to pass the check, a
// `Shards of` to fail a whole run later, a `Files of` to be ignored.
test("every Test files label names a Verification entry, each one refused naming its line", () => {
  const testFiles = ["- Files of `server` matching `tests/*.test.js`: `node` `--test`", "- Files of `nope` matching `*.py`: `pytest`",
    "- Shards of `browser`: sharded `--shard={k}/{n}` up to 4", "- Shards of `brwoser`: sharded `--shard={k}/{n}` up to 4"];
  const verification = ["server", "browser"].map((label) => ({ label, argv: ["npm", "run", label] }));
  assert.deepEqual(problemsOf({ "Test files": testFiles.filter((_, index) => index % 2 === 0) }, { verification }), []);
  const problems = problemsOf({ "Test files": testFiles }, { verification });
  assert.deepEqual(problems.map(({ section, sectionLine, entry, code }) => [section, sectionLine, entry, code]), [
    ["Test files", 2, testFiles[1], "VIBE64_TEST_FILES_INVALID"],
    ["Test files", 4, testFiles[3], "VIBE64_TEST_FILES_INVALID"]
  ]);
  assert.match(problems[0].message, /^Files of `nope` names no Verification entry \(line 2\)\. Declared: `server`, `browser`\./u);
  assert.match(problems[1].message, /^Shards of `brwoser` names no Verification entry \(line 4\)\./u);
  assert.match(problems[1].message, / Exact grammar: vibe64-helper spec test-files\.$/u);
});
