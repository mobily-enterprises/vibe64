import { logOperationalEvent } from "@local/vibe64-core/server/logging";

import { observeUpgrades } from "./upgradeObserver.js";

/** @typedef {import("@jskit-ai/kernel/server/types").RuntimeLogger} RuntimeLogger */

/**
 * Node takes its own error listener off a connection before it emits `upgrade`, and the connection has none until
 * something adds one. A WebSocket route's handler (ws) adds one only at its handshake, after every Fastify hook has
 * run, a host's sign-in check among them, which waits on its store. A peer that resets the connection meanwhile raises
 * an `error`, and an `error` nobody handles ends the whole editor (`read ECONNRESET`, "Unhandled 'error' event" on a
 * Socket). Every upgrade's connection gets this listener before any handler sees it, and the connection is destroyed
 * on any error. It observes every upgrade (upgradeObserver.js) rather than listening to them.
 *
 * The error is logged at warn while the editor has written nothing on the connection: no handshake and no refusal, so
 * no handler has answered it. That is the connection's own state. The other error listeners on it belong to libraries,
 * which add and remove them in their own order (realtime's guard, @jskit-ai/realtime 0.2.74 and later, prepended
 * before this one; @fastify/websocket 11.3.8's own, from its `upgrade` listener until its handshake), so none of them
 * says whether a handler has answered.
 * @param {import("node:http").Server} server
 * @param {{ logger: RuntimeLogger }} options
 */
function handleUpgradeSocketErrors(server, { logger }) {
  observeUpgrades(server, (request, socket) => {
    // The path only: a query can carry a key, and the address is never parsed here, so no address throws.
    const path = String(request.url || "").split("?")[0];
    socket.on("error", (error) => {
      // An answered connection (a handshake or a refusal written) is its handler's, which closes it in silence.
      if (socket.bytesWritten === 0) {
        logOperationalEvent(logger, "warn", {
          component: "http-upgrade",
          event: "vibe64.server.upgrade_socket_error",
          error,
          path
        }, "A WebSocket connection failed before the editor answered it; it was closed.");
      }
      socket.destroy();
    });
  });
}

export { handleUpgradeSocketErrors };
