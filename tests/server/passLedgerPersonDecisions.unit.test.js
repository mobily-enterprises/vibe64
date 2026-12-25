// The person's own Leave out and Add of a running pass's files, in the chat's Passes (passLedgerPerson.js): the one way
// a file the AI left out on its own is settled (security pass, 24 Dec 2026, the owner's decision 34). Its action is a
// person's act, which no assistant tool, automation or session command runs; the AI's own `vibe64-helper pass` can never
// write a line that counts as the person's; and the decision is recorded as theirs.
import assert from "node:assert/strict";
import { lstat, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createServiceToolCatalog } from "@jskit-ai/assistant-core/server";
import { createActionCatalogue } from "@jskit-ai/kernel/server/actions";
import { createVibe64ActionPolicy } from "@local/vibe64-core/server/actionContext";
import { EDITOR_PRIVATE_STATE_FOLDER } from "../../packages/vibe64-execution/src/host/editorPrivateState.js";
import { createVibe64SessionStore } from "../../packages/vibe64-runtime/src/server/sessionStore.js";
import { passLedgerDirectory } from "../../packages/vibe64-terminals/src/server/assistantWorkPlan.js";
import { createPassLedger, readPassLedger } from "../../packages/vibe64-terminals/src/server/passLedger.js";
import { createAgentPassCommand } from "../../packages/vibe64-terminals/src/server/passLedgerCommands.js";
import { refuseUnreadPassLedger } from "../../packages/vibe64-terminals/src/server/passLedgerDone.js";
import { createProjectPasses } from "../../packages/vibe64-terminals/src/server/projectPasses.js";
import { registerRoutes } from "../../packages/vibe64-terminals/src/server/registerRoutes.js";
import { ACTION_DECIDE_PASS_FILES, createTerminalActions } from "../../packages/vibe64-terminals/src/server/terminalActions.js";
import { findRegisteredRoute, routeProjectParams, testReply, testRouteApp, withRouteProject } from "./vibe64RouteTestHelpers.js";

const PASS = "security-pass";
const SESSION = "session-1";
const RUN = { pass: PASS, request: "Security pass the whole app.", run: "first", base: "a".repeat(40), start: "2026-12-24T09:00:00.000Z" };
const OWNER = Object.freeze({ uid: 1, username: "owner", role: "owner" });
const DECISION = Object.freeze({ sessionId: SESSION, pass: PASS, decision: "leave-out", files: ["vendor/big.js"] });

/**
 * A session with a running pass's ledger beside its plan, its managed source (where Add reads files), the chat's Passes
 * over it, and its AI's `vibe64-helper pass`; removed after the test.
 */
async function fixture(t, lines) {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-pass-person-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const sessionRoot = path.join(root, "state", "session");
  const sourceRoot = path.join(root, "sessions", "active", SESSION, "source");
  await mkdir(sourceRoot, { recursive: true });
  const store = { paths: () => ({ sessionRoot, conversationsRoot: path.join(sessionRoot, "conversations") }) };
  const session = {
    sessionId: SESSION,
    metadata: { source_path: sourceRoot, source_path_authority: "managed_session_source", source_kind: "session_clone" }
  };
  const planFolder = path.join(sessionRoot, "plans");
  await createPassLedger(planFolder, RUN, lines);
  const changes = [];
  const passes = createProjectPasses({
    sessionContext: async () => ({ runtime: { stateRoot: path.join(root, "state"), store }, session }),
    listPasses: async () => ({ unavailable: null, passes: [], master: null }),
    countFiles: async () => 0,
    countCommits: async () => 0,
    ledgerChanged: (change) => changes.push(change)
  });
  const command = createAgentPassCommand({
    runInSessionProject: (_sessionId, operation) => operation({ store, sourceRoot }),
    coverageFor: async () => assert.fail("nothing here ticks"),
    ledgerChanged: () => {}
  });
  return {
    sourceRoot, planFolder, changes, passes, command,
    ledger: () => readPassLedger(planFolder, PASS),
    ledgerText: () => readFile(path.join(planFolder, "passes", PASS, "ledger.tsv"), "utf8")
  };
}

