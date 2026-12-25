import assert from "node:assert/strict";
import test from "node:test";
import { fixture, reportOutcome } from "../fixtures/assistantRouting.js";

// Continue and Check delivery move a request on as the person who sent it: its next step goes on their AI and past their
// main-chat approval. So only that person, or the workspace owner, may press them; a member pressing them on the owner's
// request is refused, and nothing reaches the AI (a security pass, 24 Dec 2026, 079-1). Through the real routing
// service.

const request = { messageId: "request-1", message: "Yes, implement it.", submissionKind: "send" };
const MEMBER = Object.freeze({ id: "mia", username: "mia", role: "member", preferredName: "Mia" });
const SENDER_ONLY = { status: 403, code: "vibe64_assistant_continue_sender_only" };
const completion = (turnId) => ({ payload: { agentRun: { active: false, state: "completed", providerTurnId: turnId } } });
const asMember = (f) => ({ ...f.context, vibe64User: MEMBER });

test("a member's Check delivery, retry or Continue of the owner's uncertain request is refused, and nothing is sent", async (t) => {
  const f = await fixture(t, { mode: "senior" });
  f.failAdmission();
  await assert.rejects(f.service.send("session-1", request, f.context), /Lost admission response/u);
  f.failAdmission(false);
  assert.deepEqual([f.state().delivery, f.state().submittedBy?.username], ["uncertain", "owner"]);
  const sent = f.sends.length;
  f.agent.inspectMessageAdmission = async () => ({ admission: "not-admitted" });
  await assert.rejects(f.service.inspectDelivery("session-1", { messageId: request.messageId }, asMember(f)), SENDER_ONLY);
  await assert.rejects(f.service.send("session-1", request, asMember(f)), SENDER_ONLY);
  await assert.rejects(f.service.send("session-1", { messageId: request.messageId, reviewAction: "retry" }, asMember(f)), SENDER_ONLY);
  assert.equal(f.sends.length, sent, "nothing reached the AI");
  assert.equal(f.state().delivery, "uncertain", "the request is as it was");
  // The owner, who sent it, checks its delivery.
  const receipt = await f.service.inspectDelivery("session-1", { messageId: request.messageId }, f.context);
  assert.equal(receipt.status, "not-sent");
});

test("a member's Continue of a step Vibe64 prepared for the owner's request is refused; the owner's Continue sends it", async (t) => {
  const f = await fixture(t, { mode: "senior" }, { readyPlan: false });
  await f.service.send("session-1", request, f.context);
  await reportOutcome(f, "continue");
  const state = f.state();
  f.context.runtime.store.readConversationTail = async () => [{ user: { messageId: state.messageId, text: request.message },
    assistant: { text: "Done so far." }, messages: [{ role: "assistant", text: "Done so far." }] }];
  f.failAdmission();
  await f.service.afterTurn("session-1", completion(state.turnId), f.context);
  f.failAdmission(false);
  assert.deepEqual([f.state().delivery, Boolean(f.state().followup)], ["uncertain", true]);
  const sent = f.sends.length;
  f.agent.inspectMessageAdmission = async () => ({ admission: "not-admitted" });
  const cont = { messageId: request.messageId, reviewAction: "retry" };
  await assert.rejects(f.service.send("session-1", cont, asMember(f)), SENDER_ONLY);
  await assert.rejects(f.service.inspectDelivery("session-1", { messageId: request.messageId }, asMember(f)), SENDER_ONLY);
  assert.equal(f.sends.length, sent, "nothing reached the AI");
  await f.service.send("session-1", cont, f.context);
  assert.equal(f.sends.length, sent + 1, "the owner's Continue sends the step");
});
