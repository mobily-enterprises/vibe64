import { silentLogger } from "@jskit-ai/kernel/server/runtime/logger";
import assert from "node:assert/strict";
import test from "node:test";
import fs, { access, mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { spawn } from "node:child_process";
import http from "node:http";
import { syncBuiltinESMExports } from "node:module";
import os from "node:os";
import path from "node:path";
import { createVibe64SessionStore } from "@local/vibe64-runtime/server/sessionStore";
import { createService } from "../../packages/vibe64-terminals/src/server/service.js";
import { terminalsServiceCollaborators } from "../fixtures/terminalsServiceCollaborators.js";
import {
  __testables, manageWorkPlan, planDirectory, planProgressUpgradeChanges, queueAdd, readWorkPlan, readWorkPlanPage, recordPlanFinish
} from "../../packages/vibe64-terminals/src/server/assistantWorkPlan.js";
import { appendPassTicks, createPassLedger } from "../../packages/vibe64-terminals/src/server/passLedger.js";
import * as planFiles from "../../packages/vibe64-terminals/src/server/assistantWorkPlanFiles.js";
import { planCommandSource } from "../../packages/vibe64-terminals/src/server/agentPlanCommand.js";
import process from "node:process";
import { configureStudioProjectContext } from "@local/vibe64-core/server/studioProjectContext";

// The server configures the Studio project context before any feature reads it.
configureStudioProjectContext({ env: { APP_ENV: "test" } });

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

test("plan history reads an archived plan in full once, and again only when its files change once its archive changes", async (t) => {
  const sessionId = "plan-history";
  const { context, file, service, text } = await archivedPlanFixture(t, sessionId);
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
    // History is kept while its archive folder is unchanged: archived documents are content-addressed and never
    // rewritten, so a read checks no archived plan's files.
    assert.deepEqual((await service.readSessionWorkPlan(sessionId)).history, archived.history, "history is kept while the archive is unchanged");
    assert.equal(opened.filter(target => target === document).length, 0, "an unchanged archive's plans are not checked again");
    // The archive changes (a finish recorded beside the archived plan): each archived plan's files are checked again.
    await recordPlanFinish(context, entry.id, { recorded: [], commit: null });
    // A changed archived plan is read and checked again: it is left out of History and its changed document is
    // named, and the plan itself keeps working.
    const changed = await service.readSessionWorkPlan(sessionId);
    // The watched open sees the changed document read, so the zero count above proves a skipped read, not one
    // the watch could not see.
    assert.ok(opened.includes(document), "A changed archived plan is read again through the watched open.");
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

// The agent's plan command on a plan of its own, as the session command server calls it.
async function agentPlanFixture(t, text) {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-plan-agent-read-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const sessionId = "plan-agent-read";
  const context = { session: { sessionId }, runtime: { store: {
    paths: () => ({ sessionRoot: path.join(root, sessionId), conversationsRoot: path.join(root, sessionId, "conversations") })
  } } };
  await manageWorkPlan(context, { operation: "new", text }, "senior");
  return { context, agent: (input) => manageWorkPlan(context, input, "junior", { agent: true }) };
}
const LONG_PLAN = "# A long plan\n\n" + Array.from({ length: 2500 }, (_, index) =>
  `- [ ] ${index + 1}. Keep part ${index + 1} of the ledger in order\n  Tests: \`tests/server/ledger.test.js\`\n`).join("");

test("a plan tick needs only the current revisions, never a read of every page; a stale revision is still refused", async (t) => {
  const f = await agentPlanFixture(t, LONG_PLAN);
  const page = await readWorkPlanPage(f.context, { limit: 100 });
  assert.equal(page.hasMore, true);
  const pair = { expectedRevision: page.revision, expectedProgressRevision: page.progressRevision };
  const saved = await f.agent({ operation: "progress-write", progressText: "# Progress\n\nPart 1 is next.\n", ...pair });
  assert.equal((await readWorkPlan(f.context)).progressText, "# Progress\n\nPart 1 is next.\n");
  await assert.rejects(f.agent({ operation: "progress-write", progressText: "# Progress\n\nStale.\n", ...pair }), { code: "vibe64_work_plan_progress_changed" });
  const current = { expectedRevision: saved.revision, expectedProgressRevision: saved.progressRevision };
  // A readThrough that is given is still checked.
  await assert.rejects(f.agent({ operation: "progress-write", progressText: "# Progress\n\nWrong.\n", ...current, readThrough: "f".repeat(64) }),
    { code: "vibe64_work_plan_read_through_required" });
  await f.agent({ operation: "write", text: LONG_PLAN.replace("- [ ] 1. Keep", "- [~] 1. Keep"), ...current });
  await assert.rejects(f.agent({ operation: "write", text: LONG_PLAN, ...current }), { code: "vibe64_work_plan_changed" });
  assert.match((await readWorkPlan(f.context)).text, /- \[~\] 1\. Keep part 1 /u);
});

test("plan pages are 20 KB, a limit up to the plan's size is read, and all: true returns the whole plan in one answer", async (t) => {
  const f = await agentPlanFixture(t, LONG_PLAN);
  const plan = await readWorkPlan(f.context);
  assert.ok(Buffer.byteLength(plan.text) > 200 * 1024, "a 200 KB plan");
  const first = await f.agent({ operation: "read" });
  assert.equal(planFiles.PAGE_LIMIT, 20 * 1024, "the page limit is one exported value");
  assert.equal(Array.from(first.text).length, 20 * 1024, "the default page is 20 KB");
  assert.equal(first.nextOffset, 20 * 1024);
  const wide = await f.agent({ operation: "read", limit: 64 * 1024 });
  assert.equal(wide.nextOffset, 64 * 1024, "a 64 KB limit is accepted");
  assert.equal((await f.agent({ operation: "read", limit: planFiles.PLAN_LIMIT })).nextOffset, planFiles.PLAN_LIMIT > first.totalCharacters ? first.totalCharacters : planFiles.PLAN_LIMIT);
  const whole = await f.agent({ operation: "read", all: true });
  assert.equal(whole.text, plan.text);
  assert.equal(whole.progressText, plan.progressText);
  assert.deepEqual([whole.hasMore, whole.revision, whole.progressRevision], [false, plan.revision, plan.progressRevision]);
  assert.ok(whole.readThrough, "the whole read is read through");
  // A limit out of bounds is refused, naming the bounds.
  for (const limit of [0, planFiles.PLAN_LIMIT + 1]) {
    await assert.rejects(f.agent({ operation: "read", limit }), (error) => {
      assert.equal(error.code, "vibe64_work_plan_page_bounds_invalid");
      assert.equal(error.message, `A plan page's limit is 1 to ${planFiles.PLAN_LIMIT} characters and its offset 0 or more, whole numbers; to read the whole Plan and Progress at once, read with all: true (vibe64-helper plan read --all).`);
      return true;
    });
  }
});

test("plan read refuses a field it doesn't read, naming the ones it does", async (t) => {
  const f = await agentPlanFixture(t, LONG_PLAN);
  await assert.rejects(f.agent({ operation: "read", page: 2 }), (error) => {
    assert.equal(error.code, "vibe64_command_input_unread");
    assert.match(error.message, /^plan read does not read page: nothing changed\. It takes offset, limit, /u);
    return true;
  });
});

// The agent's plan command as an engine runs it: the helper's own process, with its own TMPDIR, against a session
// control that answers as the session command server does (the plan's answer, its first page with the open pass's
// ledger counts, then the workflow). Claude shows a command's output whole up to 30,000 characters and cuts a Read line
// over 2,000; Codex shows 10 KiB (23 Dec 2026: a 32 KB page printed about 34,000 characters with its revision after the
// text, and read --all of a 225 KB plan was one 230 KB line).
// `extra` joins every answer the control gives (history, item checks), as the server's would.
async function helperAgainst(t, f, extra = {}) {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-plan-helper-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const helper = path.join(root, "vibe64-plan.mjs");
  await writeFile(helper, planCommandSource("VIBE64_TEST_PLAN_CONTROL", ""));
  const socketPath = path.join(root, "control.sock");
  const server = http.createServer((request, response) => {
    let body = "";
    request.setEncoding("utf8").on("data", (chunk) => { body += chunk; });
    request.on("end", async () => {
      const { token: _token, sessionId: _session, generationId: _generation, ...input } = JSON.parse(body);
      const answer = await f.agent(input).then((result) => ({ ok: true, ...result, ...extra, workflow: null }),
      (error) => ({ ok: false, error: error.message }));
      response.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify(answer));
    });
  });
  await new Promise((resolve) => { server.listen(socketPath, resolve); });
  t.after(() => new Promise((resolve) => { server.close(resolve); }));
  const tmp = path.join(root, "tmp");
  await mkdir(tmp);
  const run = (args, input = "") => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [helper, ...args], { cwd: root, stdio: ["pipe", "pipe", "pipe"], env: { PATH: process.env.PATH, TMPDIR: tmp,
      VIBE64_TEST_PLAN_CONTROL: JSON.stringify({ socketPath, token: "token-1", sessionId: "session-1", generationId: "generation-1" }) } });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", (chunk) => { stdout += chunk; });
    child.stderr.setEncoding("utf8").on("data", (chunk) => { stderr += chunk; });
    child.once("error", reject);
    child.once("close", (exitCode) => resolve({ exitCode, stdout, stderr }));
    child.stdin.end(input);
  });
  return { run, tmp };
}

