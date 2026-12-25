import path from "node:path";
import { createSSRApp, defineComponent, h } from "vue";
import { renderToString } from "@vue/server-renderer";
import { describe, expect, it, vi } from "vitest";

vi.mock("vuetify/components/VBtn", () => ({ VBtn: passthroughComponent("button") }));
vi.mock("vuetify/components/VIcon", () => ({ VIcon: passthroughComponent("span") }));
vi.mock("vuetify/components/VChip", () => ({ VChip: passthroughComponent("button") }));
vi.mock("vuetify/components/VProgressCircular", () => ({ VProgressCircular: passthroughComponent("span") }));
vi.mock("vuetify/components/VTooltip", () => ({ VTooltip: passthroughComponent("aside") }));
vi.mock("@/components/studio/vibe64-session/Vibe64AssistantSessionDialog.vue", () => ({
  default: defineComponent({ setup: () => () => null })
}));

import Vibe64SessionToolbar from "../../src/components/studio/vibe64-session/Vibe64SessionToolbar.vue";
import { createVibe64SessionTooltipState, VIBE64_SESSION_TOOLTIP_KEY } from "../../src/lib/vibe64SessionTooltip.js";
import { BACKGROUND_WORK_SHORT } from "../../src/lib/vibe64BackgroundWorkLabel.js";

import { compileClientRender } from "./helpers/compiledComponent.js";

compileClientRender(Vibe64SessionToolbar, path.resolve("src/components/studio/vibe64-session/Vibe64SessionToolbar.vue"),
  "vibe64-session-toolbar-checking-test");

function passthroughComponent(element) {
  return defineComponent({
    inheritAttrs: false,
    setup(_props, { attrs, slots }) {
      return () => h(element, attrs, slots.default?.());
    }
  });
}

async function renderTab(session) {
  const app = createSSRApp(Vibe64SessionToolbar, {
    selectedSessionId: session.sessionId,
    archive: { command: { isRunning: false } },
    toolbar: {
      canCreateSession: true,
      createSession: vi.fn(),
      createSessionRunning: false,
      createSessionTitle: "Create a new Vibe64 session",
      sessionsApiPath: "",
      sessions: [session]
    }
  });
  app.provide(VIBE64_SESSION_TOOLTIP_KEY, createVibe64SessionTooltipState());
  const html = await renderToString(app);
  const tab = html.match(/<button[^>]*class="studio-ai-sessions__tab[ "][^>]*>/u)?.[0] || "";
  const describedBy = tab.match(/aria-describedby="([^"]*)"/u)?.[1] || "";
  return {
    ariaLabel: tab.match(/aria-label="([^"]*)"/u)?.[1] || "",
    // What the tab's accessible description says: the element its aria-describedby names.
    description: describedBy ? (html.match(new RegExp(`<[^>]+id="${describedBy}"[^>]*>([^<]*)<`, "u"))?.[1] || "") : "",
    classes: (tab.match(/class="([^"]*)"/u)?.[1] || "").split(/\s+/u),
    status: html.match(/<dt[^>]*>Status<\/dt><dd[^>]*>([^<]*)<\/dd>/u)?.[1] || "",
    // What marks its state where the dot is: the needs-you icon, or the dot.
    mark: html.includes("studio-ai-sessions__needs-you") ? "needs-you icon"
      : html.includes("studio-ai-sessions__status-icon") ? "stopped icon"
        : html.includes("studio-ai-sessions__status-dot") ? "dot" : ""
  };
}

const base = { sessionId: "session-1", status: "idle", title: "Tidy the login" };

describe("session tab while the plan's suite runs in the background", () => {
  it("shows the busy and checking classes, the background tooltip and accessible name", async () => {
    const tab = await renderTab({ ...base, planChecking: true });
    expect(tab.classes).toContain("studio-ai-sessions__tab--thinking");
    expect(tab.classes).toContain("studio-ai-sessions__tab--checking");
    expect(tab.status).toBe(BACKGROUND_WORK_SHORT);
    expect(BACKGROUND_WORK_SHORT).toBe("Waiting on background commands");
    expect(tab.ariaLabel).toMatch(/, waiting on background commands\.?$/u);
  });

  it("leaves an idle tab without either class or the background words", async () => {
    const tab = await renderTab({ ...base });
    expect(tab.classes).not.toContain("studio-ai-sessions__tab--thinking");
    expect(tab.classes).not.toContain("studio-ai-sessions__tab--checking");
    expect(tab.status).not.toBe(BACKGROUND_WORK_SHORT);
    expect(tab.ariaLabel).not.toMatch(/background/u);
  });

  it("keeps Working when the AI is at work, even while the suite runs", async () => {
    const tab = await renderTab({ ...base, agentThinking: true, planChecking: true });
    expect(tab.classes).toContain("studio-ai-sessions__tab--thinking");
    expect(tab.status).toBe("Working");
    expect(tab.ariaLabel).not.toMatch(/background/u);
  });
});

