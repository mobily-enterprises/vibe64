import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { createVibe64SessionStore } from "@local/vibe64-runtime/server/sessionStore";
import { runVibe64AgentWriteExclusive } from "@local/vibe64-runtime/server/agentWriteLock";
import { createServiceAgentConversations } from "../../packages/vibe64-terminals/src/server/serviceAgentConversations.js";
import { createServiceSessionAccess } from "../../packages/vibe64-terminals/src/server/serviceSessionAccess.js";
import { projectRuntimeRoot, withTemporaryRoot } from "./vibe64TestHelpers.js";

const SESSION_ID = "replacement-lock";
const SELECTION = Object.freeze({ engineId: "opencode", agentId: "build", modelProviderId: "deepseek", modelId: "deepseek-chat",
  variantId: "", catalogRevision: `sha256:${"a".repeat(64)}` });

/**
 * A session whose replacement reads its goal from an AI that answers only when the test lets it (`goalGate`), on the
 * real session store and its agent-write lock. `steps` records, in order, the goal read, the lock's acquisition and
 * release for the replacement, and the switch itself; `agentRuns` are the session's runs, as a sent message records one.
 */
async function replacementWorld(targetRoot) {
  const steps = [];
  const lockEvents = [];
  const store = createVibe64SessionStore({
    projectContextRoot: targetRoot,
    projectRuntimeRoot: projectRuntimeRoot(targetRoot),
    logger: {
      info: (fields) => {
        if (fields.operation !== "replace-agent-conversation" || fields.lockName !== "agent-write-mode") return;
        lockEvents.push(fields);
        steps.push(fields.event.replace("vibe64.session_lock.", "lock-"));
      },
      warn: () => {}
    }
  });
  await store.createSession({ runtimeKind: "genesis", sessionId: SESSION_ID });
  await store.writeMetadataValue(SESSION_ID, "assistant_selection", JSON.stringify(SELECTION));
  await store.writeMetadataValue(SESSION_ID, "agent_identity_conversation_id", "thread-before");
  const agentRuns = [];
  const runtime = {
    store,
    async getSessionWithoutSource(sessionId) {
      return { ...await store.readSession(sessionId), agentRuns: [...agentRuns] };
    }
  };
  const ownerPath = path.join(store.paths().sessionsRoot, `.locks/${SESSION_ID}/agent-write-mode.lock/owner.json`);
  const goalEntered = Promise.withResolvers();
  const goalGate = Promise.withResolvers();
  let goalStartedAt = 0;
  let goalMs = 0;
  let switches = 0;
  const conversation = {
    async replace({ operationId, expectedSegmentId, briefing }) {
      // The switch runs under the replacement's own lock.
      assert.equal(JSON.parse(await readFile(ownerPath, "utf8")).operation, "replace-agent-conversation");
      steps.push("switch");
      switches += 1;
      const replacement = {
        operationId,
        status: "ready",
        handover: briefing,
        previous: { conversationId: expectedSegmentId.split(":").pop() }
      };
      await store.writeMetadataValue(SESSION_ID, "assistant_changeover", JSON.stringify({ replacement }));
      await store.writeMetadataValue(SESSION_ID, "agent_identity_conversation_id", "");
      return { ok: true, replacement };
    }
  };
  const published = [];
  const service = createServiceAgentConversations({
    sessionAccess: createServiceSessionAccess({
      logger: { info() {}, warn() {} },
      project: { createRuntimeWithoutSource: async () => runtime },
      publishSessionChanged: {}
    }),
    assistantContext: {
      assistantSessionOptions: async (sessionId) => ({ runtime, session: await runtime.getSessionWithoutSource(sessionId) })
    },
    mainConversations: { open: async () => conversation },
    publishAgentSessionChanged: async (_sessionId, { reason }) => { published.push(reason); },
    sessionAgent: {
      async requireAssistantAccess() { return { connectionIdentity: "" }; },
      async readGoal() {
        steps.push("read-goal");
        goalStartedAt = performance.now();
        goalEntered.resolve();
        await goalGate.promise;
        goalMs = performance.now() - goalStartedAt;
        steps.push("goal-read");
        return { status: "available", goal: null };
      },
      async sessionState() { return { ok: true, turn: { active: false } }; },
      async hasActiveTemporaryConversation() { return { ok: true, active: false }; }
    },
    workspaceSetup: { isRunning: () => false },
    settleGoal: async (_sessionId, _context, result) => result
  });
  return {
    store,
    steps,
    agentRuns,
    published,
    service,
    goalEntered: goalEntered.promise,
    openGoalGate: goalGate.resolve,
    zap: (operationId) => service.zapAgentConversation(SESSION_ID, { operationId }, { runtime }),
    acquire: (operation, callback = () => "entered") => runVibe64AgentWriteExclusive({ store }, SESSION_ID, callback,
      { operation, waitMs: 0 }),
    heldMs: () => lockEvents.filter((event) => event.event === "vibe64.session_lock.released")
      .reduce((total, event) => total + event.heldMs, 0),
    goalMs: () => goalMs,
    switches: () => switches
  };
}

