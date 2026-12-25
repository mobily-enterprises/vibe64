import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { lstat, mkdir, mkdtemp, readFile, rm, symlink, truncate, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import upgrade from "../../packages/vibe64-core/src/server/stateUpgrades/20261225-helper-owners-other-kinds.js";
import { keptHelperOwner, projectHelperExecutions } from "../../packages/vibe64-terminals/src/server/helperExecutions.js";
import { createOpenCodeConversationPresentation } from "../../packages/vibe64-terminals/src/server/openCodeConversationPresentation.js";
import { IO_COUNTED, bytesRead, rssGrowthDuring } from "./processIo.js";

// Every other kind of tool-less helper (a database question, an OpenCode progress summary, a source explanation, a
// Colleague summary, a lesson review) takes its conversation and AI only from the owner its own turn kept
// (helperExecutions.js), never from its record; 20261225-helper-owners-other-kinds kept the owners of those an earlier
// release left open, as their records named them, so their close deletes their conversation as before.

const MiB = 1024 * 1024;
const exists = (target) => lstat(target).then(() => true, () => false);
const modeOf = async (target) => (await lstat(target)).mode & 0o777;
const OURS = { engineId: "codex", modelId: "helper-model" };
const PLANTED = { engineId: "claude", modelId: "someone-elses-model" };
const helperId = (prefix, index) => `${prefix}_0b5e8c1e-0000-4000-8000-${String(index).padStart(12, "0")}`;

async function workspace(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-helper-owners-other-kinds-"));
  const temporary = path.join(root, "tmp");
  await mkdir(temporary);
  // The source explanations' ledger is in the editor's temporary folder, which the upgrade command's is.
  const before = process.env.TMPDIR;
  process.env.TMPDIR = temporary;
  t.after(async () => {
    if (before === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = before;
    await rm(root, { recursive: true, force: true });
  });
  const systemRoot = path.join(root, "state");
  return { systemRoot, stateRoot: path.join(systemRoot, "projects", "app"), temporary,
    private: (...parts) => path.join(systemRoot, "editor-private", ...parts) };
}

function helperRecord(helpersRoot, id, { conversationId = `thread-${id}`, selection = OURS } = {}) {
  const root = path.join(helpersRoot, id);
  return { scope: { id, workdir: path.join(root, "workdir"), runtimeRoot: path.join(root, "runtime") }, conversationId, selection,
    executionId: "" };
}

async function writeJson(file, value) {
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, JSON.stringify(value));
}

/** An open project session's helpers as an earlier release left them: a database question's, a progress summary's, a source explanation's. */
async function sessionHelpers(w, sessionId, index = 0) {
  const session = path.join(w.stateRoot, "sessions", "active", sessionId);
  const helpers = path.join(w.stateRoot, "assistant-helpers");
  const ids = { database: helperId("database", index), reasoning: helperId("reasoning", index), source: helperId("source", index) };
  await writeJson(path.join(session, "artifacts", "database", "assistant-tasks", `${"c".repeat(20)}.json`), helperRecord(helpers, ids.database));
  await writeJson(path.join(session, "agent-runs", "opencode_server.json"),
    { id: "opencode_server", events: [], reasoningSummaryHelper: helperRecord(helpers, ids.reasoning) });
  const ledgerKey = createHash("sha256").update(sessionId).digest("hex").slice(0, 24);
  await writeJson(path.join(w.temporary, "vibe64-source-editor", ledgerKey, "source-editor-explanation-cleanup.json"), { version: 1, records: [
    { id: `exp_${index}`, sessionId, agentThreadId: `thread-${ids.source}`, helper: { ...helperRecord(helpers, ids.source), actorIdentity: "a" } }
  ] });
  return { session, ids };
}

/** A person's Colleague summary, a Learn thread's and two learners' lesson reviews, as an earlier release left them. */
async function personalHelpers(w) {
  const ids = { develop: helperId("summary", 1), learn: helperId("summary", 2), review: helperId("review", 3), preview: helperId("review", 4) };
  await writeJson(w.private("colleague", "NDI", "conversation.json"),
    { schemaVersion: 3, summaryHelper: helperRecord(path.join(w.systemRoot, "colleague", "NDI", "summaries"), ids.develop) });
  await writeJson(w.private("colleague", "NDI", "learn", "lobby.json"),
    { schemaVersion: 3, summaryHelper: helperRecord(path.join(w.systemRoot, "colleague", "NDI", "learn", "lobby", "summaries"), ids.learn) });
  for (const [store, id] of [["training", ids.review], [path.join("author-preview", "training"), ids.preview]]) {
    await writeJson(w.private(store, "learners", "learner-1", "review-helper.json"), { schemaVersion: 1, learnerId: "learner-1",
      helper: helperRecord(path.join(w.systemRoot, store, "users", "learner-1", "review-helpers"), id) });
  }
  return ids;
}

/** Where each kind reads its kept owner, as its close does. */
function keptRoots(w) {
  return {
    project: projectHelperExecutions(w.stateRoot),
    develop: w.private("colleague", "NDI", "conversation-summaries"),
    learn: w.private("colleague", "NDI", "learn", "lobby-summaries"),
    review: w.private("training", "users", "learner-1", "review-helpers"),
    preview: w.private("author-preview", "training", "users", "learner-1", "review-helpers")
  };
}

test("the upgrade keeps the owner of every other kind's open helper as its record names it, and a record changed after it is never used", async (t) => {
  const w = await workspace(t);
  const { session, ids } = await sessionHelpers(w, "session-a");
  const personal = await personalHelpers(w);
  // A receipt whose helper's own folder is another project's is not this session's helper: nothing is kept for it.
  const stray = helperId("database", 9);
  await writeJson(path.join(session, "artifacts", "database", "assistant-tasks", `${"d".repeat(20)}.json`),
    helperRecord(path.join(w.systemRoot, "projects", "other", "assistant-helpers"), stray));
  const roots = keptRoots(w);
  const expected = [[roots.project, ids.database], [roots.project, ids.reasoning], [roots.project, ids.source],
    [roots.develop, personal.develop], [roots.learn, personal.learn], [roots.review, personal.review], [roots.preview, personal.preview]];
  const messages = [];
  const report = (level, message) => messages.push(`${level}: ${message}`);

  await upgrade.run({ systemRoot: w.systemRoot, apply: false, report });
  for (const [root, id] of expected) assert.equal(await exists(path.join(root, id)), false, `the check writes nothing (${id})`);
  assert.equal(await exists(w.private("projects")), false, "the check writes nothing");
  assert.ok(messages.some((line) => line.includes("7 other open helper(s)")), messages.join("\n"));

  await upgrade.run({ systemRoot: w.systemRoot, apply: true, report });
  for (const [root, id] of expected) {
    assert.deepEqual(await keptHelperOwner(root, id), { conversationId: `thread-${id}`, selection: OURS, executionProfile: null }, id);
    assert.equal(await modeOf(path.join(root, id, "owner.json")), 0o600);
  }
  assert.equal(await keptHelperOwner(roots.project, stray), null);
  assert.equal(await exists(path.join(w.systemRoot, "editor-private", "projects", "other")), false);

  // A rerun keeps what it kept, whatever the records say by then.
  const runFile = path.join(session, "agent-runs", "opencode_server.json");
  const run = JSON.parse(await readFile(runFile, "utf8"));
  run.reasoningSummaryHelper.conversationId = "thread-of-another-session";
  run.reasoningSummaryHelper.selection = PLANTED;
  await writeFile(runFile, JSON.stringify(run));
  await upgrade.run({ systemRoot: w.systemRoot, apply: true, report });
  assert.ok(messages.at(-2).includes("0 other open helper(s)"), messages.join("\n"));
  assert.equal((await keptHelperOwner(roots.project, ids.reasoning)).conversationId, `thread-${ids.reasoning}`);

  // The rewritten record's close deletes the conversation the upgrade kept, with the AI it kept.
  const deleted = [];
  const presentation = createOpenCodeConversationPresentation({
    logger: { info() {}, warn() {}, error() {} },
    getAssistantManager: () => ({
      async deleteEphemeralConversation(_scope, input, options) {
        deleted.push({ conversationId: input.conversationId, selection: options.assistantSelection });
        return { ok: true };
      }
    }),
    turns: new Map(),
    temporaryConversations: new Map(),
    publishSessionChanged: async () => {}
  });
  await presentation.cleanupReasoningSummary({ sessionId: "session-a", vibe64User: null, runtime: { stateRoot: w.stateRoot, store: {
    readAgentRun: async () => run,
    writeAgentRunEvent: async () => ({})
  } } });
  assert.deepEqual(deleted, [{ conversationId: `thread-${ids.reasoning}`, selection: OURS }]);
});

test("the upgrade leaves a link, a record that does not parse and a helper of another kind's folder, unread", async (t) => {
  const w = await workspace(t);
  const { session, ids } = await sessionHelpers(w, "session-a");
  const receipts = path.join(session, "artifacts", "database", "assistant-tasks");
  await rm(path.join(receipts, `${"c".repeat(20)}.json`));
  await writeFile(path.join(receipts, "broken.json"), "{ not json");
  const elsewhere = path.join(w.systemRoot, "elsewhere.json");
  await writeJson(elsewhere, helperRecord(path.join(w.stateRoot, "assistant-helpers"), helperId("database", 7)));
  await symlink(elsewhere, path.join(receipts, "linked.json"));
  // A progress summary's record naming a source explanation's helper is not a progress summary.
  const runFile = path.join(session, "agent-runs", "opencode_server.json");
  await writeJson(runFile, { id: "opencode_server", events: [],
    reasoningSummaryHelper: helperRecord(path.join(w.stateRoot, "assistant-helpers"), helperId("source", 8)) });
  const messages = [];
  await upgrade.run({ systemRoot: w.systemRoot, apply: true, report: (_level, message) => messages.push(message) });
  assert.ok(messages[0].includes("1 other open helper(s)"), messages.join("\n"));
  const kept = projectHelperExecutions(w.stateRoot);
  assert.equal((await keptHelperOwner(kept, ids.source)).conversationId, `thread-${ids.source}`);
  for (const id of [ids.database, ids.reasoning, helperId("database", 7), helperId("source", 8)]) {
    assert.equal(await keptHelperOwner(kept, id), null, id);
  }
});

const MEMORY_GROWTH = 96 * MiB;
const TIME_GROWTH_MS = 2_000;

// docs/state-upgrades.md, the size rule: per open or closing session the upgrade lists its database receipts and reads
// them, its OpenCode run and its source explanations' ledger, and per person their Colleague histories and review
// receipts, nothing else, so GBs of session files and thousands of other files cost it what a small workspace does.
test("the upgrade reads, holds and takes the same on a workspace with GBs of session files and thousands of files as on a small one", IO_COUNTED, async (t) => {
  const runs = {};
  for (const [name, large] of [["small", false], ["large", true]]) {
    const w = await workspace(t);
    const scale = large ? { beside: 25, bigFiles: 4 } : { beside: 1, bigFiles: 1 };
    for (let index = 0; index < 100; index += 1) {
      const { session } = await sessionHelpers(w, `session-${index}`, index);
      await mkdir(path.join(session, "metadata"), { recursive: true });
      for (let other = 0; other < scale.beside; other += 1) {
        await writeFile(path.join(session, "metadata", `value_${other}`), "x".repeat(4096));
        await writeFile(path.join(session, "agent-runs", `other-${other}.json`), "x".repeat(4096));
        await writeFile(path.join(session, "artifacts", `other-${other}.json`), "x".repeat(4096));
      }
    }
    await personalHelpers(w);
    for (let index = 0; index < scale.bigFiles; index += 1) {
      const big = path.join(w.stateRoot, "sessions", "active", "session-0", "artifacts", `big-${index}.tar`);
      await writeFile(big, "");
      await truncate(big, large ? 512 * MiB : MiB);
      const colleague = path.join(w.systemRoot, "colleague", "NDI", "summaries", `big-${index}.bin`);
      await mkdir(path.dirname(colleague), { recursive: true });
      await writeFile(colleague, "");
      await truncate(colleague, large ? 256 * MiB : MiB);
    }
    const started = performance.now();
    const read = bytesRead();
    const { rssGrowth } = await rssGrowthDuring(async () => {
      await upgrade.run({ systemRoot: w.systemRoot, apply: false, report() {} });
      await upgrade.run({ systemRoot: w.systemRoot, apply: true, report() {} });
    });
    runs[name] = { read: bytesRead() - read, ms: performance.now() - started, rssGrowth };
    assert.notEqual(await keptHelperOwner(projectHelperExecutions(w.stateRoot), helperId("source", 99)), null);
  }
  assert.ok(runs.large.read - runs.small.read < 2 * MiB, JSON.stringify(runs));
  assert.ok(runs.large.rssGrowth - runs.small.rssGrowth < MEMORY_GROWTH, `memory grows: ${JSON.stringify(runs)}`);
  assert.ok(runs.large.ms - runs.small.ms < TIME_GROWTH_MS, `time grows: ${JSON.stringify(runs)}`);
});
