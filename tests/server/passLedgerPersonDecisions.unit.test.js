// The person's own Leave out and Add of the open pass run's files, in the chat's Passes (passLedgerPerson.js): the one
// way a file waiting for them is settled (security pass, 24 Dec 2026, the owner's decision 34). Passes shows the run as
// Genesis's status gives it (genesisPassRun.js), its step, counts and waiting files; the person's decision reaches
// Genesis through the adapter as theirs (`by: "person"`). Its action is a person's act, which no assistant tool,
// automation or session command runs, and nothing else in Vibe64 sends `by: "person"` to Genesis.
import assert from "node:assert/strict";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createServiceToolCatalog } from "@jskit-ai/assistant-core/server";
import { createActionCatalogue } from "@jskit-ai/kernel/server/actions";
import { createVibe64ActionPolicy } from "@local/vibe64-core/server/actionContext";
import { createGenesisPassRun } from "../../packages/vibe64-terminals/src/server/genesisPassRun.js";
import { abandonPassRun, decidePassFiles, openPassFiles } from "../../packages/vibe64-terminals/src/server/passLedgerPerson.js";
import { createProjectPasses } from "../../packages/vibe64-terminals/src/server/projectPasses.js";
import { registerRoutes } from "../../packages/vibe64-terminals/src/server/registerRoutes.js";
import { ACTION_ABANDON_PASS_RUN, ACTION_DECIDE_PASS_FILES, createTerminalActions } from "../../packages/vibe64-terminals/src/server/terminalActions.js";
import { makePassRepo } from "../fixtures/genesisPassProject.js";
import { findRegisteredRoute, routeProjectParams, testReply, testRouteApp, withRouteProject } from "./vibe64RouteTestHelpers.js";

const PASS = "security-pass";
const SESSION = "session-1";
const SOURCE = "/workspace/sessions/active/session-1/source";
const OWNER = Object.freeze({ uid: 1, username: "owner", role: "owner" });
const DECISION = Object.freeze({ sessionId: SESSION, pass: PASS, decision: "leave-out", files: ["vendor/big.js"] });
const PACKAGES = new URL("../../packages/", import.meta.url);

/** Genesis's status of the session's open Security pass run (genesis.pass.v1), as the adapter answers it. */
const statusOf = ({ waiting = [], ticked = 3, unreadCount = 5, findings = [] } = {}) => ({
  run: { schema: "genesis.pass.v1", runId: "security-pass-20261224T090000Z", pass: PASS, title: "Security pass",
    scope: { kind: "whole" }, startCommit: "a".repeat(40), startedAt: "2026-12-24T09:00:00.000Z",
    request: "Security pass the whole app.", queueId: null },
  step: { n: 2, of: 6, name: "Read every file" },
  steps: [{ step: "started", at: "2026-12-24T09:00:00.000Z", by: "agent", evidence: {} }],
  // Genesis lists the files left out, each with its reason, as it lists those waiting.
  ledger: { total: ticked + unreadCount + waiting.length + 2, ticked, waiting, unread: ["src/a.js"], unreadCount,
    leftOut: [{ path: "package-lock.json", reason: "lockfile" }, { path: "genesis/stack.md", reason: "genesis" }] },
  findings,
  queue: null
});

/**
 * The chat's Passes over a session with a managed source, on a stand-in for the adapter that answers `status` with
 * the run given (null: none open) and records every call; `refuse` makes a write refused as Genesis refuses it.
 */