// A plan of real shape: 60 items, each with its technical details, quotes that print escaped included, 200 KB in all.
// A first page's current.step names every ready item with its title.
const DETAILED_PLAN = "# A detailed plan\n\n" + Array.from({ length: 60 }, (_, index) =>
  `- [ ] ${index + 1}. Keep part ${index + 1} of the ledger in order\n  Depends on: none\n  Tests: \`tests/server/ledger.test.js\`\n`).join("") +
  "\n## Technical details\n\n" + Array.from({ length: 60 }, (_, index) => `#### ${index + 1}. Part ${index + 1}\n\n` +
  "- The ledger keeps each entry's amount, date and account, and a change \"re-checks\" the totals it touches.\n".repeat(36)).join("\n");

test("a plan read's answer prints its revisions, paging and pass counts before the text, and a default page prints under 30,000 characters", async (t) => {
  const f = await agentPlanFixture(t, DETAILED_PLAN);
  assert.ok(Buffer.byteLength((await readWorkPlan(f.context)).text) > 200 * 1024, "a 200 KB plan");
  const { run } = await helperAgainst(t, f);
  const result = await run(["read"]);
  assert.equal(result.exitCode, 0, result.stderr);
  const printed = result.stdout.trim();
  // Claude shows 30,000 characters of a command's output; a 20 KB page of this plan prints about 25,800, quotes escaped
  // and the first page's current.step included, and keeps at least 3,000 to spare.
  const margin = 30_000 - printed.length;
  assert.ok(margin >= 3_000, `a default page prints ${printed.length} characters, ${margin} under 30,000`);
  const keys = Object.keys(JSON.parse(printed));
  for (const name of ["revision", "progressRevision", "hasMore", "nextOffset", "pass"]) {
    assert.ok(keys.includes(name), name);
    assert.ok(keys.indexOf(name) < keys.indexOf("text"), `${name} comes before text`);
    assert.ok(keys.indexOf(name) < keys.indexOf("progressText"), `${name} comes before progressText`);
  }
  // The last page proves the read went to the end: its readThrough comes before the text too.
  const page = JSON.parse(printed);
  const last = await run(["read", "--input"], JSON.stringify({ offset: page.totalCharacters - 10, expectedRevision: page.revision,
    expectedProgressRevision: page.progressRevision }));
  const lastKeys = Object.keys(JSON.parse(last.stdout));
  assert.ok(lastKeys.indexOf("readThrough") >= 0 && lastKeys.indexOf("readThrough") < lastKeys.indexOf("text"), last.stdout);
});

