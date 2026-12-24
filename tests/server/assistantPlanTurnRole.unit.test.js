import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { silentLogger } from "@jskit-ai/kernel/server/runtime/logger";
import { createKeyedQueue } from "@local/vibe64-core/server/keyedOperations";
import { createAgentSessionCommandService } from "../../packages/vibe64-terminals/src/server/agentSessionCommand.js";
import { manageWorkPlan, readWorkPlan, writePlanState } from "../../packages/vibe64-terminals/src/server/assistantWorkPlan.js";
import { createPlanStages } from "../../packages/vibe64-terminals/src/server/planCommandStages.js";
import { GENESIS_MASTER_PASS, GENESIS_PASSES } from "../fixtures/genesisPasses.js";
import { coverItems } from "../fixtures/planItemCoverage.js";

// Which plan changes the agent's plan command takes from the turn it runs in: the role comes from the chat's saved
// routing request, as `vibe64-helper plan` reaches it, never from the command's input.
const PLAN = "# Reporting tree\n\n- [ ] Save the supervisor\n- [ ] Prove access restrictions\n";
// A full tick carries its proof (only proven items go to Review and Deslop): here a Checked line by hand.
const TICKED = PLAN.replace("- [ ] Save the supervisor", "- [x] Save the supervisor\n  Checked: by hand — shown on a manager's screen only: saved one there")
  .replace("- [ ] Prove", "- [~] Prove");
const OTHER_PLAN = "# Contact threads\n\n- [ ] One thread per contact\n";

