// The page prepares a session's assistant (POST .../agent-session, heldAgentSessionPreparation.js), and preparing it
// settled what an earlier server left in the session's routing (assistantRouting.reconcile), which took the session's
// assistant lock before reading anything and waited up to a minute for it. While a Save, a history retirement or a
// conversation replacement held that lock, the page waited behind it, answered "preparing" after two seconds and kept
// repeating, showing "Loading assistant…". The page's preparation now reads the routing first, takes no lock when
// nothing is left to settle, and skips a lock another operation holds: a later reconcile settles what is left.
import assert from "node:assert/strict";
import { AsyncLocalStorage } from "node:async_hooks";
import test from "node:test";
import { silentLogger } from "@jskit-ai/kernel/server/runtime/logger";
import { runVibe64AgentWriteExclusive, throwIfAgentWriteBusy } from "../../packages/vibe64-runtime/src/server/agentWriteLock.js";
import { createHeldAgentSessionPreparation } from "../../packages/vibe64-terminals/src/server/heldAgentSessionPreparation.js";
import { createServiceAssistant } from "../../packages/vibe64-terminals/src/server/serviceAssistant.js";
import { fixture as routingFixture } from "../fixtures/assistantRouting.js";

// The service's wait for the assistant lock when its caller names none (service.js's AGENT_WRITE_WAIT_MS).
const DEFAULT_LOCK_WAIT_MS = 60_000;
// The page's preparation answers within this while another operation holds the lock.
const ANSWER_WITHIN_MS = 1_000;

/**
 * The session's assistant lock as the session store keeps it: one holder at a time, a waiter gives up after its
 * `waitMs` naming the holder, and a holder's own nested calls go straight in. Each acquisition's operation is recorded.
 */
function assistantLock() {
  const holding = new AsyncLocalStorage();
  const operations = [];
  let holder = null;
  /** Resolves when the holder lets go or `ms` passes, whichever comes first, leaving no timer behind. */
  const releasedOrAfter = (ms) => new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    holder.released.then(() => { clearTimeout(timer); resolve(); });
  });
  const store = {
    async runSessionExclusive(_sessionId, _name, operation, options = {}) {
      if (holding.getStore()) return { acquired: true, value: await operation() };
      operations.push(options.operation);
      const until = Date.now() + Number(options.waitMs || 0);
      while (holder) {
        if (Date.now() >= until) return { acquired: false, value: null, blockingOperation: holder.operation };
        await releasedOrAfter(until - Date.now());
      }
      const released = Promise.withResolvers();
      holder = { operation: options.operation, released: released.promise };
      try {
        return { acquired: true, value: await holding.run(true, operation) };
      } finally {
        holder = null;
        released.resolve();
      }
    }
  };
  return {
    operations,
    runtime: { store },
    /** Another operation (a Save, say) takes the lock and keeps it until released. */
    hold(operation) {
      const release = Promise.withResolvers();
      const started = Promise.withResolvers();
      const ended = store.runSessionExclusive("session-1", "agent-write-mode", () => {
        started.resolve();
        return release.promise;
      }, { operation });
      return { started: started.promise, release: release.resolve, ended };
    }
  };
}

/**
 * The page's preparation of the routing fixture's session: the real routing and `ensureAgentSession`, whose routing
 * takes the lock as the service's does, around a stand-in AI that is ready at once.
 */
async function pagePreparation(t, { withRequest = false } = {}) {
  const f = await routingFixture(t, { mode: "senior" });
  if (withRequest) {
    await f.service.send("session-1", { messageId: "request-1", message: "Add the required name", submissionKind: "send" }, f.context);
    assert.equal(f.sends.length, 1, f.state?.()?.error);
  }
  const lock = assistantLock();
  const routing = f.restart({
    exclusive: async (sessionId, options, operation) => {
      const result = await runVibe64AgentWriteExclusive(lock.runtime, sessionId,
        () => operation({ ...options, runtime: f.context.runtime, session: f.context.session }),
        { operation: "assistant-routing", waitMs: options.lockWaitMs ?? DEFAULT_LOCK_WAIT_MS });
      return throwIfAgentWriteBusy(result.value);
    }
  });
  const assistant = createServiceAssistant({
    state: {},
    logger: silentLogger,
    assistantRouting: routing,
    assistantContext: {
      assistantSessionOptions: async (_sessionId, options) => ({ ...options, runtime: f.context.runtime, session: f.context.session }),
      applicationToolManifest: context => context
    },
    sessionAgent: {
      prepareSelection: async () => ({ ok: true }),
      ensureSession: async sessionId => ({ ok: true, sessionId, ready: true })
    }
  });
  const prepare = createHeldAgentSessionPreparation({
    ensureAgentSession: assistant.ensureAgentSession,
    putFirst: () => {},
    logger: silentLogger
  });
  return { f, lock, prepare: () => prepare("session-1", { vibe64User: f.context.vibe64User, onScreen: true }) };
}

/** The preparation's answer and how long it took, or `late` once `ANSWER_WITHIN_MS` passed without one. */
async function timed(preparing) {
  const startedAt = Date.now();
  let timer;
  const late = new Promise((resolve) => { timer = setTimeout(() => resolve("late"), ANSWER_WITHIN_MS); });
  const answer = await Promise.race([preparing, late]).finally(() => clearTimeout(timer));
  return { answer, elapsedMs: Date.now() - startedAt };
}

test("with nothing to settle, the page's preparation takes no assistant lock and answers while a Save holds it", async (t) => {
  const { f, lock, prepare } = await pagePreparation(t);
  assert.equal(f.metadata.assistant_routing_request, undefined, "the session has no routing request");
  const save = lock.hold("save-session-work");
  await save.started;
  const preparing = prepare();
  try {
    const { answer, elapsedMs } = await timed(preparing);
    assert.deepEqual(answer, { ok: true, sessionId: "session-1", ready: true }, `answered after ${elapsedMs} ms`);
    assert.deepEqual(lock.operations, ["save-session-work"], "the preparation asked for no assistant-routing lock");
  } finally {
    save.release();
    await Promise.allSettled([preparing, save.ended]);
  }
});

test("with a request to settle, the page's preparation skips the lock a Save holds and answers, and takes it once free",
  async (t) => {
    const { lock, prepare } = await pagePreparation(t, { withRequest: true });
    const save = lock.hold("save-session-work");
    await save.started;
    const preparing = prepare();
    try {
      const { answer, elapsedMs } = await timed(preparing);
      assert.deepEqual(answer, { ok: true, sessionId: "session-1", ready: true }, `answered after ${elapsedMs} ms`);
    } finally {
      save.release();
      await Promise.allSettled([preparing, save.ended]);
    }
    // With the lock free, the next preparation settles the request under it.
    lock.operations.length = 0;
    assert.deepEqual(await prepare(), { ok: true, sessionId: "session-1", ready: true });
    assert.ok(lock.operations.includes("assistant-routing"), `took ${JSON.stringify(lock.operations)}`);
  });