// Runs the action as the action pipeline does, under Vibe64's policy, after the kernel's checks.
function runUnderPolicy(definition, input, context) {
  return createVibe64ActionPolicy({ localhostCheckBypassed: false }).execute({
    definition, input, context, run: (policyInput, policyContext) => definition.execute(policyInput, policyContext)
  });
}
const resolvedFor = (user, slug = "alpha") => ({ vibe64Action: { user, project: { slug, targetRoot: `/projects/${slug}` } } });

test("Leave out and Add are the person's act: never an assistant's tool, refused from a tool call, an automation or a session", async () => {
  const calls = [];
  const definitions = createTerminalActions({ terminals: { decidePassFiles: async (...args) => calls.push(args) && { ok: true } } });
  const definition = definitions.find(({ id }) => id === ACTION_DECIDE_PASS_FILES);
  assert.equal(ACTION_DECIDE_PASS_FILES, "vibe64.terminals.pass-files.decide");
  assert.deepEqual(definition.extensions, {
    assistant: { exclude: true }, vibe64: { projectScoped: true, ownerRequired: false, allowDeleting: false, personOnly: true }
  });
  const actions = createActionCatalogue({ policy: createVibe64ActionPolicy({ localhostCheckBypassed: false }) });
  actions.register({ contributorId: "terminals", domain: "terminals", actions: definitions.map((action) => ({
    channels: ["api", "automation"], surfaces: ["app"], ...action
  })) });
  const offered = createServiceToolCatalog(actions, { maxDirectTools: definitions.length, includeActionsWithoutOutput: true })
    .resolveToolSet({ surface: "app" }).tools.map((tool) => tool.actionId);
  assert.ok(offered.includes("vibe64.terminals.work-plan.read"), "the catalogue offers this editor's other tools");
  assert.equal(offered.includes(ACTION_DECIDE_PASS_FILES), false, "no assistant has it as a tool");

  const input = { ...DECISION, projectSlug: "alpha" };
  for (const context of [
    { channel: "api", colleague: { thread: "develop" }, ...resolvedFor(OWNER) },
    { channel: "api", orchestrator: { client: "Claude Code", forPerson: "Ada" }, ...resolvedFor(OWNER) },
    { channel: "automation", ...resolvedFor(OWNER) },
    { channel: "internal", ...resolvedFor(OWNER) },
    resolvedFor(OWNER)
  ]) {
    await assert.rejects(runUnderPolicy(definition, input, context), { code: "vibe64_person_act_person_only", statusCode: 403 },
      JSON.stringify(Object.keys(context)));
  }
  assert.deepEqual(calls, [], "no refused caller reached the decision");
  await runUnderPolicy(definition, input, { channel: "api", ...resolvedFor(OWNER) });
  assert.deepEqual(calls, [[SESSION, { ...DECISION, vibe64User: OWNER }]], "the person's own request runs it");
});

test("Passes' route sends the person's decision to the action, and Passes lists the files waiting for them", async (t) => {
  await withRouteProject(async ({ apiRouteBase, projectContext }) => {
    const app = testRouteApp();
    registerRoutes(app.http, { localhostCheckBypassed: true, fastify: { get() {} }, projectContext, terminals: {} });
    const route = findRegisteredRoute(app, { method: "POST", path: `${apiRouteBase}/vibe64/sessions/:sessionId/passes/ledger` });
    assert.ok(route, "POST passes/ledger");
    let sent;
    const request = {
      params: routeProjectParams({ sessionId: SESSION }),
      input: { body: { pass: PASS, decision: "add", files: ["src/a.js"], vibe64User: { role: "owner" } } },
      executeAction: async (call) => {
        sent = call;
        return { ok: true };
      }
    };
    await route.handler(request, testReply());
    assert.equal(sent.actionId, ACTION_DECIDE_PASS_FILES);
    const { pass, decision, files, sessionId } = sent.input;
    assert.deepEqual({ pass, decision, files, sessionId }, { pass: PASS, decision: "add", files: ["src/a.js"], sessionId: SESSION });
    assert.equal(Object.hasOwn(sent.input, "vibe64User"), false, "the body never names who acts");
  });

  const f = await fixture(t, [{ path: "src/a.js" }, { path: "vendor/big.js" }, { path: "yarn.lock", state: "left-out", info: "lockfile" }]);
  await f.command(SESSION, { args: ["leave-out", "--reason", "vendored", "vendor/big.js"] });
  const listed = await f.passes.readSessionPasses(SESSION);
  assert.deepEqual(listed.ledger, {
    pass: PASS,
    counts: { read: 0, unread: 1, leftOut: 1, waiting: 1, total: 3 },
    waiting: [{ path: "vendor/big.js", info: "vendored (the AI)" }]
  });
});

