import assert from "node:assert/strict";
import test from "node:test";
import { runSourceCommand } from "../../packages/vibe64-terminals/src/server/sessionSourceCommands.js";
import { derivedArtifactsKeptProgress, repositoryContext } from "../../packages/vibe64-terminals/src/server/sessionWorkGit.js";
import { historyReviewPaths, readBranchCommit } from "../../packages/vibe64-terminals/src/server/sessionWorkUpdate.js";
import { presentation } from "../../packages/vibe64-terminals/src/server/temporaryConversationRules.js";
import { createTemporaryConversationRecords } from "../../packages/vibe64-terminals/src/server/temporaryConversationRecords.js";
import { createTemporaryConversationTurns } from "../../packages/vibe64-terminals/src/server/temporaryConversationTurns.js";
import { createTemporaryConversationLifecycle } from "../../packages/vibe64-terminals/src/server/temporaryConversationLifecycle.js";

// Refusals and limits a person meets, in words that say what happened and what to do.

const HOUR = 60 * 60_000;

test("cloning, repacking and checking a session source wait long, and a quick read does not", async () => {
  const timeouts = {};
  const runCommand = async (request) => {
    timeouts[request.args[0]] = request.timeout;
    return { ok: true, stdout: "" };
  };
  for (const args of [["clone", "a", "b"], ["repack", "-a", "-d"], ["fsck"], ["rev-parse", "HEAD"]]) {
    await runSourceCommand("git", args, { runCommand });
  }
  assert.deepEqual(timeouts, { clone: HOUR, repack: HOUR, fsck: HOUR, "rev-parse": 60_000 });
});

test("an incomplete session record names what is missing and does not call every operation a Save", () => {
  const project = { repository: { defaultBranch: "main", github: { cloneUrl: "https://example.test/r.git" }, mode: "github" } };
  assert.throws(
    () => repositoryContext({ sessionId: "s1", sourcePath: "/tmp/s1/source", metadata: {} }, project),
    (error) => {
      assert.equal(error.code, "vibe64_session_save_context_incomplete");
      assert.match(error.message, /missing: starting version \(base commit\)/u);
      assert.doesNotMatch(error.message, /Save/u);
      return true;
    }
  );
});

test("a kept-diagrams note gives a next step and never Genesis's raw error text", () => {
  const note = derivedArtifactsKeptProgress({
    code: "GENESIS_BROKEN",
    message: "Cannot read properties of undefined (reading 'nodes')"
  }, "Save");
  assert.equal(note.code, "GENESIS_BROKEN");
  assert.doesNotMatch(note.message, /Cannot read properties/u);
  assert.match(note.message, /kept the ones it had\. .*Prepare workspace/u);
});

test("bringing in a branch tells an unreachable repository from a missing branch", async () => {
  const context = {
    branch: "feature", mode: "github", remoteUrl: "https://example.test/r.git", sessionId: "s1", worktreePath: "/tmp/s1/source"
  };
  const fetchFailing = (stderr) => async (request) => request.args[0] === "fetch"
    ? { ok: false, stderr }
    : { ok: true, stdout: "" };
  await assert.rejects(
    readBranchCommit(fetchFailing("fatal: couldn't find remote ref refs/heads/nowhere\n"), context, "nowhere", "op-1", {}),
    { code: "vibe64_session_bring_in_branch_missing", message: /check its name in the Branches list/u }
  );
  await assert.rejects(
    readBranchCommit(fetchFailing("fatal: unable to access 'https://example.test/r.git/': Could not resolve host: example.test\n"), context, "main", "op-2", {}),
    (error) => {
      assert.equal(error.code, "vibe64_session_bring_in_branch_unreadable");
      assert.equal(error.status ?? error.statusCode, 409);
      assert.match(error.message, /Could not resolve host: example\.test\. Check the connection and try again\./u);
      assert.doesNotMatch(error.message, /name in the Branches list/u);
      return true;
    }
  );
});

test("a history review lists the first 100 files and counts them all", () => {
  const paths = Array.from({ length: 250 }, (_, index) => `f${index}`);
  const review = historyReviewPaths(paths);
  assert.equal(review.changedPaths.length, 100);
  assert.equal(review.changedPathCount, 250);
  assert.deepEqual(historyReviewPaths(["a"]), { changedPathCount: 1, changedPaths: ["a"] });
});

