import assert from "node:assert/strict";
import test from "node:test";
import { fixture } from "../fixtures/assistantRouting.js";

// 29 Nov 2026: the owner's Review pass stopped after Claude signed out. The request ends saying why; nothing continues
// it, and nothing starts by itself (7 Dec 2026). A message while the account still can't be used sends nothing; once an
// account they can use is set, the person's next message sends, once. A request never waits for a Continue
// (10 Dec 2026).

const SIGNED_OUT = "Not logged in · Please run /login";
const end = (turnId, state, error) => ({ payload: { agentRun: { active: false, state, error, providerTurnId: turnId } } });

/** Senior's account: signed out in AI Accounts (`available: false`), or another account the person can use. */
const setAccount = (f, change = {}) => {
  const { engineId, modelProviderId } = f.assignments.senior;
  f.connections.set(`${engineId}:${modelProviderId}`, { connectionIdentity: "replacement-account", ...change });
};

test("a sign-out ends the request saying why; a message while the account still can't be used sends nothing, and once it can be used the next message sends once", async (t) => {
  const f = await fixture(t, { mode: "senior" }, { readyPlan: false });
  await f.service.send("session-1", { messageId: "request-1", message: "Execute the plan", submissionKind: "send" }, f.context);
  assert.equal(f.state().turnId, "turn-1", f.state().error);
  // Signed out while the turn ran: its end ends the request, saying so, with nothing prepared to continue it.
  setAccount(f, { available: false, connectionIdentity: "", missingAccountLabel: "Codex (OpenAI)" });
  f.agent.sessionState = async () => ({ turn: { active: false } });
  await f.service.afterTurn("session-1", end("turn-1", "failed", SIGNED_OUT), f.context);
  assert.deepEqual([f.state().status, f.state().delivery, f.state().followup], ["complete", "accepted", undefined]);
  assert.match(f.state().error, /^The AI account needs signing in again: .+ Sign in to it again in AI Accounts, then send a message\.$/u);
  assert.equal(f.sends.length, 1);
  await assert.rejects(f.service.send("session-1", { messageId: "request-1", message: "Execute the plan", reviewAction: "retry" }, f.context),
    { code: "vibe64_assistant_routing_nothing_to_resume" });

  // The person's message while still signed out: nothing is sent.
  const next = { messageId: "request-2", message: "Carry on with the plan", submissionKind: "send" };
  // Refused for the account itself, naming it and AI Accounts, never as a connection Models no longer recognises.
  await assert.rejects(f.service.send("session-1", next, f.context), {
    code: "vibe64_assistant_connection_unavailable",
    message: "Codex (OpenAI) isn't connected. Reconnect it in AI Accounts or choose another model."
  });
  assert.equal(f.sends.length, 1, "nothing is sent while the account can't be used");

  // An account the person can use is set: nothing starts by itself; their message sends once.
  setAccount(f);
  await f.service.reconcile("session-1", f.context);
  assert.equal(f.sends.length, 1);
  await f.service.send("session-1", next, f.context);
  assert.equal(f.sends.length, 2, f.state().error);
  assert.deepEqual([f.state().messageId, f.state().status], ["request-2", "working"]);
  await f.service.send("session-1", next, f.context);
  assert.equal(f.sends.length, 2, "the same message never sends twice");
});