// now: the service's clock; onRequestRead: called as the command reads the chat's routing request.
async function planCommand(t, { connected = [], listPasses, logger = silentLogger, now, onRequestRead = () => {} } = {}) {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-plan-turn-"));
  // The session's command service, which this fixture opens below, closes before the folder is removed (node:test
  // runs after hooks in the order they were added, this one first).
  const closers = [];
  t.after(async () => {
    try {
      for (const close of closers) await close();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
  const sessionId = "test-session";
  const sessionRoot = path.join(root, sessionId);
  const source = path.join(root, "sessions", "active", sessionId, "source");
  await mkdir(source, { recursive: true });
  const paths = () => ({ sessionRoot, conversationsRoot: path.join(sessionRoot, "conversations") });
  const context = { session: { sessionId }, runtime: { store: { paths } } };
  let request = null;
  const commit = "a".repeat(40);
  const copies = connected.length ? JSON.stringify(Object.fromEntries(connected.map((name) => [name, {
    repository: `example/${name}`, branch: "main", path: path.join(path.dirname(source), "connected", name), baseCommit: commit, canonicalCommit: commit
  }]))) : undefined;
  const metadataValues = { assistant_routing_request: () => {
    onRequestRead();
    return JSON.stringify(request);
  }, connected_copies: () => copies };
  const store = { paths,
    readMetadataValue: async (_id, name) => metadataValues[name]?.(),
    writeMetadataValue: async () => {},
    readSessionSourceDescriptor: async () => ({ sessionId,
      metadata: { source_kind: "session_clone", source_path: source, source_path_authority: "managed_session_source" } }) };
  const service = createAgentSessionCommandService({ waitForWorkspaceSetup: () => null, logger, project: {
    createSessionStore: async () => store, readCurrentProject: async () => ({ slug: "project", projectRoot: root }),
    runInProjectContext: async (_slug, callback) => callback()
  }, publishSessionChanged: async () => {},
  startPlan: async () => ({ ok: true, state: "building", started: true }),
  ...(listPasses ? { listPasses } : {}), ...(now ? { now } : {}) });
  closers.push(() => service.closeAllForSession(sessionId));
  await service.bindSession(sessionId, { wrapperHostDir: path.join(root, "commands") });
  await manageWorkPlan(context, { operation: "new", text: PLAN }, "senior");
  const plan = (input) => service.managePlan(sessionId, input);
  // A write as the agent makes one: from a whole read, with its revisions and readThrough.
  const write = async (operation, text) => {
    const read = await plan({ operation: "read" });
    return plan({ operation, [operation === "progress-write" ? "progressText" : "text"]: text, expectedRevision: read.revision,
      expectedProgressRevision: read.progressRevision,
      ...(["write", "progress-write"].includes(operation) ? { readThrough: read.readThrough } : {}),
      ...(operation === "new" ? { archiveCurrent: true } : {}) });
  };
  return {
    context, plan, write, source,
    // The chat's running request: its turn is working, delivered and accepted unless the fields say otherwise.
    turn: (fields) => { request = { schemaVersion: 8, messageId: "request-1", turnId: "turn-1", status: "working", delivery: "accepted", ...fields }; },
    planText: async () => (await readWorkPlan(context)).text,
    // The plan Building, as Implement plan or plan start makes it: only then does a tick mark an item built.
    building: () => writePlanState(context, { on: true, phase: "building" })
  };
}

// The owner, 22 Dec 2026: a level is only a choice of model. Senior and Junior make, change, reopen and archive a plan
// alike, in a Senior, Junior or Auto chat, also in a turn that only answers; nothing is handed to Senior.
test("a conversation turn works on the plan with its chat's role: Senior's in a Senior chat, Junior's in a Junior chat, and in Auto its routed role, each making and changing plans alike", async t => {
  const f = await planCommand(t);
  // Live: a person in a Senior chat asked "Are you going to do it?"; that turn's ticks were refused as scope changes.
  f.turn({ mode: "senior", resolvedMode: "senior", reason: "conversation", stage: null });
  await f.building();
  await f.write("write", TICKED);
  assert.match(await f.planText(), /- \[x\] Save the supervisor\n {2}Checked: by hand — [^\n]+\n- \[~\] Prove access restrictions/u, "Senior ticks the plan in a conversation turn");
  await f.write("progress-write", "# Progress\n\nThe supervisor is saved.\n");
  assert.equal((await readWorkPlan(f.context)).progressText, "# Progress\n\nThe supervisor is saved.\n");
  // A Junior chat's conversation turn ticks, changes the scope and makes a plan, as Senior's does.
  f.turn({ mode: "junior", resolvedMode: "junior", reason: "conversation", stage: null });
  await f.write("write", PLAN);
  assert.equal(await f.planText(), `Status: active\n${PLAN}`);
  await f.write("write", `${PLAN}- [ ] A new item\n`);
  assert.equal(await f.planText(), `Status: active\n${PLAN}- [ ] A new item\n`, "Junior changes the plan's scope");
  await f.write("new", OTHER_PLAN);
  assert.equal(await f.planText(), `Status: active\n${OTHER_PLAN}`, "Junior makes a plan");
  // In Auto, the turn's role is the one Router gave it, and Junior's makes a plan as Senior's does.
  f.turn({ mode: "auto", resolvedMode: "junior", reason: "conversation", stage: null });
  await f.write("new", PLAN);
  assert.equal(await f.planText(), `Status: active\n${PLAN}`, "Auto's Junior makes a plan");
  await f.building();
  await f.write("write", TICKED);
  assert.match(await f.planText(), /- \[x\] Save the supervisor/u);
  // There is no plan handoff to Senior any more.
  await assert.rejects(f.plan({ operation: "handoff" }), { code: "vibe64_work_plan_operation_unknown" });
});

test("only the plan's Review and Deslop completes a plan through the plan command: Senior's turns and Auto's Senior check of a review Junior did are refused", async t => {
  const f = await planCommand(t);
  f.turn({ mode: "senior", resolvedMode: "senior", reason: "implementation", stage: "implementation", workflow: true });
  await f.building();
  await f.write("write", PLAN.replace(/- \[ \] (.+)/gu, "- [x] $1\n  Checked: by hand — shown on screen only: checked it there"));
  const complete = async () => {
    const read = await f.plan({ operation: "read" });
    return f.plan({ operation: "complete", expectedRevision: read.revision, expectedProgressRevision: read.progressRevision });
  };
  for (const fields of [
    { mode: "senior", resolvedMode: "senior", reason: "implementation", stage: "implementation", workflow: true },
    { mode: "senior", resolvedMode: "senior", reason: "conversation", stage: null },
    // Auto's Senior verifies a review the person had Junior do: a review, but not the plan's.
    { mode: "auto", resolvedMode: "junior", reason: "review", stage: "review", workflow: true, followup: { messageId: "followup-1" } }
  ]) {
    f.turn(fields);
    await assert.rejects(complete(), { code: "vibe64_work_plan_review_completes" }, JSON.stringify(fields));
    assert.equal((await readWorkPlan(f.context)).status, "active");
  }
  f.turn({ mode: "auto", resolvedMode: "junior", reason: "implementation", stage: "review", workflow: true, planReview: true,
    planInvolved: true, followup: { messageId: "followup-2" } });
  // It records what checks each item, then completes the plan.
  await coverItems(f.context);
  await complete();
  assert.equal((await readWorkPlan(f.context)).status, "completed", "the plan's Review and Deslop completes it");
});

test("the plan command reads no pass list from Genesis: a plan has no Passes section, so its heading is ordinary plan text", async t => {
  const listed = [];
  const f = await planCommand(t, { connected: ["ui-kit", "billing"], listPasses: async (options) => {
    listed.push(options);
    return { unavailable: null, passes: GENESIS_PASSES, master: GENESIS_MASTER_PASS };
  } });
  f.turn({ mode: "senior", resolvedMode: "senior", reason: "conversation", stage: null });
  await f.write("write", `${PLAN}\n## Passes\n\n- [ ] Not a pass name\n`);
  assert.match(await f.planText(), /- \[ \] Not a pass name/u, "no pass name is checked");
  assert.deepEqual(listed, []);
});

// A Genesis pass the person started (Run in Passes, the Master pass among them) makes and builds its own plan as Senior,
// as Genesis's deep run and Master pass have it do; Deslop and the UI pass keep their own rules and only tick.
test("a Genesis pass's turn makes and changes its plan as Senior; a Deslop or UI pass turn still may not", async t => {
  const f = await planCommand(t);
  for (const task of ["security-pass", "master-pass"]) {
    f.turn({ mode: "senior", resolvedMode: "senior", task, reason: "review", stage: "implementation", workflow: true });
    await f.write("new", OTHER_PLAN);
    assert.equal(await f.planText(), `Status: active\n${OTHER_PLAN}`, `${task} makes a plan`);
    await f.write("write", `${OTHER_PLAN}- [ ] A new item\n`);
    assert.equal(await f.planText(), `Status: active\n${OTHER_PLAN}- [ ] A new item\n`, `${task} changes its scope`);
    await f.write("new", PLAN);
  }
  for (const task of ["deslop", "ui-pass"]) {
    f.turn({ mode: "senior", resolvedMode: "senior", task, reason: "review", stage: null });
    await assert.rejects(f.write("new", OTHER_PLAN), { code: "vibe64_work_plan_read_only" }, task);
    assert.equal(await f.planText(), `Status: active\n${PLAN}`, `${task} made no plan`);
  }
});

// The catch-up review (23 Dec 2026): Deslop or the UI pass Run from Passes (or a suggestion's Run) sends Genesis's request
// by name (genesisTask), which Genesis runs as a deep run whose checklist is the host's plan; only a typed "Deslop" or UI
// pass stays outside the plan. A read-only role refused the run its plan, so it could never finish or be recorded.
test("Deslop and the UI pass run by name from Passes make and change their deep run's plan; typed ones still may not", async t => {
  const f = await planCommand(t);
  for (const [task, message] of [["deslop", "Deslop the whole app."], ["ui-pass", "UI pass the whole app."]]) {
    f.turn({ mode: "senior", resolvedMode: "senior", task, reason: "review", stage: null, input: { genesisTask: task, message } });
    await f.write("new", OTHER_PLAN);
    assert.equal(await f.planText(), `Status: active\n${OTHER_PLAN}`, `${task} from Passes makes its plan`);
    await f.write("write", `${OTHER_PLAN}- [ ] A new item\n`);
    assert.equal(await f.planText(), `Status: active\n${OTHER_PLAN}- [ ] A new item\n`, `${task} from Passes changes its scope`);
    await f.write("new", PLAN);
  }
  for (const [task, message] of [["deslop", "Deslop"], ["ui-pass", "UI pass"]]) {
    f.turn({ mode: "senior", resolvedMode: "senior", task, reason: "review", stage: null, input: { message } });
    await assert.rejects(f.write("new", OTHER_PLAN), { code: "vibe64_work_plan_read_only" }, `typed ${task}`);
    assert.equal(await f.planText(), `Status: active\n${PLAN}`, `typed ${task} made no plan`);
  }
});

// The owner, 23 Dec 2026 (provisional): a level is only a model choice, so a Custom chat makes and changes plans as a
// Senior or Junior chat does, and so does a pass the person types rather than Runs from Passes, which carries no task.
test("a Custom chat's turn and a typed pass's turn make and change plans; Deslop in a Custom chat still may not", async t => {
  const f = await planCommand(t);
  for (const fields of [
    { mode: "custom", resolvedMode: "custom", reason: "conversation", stage: null },
    { mode: "custom", resolvedMode: "custom", reason: "", stage: "implementation", workflow: true, input: { message: "Security pass" } },
    { mode: "junior", resolvedMode: "junior", reason: "", stage: "implementation", workflow: true, input: { message: "Security pass" } }
  ]) {
    f.turn(fields);
    await f.write("new", OTHER_PLAN);
    assert.equal(await f.planText(), `Status: active\n${OTHER_PLAN}`, `makes a plan: ${JSON.stringify(fields)}`);
    await f.write("write", `${OTHER_PLAN}- [ ] A new item\n`);
    assert.equal(await f.planText(), `Status: active\n${OTHER_PLAN}- [ ] A new item\n`, `changes its scope: ${JSON.stringify(fields)}`);
    await f.write("new", PLAN);
  }
  f.turn({ mode: "custom", resolvedMode: "custom", task: "deslop", reason: "review", stage: null });
  await assert.rejects(f.write("new", OTHER_PLAN), { code: "vibe64_work_plan_read_only" });
  assert.equal(await f.planText(), `Status: active\n${PLAN}`);
});

// The owner, 25 Nov 2026 ("THIS IS DRIVING ME BANANAS!!"): no turn is ever refused a tick. Every turn of the AI updates
// ticks, State lines and Progress, Deslop or the UI pass the person started on its own, a repair chat and a turn whose
// request has ended included; only making, reopening or archiving a plan, and its scope, stay a Senior, Junior or Custom turn's.
test("every turn saves ticks and Progress; a turn without plan rights is refused a new plan and a scope change, saying which turn it is", async t => {
  const f = await planCommand(t);
  const cases = [
    [{ mode: "senior", resolvedMode: "senior", task: "deslop", reason: "review", stage: null },
      /^This turn runs Deslop, which the person started on its own, outside the plan, so /u],
    [{ mode: "senior", resolvedMode: "senior", task: "ui-pass", reason: "review", stage: null },
      /^This turn runs the UI pass, which the person started on its own, outside the plan, so /u],
    [{ mode: "senior", resolvedMode: "senior", status: "complete" }, /^This turn belongs to no running request of this chat, so /u],
    [{ mode: "senior", resolvedMode: "senior", status: "working", delivery: "uncertain" }, /^This turn belongs to no running request of this chat, so /u],
    [{ mode: "fix", resolvedMode: "fix", stage: null }, /chat, so /u]
  ];
  for (const [fields, words] of cases) {
    f.turn(fields);
    await f.write("write", TICKED);
    assert.match(await f.planText(), /- \[x\] Save the supervisor\n {2}Checked: by hand — [^\n]+\n- \[~\] Prove access restrictions/u, JSON.stringify(fields));
    await f.write("progress-write", "# Progress\n\nTicked.\n");
    assert.equal((await readWorkPlan(f.context)).progressText, "# Progress\n\nTicked.\n", JSON.stringify(fields));
    await f.write("write", PLAN);
    for (const [operation, text] of [["write", `${PLAN}- [ ] A new item\n`], ["new", OTHER_PLAN]]) {
      await assert.rejects(f.write(operation, text), (error) => {
        assert.equal(error.code, "vibe64_work_plan_read_only", error.message);
        assert.match(error.message, words);
        assert.match(error.message, /, so it can update ticks, State lines and Progress but can't make, reopen or archive a plan or change its scope: that was not saved\./u);
        assert.match(error.message, /Do not repeat the plan command\.$/u);
        return true;
      }, `${operation} ${JSON.stringify(fields)}`);
    }
    assert.equal(await f.planText(), `Status: active\n${PLAN}`, "the new plan was not made");
  }
});

// 23 Dec 2026: a Master pass's plan reads timed out for minutes, and the editor's log said nothing of them. Each plan
// command logs one line as it ends, a refused one too: its operation, how long it took and its outcome, never the plan.
test("each plan command logs one line as it ends: its operation, its time and its outcome, never the plan's text", async t => {
  const lines = [];
  const logger = { ...silentLogger, info: (fields, message) => lines.push({ fields, message }) };
  const f = await planCommand(t, { logger });
  f.turn({ mode: "senior", resolvedMode: "senior", reason: "implementation", stage: "implementation", workflow: true });
  await f.plan({ operation: "read" });
  await assert.rejects(f.plan({ operation: "write", text: OTHER_PLAN, expectedRevision: "stale", expectedProgressRevision: "" }),
    { code: "vibe64_work_plan_changed" });
  const planLines = lines.filter((line) => line.fields.event === "vibe64.agent_session_command.plan");
  assert.deepEqual(planLines.map(({ fields }) => [fields.operation, fields.ok, fields.code]),
    [["read", true, ""], ["write", false, "vibe64_work_plan_changed"]]);
  for (const { fields } of planLines) assert.ok(Number.isFinite(fields.durationMs) && fields.durationMs >= 0);
  assert.ok(!JSON.stringify(planLines).includes("Contact threads"), "the plan's text is never logged");
});

// 23 Dec 2026, after hot patch 8d78ebf: plan reads of Master passes still took 9 to 15 s, and their info lines never
// reached the journal. A plan command over 2 s logs its line at warn, with each stage's time (`other`: what no stage
// names), so they add up to the command's; a faster one logs its line as before.
test("a plan command over 2 s logs at warn with its stages' times, which add up to its time; a faster one logs as before", async t => {
  const lines = [];
  const logger = { ...silentLogger, info: (fields, message) => lines.push({ level: "info", fields, message }),
    warn: (fields, message) => lines.push({ level: "warn", fields, message }) };
  let at = 0;
  let step = 0;
  // The clock moves only while the command reads the chat's routing request, before it takes the plan's lock.
  const f = await planCommand(t, { logger, now: () => at, onRequestRead: () => { at += step; } });
  f.turn({ mode: "senior", resolvedMode: "senior", reason: "implementation", stage: "implementation", workflow: true });
  await f.plan({ operation: "read" });
  step = 2500;
  await f.plan({ operation: "read" });
  const planLines = lines.filter((line) => line.fields.event === "vibe64.agent_session_command.plan");
  assert.deepEqual(planLines.map(({ level, fields }) => [level, fields.operation, fields.ok, fields.durationMs]),
    [["info", "read", true, 0], ["warn", "read", true, 2500]]);
  assert.equal(planLines[0].fields.stages, undefined, "a fast command's line is as before");
  const { stages } = planLines[1].fields;
  assert.deepEqual(stages, { session: 2500, lock: 0, plan: 0, deepRun: 0, other: 0 });
  assert.ok(!JSON.stringify(planLines).includes("Reporting tree"), "the plan's text is never logged");
});

// The stages never overlap: a stage's time inside another's is its own, and the plan's lock's wait is apart from the
// work under it (`lock` and `plan`), as withWorkPlan times them.
test("a plan command's stages time the wait for a lock apart from the work under it", async () => {
  let at = 0;
  const stages = createPlanStages(() => at);
  const queue = createKeyedQueue();
  const held = Promise.withResolvers();
  const holding = queue.run("plan", () => held.promise);
  const waiting = stages.time("lock", () => queue.run("plan", () => stages.time("plan", async () => { at += 30; })));
  at += 400;
  held.resolve();
  await holding;
  await waiting;
  await stages.time("counts", async () => {
    at += 5;
    await stages.time("coverageIndex", async () => { at += 7; });
    at += 3;
  });
  assert.deepEqual(stages.spent(), { lock: 400, plan: 30, counts: 8, coverageIndex: 7 });
});
