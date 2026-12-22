import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { vibe64HostContextRegistry } from "@local/vibe64-genesis/server";
import { runAgentSpecCli } from "../../server/lib/agentSpecCli.js";
import {
  TEST_MACHINE_CHECKS_INSTRUCTION,
  VIBE64_OPTIONAL_SESSION_CAPABILITIES,
  vibe64Driver
} from "../../packages/vibe64-genesis/src/server/promptContext.js";
import { codexAppServerRuntimeBaseDir } from "../../packages/vibe64-runtime/src/server/agentProviderRuntimePaths.js";
import {
  PARALLEL_WORK_CHECKS,
  PLAN_ITEMS_TOGETHER,
  WORK_IN_PARALLEL_LINE
} from "../../packages/vibe64-runtime/src/shared/assistantFinishing.js";
import { createCodexSessionProviderHost } from "../../packages/vibe64-terminals/src/server/codexSessionProviderHost.js";
import { readTestMachineChecks, withTestMachineChecks } from "../../packages/vibe64-terminals/src/server/sessionGuidanceInput.js";

// 22 Dec 2026: a workspace's machine of 8 CPUs sat at load 7.3 under a Master pass while its test machine idled at
// load 2, because the pass's helper agents ran `npm test -- <file>` in their own shells: only Vibe64's own plan item
// checks and whole runs went through the host's check. The owner's rule: while a test machine takes the workspace's
// checks, the AI and every helper agent it starts run each check through `vibe64-helper check`; where none does,
// nothing changes. Claude's and OpenCode's chats are tested beside their engines' other guidance
// (claudeStreamJson.unit.test.js, opencodeTerminal.unit.test.js).

const MANAGED = { managedDatabaseRefresh: true, managedEnvironment: true, managedGit: true, managedPreview: true };
const sessionContext = (conversationKind, extra = {}) => ({ scope: "session", conversationKind, session: { ...MANAGED, ...extra } });
/** A host's check runner whose runsBrowserChecks() answers as `answer` does. */
const checkRunner = (answer) => ({ runNamedFiles: async () => ({}), runWhole: async () => ({}), runsBrowserChecks: answer });

test("main and temporary chats are told to run every check on a test machine only while the host says one takes them", () => {
  assert.ok(VIBE64_OPTIONAL_SESSION_CAPABILITIES.includes("checksOnTestMachines"));
  for (const kind of ["main", "temporary"]) {
    assert.ok(vibe64Driver(sessionContext(kind, { checksOnTestMachines: true })).includes(TEST_MACHINE_CHECKS_INSTRUCTION), kind);
    for (const without of [sessionContext(kind), sessionContext(kind, { checksOnTestMachines: false })]) {
      assert.doesNotMatch(vibe64Driver(without), /Checks on test machines|vibe64-helper check --/u, kind);
    }
  }
  // Guidance an engine registered before the capability existed stays valid: absent is false.
  assert.equal(vibe64Driver(sessionContext("main")), vibe64Driver(sessionContext("main", { checksOnTestMachines: false })));
  assert.throws(() => vibe64Driver(sessionContext("main", { checksOnTestMachines: "yes" })), /checksOnTestMachines must be boolean/u);
  for (const part of [
    /^Checks on test machines: /u,
    /neither you nor any helper agent you start runs a test, lint, build or other check on this workspace's own machine/u,
    /`vibe64-helper check -- <command>`, the command as the Stack's Verification declares it/u,
    /a check of named files as `vibe64-helper check -- <command> -- <file>\.\.\.`/u,
    /run only reads, edits, Git and quick commands that check nothing/u,
    /in the brief of every helper agent you start/u
  ]) assert.match(TEST_MACHINE_CHECKS_INSTRUCTION, part);
});

test("the host's answer is asked of its check runner each time, and only a true answer adds the rule", async () => {
  let asked = 0;
  const machines = checkRunner(async () => { asked += 1; return true; });
  assert.equal(await readTestMachineChecks(machines), true);
  assert.equal(await readTestMachineChecks(machines), true);
  assert.equal(asked, 2, "a workspace's test machines come and go, so no answer is kept");
  const { runsBrowserChecks: _none, ...silent } = checkRunner();
  for (const [runner, label] of [[null, "no check runner"], [silent, "a runner that never says"],
    [checkRunner(async () => false), "no test machine"], [checkRunner(async () => { throw new Error("unlisted"); }), "a listing that fails"]]) {
    assert.equal(await readTestMachineChecks(runner), false, label);
  }
  assert.deepEqual(withTestMachineChecks(sessionContext("main"), true), sessionContext("main", { checksOnTestMachines: true }));
  assert.deepEqual(withTestMachineChecks(sessionContext("temporary", { checksOnTestMachines: true }), false), sessionContext("temporary"),
    "a context registered while a machine took checks loses the rule once none does");
  const ephemeral = { scope: "ephemeral", stableContext: "Classify the supplied text." };
  assert.equal(withTestMachineChecks(ephemeral, true), ephemeral, "a scoped helper's own context is left as it is");
});