test("plan read --all writes Plan and Progress as two files in the helper's TMPDIR, named so two reads never clash, and answers their paths", async (t) => {
  const f = await agentPlanFixture(t, DETAILED_PLAN);
  const plan = await readWorkPlan(f.context);
  const progressText = "# Progress\n\n" + "- Part 1 is next, after the ledger's review.\n".repeat(400);
  await f.agent({ operation: "progress-write", progressText, expectedRevision: plan.revision, expectedProgressRevision: plan.progressRevision });
  const saved = await readWorkPlan(f.context);
  const { run, tmp } = await helperAgainst(t, f);
  const result = await run(["read", "--all"]);
  assert.equal(result.exitCode, 0, result.stderr);
  assert.ok(result.stdout.length < 30_000, `read --all prints ${result.stdout.length} characters`);
  const answer = JSON.parse(result.stdout);
  assert.deepEqual([answer.text, answer.progressText], [undefined, undefined], "the documents are in the files, not the answer");
  assert.deepEqual([answer.revision, answer.progressRevision, answer.hasMore], [saved.revision, saved.progressRevision, false]);
  assert.ok(answer.readThrough, "the whole read is read through");
  for (const file of [answer.planFile, answer.progressFile]) assert.equal(path.dirname(path.dirname(file)), tmp, file);
  assert.match(path.basename(answer.planFile), new RegExp(`^plan-${saved.revision.slice(0, 12)}`, "u"));
  assert.match(path.basename(answer.progressFile), new RegExp(`^progress-${saved.progressRevision.slice(0, 12)}`, "u"));
  assert.equal(await readFile(answer.planFile, "utf8"), saved.text);
  assert.equal(await readFile(answer.progressFile, "utf8"), saved.progressText);
  assert.equal((await readFile(answer.planFile, "utf8")) + (await readFile(answer.progressFile, "utf8")), saved.text + saved.progressText);
  const again = JSON.parse((await run(["read", "--all"])).stdout);
  assert.notEqual(again.planFile, answer.planFile, "a second read writes files of its own");
  assert.notEqual(again.progressFile, answer.progressFile);
  assert.equal(await readFile(answer.planFile, "utf8"), saved.text, "the first read's files stay as they were");
});

