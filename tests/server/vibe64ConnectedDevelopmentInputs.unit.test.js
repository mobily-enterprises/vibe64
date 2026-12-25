import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { lstat, mkdir, readFile, symlink, writeFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { configureVibe64Host } from "@local/vibe64-execution/server";
import { inspectConnectedDevelopmentInputs, inspectConnectedWorkspaceSetup, materializeConnectedDevelopmentInputs } from "../../packages/vibe64-project/src/server/connectedDevelopment.js";
import { materializeProjectEnvironmentFiles, projectEnvironmentFilesAreCurrent } from "../../packages/vibe64-project/src/server/projectEnvironmentFiles.js";
import { CONNECTED_PACKAGE_TYPE_VALUES } from "../../packages/vibe64-genesis/src/shared/connectedPackageTypes.js";
import { sourceMetadata, sourcePath, withTemporaryRoot } from "./vibe64TestHelpers.js";

const exec = promisify(execFile);

// A session with its own copy of one connected repository, beside its source.
async function fixture(target, name = "task") {
  const root = sourcePath(target, name);
  const copyRoot = path.join(path.dirname(root), "connected", "library");
  await mkdir(root, { recursive: true });
  await mkdir(copyRoot, { recursive: true });
  await exec("git", ["init", "--initial-branch=main", root]);
  const connection = { name: "Library", repository: "https://github.com/example/library", relationship: "dependency" };
  await writeFile(path.join(root, "vibe64.connections.json"), JSON.stringify({ repositories: [connection] }));
  const copy = { repository: "example/library", branch: "main", path: copyRoot, baseCommit: "a".repeat(40), canonicalCommit: "a".repeat(40) };
  const session = { sessionId: name, metadata: { ...sourceMetadata(target, name), connected_copies: JSON.stringify({ library: copy }) } };
  return { root, copyRoot, connection, session,
    input: { session,
      inspection: { status: "ready", defaultPackageType: "npm", recipeHash: "test-recipe", sourcesFile: ".development/connected.json", saveSteps: [] } }
  };
}

test("connected source inputs are session-specific, ignored, repeatable and point at the session's own copies", async (t) => {
  configureVibe64Host({ sharedGroupAccess: true });
  t.after(() => configureVibe64Host(null));
  await withTemporaryRoot(async target => {
    const first = await fixture(target, "task-a");
    const second = await fixture(target, "task-b");
    const environmentInput = { sourceRoot: first.root, files: [{ format: "dotenv", path: ".env" }], environment: { TEST: "value" } };
    await materializeProjectEnvironmentFiles(environmentInput);
    await materializeConnectedDevelopmentInputs(first.input);
    await materializeConnectedDevelopmentInputs(second.input);
    const mapPath = path.join(first.root, first.input.inspection.sourcesFile);
    const before = await lstat(mapPath, { bigint: true });
    const mapped = JSON.parse(await readFile(mapPath, "utf8"));
    assert.deepEqual(mapped, { schema: "vibe64.connected-sources.v2", sessionId: "task-a", repositories: [{
      name: "Library", repository: "https://github.com/example/library", relationship: "dependency", type: "npm",
      sourceRoot: first.copyRoot
    }] });
    assert.deepEqual(await materializeConnectedDevelopmentInputs(first.input), {
      sourcesFile: ".development/connected.json", recipeHash: "test-recipe", status: "inputs-prepared", lines: []
    });
    assert.equal((await lstat(mapPath, { bigint: true })).ctimeNs, before.ctimeNs);
    assert.equal(Number(before.mode) & 0o777, 0o660);
    await materializeProjectEnvironmentFiles(environmentInput);
    assert.equal(await projectEnvironmentFilesAreCurrent(environmentInput), true);
    const ignored = [".env", ".development/connected.json", ".development/.vibe64-write-123.tmp"];
    const checked = await exec("git", ["check-ignore", "--", ...ignored], { cwd: first.root });
    assert.deepEqual(checked.stdout.trim().split("\n"), ignored);
    const visible = await exec("git", ["ls-files", "--others", "--exclude-standard"], { cwd: first.root });
    assert.equal(visible.stdout.trim(), "vibe64.connections.json");
    assert.deepEqual(JSON.parse(await readFile(path.join(first.root, "vibe64.connections.json"), "utf8")), {
      repositories: [{ name: "Library", repository: "https://github.com/example/library", relationship: "dependency" }]
    });

    // A project-owned consumer can use the selected source directly. This is an
    // input-file proof, not yet production Stack-runner integration.
    await writeFile(path.join(first.copyRoot, "value.txt"), "first revision");
    await writeFile(path.join(second.copyRoot, "value.txt"), "other task");
    const consumer = "const fs=require('fs'),p=require('path');const m=JSON.parse(fs.readFileSync(process.argv[1]));process.stdout.write(fs.readFileSync(p.join(m.repositories[0].sourceRoot,'value.txt')));";
    const consume = source => exec(process.execPath, ["-e", consumer, path.join(source.root, source.input.inspection.sourcesFile)]);
    assert.equal((await consume(first)).stdout, "first revision");
    await writeFile(path.join(first.copyRoot, "value.txt"), "changed source");
    assert.equal((await consume(first)).stdout, "changed source");
    assert.equal((await consume(second)).stdout, "other task");
  });
});

test("connected source projection refuses tracked, authored, linked and foreign-session destinations", async () => {
  // Each kind gets its own refusal, whose message tells the person what to change.
  const expectedCode = {
    tracked: "vibe64_connected_source_file_tracked",
    authored: "vibe64_connected_source_file_owned",
    "file-link": "vibe64_connected_source_file_symlink",
    "parent-link": "vibe64_connected_source_file_symlink",
    "foreign-session": "vibe64_connected_source_file_owned"
  };
  await withTemporaryRoot(async target => {
    for (const kind of Object.keys(expectedCode)) {
      const fixtureData = await fixture(target, kind);
      const { root, input } = fixtureData;
      const destination = path.join(root, input.inspection.sourcesFile);
      const external = path.join(target, `outside-${kind}`);
      await mkdir(external);
      await writeFile(path.join(external, "connected.json"), "untouched outside");
      if (kind === "parent-link") {
        await symlink(external, path.dirname(destination));
      } else {
        await mkdir(path.dirname(destination));
        if (kind === "file-link") await symlink(path.join(external, "connected.json"), destination);
        else await writeFile(destination, kind === "foreign-session"
          ? JSON.stringify({ schema: "vibe64.connected-sources.v2", sessionId: "someone-else" }) : "authored file");
      }
      if (kind === "tracked") await exec("git", ["add", "--", input.inspection.sourcesFile], { cwd: root });
      const before = await readFile(destination, "utf8");
      const refused = await materializeConnectedDevelopmentInputs(input).then(() => null, error => error);
      assert.equal(refused?.code, expectedCode[kind], kind);
      assert.equal(await readFile(destination, "utf8"), before);
      assert.equal(await readFile(path.join(external, "connected.json"), "utf8"), "untouched outside");
    }
  });
});

test("source map resolves the Stack package default and preserves per-repository overrides", async () => {
  await withTemporaryRoot(async target => {
    const { root, copyRoot, input } = await fixture(target);
    const connectionFile = path.join(root, "vibe64.connections.json");
    const configuration = JSON.parse(await readFile(connectionFile, "utf8"));
    const noDefault = { ...input, inspection: { ...input.inspection, defaultPackageType: "" } };
    await assert.rejects(materializeConnectedDevelopmentInputs(noDefault),
      { code: "vibe64_connected_package_type_required" });
    await materializeConnectedDevelopmentInputs(input);
    const mapFile = path.join(root, input.inspection.sourcesFile);
    assert.equal(JSON.parse(await readFile(mapFile, "utf8")).repositories[0].type, "npm");
    configuration.repositories[0].type = "custom";
    configuration.repositories[0].script = "tooling/custom.mjs";
    await mkdir(path.join(root, "tooling"));
    await writeFile(path.join(root, "tooling/custom.mjs"), "// Custom connection fixture.\n");
    await writeFile(connectionFile, JSON.stringify(configuration));
    await assert.rejects(inspectConnectedDevelopmentInputs(input),
      { code: "vibe64_connected_source_map_stale" });
    await materializeConnectedDevelopmentInputs(noDefault);
    assert.equal(JSON.parse(await readFile(mapFile, "utf8")).repositories[0].type, "custom");
    assert.deepEqual(JSON.parse(await readFile(connectionFile, "utf8")), configuration);
    const inspect = customRunner => inspectConnectedWorkspaceSetup({ session: input.session,
      setup: { status: "ready", recipeHash: "ordinary", diagnostics: [], steps: [] },
      inspection: { ...noDefault.inspection, steps: [], customRunner } });
    const missingRunner = await inspect(null);
    assert.equal(missingRunner.status, "blocked");
    assert.equal(missingRunner.diagnostics.at(-1).code, "vibe64_connected_custom_runner_required");
    const runner = { label: "Custom source", argv: ["node"], runtimeRequirements: ["nodejs"], workdir: "." };
    const ready = await inspect(runner);
    assert.equal(ready.status, "ready");
    assert.deepEqual(ready.steps.map(step => step.phase), ["prepare", "verify"]);
    assert.deepEqual(ready.steps[0].argv, ["node", path.join(root, "tooling/custom.mjs"),
      "--phase", "prepare", "--source-root", copyRoot,
      "--project-root", root, "--sources-file", mapFile, "--repository", configuration.repositories[0].repository]);
    const external = path.join(target, "external-handler.mjs");
    await writeFile(external, "throw new Error('must not execute');\n");
    await symlink(external, path.join(root, "tooling/linked.mjs"));
    configuration.repositories[0].script = "tooling/linked.mjs";
    await writeFile(connectionFile, JSON.stringify(configuration));
    await materializeConnectedDevelopmentInputs(noDefault);
    assert.equal((await inspect(runner)).status, "blocked", "a script cannot escape the consuming project through a link");
  });
});

test("connected input inspection never creates or repairs a missing or changed source map", async () => {
  await withTemporaryRoot(async target => {
    const { root, input } = await fixture(target);
    const destination = path.join(root, input.inspection.sourcesFile);
    const excludes = path.join(root, ".git/info/exclude");
    const originalExcludes = await readFile(excludes, "utf8");
    await assert.rejects(inspectConnectedDevelopmentInputs(input), { code: "vibe64_connected_source_map_stale" });
    await assert.rejects(lstat(destination), { code: "ENOENT" });
    assert.equal(await readFile(excludes, "utf8"), originalExcludes);

    await materializeConnectedDevelopmentInputs(input);
    const before = await lstat(destination, { bigint: true });
    assert.equal((await inspectConnectedDevelopmentInputs(input)).status, "inputs-prepared");
    assert.equal((await lstat(destination, { bigint: true })).ctimeNs, before.ctimeNs);
    const mapped = JSON.parse(await readFile(destination, "utf8"));
    mapped.repositories[0].sourceRoot = root;
    const changed = JSON.stringify(mapped);
    await writeFile(destination, changed);
    await assert.rejects(inspectConnectedDevelopmentInputs(input), { code: "vibe64_connected_source_map_stale" });
    assert.equal(await readFile(destination, "utf8"), changed, "inspection never accepts or silently repairs a changed path");
  });
});

test("connected inputs require a declared recipe and this session's own copy; removal from the list keeps the copy's work", async () => {
  await withTemporaryRoot(async target => {
    const { root, copyRoot, input } = await fixture(target);
    await assert.rejects(materializeConnectedDevelopmentInputs({ ...input, inspection: { status: "blocked" } }),
      { code: "vibe64_connected_development_required" });
    // With no Connected development section, a connection is still prepared when it names its own type.
    await assert.rejects(materializeConnectedDevelopmentInputs({ ...input, inspection: { status: "unconfigured" } }),
      { code: "vibe64_connected_package_type_required" });
    const uncopied = { ...input, session: { ...input.session, metadata: { ...input.session.metadata, connected_copies: "" } } };
    await assert.rejects(materializeConnectedDevelopmentInputs(uncopied), { code: "vibe64_connected_copy_missing" });
    await materializeConnectedDevelopmentInputs(input);
    const destination = path.join(root, input.inspection.sourcesFile);
    const before = await readFile(destination, "utf8");
    await assert.rejects(materializeConnectedDevelopmentInputs({ ...input, runCommand: async () => ({ ok: false }) }),
      { code: "vibe64_connected_source_file_git_unavailable" });
    assert.equal(await readFile(destination, "utf8"), before);
    await writeFile(path.join(copyRoot, "unfinished.txt"), "keep my work");
    await writeFile(path.join(root, "vibe64.connections.json"), JSON.stringify({ repositories: [] }));
    await materializeConnectedDevelopmentInputs(input);
    assert.deepEqual(JSON.parse(await readFile(destination, "utf8")).repositories, []);
    assert.equal(await readFile(path.join(copyRoot, "unfinished.txt"), "utf8"), "keep my work");
  });
});

test("workspace readiness includes both recipes and the exact session source selection", async () => {
  await withTemporaryRoot(async target => {
    const first = await fixture(target, "ready-a");
    const second = await fixture(target, "ready-b");
    const setup = { status: "ready", recipeHash: "ordinary-setup", diagnostics: [],
      steps: [{ label: "Ordinary setup", argv: ["npm", "ci"], runtimeRequirements: ["nodejs"], workdir: "." }] };
    const inspect = (task, changes = {}) => inspectConnectedWorkspaceSetup({ session: task.session, setup,
      inspection: { ...task.input.inspection, steps: [
        { label: "Verify connected source", phase: "verify", argv: ["node", "verify.mjs"], runtimeRequirements: ["nodejs"], workdir: "." }
      ], ...changes } });
    assert.equal((await inspect(first)).status, "blocked", "an unprepared map cannot reuse ordinary setup readiness");
    await materializeConnectedDevelopmentInputs(first.input);
    await materializeConnectedDevelopmentInputs(second.input);
    const ready = await inspect(first);
    assert.equal(ready.status, "ready");
    // Vibe64's own steps for the typed dependency come after the project's: put in effect after its
    // Prepare steps (an install would undo it), proved after its Verify steps.
    assert.deepEqual(ready.steps.map(step => step.label), ["Ordinary setup", "Put connected Library in effect (npm)",
      "Verify connected source", "Check connected Library is in effect (npm)"]);
    assert.deepEqual(ready.runtimeRequirements, ["git", "nodejs"]);
    assert.equal(ready.connectedDevelopment.adapters, true);
    assert.notEqual(ready.recipeHash, setup.recipeHash);
    assert.notEqual(ready.recipeHash, (await inspect(second)).recipeHash, "another task's successful preparation is not interchangeable");
    assert.notEqual(ready.recipeHash, (await inspect(first, { recipeHash: "changed-treatment" })).recipeHash);
    const inputs = await inspectConnectedDevelopmentInputs(first.input);
    assert.equal(inputs.inputsHash, ready.connectedDevelopment.inputsHash);
    assert.deepEqual(inputs.sourceRoots, [first.copyRoot]);

    await writeFile(path.join(first.root, "vibe64.connections.json"), JSON.stringify({ repositories: [
      { ...first.connection, name: "Renamed library" }
    ] }));
    assert.equal((await inspect(first)).status, "blocked", "Settings changes invalidate the old projection");
    await materializeConnectedDevelopmentInputs(first.input);
    assert.notEqual((await inspect(first)).recipeHash, ready.recipeHash);
  });
});

test("each typed dependency is kept in effect after every Prepare step but the last, Workspace setup's and the connected ones, put in effect after the last and proved after the Verify steps", async () => {
  await withTemporaryRoot(async target => {
    const { input } = await fixture(target);
    await materializeConnectedDevelopmentInputs(input);
    const step = (label, phase) => ({ label, ...(phase ? { phase } : {}), argv: ["sh", `${label}.sh`], runtimeRequirements: ["shell"], workdir: "." });
    const setup = { status: "ready", recipeHash: "ordinary", diagnostics: [], steps: [step("Install dependencies"), step("Prepare database")] };
    const adapted = await inspectConnectedWorkspaceSetup({ session: input.session, setup,
      inspection: { ...input.inspection, steps: [step("Compose", "prepare"), step("Verify", "verify")], customRunner: null } });
    assert.equal(adapted.status, "ready", JSON.stringify(adapted.diagnostics));
    const keep = "Keep connected Library in effect (npm)";
    assert.deepEqual(adapted.steps.map(entry => entry.label), ["Install dependencies", keep, "Prepare database", keep,
      "Compose", "Put connected Library in effect (npm)", "Verify", "Check connected Library is in effect (npm)"]);
    assert.deepEqual(adapted.steps.filter(entry => entry.connectedAdapter).map(entry => entry.argv[2]), ["keep", "keep", "apply", "proof"]);
  });
});

test("every non-custom dependency type gets Vibe64's own steps and no project command; a composition keeps its Verify", async () => {
  await withTemporaryRoot(async target => {
    const { root, connection, input } = await fixture(target);
    const mapFile = path.join(root, input.inspection.sourcesFile);
    const setup = { status: "ready", recipeHash: "ordinary", diagnostics: [], steps: [] };
    const verify = { label: "Verify connected source", phase: "verify", argv: ["sh", "verify.sh"],
      runtimeRequirements: ["shell"], workdir: "." };
    const connections = path.join(root, "vibe64.connections.json");
    for (const type of CONNECTED_PACKAGE_TYPE_VALUES.filter(value => value !== "custom")) {
      await writeFile(connections, JSON.stringify({ repositories: [connection] }));
      const typed = { ...input, inspection: { ...input.inspection, defaultPackageType: type } };
      await materializeConnectedDevelopmentInputs(typed);
      assert.equal(JSON.parse(await readFile(mapFile, "utf8")).repositories[0].type, type);
      const adapted = await inspectConnectedWorkspaceSetup({ session: input.session, setup,
        inspection: { ...typed.inspection, steps: [], customRunner: null } });
      assert.equal(adapted.status, "ready", `${type} needs no project Verify: ${JSON.stringify(adapted.diagnostics)}`);
      assert.deepEqual(adapted.steps.map(step => [step.phase, step.connectedAdapter]), [
        ["prepare", { action: "apply", type, repository: connection.repository }],
        ["verify", { action: "proof", type, repository: connection.repository }]
      ]);
      assert.deepEqual(adapted.steps.map(step => step.argv), [
        ["vibe64-connected", type, "apply", connection.repository], ["vibe64-connected", type, "proof", connection.repository]
      ], "the steps name the adapter, never a project command");

      await writeFile(connections, JSON.stringify({ repositories: [{ ...connection, relationship: "composition" }] }));
      await materializeConnectedDevelopmentInputs(typed);
      const unverified = await inspectConnectedWorkspaceSetup({ session: input.session, setup,
        inspection: { ...typed.inspection, steps: [], customRunner: null } });
      assert.equal(unverified.status, "blocked");
      assert.deepEqual(unverified.diagnostics.at(-1), { code: "vibe64_connected_verification_required",
        message: `Declare a Verify command for the connected ${type} composition.` });
      const verified = await inspectConnectedWorkspaceSetup({ session: input.session, setup,
        inspection: { ...typed.inspection, steps: [verify], customRunner: null } });
      assert.equal(verified.status, "ready");
      assert.deepEqual(verified.steps, [verify], `a ${type} composition is the project's own treatment`);
    }
    await writeFile(connections, JSON.stringify({ repositories: [connection] }));
    const connectionFile = connections;
    const configuration = JSON.parse(await readFile(connectionFile, "utf8"));
    configuration.repositories[0].type = "pip";
    configuration.repositories[0].script = "tooling/prepare.py";
    await writeFile(connectionFile, JSON.stringify(configuration));
    await assert.rejects(materializeConnectedDevelopmentInputs(input), { code: "vibe64_connections_invalid" });
  });
});

test("a custom connection whose script is a folder blocks setup with its own diagnostic, and an unprepared source map says to prepare", async () => {
  await withTemporaryRoot(async target => {
    const { root, connection, input, session } = await fixture(target);
    await mkdir(path.join(root, "tooling", "custom-script"), { recursive: true });
    await writeFile(path.join(root, "vibe64.connections.json"), JSON.stringify({
      repositories: [{ ...connection, type: "custom", script: "tooling/custom-script" }]
    }));
    const runner = { label: "Custom source", argv: ["node"], runtimeRequirements: ["nodejs"], workdir: "." };
    const inspect = () => inspectConnectedWorkspaceSetup({ session,
      setup: { status: "ready", recipeHash: "ordinary", diagnostics: [], steps: [] },
      inspection: { ...input.inspection, steps: [], customRunner: runner } });

    const unprepared = await inspect();
    assert.equal(unprepared.status, "blocked");
    assert.equal(unprepared.diagnostics.at(-1).code, "vibe64_connected_inputs_required");
    assert.equal(unprepared.diagnostics.at(-1).message, "Prepare this session's connected repositories for its current list.");

    await materializeConnectedDevelopmentInputs({ ...input, inspection: { ...input.inspection, defaultPackageType: "" } });
    const blocked = await inspect();
    assert.equal(blocked.status, "blocked");
    assert.deepEqual(blocked.steps, []);
    assert.equal(blocked.diagnostics.at(-1).code, "vibe64_connected_custom_script_not_file");
    assert.equal(blocked.diagnostics.at(-1).message, "Custom connection script must be a project file: tooling/custom-script.");
  });
});

// A script the connection list names but the project does not hold read as the filesystem's own words, with the
// session's absolute path in them.
test("a custom connection whose script is not in the project blocks setup, naming the script and what to do", async () => {
  await withTemporaryRoot(async target => {
    const { root, connection, input, session } = await fixture(target);
    await writeFile(path.join(root, "vibe64.connections.json"), JSON.stringify({
      repositories: [{ ...connection, type: "custom", script: "scripts/connect.sh" }]
    }));
    const runner = { label: "Custom source", argv: ["node"], runtimeRequirements: ["nodejs"], workdir: "." };
    await materializeConnectedDevelopmentInputs({ ...input, inspection: { ...input.inspection, defaultPackageType: "" } });
    const blocked = await inspectConnectedWorkspaceSetup({ session,
      setup: { status: "ready", recipeHash: "ordinary", diagnostics: [], steps: [] },
      inspection: { ...input.inspection, steps: [], customRunner: runner } });
    assert.equal(blocked.status, "blocked");
    assert.equal(blocked.diagnostics.at(-1).code, "vibe64_connected_custom_script_missing");
    assert.equal(blocked.diagnostics.at(-1).message,
      "Custom connection script scripts/connect.sh does not exist in the project. Add it, or choose another script.");
    assert.doesNotMatch(JSON.stringify(blocked.diagnostics), /ENOENT|lstat/u);
  });
});