test("Codex's main and temporary threads are registered and rendered with the rule only while a test machine takes checks", { timeout: 30000 }, async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "v64-codex-test-machines-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const workdir = path.join(root, "sessions", "active", "session-1", "source");
  execFileSync("git", ["init", "--quiet", "--initial-branch=main", workdir]);
  execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.test", "commit", "--quiet", "--allow-empty", "-m", "Initial"],
    { cwd: workdir });
  const session = { sessionId: "session-1", sourcePath: workdir,
    metadata: { source_kind: "session_clone", source_path_authority: "managed_session_source", source_path: workdir } };
  const runtime = { async getSession() { return session; }, getSessionWithoutSource(sessionId) { return this.getSession(sessionId); } };
  const env = { VIBE64_AGENT_RUNTIME_DIR: path.join(root, "agent-runtimes") };
  let takesChecks = true;
  const providerHost = createCodexSessionProviderHost({
    runtimeHost: { codexAppServerProviderKey: () => "codex-key", codexAppServerProviderKeyFields: [] },
    sessionRuntimeHost: { createRuntimeForSession: async () => runtime, createStoreForSession: async () => runtime.store },
    sessionEnvironment: { codexManagedCommandEnv: async () => ({}), vibe64SessionContextInput: () => ({}) },
    providerConnections: {},
    env,
    logger: { info() {}, warn() {}, error() {} },
    checkRunner: checkRunner(async () => takesChecks),
    runOwner: { runtimeLifecycle: { resources: () => ({}) }, createObservation: () => ({}) }
  });
  const prepared = await providerHost.codexAppServerSessionProviderContext("session-1", {}).prepare("codex-key", { workdir });
  const { bindThreadContext, readInstructions } = prepared.parameters;
  const registry = await vibe64HostContextRegistry(codexAppServerRuntimeBaseDir({ env }));
  for (const kind of ["main", "temporary"]) {
    // Codex builds each thread's context without the host's answer (vibe64SessionContextInput), and binds it here.
    await bindThreadContext(`thread-${kind}`, sessionContext(kind), { cwd: workdir });
    assert.equal(registry.get(`thread-${kind}`).promptContext.session.checksOnTestMachines, true, `${kind}: Genesis's hooks read it`);
    assert.ok((await readInstructions({}, `thread-${kind}`)).includes(TEST_MACHINE_CHECKS_INSTRUCTION), `${kind}: its instructions say it`);
  }
  assert.ok((await readInstructions({ hostContext: sessionContext("temporary"), cwd: workdir }, "thread-new")).includes(TEST_MACHINE_CHECKS_INSTRUCTION),
    "a thread starting with its context renders the rule too");
  takesChecks = false;
  assert.equal((await readInstructions({}, "thread-main")).includes("Checks on test machines"), false,
    "the next admission after the workspace's last test machine went asks again, and is told nothing");
  await bindThreadContext("thread-temporary", sessionContext("temporary"), { cwd: workdir });
  assert.equal(Object.hasOwn(registry.get("thread-temporary").promptContext.session, "checksOnTestMachines"), false);
});

// Vibe64's own texts that start helpers point at the one paragraph the session guidance carries while a test machine
// takes checks: they are the same text whatever the host has, so they name it rather than repeat it.
test("every Vibe64 text that starts or places helper agents has the helper's brief carry the rule where the guidance has it", async () => {
  const [, opening] = /"([^"]+)"/u.exec(PARALLEL_WORK_CHECKS) || [];
  assert.equal(opening, "Checks on test machines:");
  assert.ok(TEST_MACHINE_CHECKS_INSTRUCTION.startsWith(opening), "the pointer names the paragraph by its opening words");
  assert.ok(WORK_IN_PARALLEL_LINE.includes(` Give each piece its own helper or subagent, as many as there are pieces, all at once; you only split, join and check. ${PARALLEL_WORK_CHECKS} `),
    "every request with Work in parallel on, a pass's included");
  assert.ok(PLAN_ITEMS_TOGETHER.includes(`inside each item split again into subagents. ${PARALLEL_WORK_CHECKS} `), "every plan turn");
  const out = [];
  assert.equal(await runAgentSpecCli(["checks"], { write: (text) => out.push(text), writeError: () => {} }), 0);
  const worktree = /## A helper's worktree\n([\s\S]*?)\n## /u.exec(out.join("\n"))?.[1] || "";
  assert.match(worktree,
    /- Where the host runs this workspace's checks on test machines, the session guidance says so in its "Checks on test machines:" paragraph: a helper runs each test, lint, build or other check as `vibe64-helper check` from its worktree, never in its own shell, so put that paragraph in every helper's brief\./u);
});
