import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import http from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import test from "node:test";

import * as mobilynetClient from "../../packages/vibe64-deploy/src/adapters/mobilynet/client.js";
import * as report from "../../packages/vibe64-deploy/src/report.js";
import { approvalId, heldKeyFetch } from "./vibe64DeployHeldKeyHelpers.js";

const { MobilynetError, createMobilynetClient } = mobilynetClient;

// The deploy engine's mobilynet client with a key that needs approval (mobilynet's held keys, its
// docs/stages/held-keys.md at fb63dc9be): a request mobilynet answers `428 approval_required` waits for the
// organisation's approver (`mn approve`), reading the approval as a long poll, and is sent again as it was, naming the
// approval, once; a refusal waits for a person, saying why and what to do. A key that needs none sends what it sent.

const BASE = "https://api.mobilynet.test";
const SUMMARY = "deploy from 203.0.113.9 in memobot: release an App Service on memobot-web (svc_1)";
// What the person does, in the engine's words, after each refusal of a key that needs approval.
const RUN_APPROVE = "run mn approve on your computer (or ask an owner or admin of the mobilynet organisation to run it on theirs), then try again.";
const REFUSED_WORDS = Object.freeze({
  no_approver: `This key needs approval for each request, and no approver of its mobilynet organisation is running mn approve: ${RUN_APPROVE}`,
  timed_out: `This key needs approval for each request, and no approver answered within 60 seconds: ${RUN_APPROVE}`,
  refused: "This key needs approval for each request, and the approver refused it: ask the approver why before trying again.",
  ended: `This key needs approval for each request, and the mn approve that approved it ended (Ctrl-C, or its connection was lost): ${RUN_APPROVE}`
});
const ASKED_AGAIN_WORDS = `This key needs approval for each request, and mobilynet asked to approve it again once it was approved, so it wasn't sent again: ${RUN_APPROVE}`;
const NOTHING_TO_WAIT_WORDS = `This key needs approval for each request, and mobilynet named no approval to wait for: ${RUN_APPROVE}`;

/** mobilynet's `428 approval_required`, as its approvals.js answers it. @param {string | null} id */
const approvalRequired = (id) => ({
  status: 428,
  body: {
    error: {
      code: "approval_required",
      message: `This key needs approval for each operation: waiting for an approver of the organisation (mn approve) to approve ${SUMMARY}`,
      details: id ? { approval: { id, expiresAt: "2026-12-01T09:01:00.000Z", summary: SUMMARY } } : {}
    }
  }
});
/** An approval as its key reads it (`GET /v1/approvals/{id}`). @param {string} id @param {string} state @param {string | null} [reason] */
const approvalRead = (id, state, reason = null) => ({
  status: 200,
  body: { approval: { id, state, reason, summary: SUMMARY, requestedAt: "2026-12-01T09:00:00.000Z", expiresAt: "2026-12-01T09:01:00.000Z" } }
});

/** A fetch answering each request from `answers` in turn (`{ status, body, requestId }`), keeping what it was asked. */
function recordingFetch(answers) {
  const asked = [];
  const fetch = async (url, init) => {
    asked.push({ url: new URL(String(url)), init });
    const next = answers.shift();
    if (!next) throw new Error("no answer left");
    return new Response(JSON.stringify(next.body ?? {}), { status: next.status, headers: next.requestId ? { "request-id": next.requestId } : {} });
  };
  return { fetch, asked };
}

/** The client over a recording fetch with an API key. */
function clientWith(answers) {
  const recorded = recordingFetch(answers);
  return { ...recorded, client: createMobilynetClient({ baseUrl: BASE, credential: "mnk_test", fetch: recorded.fetch }) };
}

/** A request's headers without the approval it names. @param {Record<string, string>} headers */
const withoutApproval = ({ "mobilynet-approval": _approval, ...rest }) => rest;

