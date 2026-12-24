import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { attachVibe64RealtimeLiveness } from "../../packages/main/src/client/vibe64RealtimeLiveness.js";
import { attachVibe64RealtimeQueryRecovery } from "../../packages/main/src/client/vibe64RealtimeQueries.js";

function createEmitter() {
  const listeners = new Map();
  const listenersOf = (event) => listeners.get(event) || listeners.set(event, new Set()).get(event);
  return {
    on(event, listener) {
      listenersOf(event).add(listener);
    },
    off(event, listener) {
      listenersOf(event).delete(listener);
    },
    emit(event) {
      for (const listener of listenersOf(event)) listener();
    },
    count: () => [...listeners.values()].reduce((total, set) => total + set.size, 0)
  };
}

// A Socket.IO socket as the page sees it: `io` is its Manager, which emits "ping" for every server ping.
function createSocket({ connected = true, active = true } = {}) {
  const socket = Object.assign(createEmitter(), { io: createEmitter(), connected, active });
  socket.disconnect = vi.fn(() => {
    socket.connected = false;
    socket.active = false;
  });
  socket.connect = vi.fn(() => {
    socket.connected = true;
    socket.active = true;
    socket.emit("connect");
  });
  return socket;
}

function show() {
  globalThis.document.hidden = false;
  globalThis.document.dispatchEvent(new Event("visibilitychange"));
}

let detach = () => {};

beforeEach(() => {
  vi.useFakeTimers();
  globalThis.window = Object.assign(new EventTarget(), { navigator: { onLine: true } });
  globalThis.document = Object.assign(new EventTarget(), { hidden: true });
});

afterEach(() => {
  detach();
  // The next test starts with nothing to detach, so a test that fails before it attaches detaches no other's socket.
  detach = () => {};
  vi.useRealTimers();
  delete globalThis.window;
  delete globalThis.document;
});

it("cycles a connection silent for 60 s once when the tab becomes visible", () => {
  const socket = createSocket();
  detach = attachVibe64RealtimeLiveness({ realtime: { socket } });
  vi.setSystemTime(Date.now() + 60_000);

  show();
  show();

  expect(socket.disconnect).toHaveBeenCalledTimes(1);
  expect(socket.connect).toHaveBeenCalledTimes(1);
});

it("leaves a connection pinged 10 s ago alone when the tab becomes visible", () => {
  const socket = createSocket();
  detach = attachVibe64RealtimeLiveness({ realtime: { socket } });
  vi.setSystemTime(Date.now() + 60_000);
  socket.io.emit("ping");
  vi.setSystemTime(Date.now() + 10_000);

  show();

  expect(socket.disconnect).not.toHaveBeenCalled();
  expect(socket.connect).not.toHaveBeenCalled();
});

// A connected socket silent for 5 min, so only the hidden tab can hold the watch back.
it("does nothing while the tab is hidden, even when the connection is overdue", () => {
  const silent = createSocket();
  detach = attachVibe64RealtimeLiveness({ realtime: { socket: silent } });
  vi.setSystemTime(Date.now() + 5 * 60_000);

  vi.advanceTimersByTime(60_000);
  globalThis.document.dispatchEvent(new Event("visibilitychange"));
  globalThis.window.dispatchEvent(new Event("focus"));
  globalThis.window.dispatchEvent(new Event("online"));
  globalThis.window.dispatchEvent(Object.assign(new Event("pageshow"), { persisted: true }));

  expect(silent.disconnect).not.toHaveBeenCalled();
  expect(silent.connect).not.toHaveBeenCalled();
});

// Each is a moment a socket the browser still reports open may be dead: the window regains focus, the network comes
// back, or the page is restored from the back/forward cache (a `pageshow` that says `persisted`).
it.each([
  ["focus", () => new Event("focus")],
  ["online", () => new Event("online")],
  ["pageshow from the back/forward cache", () => Object.assign(new Event("pageshow"), { persisted: true })]
])("cycles a connection silent for 60 s once on %s", (_name, event) => {
  globalThis.document.hidden = false;
  const socket = createSocket();
  detach = attachVibe64RealtimeLiveness({ realtime: { socket } });
  vi.setSystemTime(Date.now() + 60_000);

  globalThis.window.dispatchEvent(event());
  globalThis.window.dispatchEvent(event());

  expect(socket.disconnect).toHaveBeenCalledTimes(1);
  expect(socket.connect).toHaveBeenCalledTimes(1);
});

