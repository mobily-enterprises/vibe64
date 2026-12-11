import { createSSRApp, h } from "vue";
import { renderToString } from "vue/server-renderer";
import { createVuetify } from "vuetify";
import { describe, expect, it } from "vitest";
import ContextZap from "../../src/components/studio/vibe64-session/Vibe64ContextZap.vue";
import { conversationTurnPresentation } from "../../src/lib/vibe64ConversationPresentation.js";
import { temporaryAiTranscript } from "../../src/lib/vibe64TemporaryAiTasks.js";
import { aiTaskTranscript } from "../../src/lib/vibe64AiTaskConversation.js";

describe("main chat turn presentation", () => {
  it("shows a note Vibe64 steered into a working turn as a system row, not as the person's message", () => {
    const note = "Vibe64 saved this session's work as it was when Save started, including unfinished changes.";
    const user = { role: "user", text: note, messageId: "note-1", at: "2026-11-09T01:00:00.000Z" };
    const shown = conversationTurnPresentation({
      turnId: "000007",
      metadata: { actorDisplayName: "Vibe64", actorId: "app", vibe64Note: true },
      user,
      messages: [user]
    });
    expect(shown.user).toBeNull();
    expect(shown.system).toMatchObject({ role: "system", text: note, messageId: "note-1" });

    const typed = conversationTurnPresentation({ turnId: "000008", metadata: { actorId: "person" }, user, messages: [user] });
    expect(typed.user).toMatchObject({ role: "user", text: note });
    expect(typed.system).toBeUndefined();
  });

  // 11 Dec 2026: the owner saw "Why couldn't the final check run?" in their own bubble and asked who wrote it.
  it("shows a message Vibe64 sent the AI by itself as Vibe64's row, not as the person's message", () => {
    const asked = { role: "user", text: "Why couldn't the final check run?", messageId: "report-1", at: "2026-12-11T02:51:39.000Z" };
    const shown = conversationTurnPresentation({ turnId: "000533", metadata: { actorId: "app", actorDisplayName: "Vibe64" },
      user: asked, messages: [asked] });
    expect(shown.user).toBeNull();
    expect(shown.system).toMatchObject({ role: "system", text: "Why couldn't the final check run?", messageId: "report-1" });
  });

  it("gives a turn interruption's system row its red entry in Main chat, temporary chats and AI tasks' Chat", () => {
    const entry = { cause: "crash", at: "2026-11-24T04:18:05.000Z", outcome: "resumed", crashMessage: "read ECONNRESET" };
    const system = { role: "system", text: "Vibe64 crashed at 04:18 UTC: read ECONNRESET.\nResumed after Vibe64 restarted at 04:18 UTC.",
      messageId: "vibe64-turn-interrupted:m:t:resumed", at: "2026-11-24T04:18:30.000Z" };
    const turn = { turnId: "000009", metadata: { vibe64TurnInterruption: entry }, system, messages: [system] };
    expect(conversationTurnPresentation(turn).system).toEqual({ ...system, turnInterruption: entry });
    const adapter = { conversation: { turns: [turn] }, delivery: null, actions: {} };
    const options = { routingRequest: null, working: false, scrollKey: "x", actions: {} };
    expect(temporaryAiTranscript(adapter, options).conversation.turns[0].system.turnInterruption).toEqual(entry);
    expect(aiTaskTranscript(adapter, options).conversation.turns[0].system.turnInterruption).toEqual(entry);
    // Any other system row is Vibe64's ordinary status.
    expect(conversationTurnPresentation({ ...turn, metadata: {} }).system).toEqual(system);
  });

  // A stopped Codex turn's notice keeps who and when as its fields; every chat says them on the viewer's own clock,
  // whoever reads it: never "You stopped", never the UTC time the server wrote.
  it("says who or what stopped a turn, at the stop's time on the viewer's own clock", () => {
    const zone = process.env.TZ;
    process.env.TZ = "Asia/Tokyo";
    try {
      const at = "2026-12-03T14:03:00.000Z";
      const viewerTime = new Date(at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
      const remains = " Saved file changes remain; send a message to continue.";
      const system = { role: "system", text: `Stopped by Ana at 14:03 UTC.${remains}`, messageId: "codex-turn-outcome-1" };
      const turn = stop => ({ turnId: "000010", metadata: { vibe64TurnStop: stop }, system, messages: [system] });
      expect(conversationTurnPresentation(turn({ by: "person", name: "Ana", at })).system.text)
        .toBe(`Stopped by Ana at ${viewerTime}.${remains}`);
      expect(viewerTime).not.toMatch(/14:03|UTC/u);
      expect(conversationTurnPresentation(turn({ by: "person", at })).system.text).toBe(`Stopped by someone at ${viewerTime}.${remains}`);
      expect(conversationTurnPresentation(turn({ by: "shutdown", at })).system.text)
        .toBe(`Stopped when the application shut down, at ${viewerTime}.${remains}`);
      expect(conversationTurnPresentation(turn({ by: "timeLimit", at })).system.text)
        .toBe(`The conversation request exceeded its time limit (at ${viewerTime}).${remains}`);
      for (const stop of [{ by: "application", at }, { by: "timeLimit", at }, { by: "shutdown", at }]) {
        expect(conversationTurnPresentation(turn(stop)).system.text).not.toMatch(/You stopped|Ana/u);
      }
      const adapter = { conversation: { turns: [turn({ by: "person", name: "Ben", at })] }, delivery: null, actions: {} };
      const options = { routingRequest: null, working: false, scrollKey: "x", actions: {} };
      expect(temporaryAiTranscript(adapter, options).conversation.turns[0].system.text).toBe(`Stopped by Ben at ${viewerTime}.${remains}`);
    } finally {
      if (zone === undefined) delete process.env.TZ;
      else process.env.TZ = zone;
    }
  });

  // 11 Dec 2026: the owner asked for a zap to be obvious in the chat, highlighted, there after a reload too.
  it("highlights a zap's notice with its time on the viewer's own clock", async () => {
    const zone = process.env.TZ;
    process.env.TZ = "Asia/Tokyo";
    try {
      const at = "2026-12-11T05:23:00.000Z";
      const text = "Context zapped at Dec 11, 05:23 UTC; the AI starts a fresh conversation and can't see the chat above.";
      const system = { role: "system", text, messageId: "conversation-zap-op" };
      const shown = conversationTurnPresentation({ turnId: "000011", metadata: { vibe64ContextZap: { at } }, system, messages: [system] });
      expect(shown.system).toMatchObject({ text, contextZap: { at } });
      expect(conversationTurnPresentation({ turnId: "000012", system, messages: [system] }).system.contextZap).toBeUndefined();
      const app = createSSRApp({ render: () => h(ContextZap, { entry: shown.system.contextZap }) });
      app.use(createVuetify());
      const html = await renderToString(app);
      const viewerTime = new Date(at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
      expect(html).toContain("v-alert");
      expect(html).toContain("text-info");
      expect(html).toContain(`Context zapped at ${viewerTime}; the AI starts a fresh conversation and can&#39;t see the chat above.`);
      expect(viewerTime).not.toMatch(/05:23/u);
    } finally {
      if (zone === undefined) delete process.env.TZ;
      else process.env.TZ = zone;
    }
  });
});
