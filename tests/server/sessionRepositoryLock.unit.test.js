// A Save, an Update and the retirement of a Save's prepared ref hold the session's repository lock for their whole run,
// and its agent-write lock (the one every message and assistant operation takes) only for a start check: a message
// sent while a Save waits on its slowest steps reaches the assistant at once (25 Dec 2026: a Save held the assistant
// lock for minutes while it named, pushed and checked its commit, and every message meanwhile waited or was refused).
import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { silentLogger } from "@jskit-ai/kernel/server/runtime/logger";
import * as writeLocks from "../../packages/vibe64-runtime/src/server/agentWriteLock.js";
import { AGENT_WRITE_WAIT_MS, createServiceSessionAccess } from "../../packages/vibe64-terminals/src/server/serviceSessionAccess.js";
import { PERSON, bounded, twoSessions } from "./agentSessionSaveFixture.js";
import { commandRunner } from "./connectedCopiesTestHelpers.js";

// The bound a message's lock wait must meet while a Save runs.
const MESSAGE_BOUND_MS = 2_000;
// The most the agent-write lock may be held for a Save's start check.
const START_CHECK_BOUND_MS = 500;

/** A logger that keeps every structured event (the session locks' acquisitions and releases among them). */
function recordingLogger(events) {
  const record = (fields) => {
    if (fields && typeof fields === "object") events.push(fields);
  };
  const logger = { child: () => logger, debug: record, error: record, fatal: record, info: record, trace: record, warn: record };
  return logger;
}

/** How long each release of `lockName` held by `operation` held it. */
function heldMs(events, lockName, operation) {
  return events
    .filter(event => event.event === "vibe64.session_lock.released" && event.lockName === lockName && event.operation === operation)
    .map(event => event.heldMs);
}

/** A step that waits for the test: `reached` once it starts waiting, which `release` ends. */
function gate() {
  const reached = Promise.withResolvers();
  const released = Promise.withResolvers();
  return {
    reached: reached.promise,
    release: () => released.resolve(),
    async wait() {
      reached.resolve();
      await released.promise;
    }
  };
}

/**
 * The session agent Save asks to name its commit, whose answer waits for `naming`: one of Save's slow steps, run inside
 * the Save after its start check. It then fails, so Save names the commit from its checkpoint.
 */
function namingAgent(naming) {
  return new Proxy({}, {
    get: (_agent, name) => (typeof name !== "string" || name === "then") ? undefined : async () => {
      await naming.wait();
      throw new Error("No assistant names this Save.");
    }
  });
}

test("a Save holds the repository lock and the agent-write lock only for its start check: a message goes through at once, an Update is refused", async (t) => {
  const events = [];
  const naming = gate();
  t.after(naming.release);
  const p = await twoSessions(t, { logger: recordingLogger(events), sessionAgent: namingAgent(naming) });
  const sessionAccess = createServiceSessionAccess({ logger: silentLogger, project: p.project, publishSessionChanged: {} });
  await writeFile(path.join(p.sessions.alpha.sourcePath, "feature.txt"), "alpha's work\n");

  // Every contender starts here, outside the Save's own work, so none joins its locks as nested work.
  const saving = p.work.saveToCurrentDestination("alpha", { vibe64User: PERSON });
  await bounded(naming.reached, "the Save to reach its commit's naming", 30_000);
  const assistantLock = await writeLocks.runVibe64AgentWriteExclusive(p.runtime, "alpha", async () => "free",
    { operation: "assistant-operation", waitMs: 0 });
  const update = await Promise.resolve()
    .then(() => writeLocks.runVibe64SessionRepositoryExclusive(p.runtime, "alpha", async () => "updated",
      { operation: "update-session-work", waitMs: 0 }))
    .catch(error => error);
  // A Main message takes the agent-write lock as routing does, with its usual wait, and reaches the assistant.
  const messageStarted = performance.now();
  const message = sessionAccess.runMainAgentWrite("alpha", {}, async () => ({ delivered: true }),
    { operation: "assistant-routing", waitMs: AGENT_WRITE_WAIT_MS });
  const delivered = await bounded(message, "the message's agent-write lock while the Save runs", MESSAGE_BOUND_MS).catch(error => error);
  const messageMs = Math.round(performance.now() - messageStarted);
  naming.release();
  const saved = await bounded(saving, "the Save");
  await bounded(message, "the message once the Save ended");
  const saveHeld = heldMs(events, "agent-write-mode", "save-session-work");
  t.diagnostic(`agent-write lock held for the Save: ${saveHeld.join(", ")} ms; the message waited ${messageMs} ms`);

  assert.equal(saved.ok, true, saved.error);
  assert.equal(await p.canonicalFile("feature.txt"), "alpha's work");
  assert.deepEqual([assistantLock.acquired, assistantLock.value], [true, "free"], "the agent-write lock is free while the Save names its commit");
  assert.deepEqual(delivered, { delivered: true }, "a message reaches the assistant while the Save runs");
  assert.equal(update.acquired, false, "an Update waits for the Save's repository lock");
  assert.equal(update.value.error, "This session is being saved. Try again when Save finishes.");
  assert.deepEqual(update.value.details, { blockingOperation: "save-session-work" });
  assert.equal(saveHeld.length, 1, "the Save took the agent-write lock once, for its start check");
  assert.ok(saveHeld[0] < START_CHECK_BOUND_MS, `the Save held the agent-write lock ${saveHeld[0]} ms`);
  assert.equal(heldMs(events, "session-repository-write", "save-session-work").length, 1, "the Save held the repository lock");
});

test("retiring a Save's prepared ref holds only the repository lock: the agent-write lock stays free while its Git runs", async (t) => {
  const retiring = gate();
  t.after(retiring.release);
  let gated = false;
  const runCommand = async (request) => {
    if (!gated && (request.args || []).includes("update-ref")) {
      gated = true;
      await retiring.wait();
    }
    return commandRunner(request);
  };
  const p = await twoSessions(t, { sessionWorkSaveContext: async () => ({ commandOptions: {}, runCommand }) });

  const retired = p.terminals.retireSessionWorkSave("alpha", { operationId: "save-operation-1", vibe64User: PERSON });
  await bounded(retiring.reached, "the retirement's update-ref", 30_000);
  const assistantLock = await writeLocks.runVibe64AgentWriteExclusive(p.runtime, "alpha", async () => "free",
    { operation: "assistant-operation", waitMs: 0 });
  const save = await Promise.resolve()
    .then(() => writeLocks.runVibe64SessionRepositoryExclusive(p.runtime, "alpha", async () => "saved",
      { operation: "save-session-work", waitMs: 0 }))
    .catch(error => error);
  retiring.release();
  const result = await bounded(retired, "the retirement");

  assert.deepEqual(result, { ok: true });
  assert.deepEqual([assistantLock.acquired, assistantLock.value], [true, "free"], "the agent-write lock is free while the ref is retired");
  assert.equal(save.acquired, false, "a Save waits for the retirement's repository lock");
  assert.deepEqual(save.value.details, { blockingOperation: "retire-session-save" });
  assert.equal(save.value.error, "A finished Save is being tidied up. Try again in a moment.");
});
