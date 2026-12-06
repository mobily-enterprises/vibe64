import { describe, expect, it } from "vitest";
import { conversationTurnPresentation, conversationTurnsPresentation } from "../../src/lib/vibe64ConversationPresentation.js";
import { temporaryAiTranscript } from "../../src/lib/vibe64TemporaryAiTasks.js";
import { aiTaskTranscript } from "../../src/lib/vibe64AiTaskConversation.js";
import { STEER_REPLY_WAITING, steerReplyExcerpt } from "../../src/lib/vibe64SteerReplies.js";

// A message the person steers into a running turn is answered through `vibe64-helper reply`, which Vibe64 keeps in the
// steered message's turn (metadata.steerReply). The chat shows that reply as an ordinary message linked to the steered
// one; every other in-turn update stays progress, folded as before.

const claude = { engineId: "claude", modelId: "opus", modelProviderId: "anthropic", variantId: "high" };
const at = (second) => `2026-12-06T10:00:${String(second).padStart(2, "0")}.000Z`;
const user = (messageId, text, second) => ({ role: "user", messageId, text, at: at(second) });
const progress = (messageId, text, second) => ({ role: "thinking", messageId, text, at: at(second) });
const answer = (messageId, text, second) => ({ role: "assistant", messageId, text, at: at(second) });

/** A turn as the server's history read returns it. */
function turn(turnId, request, rest = [], metadata = {}) {
  const assistant = rest.filter((message) => message.role === "assistant").at(-1) || null;
  return {
    turnId,
    metadata: { engineId: "claude", assistantSelection: claude, ...metadata },
    user: request,
    assistant,
    thinking: rest.filter((message) => message.role === "thinking"),
    commentary: [],
    messages: [request, ...rest.filter((message) => message.role !== "assistant"), ...(assistant ? [assistant] : [])]
  };
}

const request = turn("000001", user("request-1", "Build the checkout form", 0), [progress("p-1", "Reading the form component.", 5)]);
const steered = (reply) => turn("000002", user("steer-a", "Use blue buttons", 10),
  [progress("p-2", "Changing the colours.", 15), progress("p-3", "Running the form tests.", 40)],
  { replyRequested: true, ...(reply ? { steerReply: { text: reply, at: at(20), turnId: "native-turn-1" } } : {}) });

const agentMessages = (shown) => shown.messages.filter((message) => message.role !== "user");
const transcripts = (turns) => {
  const adapter = { conversation: { turns }, delivery: null, actions: {} };
  const options = { routingRequest: null, working: true, scrollKey: "x", actions: {} };
  return [temporaryAiTranscript(adapter, options).conversation.turns, aiTaskTranscript(adapter, options).conversation.turns];
};

describe("a steered message's reply", () => {
  it("shows the reply command's answer as a visible message linked to the steered message; the other narration stays folded", () => {
    const [shownRequest, shownSteer] = conversationTurnsPresentation([request, steered("Blue it is: every button now.")]);
    const reply = agentMessages(shownSteer).find((message) => message.role === "assistant");
    expect(reply).toMatchObject({ role: "assistant", text: "Blue it is: every button now.", at: at(20),
      messageId: "steer-a:reply", replyTo: { messageId: "steer-a", text: "Use blue buttons" } });
    expect(steerReplyExcerpt(reply.replyTo)).toBe("“Use blue buttons”");
    expect(shownSteer.steerReply).toBe("replied");
    // Every other in-turn update is exactly what the chat showed before: progress, which the transcript folds.
    const before = conversationTurnPresentation(steered(""));
    expect(agentMessages(shownSteer).filter((message) => message !== reply)).toEqual(agentMessages(before));
    expect(agentMessages(shownSteer).filter((message) => message !== reply).map(({ role }) => role)).toEqual(["thinking", "thinking"]);
    expect(shownRequest).toEqual(conversationTurnPresentation(request));
    // Temporary chats and AI tasks' Chat show it the same way.
    for (const turns of transcripts([request, steered("Blue it is: every button now.")])) {
      expect(turns[1].messages.find((message) => message.role === "assistant"))
        .toMatchObject({ text: "Blue it is: every button now.", replyTo: { messageId: "steer-a" } });
      expect(turns[1].steerReply).toBe("replied");
    }
  });

  it("gives two steered messages each their own reply", () => {
    const second = turn("000003", user("steer-b", "Is the total right?", 30), [progress("p-4", "Checking the total.", 35)],
      { replyRequested: true, steerReply: { text: "Yes, tax included.", at: at(38), turnId: "native-turn-1" } });
    const shown = conversationTurnsPresentation([request, steered("Blue it is."), second]);
    const replies = shown.map((entry) => entry.messages.filter((message) => message.role === "assistant")
      .map(({ text, replyTo }) => [replyTo.messageId, text]));
    expect(replies).toEqual([[], [["steer-a", "Blue it is."]], [["steer-b", "Yes, tax included."]]]);
    expect(shown.map((entry) => entry.steerReply)).toEqual([undefined, "replied", "replied"]);
  });

  it("waits for a reply until the turn's final message, which then answers a steered message the command never did", () => {
    const [, waiting] = conversationTurnsPresentation([request, steered("")]);
    expect(waiting.steerReply).toBe("waiting");
    expect(STEER_REPLY_WAITING).toBe("Waiting for a reply");
    expect(agentMessages(waiting).some((message) => message.role === "assistant")).toBe(false);
    // The turn ends: its final message, saved in the steered message's turn, answers it, and stays as it was.
    const ended = turn("000002", user("steer-a", "Use blue buttons", 10),
      [progress("p-2", "Changing the colours.", 15), answer("final", "The buttons are blue and the tests pass.", 60)],
      { replyRequested: true });
    const [, answered] = conversationTurnsPresentation([request, ended]);
    expect(answered.steerReply).toBe("answered");
    expect(answered.messages.filter((message) => message.role === "assistant"))
      .toEqual([expect.objectContaining({ messageId: "final", text: "The buttons are blue and the tests pass." })]);
    // A final message in a later turn (another steered message's) answers it as well.
    const later = turn("000003", user("steer-b", "Is the total right?", 30), [answer("final-2", "All done.", 70)], { replyRequested: true });
    expect(conversationTurnsPresentation([request, steered(""), later]).map((entry) => entry.steerReply))
      .toEqual([undefined, "answered", "answered"]);
  });

  it("leaves an unsteered turn exactly as it was", () => {
    const finished = turn("000004", user("request-2", "Now the invoice page", 80),
      [progress("p-5", "Reading the invoice.", 85), answer("final-3", "The invoice page is done.", 90)]);
    const turns = [request, finished];
    expect(conversationTurnsPresentation(turns)).toEqual(turns.map((entry) => conversationTurnPresentation(entry)));
    for (const shown of conversationTurnsPresentation(turns)) expect(shown).not.toHaveProperty("steerReply");
  });
});
