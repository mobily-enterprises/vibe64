import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { VIBE64_HELPER_GROUP_NAMES, prepareAgentHelperCommand } from "../../packages/vibe64-terminals/src/server/agentHelperCommand.js";
import { createAgentDatabaseCommandService, prepareAgentDatabaseCommand } from "../../packages/vibe64-terminals/src/server/agentDatabaseCommand.js";
import { silentLogger } from "@jskit-ai/kernel/server/runtime/logger";
import { endChildInput } from "./childInputTestHelpers.js";

// Every group vibe64-helper has, written out so that dropping one fails here. These run their own command beside it
// (vibe64-<group>); the routed ones do not: staging is the Env command asked for staging, training and spec run
// vibe64's, and services runs through the session command. Each has its own test below.
const HELPER_GROUPS = ["preview", "playwright", "env", "database", "github", "pages", "session", "reply", "browser", "plan",
  "passes", "pass", "coverage", "raise-problem", "secret"];
const ROUTED_GROUPS = ["staging", "services", "training", "spec"];

test("this file covers every group vibe64-helper has", () => {
  assert.deepEqual([...HELPER_GROUPS, ...ROUTED_GROUPS].sort(), [...VIBE64_HELPER_GROUP_NAMES].sort());
});

async function fixture(t) {
  const root = await mkdtemp(path.join(tmpdir(), "vibe64 helper's "));
  t.after(() => rm(root, { recursive: true, force: true }));
  assert.deepEqual(await prepareAgentHelperCommand({ env: process.env, wrapperHostDir: root }), { ok: true });
  return { root, helper: path.join(root, "vibe64-helper") };
}

function run(command, args, { env = process.env, cwd, input = Buffer.alloc(0) } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { env, cwd, stdio: ["pipe", "pipe", "pipe"] });
    const stdout = [];
    const stderr = [];
    child.stdout.on("data", (chunk) => stdout.push(chunk));
    child.stderr.on("data", (chunk) => stderr.push(chunk));
    child.once("error", reject);
    child.once("close", (code, signal) => resolve({
      code,
      signal,
      stdout: Buffer.concat(stdout),
      stderr: Buffer.concat(stderr).toString()
    }));
    endChildInput(child, input);
  });
}

test("helper help lists its fixed groups and invalid groups cannot select another executable", async (t) => {
  const { root, helper } = await fixture(t);
  for (const args of [[], ["--help"], ["-h"]]) {
    const result = await run(helper, args);
    assert.equal(result.code, 0, result.stderr);
    for (const group of [...HELPER_GROUPS, ...ROUTED_GROUPS]) {
      assert.match(result.stdout.toString(), new RegExp(`^ {2}${group} +\\S`, "mu"));
    }
  }
  for (const group of ["git", "gh", "session-command", "../preview", "--unknown"]) {
    const result = await run(helper, [group]);
    assert.equal(result.code, 2);
    assert.match(result.stderr, /Unknown Vibe64 helper group/u);
  }
  const missing = await run(helper, ["env", "status"], { env: { ...process.env, PATH: root } });
  assert.equal(missing.code, 127);
  assert.match(missing.stderr, /env is unavailable in this session/u);
  assert.match((await run(helper, ["--help"])).stdout.toString(), / {2}staging +Staging status/u);
  const staging = await run(helper, ["staging", "status"], { env: { ...process.env, PATH: root } });
  assert.equal(staging.code, 127);
  assert.match(staging.stderr, /staging is unavailable in this session/u);
  // services runs through the session command, so without it the group says it is unavailable.
  assert.match((await run(helper, ["--help"])).stdout.toString(), / {2}services +The project's servers/u);
  const services = await run(helper, ["services", "list"], { env: { ...process.env, PATH: root } });
  assert.equal(services.code, 127);
  assert.match(services.stderr, /services is unavailable in this session/u);
});

// 2026-12-01: Need help was replaced by raise-problem. An older session's AI, told of it before, still runs
// `vibe64-helper need-help` or the vibe64-need-help wrapper an older release wrote beside it, which posts to a session
// command route that is gone. Until the release that drops the need_help metadata, both say what replaced it.
test("an older session's need-help, its helper group or its wrapper, says what replaced it and exits 1", async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), "vibe64 helper's "));
  t.after(() => rm(root, { recursive: true, force: true }));
  const wrapper = path.join(root, "vibe64-need-help");
  await writeFile(wrapper, "#!/bin/sh\nprintf '%s\\n' 'Unknown Vibe64 session command route.' >&2\nexit 1\n", { mode: 0o755 });
  assert.deepEqual(await prepareAgentHelperCommand({ env: process.env, wrapperHostDir: root }), { ok: true });
  const helper = path.join(root, "vibe64-helper");
  for (const [command, args] of [[helper, ["need-help", "raise", "The database refuses every connection"]], [helper, ["need-help"]], [wrapper, ["read"]]]) {
    const result = await run(command, args);
    assert.deepEqual({ code: result.code, stderr: result.stderr, stdout: result.stdout.toString() }, {
      code: 1,
      stderr: 'Need help was replaced: run `vibe64-helper raise-problem "<title>" "<details>"`\n',
      stdout: ""
    }, `${path.basename(command)} ${args.join(" ")}`);
  }
  assert.doesNotMatch((await run(helper, ["--help"])).stdout.toString(), /need-help/u);
});

