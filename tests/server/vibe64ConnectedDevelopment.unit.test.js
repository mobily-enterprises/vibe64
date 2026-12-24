import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { appendFile, readFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { vibe64ConnectedDevelopmentInspection } from "../../packages/vibe64-genesis/src/server/connectedDevelopment.js";
import { initializeGenesisProject, inspectVibe64ConnectedDevelopment } from "../../packages/vibe64-genesis/src/server/index.js";
import { CONNECTED_PACKAGE_TYPE_VALUES } from "../../packages/vibe64-genesis/src/shared/connectedPackageTypes.js";
import { withTemporaryRoot } from "./vibe64TestHelpers.js";

const lines = [
  "- Sources file: `.development/connected-sources.json`",
  "- Prepare `Compose source` with `shell` in `tooling`: `sh` `compose.sh` `../.development/connected-sources.json`",
  "- Verify `Consumer uses selected source` with `shell`: `sh` `tooling/check-connected.sh` `.development/connected-sources.json`"
];

test("connected development retains Stack-owned placement and commands without a language adapter", () => {
  const inspected = vibe64ConnectedDevelopmentInspection({ status: "ready", stackHash: "stack", lines });
  assert.equal(inspected.contract, "vibe64.connected-development.v1");
  assert.equal(inspected.status, "ready");
  assert.equal(inspected.sourcesFile, ".development/connected-sources.json");
  assert.deepEqual(inspected.steps, [
    { label: "Compose source", argv: ["sh", "compose.sh", "../.development/connected-sources.json"],
      runtimeRequirements: ["shell"], workdir: "tooling", phase: "prepare" },
    { label: "Consumer uses selected source", argv: ["sh", "tooling/check-connected.sh", ".development/connected-sources.json"],
      runtimeRequirements: ["shell"], workdir: ".", phase: "verify" }
  ]);
  assert.deepEqual(inspected.runtimeRequirements, ["shell"]);
  assert.match(inspected.recipeHash, /^sha256:[a-f0-9]{64}$/u);
  const whitespace = vibe64ConnectedDevelopmentInspection({ status: "ready", lines: ["", ...lines.map(line => `  ${line}  `)] });
  assert.equal(whitespace.recipeHash, inspected.recipeHash);
  for (const changed of [
    [lines[0].replace(".development", "other"), ...lines.slice(1)],
    [...lines.slice(0, 2), lines[2].replace("check-connected.sh", "different-check.sh")],
    [...lines.slice(0, 2), lines[2].replace("`shell`", "`custom-toolchain`")]
  ]) {
    assert.notEqual(vibe64ConnectedDevelopmentInspection({ status: "ready", lines: changed }).recipeHash, inspected.recipeHash);
  }
});

test("Stack declares a package default independently of command runtimes", () => {
  const inspect = value => vibe64ConnectedDevelopmentInspection({ status: "ready",
    lines: [`- Default package type: \`${value}\``, ...lines] });
  const npm = inspect("npm");
  const custom = inspect("custom");
  assert.equal(npm.defaultPackageType, "npm");
  assert.equal(custom.defaultPackageType, "custom");
  assert.deepEqual(npm.runtimeRequirements, ["shell"]);
  assert.notEqual(npm.recipeHash, custom.recipeHash);
  assert.equal(vibe64ConnectedDevelopmentInspection({ status: "ready", lines }).defaultPackageType, "");
  // Vibe64 puts a typed dependency in effect itself: a default alone is a whole declaration.
  const defaultOnly = vibe64ConnectedDevelopmentInspection({ status: "ready", lines: ["- Default package type: `npm`"] });
  assert.equal(defaultOnly.defaultPackageType, "npm");
  assert.equal(defaultOnly.status, "ready");
  assert.equal(defaultOnly.sourcesFile, "");
  assert.deepEqual(defaultOnly.steps, []);
  assert.match(defaultOnly.recipeHash, /^sha256:[a-f0-9]{64}$/u);
  assert.throws(() => inspect("nodejs"), { code: "VIBE64_CONNECTED_DEVELOPMENT_INVALID" });
  assert.deepEqual(CONNECTED_PACKAGE_TYPE_VALUES,
    ["npm", "composer", "pip", "bundler", "gomod", "cargo", "maven", "gradle", "nuget", "custom"]);
  const hashes = new Set();
  for (const type of CONNECTED_PACKAGE_TYPE_VALUES) {
    const inspected = inspect(type);
    assert.equal(inspected.defaultPackageType, type);
    assert.equal(inspected.status, "ready");
    hashes.add(inspected.recipeHash);
    assert.equal(vibe64ConnectedDevelopmentInspection({ status: "ready",
      lines: [`- Default package type: \`${type}\``] }).defaultPackageType, type, `${type} may be declared alone`);
  }
  assert.equal(hashes.size, CONNECTED_PACKAGE_TYPE_VALUES.length, "each declared default is part of the recipe");
  for (const unknown of ["", "NPM", "Composer", "yarn", "gem", "python", "npm custom"]) {
    assert.throws(() => inspect(unknown), { code: "VIBE64_CONNECTED_DEVELOPMENT_INVALID",
      message: /Default package type must be npm, composer, pip, bundler, gomod, cargo, maven, gradle, nuget or custom/u });
  }
  assert.throws(() => vibe64ConnectedDevelopmentInspection({ status: "ready",
    lines: ["- Default package type: `npm`", "- Default package type: `custom`", ...lines] }),
  { code: "VIBE64_CONNECTED_DEVELOPMENT_INVALID" });
});

test("custom scripts use one Stack-declared runner and cannot skip their checks", () => {
  const custom = "- Custom runner with `nodejs` `cpp`: `node`";
  const inspected = vibe64ConnectedDevelopmentInspection({ status: "ready", lines: [lines[0], custom] });
  assert.equal(inspected.status, "ready");
  assert.deepEqual(inspected.customRunner.argv, ["node"]);
  assert.deepEqual(inspected.customRunner.runtimeRequirements, ["nodejs", "cpp"]);
  assert.deepEqual(inspected.steps, []);
  for (const candidate of [[custom], [lines[0], custom, custom],
    [lines[0], custom.replace(": `node`", " when `tooling/custom.mjs` exists: `node`")]]) {
    assert.throws(() => vibe64ConnectedDevelopmentInspection({ status: "ready", lines: candidate }),
      { code: "VIBE64_CONNECTED_DEVELOPMENT_INVALID" });
  }
});

test("connected development rejects missing proof, conditional success, unsafe paths and ambiguous recipes", () => {
  const invalid = candidate => assert.throws(() => vibe64ConnectedDevelopmentInspection({ status: "ready", lines: candidate }),
    { code: "VIBE64_CONNECTED_DEVELOPMENT_INVALID" });
  for (const candidate of [
    [], lines.slice(1), lines.slice(1, 2), [...lines, lines[0]], [lines[0], lines[2], lines[1]],
    [...lines, "- Nothing."], [lines[0], "- arbitrary command"],
    [lines[0], lines[2].replace("`shell`:", "`shell` if `proof` exists:")],
    [lines[0], lines[2].replace("`shell`:", "`shell` when `proof` exists:")],
    [lines[0], lines[2].replace("`sh`", "`/bin/sh`")],
    [lines[0], lines[2].replace("`shell`:", "`shell` in `../other`:")],
    [lines[0], lines[2].replace("`shell`:", "`shell` in `.development`:") + " && ignored"]
  ]) invalid(candidate);
  for (const location of [".", "../sources.json", "/tmp/sources.json", "a/../sources.json", "a\\sources.json", ".git/config", "a/.GIT/config"]) {
    invalid([`- Sources file: \`${location}\``, ...lines.slice(1)]);
  }
  assert.throws(() => vibe64ConnectedDevelopmentInspection({ status: "ready", lines: [lines[0], "", "- Verify `Bad` with `Shell`: `sh` `check.sh`"] }),
    error => error.code === "VIBE64_CONNECTED_DEVELOPMENT_INVALID"
      && error.details.path === "genesis/stack.md#Connected development" && error.details.line === 3);
  // Project commands read the Sources file, so a Default package type does not stand in for it.
  assert.throws(() => vibe64ConnectedDevelopmentInspection({ status: "ready", lines: ["- Default package type: `npm`", ...lines.slice(1)] }),
    error => error.code === "VIBE64_CONNECTED_DEVELOPMENT_INVALID" && /read the Sources file: declare it too/u.test(error.message));
  // A Sources file alone, or with Prepare entries only, is a declaration: Vibe64 proves typed
  // dependencies itself, and preparation asks for a Verify entry where a composition needs one.
  for (const candidate of [lines.slice(0, 1), lines.slice(0, 2)]) {
    const inspected = vibe64ConnectedDevelopmentInspection({ status: "ready", lines: candidate });
    assert.equal(inspected.status, "ready");
    assert.equal(inspected.sourcesFile, ".development/connected-sources.json");
  }
  assert.equal(vibe64ConnectedDevelopmentInspection({}).status, "unconfigured");
  assert.equal(vibe64ConnectedDevelopmentInspection({ status: "ready", lines: ["- Nothing."] }).status, "unconfigured");
  const blocked = vibe64ConnectedDevelopmentInspection({ status: "blocked", diagnostics: [{ code: "STACK_INVALID" }] });
  assert.equal(blocked.status, "blocked");
  assert.equal(blocked.recipeHash, "");
  assert.deepEqual(blocked.diagnostics, [{ code: "STACK_INVALID" }]);
});

test("Genesis transports the connected recipe without executing it or creating local source configuration", async () => {
  await assert.rejects(inspectVibe64ConnectedDevelopment({}), /explicit absolute projectRoot/u);
  await withTemporaryRoot(async projectRoot => {
    await promisify(execFile)("git", ["init", "--initial-branch=main", projectRoot]);
    await initializeGenesisProject({ projectRoot });
    const stack = path.join(projectRoot, "genesis/stack.md");
    await appendFile(stack, `\n## Connected development\n\n${lines.join("\n")}\n`);
    const before = await readFile(stack, "utf8");
    const inspected = await inspectVibe64ConnectedDevelopment({ projectRoot });
    assert.equal(inspected.status, "ready");
    assert.deepEqual(inspected.steps.map(step => step.phase), ["prepare", "verify"]);
    assert.match(inspected.stackHash, /^sha256:[a-f0-9]{64}$/u);
    assert.equal(await readFile(stack, "utf8"), before);
    await assert.rejects(readFile(path.join(projectRoot, inspected.sourcesFile)), { code: "ENOENT" });
    await assert.rejects(readFile(path.join(projectRoot, "vibe64.connections.json")), { code: "ENOENT" });
  });
});

test("connected development step errors describe its own grammar, never Workspace setup conditions", () => {
  const rejection = (line) => {
    try {
      vibe64ConnectedDevelopmentInspection({ status: "ready", lines: [lines[0], line] });
    } catch (error) {
      assert.equal(error.code, "VIBE64_CONNECTED_DEVELOPMENT_INVALID");
      return error.message;
    }
    assert.fail(`accepted: ${line}`);
  };
  const malformedVerify = rejection("- Verify `Check` `sh` `check.sh`");
  assert.match(malformedVerify, /Every Connected development Verify entry must use: - Verify `label` with `runtime` \[in `workdir`\]: `command`/u);
  const malformedRunner = rejection("- Custom runner `node` `run.mjs`");
  assert.match(malformedRunner, /Every Connected development Custom runner entry must use: - Custom runner with/u);
  const unsafeCommand = rejection("- Verify `Check` with `shell`: `../escape.sh`");
  assert.match(unsafeCommand, /Connected development Verify command/u);
  for (const message of [malformedVerify, malformedRunner, unsafeCommand]) {
    assert.doesNotMatch(message, /Workspace setup|when\|if/u);
  }
  assert.match(rejection("- Verify `Check` with `shell` if `ready.txt` exists: `sh` `check.sh`"), /must run unconditionally/u);
});

test("Save entries come after Prepare and Verify, need the Sources file and join the recipe only when declared", () => {
  const save = "- Save `Record release state` with `nodejs`: `node` `tooling/record-release.mjs` `.development/connected-sources.json`";
  const inspected = vibe64ConnectedDevelopmentInspection({ status: "ready", lines: [...lines, save] });
  assert.equal(inspected.status, "ready");
  assert.deepEqual(inspected.saveSteps, [{ label: "Record release state", argv: ["node", "tooling/record-release.mjs", ".development/connected-sources.json"],
    runtimeRequirements: ["nodejs"], workdir: "." }]);
  // Preparation never runs them; Save has their runtimes through the recipe's.
  assert.equal(inspected.steps.length, 2);
  assert.deepEqual(inspected.runtimeRequirements, ["nodejs", "shell"]);
  const without = vibe64ConnectedDevelopmentInspection({ status: "ready", lines });
  assert.deepEqual(without.saveSteps, []);
  assert.notEqual(inspected.recipeHash, without.recipeHash);
  for (const candidate of [
    [lines[0], save, lines[1]],
    [lines[0], save, lines[2]],
    ["- Default package type: `npm`", save],
    [lines[0], save.replace("`nodejs`:", "`nodejs` if `release` exists:")]
  ]) {
    assert.throws(() => vibe64ConnectedDevelopmentInspection({ status: "ready", lines: candidate }), { code: "VIBE64_CONNECTED_DEVELOPMENT_INVALID" });
  }
  // Save entries come last, as the spec says: no entry of any kind follows them. A Custom runner may stand among the
  // Prepare and Verify entries.
  const custom = "- Custom runner with `nodejs`: `node`";
  assert.equal(vibe64ConnectedDevelopmentInspection({ status: "ready", lines: [...lines, custom, save] }).status, "ready");
  for (const candidate of [
    [...lines, save, custom],
    [...lines, save, "- Default package type: `npm`"],
    ["- Default package type: `npm`", save, lines[0]]
  ]) {
    assert.throws(() => vibe64ConnectedDevelopmentInspection({ status: "ready", lines: candidate }), {
      code: "VIBE64_CONNECTED_DEVELOPMENT_INVALID", message: /Save entries come last/u
    }, candidate.at(-1));
  }
});
