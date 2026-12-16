import { createSSRApp, defineComponent, h } from "vue";
import { renderToString } from "vue/server-renderer";
import { describe, expect, it, vi } from "vitest";
import { createAssistantMessageDelivery } from "@jskit-ai/assistant-core/client/conversation-delivery";
import { chatTurnsWithPlanState, chatTurnsWithRouting, routedChatMessage, trackRoutedMessage } from "../../src/lib/vibe64ChatDelivery.js";

vi.mock("vuetify/components/VBtn", () => ({
  VBtn: defineComponent({ setup: (_props, { attrs, slots }) => () => h("button", attrs, slots.default?.()) })
}));
import ConversationStatus from "../../src/components/studio/vibe64-session/Vibe64ConversationStatus.vue";

const request = { schemaVersion: 5, messageId: "message-1", status: "working", delivery: "sending", stage: "implementation", input: { message: "Hello" }, assignments: {} };

describe("routed chat delivery presentation", () => {
  it.each(["failed", "uncertain"])("shows a same-ID retry as Pending while the server still reports %s", async status => {
    const delivery = createAssistantMessageDelivery();
    const oldRoute = { ...request, delivery: status, error: "Previous send failed." };
    await delivery.send({ message: "Hello" }, { messageId: request.messageId, deliver: async () => false });
    const pending = Promise.withResolvers();
    const retry = delivery.send({ message: "Hello" }, {
      messageId: request.messageId, deliver: () => pending.promise
    });
    const [turn] = chatTurnsWithRouting(delivery.turns([]), oldRoute);
    expect(turn.optimistic).toMatchObject({ status: "pending", error: "" });
    expect(turn.system).toBeUndefined();
    expect(routedChatMessage(oldRoute, delivery.find(request.messageId)).status).toBe("pending");

    pending.resolve({ ok: false, error: "New attempt failed." });
    await retry;
    const newRoute = { ...oldRoute, delivery: "failed", error: "New attempt failed." };
    expect(chatTurnsWithRouting(delivery.turns([]), newRoute)[0].optimistic)
      .toMatchObject({ status: "failed", error: "New attempt failed." });
    expect(routedChatMessage(newRoute, delivery.find(request.messageId)).status).toBe("failed");
  });

  it("tracks a message shown only from its route so Cancel can wait for the server, and shows it until the route stops", () => {
    const delivery = createAssistantMessageDelivery();
    const route = { ...request, status: "complete", delivery: "failed", error: "Refused." };
    const [shown] = chatTurnsWithRouting(delivery.turns([]), route);
    trackRoutedMessage(delivery, routedChatMessage(route), []);
    expect(delivery.find(request.messageId)).toMatchObject({ text: "Hello", status: "uncertain" });
    trackRoutedMessage(delivery, routedChatMessage(route), []);
    expect(delivery.state.messages).toHaveLength(1);
    expect(chatTurnsWithRouting(delivery.turns([]), route)).toHaveLength(1);
    expect(shown.user.text).toBe("Hello");
    // Only the server's answer ends it: its route stops and the delivery drops it.
    const stopped = { ...route, stopped: true, cancelled: true };
    expect(chatTurnsWithRouting(delivery.turns([]), stopped)).toHaveLength(1);
    delivery.remove(request.messageId);
    expect(chatTurnsWithRouting(delivery.turns([]), stopped)).toEqual([]);
    // Accepted history is never tracked for Cancel.
    trackRoutedMessage(delivery, { id: request.messageId, text: "Hello", payload: { message: "Hello" } },
      [{ turnId: "saved", user: { messageId: request.messageId, text: "Hello" } }]);
    expect(delivery.state.messages).toEqual([]);
  });

  it("keeps ordinary sends pending, including after a local transport error", async () => {
    const delivery = createAssistantMessageDelivery();
    await delivery.send({ message: "Hello" }, { messageId: request.messageId, deliver: async () => false });
    for (const attemptedMessageId of [undefined, request.messageId]) {
      const turns = chatTurnsWithRouting(delivery.turns([]), { ...request, attemptedMessageId });
      expect(turns).toHaveLength(1);
      expect(turns[0].optimistic).toMatchObject({ status: "pending", error: "" });
      expect(turns[0].system.delivery).toBeUndefined();
    }
  });

  it("shows one unconfirmed message with Retry and no failure/edit/cancel controls", async () => {
    const [turn] = chatTurnsWithRouting([], { ...request, status: "complete", delivery: "uncertain", error: "Connection closed." });
    expect(turn.optimistic.status).toBe("uncertain");
    expect(turn.system.text).toContain("Delivery unconfirmed");
    const html = await renderToString(createSSRApp(ConversationStatus, { message: turn.system }));
    expect(html).toContain("Retry delivery check");
    expect(html).toContain("Connection closed.");
    expect(html).not.toMatch(/Failed:|Cancel|Edit/);
    const [checking] = chatTurnsWithRouting([], { ...request, status: "complete", delivery: "uncertain" }, true);
    const pendingHtml = await renderToString(createSSRApp(ConversationStatus, { message: checking.system }));
    expect(pendingHtml).toContain("disabled");
    expect(pendingHtml).toContain("Checking…");
  });

  it("preserves an actual rejection and its reason", () => {
    const [turn] = chatTurnsWithRouting([], { ...request, status: "complete", delivery: "failed", error: "Access denied." });
    expect(turn.optimistic).toMatchObject({ status: "failed", error: "Access denied." });
    expect(turn.system.delivery).toBeUndefined();
  });

  it("keeps a restored provisional authored row unconfirmed without duplicating it", () => {
    const provisional = { turnId: "saved", user: { messageId: request.messageId, text: "Hello", receipt: false } };
    const turns = chatTurnsWithRouting([provisional], { ...request, status: "complete", delivery: "uncertain", error: "Native receipt unavailable." });
    expect(turns).toHaveLength(1);
    expect(turns[0].user).toEqual(provisional.user);
    expect(turns[0].optimistic.status).toBe("uncertain");
    expect(turns[0].system.delivery.messageId).toBe(request.messageId);
  });

  it("lets confirmed delivery replace stale errors before and after history loads", async () => {
    const delivery = createAssistantMessageDelivery();
    await delivery.send({ message: "Hello" }, { messageId: request.messageId, deliver: async () => false });
    for (const routing of [
      { status: "working", delivery: "accepted" },
      { status: "working", delivery: "pending", followup: {} },
      { status: "working", delivery: "sending", followup: {} },
      { status: "complete", delivery: "uncertain", followup: {} }
    ]) {
      expect(chatTurnsWithRouting(delivery.turns([]), { ...request, ...routing })[0].optimistic)
        .toMatchObject({ status: "accepted", error: "" });
    }
    const receipt = { turnId: "turn-1", user: { messageId: request.messageId, text: "Hello" } };
    const turns = chatTurnsWithRouting(delivery.turns([receipt]), { ...request, status: "complete", delivery: "uncertain", error: "Lost response." });
    expect(turns).toEqual([receipt]);
    await delivery.send({ message: "Hello" }, { messageId: request.messageId, deliver: async () => true });
    const [accepted] = chatTurnsWithRouting(delivery.turns([]), { ...request, status: "complete", delivery: "uncertain", error: "Stale error." });
    expect(accepted.optimistic).toMatchObject({ status: "accepted", error: "" });
    expect(accepted.system).toBeUndefined();
  });
});

