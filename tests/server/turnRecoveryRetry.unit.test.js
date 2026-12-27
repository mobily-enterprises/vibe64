import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { silentLogger } from "@jskit-ai/kernel/server/runtime/logger";
import { createServiceTurnRecovery } from "../../packages/vibe64-terminals/src/server/serviceTurnRecovery.js";
import { writePassCheck } from "../../packages/vibe64-terminals/src/server/passCheckState.js";

// The restart recovery tries a chat it could not settle once more, after a short wait, before it stops it (7 Dec 2026:
// after an orderly restart the AI engine was not ready yet at boot, and one failed try stopped the plan; a turn whose
// previous server was still stopping was never tried again).

/**
 * The recovery over one open project with one session whose Main chat was at work, `attempts` answering each try to
 * settle it in turn ("fails", "still-running" for the previous server, or "ok").
 */
function recovery(...attempts) {
  const tries = [];
  const stops = [];
  let attempt = -1;
  const request = { messageId: "m-1", status: "working", delivery: "accepted", serverRunId: "run-1", submittedBy: { username: "owner" } };
  const run = createServiceTurnRecovery({
    state: { lifecycle: { closing: false }, shutdownSignal: new AbortController(),
      assistantRuntime: { authorizeProjectMessage: async (sender) => sender } },
    logger: silentLogger,
    project: { listProjects: async () => ({ projects: [{ slug: "shop", runtime: { open: true } }] }), runInProjectContext: async (_slug, operation) => operation() },
    sessionAccess: { listOpenProjectRuntimeSessions: async () => [{ sessionId: "s-1" }], projectRuntimeContext: () => ({ projectSlug: "shop" }) },
    assistantContext: { assistantSessionOptions: async (sessionId) => ({
      session: { sessionId, status: "open", metadata: { assistant_routing_request: JSON.stringify(request) } },
      runtime: { store: { listSessionConversations: async () => [] } }
    }) },
    ensureAgentSession: async () => {
      tries.push(attempts[attempt]);
      return attempts[attempt] === "fails" ? { ok: false, error: "The AI engine isn't ready yet." } : { ok: true };
    },
    mainChatRouting: { stopUnrecovered: async (_sessionId, _options, input) => { stops.push(input); return true; } },
    sessionConversations: {},
    serverRun: { id: "run-2", isRunning: async () => {
      attempt += 1;
      return attempts[attempt] === "still-running";
    } },
    retryAfterMs: 5
  });
  return { run, tries, stops };
}

test("a chat the recovery could not settle is tried once more after a short wait, and resumes", async () => {
  const { run, tries, stops } = recovery("fails", "ok");
  const { ok, results } = await run();
  assert.equal(ok, true, JSON.stringify(results));
  assert.deepEqual(tries, ["fails", "ok"]);
  assert.deepEqual(stops, [], "nothing stopped");
  assert.equal(results.find((result) => result.chat === "main")?.reconciled, true);
});

test("a chat whose previous server was still stopping is tried once more", async () => {
  const { run, tries, stops } = recovery("still-running", "ok");
  const { ok } = await run();
  assert.equal(ok, true);
  assert.deepEqual(tries, ["ok"]);
  assert.deepEqual(stops, []);
});

test("a chat whose previous server still runs at its second try is left to it, and its failure promises no try that never comes", async () => {
  const { run, tries, stops } = recovery("still-running", "still-running", "ok");
  const { ok, results } = await run();
  assert.equal(ok, false);
  assert.deepEqual(tries, [], "nothing is sent while that server runs the turn");
  assert.deepEqual(stops, [], "it is left to that server");
  const main = results.find((result) => result.chat === "main");
  assert.equal(main?.code, "vibe64_turn_previous_server_running", JSON.stringify(results));
  assert.doesNotMatch(main.error, /tries again/u, "no third try follows the second");
});

test("a chat its second try can't settle either is stopped, once, saying why", async () => {
  const { run, tries, stops } = recovery("fails", "fails", "ok");
  const { ok, results } = await run();
  assert.equal(ok, false);
  assert.deepEqual(tries, ["fails", "fails"], "no third try");
  assert.deepEqual(stops.map(({ error }) => error), ["The AI engine isn't ready yet."]);
  assert.equal(results.find((result) => result.chat === "main")?.stopped, true);
});

// 26 Dec 2026: a pass's final check, its AI idle, sat Checking after the editor restarted until a person carried it on:
// the recovery visited a chat at work or a plan left Checking, never a pass left Checking, so nothing ran it again.
test("a session whose pass's final check was Checking, its AI idle, is reconciled at the restart; one waiting is not", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-pass-recovery-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const store = {
    paths: (id) => ({ sessionRoot: path.join(root, id), conversationsRoot: path.join(root, id, "conversations") }),
    listSessionConversations: async () => []
  };
  const idle = { messageId: "m-1", status: "ended", delivery: "accepted", serverRunId: "run-1", submittedBy: { username: "owner" } };
  const reconciled = [];
  const run = createServiceTurnRecovery({
    state: { lifecycle: { closing: false }, shutdownSignal: new AbortController(),
      assistantRuntime: { authorizeProjectMessage: async (sender) => sender } },
    logger: silentLogger,
    project: { listProjects: async () => ({ projects: [{ slug: "shop", runtime: { open: true } }] }), runInProjectContext: async (_slug, operation) => operation() },
    sessionAccess: { listOpenProjectRuntimeSessions: async () => [{ sessionId: "s-1" }, { sessionId: "s-2" }], projectRuntimeContext: () => ({ projectSlug: "shop" }) },
    assistantContext: { assistantSessionOptions: async (sessionId) => ({
      session: { sessionId, status: "open", metadata: { assistant_routing_request: JSON.stringify(idle) } },
      runtime: { store }
    }) },
    ensureAgentSession: async (sessionId) => {
      reconciled.push(sessionId);
      return { ok: true };
    },
    mainChatRouting: { stopUnrecovered: async () => true },
    sessionConversations: {},
    serverRun: { id: "run-2", isRunning: async () => false },
    retryAfterMs: 5
  });
  const passRun = { pass: "quality", runId: "r-1" };
  await writePassCheck({ runtime: { store }, session: { sessionId: "s-1" } }, { on: true, phase: "checking", passRun, at: "2026-12-26T19:15:00.000Z" });
  await writePassCheck({ runtime: { store }, session: { sessionId: "s-2" } }, {
    on: true, phase: "checking", passRun, at: "2026-12-26T19:15:00.000Z", waiting: { kind: "interrupted", message: "Your next message runs it again." }
  });
  const { ok, results } = await run();
  assert.equal(ok, true, JSON.stringify(results));
  assert.deepEqual(reconciled, ["s-1"], "the Checking pass's chat is reconciled, which runs its check again or makes it wait");
  assert.equal(results.find((result) => result.sessionId === "s-2")?.reason, "nothing-working", "a pass waiting for the person is left");
});
