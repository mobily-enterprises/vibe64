import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createRenderer } from "vue";

const mocks = vi.hoisted(() => ({
  mountedApps: [],
  socketHandlers: []
}));

vi.mock("@jskit-ai/realtime/client/composables/useRealtimeEvent", () => ({
  useRealtimeEvent(options = {}) {
    mocks.socketHandlers.push({
      event: options.event,
      handler(payload) {
        const context = { event: options.event, payload, socket: null };
        if (typeof options.matches === "function" && options.matches(context) !== true) {
          return undefined;
        }
        return options.onEvent?.(context);
      }
    });
    return { active: { value: true } };
  }
}));

const testRenderer = createRenderer({
  createComment(text) {
    return {
      text,
      type: "comment"
    };
  },
  createElement(type) {
    return {
      children: [],
      type
    };
  },
  createText(text) {
    return {
      text,
      type: "text"
    };
  },
  insert(child, parent) {
    parent.children ||= [];
    parent.children.push(child);
  },
  nextSibling() {
    return null;
  },
  parentNode() {
    return null;
  },
  patchProp() {},
  remove() {},
  setElementText(node, text) {
    node.text = text;
  },
  setText(node, text) {
    node.text = text;
  }
});

function lastSocketHandler() {
  const entry = mocks.socketHandlers.at(-1);
  if (!entry?.handler) {
    throw new Error("Expected realtime socket handler to be registered.");
  }
  return entry.handler;
}

