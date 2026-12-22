import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { silentLogger } from "@jskit-ai/kernel/server/runtime/logger";
import { createAgentSessionCommandService } from "../../packages/vibe64-terminals/src/server/agentSessionCommand.js";
import { manageWorkPlan, readWorkPlan } from "../../packages/vibe64-terminals/src/server/assistantWorkPlan.js";
import { GENESIS_MASTER_PASS, GENESIS_PASSES } from "../fixtures/genesisPasses.js";
import { coverItems } from "../fixtures/planItemCoverage.js";

// Which plan changes the agent's plan command takes from the turn it runs in: the role comes from the chat's saved
// routing request, as `vibe64-helper plan` reaches it, never from the command's input.
const PLAN = "# Reporting tree\n\n- [ ] Save the supervisor\n- [ ] Prove access restrictions\n";
// A full tick carries its proof (only proven items go to Review and Deslop): here a Checked line by hand.
const TICKED = PLAN.replace("- [ ] Save the supervisor", "- [x] Save the supervisor\n  Checked: by hand — shown on a manager's screen only: saved one there")
  .replace("- [ ] Prove", "- [~] Prove");
const OTHER_PLAN = "# Contact threads\n\n- [ ] One thread per contact\n";
const SCOPE_REFUSAL = /Only Senior can change the scope/u;

async function planCommand(t, { connected = [], listPasses } = {}) {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-plan-turn-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const sessionId = "test-session";
  const sessionRoot = path.join(root, sessionId);
  const source = path.join(root, "sessions", "active", sessionId, "source");
  await mkdir(source, { recursive: true });
  const paths = () => ({ sessionRoot, conversationsRoot: path.join(sessionRoot, "conversations") });
  const context = { session: { sessionId }, runtime: { store: { paths } } };
  let request = null;
  const handoffs = [];
  const commit = "a".repeat(40);
  const copies = connected.length ? JSON.stringify(Object.fromEntries(connected.map((name) => [name, {
    repository: `example/${name}`, branch: "main", path: path.join(path.dirname(source), "connected", name), baseCommit: commit, canonicalCommit: commit
  }]))) : undefined;
  const metadataValues = { assistant_routing_request: () => JSON.stringify(request), connected_copies: () => copies };
  const store = { paths,
    readMetadataValue: async (_id, name) => metadataValues[name]?.(),
    writeMetadataValue: async () => {},
    readSessionSourceDescriptor: async () => ({ sessionId,
      metadata: { source_kind: "session_clone", source_path: source, source_path_authority: "managed_session_source" } }) };
  const service = createAgentSessionCommandService({ waitForWorkspaceSetup: () => null, logger: silentLogger, project: {
    createSessionStore: async () => store, readCurrentProject: async () => ({ slug: "project", projectRoot: root }),
    runInProjectContext: async (_slug, callback) => callback()
  }, publishSessionChanged: async () => {}, handPlanToSenior: async (_id, input) => { handoffs.push(input); return { ok: true }; },
  startPlan: async () => ({ ok: true, state: "building", started: true }),
  ...(listPasses ? { listPasses } : {}) });
  t.after(() => service.closeAllForSession(sessionId));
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
    context, plan, write, handoffs, source,
    // The chat's running request: its turn is working, delivered and accepted unless the fields say otherwise.
    turn: (fields) => { request = { schemaVersion: 8, messageId: "request-1", turnId: "turn-1", status: "working", delivery: "accepted", ...fields }; },
    planText: async () => (await readWorkPlan(context)).text
  };
}

