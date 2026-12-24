import { normalizeText as normalizeOriginId } from "@jskit-ai/kernel/shared/support/normalize";
import { pageRandomUUID } from "@local/vibe64-core/shared/pageRandomUUID";

const VIBE64_BROWSER_TAB_ORIGIN_KEY = "__vibe64BrowserTabOriginId";
const VIBE64_BROWSER_TAB_ORIGIN_STORAGE_KEY = "vibe64:browser-tab-origin-id";

function createBrowserTabOriginId(root = globalThis) {
  return `tab:${pageRandomUUID(root)}`;
}

function browserTabSessionStorage(root = globalThis) {
  try {
    return root?.sessionStorage || root?.window?.sessionStorage || null;
  } catch {
    return null;
  }
}

function readStoredBrowserTabOriginId(root = globalThis) {
  try {
    return normalizeOriginId(browserTabSessionStorage(root)?.getItem(VIBE64_BROWSER_TAB_ORIGIN_STORAGE_KEY));
  } catch {
    return "";
  }
}

function writeStoredBrowserTabOriginId(root = globalThis, originId = "") {
  try {
    const storage = browserTabSessionStorage(root);
    if (originId) storage?.setItem(VIBE64_BROWSER_TAB_ORIGIN_STORAGE_KEY, originId);
    else storage?.removeItem(VIBE64_BROWSER_TAB_ORIGIN_STORAGE_KEY);
  } catch {
    // Session storage is a convenience for reload stability; the in-memory id remains authoritative for this tab runtime.
  }
}

/**
 * Hands the id to the tab's next page only while this one is leaving. A browser copies sessionStorage into a
 * duplicated tab (Duplicate tab, window.open), so an id left there while the page runs would name two tabs at once.
 */
function handOriginIdToNextPage(root, originId) {
  // Only a browser page (a window: an EventTarget with session storage) has a next page to hand the id to; Node's
  // global object may have session storage but is no page.
  if (!(root instanceof EventTarget) || !browserTabSessionStorage(root)) return;
  // Shown again (from the back-forward cache): the page runs on with its id, so it takes it back until it next leaves.
  const takeBack = () => {
    writeStoredBrowserTabOriginId(root, "");
    handOriginIdToNextPage(root, originId);
  };
  const handOn = () => {
    writeStoredBrowserTabOriginId(root, originId);
    root.addEventListener("pageshow", takeBack, { once: true });
  };
  root.addEventListener("pagehide", handOn, { once: true });
}

function vibe64BrowserTabOriginId(root = globalThis) {
  const existing = normalizeOriginId(root?.[VIBE64_BROWSER_TAB_ORIGIN_KEY]);
  if (existing) {
    return existing;
  }
  // A reload of this tab takes the id its previous page handed on, and claims it.
  const nextOriginId = readStoredBrowserTabOriginId(root) || createBrowserTabOriginId(root);
  writeStoredBrowserTabOriginId(root, "");
  handOriginIdToNextPage(root, nextOriginId);
  try {
    Object.defineProperty(root, VIBE64_BROWSER_TAB_ORIGIN_KEY, {
      configurable: false,
      enumerable: false,
      value: nextOriginId,
      writable: false
    });
  } catch {
    root[VIBE64_BROWSER_TAB_ORIGIN_KEY] = nextOriginId;
  }
  return nextOriginId;
}

function vibe64RealtimeOriginPayload(fields = {}, root = globalThis) {
  return {
    ...(fields && typeof fields === "object" && !Array.isArray(fields) ? fields : {}),
    originId: vibe64BrowserTabOriginId(root)
  };
}

function vibe64RealtimePayloadFromCurrentTab(payload, {
  originId = vibe64BrowserTabOriginId()
} = {}) {
  const payloadOriginId = normalizeOriginId(payload.originId);
  const currentOriginId = normalizeOriginId(originId);
  return Boolean(payloadOriginId && currentOriginId && payloadOriginId === currentOriginId);
}

export {
  VIBE64_BROWSER_TAB_ORIGIN_KEY,
  VIBE64_BROWSER_TAB_ORIGIN_STORAGE_KEY,
  browserTabSessionStorage,
  normalizeOriginId,
  vibe64BrowserTabOriginId,
  vibe64RealtimeOriginPayload,
  vibe64RealtimePayloadFromCurrentTab
};
