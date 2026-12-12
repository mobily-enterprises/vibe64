import assert from "node:assert/strict";
import test from "node:test";
import { createActionCatalogue } from "@jskit-ai/kernel/server/actions";
import { createVibe64ActionPolicy, registerVibe64ActionContext } from "@local/vibe64-core/server/actionContext";
import { runWithProjectRequestContext } from "@local/vibe64-core/server/projectRequestContext";
import { createSessionActions } from "../../packages/vibe64-sessions/src/server/sessionActions.js";
import { createSessionAgentManager } from "../../packages/vibe64-terminals/src/server/agent/sessionAgentManager.js";
import { sessionAgentManagerDefaults } from "../fixtures/sessionAgentManagerDefaults.js";
import { withRouteProject } from "./vibe64RouteTestHelpers.js";

const ACTION = "vibe64.sessions.agent-turn.background-item.stop";

test("another person's stop of a background item is refused before its input is read or anything stops", async () => {
  await withRouteProject(async ({ projectContext, slug }) => {
    const member = { username: "member", uid: 1, role: "member" };
    const stranger = { username: "stranger", uid: 2, role: "member" };
    let user = stranger;
    const stops = [];
    const actions = createActionCatalogue({ policy: createVibe64ActionPolicy({ localhostCheckBypassed: false }) });
    registerVibe64ActionContext(actions, { projectContext, resolveUser: async () => user,
      async authorizeProject() { if (user === stranger) throw Object.assign(new Error("No access to this project."), { statusCode: 403 }); } });
    actions.register({ contributorId: "sessions", domain: "sessions", actions: createSessionActions({ sessions: {
      stopAgentBackgroundItem: async (sessionId, input) => { stops.push([sessionId, input.itemId]); return { ok: true, stopped: true }; }
    } }).filter(({ id }) => id === ACTION).map(definition => ({ channels: ["automation"], surfaces: ["app"], ...definition })) });
    const stop = input => actions.execute({ actionId: ACTION, input: { projectSlug: slug, sessionId: "session-1", ...input },
      context: { channel: "automation", surface: "app" } });

    // Without an item, and with one: the person is refused first either way.
    await assert.rejects(stop({}), { statusCode: 403 });
    await assert.rejects(stop({ itemId: "watch" }), { statusCode: 403 });
    assert.deepEqual(stops, []);
    user = member;
    await assert.rejects(stop({}), { code: "ACTION_VALIDATION_FAILED" });
    assert.deepEqual(await stop({ itemId: "watch" }), { ok: true, stopped: true });
    assert.deepEqual(stops, [["session-1", "watch"]]);
  });
});

// JSKIT's runtime as the Main chat's engines answer it: Claude runs "watch"; OpenCode has no background tasks.
function conversationRuntime(calls) {
  const failure = (message, code, status, messageCode) => Object.assign(new Error(message), { code, status, messageCode });
  return {
    async stopPersistentConversationBackgroundTask(request) {
      calls.push(request);
      if (request.namespace.startsWith("vibe64-opencode")) {
        throw failure("This assistant cannot stop a single background task.", "conversation_background_task_unsupported", 400,
          "assistant.conversation.backgroundTaskUnsupported");
      }
      if (request.taskId === "closing") {
        throw failure("This conversation handle is closed.", "conversation_handle_closed", 409, "assistant.conversation.handleClosed");
      }
      if (request.taskId === "refused") return { ok: false, stopped: false, messageCode: "assistant.claude.backgroundTaskStopRefused", error: "no" };
      if (request.taskId !== "watch") {
        throw failure("This Claude background task is not running.", "assistant_claude_background_task_not_running", undefined,
          "assistant.claude.backgroundTaskNotRunning");
      }
      return { ok: true, stopped: true };
    }
  };
}

function manager(providerId, calls) {
  return createSessionAgentManager({ ...sessionAgentManagerDefaults, defaultProviderId: providerId, conversationRuntime: conversationRuntime(calls),
    providers: [{ id: providerId, transportId: `${providerId}_test` }] });
}

const inProject = operation => runWithProjectRequestContext({ slug: "shop", projectRuntimeRoot: "/nowhere" }, operation);

test("a running item of the Main turn stops alone, through the session's Main conversation", async () => {
  const calls = [];
  const result = await inProject(() => manager("claude", calls).stopBackgroundTask("session-1", { itemId: "watch" }, {}));
  assert.deepEqual({ ok: result.ok, stopped: result.stopped }, { ok: true, stopped: true });
  assert.equal(calls.length, 1);
  assert.deepEqual({ conversationId: calls[0].conversationId, namespace: calls[0].namespace, taskId: calls[0].taskId },
    { conversationId: "session-1", namespace: "vibe64-claude:project:shop:session-1", taskId: "watch" });
  assert.equal(calls[0].context.sessionId, "session-1");
});

test("an item that is not running, a stop the AI did not confirm, and an AI that can't stop one item each say so plainly", async () => {
  const calls = [];
  await assert.rejects(inProject(() => manager("claude", calls).stopBackgroundTask("session-1", { itemId: "gone" }, {})),
    { code: "vibe64_background_item_not_running", message: "This background item isn't running any more." });
  const refused = await inProject(() => manager("claude", calls).stopBackgroundTask("session-1", { itemId: "refused" }, {}));
  assert.deepEqual({ ok: refused.ok, stopped: refused.stopped, code: refused.code }, { ok: false, stopped: false,
    code: "vibe64_background_item_stop_unconfirmed" });
  assert.match(refused.error, /didn't confirm that it stopped this item/u);
  await assert.rejects(inProject(() => manager("opencode", calls).stopBackgroundTask("session-1", { itemId: "watch" }, {})),
    { code: "vibe64_background_item_unsupported", message: "This AI can't stop a single background item. Use Stop to end the whole turn." });
  // The chat closing as the stop is asked for says so, never JSKIT's own words.
  await assert.rejects(inProject(() => manager("claude", calls).stopBackgroundTask("session-1", { itemId: "closing" }, {})),
    { code: "vibe64_background_item_chat_closed", message: "This chat closed before its background item could be stopped." });
});