// A first page's current.step names every ready, waiting, working, blocked and unproven item: 165 characters an item
// with a 141-character title, so 60 such items printed a 20 KB page as 32,117 characters, and 2,500 items as 201,250.
// The helper's answer keeps each list's first 10 and counts the rest; the plan view and the API keep them all.
const LONG_TITLE_PLAN = "# A detailed plan\n\n" + Array.from({ length: 60 }, (_, index) => `- [ ] ${index + 1}. Keep part ${index + 1} ` +
  "of the ledger in order: each entry's amount, date and account stay \"as entered\", and a change re-checks every total it touches\n" +
  "  Depends on: none\n  Tests: `tests/server/ledger.test.js`\n").join("") +
  "\n## Technical details\n\n" + Array.from({ length: 60 }, (_, index) => `#### ${index + 1}. Part ${index + 1}\n\n` +
  "- The ledger keeps each entry's amount, date and account, and a change \"re-checks\" the totals it touches.\n".repeat(36)).join("\n");

test("the helper's printed first page lists 10 items of each current.step list and counts the rest, so it prints under 30,000 characters", async (t) => {
  for (const [name, text, list, total] of [["60 long titles", LONG_TITLE_PLAN, "ready", 60], ["2,500 items", LONG_PLAN, "waiting", 2499]]) {
    const f = await agentPlanFixture(t, text);
    const full = await f.agent({ operation: "read" });
    assert.equal(full.current.step[list].length, total, `${name}: the API keeps the whole ${list} list`);
    const { run } = await helperAgainst(t, f);
    const result = await run(["read"]);
    assert.equal(result.exitCode, 0, result.stderr);
    const printed = result.stdout.trim();
    const margin = 30_000 - printed.length;
    assert.ok(margin > 0, `${name}: a default page prints ${printed.length} characters, ${margin} under 30,000`);
    const { step } = JSON.parse(printed).current;
    assert.deepEqual(step[list], full.current.step[list].slice(0, 10), `${name}: the first 10 ${list} items`);
    assert.equal(step[`${list}More`], total - 10, `${name}: the rest of ${list} counted`);
    assert.equal(step.workingMore, undefined, `${name}: a list of 10 or fewer has no count`);
  }
});

