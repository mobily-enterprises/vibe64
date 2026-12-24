import { describe, expect, it } from "vitest";

import {
  VIBE64_BROWSER_TAB_ORIGIN_KEY,
  normalizeOriginId,
  vibe64BrowserTabOriginId,
  vibe64RealtimeOriginPayload,
  vibe64RealtimePayloadFromCurrentTab
} from "../../src/lib/vibe64BrowserTabOrigin.js";

describe("vibe64BrowserTabOrigin", () => {
  it("keeps one origin id per browser tab runtime", () => {
    const root = {
      crypto: {
        randomUUID: () => "origin-1"
      }
    };

    expect(vibe64BrowserTabOriginId(root)).toBe("tab:origin-1");
    root.crypto.randomUUID = () => "origin-2";
    expect(vibe64BrowserTabOriginId(root)).toBe("tab:origin-1");
    expect(root[VIBE64_BROWSER_TAB_ORIGIN_KEY]).toBe("tab:origin-1");
  });

  it("names a tab by a random UUID on a page without crypto.randomUUID (plain HTTP to another machine)", () => {
    const root = { crypto: { getRandomValues: (bytes) => globalThis.crypto.getRandomValues(bytes) } };
    expect(vibe64BrowserTabOriginId(root)).toMatch(/^tab:[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u);
  });

  it("keeps a tab's origin across its reload, but gives a duplicated tab its own", () => {
    // A browser copies a tab's sessionStorage into a duplicate (Duplicate tab, window.open), and keeps it for a reload.
    let next = 0;
    const crypto = { randomUUID: () => `origin-${++next}` };
    const storageCopy = (entries) => {
      const values = new Map(entries);
      return {
        values,
        getItem: (key) => (values.has(key) ? values.get(key) : null),
        setItem: (key, value) => values.set(key, String(value)),
        removeItem: (key) => values.delete(key)
      };
    };
    // A page: a window's events and its storage.
    const tab = (sessionStorage) => Object.assign(new EventTarget(), {
      crypto,
      sessionStorage,
      dispatch(type, { persisted = false } = {}) {
        this.dispatchEvent(Object.assign(new Event(type), { persisted }));
      }
    });

    const first = tab(storageCopy());
    expect(vibe64BrowserTabOriginId(first)).toBe("tab:origin-1");
    const duplicate = tab(storageCopy(first.sessionStorage.values));
    expect(vibe64BrowserTabOriginId(duplicate)).toBe("tab:origin-2");
    expect(vibe64RealtimePayloadFromCurrentTab({ originId: vibe64BrowserTabOriginId(duplicate) }, {
      originId: vibe64BrowserTabOriginId(first)
    })).toBe(false);

    // The page leaves (a reload): the next page of the same tab takes the id back.
    first.dispatch("pagehide", { persisted: false });
    const reloaded = tab(first.sessionStorage);
    expect(vibe64BrowserTabOriginId(reloaded)).toBe("tab:origin-1");
    expect(vibe64BrowserTabOriginId(tab(storageCopy(reloaded.sessionStorage.values)))).toBe("tab:origin-3");

    // A page kept in the back-forward cache and shown again holds its id; a duplicate made then still gets its own.
    reloaded.dispatch("pagehide", { persisted: true });
    reloaded.dispatch("pageshow", { persisted: true });
    expect(vibe64BrowserTabOriginId(reloaded)).toBe("tab:origin-1");
    expect(vibe64BrowserTabOriginId(tab(storageCopy(reloaded.sessionStorage.values)))).toBe("tab:origin-4");
  });

  it("names the tab in memory when its session storage refuses to be read or written", () => {
    const refusing = { getItem() { throw new Error("SecurityError"); }, setItem() { throw new Error("QuotaExceededError"); } };
    const root = { crypto: { randomUUID: () => "in-memory" }, sessionStorage: refusing };
    expect(vibe64BrowserTabOriginId(root)).toBe("tab:in-memory");
    expect(vibe64BrowserTabOriginId(root)).toBe("tab:in-memory");
    const blocked = { crypto: { randomUUID: () => "blocked" }, get sessionStorage() { throw new Error("SecurityError"); } };
    expect(vibe64BrowserTabOriginId(blocked)).toBe("tab:blocked");
  });

  it("adds the current tab origin to realtime-producing payloads", () => {
    const root = {
      crypto: {
        randomUUID: () => "payload-origin"
      }
    };

    expect(vibe64RealtimeOriginPayload({
      message: "hello"
    }, root)).toEqual({
      message: "hello",
      originId: "tab:payload-origin"
    });
  });

  it("detects realtime payloads emitted by the current tab", () => {
    expect(normalizeOriginId("  tab-1  ")).toBe("tab-1");
    expect(vibe64RealtimePayloadFromCurrentTab({
      originId: "tab-1"
    }, {
      originId: "tab-1"
    })).toBe(true);
    expect(vibe64RealtimePayloadFromCurrentTab({
      originId: "tab-2"
    }, {
      originId: "tab-1"
    })).toBe(false);
    expect(vibe64RealtimePayloadFromCurrentTab({}, {
      originId: "tab-1"
    })).toBe(false);
  });
});
