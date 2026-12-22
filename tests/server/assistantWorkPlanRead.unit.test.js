import { silentLogger } from "@jskit-ai/kernel/server/runtime/logger";
import assert from "node:assert/strict";
import test from "node:test";
import fs, { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import os from "node:os";
import path from "node:path";
import { createVibe64SessionStore } from "@local/vibe64-runtime/server/sessionStore";
import { createService } from "../../packages/vibe64-terminals/src/server/service.js";
import { terminalsServiceCollaborators } from "../fixtures/terminalsServiceCollaborators.js";
import { __testables, planProgressUpgradeChanges, queueAdd } from "../../packages/vibe64-terminals/src/server/assistantWorkPlan.js";
import process from "node:process";
import { configureStudioProjectContext } from "@local/vibe64-core/server/studioProjectContext";

// The server configures the Studio project context before any feature reads it.
configureStudioProjectContext({ env: process.env });

const { workPlanPath } = __testables;

test("plan service reads the actual session without AI and preserves private renewal access", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-plan-read-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const store = createVibe64SessionStore({ projectContextRoot: root, projectRuntimeRoot: path.join(root, "runtime") });
  const sessionId = "plan-session";
  await store.createSession({ sessionId, runtimeKind: "genesis" });
  const runtime = { stateRoot: root, store, getSession: (id) => store.readSession(id), getSessionWithoutSource(sessionId) { return this.getSession(sessionId); } };
  const unused = () => assert.fail("Reading a plan must not inspect or change project configuration.");
  const service = createService(terminalsServiceCollaborators({ env: {}, logger: silentLogger, project: { createRuntime: async () => runtime, createRuntimeWithoutSource(options) { return this.createRuntime(options); },
    createSessionStore: async () => store, readCurrentProject: unused, readEnv: unused,
    runInProjectContext: unused, saveEnvUserValues: unused },
    codexTerminalController: { codexAppServerProviderFactory() { assert.fail("Reading a plan must not start AI."); } } }));
  assert.deepEqual(await service.readSessionWorkPlan(sessionId), { ok: true, sessionId, available: false, current: null, history: [], queue: { entries: [], paused: false, reason: "" } });
  const context = { runtime, session: await store.readSession(sessionId) };
  const file = workPlanPath(context);
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, "Status: active\nKeep whitespace 🙂\n  ");
  // Necessary persisted-format fixture adaptation: explicit offline publication, never a reader backfill.
  for (const patch of planProgressUpgradeChanges([{ name: "current.md", text: "Status: active\nKeep whitespace 🙂\n  " }])) {
    const destination = path.join(path.dirname(file), patch.name);
    if (patch.text === null) await rm(destination);
    else { await mkdir(path.dirname(destination), { recursive: true }); await writeFile(destination, patch.text); }
  }

  const first = await service.readSessionWorkPlan(sessionId, { limit: 10 });
  assert.equal(first.ok, true);
  assert.equal(first.available, true);
  const next = await service.readSessionWorkPlan(sessionId, { offset: first.nextOffset, expectedRevision: first.revision });
  assert.equal(first.text + next.text, "Status: active\nKeep whitespace 🙂\n  ");
  assert.equal((await service.readSessionWorkPlan(sessionId, { offset: 1 })).code, "vibe64_work_plan_revision_required");
  const stale = await service.archiveSessionWorkPlan(sessionId, { expectedRevision: "f".repeat(64) });
  assert.equal(stale.code, "vibe64_work_plan_changed");
  assert.equal((await service.readSessionWorkPlan(sessionId)).available, true);
  await store.writeMetadataValue(sessionId, "assistant_routing_request", JSON.stringify({ schemaVersion: 8, status: "working", delivery: "pending", stage: "review", workflow: true }));
  const busy = await service.archiveSessionWorkPlan(sessionId, { expectedRevision: first.revision });
  assert.equal(busy.ok, false);
  assert.match(busy.error, /review to finish/);
  await store.writeMetadataValue(sessionId, "assistant_routing_request", JSON.stringify({ schemaVersion: 8, status: "complete", delivery: "accepted" }));
  const archived = await service.archiveSessionWorkPlan(sessionId, { expectedRevision: first.revision });
  assert.equal(archived.ok, true);
  assert.equal(archived.available, false);
  assert.equal(archived.current, null);
  assert.equal(archived.history.length, 1);
  assert.equal(archived.history[0].status, "active", "archiving is not completion");
  assert.equal((await service.readSessionWorkPlan(sessionId, { archiveId: archived.history[0].id })).text,
    "Status: active\nKeep whitespace 🙂\n  ");
  await store.writeMetadataValue(sessionId, "assistant_routing_request", JSON.stringify({ schemaVersion: 8, status: "working", delivery: "pending", stage: "review", workflow: true }));
  assert.match((await service.restoreSessionWorkPlan(sessionId, { archiveId: archived.history[0].id })).error, /review to finish/);
  assert.equal((await service.readSessionWorkPlan(sessionId)).current, null);
  await store.writeMetadataValue(sessionId, "assistant_routing_request", JSON.stringify({ schemaVersion: 8, status: "complete", delivery: "accepted" }));
  const restored = await service.restoreSessionWorkPlan(sessionId, { archiveId: archived.history[0].id });
  assert.equal(restored.ok, true);
  assert.equal(restored.status, "active");
  assert.equal(restored.text, "Status: active\nKeep whitespace 🙂\n  ");
  assert.deepEqual(restored.history, []);
  assert.match((await service.restoreSessionWorkPlan(sessionId, { archiveId: archived.history[0].id })).error, /already a current plan/);
  await writeFile(store.paths(sessionId).statusPath, "renewal_pending\n");
  const hidden = await service.readSessionWorkPlan(sessionId);
  assert.equal(hidden.ok, false);
  assert.equal(hidden.code, "vibe64_session_renewal_private");
  assert.equal(hidden.text, undefined);
  assert.equal((await service.restoreSessionWorkPlan(sessionId, { archiveId: archived.history[0].id })).code, "vibe64_session_renewal_private");
});