// A big first page: 40 archived plans and 60 item checks. The API keeps them all; the helper prints each list's first
// few and counts the rest, so read, read --all and a write each print whole. A pass's files are counts on its ledger
// beside the plan (pass), never lists in the answer.
const BIG_ANSWER = {
  history: Array.from({ length: 40 }, (_, index) => ({ id: String(index).padStart(64, "0"), title: `Plan ${index + 1}: keep the ledger in order`,
    status: "completed", archivedAt: "2026-12-01T00:00:00.000Z", total: 60, checked: 60 })),
  itemChecks: Array.from({ length: 60 }, (_, index) => ({ item: index + 1, passed: true, reason: "", fix: "",
    command: "npm run verify -- tests/server/ledger.test.js", counts: { tests: 12, pass: 12, fail: 0 }, exit: 0, runId: `run-${index + 1}`,
    red: { exit: 1, command: "npm run verify -- tests/server/ledger.test.js" }, at: "2026-12-20T10:00:00.000Z" }))
};

test("every printed plan answer bounds its lists, history and item checks included, so read, read --all and a write print under 30,000 characters", async (t) => {
  const f = await agentPlanFixture(t, DETAILED_PLAN);
  const saved = await readWorkPlan(f.context);
  const { run } = await helperAgainst(t, f, BIG_ANSWER);
  const read = await run(["read"]);
  assert.equal(read.exitCode, 0, read.stderr);
  assert.ok(read.stdout.length < 30_000, `read prints ${read.stdout.length} characters`);
  const page = JSON.parse(read.stdout);
  assert.deepEqual([page.history.length, page.historyMore], [3, 37]);
  assert.deepEqual([page.itemChecks.length, page.itemChecksMore], [10, 50]);
  // A page that would print too long ends sooner: its text is where the next page starts, and it is not read through.
  assert.equal(page.text + page.progressText, (saved.text + saved.progressText).slice(0, page.nextOffset));
  assert.deepEqual([page.hasMore, page.readThrough], [true, undefined]);

  const all = await run(["read", "--all"]);
  assert.equal(all.exitCode, 0, all.stderr);
  assert.ok(all.stdout.length < 30_000, `read --all prints ${all.stdout.length} characters`);
  assert.ok(all.stdout.indexOf("\"planFile\"") >= 0 && all.stdout.indexOf("\"planFile\"") < 2_000, "planFile comes first");
  assert.deepEqual(Object.keys(JSON.parse(all.stdout)).slice(0, 5), ["planFile", "progressFile", "revision", "progressRevision", "readThrough"]);

  const written = await run(["progress-write", "--input"], JSON.stringify({ progressText: "# Progress\n\nPart 1 is next.\n",
    expectedRevision: saved.revision, expectedProgressRevision: saved.progressRevision }));
  assert.equal(written.exitCode, 0, written.stderr);
  assert.ok(written.stdout.length < 30_000, `a write prints ${written.stdout.length} characters`);
  assert.equal(JSON.parse(written.stdout).historyMore, 37);
});

test("a write's printed answer gives its revisions and readThrough, never the Plan or Progress text", async (t) => {
  const f = await agentPlanFixture(t, "# Ledger\n\n- [ ] 1. Keep the ledger in order\n  Tests: `tests/server/ledger.test.js`\n" +
    "- [ ] 2. Prove the totals\n  Tests: `tests/server/totals.test.js`\n\n## Technical details\n\n" + "- The ledger keeps every entry.\n".repeat(200));
  const saved = await readWorkPlan(f.context);
  const { run } = await helperAgainst(t, f);
  const written = await run(["progress-write", "--input"], JSON.stringify({ progressText: "# Progress\n\nPart 1 is next.\n",
    expectedRevision: saved.revision, expectedProgressRevision: saved.progressRevision }));
  assert.equal(written.exitCode, 0, written.stderr);
  const answer = JSON.parse(written.stdout);
  assert.deepEqual([answer.text, answer.progressText], [undefined, undefined], written.stdout.slice(0, 500));
  assert.ok(answer.revision && answer.progressRevision && answer.readThrough, "the revisions and readThrough to write again");
  assert.ok(written.stdout.length < 2_000, `a write prints ${written.stdout.length} characters`);
});

