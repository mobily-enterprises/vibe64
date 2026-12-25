import assert from "node:assert/strict";
import { lstat, mkdir, mkdtemp, readFile, rm, truncate, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import upgrade from "../../packages/vibe64-core/src/server/stateUpgrades/20261224-helper-owners.js";
import { cleanupAssistantHelper, runAssistantHelperTurn } from "../../packages/vibe64-terminals/src/server/assistantHelperTurn.js";
import { keepHelperOwner, projectHelperExecutions } from "../../packages/vibe64-terminals/src/server/helperExecutions.js";
import { IO_COUNTED, bytesRead, rssGrowthDuring } from "./processIo.js";

// A short helper's record (a session background task's, a prompt hint's artifact) is the session's to write. The
// conversation its cleanup deletes and the AI (so the credential) it deletes with are the ones its own turn reported,
// kept in the project's private folder (Terminals' helperExecutions.js), never the record's; 20261224-helper-owners
// kept the owners of helpers an earlier release left open.

const MiB = 1024 * 1024;
const exists = (target) => lstat(target).then(() => true, () => false);
const modeOf = async (target) => (await lstat(target)).mode & 0o777;
const OURS = { engineId: "codex", modelId: "helper-model" };
const PLANTED = { engineId: "claude", modelId: "someone-elses-model" };
const profile = { profileId: "helper", workloadId: "session_title", providerId: "codex", revision: "helper-v1", model: "helper-model", thinking: "low",
  limits: { maxInputCharacters: 24000, maxOutputCharacters: 512, timeoutMs: 30000 },
  policy: { environmentAccess: false, networkAccess: false, repositoryWrite: false, tools: "none" },
  request: { allowProviderModelFallback: false, reasoning: true, summary: false } };

async function workspace(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-helper-owners-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const systemRoot = path.join(root, "state");
  const stateRoot = path.join(systemRoot, "projects", "app");
  return { systemRoot, stateRoot, owner: (id) => path.join(systemRoot, "editor-private", "projects", "app", "assistant-helpers", id, "owner.json") };
}

function helperRecord(stateRoot, id, { conversationId, selection }) {
  const root = path.join(stateRoot, "assistant-helpers", id);
  return { scope: { id, workdir: path.join(root, "workdir"), runtimeRoot: path.join(root, "runtime") }, conversationId, selection,
    executionId: "" };
}

function fakeAgent(events = []) {
  const deleted = [];
  return {
    deleted,
    async resolveEphemeralExecutionProfile() { return profile; },
    async runEphemeralChatTurn(_scope, _input, options) {
      for (const event of events) await options.onEvent(event);
      return { ok: true, text: "done", executionProfile: profile };
    },
    async deleteEphemeralConversation(_scope, input, options) {
      deleted.push({ conversationId: input.conversationId, selection: options.assistantSelection });
      return { ok: true };
    }
  };
}

const fail = (message, code, reason) => Object.assign(new Error(message), { code, reason });

test("a helper's turn keeps its conversation and AI in the project's private folder, and its cleanup deletes with them", async (t) => {
  const w = await workspace(t);
  const agent = fakeAgent([{ type: "thread", threadId: "thread-own" }]);
  let record = null;
  let kept = null;
  await runAssistantHelperTurn({
    agent, fail, prefix: "naming", profile: { profileId: "helper", workloadId: "session_title" }, prompt: () => "Name it",
    promptLabel: "Name", stableContext: "No tools.", stateRoot: w.stateRoot,
    record: {
      read: async () => record,
      write: async (helper) => {
        record = structuredClone(helper);
        kept ??= helper.scope.id;
      },
      retire: async () => { record = null; }
    },
    resolveIdentity: async () => ({ connectionIdentity: "connection", selection: OURS })
  });
  assert.deepEqual(agent.deleted, [{ conversationId: "thread-own", selection: OURS }]);
  // Closed, it keeps no owner.
  assert.equal(await exists(w.owner(kept)), false);
});

test("a helper record the session rewrites with another conversation and AI deletes only what the helper's own turn reported", async (t) => {
  const w = await workspace(t);
  const id = "naming_0b5e8c1e-0000-4000-8000-000000000011";
  await keepHelperOwner(projectHelperExecutions(w.stateRoot), id, { conversationId: "thread-own", selection: OURS });
  assert.equal(await modeOf(w.owner(id)), 0o600);
  assert.equal(await modeOf(path.dirname(w.owner(id))), 0o700);
  let record = helperRecord(w.stateRoot, id, { conversationId: "thread-of-another-session", selection: PLANTED });
  const agent = fakeAgent();
  await cleanupAssistantHelper({ agent, fail, prefix: "naming", stateRoot: w.stateRoot,
    record: { read: async () => record, write: async () => {}, retire: async () => { record = null; } } });
  assert.deepEqual(agent.deleted, [{ conversationId: "thread-own", selection: OURS }]);
  assert.equal(record, null);

  // A record the editor never kept an owner for (one the session made up) closes with no native call at all.
  const madeUp = "naming_0b5e8c1e-0000-4000-8000-000000000012";
  record = helperRecord(w.stateRoot, madeUp, { conversationId: "thread-of-another-session", selection: PLANTED });
  await cleanupAssistantHelper({ agent, fail, prefix: "naming", stateRoot: w.stateRoot,
    record: { read: async () => record, write: async () => {}, retire: async () => { record = null; } } });
  assert.deepEqual(agent.deleted, [{ conversationId: "thread-own", selection: OURS }]);
  assert.equal(record, null);
});

/** An open session's helper records as an earlier release left them: a session name's task and a prompt hint's. */
async function earlierHelpers(stateRoot, sessionId, index = 0) {
  const session = path.join(stateRoot, "sessions", "active", sessionId);
  const naming = `naming_0b5e8c1e-0000-4000-8000-${String(index).padStart(12, "0")}`;
  const hints = `hints_0b5e8c1e-0000-4000-8000-${String(index).padStart(12, "0")}`;
  await mkdir(path.join(session, "background-tasks"), { recursive: true });
  await writeFile(path.join(session, "background-tasks", "session-name.json"), JSON.stringify({
    id: "session-name", assistantHelper: helperRecord(stateRoot, naming, { conversationId: `thread-${naming}`, selection: OURS })
  }));
  await mkdir(path.join(session, "artifacts", "assistant", "prompt-hint-tasks"), { recursive: true });
  await writeFile(path.join(session, "artifacts", "assistant", "prompt-hint-tasks", `${"a".repeat(64)}.json`),
    JSON.stringify(helperRecord(stateRoot, hints, { conversationId: `thread-${hints}`, selection: OURS })));
  return { naming, hints, session };
}

test("the upgrade keeps the owner of each helper an earlier release left open as its record names it, and a record changed after it is never used", async (t) => {
  const w = await workspace(t);
  const { naming, hints, session } = await earlierHelpers(w.stateRoot, "session-a");
  const messages = [];
  const report = (level, message) => messages.push(`${level}: ${message}`);
  await upgrade.run({ systemRoot: w.systemRoot, apply: false, report });
  assert.equal(await exists(path.join(w.systemRoot, "editor-private")), false, "the check writes nothing");
  assert.ok(messages.some((line) => line.includes("2 open helper(s)")), messages.join("\n"));
  await upgrade.run({ systemRoot: w.systemRoot, apply: true, report });
  for (const id of [naming, hints]) {
    assert.deepEqual(JSON.parse(await readFile(w.owner(id), "utf8")),
      { conversationId: `thread-${id}`, selection: OURS, executionProfile: null });
    assert.equal(await modeOf(w.owner(id)), 0o600);
  }
  // A rerun keeps what it kept, whatever the records say by then.
  const task = path.join(session, "background-tasks", "session-name.json");
  const planted = JSON.parse(await readFile(task, "utf8"));
  planted.assistantHelper.conversationId = "thread-of-another-session";
  planted.assistantHelper.selection = PLANTED;
  await writeFile(task, JSON.stringify(planted));
  await upgrade.run({ systemRoot: w.systemRoot, apply: true, report });
  assert.equal(JSON.parse(await readFile(w.owner(naming), "utf8")).conversationId, `thread-${naming}`);

  // The rewritten record's cleanup deletes the conversation the upgrade kept, with the AI it kept.
  let record = planted.assistantHelper;
  const agent = fakeAgent();
  await cleanupAssistantHelper({ agent, fail, prefix: "naming", stateRoot: w.stateRoot,
    record: { read: async () => record, write: async () => {}, retire: async () => { record = null; } } });
  assert.deepEqual(agent.deleted, [{ conversationId: `thread-${naming}`, selection: OURS }]);
});

const MEMORY_GROWTH = 96 * MiB;
const TIME_GROWTH_MS = 2_000;

// docs/state-upgrades.md, the size rule: per open or closing session the upgrade reads its two background task records
// and lists its prompt hints' folder, and nothing else of the session, so GBs of session files and thousands of other
// files cost it what a small workspace does, per helper kept.
test("the upgrade reads, holds and takes the same on a workspace with GBs of session files and thousands of files as on a small one", IO_COUNTED, async (t) => {
  const runs = {};
  for (const [name, large] of [["small", false], ["large", true]]) {
    const w = await workspace(t);
    const scale = large ? { beside: 25, bigFiles: 4 } : { beside: 1, bigFiles: 1 };
    for (let index = 0; index < 100; index += 1) {
      const { session } = await earlierHelpers(w.stateRoot, `session-${index}`, index);
      await mkdir(path.join(session, "metadata"), { recursive: true });
      for (let other = 0; other < scale.beside; other += 1) {
        await writeFile(path.join(session, "metadata", `value_${other}`), "x".repeat(4096));
        await writeFile(path.join(session, "background-tasks", `other-${other}.json`), "x".repeat(4096));
      }
    }
    for (let index = 0; index < scale.bigFiles; index += 1) {
      const big = path.join(w.stateRoot, "sessions", "active", "session-0", "artifacts", `big-${index}.tar`);
      await writeFile(big, "");
      await truncate(big, large ? 512 * MiB : MiB);
    }
    const started = performance.now();
    const read = bytesRead();
    const { rssGrowth } = await rssGrowthDuring(async () => {
      await upgrade.run({ systemRoot: w.systemRoot, apply: false, report() {} });
      await upgrade.run({ systemRoot: w.systemRoot, apply: true, report() {} });
    });
    runs[name] = { read: bytesRead() - read, ms: performance.now() - started, rssGrowth };
    assert.equal(await exists(w.owner("hints_0b5e8c1e-0000-4000-8000-000000000099")), true);
  }
  assert.ok(runs.large.read - runs.small.read < 2 * MiB, JSON.stringify(runs));
  assert.ok(runs.large.rssGrowth - runs.small.rssGrowth < MEMORY_GROWTH, `memory grows: ${JSON.stringify(runs)}`);
  assert.ok(runs.large.ms - runs.small.ms < TIME_GROWTH_MS, `time grows: ${JSON.stringify(runs)}`);
});
