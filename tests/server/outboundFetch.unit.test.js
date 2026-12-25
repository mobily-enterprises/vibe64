import assert from "node:assert/strict";
import http from "node:http";
import net from "node:net";
import { test } from "node:test";
import {
  createOutboundFetch, outboundAddressRefusal, OUTBOUND_ADDRESS_REFUSED, OUTBOUND_ANSWER_TOO_LARGE
} from "@local/vibe64-core/server/outboundFetch";

/** dns.lookup's shape over fixed answers, counting the names it was asked. */
function lookupOf(answers) {
  const asked = [];
  function lookup(name, options, callback) {
    asked.push(name);
    const found = answers[name];
    if (!found) return callback(Object.assign(new Error(`getaddrinfo ENOTFOUND ${name}`), { code: "ENOTFOUND" }));
    const all = found.map((address) => ({ address, family: net.isIPv6(address) ? 6 : 4 }));
    return options.all ? callback(null, all) : callback(null, all[0].address, all[0].family);
  }
  return { lookup, asked };
}

/** A server on this machine's loopback that counts each connection made to it and answers as told. */
async function listening(t, answer = (request, response) => response.end("{}")) {
  const seen = { connections: 0, requests: [] };
  const server = http.createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    seen.requests.push({ method: request.method, url: request.url, headers: request.headers, body: Buffer.concat(chunks).toString() });
    answer(request, response);
  });
  server.on("connection", () => { seen.connections += 1; });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  return { port: server.address().port, seen };
}

test("an address any member types is refused at loopback, private and metadata addresses before any connection", async (t) => {
  const { port, seen } = await listening(t);
  const { lookup, asked } = lookupOf({
    "n8n.example.test": ["127.0.0.1"],
    "office.example.test": ["203.0.114.9", "10.0.0.5"],
    "cloud.example.test": ["::ffff:169.254.169.254"]
  });
  const outboundFetch = createOutboundFetch({ policy: "public", lookup });
  for (const address of [
    `http://127.0.0.1:${port}/.well-known/oauth-protected-resource`,
    `https://10.0.0.5:${port}/mcp`,
    `https://[::1]:${port}/mcp`,
    "https://169.254.169.254/latest/meta-data",
    `http://localhost:${port}/mcp`,
    `http://n8n.example.test:${port}/mcp`,
    `https://office.example.test:${port}/mcp`,
    `https://cloud.example.test:${port}/mcp`
  ]) {
    await assert.rejects(outboundFetch(address, { redirect: "error" }), { code: OUTBOUND_ADDRESS_REFUSED }, address);
  }
  assert.equal(seen.connections, 0);
  assert.deepEqual(asked, ["n8n.example.test", "office.example.test", "cloud.example.test"]);
  assert.match(await outboundAddressRefusal("n8n.example.test", { policy: "public", lookup }), /resolves to 127\.0\.0\.1, a loopback address/u);
  assert.equal(await outboundAddressRefusal("missing.example.test", { policy: "public", lookup }), "");
});

test("the owner's model server may be on this computer, but never where clouds answer their metadata", async (t) => {
  const { port, seen } = await listening(t, (request, response) => {
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify({ object: "list", data: [] }));
  });
  const { lookup, asked } = lookupOf({
    "model.example.test": ["127.0.0.1"],
    "metadata.example.test": ["169.254.169.254"],
    "ec2.example.test": ["fd00:ec2::254"]
  });
  const outboundFetch = createOutboundFetch({ policy: "notMetadata", lookup });
  for (const address of ["http://169.254.169.254/latest", "http://[fd00:ec2::254]/v1", "http://[::ffff:169.254.169.254]/v1",
    "http://[fe80::1]/v1", "http://metadata.example.test/v1", "http://ec2.example.test/v1"]) {
    await assert.rejects(outboundFetch(address), { code: OUTBOUND_ADDRESS_REFUSED }, address);
    assert.notEqual(await outboundAddressRefusal(new URL(address).hostname.replace(/^\[(.*)\]$/u, "$1"),
      { policy: "notMetadata", lookup }), "", address);
  }
  // The name is resolved once, by the connection, and the request goes to the address that answer checked.
  asked.length = 0;
  const response = await outboundFetch(`http://model.example.test:${port}/v1/models`, {
    method: "POST", headers: { Authorization: "Bearer local" }, body: JSON.stringify({ model: "m" }), redirect: "error"
  });
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { object: "list", data: [] });
  assert.deepEqual(asked, ["model.example.test"]);
  assert.equal(seen.requests.length, 1);
  const [request] = seen.requests;
  assert.equal(request.headers.host, `model.example.test:${port}`);
  assert.equal(request.headers.authorization, "Bearer local");
  assert.equal(request.headers["content-length"], String(request.body.length));
  assert.deepEqual(JSON.parse(request.body), { model: "m" });
  assert.equal(await outboundAddressRefusal("127.0.0.1", { policy: "notMetadata", lookup }), "");
});

test("a redirect is never followed", async (t) => {
  const { port, seen } = await listening(t, (request, response) => {
    response.writeHead(302, { location: "http://169.254.169.254/latest" });
    response.end();
  });
  const outboundFetch = createOutboundFetch({ policy: "notMetadata" });
  await assert.rejects(outboundFetch(`http://127.0.0.1:${port}/v1/models`, { redirect: "error" }), /fetch failed/u);
  assert.equal(seen.requests.length, 1);
});

test("an answer larger than the fetch's cap is refused, by its declared length or as it arrives", async (t) => {
  const megabyte = 1024 * 1024;
  const { port } = await listening(t, (request, response) => {
    if (request.url === "/declared") {
      response.writeHead(200, { "content-type": "application/json", "content-length": String(64 * megabyte) });
      response.end();
      return;
    }
    const size = request.url === "/small" ? 1024 : 4 * megabyte;
    response.writeHead(200, { "content-type": "application/json" });
    response.end(Buffer.alloc(size, 0x20));
  });
  const outboundFetch = createOutboundFetch({ policy: "notMetadata", maxResponseBytes: megabyte });
  await assert.rejects(outboundFetch(`http://127.0.0.1:${port}/declared`), { code: OUTBOUND_ANSWER_TOO_LARGE });
  const streamed = await outboundFetch(`http://127.0.0.1:${port}/streamed`);
  await assert.rejects(streamed.text(), (error) => [error.code, error.cause?.code].includes(OUTBOUND_ANSWER_TOO_LARGE));
  assert.equal((await (await outboundFetch(`http://127.0.0.1:${port}/small`)).text()).length, 1024);
});