function fixture({ status = statusOf(), refuse = null, source = SOURCE } = {}) {
  const calls = [];
  const changes = [];
  let current = status;
  const write = (method, answer) => async (context, input) => {
    calls.push({ method, context, input });
    if (refuse) throw Object.assign(new Error(refuse.message), { code: refuse.code, statusCode: 409, refusal: { ok: false, ...refuse } });
    return answer(input);
  };
  const passRun = {
    status: async (context, input) => {
      calls.push({ method: "status", context, input });
      return current || { run: null, queue: null };
    },
    leaveOut: write("leaveOut", ({ files }) => ({ leftOut: files.filter((file) => file !== "vendor/already.js"), waiting: [] })),
    add: write("add", ({ files }) => ({ added: files.filter((file) => file !== "vendor/already.js"), already: [] })),
    // Genesis's abandon moves the run to its done runs: no run is open after it.
    abandon: write("abandon", ({ pass }) => {
      const run = current?.run;
      current = null;
      return { run: { ...run, pass } };
    })
  };
  const store = { paths: () => ({ sessionRoot: "/state/session", conversationsRoot: "/state/session/conversations" }) };
  const metadata = source ? { source_path: source, source_path_authority: "managed_session_source", source_kind: "session_clone" } : {};
  const passes = createProjectPasses({
    sessionContext: async () => ({ runtime: { stateRoot: "/state", store }, session: { sessionId: SESSION, metadata } }),
    listPasses: async () => ({ unavailable: null, passes: [], master: null }),
    countFiles: async () => 0,
    countCommits: async () => 0,
    passRun,
    ledgerChanged: (change) => changes.push(change)
  });
  return { passes, calls, changes, store, writes: () => calls.filter(({ method }) => method !== "status"), setStatus: (next) => { current = next; } };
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

test("Passes' route sends the person's decision to the action, and Passes shows the open run from Genesis's status", async () => {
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

  const waiting = Array.from({ length: 250 }, (_, index) => ({ path: `vendor/file-${index}.js`, reason: "vendored" }));
  const f = fixture({ status: statusOf({ waiting, findings: [{ n: 1, summary: "Expired sessions signed in", commit: "a".repeat(40) }] }) });
  const listed = await f.passes.readSessionPasses(SESSION);
  assert.deepEqual({ ...listed.ledger, waiting: listed.ledger.waiting.slice(0, 2) }, {
    pass: PASS,
    title: "Security pass",
    step: { n: 2, of: 6, name: "Read every file" },
    counts: { total: 260, ticked: 3, leftOut: 2, waiting: 250, unread: 5 },
    waiting: [{ path: "vendor/file-0.js", reason: "vendored" }, { path: "vendor/file-1.js", reason: "vendored" }]
  });
  assert.equal(listed.ledger.waiting.length, 200, "Passes lists up to 200 of the waiting files");
  // Genesis is asked for the session's open run, in its source, with its store.
  const [asked] = f.calls;
  assert.deepEqual([asked.method, asked.input, asked.context.sourceRoot, asked.context.session.sessionId, asked.context.runtime.store],
    ["status", {}, SOURCE, SESSION, f.store]);

  // No open run, a status Genesis can't give, or a session without a source: Passes lists no running pass.
  assert.equal((await fixture({ status: null }).passes.readSessionPasses(SESSION)).ledger, null);
  const failing = fixture();
  failing.setStatus({ get run() { throw new Error("genesis pass status failed"); } });
  assert.equal((await failing.passes.readSessionPasses(SESSION)).ledger, null);
  const sourceless = fixture({ source: "" });
  assert.deepEqual([(await sourceless.passes.readSessionPasses(SESSION)).ledger, sourceless.calls], [null, []]);
});

test("the person's Leave out and Add reach Genesis as theirs, and a changed pass or a path outside the source is refused", async () => {
  const f = fixture({ status: statusOf({ waiting: [{ path: "vendor/big.js", reason: "vendored" }, { path: "vendor/other.js", reason: "vendored" }] }) });
  const left = await f.passes.decidePassFiles(SESSION, { pass: PASS, decision: "leave-out", files: ["vendor/big.js", "./src/a.js", "vendor/big.js"] });
  assert.deepEqual([left.ok, left.decision, left.changed, left.ledger.pass], [true, "leave-out", ["vendor/big.js", "src/a.js"], PASS]);
  const added = await f.passes.decidePassFiles(SESSION, { pass: PASS, decision: "add", files: ["vendor/other.js"] });
  assert.deepEqual([added.ok, added.changed], [true, ["vendor/other.js"]]);
  assert.deepEqual(f.writes().map(({ method, input }) => [method, input]), [
    ["leaveOut", { files: ["vendor/big.js", "src/a.js"], reason: "left out by the person, on the Passes page", by: "person" }],
    ["add", { files: ["vendor/other.js"], by: "person" }]
  ]);
  for (const { context } of f.writes()) {
    assert.deepEqual([context.sourceRoot, context.session.sessionId, context.runtime.store], [SOURCE, SESSION, f.store]);
  }
  assert.deepEqual(f.changes, [{ sessionId: SESSION, sourceRoot: SOURCE }, { sessionId: SESSION, sourceRoot: SOURCE }]);
  // A decision that changes nothing tells no page.
  await f.passes.decidePassFiles(SESSION, { pass: PASS, decision: "add", files: ["vendor/already.js"] });
  assert.equal(f.changes.length, 2);

  const before = f.writes().length;
  for (const [input, code] of [
    [{ pass: "data-pass", decision: "leave-out", files: ["vendor/other.js"] }, "vibe64_pass_files_pass_changed"],
    [{ pass: PASS, decision: "leave-out", files: ["../secret.txt"] }, "vibe64_pass_command_path_invalid"],
    [{ pass: PASS, decision: "add", files: ["/etc/passwd"] }, "vibe64_pass_command_path_invalid"],
    [{ pass: PASS, decision: "leave-out", files: [] }, "vibe64_pass_files_count_invalid"],
    [{ pass: PASS, decision: "add", files: Array.from({ length: 201 }, (_, index) => `src/${index}.js`) }, "vibe64_pass_files_count_invalid"],
    [{ pass: PASS, decision: "tick", files: ["vendor/other.js"] }, "vibe64_pass_files_decision_invalid"]
  ]) {
    const refused = await f.passes.decidePassFiles(SESSION, input);
    assert.deepEqual([refused.ok, refused.code], [false, code], JSON.stringify(input).slice(0, 120));
  }
  // The pass ended (no open run) before the person decided: refused, as a changed pass is.
  f.setStatus(null);
  assert.equal((await f.passes.decidePassFiles(SESSION, { pass: PASS, decision: "add", files: ["src/a.js"] })).code, "vibe64_pass_files_pass_changed");
  const sourceless = fixture({ source: "" });
  assert.equal((await sourceless.passes.decidePassFiles(SESSION, { pass: PASS, decision: "add", files: ["src/a.js"] })).code,
    "vibe64_pass_files_no_source");
  assert.deepEqual([f.writes().length, sourceless.writes().length], [before, 0], "a refused decision reaches no write");

  // Genesis's own refusal comes back as it is, and tells no page.
  const refusing = fixture({ refuse: { code: "PASS_NOT_IN_LEDGER", message: "src/nope.js is not in the ledger." } });
  const refused = await refusing.passes.decidePassFiles(SESSION, { pass: PASS, decision: "leave-out", files: ["src/nope.js"] });
  assert.deepEqual([refused.ok, refused.code, refusing.changes], [false, "PASS_NOT_IN_LEDGER", []]);
});

// Only the person stops a pass (26 Dec 2026): the AI's `pass abandon` refuses, and Passes' Abandon is a person's act.
test("Abandon is the person's act: never an assistant's tool, refused from a tool call, an automation or a session", async () => {
  const calls = [];
  const definitions = createTerminalActions({ terminals: { abandonPassRun: async (...args) => calls.push(args) && { ok: true } } });
  const definition = definitions.find(({ id }) => id === ACTION_ABANDON_PASS_RUN);
  assert.equal(ACTION_ABANDON_PASS_RUN, "vibe64.terminals.pass-run.abandon");
  assert.deepEqual(definition.extensions, {
    assistant: { exclude: true }, vibe64: { projectScoped: true, ownerRequired: false, allowDeleting: false, personOnly: true }
  });
  const actions = createActionCatalogue({ policy: createVibe64ActionPolicy({ localhostCheckBypassed: false }) });
  actions.register({ contributorId: "terminals", domain: "terminals", actions: definitions.map((action) => ({
    channels: ["api", "automation"], surfaces: ["app"], ...action
  })) });
  const offered = createServiceToolCatalog(actions, { maxDirectTools: definitions.length, includeActionsWithoutOutput: true })
    .resolveToolSet({ surface: "app" }).tools.map((tool) => tool.actionId);
  assert.equal(offered.includes(ACTION_ABANDON_PASS_RUN), false, "no assistant has it as a tool");

  const input = { sessionId: SESSION, pass: PASS, projectSlug: "alpha" };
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
  assert.deepEqual(calls, [], "no refused caller reached the Abandon");
  // The action's input takes a pass only as Genesis names one, so none could be Genesis's option.
  const { pattern } = definition.input.schema.structure.pass;
  assert.deepEqual(["--project-root=/", "-x", "Security-pass", PASS, "ui-masterclass-pass"].map((pass) => pattern.test(pass)),
    [false, false, false, true, true]);
  await runUnderPolicy(definition, input, { channel: "api", ...resolvedFor(OWNER) });
  assert.deepEqual(calls, [[SESSION, { sessionId: SESSION, pass: PASS, vibe64User: OWNER }]], "the person's own request runs it");

  await withRouteProject(async ({ apiRouteBase, projectContext }) => {
    const app = testRouteApp();
    registerRoutes(app.http, { localhostCheckBypassed: true, fastify: { get() {} }, projectContext, terminals: {} });
    const route = findRegisteredRoute(app, { method: "POST", path: `${apiRouteBase}/vibe64/sessions/:sessionId/passes/abandon` });
    assert.ok(route, "POST passes/abandon");
    let sent;
    const request = {
      params: routeProjectParams({ sessionId: SESSION }),
      input: { body: { pass: PASS, vibe64User: { role: "owner" } } },
      executeAction: async (call) => {
        sent = call;
        return { ok: true };
      }
    };
    await route.handler(request, testReply());
    assert.equal(sent.actionId, ACTION_ABANDON_PASS_RUN);
    assert.deepEqual([sent.input.pass, sent.input.sessionId, Object.hasOwn(sent.input, "vibe64User")], [PASS, SESSION, false]);
  });
});

test("the person's Abandon ends the open run through Genesis with their reason, and a changed pass is refused", async () => {
  const f = fixture();
  const abandoned = await f.passes.abandonPassRun(SESSION, { pass: PASS });
  assert.deepEqual([abandoned.ok, abandoned.abandoned, abandoned.ledger], [true, PASS, null]);
  assert.deepEqual(f.writes().map(({ method, input }) => [method, input]),
    [["abandon", { pass: PASS, reason: "abandoned by the person, on the Passes page" }]]);
  const [{ context }] = f.writes();
  assert.deepEqual([context.sourceRoot, context.session.sessionId, context.runtime.store], [SOURCE, SESSION, f.store]);
  assert.deepEqual(f.changes, [{ sessionId: SESSION, sourceRoot: SOURCE }], "the pass pages follow it");

  // The run ended (or another pass runs) since Passes was read, or the session has no source: refused, nothing written.
  assert.equal((await f.passes.abandonPassRun(SESSION, { pass: PASS })).code, "vibe64_pass_files_pass_changed");
  const other = fixture();
  assert.equal((await other.passes.abandonPassRun(SESSION, { pass: "data-pass" })).code, "vibe64_pass_files_pass_changed");
  const sourceless = fixture({ source: "" });
  assert.equal((await sourceless.passes.abandonPassRun(SESSION, { pass: PASS })).code, "vibe64_pass_files_no_source");
  assert.deepEqual([f.writes().length, other.writes().length, sourceless.writes().length, other.changes], [1, 0, 0, []]);

  // Genesis's own refusal comes back as it is, and tells no page.
  const refusing = fixture({ refuse: { code: "PASS_REASON_REQUIRED", message: "Abandon names the pass and why." } });
  const refused = await refusing.passes.abandonPassRun(SESSION, { pass: PASS });
  assert.deepEqual([refused.ok, refused.code, refusing.changes], [false, "PASS_REASON_REQUIRED", []]);
});

// The same through the adapter and the real Genesis: what the AI asks to leave out waits, Passes shows it with the run's
// step, and the person's Leave out settles it.
test("through the adapter, a leave-out the AI asks for waits in Passes until the person's Leave out settles it", async (t) => {
  const repo = await makePassRepo({ "src/a.js": "a();\n", "lib/big.js": "big();\n", "lib/other.js": "other();\n" });
  const sessionRoot = await mkdtemp(path.join(os.tmpdir(), "vibe64-pass-person-session-"));
  t.after(async () => {
    await repo.cleanup();
    await rm(sessionRoot, { recursive: true, force: true });
  });
  const store = { paths: () => ({ sessionRoot, conversationsRoot: path.join(sessionRoot, "conversations") }) };
  const context = { runtime: { store }, session: { sessionId: SESSION }, sourceRoot: repo.root };
  const passRun = createGenesisPassRun();
  await passRun.start(context, { pass: PASS, scope: { kind: "whole" }, request: "Security pass the whole app." });
  await passRun.leaveOut(context, { files: ["lib/big.js", "lib/other.js"], reason: "vendored", by: "host:vibe64" });

  const shown = await openPassFiles(passRun, context);
  // Genesis's ledger lists every file of the project's own source, its Genesis files too: the unread count is its.
  const { unreadCount } = (await passRun.status(context, { pass: PASS })).ledger;
  assert.deepEqual([shown.pass, shown.step.n, shown.step.of, shown.counts.waiting, shown.counts.unread, shown.waiting], [PASS, 2, 4, 2, unreadCount, [
    { path: "lib/big.js", reason: "vendored" }, { path: "lib/other.js", reason: "vendored" }
  ]]);
  const decided = await decidePassFiles(passRun, context, { pass: PASS, decision: "leave-out", files: ["lib/big.js"] });
  assert.deepEqual([decided.changed, decided.ledger.waiting, decided.ledger.counts.waiting],
    [["lib/big.js"], [{ path: "lib/other.js", reason: "vendored" }], 1]);
  await assert.rejects(decidePassFiles(passRun, context, { pass: "data-pass", decision: "leave-out", files: ["lib/other.js"] }),
    { code: "vibe64_pass_files_pass_changed" });
  assert.equal((await openPassFiles(passRun, context)).counts.waiting, 1, "a refused decision writes nothing");

  // The person's Abandon ends the run: Genesis has no open run after it, and its done run keeps their reason.
  await assert.rejects(abandonPassRun(passRun, context, { pass: "data-pass" }), { code: "vibe64_pass_files_pass_changed" });
  const abandoned = await abandonPassRun(passRun, context, { pass: PASS });
  assert.deepEqual([abandoned.abandoned, abandoned.ledger], [PASS, null]);
  assert.equal((await passRun.status(context, {})).run, null);
  const done = path.join(passRun.stateDir(context), PASS, "done");
  const [runId] = await readdir(done);
  const steps = (await readFile(path.join(done, runId, "steps.jsonl"), "utf8")).trim().split("\n").map((line) => JSON.parse(line));
  assert.deepEqual(steps.at(-1).evidence, { reason: "abandoned by the person, on the Passes page" });
});

/** Every server source file of public's packages, with its text. */
async function serverSources() {
  const files = [];
  const walk = async (folder) => {
    for (const entry of await readdir(folder, { withFileTypes: true })) {
      const full = path.join(folder, entry.name);
      if (entry.isDirectory() && entry.name !== "node_modules") await walk(full);
      else if (entry.isFile() && /\.(?:js|mjs)$/u.test(entry.name)) files.push(full);
    }
  };
  await walk(new URL(".", PACKAGES).pathname);
  return Promise.all(files.map(async (file) => ({ file: path.relative(PACKAGES.pathname, file), text: await readFile(file, "utf8") })));
}

// The person's mark is the adapter's `by: "person"`, which makes a leave-out settle instead of wait. Of every module
// that writes to a pass run through the adapter (its `tick`, `add` and `leaveOut`), only passLedgerPerson.js says
// "person"; it is imported only by projectPasses.js, whose decidePassFiles only the person-only action above runs.
test("no AI command, tool or other path can send the person's mark or abandon a run: only the person's own Passes action does", async () => {
  const sources = await serverSources();
  const writers = sources.filter(({ text }) => /\.(?:tick|add|leaveOut)\(\s*context\b/u.test(text) && /passRun|genesisPassRun/u.test(text));
  assert.ok(writers.some(({ file }) => file.endsWith("vibe64-terminals/src/server/passLedgerPerson.js")), JSON.stringify(writers.map(({ file }) => file)));
  for (const { file, text } of writers) {
    if (file.endsWith("vibe64-terminals/src/server/passLedgerPerson.js")) continue;
    assert.doesNotMatch(text, /\bby\s*:\s*["'`]person["'`]|=\s*["'`]person["'`]/u, `${file} writes to a pass run as the person`);
  }
  const importers = sources.filter(({ text }) => /from\s+["'][^"']*passLedgerPerson\.js["']/u.test(text)).map(({ file }) => file);
  assert.deepEqual(importers, ["vibe64-terminals/src/server/projectPasses.js"]);
  const deciders = sources.filter(({ text }) => /\.decidePassFiles\(/u.test(text)).map(({ file }) => file);
  assert.deepEqual(deciders, ["vibe64-terminals/src/server/terminalActions.js"]);
  // Abandon too: the person's own Passes action ends a run through passLedgerPerson.js, which only the person-only
  // action reaches; besides it, routing's admission ends only a run whose first prompt never reached the AI, when the
  // person asks for another pass (passRequestAdmission.js NEVER_SENT, M5 26 Dec 2026), and for no other reason.
  const abandoners = sources.filter(({ text }) => /\.abandon\(\s*context\b/u.test(text));
  assert.deepEqual(abandoners.map(({ file }) => file).sort(),
    ["vibe64-terminals/src/server/passLedgerPerson.js", "vibe64-terminals/src/server/passRequestAdmission.js"]);
  const admission = abandoners.find(({ file }) => file.endsWith("passRequestAdmission.js")).text;
  assert.deepEqual([...admission.matchAll(/\.abandon\(\s*context\b[^)]*\)/gu)].map(([call]) => call),
    [".abandon(context, { pass: open.run.pass, reason: NEVER_SENT }, admitted)"], "admission abandons only a run never sent");
  const abandonCallers = sources.filter(({ text }) => /\.abandonPassRun\(/u.test(text)).map(({ file }) => file);
  assert.deepEqual(abandonCallers, ["vibe64-terminals/src/server/terminalActions.js"]);
});
