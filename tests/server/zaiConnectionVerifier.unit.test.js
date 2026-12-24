import assert from "node:assert/strict";
import test from "node:test";
import { verifyZaiConnection } from "../../packages/vibe64-accounts/src/server/zaiConnectionVerifier.js";

// Whether a failed Z.AI key check says "try again later" (retryable) or "this key was refused", which decides what
// the person is told: the provider's outage must not read as a rejected key, nor a bad key as an outage.

function answering(t, answer) {
  const requests = [];
  t.mock.method(globalThis, "fetch", async (url, options) => {
    requests.push({ url, options });
    return answer();
  });
  return requests;
}

async function failureOf(t, answer) {
  answering(t, answer);
  try {
    await verifyZaiConnection({ apiKey: "fixture-key" });
  } catch (error) {
    return { retryable: error.retryable, providerErrorCode: error.providerErrorCode };
  }
  return assert.fail("the check should have failed");
}

test("a Z.AI key check sends the key as a bearer token with a timeout and passes on a reply", async (t) => {
  const requests = answering(t, () => Response.json({ choices: [{ message: { content: "OK" }, finish_reason: "stop" }] }));
  assert.deepEqual(await verifyZaiConnection({ apiKey: "fixture-key" }), { ok: true });
  const [{ url, options }] = requests;
  assert.equal(url, "https://api.z.ai/api/paas/v4/chat/completions");
  assert.equal(options.headers.Authorization, "Bearer fixture-key");
  assert.ok(options.signal instanceof AbortSignal, "the check is bounded by a timeout");
});

test("a Z.AI refusal of the key is never retryable, and an outage always is", async (t) => {
  for (const status of [401, 403]) {
    assert.deepEqual(await failureOf(t, () => Response.json({ error: { code: "1000" } }, { status })),
      { retryable: false, providerErrorCode: "1000" }, `HTTP ${status}`);
    assert.deepEqual(await failureOf(t, () => new Response("not json", { status })),
      { retryable: false, providerErrorCode: "" }, `HTTP ${status} without a body`);
  }
  for (const status of [500, 502, 503, 408]) {
    assert.equal((await failureOf(t, () => Response.json({}, { status }))).retryable, true, `HTTP ${status}`);
  }
  assert.equal((await failureOf(t, () => Response.json({}, { status: 400 }))).retryable, true, "an unclassified status is retried");
});

test("a Z.AI rate limit is retryable only for the overload codes", async (t) => {
  for (const code of ["500", "1120", "1230", "1231", "1234", "1302", "1305"]) {
    assert.deepEqual(await failureOf(t, () => Response.json({ error: { code } }, { status: 429 })),
      { retryable: true, providerErrorCode: code }, code);
  }
  for (const code of ["1113", "1308", ""]) {
    assert.equal((await failureOf(t, () => Response.json({ error: { code } }, { status: 429 }))).retryable, false, `code "${code}"`);
  }
});

test("a Z.AI check that could not reach an answer is retryable", async (t) => {
  assert.deepEqual(await failureOf(t, () => { throw new TypeError("fetch failed"); }), { retryable: true, providerErrorCode: "" });
  assert.equal((await failureOf(t, () => Response.json({ choices: [{ message: { content: "" }, finish_reason: "network_error" }] }))).retryable, true);
  assert.equal((await failureOf(t, () => Response.json({ choices: [{ finish_reason: "stop" }] }))).retryable, true);
  assert.equal((await failureOf(t, () => Response.json({ choices: [] }))).retryable, true);
  assert.equal((await failureOf(t, () => new Response("not json"))).retryable, true);
});