async function archivedPlanFixture(t, sessionId) {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-plan-history-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const store = createVibe64SessionStore({ projectContextRoot: root, projectRuntimeRoot: path.join(root, "runtime") });
  await store.createSession({ sessionId, runtimeKind: "genesis" });
  const runtime = { stateRoot: root, store, getSession: (id) => store.readSession(id), getSessionWithoutSource(id) { return this.getSession(id); } };
  const unused = () => assert.fail("Reading a plan must not inspect or change project configuration.");
  const service = createService(terminalsServiceCollaborators({ env: {}, logger: silentLogger, project: { createRuntime: async () => runtime, createRuntimeWithoutSource(options) { return this.createRuntime(options); },
    createSessionStore: async () => store, readCurrentProject: unused, readEnv: unused,
    runInProjectContext: unused, saveEnvUserValues: unused },
    codexTerminalController: { codexAppServerProviderFactory() { assert.fail("Reading a plan must not start AI."); } } }));
  const context = { runtime, session: await store.readSession(sessionId) };
  const file = workPlanPath(context);
  const text = "# Keep the tally\nStatus: completed\n- [x] Count\n- [~] Recount\n- [ ] Reset\n";
  // Necessary persisted-format fixture adaptation: explicit offline publication, never a reader backfill.
  for (const patch of planProgressUpgradeChanges([{ name: "current.md", text }])) {
    const destination = path.join(path.dirname(file), patch.name);
    if (patch.text !== null) { await mkdir(path.dirname(destination), { recursive: true }); await writeFile(destination, patch.text); }
  }
  await store.writeMetadataValue(sessionId, "assistant_routing_request", JSON.stringify({ schemaVersion: 8, status: "complete", delivery: "accepted" }));
  return { context, file, service, text };
}