describe("useAccountAuthSessions", () => {
  beforeEach(() => {
    mocks.socketHandlers.length = 0;
  });

  afterEach(() => {
    for (const app of mocks.mountedApps.splice(0)) {
      app.unmount();
    }
  });

  it("does not throw raw property errors for null auth-session reads", async () => {
    const accounts = {
      loadError: "",
      readAuthSession: vi.fn().mockResolvedValue(null),
      refresh: vi.fn(),
      startAuth: vi.fn().mockResolvedValue({
        account: {
          id: "codex"
        },
        id: "auth-session-1",
        mode: "device",
        status: "authenticating"
      }),
      startAuthCommand: {}
    };
    const scheduler = {
      clearInterval: vi.fn(),
      setInterval: vi.fn(() => 1)
    };
    const authSessions = await mountAccountAuthSessions(accounts, {
      accountRows: [
        {
          id: "codex"
        }
      ],
      browserWindow: null,
      clearIntervalFn: scheduler.clearInterval,
      setIntervalFn: scheduler.setInterval
    });

    await authSessions.startDeviceAuth("codex");
    const unanswered = "Vibe64 did not say how this sign-in is going. It checks again shortly.";
    await expect(authSessions.pollAuthSessions()).rejects.toThrow(unanswered);

    expect(authSessions.localError.value).toBe(unanswered);
    expect(accounts.readAuthSession).toHaveBeenCalledWith("auth-session-1");
  });

  it("does not overlap auth-session polls when a read is still in flight", async () => {
    const firstRead = deferred();
    const accounts = {
      loadError: "",
      readAuthSession: vi.fn()
        .mockReturnValueOnce(firstRead.promise)
        .mockResolvedValue({
          account: {
            id: "codex"
          },
          id: "auth-session-1",
          mode: "device",
          status: "authenticating"
        }),
      refresh: vi.fn(),
      startAuth: vi.fn().mockResolvedValue({
        account: {
          id: "codex"
        },
        id: "auth-session-1",
        mode: "device",
        status: "authenticating"
      }),
      startAuthCommand: {}
    };
    let pollTick = null;
    const authSessions = await mountAccountAuthSessions(accounts, {
      accountRows: [
        {
          id: "codex"
        }
      ],
      browserWindow: null,
      clearIntervalFn: vi.fn(),
      setIntervalFn: vi.fn((callback) => {
        pollTick = callback;
        return 1;
      })
    });

    await authSessions.startDeviceAuth("codex");
    pollTick();
    pollTick();

    expect(accounts.readAuthSession).toHaveBeenCalledTimes(1);

    firstRead.resolve({
      account: {
        id: "codex"
      },
      id: "auth-session-1",
      mode: "device",
      status: "authenticating"
    });
    await flushAsyncWork();

    pollTick();
    await flushAsyncWork();

    expect(accounts.readAuthSession).toHaveBeenCalledTimes(2);
  });

  it("keeps a slow auth-session recovery poll by default", async () => {
    const setIntervalFn = vi.fn(() => 1);
    const accounts = {
      loadError: "",
      readAuthSession: vi.fn(),
      refresh: vi.fn(),
      startAuth: vi.fn().mockResolvedValue({
        account: {
          id: "codex"
        },
        id: "auth-session-1",
        mode: "device",
        status: "authenticating"
      }),
      startAuthCommand: {}
    };
    const authSessions = await mountAccountAuthSessions(accounts, {
      accountRows: [
        {
          id: "codex"
        }
      ],
      browserWindow: null,
      clearIntervalFn: vi.fn(),
      setIntervalFn
    });

    await authSessions.startDeviceAuth("codex");

    expect(setIntervalFn).toHaveBeenCalledWith(expect.any(Function), 30_000);
  });

  it("updates auth-session state from scoped realtime events", async () => {
    const accounts = {
      loadError: "",
      readAuthSession: vi.fn().mockResolvedValue({
        account: {
          id: "codex"
        },
        id: "auth-session-1",
        mode: "device",
        status: "connected"
      }),
      refresh: vi.fn(),
      startAuth: vi.fn().mockResolvedValue({
        account: {
          id: "codex"
        },
        id: "auth-session-1",
        mode: "device",
        status: "authenticating"
      }),
      startAuthCommand: {}
    };
    const authSessions = await mountAccountAuthSessions(accounts, {
      accountRows: [
        {
          id: "codex"
        }
      ],
      browserWindow: null,
      clearIntervalFn: vi.fn(),
      setIntervalFn: vi.fn(() => 1)
    });

    await authSessions.startDeviceAuth("codex");
    accounts.readAuthSession.mockRejectedValueOnce(new Error("Runtime cleanup is pending."));
    await expect(authSessions.pollAuthSessions()).rejects.toThrow("Runtime cleanup is pending.");
    expect(authSessions.localError.value).toBe("Runtime cleanup is pending.");
    await flushAsyncWork();
    const realtimeHandler = lastSocketHandler();

    realtimeHandler({
      session: {
        account: {
          id: "codex"
        },
        id: "other-session",
        mode: "device",
        status: "connected"
      },
      sessionId: "other-session"
    });
    await flushAsyncWork();

    expect(accounts.refresh).not.toHaveBeenCalled();

    realtimeHandler({
      sessionId: "auth-session-1"
    });
    await flushAsyncWork();

    expect(accounts.readAuthSession).toHaveBeenCalledTimes(2);
    expect(accounts.readAuthSession).toHaveBeenCalledWith("auth-session-1");
    expect(authSessions.localError.value).toBe("");
    expect(accounts.refresh).toHaveBeenCalledTimes(1);
    expect(authSessions.activeSessionFor("codex")).toBe(null);
  });

  it("backs off auth-session polling after transport failures", async () => {
    const { pollFailureBackoffMs } = await importAccountAuthSessions();
    expect(pollFailureBackoffMs(1, 30_000)).toBe(60_000);
    expect(pollFailureBackoffMs(10, 30_000)).toBe(300_000);
    let now = 1_000;
    const accounts = {
      loadError: "",
      readAuthSession: vi.fn().mockRejectedValue(new Error("Network request failed.")),
      refresh: vi.fn(),
      startAuth: vi.fn().mockResolvedValue({
        account: {
          id: "codex"
        },
        id: "auth-session-1",
        mode: "device",
        status: "authenticating"
      }),
      startAuthCommand: {}
    };
    let pollTick = null;
    const authSessions = await mountAccountAuthSessions(accounts, {
      accountRows: [
        {
          id: "codex"
        }
      ],
      browserWindow: null,
      clearIntervalFn: vi.fn(),
      nowFn: () => now,
      pollIntervalMs: 1_000,
      setIntervalFn: vi.fn((callback) => {
        pollTick = callback;
        return 1;
      })
    });

    await authSessions.startDeviceAuth("codex");
    pollTick();
    await flushAsyncWork();

    expect(accounts.readAuthSession).toHaveBeenCalledTimes(1);
    expect(authSessions.localError.value).toBe("Network request failed.");

    pollTick();
    await flushAsyncWork();
    expect(accounts.readAuthSession).toHaveBeenCalledTimes(1);

    now += pollFailureBackoffMs(1, 1_000) - 1;
    pollTick();
    await flushAsyncWork();
    expect(accounts.readAuthSession).toHaveBeenCalledTimes(1);

    now += 1;
    pollTick();
    await flushAsyncWork();
    expect(accounts.readAuthSession).toHaveBeenCalledTimes(2);
  });

  it("ends the sign-in's polling notice once a later poll works, and keeps any other error", async () => {
    let now = 1_000;
    const authenticating = { account: { id: "codex" }, id: "auth-session-1", mode: "device", status: "authenticating" };
    const accounts = {
      loadError: "",
      readAuthSession: vi.fn().mockRejectedValueOnce(new Error("Network request failed.")).mockResolvedValue(authenticating),
      refresh: vi.fn(),
      startAuth: vi.fn().mockResolvedValue(authenticating),
      startAuthCommand: {}
    };
    let pollTick = null;
    const authSessions = await mountAccountAuthSessions(accounts, {
      accountRows: [{ id: "codex" }],
      browserWindow: null,
      clearIntervalFn: vi.fn(),
      nowFn: () => now,
      pollIntervalMs: 1_000,
      setIntervalFn: vi.fn((callback) => {
        pollTick = callback;
        return 1;
      })
    });

    await authSessions.startDeviceAuth("codex");
    pollTick();
    await flushAsyncWork();
    expect(authSessions.localError.value).toBe("Network request failed.");

    now += 600_000;
    pollTick();
    await flushAsyncWork();
    expect(accounts.readAuthSession).toHaveBeenCalledTimes(2);
    expect(authSessions.localError.value, "the sign-in goes on, so the failure notice goes").toBe("");
    expect(authSessions.errorMessage.value).toBe("");

    authSessions.localError.value = "One-time code could not be copied.";
    now += 600_000;
    pollTick();
    await flushAsyncWork();
    expect(authSessions.localError.value, "a poll that works does not clear another error").toBe("One-time code could not be copied.");
  });

  it("confirms Claude login from native status and preserves a session when cancellation fails", async () => {
    const session = { id: "claude-login", account: { id: "claude" }, mode: "browser", status: "authenticating" };
    const accounts = {
      loadError: "", startAuthCommand: {},
      startAuth: vi.fn().mockResolvedValue(session),
      readAuthSession: vi.fn().mockResolvedValue({ ...session, status: "connected" }),
      cancelAuthSession: vi.fn().mockRejectedValue(new Error("Could not stop login")),
      refresh: vi.fn()
    };
    const auth = await mountAccountAuthSessions(accounts, {
      accountRows: [{ id: "claude" }], browserWindow: null,
      clearIntervalFn: vi.fn(), setIntervalFn: vi.fn(() => 1)
    });
    await auth.startBrowserAuth("claude");
    expect(await auth.cancelSession(session)).toBe(false);
    expect(auth.activeSessionFor("claude").id).toBe(session.id);
    expect(auth.localError.value).toBe("Could not stop login");
    await lastSocketHandler()({ sessionId: session.id });
    expect(auth.activeSessionFor("claude")).toBe(null);
    expect(accounts.refresh).toHaveBeenCalledOnce();
    expect(auth.localError.value).toBe("");
  });

  it("handles null terminal-attention checks as idle", async () => {
    const { codexAuthSessionNeedsTerminalAttention } = await importAccountAuthSessions();
    expect(codexAuthSessionNeedsTerminalAttention(null)).toBe(false);
  });

  it.each(["codex", "claude"])("reports immediate %s connection success with its routing result", async (id) => {
    const account = { id, connected: true, routing: { ok: false, error: "Review routing setup." } };
    const accounts = { loadError: "", startAuthCommand: {}, refresh: vi.fn(),
      startAuth: vi.fn().mockResolvedValue({ id: "finished-login", account, status: "connected" }) };
    const onConnected = vi.fn();
    const setIntervalFn = vi.fn(() => 1);
    const auth = await mountAccountAuthSessions(accounts, {
      accountRows: [{ id, connected: false }], browserWindow: null,
      onConnected, clearIntervalFn: vi.fn(), setIntervalFn
    });
    await auth.startBrowserAuth(id);
    expect(onConnected).toHaveBeenCalledExactlyOnceWith(account);
    expect(accounts.refresh).toHaveBeenCalledOnce();
    expect(auth.activeSessionFor(id)).toBe(null);
    expect(setIntervalFn).not.toHaveBeenCalled();
  });

  it("reports completed login once when realtime and polling overlap", async () => {
    const pending = deferred();
    const account = { id: "claude", connected: true, routing: { ok: true, initialized: [] } };
    const session = { id: "claude-login", account: { id: "claude" }, status: "authenticating" };
    const accounts = { loadError: "", startAuthCommand: {}, refresh: vi.fn(),
      startAuth: vi.fn().mockResolvedValue(session),
      readAuthSession: vi.fn().mockReturnValueOnce(pending.promise)
        .mockResolvedValue({ ...session, account, status: "connected" }) };
    const onConnected = vi.fn();
    const auth = await mountAccountAuthSessions(accounts, {
      accountRows: [{ id: "claude" }], browserWindow: null, onConnected,
      clearIntervalFn: vi.fn(), setIntervalFn: vi.fn(() => 1)
    });
    await auth.startBrowserAuth("claude");
    const poll = auth.pollAuthSessions();
    await lastSocketHandler()({ sessionId: session.id });
    pending.resolve({ ...session, account, status: "connected" });
    await poll;
    expect(onConnected).toHaveBeenCalledExactlyOnceWith(account);
    expect(accounts.refresh).toHaveBeenCalledOnce();
  });

  it("shows a sign-out's account row at once and reloads the other rows without holding the button", async () => {
    const reload = deferred();
    const signedOut = { id: "claude", connected: false, status: "not_connected" };
    const accounts = { loadError: "", startAuthCommand: {}, refresh: vi.fn(), showAccount: vi.fn(),
      logout: vi.fn().mockResolvedValue({ ok: true, account: signedOut }),
      reloadLocalStatus: vi.fn().mockReturnValue(reload.promise) };
    const auth = await mountAccountAuthSessions(accounts, { accountRows: [{ id: "claude" }], browserWindow: null });
    await auth.logoutAccount("claude");
    expect(accounts.showAccount).toHaveBeenCalledExactlyOnceWith(signedOut);
    expect(auth.logoutAccountId.value).toBe("");
    expect(accounts.reloadLocalStatus).toHaveBeenCalledOnce();
    expect(accounts.refresh).not.toHaveBeenCalled();
    reload.resolve({});
  });

  it("treats a sign-in the editor no longer knows (it restarted meanwhile) as cancelled, so Start again starts anew", async () => {
    const session = { id: "lost-login", account: { id: "claude" }, mode: "browser", status: "authenticating" };
    const unknown = Object.assign(new Error("Account auth session not found."), { code: "unknown_auth_session", status: 400 });
    const accounts = {
      loadError: "", startAuthCommand: {}, refresh: vi.fn(),
      startAuth: vi.fn().mockResolvedValue(session),
      readAuthSession: vi.fn().mockResolvedValue(session),
      cancelAuthSession: vi.fn().mockRejectedValue(unknown)
    };
    const auth = await mountAccountAuthSessions(accounts, {
      accountRows: [{ id: "claude" }], browserWindow: null,
      clearIntervalFn: vi.fn(), setIntervalFn: vi.fn(() => 1)
    });
    await auth.startBrowserAuth("claude");
    expect(await auth.cancelSession(session)).toBe(true);
    expect(auth.activeSessionFor("claude")).toBe(null);
    expect(auth.localError.value).toBe("");
  });

  it("forgets a sign-in cancelled in another view as soon as its cancel is announced", async () => {
    const session = { id: "auth-session-1", account: { id: "codex" }, mode: "device", status: "authenticating" };
    const accounts = { loadError: "", startAuthCommand: {}, refresh: vi.fn(),
      startAuth: vi.fn().mockResolvedValue(session), readAuthSession: vi.fn().mockResolvedValue(session) };
    const clearIntervalFn = vi.fn();
    const auth = await mountAccountAuthSessions(accounts, {
      accountRows: [{ id: "codex" }], browserWindow: null,
      clearIntervalFn, setIntervalFn: vi.fn(() => 1)
    });
    await auth.startDeviceAuth("codex");
    await flushAsyncWork();
    lastSocketHandler()({ accountId: "codex", reason: "cancelled", sessionId: "auth-session-1", status: "cancelled" });
    await flushAsyncWork();
    expect(auth.activeSessionFor("codex")).toBe(null);
    expect(accounts.readAuthSession).not.toHaveBeenCalled();
    expect(accounts.refresh).toHaveBeenCalledTimes(1);
    expect(clearIntervalFn).toHaveBeenCalled();
    expect(auth.localError.value).toBe("");
  });

  it("does not reopen routing from a cancelled login's late status response", async () => {
    const pending = deferred();
    const session = { id: "cancelled-login", account: { id: "codex" }, status: "authenticating" };
    const accounts = { loadError: "", startAuthCommand: {}, refresh: vi.fn(),
      startAuth: vi.fn().mockResolvedValue(session), cancelAuthSession: vi.fn(),
      readAuthSession: vi.fn().mockReturnValue(pending.promise) };
    const onConnected = vi.fn();
    const auth = await mountAccountAuthSessions(accounts, {
      accountRows: [{ id: "codex" }], browserWindow: null, onConnected,
      clearIntervalFn: vi.fn(), setIntervalFn: vi.fn(() => 1)
    });
    await auth.startDeviceAuth("codex");
    const poll = auth.pollAuthSessions();
    expect(await auth.cancelSession(session)).toBe(true);
    pending.resolve({ ...session, status: "connected" });
    await poll;
    expect(onConnected).not.toHaveBeenCalled();
    expect(auth.activeSessionFor("codex")).toBe(null);
  });
});

function importAccountAuthSessions() {
  return import("../../packages/vibe64-accounts/src/client/composables/useAccountAuthSessions.js");
}

async function mountAccountAuthSessions(accounts, options = {}) {
  const { useAccountAuthSessions } = await importAccountAuthSessions();
  let authSessions = null;
  const app = testRenderer.createApp({
    setup() {
      authSessions = useAccountAuthSessions(accounts, options);
      return () => null;
    }
  });
  app.provide("jskit.realtime.runtime.client.socket", createRealtimeSocket());
  app.mount({
    children: [],
    type: "root"
  });
  mocks.mountedApps.push(app);
  return authSessions;
}

function createRealtimeSocket() {
  return {
    off: vi.fn(),
    offAny: vi.fn(),
    on(event, handler) {
      mocks.socketHandlers.push({
        event,
        handler
      });
    },
    onAny: vi.fn()
  };
}

function deferred() {
  let reject = null;
  let resolve = null;
  const promise = new Promise((promiseResolve, promiseReject) => {
    resolve = promiseResolve;
    reject = promiseReject;
  });
  return {
    promise,
    reject,
    resolve
  };
}

async function flushAsyncWork() {
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
}
