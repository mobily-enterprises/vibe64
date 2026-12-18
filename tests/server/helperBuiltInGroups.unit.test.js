import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { silentLogger } from "@jskit-ai/kernel/server/runtime/logger";

import { REFUSED_EXIT, createBrowserCommandGroup } from "../../packages/vibe64-browser-loan/src/server/browserCommandGroup.js";
import { prepareAgentHelperCommand } from "../../packages/vibe64-terminals/src/server/agentHelperCommand.js";
import { prepareAgentSessionCommand } from "../../packages/vibe64-terminals/src/server/agentSessionCommand.js";
import { assertHelperCommandGroups } from "../../packages/vibe64-terminals/src/server/helperCommandGroups.js";
import { createServiceCommandServices } from "../../packages/vibe64-terminals/src/server/serviceCommandServices.js";
import { createServiceHostSlots } from "../../packages/vibe64-terminals/src/server/serviceHostSlots.js";
import { createServiceState } from "../../packages/vibe64-terminals/src/server/serviceState.js";

// Another package runs one of vibe64-helper's own groups (vibe64.browser-loan runs browser) by registering it with
// Terminals once the terminals service exists. Until it does, the group is listed but unavailable in the session;
// once it does, the session control serves it as it serves services, and a host's group never takes its name.

const BROWSER_LINE = "  browser      Use the browser the person lent to this session (only while it is lent)\n";

function run(command, args, { env, cwd }) {
  const child = spawn(command, args, { cwd, env, stdio: ["ignore", "pipe", "pipe"] });
  const stdout = [];
  const stderr = [];
  child.stdout.on("data", (chunk) => stdout.push(chunk));
  child.stderr.on("data", (chunk) => stderr.push(chunk));
  return new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("close", (code) => resolve({ code, stdout: Buffer.concat(stdout).toString(), stderr: Buffer.concat(stderr).toString() }));
  });
}

/** The browser group as vibe64.browser-loan makes it, with no loan: a call that reached the browser fails the test. */
function browserGroup() {
  return createBrowserCommandGroup({
    browserLoan: { current: () => null },
    relay: { send: async () => assert.fail("nothing reaches the browser without a loan") }
  });
}

/**
 * A session's agent commands, from the terminals' command services as the terminals service composes them; `prepare`
 * writes them as an engine does when the session's AI starts.
 * @param {import("node:test").TestContext} t
 */
async function fixture(t) {
  const cleanups = [];
  t.after(async () => {
    for (const cleanup of cleanups.reverse()) await cleanup();
  });
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), "vibe64-built-in-groups-")));
  cleanups.push(() => rm(root, { force: true, recursive: true }));
  // The editor's TMPDIR, a short folder of its own under /tmp, which holds the session's sockets.
  const editorTemp = await realpath(await mkdtemp("/tmp/v64-bg-"));
  cleanups.push(() => rm(editorTemp, { force: true, recursive: true }));
  const previousTmpdir = process.env.TMPDIR;
  process.env.TMPDIR = editorTemp;
  cleanups.push(() => {
    if (previousTmpdir === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = previousTmpdir;
  });
  const sessionId = "session-1";
  const sourceRoot = path.join(root, "sessions", "active", sessionId, "source");
  const wrapperHostDir = path.join(root, "wrappers");
  await mkdir(sourceRoot, { recursive: true });
  const descriptor = {
    metadata: { source_kind: "session_clone", source_path: sourceRoot, source_path_authority: "managed_session_source" },
    sessionId
  };
  const store = {
    async readSessionSourceDescriptor() { return descriptor; },
    async readMetadataValue() { return ""; }
  };
  const state = createServiceState({ readClaudeAccountStatus: async () => ({ loggedIn: false }) });
  const hostSlots = createServiceHostSlots({ state });
  const { agentSessionCommand: service } = createServiceCommandServices({
    env: {},
    inspectAssistantAccess: async () => ({}),
    logger: silentLogger,
    stagingEnvironmentProvider: {},
    project: {
      createSessionStore: async () => store,
      async readCurrentProject() { return { slug: "shop", projectRoot: path.join(root, "project") }; },
      runInProjectContext: (_slug, operation) => operation()
    },
    projectServices: { assertOpen() {}, ensure: async () => ({}) },
    publishAgentSessionChanged: async () => {},
    publishSessionChanged: { outputTarget: async () => {} },
    recordWorkflowOutcome: async () => ({}),
    runCodexGitGatewayCommand: async () => ({}),
    savedEnvValueLinks: {},
    sendAgentMessage: async () => ({}),
    sessionAccess: {},
    state,
    workspacePreparation: {}
  });
  cleanups.push(() => service.closeAllForSession(sessionId));
  await service.bindSession(sessionId, { wrapperHostDir });
  async function prepare() {
    const prepared = await prepareAgentSessionCommand({ commandService: service, sessionId, wrapperHostDir });
    assert.equal(prepared.ok, true);
    assert.deepEqual(await prepareAgentHelperCommand({ env: process.env, wrapperHostDir, sessionGroups: service.helperGroups }), { ok: true });
    const env = { ...process.env, ...prepared.env, PATH: [wrapperHostDir, process.env.PATH].join(path.delimiter) };
    return (args) => run(path.join(wrapperHostDir, "vibe64-helper"), args, { cwd: sourceRoot, env });
  }
  return { hostSlots, prepare, service };
}