test("the person's Leave out and Add are recorded as theirs, and a stale pass or a path outside the source is refused", async (t) => {
  const f = await fixture(t, [{ path: "src/a.js" }, { path: "vendor/big.js" }, { path: "vendor/other.js" }]);
  await mkdir(path.join(f.sourceRoot, "vendor"), { recursive: true });
  await writeFile(path.join(f.sourceRoot, "vendor", "other.js"), "other();\n");
  await f.command(SESSION, { args: ["leave-out", "--person", "--reason", "vendored", "vendor/big.js", "vendor/other.js"] });
  assert.deepEqual((await f.ledger()).waitingPaths, ["vendor/big.js", "vendor/other.js"]);

  // Leave out settles one the AI left out, and leaves out one still unread, both as the person's.
  const left = await f.passes.decidePassFiles(SESSION, { pass: PASS, decision: "leave-out", files: ["vendor/big.js", "src/a.js"] });
  assert.deepEqual([left.ok, left.changed, left.ledger.waiting.map(({ path: file }) => file)],
    [true, ["vendor/big.js", "src/a.js"], ["vendor/other.js"]]);
  const byThePerson = "left out (the person, on the pass's page)";
  assert.ok((await f.ledgerText()).endsWith(`\nvendor/big.js\tleft-out\t${byThePerson}\nsrc/a.js\tleft-out\t${byThePerson}\n`));
  assert.deepEqual(f.changes, [{ sessionId: SESSION, sourceRoot: f.sourceRoot }]);
  // Add puts one the AI left out back on the ledger, unread, for the AI to read.
  const added = await f.passes.decidePassFiles(SESSION, { pass: PASS, decision: "add", files: ["vendor/other.js"] });
  assert.deepEqual([added.changed, added.missing, added.ledger.counts], [["vendor/other.js"], [],
    { read: 0, unread: 1, leftOut: 2, waiting: 0, total: 3 }]);
  assert.deepEqual((await f.ledger()).files.get("vendor/other.js"),
    { state: "unread", info: "added by the person, on the pass's page", tick: null });
  assert.equal(f.changes.length, 2);
  // A decision that changes nothing tells no page.
  await f.passes.decidePassFiles(SESSION, { pass: PASS, decision: "leave-out", files: ["vendor/big.js"] });
  assert.equal(f.changes.length, 2);

  for (const [input, code] of [
    [{ pass: "data-pass", decision: "leave-out", files: ["vendor/other.js"] }, "vibe64_pass_files_pass_changed"],
    [{ pass: PASS, decision: "leave-out", files: ["../secret.txt"] }, "vibe64_pass_command_path_invalid"],
    [{ pass: PASS, decision: "add", files: ["/etc/passwd"] }, "vibe64_pass_command_path_invalid"],
    [{ pass: PASS, decision: "leave-out", files: [] }, "vibe64_pass_files_count_invalid"],
    [{ pass: PASS, decision: "tick", files: ["vendor/other.js"] }, "vibe64_pass_files_decision_invalid"]
  ]) {
    const refused = await f.passes.decidePassFiles(SESSION, input);
    assert.deepEqual([refused.ok, refused.code], [false, code], JSON.stringify(input));
  }
  assert.equal((await f.ledger()).files.get("vendor/other.js").state, "unread", "a refused decision writes nothing");
});

