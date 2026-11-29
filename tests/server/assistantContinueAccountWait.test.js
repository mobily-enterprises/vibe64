import assert from "node:assert/strict";
import test from "node:test";
import { waitsForAccount } from "../../packages/vibe64-terminals/src/server/assistantRoutingRequests.js";
import { fixture } from "../fixtures/assistantRouting.js";

// 29 Nov 2026: the owner's Review pass waited for an AI account after Claude signed out. Continue, pressed while the
// account still couldn't be used, must leave it waiting for one: setting an account the person can use then continues
// it, once, as it would have without that Continue.

const SIGNED_OUT = "Not logged in · Please run /login";
const end = (turnId, state, error) => ({ payload: { agentRun: { active: false, state, error, providerTurnId: turnId } } });

/** Senior's account: signed out in AI Accounts (`available: false`), or another account the person can use. */
const setAccount = (f, change = {}) => {
  const { engineId, modelProviderId } = f.assignments.senior;
  f.connections.set(`${engineId}:${modelProviderId}`, { connectionIdentity: "replacement-account", ...change });
};

test("Continue while the account still can't be used keeps the request waiting for an account, which continues it once", async (t) => {
  const f = await fixture(t, { mode: "senior" });
  await f.service.send("session-1", { messageId: "request-1", message: "Execute the plan", submissionKind: "send" }, f.context);
  assert.equal(f.state().turnId, "turn-1", f.state().error);
  // Signed out while the turn ran: its end waits for an account.
  setAccount(f, { available: false, connectionIdentity: "" });
  f.agent.sessionState = async () => ({ turn: { active: false } });
  await f.service.afterTurn("session-1", end("turn-1", "failed", SIGNED_OUT), f.context);
  assert.equal(waitsForAccount(f.state()), true, "the turn waits for an account");
  assert.equal(f.sends.length, 1);

  // The person's Continue while still signed out: nothing is sent, and the request still waits for an account.
  const { messageId, input } = f.state();
  await f.service.send("session-1", { messageId, message: input.message, reviewAction: "retry" }, f.context).catch(() => {});
  assert.equal(f.sends.length, 1, "nothing is sent while the account can't be used");
  assert.equal(waitsForAccount(f.state()), true, JSON.stringify({ followup: f.state().followup, interruptions: f.state().interruptions }));

  // An account the person can use is set: the request continues by itself, once.
  setAccount(f);
  assert.deepEqual(await f.service.continueAfterAccountSet("session-1", f.context), { resumed: true });
  assert.equal(f.sends.length, 2, f.state().error);
  assert.equal(f.state().status, "working");
});