test("the staging group is the session's Env command asked for staging, with every argument kept", async (t) => {
  const { root, helper } = await fixture(t);
  await writeFile(path.join(root, "vibe64-env"), `#!/usr/bin/env node
process.stdout.write(JSON.stringify({ args: process.argv.slice(2), command: require("node:path").basename(process.argv[1]) }));
`, { mode: 0o755 });
  const result = await run(helper, ["staging", "status", "--json"]);
  assert.equal(result.code, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout.toString()), { args: ["staging", "status", "--json"], command: "vibe64-env" });
});

test("helper spec prints Vibe64 contracts and training help points to its content format", async (t) => {
  const { root, helper } = await fixture(t);
  const listed = await run(helper, ["spec"]);
  assert.equal(listed.code, 0, listed.stderr);
  assert.match(listed.stdout.toString(), / {2}preview-identity-command +/u);
  const outputs = await run(helper, ["spec", "outputs"]);
  assert.equal(outputs.code, 0, outputs.stderr);
  assert.match(outputs.stdout.toString(), /^# Outputs/u);
  const unknown = await run(helper, ["spec", "missing"]);
  assert.equal(unknown.code, 2);
  assert.match(unknown.stderr, /Unknown Vibe64 spec: missing/u);
  assert.match((await run(helper, ["--help"])).stdout.toString(), / {2}spec +Exact Vibe64 contracts/u);
  const training = await run(path.join(root, "vibe64"), ["training", "--help"]);
  assert.match(training.stdout.toString(), /Content format: vibe64-helper spec training-content/u);
});

test("every helper group preserves arguments, stdin bytes, environment, cwd and exit status through its existing executable", async (t) => {
  const { root } = await fixture(t);
  const wrapper = `#!/usr/bin/env node
const fs = require("node:fs");
process.stdout.write(fs.readFileSync(0));
process.stderr.write(JSON.stringify({ args: process.argv.slice(2), cwd: process.cwd(), identity: process.env.HELPER_TEST_IDENTITY }));
process.exitCode = 23;
`;
  const input = Buffer.from([0, 1, 10, 13, 128, 255]);
  const args = ["set", "", "space and 'quote'", "$(literal)", "`literal`", "a\nb", "--json"];
  for (const group of HELPER_GROUPS) {
    const existing = path.join(root, `vibe64-${group}`);
    await writeFile(existing, wrapper, { mode: 0o755 });
    await prepareAgentHelperCommand({ env: process.env, wrapperHostDir: root });
    assert.equal(await readFile(existing, "utf8"), wrapper);
    const options = { cwd: root, env: { ...process.env, HELPER_TEST_IDENTITY: "session-1", PATH: `${root}:${process.env.PATH}` }, input };
    const result = await run("vibe64-helper", [group, ...args], options);
    const original = await run(existing, args, options);
    assert.deepEqual(result, original);
    assert.equal(result.code, 23);
    assert.deepEqual(result.stdout, input);
    assert.deepEqual(JSON.parse(result.stderr), { args, cwd: root, identity: "session-1" });
  }
});

test("helper exec preserves process identity and direct signal cancellation", { timeout: 5000 }, async (t) => {
  const { root, helper } = await fixture(t);
  await writeFile(path.join(root, "vibe64-preview"), `#!/usr/bin/env node
process.stdout.write(String(process.pid));
setInterval(() => {}, 1000);
`, { mode: 0o755 });
  const child = spawn(helper, ["preview", "status"], { stdio: ["ignore", "pipe", "pipe"] });
  t.after(() => {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill("SIGKILL");
    }
  });
  const closed = once(child, "close");
  const [output] = await once(child.stdout, "data");
  assert.equal(Number(output.toString()), child.pid);
  child.kill("SIGTERM");
  const [code, signal] = await closed;
  assert.equal(code, null);
  assert.equal(signal, "SIGTERM");
});

test("helper and individual database commands use the same authenticated session socket", async (t) => {
  const { root, helper } = await fixture(t);
  const calls = [];
  const databaseTools = {
    async refreshSchema(input) { calls.push(input); return { ok: true, schema: { tables: [] } }; }
  };
  const command = createAgentDatabaseCommandService({ logger: silentLogger, project: {
    async readCurrentProject() { return { slug: "demo", projectRoot: root }; },
    async runInProjectContext(slug, operation) { assert.equal(slug, "demo"); return operation(); }
  }, readDatabaseTools: () => databaseTools });
  // The session's command service closes in the finally, before the after hooks remove the test's folder
  // (node:test runs after hooks in the order they were added).
  try {
    const prepared = await prepareAgentDatabaseCommand({ commandService: command, sessionId: "helper-session", wrapperHostDir: root });
    const env = { ...process.env, ...prepared.env };
    for (const [executable, args] of [[helper, ["database", "refresh", "--json"]], [prepared.hostWrapperPath, ["refresh", "--json"]]]) {
      const result = await run(executable, args, { env });
      assert.equal(result.code, 0, result.stderr);
      assert.equal(JSON.parse(result.stdout).tableCount, 0);
      const denied = await run(executable, args, { env: { ...env, VIBE64_AGENT_DATABASE_COMMAND_TOKEN: "wrong-token" } });
      assert.equal(denied.code, 1);
    }
    assert.equal(calls.length, 2);
    assert.ok(calls.every((input) => input.sessionId === "helper-session"));
    const help = await run(helper, ["database", "--help"], { env });
    assert.equal(help.code, 0, help.stderr);
    assert.match(help.stdout.toString(), /vibe64-helper database erd apply/u);
  } finally {
    await command.closeAllForSession("helper-session");
  }
});