it("shows restored review explanations as one system chat message without rewriting or duplicating history", () => {
  const receipt = { turnId: "accepted", user: { messageId: request.messageId, text: "Hello" } };
  // Only a plan's Review and Deslop follows an implementation's handoff (16 Dec 2026: Senior's verification of a review
  // and its "Ready for Senior review." notice are gone).
  const routed = { ...request, mode: "auto", status: "working", delivery: "accepted", stage: "review", planReview: true, followup: {}, outcome: { turnId: "implementation-1", decision: "handoff", explanation: "The work is ready for review." } };
  const original = structuredClone(receipt);
  const turns = chatTurnsWithRouting([receipt], routed);
  expect(turns).toHaveLength(2);
  expect(turns[1].system).toMatchObject({ role: "system", text: "Plan finished: Review and Deslop.\n\nThe work is ready for review." });
  expect(receipt).toEqual(original);
  expect(chatTurnsWithRouting(turns, routed)).toEqual(turns);
  expect(chatTurnsWithRouting(turns, { ...routed, stopped: true })).toEqual(turns);
  expect(chatTurnsWithRouting([], { ...routed, stopped: true })).toEqual([]);
});

it("puts continuation and waiting explanations in chat, preserving the next step and original message", () => {
  for (const decision of ["continue", "wait"]) {
    const turns = chatTurnsWithRouting([], { ...request, status: "complete", delivery: "accepted", outcome: {
      turnId: "implementation-1", decision, explanation: `A required check remains.${decision === "continue" ? "\n\nNext step: Run the focused check." : ""}`,
      ...(decision === "wait" ? { waitsFor: "the staging deploy to finish" } : {})
    } });
    expect(turns).toHaveLength(1);
    expect(turns[0].system.text).toContain("A required check remains.");
    expect(turns[0].system.text.includes("Next step: Run the focused check.")).toBe(decision === "continue");
    // A wait says what it waits for, in the AI's own words.
    expect(turns[0].system.text.startsWith("Waiting for: the staging deploy to finish\n\n")).toBe(decision === "wait");
  }
});

