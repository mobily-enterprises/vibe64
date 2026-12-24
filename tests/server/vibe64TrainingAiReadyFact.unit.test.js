import assert from "node:assert/strict";
import test from "node:test";
import { aiReadyFact } from "../../packages/vibe64-training/src/server/learningFacts.js";

// The built-in "ai-ready" fact: a learner's AI-setup step passes only while Colleague can use an AI for that learner.

const NOT_READY = { holds: false, reason: "Your AI isn't set up yet. Finish AI setup, then check again." };

function fact(resolveAssistantPurpose) {
  return aiReadyFact({ terminals: { resolveAssistantPurpose } });
}

test("the AI-ready fact asks for the learner's own Colleague purpose and holds only when it is available", async () => {
  const asked = [];
  const learner = { uid: 7, username: "learner" };
  const ready = fact(async (...args) => { asked.push(args); return { available: true }; });
  assert.equal(ready.id, "ai-ready");
  assert.deepEqual(await ready.read({ actor: learner }), { holds: true });
  assert.deepEqual(asked, [[{ purpose: "colleague" }, { vibe64User: learner }]]);
});

test("the AI-ready fact does not hold, saying why, for any answer but an available one", async () => {
  for (const decision of [{ available: false }, { available: "yes" }, {}, null, undefined]) {
    assert.deepEqual(await fact(async () => decision).read({ actor: { uid: 7 } }), NOT_READY, JSON.stringify(decision));
  }
});

test("the AI-ready fact lets a failed read through, for the fact reader to answer not yet", async () => {
  await assert.rejects(fact(async () => { throw new Error("assistant unavailable"); }).read({ actor: {} }), /assistant unavailable/u);
});
