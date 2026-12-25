import assert from "node:assert/strict";
import test from "node:test";

import Fastify from "fastify";

import { mainConversationRequestContext } from "../../packages/vibe64-sessions/src/server/mainConversationAuthority.js";

// A person's Main chat send keeps its request as this copy, and every action of its delivery, also one held past the
// request's answer, reads the person again from it: a host's auth names the session cookie by the request's transport
// (HTTPS or not, judged by its socket's peer and its protocol), so a copy without it read as another transport and
// found no one (25 Dec 2026).
test("a Main send's request copy keeps the transport its request came by, with its method, route and headers", async (t) => {
  const server = Fastify();
  t.after(() => server.close());
  let seen = null;
  server.post("/api/send", (request) => {
    seen = { request, copy: mainConversationRequestContext({ requestMeta: { request } }).requestMeta.request };
    return { ok: true };
  });
  const answer = await server.inject({ method: "POST", url: "/api/send", headers: { host: "workspace.example:8443" },
    payload: {} });
  assert.equal(answer.statusCode, 200, answer.body);
  const { request, copy } = seen;
  assert.ok(request.socket, "the request came over a socket");
  const fields = ["method", "headers", "socket", "protocol", "ip", "host", "hostname"];
  assert.deepEqual(Object.fromEntries(fields.map((field) => [field, copy[field]])),
    Object.fromEntries(fields.map((field) => [field, request[field]])));
  assert.equal(copy.routeOptions.url, "/api/send");
});