it("clears the delivery warning when the same routing request becomes accepted", () => {
  const uncertain = chatTurnsWithRouting([], { ...request, delivery: "uncertain", error: "Old failure" });
  const [accepted] = chatTurnsWithRouting(uncertain, { ...request, delivery: "accepted" });
  expect(accepted.optimistic.status).toBe("accepted");
  expect(accepted.system?.delivery).toBeUndefined();
  expect(accepted.user.messageId).toBe(request.messageId);
});

it("collapses saved and projected workflow explanations without changing history", async () => {
  for (const decision of ["wait", "continue", "handoff", "complete"]) {
    const message = { messageId: `assistant-routing-outcome:request:turn:${decision}`, blocks: [{ type: "paragraph", text: "The exact reason remains available." }] };
    const original = structuredClone(message);
    const html = await renderToString(createSSRApp(ConversationStatus, { message }));
    expect(html).toContain("Workflow details"); expect(html).toContain("The exact reason remains available.");
    expect(html).toMatch(/<details[^>]*>[\s\S]*The exact reason remains available.[\s\S]*<\/details>/u);
    expect(html).not.toMatch(/<details[^>]*\bopen/u); expect(message).toEqual(original);
  }
  const html = await renderToString(createSSRApp(ConversationStatus, { message: { messageId: "recovery-error", blocks: [{ type: "paragraph", text: "Recovery failed." }] } }));
  expect(html).toContain("Recovery failed."); expect(html).not.toContain("<details");
});