test("plan history reads an archived plan in full once and again only when its files change", async (t) => {
  const sessionId = "plan-history";
  const { file, service, text } = await archivedPlanFixture(t, sessionId);
  const current = await service.readSessionWorkPlan(sessionId);
  const archived = await service.archiveSessionWorkPlan(sessionId, { expectedRevision: current.revision });
  assert.equal(archived.ok, true, archived.error);
  const [entry] = archived.history;
  // History counts built (half-ticked or proven) and proven items of every requirement.
  assert.deepEqual([entry.title, entry.status, entry.built, entry.checked, entry.total], ["Keep the tally", "completed", 2, 1, 3]);
  const document = path.join(path.dirname(file), "plan", `${entry.revision}.md`);
  const opened = [];
  const realOpen = fs.open;
  fs.open = async (target, ...rest) => {
    opened.push(String(target));
    return realOpen(target, ...rest);
  };
  syncBuiltinESMExports();
  try {
    for (let index = 0; index < 3; index += 1) assert.deepEqual((await service.readSessionWorkPlan(sessionId)).history, archived.history);
    assert.equal(opened.filter(target => target === document).length, 0, "An unchanged archived plan is not read again.");
    await writeFile(document, text.replace("Count", "Count again"));
    // A changed archived plan is read and checked again: it is left out of History and its changed document is
    // named, and the plan itself keeps working.
    const changed = await service.readSessionWorkPlan(sessionId);
    assert.equal(changed.ok, true, changed.error);
    assert.deepEqual(changed.history, [], "A changed archived plan is read and checked again.");
    assert.deepEqual(changed.planFileProblems, [{ path: document, problem: "it is missing or no longer matches its saved plan" }]);
    assert.ok(changed.warning.includes(document), "the warning names the changed document");
  } finally {
    fs.open = realOpen;
    syncBuiltinESMExports();
  }
});

test("a plan summary read names the current plan, its step and history without the plan's text", async (t) => {
  const sessionId = "plan-summary";
  const { service } = await archivedPlanFixture(t, sessionId);
  const current = await service.readSessionWorkPlan(sessionId);
  const summary = await service.readSessionWorkPlan(sessionId, { summary: true });
  // With no record of the AI bringing it up to date (a plan from before that record), it was last updated when saved.
  assert.ok(Number.isFinite(Date.parse(summary.current.updatedAt)), summary.current.updatedAt);
  assert.deepEqual(summary, {
    ok: true, sessionId, available: true, history: [], queue: { entries: [], paused: false, reason: "" },
    current: { title: "Keep the tally", status: "completed", revision: current.revision, progressRevision: current.progressRevision,
      step: { step: "completed" }, updatedAt: summary.current.updatedAt, updatedHow: "saved" }
  });
  const archived = await service.archiveSessionWorkPlan(sessionId, { expectedRevision: current.revision });
  assert.deepEqual(await service.readSessionWorkPlan(sessionId, { summary: true }),
    { ok: true, sessionId, available: false, current: null, history: archived.history, queue: { entries: [], paused: false, reason: "" } });
});

test("a plan read shows who queued each plan by name only, and a hand archive names the next queued plan", async (t) => {
  const sessionId = "plan-queued";
  const { context, service } = await archivedPlanFixture(t, sessionId);
  const ada = { id: "user-7", name: "Ada", username: "ada", role: "owner", email: "ada@example.com" };
  const queuedText = (title) => `# ${title}\n\n- [ ] 1. Part\n  Depends on: none\n  Tests: \`tests/server/a.test.js\`\n`;
  const { entry } = await queueAdd(context, { text: queuedText("Registers, part 2"), queuedBy: ada });
  await queueAdd(context, { text: queuedText("Registers, part 3"), queuedBy: ada });
  const current = await service.readSessionWorkPlan(sessionId);
  assert.deepEqual(current.queue.entries.map((queued) => [queued.title, queued.queuedBy]),
    [["Registers, part 2", { id: "user-7", name: "Ada" }], ["Registers, part 3", { id: "user-7", name: "Ada" }]]);
  assert.deepEqual((await service.readSessionWorkPlan(sessionId, { summary: true })).queue, current.queue);
  assert.deepEqual((await service.readSessionWorkPlan(sessionId, { queueId: entry.id })).queued.queuedBy, { id: "user-7", name: "Ada" });
  const archived = await service.archiveSessionWorkPlan(sessionId, { expectedRevision: current.revision });
  assert.equal(archived.ok, true, archived.error);
  assert.ok(archived.notice.endsWith(" Next queued: Registers, part 2. Resume queue starts it."), archived.notice);
});
