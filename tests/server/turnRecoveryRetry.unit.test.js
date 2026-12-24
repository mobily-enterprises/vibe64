import assert from "node:assert/strict";
import test from "node:test";
import { silentLogger } from "@jskit-ai/kernel/server/runtime/logger";
import { createServiceTurnRecovery } from "../../packages/vibe64-terminals/src/server/serviceTurnRecovery.js";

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