// The simple plan machine (7 Dec 2026): the newest Workflow details say where the plan is now (Working, waiting on
// background commands with the part running, Waiting for you or Paused), in the plan bar's own words, without changing
// the saved history.
it("shows the plan's state in the newest Workflow details, and the part a Checking plan runs", async () => {
  const outcome = (decision) => ({ turnId: `assistant-routing-outcome:request:turn:${decision}`,
    system: { role: "system", messageId: `assistant-routing-outcome:request:turn:${decision}`, text: "Work goes on." } });
  const turns = [outcome("continue"), { turnId: "t1", user: { role: "user", messageId: "m1", text: "Hello" }, messages: [] }, outcome("handoff")];
  const original = structuredClone(turns);
  const line = "Plan: waiting on background commands · the full test suite, part 2 of 4 (unit tests)";
  const shown = chatTurnsWithPlanState(turns, line);
  expect(shown[2].system.planState).toBe(line);
  expect(shown[0].system.planState).toBeUndefined();
  expect(turns).toEqual(original);
  // No plan running: the turns as they are.
  expect(chatTurnsWithPlanState(turns, "")).toBe(turns);
  const message = { messageId: "assistant-routing-outcome:request:turn:handoff", blocks: [{ type: "paragraph", text: "Work goes on." }], planState: line };
  const html = await renderToString(createSSRApp(ConversationStatus, { message }));
  expect(html).toMatch(/<details[^>]*>[\s\S]*Plan: waiting on background commands · the full test suite, part 2 of 4 \(unit tests\)[\s\S]*<\/details>/u);
});

describe("Pending while the assistant works", () => {
  it("drops Pending once the server sent the message's prompt to its running turn", async () => {
    const delivery = createAssistantMessageDelivery();
    const sending = delivery.send({ message: "Hello" }, { messageId: request.messageId, deliver: () => new Promise(() => {}) });
    expect(delivery.find(request.messageId).status).toBe("pending");
    // The server saved the attempt just before writing the prompt, and the assistant's turn for it is running.
    const started = { ...request, attemptedMessageId: request.messageId };
    const [turn] = chatTurnsWithRouting(delivery.turns([]), started, false, { working: true });
    expect(turn.optimistic).toMatchObject({ id: request.messageId, status: "accepted", error: "" });
    expect(turn.optimistic.waiting).toBeUndefined();
    expect(turn.system).toBeUndefined();
    // Shown from its route alone (after a reload, say), it is the same.
    expect(chatTurnsWithRouting([], started, false, { working: true })[0].optimistic.status).toBe("accepted");
    // Before its prompt is sent, or with no turn running, it is still on its way.
    expect(chatTurnsWithRouting(delivery.turns([]), request, false, { working: true })[0].optimistic.status).toBe("pending");
    expect(chatTurnsWithRouting(delivery.turns([]), started)[0].optimistic.status).toBe("pending");
    // A receipt that never comes makes it unconfirmed.
    expect(chatTurnsWithRouting([], { ...started, status: "complete", delivery: "uncertain" }, false,
      { working: true })[0].optimistic.status).toBe("uncertain");
    void sending;
  });

  it("says what a message the assistant has not taken waits for", async () => {
    const delivery = createAssistantMessageDelivery();
    const never = () => new Promise(() => {});
    void delivery.send({ message: "Also check the tests." }, { messageId: "steer", deliver: never });
    void delivery.send({ message: "Next question." }, { messageId: "send", deliver: never, queue: true });
    void delivery.send({ message: "Held by the server." }, { messageId: "held", deliver: never, queue: true });
    void delivery.send({ message: "Deferred by the page." }, { messageId: "deferred", deliver: never, queue: true });
    delivery.wait("held", "Waiting for the assistant to start");
    delivery.wait("deferred", "Waiting for the assistant to finish this step");
    const activity = { working: true, steering: (id) => id === "steer" };
    const waiting = Object.fromEntries(chatTurnsWithRouting(delivery.turns([]), null, false, activity)
      .map((turn) => [turn.optimistic.id, turn.optimistic.waiting]));
    expect(waiting).toEqual({
      steer: "Sending to the assistant's current turn",
      send: "Waiting for the assistant's current turn to end",
      held: "Waiting for the assistant's current turn to end",
      deferred: "Waiting for the assistant to finish this step"
    });
    // With no turn running, Pending keeps the reasons it had.
    const idle = chatTurnsWithRouting(delivery.turns([]), null, false, { working: false });
    expect(idle.map((turn) => turn.optimistic.waiting)).toEqual([undefined, undefined, "Waiting for the assistant to start",
      "Waiting for the assistant to finish this step"]);
  });
});
