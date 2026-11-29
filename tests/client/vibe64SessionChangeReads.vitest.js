import { describe, expect, it } from "vitest";
import { createSessionChangedPublisher } from "../../packages/vibe64-core/src/server/sessionRealtimeEvents.js";
import { sessionListRealtimeShouldRefresh } from "../../src/composables/useVibe64SessionData.js";
import { outputTargetsRealtimeShouldRefresh } from "../../src/lib/vibe64LaunchStatus.js";
import { conversationGoalRealtimeShouldRefresh, mountedSessionRealtimeShouldRefresh } from "../../src/lib/vibe64MountedSessionState.js";

// The reads one session change costs. A page showing the session reads its detail and its renewal state again when the
// change invalidates detail (useVibe64MountedSessionData, useVibe64SessionRenewal), its AI access when it invalidates
// access (useVibe64AssistantAccess) and its outputs when it names them (useVibe64OutputStatus); every page with the
// project open, the viewer's own included, reads the session list again when the change's summary invalidates the
// list (useVibe64SessionData). JSKIT reads each active query again exactly when its realtime match accepts the change,
// so these are the GETs the server answers for each change.
async function publishedFor(reason, payload = null, session = { sessionId: "s1", projectSlug: "alpha", revision: 5 }) {
  const published = [];
  await createSessionChangedPublisher({ events: { async publish(event) { published.push(event); return event; } } })("s1", {
    reason,
    payload,
    projectSlug: "alpha",
    session
  });
  return {
    full: published.find(({ realtime }) => realtime.event === "vibe64.session.changed")?.realtime.payload,
    summary: published.find(({ realtime }) => realtime.event === "vibe64.session.summary.changed")?.realtime.payload
  };
}

async function readsFor(reason, payload = null, session = undefined) {
  const { full, summary } = await publishedFor(reason, payload, session);
  const viewer = [];
  if (mountedSessionRealtimeShouldRefresh({ payload: full }, "s1")) viewer.push("detail", "renewal");
  if (mountedSessionRealtimeShouldRefresh({ payload: full }, "s1", "includeAccess")) viewer.push("access");
  if (outputTargetsRealtimeShouldRefresh({ payload: full }, "s1")) viewer.push("outputs");
  return { viewer, projectPages: summary && sessionListRealtimeShouldRefresh({ payload: summary }, "alpha") ? ["list"] : [] };
}

// A main-chat routing save as assistantRoutingRecords.js publishes it, with the session revision, and the delivery's
// switch of the session's assistant.
const ROUTING_SAVE = Object.freeze({
  assistantRoutingRequest: { messageId: "m1", status: "working", delivery: "sending" },
  clientRefresh: { includeAccess: false, includeList: false }
});
const ASSISTANT_SWITCH = Object.freeze({ clientRefresh: { includeList: false } });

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

  // A main-chat routing save changes only the request, which its change carries with the revision that holds it
  // (assistantRoutingRecords.js): the chat shows the request from the change (useVibe64MountedSessionData), and the
  // session's detail, renewal and AI access stay as they were. The delivery's switch of the session's assistant
  // announces itself and reads the session and access; a save no revision orders (one inside another write), routing's
  // goal operations and a temporary chat's saves read as before. Project pages show nothing of any of them.
  it("a main-chat routing save costs its viewers no read, and the assistant switch reads the session and access", async () => {
    expect(await readsFor("assistant-routing-changed", ROUTING_SAVE)).toEqual({ viewer: [], projectPages: [] });
    const read = { viewer: ["detail", "renewal", "access"], projectPages: [] };
    expect(await readsFor("assistant-routing-changed", ASSISTANT_SWITCH)).toEqual(read);
    expect(await readsFor("assistant-routing-changed", ROUTING_SAVE, { sessionId: "s1", projectSlug: "alpha" }))
      .toEqual({ viewer: ["detail", "renewal"], projectPages: [] });
    expect(await readsFor("assistant-routing-changed")).toEqual(read);
    expect(await readsFor("assistant-routing-changed", { ...ROUTING_SAVE, conversationId: "c1", clientRefresh: { includeList: false } }))
      .toEqual(read);
    for (const payload of [ROUTING_SAVE, ASSISTANT_SWITCH, null]) {
      expect((await publishedFor("assistant-routing-changed", payload)).summary).toBeUndefined();
    }
  });

  // A conversation reads its goal again when a goal changes and when routing's goal operations change its pin or write
  // their notices; a routing save changes neither.
  it("a routing save reads no goal, and goal changes and routing's goal operations still do", async () => {
    const goalRead = async (reason, payload = null) => conversationGoalRealtimeShouldRefresh(
      { payload: (await publishedFor(reason, payload)).full }, { projectSlug: "alpha", sessionId: "s1" });
    expect(await goalRead("assistant-routing-changed", ROUTING_SAVE)).toBe(false);
    for (const reason of ["codex-goal", "claude-goal", "assistant-routing-changed"]) expect(await goalRead(reason), reason).toBe(true);
    expect(await goalRead("assistant-routing-changed", ASSISTANT_SWITCH)).toBe(true);
  });
});

// The changes a main-chat turn publishes, as each engine publishes them: the message accepted, routing's saves (five
// for a Senior or Junior message: sending, sending, the switch of the session's assistant when the message goes to
// another one, sending, accepted, and complete after the turn; assistantRoutingSaveReads.test.js), plan usage at the
// turn's start and end, the engine's own delivery, start, blocks and end, and the turn's checkpoint; Claude's admitted
// message also announces its goal.
function typicalTurn(engine, { blocks = 10, switched = false } = {}) {
  const turn = (active) => ({ agentRun: { active, runId: "run-1" }, agentSession: { turn: { active, id: "turn-1" } } });
  const save = ["assistant-routing-changed", ROUTING_SAVE];
  const routing = [save, save, ...switched ? [["assistant-routing-changed", ASSISTANT_SWITCH]] : [], save, save, save];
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
async function turnReads(engine, options) {
  let viewerPage = 0;
  let otherPage = 0;
  for (const [reason, payload] of typicalTurn(engine, options)) {
    const { viewer, projectPages } = await readsFor(reason, payload);
    viewerPage += viewer.length + projectPages.length;
    otherPage += projectPages.length;
  }
  return { viewerPage, otherPage };
}

it.each([
  ["claude", { viewerPage: 17, otherPage: 3 }],
  ["codex", { viewerPage: 9, otherPage: 2 }],
  ["opencode", { viewerPage: 9, otherPage: 2 }]
])("a typical %s turn costs its viewer and another project page these reads", async (engine, reads) => {
  expect(await turnReads(engine)).toEqual(reads);
});

// A message sent to another assistant than the session's adds its switch, which the viewer reads once.
it.each([
  ["claude", { viewerPage: 20, otherPage: 3 }],
  ["codex", { viewerPage: 12, otherPage: 2 }],
  ["opencode", { viewerPage: 12, otherPage: 2 }]
])("a typical %s turn that switches the session's assistant costs its viewer three reads more", async (engine, reads) => {
  expect(await turnReads(engine, { switched: true })).toEqual(reads);
});
