import { describe, expect, it } from "vitest";
import { createSessionChangedPublisher } from "../../packages/vibe64-core/src/server/sessionRealtimeEvents.js";
import { sessionListRealtimeShouldRefresh } from "../../src/composables/useVibe64SessionData.js";
import { outputTargetsRealtimeShouldRefresh } from "../../src/lib/vibe64LaunchStatus.js";
import { mountedSessionRealtimeShouldRefresh } from "../../src/lib/vibe64MountedSessionState.js";

// The reads one session change costs. A page showing the session reads its detail and its renewal state again when the
// change invalidates detail (useVibe64MountedSessionData, useVibe64SessionRenewal), its AI access when it invalidates
// access (useVibe64AssistantAccess) and its outputs when it names them (useVibe64OutputStatus); every page with the
// project open, the viewer's own included, reads the session list again when the change's summary invalidates the
// list (useVibe64SessionData). JSKIT reads each active query again exactly when its realtime match accepts the change,
// so these are the GETs the server answers for each change.
async function publishedFor(reason, payload = null) {
  const published = [];
  await createSessionChangedPublisher({ events: { async publish(event) { published.push(event); return event; } } })("s1", {
    reason,
    payload,
    session: { sessionId: "s1", projectSlug: "alpha", revision: 5 }
  });
  return {
    full: published.find(({ realtime }) => realtime.event === "vibe64.session.changed")?.realtime.payload,
    summary: published.find(({ realtime }) => realtime.event === "vibe64.session.summary.changed")?.realtime.payload
  };
}

async function readsFor(reason, payload = null) {
  const { full, summary } = await publishedFor(reason, payload);
  const viewer = [];
  if (mountedSessionRealtimeShouldRefresh({ payload: full }, "s1")) viewer.push("detail", "renewal");
  if (mountedSessionRealtimeShouldRefresh({ payload: full }, "s1", "includeAccess")) viewer.push("access");
  if (outputTargetsRealtimeShouldRefresh({ payload: full }, "s1")) viewer.push("outputs");
  return { viewer, projectPages: summary && sessionListRealtimeShouldRefresh({ payload: summary }, "alpha") ? ["list"] : [] };
}

// A completed block as each engine publishes it: the turn it changed and the live stream, which reach the viewers
// through their conversation subscription.
const COMPLETED_BLOCK = Object.freeze({
  conversationLogPatch: { type: "upsert-turn", turn: { turnId: "000002", messages: [{ role: "assistant", text: "Done." }] } },
  conversationStream: { revision: 3, messages: [] }
});

describe("the reads a session change costs", () => {
  it("a completed assistant block costs its viewers and project pages no read, whichever engine wrote it", async () => {
    for (const reason of [
      "claude-stream-message",
      "codex-app-server-terminal-assistant-message",
      "opencode-server-assistant-message"
    ]) {
      expect(await readsFor(reason, COMPLETED_BLOCK), reason).toEqual({ viewer: [], projectPages: [] });
    }
  });

  // Codex publishes codex-plan-usage on each account rate-limit notification, Claude claude-plan-usage on each rate
  // limit event, and providerUsage agent-plan-usage at a turn's start and end. Only the chat's plan usage display shows
  // usage, and it reads its own /agent-plan-usage on exactly these reasons (Vibe64AgentPlanUsage.vue,
  // vibe64CodexPlanUsage.vitest.js); the session's detail, renewal, access, outputs and list hold none of it.
  it("a plan usage change costs no session read on any page, and its viewers still learn of it", async () => {
    for (const reason of ["agent-plan-usage", "claude-plan-usage", "codex-plan-usage"]) {
      expect(await readsFor(reason), reason).toEqual({ viewer: [], projectPages: [] });
      expect((await publishedFor(reason)).full, reason).toMatchObject({ sessionId: "s1", projectSlug: "alpha", reason });
    }
  });

  it("a delivered Claude message still reads the session once: it adds a turn the renewal advice counts", async () => {
    expect(await readsFor("claude-stream-message-delivered")).toEqual({ viewer: ["detail", "renewal"], projectPages: [] });
  });
});