// 23 Dec 2026 (the plan's Review and Deslop): bounding printed answers cut `plan history` itself to 3 archived plans,
// so an agent asked to read or reopen an older one could not find its archiveId.
test("plan history prints every archived plan, and only a page bounds history", async (t) => {
  const f = await agentPlanFixture(t, DETAILED_PLAN);
  const history = Array.from({ length: 5 }, (_, index) => ({ archiveId: `archive-${index + 1}`, title: `Plan ${index + 1}` }));
  const { run } = await helperAgainst(t, f, { history });
  const answer = await run(["history"]);
  assert.equal(answer.exitCode, 0, answer.stderr);
  const printed = JSON.parse(answer.stdout);
  assert.deepEqual(printed.history.map((entry) => entry.archiveId), history.map((entry) => entry.archiveId), "history lists every archived plan");
  assert.equal(printed.historyMore, undefined);
  const page = JSON.parse((await run(["read"])).stdout);
  assert.deepEqual([page.history.length, page.historyMore], [3, 2], "a page still bounds history");
});

// 24 Dec 2026 (the owner's design): plan commands no longer gate, count or recheck a pass's reads. The deep-run gate
// recounted every part against the working tree and the session's own and outside commits at each read, tick and
// complete (80 s and more on a project's 365-item plan, 23 Dec); a pass's files are now its ledger beside the plan, and a
// plan read's first page answers that ledger's counts as they are, with no read coverage asked.
const GATE_MODULES = ["deepRunCoverage.js", "deepRunOwnChanges.js", "deepRunPlanGate.js", "deepRunParts.js", "deepRunInventory.js",
  "deepRunSources.js"];
const LEDGER_PLAN = "# Review\n\n- [ ] 1. Review the first batch\n  Tests: refactor\n- [ ] 2. Fix what it finds\n  Tests: `tests/server/fix.test.js`\n";

test("a plan read's first page answers the open pass ledger's counts, no deep run's, and plan changes count nothing", async (t) => {
  const f = await agentPlanFixture(t, LEDGER_PLAN);
  const folder = planDirectory(f.context);
  assert.equal((await f.agent({ operation: "read" })).pass, null, "a session with no pass ledger has no pass");
  await createPassLedger(folder, { pass: "review", request: "Review the whole app.", run: "first", base: "a".repeat(40),
    start: "2026-12-24T09:00:00.000Z" }, [
    { path: "src/a.js" }, { path: "src/b.js" }, { path: "src/c.js" }, { path: "package-lock.json", state: "left-out", info: "lockfile" }
  ]);
  await appendPassTicks(folder, "review", [{ path: "src/a.js", at: "2026-12-24T09:05:00.000Z", agent: "helper", transcript: "t1" }]);
  const first = await f.agent({ operation: "read" });
  assert.deepEqual(first.pass, { id: "review", read: 1, unread: 2, leftOut: 1, waiting: 0 });
  assert.equal(first.deepRun, undefined, "no deep run's counts");
  // Only a current plan's first page carries the counts.
  const later = await f.agent({ operation: "read", offset: 10, expectedRevision: first.revision, expectedProgressRevision: first.progressRevision });
  assert.equal(later.pass, undefined);
  // A write, tick or Progress, is the plan's alone: no gate, no recount, no record beside the plan.
  const written = await f.agent({ operation: "write", text: LEDGER_PLAN.replace("- [ ] 1. Review", "- [~] 1. Review"),
    expectedRevision: first.revision, expectedProgressRevision: first.progressRevision });
  assert.equal(written.deepRun, undefined);
  await assert.rejects(access(path.join(folder, "deep-run.json")), { code: "ENOENT" }, "no deep run record");
  await appendPassTicks(folder, "review", [{ path: "src/b.js", at: "2026-12-24T09:06:00.000Z", agent: "main", transcript: "t0" }]);
  assert.deepEqual((await f.agent({ operation: "read" })).pass, { id: "review", read: 2, unread: 1, leftOut: 1, waiting: 0 }, "the ledger's counts as they are now");
  // The gate's modules are gone: nothing on a plan command's path can count reads again.
  const server = new URL("../../packages/vibe64-terminals/src/server/", import.meta.url);
  for (const name of GATE_MODULES) await assert.rejects(access(new URL(name, server)), { code: "ENOENT" }, name);
});
