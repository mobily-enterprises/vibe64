import assert from "node:assert/strict";
import { Readable } from "node:stream";
import test from "node:test";

import {
  previewIdentityProxyError,
  proxyPreviewIdentityExchange
} from "../../packages/vibe64-terminals/src/server/launchPreviewIdentity.js";

// 23 Dec 2026: a Preview sign-in that failed without a status of its own (the Preview auth secret's file unreadable, a
// crash) was answered as the person's 400 with the error's own words, which name the host's paths. The exchange
// answers a raw proxy response, which cannot leave it to the framework's 500, so it answers 500 in its own words.
async function exchange(consumeIdentityGrant) {
  const request = Readable.from([Buffer.from(JSON.stringify({ grant: "signed-grant" }))]);
  request.headers = { "content-length": "24" };
  const answer = { body: "", headers: {}, status: 0 };
  const response = {
    writeHead(status, headers) { answer.status = status; answer.headers = headers; },
    end(body) { answer.body = String(body); }
  };
  await proxyPreviewIdentityExchange(request, response, {
    consumeIdentityGrant,
    executePreviewIdentityCommand: async () => assert.fail("a refused grant runs no identity command")
  });
  return { ...answer, json: JSON.parse(answer.body) };
}

test("a Preview sign-in refusal keeps its status and words, and the server's own fault is a 500 in the proxy's words", async () => {
  const replayed = await exchange(() => {
    throw previewIdentityProxyError("Preview identity grant has already been used.", "vibe64_preview_identity_grant_replayed", 409);
  });
  assert.equal(replayed.status, 409);
  assert.deepEqual(replayed.json, { code: "vibe64_preview_identity_grant_replayed",
    error: "Preview identity grant has already been used.", ok: false, signedOut: false });

  const failed = await exchange(() => {
    throw new Error("Cannot read preview auth secret: EACCES: permission denied, open '/srv/editor/private/preview-auth.key'");
  });
  assert.equal(failed.status, 500);
  assert.deepEqual(failed.json, { code: "vibe64_preview_identity_exchange_failed",
    error: "Preview identity exchange failed.", ok: false, signedOut: false });
});