/** Awaits a call mobilynet must refuse and answers its MobilynetError. */
async function refused(promise) {
  const error = await promise.then(() => assert.fail("mobilynet took a call it should refuse"), (thrown) => thrown);
  assert.ok(error instanceof MobilynetError, String(error?.stack ?? error));
  return error;
}

test("a held key's request answered 428 approval_required waits for its approval, read as a long poll until it isn't waiting, then is sent again as it was, with its Idempotency-Key, body and MobilyNet-Approval, and answers as mobilynet does", async () => {
  const id = approvalId(1);
  const { client, asked } = clientWith([
    approvalRequired(id), approvalRead(id, "waiting"), approvalRead(id, "approved"), { status: 200, body: { service: { id: "svc_1" }, refresh: null } }
  ]);
  const answer = await client.changeService("svc_1", { instances: 2 }, { idempotencyKey: "scale-web" });
  assert.deepEqual(answer, { service: { id: "svc_1" }, refresh: null }, "mobilynet's answer to the request sent again");
  assert.equal(asked.length, 4, "the request, two reads of its approval, the request again");
  const [first, waiting, approved, again] = asked;
  for (const read of [waiting, approved]) {
    assert.deepEqual([read.init.method, read.url.pathname, read.url.search, read.init.body], ["GET", `/v1/approvals/${id}`, "?wait=25", undefined]);
    assert.equal(read.init.headers["idempotency-key"], undefined);
  }
  assert.deepEqual([again.init.method, again.url.href, again.init.body], [first.init.method, first.url.href, first.init.body], "the same request, byte for byte");
  assert.equal(again.init.headers["idempotency-key"], "scale-web", "its own Idempotency-Key, never a new one");
  assert.equal(again.init.headers["mobilynet-approval"], id);
  assert.equal(first.init.headers["mobilynet-approval"], undefined);
  assert.deepEqual(withoutApproval(again.init.headers), first.init.headers, "every header as it was, the approval beside them");

  // A request sent with no Idempotency-Key is sent again with none.
  const other = approvalId(2);
  const { client: rollback, asked: rolled } = clientWith([approvalRequired(other), approvalRead(other, "approved"), { status: 202, body: { service: { id: "svc_1" } } }]);
  await rollback.rollBackService("svc_1");
  assert.deepEqual(rolled.map((one) => [one.init.method, one.init.headers["idempotency-key"], one.init.headers["mobilynet-approval"]]), [
    ["POST", undefined, undefined], ["GET", undefined, undefined], ["POST", undefined, other]
  ]);
});