it("leaves a silent connection alone on a page shown fresh rather than from the back/forward cache", () => {
  globalThis.document.hidden = false;
  const socket = createSocket();
  detach = attachVibe64RealtimeLiveness({ realtime: { socket } });
  vi.setSystemTime(Date.now() + 60_000);

  globalThis.window.dispatchEvent(Object.assign(new Event("pageshow"), { persisted: false }));

  expect(socket.disconnect).not.toHaveBeenCalled();
  expect(socket.connect).not.toHaveBeenCalled();
});

it("cycles once when a tick arrives 5 min late because the machine slept", () => {
  globalThis.document.hidden = false;
  const socket = createSocket();
  detach = attachVibe64RealtimeLiveness({ realtime: { socket } });

  vi.setSystemTime(Date.now() + 5 * 60_000);
  vi.advanceTimersByTime(15_000);
  vi.advanceTimersByTime(15_000);

  expect(socket.disconnect).toHaveBeenCalledTimes(1);
  expect(socket.connect).toHaveBeenCalledTimes(1);
});

// An editor that stopped leaves a connection the browser still reports open; the cycle's connect is refused, so the
// page's reads are not started again and a read that finds no editor runs out its minute to JSKIT's recovery. An
// editor that answers the connect is back: its reads start again.
it("cycles a silent connection to a stopped editor without reading the Vibe64 queries again", () => {
  globalThis.document.hidden = false;
  const queryClient = { invalidateQueries: vi.fn(), refetchQueries: vi.fn(async () => null) };
  const stopped = createSocket();
  stopped.connect = vi.fn(() => {
    stopped.active = true;
    stopped.emit("connect_error");
  });
  const detachRecovery = attachVibe64RealtimeQueryRecovery({
    queryClient,
    realtime: { socket: stopped },
    reconnect: { subscribe: () => () => {} }
  });
  detach = attachVibe64RealtimeLiveness({ realtime: { socket: stopped } });

  vi.setSystemTime(Date.now() + 60_000);
  vi.advanceTimersByTime(15_000);

  expect(stopped.disconnect).toHaveBeenCalledTimes(1);
  expect(stopped.connect).toHaveBeenCalledTimes(1);
  expect(queryClient.refetchQueries).not.toHaveBeenCalled();
  detachRecovery();

  const answering = createSocket();
  const detachAnswering = attachVibe64RealtimeQueryRecovery({
    queryClient,
    realtime: { socket: answering },
    reconnect: { subscribe: () => () => {} }
  });
  const detachLiveness = attachVibe64RealtimeLiveness({ realtime: { socket: answering } });
  vi.setSystemTime(Date.now() + 60_000);
  vi.advanceTimersByTime(15_000);
  detachLiveness();
  detachAnswering();

  expect(answering.connect).toHaveBeenCalledTimes(1);
  expect(queryClient.refetchQueries).toHaveBeenCalledTimes(1);
});

// A socket Socket.IO is retrying, and one the server refused (Socket.IO stops; JSKIT's recovery refreshes the session
// and retries with backoff), are theirs: connecting it here would skip that refresh and backoff on every focus and tick.
it("leaves a disconnected socket to Socket.IO's and JSKIT's recovery", () => {
  const retrying = createSocket({ connected: false, active: true });
  const refused = createSocket({ connected: false, active: false });
  detach = attachVibe64RealtimeLiveness({ realtime: { socket: retrying } });
  const detachRefused = attachVibe64RealtimeLiveness({ realtime: { socket: refused } });
  vi.setSystemTime(Date.now() + 5 * 60_000);

  show();
  globalThis.window.dispatchEvent(new Event("focus"));
  globalThis.window.dispatchEvent(new Event("online"));
  vi.advanceTimersByTime(15_000);
  detachRefused();

  for (const socket of [retrying, refused]) {
    expect(socket.connect).not.toHaveBeenCalled();
    expect(socket.disconnect).not.toHaveBeenCalled();
  }
});

it("leaves no listeners or timers after detach", () => {
  const socket = createSocket();
  attachVibe64RealtimeLiveness({ realtime: { socket } })();
  vi.setSystemTime(Date.now() + 5 * 60_000);

  show();
  globalThis.window.dispatchEvent(new Event("focus"));
  globalThis.window.dispatchEvent(new Event("online"));
  globalThis.window.dispatchEvent(Object.assign(new Event("pageshow"), { persisted: true }));

  expect(socket.count()).toBe(0);
  expect(socket.io.count()).toBe(0);
  expect(vi.getTimerCount()).toBe(0);
  expect(socket.disconnect).not.toHaveBeenCalled();
  expect(socket.connect).not.toHaveBeenCalled();
});
