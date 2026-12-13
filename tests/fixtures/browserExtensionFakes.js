// Fakes of the browser's APIs, of the workspace's socket and of the clock, for the browser extension's tests. The
// fake Chrome's chrome.storage.local starts with the always-allowed sites a test passes, for the paired workspace, so
// a test about something else acts on those sites without a prompt. The fake page answers the extension's field probes
// only in the isolated world the extension creates, as a page that redefines its own globals cannot reach them there:
// page.focused (the focused element), page.nodes (DOM nodeId -> field) and page.fields (every field on the page,
// besides those two); page.loaderId names the document the main frame shows, which a navigation changes. Fake
// downloads record what the extension cancels. control makes the debugger slow or failing: control.hold.attach (or
// .detach), a promise, holds each attach (or detach) until it settles, and control.fail.attach, an error, fails each
// attach. listeners holds what the extension registered, by event name. Its manifest is the committed one, whose
// externally_connectable matches list the editor on this machine, with a host's editors added as a pack adds them
// (EDITOR_ORIGIN, or the matches a test passes).
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

import * as background from "../../packages/vibe64-browser-loan/extension/background.js";

const { createExtension, FOCUSED_FIELD_PROBE, NODE_FIELD_PROBE, PAGE_FIELDS_PROBE } = background;

export const MANIFEST = JSON.parse(readFileSync(new URL("../../packages/vibe64-browser-loan/extension/manifest.json", import.meta.url), "utf8"));
// A host's editors, one per workspace: <workspace>.example.studio.
export const EDITOR_ORIGIN = "https://*.example.studio/*";
export const WORKSPACE_HOST = "acme.example.studio";
export const WORKSPACE = `https://${WORKSPACE_HOST}`;
export const SOCKET_URL = `wss://${WORKSPACE_HOST}/api/vibe64/browser-loan/socket`;
// The workspace sends when the loan ends as an ISO date; the extension keeps it as this many milliseconds.
export const ENDS_AT_ISO = "2027-01-15T08:00:00.000Z";
export const ENDS_AT = Date.parse(ENDS_AT_ISO);
const EXTENSION_ORIGIN = "chrome-extension://vibe64/";
const ISOLATED_CONTEXT = 77;

export class FakeWebSocket {
  static sockets = [];

  constructor(url) {
    this.url = url;
    this.readyState = 0;
    this.sent = [];
    this.closed = false;
    FakeWebSocket.sockets.push(this);
  }

  send(data) {
    this.sent.push(JSON.parse(data));
  }

  close() {
    this.closed = true;
    this.readyState = 3;
    this.onclose?.({});
  }

  // The workspace closes the socket with a close code and reason.
  serverClose(code, reason = "") {
    this.closed = true;
    this.readyState = 3;
    this.onclose?.({ code, reason });
  }

  open() {
    this.readyState = 1;
    this.onopen?.({});
  }

  receive(message) {
    return this.onmessage({ data: JSON.stringify(message) });
  }
}

/** A clock whose timers fire only when a test advances it. */
export function fakeClock() {
  let now = 0;
  let nextId = 1;
  const timers = new Map();
  const add = (fn, ms, every) => {
    const id = nextId++;
    timers.set(id, { at: now + Math.max(0, Number(ms) || 0), fn, every });
    return id;
  };
  return {
    setTimeout: (fn, ms) => add(fn, ms, 0),
    clearTimeout: (id) => timers.delete(id),
    setInterval: (fn, ms) => add(fn, ms, Math.max(1, Number(ms) || 0)),
    clearInterval: (id) => timers.delete(id),
    pending: () => timers.size,
    // Runs every timer due within ms, in order, and lets what each one started settle.
    async advance(ms) {
      const until = now + ms;
      for (;;) {
        const due = [...timers].filter(([, timer]) => timer.at <= until).sort(([, a], [, b]) => a.at - b.at)[0];
        if (!due) break;
        const [id, timer] = due;
        now = timer.at;
        if (timer.every) timer.at += timer.every;
        else timers.delete(id);
        timer.fn();
        await flush();
      }
      now = until;
    }
  };
}

/** A promise and the function that settles it. */
export function deferred() {
  let resolve;
  const promise = new Promise((settle) => {
    resolve = settle;
  });
  return { promise, resolve };
}

/** Lets every pending promise and immediate settle. */
export function flush() {
  return new Promise((resolve) => setImmediate(resolve));
}

