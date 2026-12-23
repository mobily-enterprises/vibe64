import { expect, it } from "vitest";
import {
  agentTurnRealtimeOverlayFromPayload,
  sessionWithAgentTurnRealtimeOverlay
} from "../../src/lib/vibe64AgentTurnRealtimeOverlay.js";

// A turn's quiet stretch (its `quietWait`) is the server's word in each turn it publishes: a newer turn overlay that
// carries none, or carries null, means the stretch ended, so the working line keeps no old "quiet for M min" label.

const QUIET = { since: "2026-12-23T10:00:00.000Z", items: 1 };

function session(turn) {
  return { sessionId: "s1", revision: 4, agentRuns: [], agentSession: { thread: { id: "thread-1" }, turn } };
}

function overlay(turn) {
  return agentTurnRealtimeOverlayFromPayload({
    sessionId: "s1",
    revision: 5,
    reason: "claude-stream-turn-active",
    agentSession: { thread: { id: "thread-1" }, turn: { id: "turn-1", active: true, ...turn } }
  }, "s1");
}

it("a newer turn overlay without the quiet stretch clears the one the session's read showed", () => {
  const shown = sessionWithAgentTurnRealtimeOverlay(session({ id: "turn-1", active: true, quietWait: QUIET }), overlay({}));
  expect(shown.revision).toBe(5);
  expect(shown.agentSession.turn.quietWait ?? null).toBeNull();
});

it("a turn overlay that says the stretch ended (null) clears it, and one that carries it shows it", () => {
  const base = session({ id: "turn-1", active: true, quietWait: QUIET });
  expect(sessionWithAgentTurnRealtimeOverlay(base, overlay({ quietWait: null })).agentSession.turn.quietWait).toBeNull();
  expect(sessionWithAgentTurnRealtimeOverlay(session({ id: "turn-1", active: true }), overlay({ quietWait: QUIET }))
    .agentSession.turn.quietWait).toEqual(QUIET);
});

it("an overlay of the run alone, with no turn, leaves the turn's quiet stretch as the read showed it", () => {
  const runOnly = agentTurnRealtimeOverlayFromPayload({
    sessionId: "s1", revision: 5, agentRun: { id: "run-1", active: true }
  }, "s1");
  const shown = sessionWithAgentTurnRealtimeOverlay(session({ id: "turn-1", active: true, quietWait: QUIET }), runOnly);
  expect(shown.agentSession.turn.quietWait).toEqual(QUIET);
});
