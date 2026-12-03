import assert from "node:assert/strict";
import test from "node:test";
import { conversationStop } from "@jskit-ai/assistant-core/server/conversation";
import { createSessionAgentConversationOperations } from "../../packages/vibe64-terminals/src/server/agent/sessionAgentConversationOperations.js";

// JSKIT's assistant words every engine's stopped turn from the context the Stop opens its conversation with
// (conversationStop): the signed-in person, or what stopped it when no person did. The editor opens a Stop's
// conversation with the person who pressed Stop, from their trusted signed-in user, whoever opened the conversation; a
// stop JSKIT gave (a host command's cancel) is relayed as it is, a time limit as the time limit's.

function operations() {
  const opened = [];
  const conversationRuntime = {
    async open({ id, context }) {
      const call = { id, context, cancelled: null };
      opened.push(call);
      return { async cancel(input, options) { call.cancelled = { input, options }; return { stopped: true }; } };
    }
  };
  const provider = {
    id: "codex",
    conversationOperations: ["interruptTurn", "stopConversation"],
    prepareConversationRequest: (method, context, input) => (input === undefined ? {} : { input, scopedConversationId: "native-1" }),
    projectConversationResult: (_method, perform) => perform()
  };
  const { providerOperation } = createSessionAgentConversationOperations({ conversationRuntime });
  return { opened, interrupt: providerOperation(provider, "interruptTurn"), stop: providerOperation(provider, "stopConversation") };
}

// The stop JSKIT records from the context the conversation was opened with.
const recorded = call => conversationStop(call.context, call.cancelled.options);

test("a person's Stop in a session names that person, whoever opened the conversation", async () => {
  const f = operations();
  await f.interrupt({ sessionId: "session-1", vibe64User: { username: "ana@example.test", preferredName: "Ana" } });
  await f.interrupt({ sessionId: "session-1", vibe64User: { username: "ben", displayName: "Ben Ito" } });
  const [first, second] = f.opened.map(recorded);
  assert.equal(first.message, "Stopped by Ana.");
  assert.deepEqual({ ...first.stopped, at: "" }, { by: "person", name: "Ana", at: "" });
  assert.equal(second.message, "Stopped by Ben Ito.", "a second person's Stop names the second person");
  assert.ok(f.opened.every(call => call.context.sessionId === "session-1"));
});

test("a Stop never names a person by an email or an id", async () => {
  const f = operations();
  await f.interrupt({ sessionId: "session-1", vibe64User: { username: "carla@example.test", email: "carla@example.test" } });
  const stop = recorded(f.opened[0]);
  assert.equal(stop.message, "Stopped by someone.");
  assert.doesNotMatch(JSON.stringify(stop), /carla|example/u);
});

test("a stop JSKIT gives a temporary chat's command is relayed as it is: its person, its time limit, the application", async () => {
  const f = operations();
  const base = { sessionId: "session-1", routingConversationId: "chat-1", vibe64User: { username: "opener", preferredName: "Opener" } };
  const given = (context, options) => conversationStop(context, options);
  await f.stop({ ...base, conversationStop: given({ actor: { id: "dee", displayName: "Dee" } }) }, { conversationId: "chat-1", persistent: true });
  await f.stop({ ...base, conversationStop: given({ actor: { id: "x" } }, { timeLimit: true }) }, { conversationId: "chat-1", persistent: true });
  await f.stop({ ...base, conversationStop: given({}) }, { conversationId: "chat-1", persistent: true });
  const [person, timeLimit, application] = f.opened.map(recorded);
  assert.equal(person.message, "Stopped by Dee.", "the command's person, not the chat's opener");
  assert.deepEqual(f.opened[1].cancelled.options, { timeLimit: true });
  assert.equal(timeLimit.stopped.by, "timeLimit");
  assert.equal(timeLimit.message, "The conversation request exceeded its time limit.");
  assert.equal(application.message, "Stopped by the application.");
  assert.ok(f.opened.every(call => !Object.hasOwn(call.context, "conversationStop")));
});

test("a stop no person made names no one, even with a signed-in user in its context", async () => {
  const f = operations();
  await f.stop({ sessionId: "session-1", routingConversationId: "chat-1", vibe64User: { username: "opener", preferredName: "Opener" } },
    { conversationId: "chat-1", persistent: true });
  assert.equal(recorded(f.opened[0]).message, "Stopped by the application.");
});