export function fakeChrome({ allowed, alwaysAllowed, matches = [...MANIFEST.externally_connectable.matches, EDITOR_ORIGIN] } = {}) {
  const tabs = new Map();
  const groups = new Map();
  const calls = { attach: [], detach: [], sendCommand: [], alarms: [], windows: [], removedWindows: [], cancelledDownloads: [] };
  const page = { focused: null, nodes: {}, fields: [], loaderId: "loader-1" };
  const control = { hold: {}, fail: {} };
  const listeners = {};
  const stored = {};
  const local = {};
  if (allowed) local.alwaysAllowed = { [WORKSPACE_HOST]: [...allowed] };
  if (alwaysAllowed) local.alwaysAllowed = structuredClone(alwaysAllowed);
  let nextWindow = 500;
  const windowWaiters = [];
  // Resolves with the next window the extension opens, once the extension has taken the window's id.
  const windowOpened = () => new Promise((resolve) => windowWaiters.push(resolve));
  let nextTab = 1;
  let nextGroup = 100;
  const event = (name) => ({
    addListener(listener) {
      (listeners[name] ||= []).push(listener);
    }
  });
  const dropEmptyGroups = () => {
    for (const id of groups.keys()) if (![...tabs.values()].some((tab) => tab.groupId === id)) groups.delete(id);
  };
  const manifest = { ...MANIFEST, externally_connectable: { matches } };
  const pageFields = () => [page.focused, ...Object.values(page.nodes), ...page.fields].filter(Boolean);

  const chrome = {
    runtime: {
      getManifest: () => structuredClone(manifest),
      getURL: (file) => `${EXTENSION_ORIGIN}${file}`,
      onMessage: event("runtime.onMessage"),
      onMessageExternal: event("runtime.onMessageExternal")
    },
    windows: {
      async create(properties) {
        const window = { id: nextWindow++, ...properties };
        calls.windows.push(window);
        const waiters = windowWaiters.splice(0);
        setImmediate(() => waiters.forEach((resolve) => resolve(window)));
        return { ...window };
      },
      async remove(windowId) {
        calls.removedWindows.push(windowId);
      },
      onRemoved: event("windows.onRemoved")
    },
    storage: {
      local: {
        async get(key) {
          return key in local ? { [key]: structuredClone(local[key]) } : {};
        },
        async set(values) {
          Object.assign(local, structuredClone(values));
        },
        async remove(key) {
          delete local[key];
        }
      },
      session: {
        async get(key) {
          return key in stored ? { [key]: structuredClone(stored[key]) } : {};
        },
        async set(values) {
          Object.assign(stored, structuredClone(values));
        },
        async remove(key) {
          delete stored[key];
        }
      }
    },
    alarms: {
      async create(name, info) {
        calls.alarms.push(["create", name, info]);
      },
      async clear(name) {
        calls.alarms.push(["clear", name]);
      },
      onAlarm: event("alarms.onAlarm")
    },
    tabs: {
      // As in Chrome, a new tab has not committed its address yet: it is the tab's pendingUrl, and its url is "".
      async create({ url, active }) {
        const tab = { id: nextTab++, url, title: "", active, groupId: -1 };
        tabs.set(tab.id, tab);
        return { ...tab, url: "", pendingUrl: url };
      },
      async get(tabId) {
        if (!tabs.has(tabId)) throw new Error(`No tab with id: ${tabId}`);
        return { ...tabs.get(tabId) };
      },
      async query({ groupId }) {
        return [...tabs.values()].filter((tab) => tab.groupId === groupId).map((tab) => ({ ...tab }));
      },
      // As in Chrome, a tab sent elsewhere keeps its address until the new page commits: the new one is its pendingUrl.
      async update(tabId, { url, ...properties }) {
        const tab = tabs.get(tabId);
        Object.assign(tab, properties);
        if (url !== undefined) tab.pendingUrl = url;
      },
      async remove(tabId) {
        tabs.delete(tabId);
        dropEmptyGroups();
      },
      async group({ groupId, tabIds }) {
        const id = groupId ?? nextGroup++;
        if (groupId === undefined) groups.set(id, { id, title: "", color: "grey" });
        else if (!groups.has(id)) throw new Error(`No group with id: ${id}`);
        for (const tabId of tabIds) tabs.get(tabId).groupId = id;
        dropEmptyGroups();
        return id;
      },
      onUpdated: event("tabs.onUpdated"),
      onRemoved: event("tabs.onRemoved")
    },
    tabGroups: {
      async get(groupId) {
        if (!groups.has(groupId)) throw new Error(`No group with id: ${groupId}`);
        return { ...groups.get(groupId) };
      },
      async update(groupId, properties) {
        if (!groups.has(groupId)) throw new Error(`No group with id: ${groupId}`);
        Object.assign(groups.get(groupId), properties);
      }
    },
    debugger: {
      async attach(target, version) {
        calls.attach.push([target, version]);
        await control.hold.attach;
        if (control.fail.attach) throw control.fail.attach;
      },
      async detach(target) {
        calls.detach.push(target);
        await control.hold.detach;
      },
      async sendCommand(target, method, params) {
        calls.sendCommand.push([target, method, params]);
        const isolated = params?.contextId === ISOLATED_CONTEXT;
        if (method === "Page.getFrameTree") return { frameTree: { frame: { id: "main-frame", loaderId: page.loaderId } } };
        if (method === "Page.createIsolatedWorld") {
          assert.equal(params.frameId, "main-frame");
          return { executionContextId: ISOLATED_CONTEXT };
        }
        if (method === "Runtime.evaluate" && isolated && params.expression === FOCUSED_FIELD_PROBE) return { result: { type: "object", value: page.focused } };
        if (method === "Runtime.evaluate" && isolated && params.expression === PAGE_FIELDS_PROBE) return { result: { type: "object", value: pageFields() } };
        if (method === "DOM.resolveNode") {
          if (!(params.nodeId in page.nodes)) throw new Error("Could not find node with given id");
          const world = params.executionContextId === ISOLATED_CONTEXT ? "node" : "main";
          return { object: { type: "object", objectId: `${world}:${params.nodeId}` } };
        }
        if (method === "Runtime.callFunctionOn" && params?.functionDeclaration === NODE_FIELD_PROBE) {
          const [world, nodeId] = String(params.objectId).split(":");
          // The probe reads the node and the fields inside it: page.nodes[nodeId] is one field, or that list.
          return { result: { type: "object", value: world === "node" ? [page.nodes[nodeId] ?? []].flat() : null } };
        }
        if (method === "Runtime.evaluate") return { result: { type: "number", value: 42 } };
        if (method === "Page.captureScreenshot") return { data: "iVBORw0KGgo=" };
        return { echoed: method };
      },
      onDetach: event("debugger.onDetach")
    },
    downloads: {
      async cancel(downloadId) {
        calls.cancelledDownloads.push(downloadId);
      },
      onDeterminingFilename: event("downloads.onDeterminingFilename")
    }
  };
  return { chrome, tabs, groups, calls, stored, local, page, control, listeners, windowOpened };
}