test("an upload sent again after its approval is the same bytes with the same SHA-256: a release's tarball, and a prebuilt release's tar made anew from its output's file", async (t) => {
  const accepted = async () => new Response(JSON.stringify({ release: { version: "v1" } }), { status: 202, headers: { "content-type": "application/json" } });
  const held = heldKeyFetch(accepted);
  const client = createMobilynetClient({ baseUrl: BASE, credential: "mnk_test", fetch: held.fetch });
  const archive = Buffer.from([0x1f, 0x8b, 8, 0, 1, 2, 3]);
  await client.createServiceRelease("svc_1", { archive, sha256: "a".repeat(64) });

  const root = await mkdtemp(path.join(tmpdir(), "mobilynet-approval-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const outputPath = path.join(root, "output.tar");
  await writeFile(outputPath, Buffer.alloc(1536, 7));
  await client.releasePrebuilt("vps_1", "shop", { manifest: Buffer.from("{\"format\":\"m\"}"), signature: "c2ln", output: { path: outputPath, sha256: "b".repeat(64) } });

  const uploads = held.sent.filter((one) => one.method === "POST");
  assert.deepEqual(uploads.map((one) => [one.path, one.approval]), [
    ["/v1/services/svc_1/releases", null], ["/v1/services/svc_1/releases", approvalId(1)],
    ["/v1/vps/vps_1/apps/shop/releases", null], ["/v1/vps/vps_1/apps/shop/releases", approvalId(2)]
  ], "each upload sent once, then again with its approval: mobilynet took each approval as its request's");
  const [tarball, tarballAgain, prebuilt, prebuiltAgain] = uploads;
  assert.ok(tarball.bytes.equals(archive) && tarballAgain.bytes.equals(archive));
  assert.deepEqual([tarball.headers["mobilynet-content-sha256"], tarballAgain.headers["mobilynet-content-sha256"]], ["a".repeat(64), "a".repeat(64)]);
  // The prebuilt tar is made anew from the output's file for each request: the whole of it again, the same bytes.
  assert.equal(prebuilt.bytes.length, 512 * 3 + 512 * 2 + 1536 + 1024, "three headers, the manifest and the signature padded, the output, the end");
  assert.ok(prebuiltAgain.bytes.equals(prebuilt.bytes));
  assert.deepEqual([prebuilt.headers["mobilynet-content-sha256"], prebuiltAgain.headers["mobilynet-content-sha256"]], ["b".repeat(64), "b".repeat(64)],
    "a held key's upload names its SHA-256 before it streams, as its approval binds it");
  assert.equal(prebuiltAgain.headers["mobilynet-release"], "prebuilt");
});

test("a held key's request whose approval is refused, times out, finds no approver or ends is not sent again: it stops, waiting for a person, saying why and what to do", async () => {
  for (const [reason, state] of [["refused", "refused"], ["no_approver", "refused"], ["ended", "ended"]]) {
    const id = approvalId(3);
    const { client, asked } = clientWith([approvalRequired(id), approvalRead(id, state, reason)]);
    const error = await refused(client.changeService("svc_1", { instances: 2 }, { idempotencyKey: "scale-web" }));
    assert.deepEqual(
      { status: error.status, code: error.code, retryable: error.retryable, reason: error.details?.reason, approval: error.details?.approval, message: error.message },
      { status: 403, code: "approval_refused", retryable: false, reason, approval: { id }, message: REFUSED_WORDS[reason] }
    );
    assert.equal(asked.length, 2, `${reason}: the request and one read of its approval, never the request again`);
  }
  // No answer within 60 seconds: waiting, then refused as timed out.
  const id = approvalId(4);
  const { client, asked } = clientWith([approvalRequired(id), approvalRead(id, "waiting"), approvalRead(id, "refused", "timed_out")]);
  const late = await refused(client.changeService("svc_1", { instances: 2 }, { idempotencyKey: "scale-web" }));
  assert.deepEqual([late.code, late.retryable, late.details.reason, late.message, asked.length], ["approval_refused", false, "timed_out", REFUSED_WORDS.timed_out, 3]);

  // mobilynet's own refusal when no approver is live as the request is filed: no 428, nothing to wait for.
  const { client: direct, asked: once } = clientWith([{
    status: 403,
    requestId: "req_1",
    body: {
      error: {
        code: "approval_refused",
        message: "No approver of this organisation is running mn approve, so nothing this key asks can be approved: ask an owner or admin to run mn approve on their own computer, then try again.",
        details: { reason: "no_approver", approval: { id: approvalId(5) } }
      }
    }
  }]);
  const none = await refused(direct.changeService("svc_1", { instances: 2 }, { idempotencyKey: "scale-web" }));
  assert.deepEqual(
    { status: none.status, code: none.code, retryable: none.retryable, details: none.details, requestId: none.requestId, message: none.message, sent: once.length },
    { status: 403, code: "approval_refused", retryable: false, details: { reason: "no_approver", approval: { id: approvalId(5) } }, requestId: "req_1", message: REFUSED_WORDS.no_approver, sent: 1 }
  );
});

test("an approval read that names no approval, or ends in a state that isn't the approver's no, is never told as the approver refusing it", async () => {
  const id = approvalId(9);
  for (const [answer, reason, why] of [
    [{ status: 200, body: {} }, null, "mobilynet refused its approval"],
    [approvalRead(id, "expired"), "expired", "its approval wasn't used within 60 seconds"],
    [approvalRead(id, "cancelled"), "cancelled", "mobilynet refused its approval (cancelled)"]
  ]) {
    const { client, asked } = clientWith([approvalRequired(id), answer]);
    const error = await refused(client.changeService("svc_1", { instances: 2 }, { idempotencyKey: "scale-web" }));
    assert.deepEqual([error.code, error.retryable, error.details?.reason ?? null, error.message, asked.length],
      ["approval_refused", false, reason, `This key needs approval for each request, and ${why}: ${RUN_APPROVE}`, 2], String(reason));
  }
});

test("one approval per request: mobilynet asking to approve it again once approved, an approval named none, or one that never stops waiting is not waited for again", async () => {
  const first = approvalId(6);
  const { client, asked } = clientWith([approvalRequired(first), approvalRead(first, "approved"), approvalRequired(approvalId(7)), { status: 200, body: {} }]);
  const again = await refused(client.changeService("svc_1", { instances: 2 }, { idempotencyKey: "scale-web" }));
  assert.deepEqual([again.status, again.code, again.retryable, again.message], [428, "approval_required", false, ASKED_AGAIN_WORDS]);
  assert.equal(asked.length, 3, "the request, its approval's read, the request with it: never a third time");

  const { client: unnamed, asked: sentOnce } = clientWith([approvalRequired(null)]);
  const nothing = await refused(unnamed.changeService("svc_1", { instances: 2 }, { idempotencyKey: "scale-web" }));
  assert.deepEqual([nothing.code, nothing.retryable, nothing.message, sentOnce.length], ["approval_required", false, NOTHING_TO_WAIT_WORDS, 1]);

  // mobilynet refuses one unanswered after 60 seconds: reads that keep answering waiting stop after five (125 seconds).
  const stuck = approvalId(8);
  const { client: waiting, asked: reads } = clientWith([approvalRequired(stuck), ...Array.from({ length: 6 }, () => approvalRead(stuck, "waiting"))]);
  const unanswered = await refused(waiting.changeService("svc_1", { instances: 2 }, { idempotencyKey: "scale-web" }));
  assert.deepEqual([unanswered.code, unanswered.retryable, unanswered.details.reason, reads.length], ["approval_refused", false, "timed_out", 6]);
});

test("the wait for an approval is told to the run whose call made it, through a client two runs share; a call outside any run waits as well, telling nobody", async () => {
  const answered = async () => new Response(JSON.stringify({ service: { id: "svc_1" } }), { status: 200, headers: { "content-type": "application/json" } });
  const held = heldKeyFetch(answered);
  const client = createMobilynetClient({ baseUrl: BASE, credential: "mnk_test", fetch: held.fetch });
  const tellingWaits = report.tellingWaits ?? ((tell, run) => run());
  const [deploying, reading] = [[], []];
  await Promise.all([
    tellingWaits((wait) => deploying.push(wait), () => client.changeService("svc_1", { instances: 2 }, { idempotencyKey: "scale-web" })),
    tellingWaits((wait) => reading.push(wait), () => client.readService("svc_1"))
  ]);
  const [approval] = held.approvals.values();
  assert.deepEqual(deploying, [{
    for: "approval",
    words: `Waiting for approval: run mn approve on your computer (or ask an owner or admin of the mobilynet organisation to run it on theirs), and approve this request: ${approval.summary}.`,
    approval: { id: approval.id, summary: approval.summary, expiresAt: approval.expiresAt }
  }], "the run that changed the service waited for its approval, once");
  assert.deepEqual(reading, [], "the run that read, which needed none, was told nothing");

  // Outside any run: waited for and sent again all the same.
  assert.deepEqual(await client.changeService("svc_1", { instances: 3 }, { idempotencyKey: "scale-web-3" }), { service: { id: "svc_1" } });
  assert.equal(held.approvals.size, 2);
  assert.equal(deploying.length, 1);
});

/**
 * A mobilynet on this machine whose key needs approval for an App Service's read of `svc_held…`: the read is answered
 * `428 approval_required`, its approval's read held (a long poll) until `approve()`, and the read sent again with it
 * answered; any other read at once.
 */
async function heldMobilynet() {
  const polls = [];
  const seen = { polling: 0 };
  let filed = 0;
  const reply = (response, status, body) => {
    response.writeHead(status, { "content-type": "application/json" });
    response.end(JSON.stringify(body));
  };
  const server = http.createServer((request, response) => {
    const url = new URL(request.url, "http://mobilynet");
    const id = decodeURIComponent(url.pathname.split("/").at(-1));
    if (url.pathname.startsWith("/v1/approvals/")) {
      seen.polling += 1;
      polls.push(() => reply(response, 200, { approval: { id, state: "approved", reason: null } }));
      return;
    }
    if (id.startsWith("svc_held") && !request.headers["mobilynet-approval"]) {
      filed += 1;
      reply(response, 428, { error: { code: "approval_required", message: "waiting", details: { approval: { id: approvalId(filed), summary: id } } } });
      return;
    }
    reply(response, 200, { service: { id } });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return {
    baseUrl: `http://127.0.0.1:${server.address().port}`,
    seen,
    approve: () => polls.splice(0).forEach((answer) => answer()),
    close: () => {
      server.closeAllConnections();
      return new Promise((resolve) => server.close(resolve));
    }
  };
}

test("an approval's read is a long poll: a key's requests waiting for their approvals, more than it keeps in flight, leave its short reads going", async () => {
  const mobilynet = await heldMobilynet();
  try {
    // The client connects itself, as the editor's does, and so keeps the key's pace.
    const client = createMobilynetClient({ baseUrl: mobilynet.baseUrl, credential: "mnk_held_pace" });
    const inFlight = mobilynetClient.KEY_PACE?.inFlight ?? 6;
    const held = Array.from({ length: inFlight + 2 }, (unused, index) => client.readService(`svc_held${index}`).catch((error) => error));
    for (let tries = 0; mobilynet.seen.polling < held.length && tries < 100; tries += 1) await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(mobilynet.seen.polling, held.length, "each request's approval was read while the others waited");
    const started = performance.now();
    const answer = await Promise.race([client.readService("svc_short"), new Promise((resolve) => setTimeout(() => resolve("still waiting"), 2000))]);
    assert.deepEqual(answer, { id: "svc_short" }, "the short read was answered while the approvals' reads waited");
    assert.ok(performance.now() - started < 1500);
    mobilynet.approve();
    assert.deepEqual((await Promise.all(held)).map((one) => one?.id), held.map((unused, index) => `svc_held${index}`), "each sent again with its approval, and answered");
  } finally {
    mobilynet.approve();
    await mobilynet.close();
  }
});

test("a key that needs no approval sends each request as it did: once, with the same headers and no MobilyNet-Approval", async () => {
  const { client, asked } = clientWith([
    { status: 200, body: { service: { id: "svc_1" }, refresh: null } },
    { status: 202, body: { release: { version: "v1" } } },
    { status: 200, body: { service: { id: "svc_1" } } }
  ]);
  await client.changeService("svc_1", { instances: 2 }, { idempotencyKey: "scale-web" });
  await client.createServiceRelease("svc_1", { archive: Buffer.from([0x1f, 0x8b]), sha256: "a".repeat(64) });
  await client.readService("svc_1");
  assert.equal(asked.length, 3, "one request each: no approval read, nothing sent again");
  assert.deepEqual(asked.map((one) => Object.keys(one.init.headers).sort()), [
    ["accept", "authorization", "content-type", "idempotency-key", "user-agent"],
    ["accept", "authorization", "content-type", "mobilynet-content-sha256", "user-agent"],
    ["accept", "authorization", "user-agent"]
  ]);
  assert.deepEqual(asked.map((one) => [one.init.method, one.url.pathname, one.url.search]), [
    ["PATCH", "/v1/services/svc_1", ""], ["POST", "/v1/services/svc_1/releases", ""], ["GET", "/v1/services/svc_1", ""]
  ]);
});
