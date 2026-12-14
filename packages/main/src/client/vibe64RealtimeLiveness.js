// A live server pings at least every 45 s: engine.io's default pingInterval (25 s) plus pingTimeout (20 s), which
// JSKIT's server keeps. 5 s of slack on top; a connection silent for longer has died without the browser noticing.
const SILENT_CONNECTION_LIMIT_MS = 45_000 + 5_000;
// A tick after the machine slept arrives late, finds the connection silent past the limit, and checks it at once.
const CHECK_INTERVAL_MS = 15_000;

/**
 * Notices a realtime connection that has died while the browser still reports it open (after sleep, a frozen tab or
 * a network change) and reconnects it while the tab is visible. Every server ping and every connect is a sign of
 * life; a connection silent past the limit is cycled, so every `connect` handler (query recovery, the conversation's
 * resubscribe, the project watch) runs again. A disconnected socket is left to Socket.IO, which retries a dropped
 * transport, and to JSKIT's recovery, which refreshes the session and retries one the server refused (with backoff).
 * Returns the detach.
 * @param {{ realtime: import("@jskit-ai/realtime/client/types").RealtimeClient }} options
 */
function attachVibe64RealtimeLiveness({ realtime }) {
  const socket = realtime.socket;
  const document = globalThis.document;
  const window = globalThis.window;
  let lastHeardAt = Date.now();

  function heard() {
    lastHeardAt = Date.now();
  }

  function check() {
    if (document?.hidden || !socket.connected || Date.now() - lastHeardAt <= SILENT_CONNECTION_LIMIT_MS) return;
    socket.disconnect();
    socket.connect();
  }

  function onPageShow(event) {
    if (event.persisted) check();
  }

  socket.on("connect", heard);
  socket.io.on("ping", heard);
  document?.addEventListener("visibilitychange", check);
  window?.addEventListener("online", check);
  window?.addEventListener("pageshow", onPageShow);
  window?.addEventListener("focus", check);
  const interval = setInterval(check, CHECK_INTERVAL_MS);
  return () => {
    clearInterval(interval);
    socket.off("connect", heard);
    socket.io.off("ping", heard);
    document?.removeEventListener("visibilitychange", check);
    window?.removeEventListener("online", check);
    window?.removeEventListener("pageshow", onPageShow);
    window?.removeEventListener("focus", check);
  };
}

export {
  attachVibe64RealtimeLiveness
};