export function setup(options) {
  FakeWebSocket.sockets = [];
  const fake = fakeChrome(options);
  const clock = fakeClock();
  return { ...fake, clock, extension: createExtension({ chrome: fake.chrome, WebSocket: FakeWebSocket, clock }) };
}

/** What a prompt window's page is asked: its query, as an object. */
export function promptOf(window) {
  return Object.fromEntries(new URL(window.url, EXTENSION_ORIGIN).searchParams);
}

/** The person's answer to a prompt window, as its page posts it. */
export function answer(context, window, reply) {
  return context.extension.onMessage({ type: "prompt-answer", promptId: promptOf(window).id, answer: reply }, {});
}

/** Starts a command and waits for the prompt it opens. */
export async function asking(context, command) {
  const opened = context.windowOpened();
  const running = context.extension.runCommand(command);
  return { running, window: await opened };
}

/**
 * Sends a pairing request (from the editor's page unless sender is null, then pasted in the popup) and waits for the
 * pairing prompt it opens: { response, window }, window null when none opened.
 */
export async function requestPairing(context, { socketUrl = SOCKET_URL, code = "c0de", sender = { origin: WORKSPACE } } = {}) {
  const message = { type: "pair", socketUrl, code };
  const response = sender ? await context.extension.onMessageExternal(message, sender) : await context.extension.onMessage(message, {});
  await flush();
  return { response, window: context.calls.windows.at(-1) ?? null };
}

/**
 * Pairs as the person allows it and the workspace answers ready, ending at ENDS_AT_ISO unless options.endsAt says
 * otherwise (null: a loan without an end time); the pairing's prompt leaves no trace in calls.
 */
export async function lent(options) {
  const context = setup(options);
  const { response, window } = await requestPairing(context);
  assert.ok(window, "the pairing prompt opened");
  await answer(context, window, "allow");
  await flush();
  const [socket] = FakeWebSocket.sockets;
  assert.ok(socket, "the socket opened once the person allowed");
  socket.open();
  await socket.receive({
    type: "ready",
    endsAt: options?.endsAt === undefined ? ENDS_AT_ISO : options.endsAt,
    ...(options?.project ? { project: options.project } : {}),
    ...(options?.workspace ? { workspace: options.workspace } : {}),
    ...(options?.siteLists ? { siteLists: options.siteLists } : {})
  });
  context.calls.windows.splice(0);
  context.calls.removedWindows.splice(0);
  const groupId = context.stored.vibe64Loan.groupId;
  return { ...context, socket, response, groupId, firstTab: [...context.tabs.keys()][0] };
}

/**
 * The prompt page's browser, for startPrompt: its buttons and texts by id (a disabled button takes no click, as in a
 * browser), its window (focus and blur, close) and chrome.runtime.sendMessage, which records each message and answers
 * with reply(message).
 */
export function fakePromptPage(search, { reply = async () => ({ ok: true }) } = {}) {
  const sent = [];
  const elements = new Map();
  const element = (id) => {
    if (!elements.has(id)) {
      const clicks = [];
      elements.set(id, {
        id,
        hidden: false,
        disabled: false,
        textContent: "",
        addEventListener(type, listener) {
          if (type === "click") clicks.push(listener);
        },
        click() {
          return Promise.all(this.disabled ? [] : clicks.map((listener) => listener()));
        }
      });
    }
    return elements.get(id);
  };
  const windowListeners = {};
  const window = {
    location: { search },
    closed: false,
    close() {
      this.closed = true;
    },
    addEventListener(type, listener) {
      (windowListeners[type] ||= []).push(listener);
    },
    dispatch(type) {
      for (const listener of windowListeners[type] || []) listener();
    }
  };
  const document = { title: "", getElementById: element };
  const chrome = {
    runtime: {
      async sendMessage(message) {
        sent.push(message);
        return reply(message);
      }
    }
  };
  return { chrome, window, document, element, sent };
}