test("a conversation turn works on the plan with its chat's role: Senior's in a Senior chat, Junior's in a Junior chat, and in Auto its routed role with Senior's changes handed over", async t => {
  const f = await planCommand(t);
  // Live: a person in a Senior chat asked "Are you going to do it?"; that turn's ticks were refused as scope changes.
  f.turn({ mode: "senior", resolvedMode: "senior", reason: "conversation", stage: null });
  await f.write("write", TICKED);
  assert.match(await f.planText(), /- \[x\] Save the supervisor\n {2}Checked: by hand — [^\n]+\n- \[~\] Prove access restrictions/u, "Senior ticks the plan in a conversation turn");
  await f.write("progress-write", "# Progress\n\nThe supervisor is saved.\n");
  assert.equal((await readWorkPlan(f.context)).progressText, "# Progress\n\nThe supervisor is saved.\n");
  // A Junior chat's conversation turn keeps Junior's ticks and Progress, and its own refusal of the rest.
  f.turn({ mode: "junior", resolvedMode: "junior", reason: "conversation", stage: null });
  await f.write("write", PLAN);
  assert.equal(await f.planText(), `Status: active\n${PLAN}`);
  await assert.rejects(f.write("new", OTHER_PLAN), (error) => {
    assert.equal(error.code, "vibe64_work_plan_senior_required");
    assert.match(error.message, /^This is a Junior chat: it can update a plan's checklist marks and Progress, but only Senior creates a plan/u);
    return true;
  });
  // In Auto, a conversation turn ticks with the role Router gave it; a plan Junior's turn makes goes to Senior's
  // planning turn, and Senior's conversation turn still hands a plan request over, as before.
  f.turn({ mode: "auto", resolvedMode: "junior", reason: "conversation", stage: null });
  await f.write("write", TICKED);
  assert.match(await f.planText(), /- \[x\] Save the supervisor/u);
  await assert.rejects(f.write("new", OTHER_PLAN), { code: "vibe64_work_plan_handed_to_senior" });
  assert.deepEqual(f.handoffs.map(({ operation }) => operation), ["new"]);
  f.turn({ mode: "auto", resolvedMode: "senior", reason: "conversation", stage: null });
  await f.write("write", PLAN);
  assert.equal(await f.planText(), `Status: active\n${PLAN}`);
  assert.equal((await f.plan({ operation: "handoff" })).handedTo, "senior");
  assert.deepEqual(f.handoffs.map(({ operation }) => operation), ["new", "handoff"]);
});

test("only the plan's Review and Deslop completes a plan through the plan command: Senior's turns and Auto's Senior check of a review Junior did are refused", async t => {
  const f = await planCommand(t);
  f.turn({ mode: "senior", resolvedMode: "senior", reason: "implementation", stage: "implementation", workflow: true });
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

// The owner, 25 Nov 2026 ("THIS IS DRIVING ME BANANAS!!"): no turn is ever refused a tick. Every turn of the AI updates
// ticks, State lines and Progress, a pass the person started on its own, a Custom or repair chat and a turn whose
// request has ended included; only making, reopening or archiving a plan, and its scope, stay Senior's.
test("every turn saves ticks and Progress; a turn without plan rights is refused only a new plan, saying which turn it is, and a scope change as Junior is", async t => {
  const f = await planCommand(t);
  const cases = [
    [{ mode: "senior", resolvedMode: "senior", task: "deslop", reason: "review", stage: null },
      /^This turn runs Deslop, which the person started on its own, outside the plan, so /u],
    [{ mode: "senior", resolvedMode: "senior", task: "security-pass", reason: "review", stage: null },
      /^This turn runs the pass security-pass, which the person started on its own, outside the plan, so /u],
    [{ mode: "senior", resolvedMode: "senior", status: "complete" }, /^This turn belongs to no running request of this chat, so /u],
    [{ mode: "senior", resolvedMode: "senior", status: "working", delivery: "uncertain" }, /^This turn belongs to no running request of this chat, so /u],
    [{ mode: "custom", resolvedMode: "custom", stage: "implementation" }, /^This is a Custom chat, so /u],
    [{ mode: "fix", resolvedMode: "fix", stage: null }, /chat, so /u]
  ];
  for (const [fields, words] of cases) {
    f.turn(fields);
    await f.write("write", TICKED);
    assert.match(await f.planText(), /- \[x\] Save the supervisor\n {2}Checked: by hand — [^\n]+\n- \[~\] Prove access restrictions/u, JSON.stringify(fields));
    await f.write("progress-write", "# Progress\n\nTicked.\n");
    assert.equal((await readWorkPlan(f.context)).progressText, "# Progress\n\nTicked.\n", JSON.stringify(fields));
    await f.write("write", PLAN);
    await assert.rejects(f.write("write", `${PLAN}- [ ] A new item\n`), { code: "vibe64_work_plan_content_senior_only" }, JSON.stringify(fields));
    await assert.rejects(f.write("new", OTHER_PLAN), (error) => {
      assert.equal(error.code, "vibe64_work_plan_read_only", error.message);
      assert.match(error.message, words);
      assert.match(error.message, /, so it can update ticks, State lines and Progress but can't make, reopen or archive a plan: that was not saved\./u);
      assert.match(error.message, /Do not repeat the plan command\.$/u);
      assert.doesNotMatch(error.message, SCOPE_REFUSAL);
      return true;
    }, JSON.stringify(fields));
    assert.equal(await f.planText(), `Status: active\n${PLAN}`, "the new plan was not made");
  }
});
