import assert from "node:assert/strict";
import test from "node:test";

import { createCodexMainMessagePreparation } from "../../packages/vibe64-terminals/src/server/mainConversationMessages.js";
import { requireCompletedNativeConversationReplacement } from "../../packages/vibe64-terminals/src/server/mainConversationContext.js";
import { nativeConversationBindings } from "../../packages/vibe64-terminals/src/server/nativeConversationRetirement.js";

// What a person's send, Open or cleanup is told when the session's saved state or its Git actor refuses them: the
// refusal's own code, status and words, never a SyntaxError or a bare Error that the page shows as a generic failure.

const SOURCE = "/work/sessions/active/session-1/source";

test("a Codex turn refused for its Git actor keeps the refusal's code and a 409 status", async () => {
  const preparation = createCodexMainMessagePreparation("session-1", { VIBE64_GITHUB_ACCOUNT_MODE: "user" }, {});
  const session = {
    metadata: { source_remote_url: "https://github.com/example/project.git" },
    sessionId: "session-1"
  };
  await assert.rejects(preparation.prepareMessage({}, {
    actorContext: { username: "geoff" },
    agentSettings: {},
    executionRoot: SOURCE,
    messageId: "message-1",
    preparedSession: session,
    runtime: null,
    thread: { threadId: "codex-thread" },
    userRequest: "Fix the bookings page",
    workdir: SOURCE
  }, { starting: true }), {
    code: "vibe64_session_git_command_actor_store_required",
    message: "Session Git command actor metadata could not be persisted.",
    statusCode: 409
  });
});

test("a session whose saved changeover or Claude record is unreadable is refused in words, not as a SyntaxError", () => {
  const unreadable = (what) => ({
    code: "vibe64_conversation_state_unreadable",
    message: new RegExp(`^This session's saved ${what} is unreadable`, "u"),
    statusCode: 409
  });
  assert.throws(
    () => requireCompletedNativeConversationReplacement({ metadata: { assistant_changeover: "{\"replacement\": {" } }),
    unreadable("assistant changeover record")
  );
  assert.throws(
    () => nativeConversationBindings({ metadata: { assistant_changeover: "not json" } }),
    unreadable("assistant changeover record")
  );
  assert.throws(
    () => nativeConversationBindings({
      metadata: { claude_conversation_id: "conversation-1", "claude_conversation_conversation-1": "{\"nativeWorkdir\":" }
    }),
    unreadable("Claude conversation record")
  );
  // A session with no saved state, or readable state, is unchanged.
  assert.doesNotThrow(() => requireCompletedNativeConversationReplacement({ metadata: {} }));
  assert.deepEqual(nativeConversationBindings({ metadata: { assistant_changeover: "{\"retiredConversations\":[]}" } }), []);
});