// 9 Dec 2026: a session whose plan stopped at its final check looked like any idle session. A session that needs the
// person (its plan on and waiting for them, which their next message carries on, or its request waiting for their reply)
// has the needs-you tab: an icon in the warning colour where its dot is (its shape says it, not only its colour), "Needs
// you" as its status, and a short accessible name with what it waits for as its description (Material 3 review, 9 Dec
// 2026: the whole message was read as its name on every focus). A paused plan needs no one (15 Dec 2026).
describe("session tab that needs the person", () => {
  const waiting = { ...base, metadata: { assistant_routing_request: JSON.stringify({ schemaVersion: 8, status: "complete",
    delivery: "accepted", stage: "implementation" }) },
  planWaiting: { kind: "check-not-run", why: "the final check couldn't run" } };

  it("marks a session whose plan waits for the person, with its short line: why is the AI's to say in the chat", async () => {
    const tab = await renderTab(waiting);
    expect(tab.classes).toContain("studio-ai-sessions__tab--needs-you");
    expect(tab.classes).not.toContain("studio-ai-sessions__tab--thinking");
    expect(tab.mark).toBe("needs-you icon");
    expect(tab.status).toBe("Needs you");
    expect(tab.ariaLabel).toMatch(/, needs you\.$/u);
    expect(tab.ariaLabel).not.toMatch(/Waiting for you/u);
    expect(tab.description.replaceAll("&#39;", "'")).toBe("Waiting for you: the final check couldn't run");
    // The AI's wait for something outside the chat says what, in its words.
    const outside = await renderTab({ ...waiting, planWaiting: { kind: "outside", why: "the DNS change to propagate" } });
    expect(outside.ariaLabel).toBe(tab.ariaLabel);
    expect(outside.description).toBe("Waiting for: the DNS change to propagate");
  });

  it("shows a paused plan as Plan paused, needing no one, even where it waited before the person paused it", async () => {
    const paused = await renderTab({ ...waiting, planPaused: true });
    expect(paused.classes).not.toContain("studio-ai-sessions__tab--needs-you");
    expect(paused.mark).toBe("dot");
    expect(paused.status).toBe("Plan paused");
    expect([paused.ariaLabel, paused.description]).toEqual([expect.not.stringMatching(/needs you/u), ""]);
  });

  it("marks a session whose request waits for the person's reply, as a question does", async () => {
    const tab = await renderTab({ ...base, metadata: { assistant_routing_request: JSON.stringify({ schemaVersion: 8, status: "complete",
      delivery: "accepted", stage: "implementation", awaitingAnswer: true }) } });
    expect(tab.classes).toContain("studio-ai-sessions__tab--needs-you");
    expect(tab.status).toBe("Needs you");
    expect(tab.ariaLabel).toMatch(/, needs you\.$/u);
    expect(tab.description, "a question is in the chat: nothing to describe").toBe("");
  });

  it("keeps Working while the AI is at work, and an idle session unmarked", async () => {
    const working = await renderTab({ ...waiting, agentThinking: true });
    expect(working.classes).not.toContain("studio-ai-sessions__tab--needs-you");
    expect(working.status).toBe("Working");
    expect(working.mark).toBe("dot");
    const idle = await renderTab({ ...base });
    expect(idle.classes).not.toContain("studio-ai-sessions__tab--needs-you");
    expect(idle.mark).toBe("dot");
    expect(idle.ariaLabel).not.toMatch(/needs you/u);
  });
});

// A blocked or failed session was told from a healthy one by the dot's colour alone, and its accessible name left its
// status out (Quality pass, 25 Dec 2026): an icon takes the dot's place, and the name says it.
describe("session tab that is blocked or failed", () => {
  it.each(["blocked", "failed"])("shows a %s session with an icon where its dot is and its status in its name", async (status) => {
    const tab = await renderTab({ ...base, status });
    expect(tab.mark).toBe("stopped icon");
    expect(tab.ariaLabel).toMatch(new RegExp(`, ${status}\\.$`, "u"));
  });

  it("keeps an idle or active session's dot, and shows an archiving one by its archiving words", async () => {
    for (const status of ["idle", "active"]) {
      const tab = await renderTab({ ...base, status });
      expect(tab.mark).toBe("dot");
      expect(tab.ariaLabel).not.toMatch(/blocked|failed/u);
    }
    const archiving = await renderTab({ ...base, status: "failed", archiving: true });
    expect(archiving.mark).toBe("dot");
    expect(archiving.ariaLabel).toMatch(/Archiving session\.$/u);
  });
});