test("a Zap reads the goal before taking the assistant lock, which stays free meanwhile and is held only for the switch", async (t) => {
  await withTemporaryRoot(async (targetRoot) => {
    const world = await replacementWorld(targetRoot);
    const zapping = world.zap("zap-gated");
    await world.goalEntered;
    try {
      // Another assistant operation, started from the test (not inside the Zap), takes the lock without waiting.
      const other = await world.acquire("deliver-agent-message");
      assert.equal(other.acquired, true, `the assistant lock was busy while the goal was read: ${other.value?.error}`);
      assert.equal(other.value, "entered");
    } finally {
      world.openGoalGate();
      await zapping.catch(() => {});
    }
    const zapped = await zapping;
    assert.equal(zapped.zapped, true);
    assert.equal(zapped.replacement.status, "ready");
    assert.equal(zapped.replacement.previous.conversationId, "thread-before");
    assert.deepEqual(world.steps, ["read-goal", "goal-read", "lock-acquired", "switch", "lock-released"]);
    assert.deepEqual(world.published, ["native-conversation-replaced", "native-conversation-zapped"]);
    const notices = (await world.store.readConversationLog(SESSION_ID)).flatMap((turn) => turn.messages)
      .filter((message) => message.role === "system");
    assert.equal(notices.length, 1);
    assert.match(notices[0].text, /^Context zapped at /u);
    t.diagnostic(`goal read ${world.goalMs().toFixed(0)} ms; agent-write held ${world.heldMs()} ms by replace-agent-conversation`);
    // Once the lock is free again, nothing is left holding it.
    assert.equal((await world.acquire("deliver-agent-message")).acquired, true);
  });
});

test("a turn started while the goal is read makes the Zap refuse and leaves the conversation as it was", async () => {
  await withTemporaryRoot(async (targetRoot) => {
    const world = await replacementWorld(targetRoot);
    const zapping = world.zap("zap-raced");
    await world.goalEntered;
    try {
      // A message sent meanwhile takes the lock and starts its turn.
      const turn = await world.acquire("deliver-agent-message", () => {
        world.agentRuns.push({ id: "run-1", state: "active", active: true });
      });
      assert.equal(turn.acquired, true, `the message was refused while the goal was read: ${turn.value?.error}`);
    } finally {
      world.openGoalGate();
      await zapping.catch(() => {});
    }
    await assert.rejects(zapping, (error) => {
      assert.equal(error.status, 409);
      assert.equal(error.code, "vibe64_conversation_replacement_unavailable");
      assert.equal(error.message, "Stop native work and close its terminal before replacing context.");
      return true;
    });
    assert.equal(world.switches(), 0);
    const session = await world.store.readSession(SESSION_ID);
    assert.equal(session.metadata.agent_identity_conversation_id, "thread-before");
    assert.equal(session.metadata.assistant_changeover ?? "", "");
    assert.deepEqual(world.published, []);
  });
});