test("an over-long chat draft is refused with its limit, and a non-text one stays invalid", () => {
  assert.throws(() => presentation({ draft: "x".repeat(100_001) }), (error) => {
    assert.equal(error.status ?? error.statusCode, 400);
    assert.equal(error.messageCode ?? error.code, "vibe64_conversation_field_too_long");
    assert.equal(error.message, "A chat draft can be at most 100,000 characters.");
    return true;
  });
  assert.equal(presentation({ draft: "x".repeat(100_000) }).draft.length, 100_000);
  assert.throws(() => presentation({ draft: 5 }), { message: "Invalid conversation draft." });
});

test("a temporary chat's Auto and review modes point at the modes on offer, not at ones a team member is refused", async () => {
  const records = createTemporaryConversationRecords({
    publishConversation: async () => {},
    sessionAgent: { inspectAssistantPurposes: async () => ({ senior: { available: true } }) }
  });
  const purposes = await records.purposes({ session: { metadata: {} } }, {
    assistantSelection: { agentId: "codex", catalogRevision: `sha256:${"a".repeat(64)}`, engineId: "codex", modelId: "m", modelProviderId: "openai" },
    routingMetadata: {}
  });
  assert.equal(purposes.auto.message, "Auto is available in Main chat only. Pick one of the other modes.");
  assert.equal(purposes.review.message, "Review is available in Main chat only. Pick one of the other modes.");
  assert.doesNotMatch(JSON.stringify(purposes), /Choose Senior or Junior/u);
});

test("Close of a chat whose history awaits the platform update refuses with a 409 and says what happens", async () => {
  const turns = createTemporaryConversationTurns({
    attachments: {}, chatRecords: {}, conversationRuntime: {}, conversationTurns: {}, logger: {}, prepareAgentSkills: async () => {},
    prepareSelection: async () => {}, publishSessionChanged: async () => {}, readSessionContext: async () => {},
    routingWaitMs: 0, runAgentWrite: async () => {}, serverRun: {}, sessionAgent: {}, systemRoot: "/tmp", temporarySaveDelayMs: 0
  });
  const ctx = { runtime: { store: {} }, session: { sessionId: "s1" } };
  const options = turns.persistentConversationOptions(ctx, { conversationId: "c1", providerConversationId: "native-1" });
  await assert.rejects(options.records.delete(ctx, { conversationId: "c1", providerConversationId: "native-1" }, "s1"), (error) => {
    assert.equal(error.status ?? error.statusCode, 409);
    assert.equal(error.messageCode ?? error.code, "vibe64_conversation_close_upgrade_pending");
    assert.doesNotMatch(error.message, /Run the state upgrade/u);
    assert.match(error.message, /next platform update/u);
    return true;
  });
});

test("Close of a chat whose routing helper is still running refuses with a 409 that keeps its retry sentence", async () => {
  const selection = { agentId: "codex", catalogRevision: `sha256:${"a".repeat(64)}`, engineId: "codex", modelId: "m", modelProviderId: "openai" };
  const helper = {
    conversationId: "router", runId: "router-turn", selection,
    scope: { id: "router_5a7ed000", runtimeRoot: "/tmp/helpers/runtime", workdir: "/tmp/helpers/workdir" }
  };
  const record = {
    conversationId: "c1",
    routingMetadata: {
      assistant_routing_request: JSON.stringify({
        delivery: "failed", helper, input: { message: "Kept" }, messageId: "m1", mode: "auto", schemaVersion: 8, status: "complete"
      })
    }
  };
  const lifecycle = createTemporaryConversationLifecycle({
    chatRecords: {},
    chatTurns: { write: async (_sessionId, _options, operation) => operation({ runtime: { store: { readSessionConversation: async () => record } } }) },
    conversationRuntime: {}, conversationTurns: {}, logger: {}, publishSessionChanged: async () => {},
    readSessionContext: async () => {}, routing: { cancel: async () => {} }, sessionAgent: {},
    temporaryCompletionAttempts: 1, temporaryCompletionRetryMs: 0
  });
  await assert.rejects(lifecycle.deleteTemporaryConversation("s1", { conversationId: "c1" }), (error) => {
    assert.equal(error.status ?? error.statusCode, 409);
    assert.equal(error.messageCode ?? error.code, "vibe64_conversation_close_helper_busy");
    assert.equal(error.message, "The routing helper could not be closed. Retry closing this conversation to finish cleanup.");
    return true;
  });
});
