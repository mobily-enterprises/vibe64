import { unmatchedOptimisticMessages } from "@jskit-ai/assistant-core/client/conversation-delivery";
import { createApp, effectScope, reactive } from "vue";
import { afterEach, describe, expect, it, vi } from "vitest";

import { attachConversationRuntime } from "./helpers/conversationRuntimeFixture.js";

import {
  chatMessagePayload,
  createChatMessageId
} from "../../src/lib/vibe64ChatMessage.js";

describe("direct chat messages", () => {
  it("builds a plain message payload", () => {
    expect(chatMessagePayload("  Tighten the tests.  ")).toEqual({
      displayMessage: "Tighten the tests.",
      message: "Tighten the tests."
    });
    expect(chatMessagePayload("   ")).toBeNull();
  });

  it("sends attachment references without trusting browser filesystem paths", () => {
    const attachmentId = "12345678-1234-4234-8234-123456789abc";
    const payload = chatMessagePayload("Please inspect [Image #1].", [{
      attachmentId,
      fileName: "screenshot.png",
      path: "/tmp/vibe64-attachments/session/screenshot.png",
      reference: "[Image #1]",
      size: 2048
    }]);

    expect(payload.displayMessage).toBe("Please inspect [Image #1].");
    expect(payload.displayAttachments).toEqual([{
      attachmentId,
      fileName: "screenshot.png",
      reference: "[Image #1]",
      size: 2048
    }]);
    expect(payload.attachmentIds).toEqual([attachmentId]);
    expect(payload.message).toBe("Please inspect [Image #1].");
    expect(JSON.stringify(payload)).not.toContain("/tmp/");
  });

  it("creates unique ids for one browser origin", () => {
    const first = createChatMessageId({
      now: 1234,
      originId: "tab:test",
      sequence: 1
    });
    const second = createChatMessageId({
      now: 1234,
      originId: "tab:test",
      sequence: 2
    });

    expect(first).toBe("message_tab_test_ya_1");
    expect(second).toBe("message_tab_test_ya_2");
  });

  it("removes optimistic messages when canonical conversation turns arrive", () => {
    const optimistic = {
      createdAtMs: Date.parse("2026-08-14T01:02:03.000Z"),
      id: "message:test",
      status: "pending",
      text: "Build it."
    };
    expect(unmatchedOptimisticMessages([{
      user: {
        at: "2026-08-14T01:02:04.000Z",
        text: "Build it."
      }
    }], [optimistic])).toEqual([]);
    expect(unmatchedOptimisticMessages([], [{
      ...optimistic,
      status: "failed"
    }])).toHaveLength(1);
    expect(unmatchedOptimisticMessages([{
      user: {
        at: "2026-08-14T01:03:00.000Z",
        messageId: "message:test",
        text: "Server-rendered text"
      }
    }], [{
      ...optimistic,
      status: "failed"
    }])).toEqual([]);
  });
});

vi.mock("vue-router", () => ({ useRoute: () => reactive({ path: "/app/project/chat-test/dashboard/files", query: {} }),
  useRouter: () => ({ push: vi.fn(), replace: vi.fn() }) }));
vi.mock("@/composables/useVibe64ProjectScope.js", async () => {
  const { ref } = await import("vue");
  return { useVibe64ProjectSlug: () => ref("chat-test") };
});
vi.mock("@/lib/vibe64AsyncComponent.js", () => ({ defineVibe64AsyncComponent: () => ({ name: "AsyncComponent" }) }));
vi.mock("@local/vibe64-accounts/client", () => ({ useVibe64Accounts: () => ({ status: { value: null } }) }));

// The one wording for background work (8 Dec 2026): the chat's working line shows it while the plan's full test suite
// runs with no AI turn, as it already does while an AI turn waits on its own commands.
describe("the chat's working line while the session waits on background commands", () => {
  const scopes = [];
  afterEach(() => { for (const scope of scopes.splice(0)) scope.stop(); });
  async function createView() {
    const { useVibe64AutopilotView } = await import("../../src/composables/useVibe64AutopilotView.js");
    const props = reactive({
      active: true, agentConnectionStatus: "connected", chatCollapsed: false, conversationLog: { turns: [] }, page: {},
      projectContext: {}, projectPane: "dashboard", sendAgentMessage: vi.fn(async () => true),
      interruptAgentTurn: vi.fn(async () => true), cancelAgentMessage: vi.fn(async () => true),
      refreshSessionData: vi.fn(async () => null), retryWorkspaceSetup: vi.fn(async () => true),
      saveSessionWork: vi.fn(async () => ({ ok: true })), sessionArchive: {}, sessionSelectionArchived: false,
      sessionsApiPath: "/api/sessions", sessionToolbar: {},
      session: { agentSession: { turn: {} }, metadata: {}, sessionId: "session-1", sessionRoot: "/tmp/state/session-1" }
    });
    const scope = effectScope();
    scopes.push(scope);
    const view = createApp({}).runWithContext(() => scope.run(() => useVibe64AutopilotView(attachConversationRuntime(props), vi.fn())));
    return { props, view };
  }

  it("reads the generic label with its detail with no AI turn, today's label for an AI turn's own commands, and hides with neither", async () => {
    const { props, view } = await createView();
    expect(view.thinkingVisible.value).toBe(false);
    view.backgroundWork.value = "the full test suite, part 2 of 9";
    expect(view.thinkingVisible.value).toBe(true);
    expect(view.thinkingLabel.value).toBe("Still working · waiting on background commands (the full test suite, part 2 of 9)…");
    expect(view.thinkingAnimated.value).toBe(true);
    // An AI turn keeps priority: waiting on its own background tasks it says so in the noun its icon and panel use.
    props.session.agentSession.turn = { active: true, id: "turn-1", state: "active", phase: "background" };
    expect(view.thinkingLabel.value).toBe("Still working · waiting on background tasks…");
    // The AI's list says its last task has ended, with no count of its own: the line no longer says it waits on them.
    props.session.agentSession.turn = { active: true, id: "turn-1", state: "active", phase: "background",
      backgroundTasks: 0, backgroundItems: [] };
    expect(view.thinkingLabel.value).toBe("Assistant is working...");
    // Its list unknown but a count given, it still waits on them.
    props.session.agentSession.turn = { active: true, id: "turn-1", state: "active", phase: "background",
      backgroundTasks: 2, backgroundItems: null };
    expect(view.thinkingLabel.value).toBe("Still working · waiting on 2 background tasks…");
    props.session.agentSession.turn = {};
    view.backgroundWork.value = "";
    expect(view.thinkingVisible.value).toBe(false);
    expect(view.thinkingLabel.value).toBe("");
  });
});
