import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import net from "node:net";
import test from "node:test";

import { closeSocketIoServer, createSocketIoServer } from "@jskit-ai/realtime/server/runtime";

import { handleUpgradeSocketErrors } from "../../server/lib/upgradeSocketErrors.js";
import { destroyUpgradedSockets, trackUpgradedSockets } from "../../server/lib/upgradedSockets.js";

const logger = { warn() {}, info() {}, error() {}, debug() {} };

// 23 Dec 2026: @jskit-ai/realtime 0.2.122 fails to start a server whose own 'upgrade' listeners declare no path ("The
// HTTP server has 'upgrade' listeners of the application's own, but no upgradePaths"), and the editor's two upgrade
// observers were such listeners: neither the editor nor a host composing it started.
test("the editor's upgrade observers let realtime start, and realtime still refuses at once an upgrade nobody serves",
  async (t) => {
    const server = createServer();
    handleUpgradeSocketErrors(server, { logger });
    trackUpgradedSockets(server);
    const io = createSocketIoServer({ httpServer: server });
    t.after(() => closeSocketIoServer(io));
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    t.after(() => server.close());
    assert.equal(server.listeners("upgrade").length > 0, true, "realtime's own listeners make the server emit upgrades");

    const socket = net.connect({ host: "127.0.0.1", port: server.address().port });
    t.after(() => socket.destroy());
    socket.write(["GET /nobody-serves-this HTTP/1.1", "Host: 127.0.0.1", "Connection: Upgrade", "Upgrade: websocket",
      "Sec-WebSocket-Version: 13", "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==", "", ""].join("\r\n"));
    let answer = "";
    socket.on("data", (chunk) => { answer += chunk; });
    await once(socket, "close");
    assert.match(answer, /^HTTP\/1\.1 404/u);
  });

test("the stop's drain ends an upgraded connection the observer kept", async (t) => {
  const server = createServer();
  trackUpgradedSockets(server);
  // A route that takes the upgrade and holds it open, as a WebSocket route does.
  server.on("upgrade", (request, socket) => {
    socket.write(["HTTP/1.1 101 Switching Protocols", "Connection: Upgrade", "Upgrade: websocket", "", ""].join("\r\n"));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  const socket = net.connect({ host: "127.0.0.1", port: server.address().port });
  t.after(() => socket.destroy());
  socket.write(["GET /held HTTP/1.1", "Host: 127.0.0.1", "Connection: Upgrade", "Upgrade: websocket", "", ""].join("\r\n"));
  await once(socket, "data");
  destroyUpgradedSockets(server);
  await once(socket, "close");
});
