import assert from "node:assert/strict";
import { once } from "node:events";
import http from "node:http";
import { performance } from "node:perf_hooks";
import test from "node:test";

import * as mobilynetClient from "../../packages/vibe64-deploy/src/adapters/mobilynet/client.js";

const { MobilynetError, createMobilynetClient } = mobilynetClient;

// The mobilynet client's pace per key and its wait at mobilynet's rate limit. mobilynet allows each API key 20 requests
// a second and 600 a minute, each counted in a fixed window of its own clock, and answers past them `429 rate_limited`
// with Retry-After (its keyAuthentication.js takeRate, customerErrors.js rateLimited): on 1 Dec the Production page's reads at
// once met it, and the owner's Retry met it again.

const PER_SECOND = 20;
const PER_MINUTE = 600;

/**
 * A mobilynet on this machine that counts each key's requests as mobilynet does and answers each read of an App Service
 * at once, or `429 rate_limited` past the key's rate, with Retry-After and mobilynet's words. A sign request's long poll
 * is answered only once `endPolls()` is called.
 */
async function rateLimitedMobilynet() {
  const rates = new Map();
  const seen = { answered: 0, limited: 0, polling: 0 };
  const polls = [];
  const server = http.createServer((request, response) => {
    const key = String(request.headers.authorization ?? "");
    const now = performance.now();
    const second = Math.floor(now / 1000);
    const minute = Math.floor(now / 60_000);
    const rate = rates.get(key) ?? { second, inSecond: 0, minute, inMinute: 0 };
    if (rate.second !== second) Object.assign(rate, { second, inSecond: 0 });
    if (rate.minute !== minute) Object.assign(rate, { minute, inMinute: 0 });
    rates.set(key, rate);
    const wait = rate.inMinute >= PER_MINUTE ? Math.max(1, 60 - Math.floor((now % 60_000) / 1000)) : rate.inSecond >= PER_SECOND ? 1 : 0;
    if (wait > 0) {
      seen.limited += 1;
      response.writeHead(429, { "content-type": "application/json", "retry-after": String(wait) });
      response.end(JSON.stringify({ error: { code: "rate_limited", message: `Too many requests with this API key; try again in ${wait} s.` } }));
      return;
    }
    rate.inSecond += 1;
    rate.inMinute += 1;
    seen.answered += 1;
    const url = new URL(request.url, "http://mobilynet");
    const id = decodeURIComponent(url.pathname.split("/").at(-1));
    if (url.pathname.startsWith("/v1/sign-requests/")) {
      seen.polling += 1;
      polls.push(() => {
        response.writeHead(200, { "content-type": "application/json" });
        response.end(JSON.stringify({ signRequest: { id, state: "approved" } }));
      });
      return;
    }
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify({ service: { id } }));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return {
    baseUrl: `http://127.0.0.1:${server.address().port}`,
    seen,
    endPolls: () => polls.splice(0).forEach((answer) => answer()),
    close: () => {
      server.closeAllConnections();
      return new Promise((resolve) => server.close(resolve));
    }
  };
}

/** A fetch answering each request from `answers` in turn (`{ status, body, headers }`), keeping what it was asked. */
function recordingFetch(answers) {
  const asked = [];
  const fetch = async (url, init) => {
    asked.push({ url: new URL(String(url)), init });
    const next = answers.shift();
    if (!next) throw new Error("no answer left");
    return new Response(JSON.stringify(next.body ?? {}), { status: next.status, headers: { "content-type": "application/json", ...(next.headers ?? {}) } });
  };
  return { fetch, asked };
}

/** mobilynet's `429 rate_limited`, as its rateLimited answers it. @param {number} seconds @param {boolean} [header] */
function rateLimited(seconds, header = true) {
  return {
    status: 429,
    headers: header ? { "retry-after": String(seconds) } : {},
    body: { error: { code: "rate_limited", message: `Too many requests with this API key; try again in ${seconds} s.` } }
  };
}

test("a page's reads at once, from two clients of one key, keep under mobilynet's rate for the key: none is refused 429 and each is answered", async () => {
  const mobilynet = await rateLimitedMobilynet();
  try {
    // The client connects itself, as the editor's does, and so keeps the key's pace (KEY_PACE).
    const card = createMobilynetClient({ baseUrl: mobilynet.baseUrl, credential: "mnk_pace_page" });
    const panel = createMobilynetClient({ baseUrl: mobilynet.baseUrl, credential: "mnk_pace_page" });
    const ids = Array.from({ length: 24 }, (unused, index) => `svc_${index}`);
    const answers = await Promise.all(ids.map((id, index) => (index % 2 === 0 ? card : panel).readService(id)));
    assert.deepEqual(answers.map((one) => one.id), ids, "each read is answered with its own service");
    assert.equal(mobilynet.seen.limited, 0, "mobilynet refused none of them 429");
    assert.equal(mobilynet.seen.answered, ids.length, "each was sent once");
  } finally {
    await mobilynet.close();
  }
});

test("long polls of a key, more than the requests it keeps in flight, leave its short reads going: a read sent while they wait is answered at once", async () => {
  const mobilynet = await rateLimitedMobilynet();
  try {
    const client = createMobilynetClient({ baseUrl: mobilynet.baseUrl, credential: "mnk_pace_polls" });
    assert.ok(mobilynetClient.KEY_PACE, "the client names its pace");
    const { inFlight } = mobilynetClient.KEY_PACE;
    const polls = Array.from({ length: inFlight + 2 }, (unused, index) => client.readSignRequest(`sr_${index}`, { wait: 25 }));
    // Every long poll reached mobilynet, which holds each.
    for (let tries = 0; mobilynet.seen.polling < polls.length && tries < 100; tries += 1) await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(mobilynet.seen.polling, polls.length, "each long poll was sent while the others waited");
    const answer = await Promise.race([client.readService("svc_short"), new Promise((resolve) => setTimeout(() => resolve("still waiting"), 2000))]);
    assert.deepEqual(answer, { id: "svc_short" }, "the short read was answered while the long polls waited");
    mobilynet.endPolls();
    assert.deepEqual((await Promise.all(polls)).map((one) => one.state), polls.map(() => "approved"));
  } finally {
    mobilynet.endPolls();
    await mobilynet.close();
  }
});

test("the key's pace keeps well under mobilynet's: at most half its requests a second, two thirds of its minute's, a few in flight", () => {
  const { KEY_PACE } = mobilynetClient;
  assert.ok(KEY_PACE, "the client names its pace");
  assert.ok(KEY_PACE.perSecond <= PER_SECOND / 2);
  assert.ok(KEY_PACE.perMinute <= (PER_MINUTE * 2) / 3);
  assert.ok(KEY_PACE.inFlight > 0 && KEY_PACE.inFlight <= KEY_PACE.perSecond);
});

test("a 429 rate_limited is sent again after the wait mobilynet names, and succeeds", async () => {
  // Retry-After and the words, as mobilynet answers it.
  // The wait is the client's own, handed to it, so the test sees how long it was asked to wait and waits none.
  const waits = [];
  const wait = async (ms) => { waits.push(ms); };
  const { fetch, asked } = recordingFetch([rateLimited(1), { status: 200, body: { service: { id: "svc_1" } } }]);
  const client = createMobilynetClient({ baseUrl: "https://api.mobilynet.test", credential: "mnk_wait", fetch, wait });
  assert.deepEqual(await client.readService("svc_1"), { id: "svc_1" });
  assert.equal(asked.length, 2);
  assert.deepEqual(waits, [1000], "sent again after the second mobilynet named");

  // Its words alone, without Retry-After.
  waits.length = 0;
  const words = recordingFetch([rateLimited(1, false), { status: 200, body: { service: { id: "svc_2" } } }]);
  const unheaded = createMobilynetClient({ baseUrl: "https://api.mobilynet.test", credential: "mnk_wait", fetch: words.fetch, wait });
  assert.deepEqual(await unheaded.readService("svc_2"), { id: "svc_2" });
  assert.equal(words.asked.length, 2);
  assert.deepEqual(waits, [1000], "its words name the same second");
});

test("a write refused 429 rate_limited is sent again as it was (mobilynet refused it before doing anything); a few times at most, never a read proved by a code, never a long wait", async () => {
  const waits = [];
  const wait = async (ms) => { waits.push(ms); };
  const write = recordingFetch([rateLimited(0), { status: 200, body: { service: { id: "svc_1" }, refresh: null } }]);
  const client = createMobilynetClient({ baseUrl: "https://api.mobilynet.test", credential: "mnk_write", fetch: write.fetch, wait });
  await client.changeService("svc_1", { instances: 2 }, { idempotencyKey: "scale-web" });
  assert.deepEqual(write.asked.map((one) => [one.init.method, one.init.headers["idempotency-key"], one.init.body]), [
    ["PATCH", "scale-web", JSON.stringify({ instances: 2 })],
    ["PATCH", "scale-web", JSON.stringify({ instances: 2 })]
  ]);

  /** @param {any} answers @param {(client: any) => Promise<unknown>} send */
  const refusal = async (answers, send) => {
    const recorded = recordingFetch(answers);
    waits.length = 0;
    const error = await send(createMobilynetClient({ baseUrl: "https://api.mobilynet.test", credential: "mnk_bounded", fetch: recorded.fetch, wait })).then(
      () => assert.fail("refused"),
      (thrown) => thrown
    );
    assert.ok(error instanceof MobilynetError);
    return { error, sent: recorded.asked.length, waits: [...waits] };
  };
  // Refused every time: sent once and again three times, then thrown for the engine's next step.
  const bounded = await refusal([rateLimited(0), rateLimited(0), rateLimited(0), rateLimited(0), rateLimited(0)], (one) => one.readService("svc_1"));
  assert.deepEqual([bounded.error.code, bounded.error.retryable, bounded.sent], ["rate_limited", true, 4]);
  assert.deepEqual(bounded.waits, [100, 100, 100], "each wait is at least the client's shortest");
  // A wait past the client's own (the minute's allowance spent): thrown at once.
  const long = await refusal([rateLimited(42)], (one) => one.readService("svc_1"));
  assert.deepEqual([long.error.code, long.sent], ["rate_limited", 1]);
  assert.deepEqual(long.waits, [], "no wait is begun for one that long");
  // A read proved by an authenticator code: the code is good for one read.
  const proved = await refusal([rateLimited(1)], (one) => one.project("prj_1").readAppSecret("shop", "STRIPE_KEY", { authenticatorCode: "123456" }));
  assert.deepEqual([proved.error.code, proved.sent], ["rate_limited", 1]);
  // mobilynet's other 429, a quota, waits for a person.
  const quota = await refusal([{ status: 429, headers: { "retry-after": "1" }, body: { error: { code: "quota_exceeded", message: "The project has used its quota of vcpus (8)." } } }], (one) => one.readService("svc_1"));
  assert.deepEqual([quota.error.code, quota.error.retryable, quota.sent], ["quota_exceeded", false, 1]);
});
