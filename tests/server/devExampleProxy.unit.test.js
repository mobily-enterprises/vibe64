import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer as createHttpServer, request as httpRequest } from "node:http";
import test from "node:test";
import { createServer as createViteServer } from "vite";
import { WebSocket, WebSocketServer } from "ws";
import { exampleServerOptions } from "../../tooling/dev-example.mjs";

const accessToken = "example-access-key-0123456789abcdefghijklmnop";
const studioHost = "example.users.example.test";

/** What the backend is sent: the headers its loopback check and access key read. */
function seen(request) {
  const { host, origin } = request.headers;
  return { host, origin, access: request.headers["x-vibe64-local-access"],
    forwardedFor: request.headers["x-forwarded-for"] ?? null, forwardedHost: request.headers["x-forwarded-host"] };
}

async function startExampleProxy(t) {
  const backend = createHttpServer((request, response) => {
    response.setHeader("content-type", "application/json");
    response.end(JSON.stringify(seen(request)));
  });
  const sockets = new WebSocketServer({ server: backend });
  sockets.on("connection", (socket, request) => socket.send(JSON.stringify(seen(request))));
  t.after(() => { sockets.close(); backend.close(); });
  backend.listen(0, "127.0.0.1");
  await once(backend, "listening");
  const target = `http://127.0.0.1:${backend.address().port}`;
  const vite = await createViteServer({ configFile: false, appType: "custom", optimizeDeps: { noDiscovery: true, include: [] },
    server: { host: "127.0.0.1", port: 0, ...await exampleServerOptions({ target, accessToken, studioHost }) } });
  t.after(() => vite.close());
  await vite.listen();
  return `127.0.0.1:${vite.httpServer.address().port}`;
}

function get(host, path, headers) {
  const [hostname, port] = host.split(":");
  return new Promise((resolve, reject) => {
    const request = httpRequest({ hostname, port, path, headers }, (response) => {
      let body = "";
      response.setEncoding("utf8");
      response.on("data", (chunk) => { body += chunk; });
      response.on("end", () => resolve({ status: response.statusCode, body }));
    });
    request.on("error", reject);
    request.end();
  });
}

// A page on another site sends its own Origin: the backend must see it, so its loopback check refuses that page.
test("the example's proxy passes the browser's Host and Origin to its backend, with this start's access key", async (t) => {
  const host = await startExampleProxy(t);
  for (const origin of [`http://${host}`, "https://evil.example"]) {
    const response = await get(host, "/api/vibe64/accounts", { origin, "x-forwarded-for": "203.0.113.7",
      "x-forwarded-host": "evil.example" });
    assert.equal(response.status, 200, response.body);
    assert.deepEqual(JSON.parse(response.body), { host, origin, access: accessToken,
      forwardedFor: null, forwardedHost: studioHost });
  }
  for (const route of ["/api/terminal/ws", "/socket.io/?EIO=4&transport=websocket"]) {
    for (const origin of [`http://${host}`, "https://evil.example"]) {
      const socket = new WebSocket(`ws://${host}${route}`, { origin });
      t.after(() => socket.terminate());
      const [message] = await once(socket, "message");
      assert.deepEqual(JSON.parse(String(message)), { host, origin, access: accessToken,
        forwardedFor: null, forwardedHost: studioHost });
      const closed = once(socket, "close");
      socket.close();
      await closed;
    }
  }
});

// A name rebound to this computer reaches the listener under its own name: Vite refuses it before any proxying.
test("the example's proxy refuses a Host that is neither loopback nor the workspace's Studio host", async (t) => {
  const host = await startExampleProxy(t);
  const port = host.split(":")[1];
  const rebound = await get(host, "/api/vibe64/accounts", { host: `evil.example:${port}`, origin: `http://evil.example:${port}` });
  assert.equal(rebound.status, 403);
  for (const allowed of [`localhost:${port}`, studioHost]) {
    assert.equal((await get(host, "/api/vibe64/accounts", { host: allowed })).status, 200, allowed);
  }
});
