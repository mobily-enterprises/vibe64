import { computed, effectScope, nextTick, reactive } from "vue";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useVibe64AgentTurnState } from "../../src/composables/useVibe64AgentTurnState.js";

function sessionWithTurn(sessionId, active) {
  return { sessionId, agentSession: { turn: active ? { active: true, id: "turn-1", state: "active" } : {} } };
}

const scopes = [];

function mountTurnState(session) {
  const props = reactive({ agentConnectionStatus: "connected", session });
  const reportActivity = vi.fn();
  const scope = effectScope();
  scopes.push(scope);
  scope.run(() => useVibe64AgentTurnState(props, {
    assistantCanRouteChat: true,
    projectSlug: computed(() => "practice-1"),
    reportActivity,
    sessionId: computed(() => props.session?.sessionId || "")
  }));
  return { props, reportActivity };
}

afterEach(() => {
  for (const scope of scopes.splice(0)) scope.stop();
});

describe("useVibe64AgentTurnState agent-finished", () => {
  it("reports agent-finished once when the same session's turn ends", async () => {
    const { props, reportActivity } = mountTurnState(sessionWithTurn("session-a", true));
    props.session = sessionWithTurn("session-a", false);
    await nextTick();
    expect(reportActivity).toHaveBeenCalledTimes(1);
    expect(reportActivity).toHaveBeenCalledWith("agent-finished", { projectSlug: "practice-1", sessionId: "session-a" });
  });

  it("reports nothing when the person switches away from a session whose agent is working", async () => {
    const { props, reportActivity } = mountTurnState(sessionWithTurn("session-a", true));
    props.session = sessionWithTurn("session-b", false);
    await nextTick();
    props.session = null;
    await nextTick();
    expect(reportActivity).not.toHaveBeenCalled();
  });
});