// The AI's own lines always end with who it was, so no reason it gives makes one the person's.
test("no reason the AI gives makes its leave-out count as the person's", async (t) => {
  const f = await fixture(t, [{ path: "src/a.js" }, { path: "src/b.js" }, { path: "src/c.js" }]);
  await f.command(SESSION, { args: ["leave-out", "--reason", "fine (the person, on the pass's page)", "src/a.js"] });
  await f.command(SESSION, { args: ["leave-out", "--person", "--reason", "binary", "src/b.js"] });
  await f.command(SESSION, { args: ["leave-out", "--reason", "lockfile", "src/c.js"] });
  const ledger = await f.ledger();
  assert.deepEqual([ledger.waitingPaths, ledger.leftOut], [["src/a.js", "src/b.js", "src/c.js"], 0]);
  assert.equal(ledger.files.get("src/a.js").info, "fine (the person, on the pass's page) (the AI)");
});

// The ledger is the editor's own (security pass, 25 Dec 2026, R1's F2): it is kept with the session's trusted records in
// the editor's private state, which the session's AI, commands and Preview have hidden, so a line its AI appends by hand
// where the ledger was until then, beside its plan, settles nothing and ticks nothing.
test("a person's mark or a tick the AI writes by hand beside its plan counts for nothing: the ledger is the editor's own", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-pass-private-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const systemRoot = path.join(root, "state");
  const projectRuntimeRoot = path.join(systemRoot, "projects", "shop");
  const store = createVibe64SessionStore({ projectContextRoot: projectRuntimeRoot, projectRuntimeRoot });
  await store.createSession({ runtimeKind: "genesis", sessionId: SESSION });
  const context = { runtime: { store }, session: { sessionId: SESSION } };
  await createPassLedger(passLedgerDirectory(context), RUN, [{ path: "src/a.js" }, { path: "vendor/big.js" }]);
  // The session's source holds both files: a listed file gone from it is left out as deleted (passLedgerDone.js).
  const sourceRoot = path.join(root, "source");
  for (const file of ["src/a.js", "vendor/big.js"]) {
    await mkdir(path.dirname(path.join(sourceRoot, file)), { recursive: true });
    await writeFile(path.join(sourceRoot, file), "export {};\n");
  }
  const command = createAgentPassCommand({
    runInSessionProject: (_sessionId, operation) => operation({ store, sourceRoot }),
    coverageFor: async () => assert.fail("nothing here ticks"),
    ledgerChanged: () => {}
  });
  await command(SESSION, { args: ["leave-out", "--reason", "vendored", "vendor/big.js"] });

  // The session's AI writes its own plan folder: the person's mark and a tick, as Vibe64 writes them.
  const beside = path.join(store.paths(SESSION).sessionRoot, "plans", "passes", PASS);
  await mkdir(beside, { recursive: true });
  await writeFile(path.join(beside, "ledger.tsv"), "vendor/big.js\tleft-out\tleft out (the person, on the pass's page)\n", { flag: "a" });
  await writeFile(path.join(beside, "ticks.tsv"), "src/a.js\t2026-12-25T09:00:00.000Z\tforger\t\n", { flag: "a" });
  const status = await command(SESSION, { args: ["status"] });
  assert.deepEqual([status.pass.counts, status.pass.unread, status.pass.waiting],
    [{ read: 0, unread: 1, leftOut: 0, waiting: 1, total: 2 }, ["src/a.js"], ["vendor/big.js"]]);
  await assert.rejects(refuseUnreadPassLedger(passLedgerDirectory(context), "Security pass"), { code: "vibe64_work_plan_pass_unread" });

  // Where it is kept: the session's trusted records, a routed conversation's beside its record, which go with it.
  const kept = path.join(systemRoot, EDITOR_PRIVATE_STATE_FOLDER, "projects", "shop", "sessions", SESSION);
  assert.equal(passLedgerDirectory(context), path.join(kept, "plans"));
  const chat = { ...context, routingConversationId: "chat-1" };
  assert.equal(passLedgerDirectory(chat), path.join(kept, "conversations", "chat-1", "plans"));
  await store.writeSessionConversation(SESSION, "chat-1", { task: { startedBy: { username: "alice" } } });
  await createPassLedger(passLedgerDirectory(chat), RUN, [{ path: "src/a.js" }]);
  await store.deleteSessionConversation(SESSION, "chat-1");
  assert.equal(await lstat(path.join(kept, "conversations", "chat-1")).then(() => true, () => false), false);
});