test("a registered built-in group is listed once, prints its own help and runs through the session control's group route", async (t) => {
  const f = await fixture(t);
  // Before the package registers it, vibe64-helper lists browser and says it is unavailable here.
  const before = await f.prepare();
  const unavailable = await before(["browser", "status"]);
  assert.deepEqual([unavailable.code, unavailable.stderr], [127, "Vibe64 helper browser is unavailable in this session.\n"]);

  // The package registers it after the terminals service was made, as its feature's setup does.
  f.hostSlots.registerBuiltInHelperCommandGroup(browserGroup());
  // passes is served by the session command itself, as services is.
  assert.deepEqual(f.service.helperGroups.map(({ name }) => name), ["services", "passes", "browser"]);
  const helper = await f.prepare();
  const listed = await helper(["--help"]);
  assert.equal(listed.code, 0, listed.stderr);
  assert.equal(listed.stdout.split(BROWSER_LINE).length, 2, listed.stdout);
  const help = await helper(["browser", "--help"]);
  assert.equal(help.code, 0, help.stderr);
  assert.match(help.stdout, /^Usage: vibe64-helper browser \[--timeout <seconds>\] <command>/u);
  // Through the group route to the group's run, whose refusal and status reach the caller.
  const status = await helper(["browser", "status"]);
  assert.equal(status.code, REFUSED_EXIT, status.stderr);
  assert.match(status.stderr, /^No browser is lent to this session/u);
});

test("only one of vibe64-helper's own names registers, once, and a host's group never takes it", () => {
  const state = createServiceState({ readClaudeAccountStatus: async () => ({ loggedIn: false }) });
  const { registerBuiltInHelperCommandGroup } = createServiceHostSlots({ state });
  const group = browserGroup();
  assert.throws(() => registerBuiltInHelperCommandGroup({ ...group, name: "inventory" }),
    { name: "TypeError", message: "A built-in helper command group takes one of vibe64-helper's own names: \"inventory\" is not one." });
  assert.throws(() => registerBuiltInHelperCommandGroup({ ...group, name: "services" }), /own services group is registered already/u);
  assert.throws(() => registerBuiltInHelperCommandGroup({ ...group, run: undefined }), /own browser group needs run\(\)/u);
  registerBuiltInHelperCommandGroup(group);
  assert.throws(() => registerBuiltInHelperCommandGroup(group), /own browser group is registered already/u);
  assert.deepEqual(state.slots.builtInHelperCommandGroups, [group]);
  assert.throws(() => assertHelperCommandGroups([{ ...group, name: "browser" }]),
    { name: "TypeError", message: "A host helper command group cannot replace vibe64-helper's own browser group: choose another name." });
});
