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

  // A Claude turn's start writes only its agent run, which the payload carries for the viewers' detail and project
  // pages' list (agentTurnRealtimeOverlay.js), as Codex's and OpenCode's turn starts do; the access read follows it
  // because a running turn steers. Its end is the last read of the finished turn's detail and renewal: Claude
  // checkpoints the turn just before it writes the run idle (claudeConversationEvents.js), so the checkpoint's read
  // saw it running. The list holds no agent run and follows the summary's turn activity.
  it("a Claude turn's start reads only access, and its end reads its viewers' session and no list", async () => {
    const turn = (active) => ({ agentRun: { active, runId: "run-1" }, agentSession: { turn: { active, id: "turn-1" } } });
    expect(await readsFor("claude-stream-turn-active", turn(true))).toEqual({ viewer: ["access"], projectPages: [] });
    expect(await readsFor("claude-stream-turn-idle", turn(false))).toEqual({ viewer: ["detail", "renewal", "access"], projectPages: [] });
    for (const reason of ["codex-app-server-turn-active", "opencode-server-turn-active"]) {
      expect(await readsFor(reason, turn(true)), reason).toEqual({ viewer: ["access"], projectPages: [] });
    }
    // Project pages still learn the turn's activity, and the repository status still reads after the turn.
    expect((await publishedFor("claude-stream-turn-idle", turn(false))).summary)
      .toMatchObject({ reason: "claude-stream-turn-idle", agentSession: { turn: { active: false } } });
  });

  // A turn's checkpoint records its commit as a background task: the session's detail and list change, and nothing
  // its AI access reads (the routing choice, the selected assistant, the agent runs, the account). Each engine's turn
  // end reads access itself.
  it("a turn's checkpoint reads the session and the list, not AI access", async () => {
    expect(await readsFor("session-turn-checkpoint-updated", { turnChangedPaths: ["src/app.js"] }))
      .toEqual({ viewer: ["detail", "renewal"], projectPages: ["list"] });
  });

  // A plan lives in the session's plans folder (assistantWorkPlan.js), which only the chat's plan view reads, on this
  // reason, with the payload's notice (Vibe64WorkPlan.vue). The session record changes at most by after_plan_base,
  // which no page reads; AI access, renewal and the list read no plan.
  it("a plan change costs no session read on any page, and its viewers still learn of it", async () => {
    expect(await readsFor("work-plan-changed", { planNotice: "Plan updated." })).toEqual({ viewer: [], projectPages: [] });
    const { full, summary } = await publishedFor("work-plan-changed", { planNotice: "Plan updated." });
    expect(full).toMatchObject({ reason: "work-plan-changed", planNotice: "Plan updated." });
    expect(summary).toBeUndefined();
  });

  // The main chat shows its routing request from the session's metadata, which the viewers' detail reads; a routed
  // delivery switches the session's assistant between its routing saves without an event of its own, and AI access
  // follows the selected assistant, so viewers read access too. Project pages show nothing of it.
  it("a routing change reads its viewers' session and access, and reaches no project page", async () => {
    for (const payload of [{ clientRefresh: { includeList: false } }, null]) {
      expect(await readsFor("assistant-routing-changed", payload)).toEqual({ viewer: ["detail", "renewal", "access"], projectPages: [] });
      expect((await publishedFor("assistant-routing-changed", payload)).summary).toBeUndefined();
    }
  });
});

// The changes a main-chat turn publishes, as each engine publishes them: the message accepted, routing's saves
// (about five: routing, sending, working, delivered, done), plan usage at the turn's start and end, the engine's own
// delivery, start, blocks and end, and the turn's checkpoint; Claude's admitted message also announces its goal.
function typicalTurn(engine, blocks = 10) {
  const turn = (active) => ({ agentRun: { active, runId: "run-1" }, agentSession: { turn: { active, id: "turn-1" } } });
  const routing = Array.from({ length: 5 }, () => ["assistant-routing-changed", { clientRefresh: { includeList: false } }]);
  const checkpoint = ["session-turn-checkpoint-updated", { turnChangedPaths: ["src/app.js"] }];
  const engineChanges = {
    claude: [["claude-stream-message-delivered"], ["claude-goal"], ["claude-stream-turn-active", turn(true)],
      ...Array.from({ length: blocks }, () => ["claude-stream-message", COMPLETED_BLOCK]), checkpoint,
      ["claude-stream-turn-idle", turn(false)]],
    codex: [["codex-app-server-message-delivered"], ["codex-app-server-turn-active", turn(true)],
      ...Array.from({ length: blocks }, () => ["codex-app-server-terminal-assistant-message", COMPLETED_BLOCK]),
      ["codex-plan-usage"], ["codex-app-server-turn-idle", turn(false)], checkpoint],
    opencode: [["opencode-server-message-delivered"], ["opencode-server-turn-active", turn(true)],
      ...Array.from({ length: blocks }, () => ["opencode-server-assistant-message", COMPLETED_BLOCK]),
      ["opencode-server-turn-idle", turn(false)], checkpoint]
  }[engine];
  return [["session-agent-message-accepted"], ...routing, ["agent-plan-usage"], ...engineChanges, ["agent-plan-usage"]];
}

// The GETs one turn costs the page showing the session (its session reads and its own list) and another page with the
// project open (its list).
async function turnReads(engine) {
  let viewerPage = 0;
  let otherPage = 0;
  for (const [reason, payload] of typicalTurn(engine)) {
    const { viewer, projectPages } = await readsFor(reason, payload);
    viewerPage += viewer.length + projectPages.length;
    otherPage += projectPages.length;
  }
  return { viewerPage, otherPage };
}

it.each([
  ["claude", { viewerPage: 32, otherPage: 3 }],
  ["codex", { viewerPage: 24, otherPage: 2 }],
  ["opencode", { viewerPage: 24, otherPage: 2 }]
])("a typical %s turn costs its viewer and another project page these reads", async (engine, reads) => {
  expect(await turnReads(engine)).toEqual(reads);
});
