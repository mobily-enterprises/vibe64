import assert from "node:assert/strict";
import test from "node:test";
import { fixture } from "../fixtures/assistantRouting.js";

// 29 Nov 2026: the owner's Review pass stopped after Claude signed out. Continue, pressed while the account still
// can't be used, sends nothing and leaves the request stopped, saying why, with its resume kept: the person's Continue
// once an account they can use is set sends it, once. Setting an account starts nothing by itself (7 Dec 2026).

const SIGNED_OUT = "Not logged in · Please run /login";
const end = (turnId, state, error) => ({ payload: { agentRun: { active: false, state, error, providerTurnId: turnId } } });

/** Senior's account: signed out in AI Accounts (`available: false`), or another account the person can use. */
const setAccount = (f, change = {}) => {
  const { engineId, modelProviderId } = f.assignments.senior;
  f.connections.set(`${engineId}:${modelProviderId}`, { connectionIdentity: "replacement-account", ...change });
};

test("Continue while the account still can't be used keeps the request stopped with its resume; Continue once it can be used sends it once", async (t) => {
  const f = await fixture(t, { mode: "senior" });
  await f.service.send("session-1", { messageId: "request-1", message: "Execute the plan", submissionKind: "send" }, f.context);
  assert.equal(f.state().turnId, "turn-1", f.state().error);
  // Signed out while the turn ran: its end stops it, saying so.
  setAccount(f, { available: false, connectionIdentity: "" });
  f.agent.sessionState = async () => ({ turn: { active: false } });
  await f.service.afterTurn("session-1", end("turn-1", "failed", SIGNED_OUT), f.context);
  assert.deepEqual([f.state().status, f.state().delivery], ["waiting", "pending"]);
  assert.match(f.state().error, /^The AI account needs signing in again: .+ Sign in to it again in AI Accounts, then choose Continue\.$/u);
  const resume = f.state().followup?.messageId;
  assert.ok(resume, "its resume is prepared");
  assert.equal(f.sends.length, 1);

  // The person's Continue while still signed out: nothing is sent, and the request stays stopped with its resume.
  const { messageId, input } = f.state();
  await assert.rejects(f.service.send("session-1", { messageId, message: input.message, reviewAction: "retry" }, f.context));
  assert.equal(f.sends.length, 1, "nothing is sent while the account can't be used");
  assert.deepEqual([f.state().status, f.state().delivery], ["waiting", "pending"]);
  assert.ok(f.state().followup, "the resume is kept");

  // An account the person can use is set: nothing starts by itself; their Continue sends the resume once.
  setAccount(f);
  await f.service.reconcile("session-1", f.context);
  assert.equal(f.sends.length, 1);
  await f.service.send("session-1", { messageId, message: input.message, reviewAction: "retry" }, f.context);
  assert.equal(f.sends.length, 2, f.state().error);
  assert.equal(f.state().status, "working");
});
