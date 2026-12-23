/**
 * Runs `observer` on every upgrade the server emits, before any 'upgrade' listener, without being one. Realtime
 * (@jskit-ai/realtime 0.2.122 and later) refuses at once an upgrade that no listener takes, and fails to start while the
 * server has 'upgrade' listeners of the application's own that declare no path (config.realtime.upgradePaths): a
 * listener that only observes every upgrade serves no path. The observer runs before realtime records a socket's
 * state, so what it adds to the socket never counts as taking it, and realtime still refuses what nobody serves.
 * @param {import("node:http").Server} server
 * @param {(request: import("node:http").IncomingMessage, socket: import("node:net").Socket) => void} observer
 */
function observeUpgrades(server, observer) {
  const emit = server.emit;
  server.emit = function emitObservingUpgrades(eventName, ...args) {
    if (eventName === "upgrade") observer(args[0], args[1]);
    return emit.call(this, eventName, ...args);
  };
}

export { observeUpgrades };
