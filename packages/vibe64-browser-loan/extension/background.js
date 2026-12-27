// The extension's service worker. A loan lends the tabs of one coloured "Vibe64" tab group to a workspace: a tab is
// the AI's only while it is in that group, so a tab dragged in becomes shared and one dragged out stops being shared.
// createExtension takes the browser's APIs and the clock as arguments so the tests drive it with fakes; the bottom of
// the file wires it to the real ones only inside the browser.
import { createPermissions, webUrl } from "./permissions.js";
import {
  ALLOWED_OPS,
  cdpRefusal,
  CONFIRMATIONS,
  isAuthorizationPage,
  isSensitiveField,
  KEEPALIVE_MS,
  MAX_FRAME_BYTES,
  MESSAGE_TYPES,
  PROTOCOL_VERSION,
  READY_TIMEOUT_MS
} from "./protocol.js";

const GROUP_TITLE = "Vibe64";
const ENDED_TITLE = "Vibe64 (ended)";
const GROUP_COLOR = "purple";
const KEEPALIVE_ALARM = "vibe64-keepalive";
const END_ALARM = "vibe64-loan-end";
const LOAN_KEY = "vibe64Loan";
const DEBUGGER_VERSION = "1.3";
const SOCKET_OPEN = 1;
const BLANK = "about:blank";
// How many times a command re-checks a tab whose sites changed while the person was asked.
const SITE_ROUNDS = 5;
const PROBE_WORLD = "vibe64-field-probe";
// The object group the probes' remote objects belong to, released after each probe so none outlives it.
const PROBE_GROUP = "vibe64-field-probe";
// The close code the workspace's relay sends an extension whose protocol it no longer speaks, with its sentence.
const CLOSE_OUTDATED = 4426;
// The others it ends a pairing with: a code it does not accept, no hello in time, and a failure of its own.
const CLOSE_NOT_PAIRED = 4403;
const CLOSE_NO_HELLO = 4408;
const CLOSE_INTERNAL_ERROR = 1011;

// A refusal goes back to the workspace as { reason, message }: the reason is one of these codes, the message a
// plain sentence the AI can read.
const REFUSAL_MESSAGES = Object.freeze({
  "not-in-group": "That tab is not in the Vibe64 tab group.",
  "not-lent": "The browser is not lent.",
  "unknown-op": "That is not a browser command.",
  declined: "The person declined this action on the site.",
  "blocked-site": "This site is on the block list of the person who lent the browser.",
  "not-allowed-site": "This site is not on the allow list of the person who lent the browser.",
  cancelled: "The workspace gave up on this command."
});

// Why a pairing did not happen: the code the editor's page or the popup gets, and the popup's sentence.
const PAIRING_ERRORS = Object.freeze({
  "already-lent": "This browser is already lent or pairing. Stop that first.",
  "refused-host": "Only a Vibe64 editor's own page can pair this browser, over wss:// (ws:// only for an editor on this machine).",
  "bad-request": "The pairing code is missing.",
  declined: "You declined lending this browser.",
  "timed-out": `The workspace did not answer within ${READY_TIMEOUT_MS / 1000} seconds.`,
  "bad-ready": "The workspace's answer did not say when the loan ends.",
  closed: "The workspace closed the connection.",
  "not-accepted": "The workspace did not accept this code. A code works once, and only while the loan lasts: lend again from the Vibe64 editor.",
  "no-hello": "The workspace did not hear from the extension in time. Lend again from the Vibe64 editor.",
  "outdated-extension": "The workspace no longer speaks to this version of the extension. Download the Vibe64 browser extension again."
});

// What the page says of a form field, for isSensitiveField. Every probe runs in an isolated world the extension
// creates, where the page's own scripts cannot redefine what it reads. FOCUSED_FIELD_PROBE reads the focused element,
// following focus into open shadow roots and same-origin frames; a focused frame it cannot read into (a cross-origin
// payment field) is { unreadableFrame: true }. PAGE_FIELDS_PROBE lists every field on the page, and NODE_FIELD_PROBE,
// called on one DOM node, lists that node and every field inside it. Each lists at most 500, and returns null for more:
// fields it did not list are not known to be harmless, so the command asks.
const FIELD_INFO = "(e) => e ? { type: String(e.type || \"\"), autocomplete: String(e.getAttribute?.(\"autocomplete\") || \"\"), "
  + "name: String(e.getAttribute?.(\"name\") || \"\"), id: String(e.id || \"\") } : null";
export const FOCUSED_FIELD_PROBE = `(() => { const info = ${FIELD_INFO}; let e = document.activeElement; for (;;) { `
  + `if (e?.shadowRoot?.activeElement) { e = e.shadowRoot.activeElement; continue; } `
  + `const tag = String(e?.tagName || "").toUpperCase(); `
  + `if (tag === "IFRAME" || tag === "FRAME") { let inner = null; try { inner = e.contentDocument; } catch {} `
  + `if (!inner) return { unreadableFrame: true }; e = inner.activeElement; continue; } `
  + `break; } return info(e); })()`;
export const PAGE_FIELDS_PROBE = `(() => { const info = ${FIELD_INFO}; const found = []; let more = false; `
  + `const visit = (root) => { if (more) return; for (const e of root.querySelectorAll("input, textarea, select")) { if (found.length >= 500) { more = true; return; } found.push(info(e)); } `
  + `for (const e of root.querySelectorAll("*")) if (e.shadowRoot) visit(e.shadowRoot); `
  + `for (const frame of root.querySelectorAll("iframe, frame")) { let inner = null; try { inner = frame.contentDocument; } catch {} if (inner) visit(inner); } }; `
  + `visit(document); return more ? null : found; })()`;
export const NODE_FIELD_PROBE = `function () { const info = ${FIELD_INFO}; const found = [info(this)]; `
  + `for (const e of this.querySelectorAll?.("input, textarea, select") ?? []) { if (found.length >= 500) return null; found.push(info(e)); } `
  + `return found; }`;

// Any script can write a field's value, by ways no reading of its text can list (setRangeText, a computed property
// name, a framework's own setter), so every script a command runs counts as writing every field on the page: it asks
// whenever the page has any sensitive field.
const SCRIPT_METHODS = Object.freeze(["Runtime.evaluate", "Runtime.callFunctionOn"]);

// The CDP methods that act on a page rather than read it (scripts among them): on an authorization page, each asks first.
const ACTING_DOM_METHOD = /^DOM\.(?:set|remove|move|focus)/u;

// Which field a command types into: "focused" for the page's focused element, "page" for any field on the page (a
// script), a DOM nodeId, or null when it types nothing.
function typingTarget(command, method, params = {}) {
  if (command.op === "eval") return "page";
  if (command.op !== "cdp") return null;
  if (method === "Input.insertText" || method === "Input.imeSetComposition") return "focused";
  if (method === "Input.dispatchKeyEvent") return typeof params.text === "string" && params.text !== "" ? "focused" : null;
  if (method === "DOM.setAttributeValue") return String(params.name || "").toLowerCase() === "value" ? { nodeId: params.nodeId } : null;
  // Writing a node's attributes or its HTML can give it, or a field inside it, any value.
  if (method === "DOM.setAttributesAsText" || method === "DOM.setOuterHTML") return { nodeId: params.nodeId };
  return SCRIPT_METHODS.includes(method) ? "page" : null;
}

function actsOnPage(command, method) {
  if (command.op === "eval") return true;
  if (command.op !== "cdp") return false;
  return method.startsWith("Input.") || SCRIPT_METHODS.includes(method) || ACTING_DOM_METHOD.test(method);
}

// The clipboard stays the person's: no key command or shortcut that copies, cuts or pastes (Ctrl or Meta with C, X, V
// or Insert, Shift with Insert, or a Copy, Cut or Paste key), and no middle-button press, which pastes on Linux.
const CLIPBOARD_COMMANDS = Object.freeze(["copy", "cut", "paste", "pasteandmatchstyle"]);
const CLIPBOARD_KEYS = Object.freeze({ c: 67, x: 88, v: 86, insert: 45 });
const CLIPBOARD_KEY_NAMES = Object.freeze(["copy", "cut", "paste"]);
const MODIFIER = Object.freeze({ ctrl: 2, meta: 4, shift: 8 });
const CLIPBOARD_REFUSAL = "Copy, cut and paste, by key or by middle button, are refused: the AI's commands never act as the person's own gesture on the clipboard.";

function touchesClipboard(method, params) {
  if (method === "Input.dispatchMouseEvent" || method === "Input.emulateTouchFromMouseEvent") {
    return params.type === "mousePressed" && params.button === "middle";
  }
  if (method !== "Input.dispatchKeyEvent") return false;
  const commands = Array.isArray(params.commands) ? params.commands : [];
  if (commands.some((name) => CLIPBOARD_COMMANDS.includes(String(name).toLowerCase()))) return true;
  const key = String(params.key ?? "").toLowerCase();
  const code = String(params.code ?? "").toLowerCase().replace(/^key/u, "");
  if (CLIPBOARD_KEY_NAMES.some((name) => key === name || code === name)) return true;
  const is = (name) => key === name || code === name
    || params.windowsVirtualKeyCode === CLIPBOARD_KEYS[name] || params.nativeVirtualKeyCode === CLIPBOARD_KEYS[name];
  const modifiers = Number(params.modifiers) || 0;
  if (modifiers & (MODIFIER.ctrl | MODIFIER.meta)) return Object.keys(CLIPBOARD_KEYS).some(is);
  return Boolean(modifiers & MODIFIER.shift) && is("insert");
}

function without(params, names) {
  return Object.fromEntries(Object.entries(params).filter(([name]) => !names.includes(name)));
}

// The parameters a CDP method keeps of what the AI sends. A reload runs no script on the page it loads, and a script
// runs only in the page's main world: a context id would reach another world of the page, such as the probes' own. A
// script never runs as a user gesture (which would let it write the person's clipboard) nor with DevTools' command line
// API (whose copy() reaches the clipboard too).
const SCRIPT_PARAMS_DROPPED = Object.freeze(["userGesture", "includeCommandLineAPI"]);
const CDP_PARAMS = Object.freeze({
  "Page.reload": (params) => ({ ignoreCache: params.ignoreCache === true }),
  "Runtime.evaluate": (params) => without(params, ["contextId", "uniqueContextId", ...SCRIPT_PARAMS_DROPPED]),
  "Runtime.callFunctionOn": (params) => without(params, ["executionContextId", "uniqueContextId", ...SCRIPT_PARAMS_DROPPED]),
  "Runtime.compileScript": (params) => without(params, ["executionContextId"]),
  "Runtime.runScript": (params) => without(params, ["executionContextId"]),
  "DOM.resolveNode": (params) => without(params, ["executionContextId"])
});

function cdpParams(method, params) {
  const given = params && typeof params === "object" && !Array.isArray(params) ? params : {};
  return Object.hasOwn(CDP_PARAMS, method) ? CDP_PARAMS[method](given) : given;
}

// A promise whose failure nobody waits for (an event listener's, or a timer's), settled either way.
function quietly(promise) {
  return Promise.resolve(promise).catch(() => {});
}

function withoutHash(value) {
  try {
    const url = new URL(String(value));
    url.hash = "";
    return url.href;
  } catch {
    return "";
  }
}

// The origin a blob: address belongs to (blob:https://shop.example/…), or "".
function blobOrigin(value) {
  const text = String(value || "");
  return text.startsWith("blob:") ? webUrl(text.slice("blob:".length))?.origin ?? "" : "";
}

function fileName(item) {
  const name = String(item?.filename || "").split(/[\\/]/u).at(-1);
  if (name) return name;
  try {
    return decodeURIComponent(new URL(item?.finalUrl || item?.url || "").pathname.split("/").at(-1) || "") || "a file";
  } catch {
    return "a file";
  }
}

class CommandError extends Error {
  constructor(code, message = REFUSAL_MESSAGES[code] || code) {
    super(message);
    this.code = code;
  }
}

// An unencrypted socket is taken only to this machine (an editor served over plain HTTP on it, as in development and
// tests): it never leaves the machine. Every other workspace is reached over wss.
const LOOPBACK_HOSTS = Object.freeze(["localhost", "127.0.0.1", "[::1]"]);

function socketUrlOrNull(value) {
  try {
    const url = new URL(String(value));
    if (url.protocol === "wss:") return url;
    return url.protocol === "ws:" && LOOPBACK_HOSTS.includes(url.hostname) ? url : null;
  } catch {
    return null;
  }
}

// The editors whose pages may ask the extension to pair are the manifest's externally_connectable matches, the list
// Chrome itself checks before it delivers a page's message: the editor on this machine in the committed manifest, and
// a host's own editors added when the extension is packed (src/server/browserExtensionZip.js). Each is a match pattern,
// <scheme>://<host>/<path>, whose scheme is https, http or *, and whose host is exact or "*." and a domain. "*." stands
// for exactly one label, one workspace's editor and never a page deeper below it. Chrome's matching ignores the port,
// so the port is the extension's own rule (editorHost).
const EDITOR_PATTERN = /^(\*|https?):\/\/(\*\.)?([^/*:]+)(?::(?:\d+|\*))?\/.*$/u;
const LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/u;

function editorPatterns(matches) {
  return (Array.isArray(matches) ? matches : []).flatMap((pattern) => {
    const parsed = EDITOR_PATTERN.exec(String(pattern).toLowerCase());
    return parsed ? [{ scheme: parsed[1], anyLabel: Boolean(parsed[2]), domain: parsed[3] }] : [];
  });
}

function matchesEditor(url, { scheme, anyLabel, domain }) {
  if (scheme !== "*" && `${scheme}:` !== url.protocol) return false;
  if (!anyLabel) return url.hostname === domain;
  const suffix = `.${domain}`;
  return url.hostname.endsWith(suffix) && LABEL.test(url.hostname.slice(0, -suffix.length));
}

// The host (and port) of the editor page that sent a message, or "" when the sender is not an editor's page. An editor
// served over HTTPS is on its default port, so another port of its host never pairs; a page served over plain HTTP is
// an editor only on this machine, on any port, whatever the patterns say.
function editorHost(sender, patterns) {
  try {
    const url = new URL(sender?.origin || sender?.url || "");
    const secure = url.protocol === "https:" && url.port === "";
    const onThisMachine = url.protocol === "http:" && LOOPBACK_HOSTS.includes(url.hostname);
    if (!secure && !onThisMachine) return "";
    return patterns.some((pattern) => matchesEditor(url, pattern)) ? url.host : "";
  } catch {
    return "";
  }
}

// The workspace sends when the loan ends as an ISO date; the extension keeps it as milliseconds, or null. The
// workspace's ready says null for a loan with no end time, by its host's policy, which lasts until it is stopped.
function endsAtOf(value) {
  const endsAt = typeof value === "number" ? value : Date.parse(String(value ?? ""));
  return Number.isFinite(endsAt) ? endsAt : null;
}

function pairingRefusal(code) {
  return { ok: false, error: code, message: PAIRING_ERRORS[code] };
}

// Room in a result-part frame for its own fields around the slice.
const FRAME_ENVELOPE_BYTES = 1024;
const utf8 = new TextEncoder();

function byteLength(text) {
  return utf8.encode(text).length;
}

/**
 * What goes on the socket for a message: its JSON as one frame, or, for a result over MAX_FRAME_BYTES, ordered
 * result-part frames whose data, joined, is that JSON. A slice is cut on UTF-16 code units, never inside a surrogate
 * pair, and shortened until its frame, escapes included, fits.
 * @param {object} message
 * @returns {string[]}
 */
export function socketFrames(message) {
  const text = JSON.stringify(message);
  if (message?.type !== MESSAGE_TYPES.result || byteLength(text) <= MAX_FRAME_BYTES) return [text];
  const budget = MAX_FRAME_BYTES - FRAME_ENVELOPE_BYTES;
  const slices = [];
  for (let start = 0; start < text.length;) {
    let end = Math.min(text.length, start + budget);
    for (;;) {
      const last = text.charCodeAt(end - 1);
      if (end < text.length && end - start > 1 && last >= 0xd800 && last <= 0xdbff) end -= 1;
      const size = byteLength(JSON.stringify(text.slice(start, end)));
      if (size <= budget) break;
      end = start + Math.max(1, Math.floor(((end - start) * budget) / size));
    }
    slices.push(text.slice(start, end));
    start = end;
  }
  return slices.map((data, index) =>
    JSON.stringify({ type: MESSAGE_TYPES.resultPart, id: message.id, index, count: slices.length, data }));
}

/**
 * @param {{ chrome: any, WebSocket: any, clock?: { setTimeout: Function, clearTimeout: Function,
 *   setInterval: Function, clearInterval: Function } }} options
 */
export function createExtension({ chrome, WebSocket, clock = globalThis }) {
  const storage = chrome.storage.session;
  let loan = null;
  // The last pairing's failure, for the popup: { code, message }, or null.
  let pairingError = null;
  // Results of commands the workspace cancelled: never sent.
  const dropped = new WeakSet();
  // Letting go of earlier loans: the one a previous run of this worker stored (listen() starts that), and each loan
  // that is stopping. A pairing waits for it before it opens its socket, so that cleanup never reaches the new loan.
  let lettingGo = Promise.resolve();
  const permissions = createPermissions({ chrome, clock, onAsking: (message) => send(message) });
  const editors = editorPatterns(chrome.runtime.getManifest().externally_connectable?.matches);

  // host is the workspace's socket host, which keys the always-allowed sites; workspace and project are what the
  // workspace's ready names, for the prompts.
  function loanState(host) {
    return {
      host,
      socket: null,
      ready: false,
      ended: false,
      groupId: null,
      endsAt: null,
      project: "",
      workspace: "",
      readyTimer: null,
      keepalive: null,
      // startLoan's run once the workspace is ready, which a stop waits for.
      starting: null,
      attached: new Set(),
      attaching: new Map(),
      // tabId -> { document, contextId }: the probes' isolated world of the document the tab shows.
      worlds: new Map(),
      commands: new Map()
    };
  }

  function lentAndReady() {
    return Boolean(loan?.ready && !loan.ended);
  }

  function socketOpen() {
    return Boolean(loan?.socket && loan.socket.readyState === SOCKET_OPEN);
  }

  function send(message) {
    if (!socketOpen()) return;
    for (const frame of socketFrames(message)) loan.socket.send(frame);
  }

  function promptDetails() {
    return { project: loan?.project || "", workspace: loan?.workspace || "", workspaceHost: loan?.host || "" };
  }

  async function groupExists(groupId) {
    if (groupId === null || groupId === undefined) return false;
    try {
      await chrome.tabGroups.get(groupId);
      return true;
    } catch {
      return false;
    }
  }

  // The loan as a restarted worker finds it: its group to mark ended and its tabs to detach.
  async function saveLoan(current = loan) {
    if (!current || current.ended) return;
    await storage.set({ [LOAN_KEY]: { endsAt: current.endsAt, groupId: current.groupId, attached: [...current.attached] } });
  }

  // Puts a tab in the loan's group, making a new group when the old one is gone.
  async function groupTab(tabId) {
    if (await groupExists(loan.groupId)) {
      await chrome.tabs.group({ groupId: loan.groupId, tabIds: [tabId] });
      return;
    }
    loan.groupId = await chrome.tabs.group({ tabIds: [tabId] });
    await chrome.tabGroups.update(loan.groupId, { title: GROUP_TITLE, color: GROUP_COLOR });
    await saveLoan();
  }

  async function lentTab(tabId) {
    if (!Number.isInteger(tabId)) throw new CommandError("not-in-group");
    const tab = await chrome.tabs.get(tabId).catch(() => null);
    if (!tab || loan?.groupId === null || loan?.groupId === undefined || tab.groupId !== loan.groupId) throw new CommandError("not-in-group");
    return tab;
  }

  // A command goes on only while the browser is lent and the workspace still wants it.
  function stillWanted(command) {
    if (!lentAndReady()) throw new CommandError("not-lent");
    if (command.cancelled) throw new CommandError("cancelled");
  }

  async function attach(tabId) {
    const current = loan;
    if (current.attached.has(tabId)) return;
    if (!current.attaching.has(tabId)) {
      const attaching = chrome.debugger.attach({ tabId }, DEBUGGER_VERSION)
        .then(async () => {
          // A tab that left the group (or a loan that ended) while the debugger attached is let go at once.
          const tab = await chrome.tabs.get(tabId).catch(() => null);
          if (current.ended || !tab || tab.groupId !== current.groupId) {
            await chrome.debugger.detach({ tabId }).catch(() => {});
            throw new CommandError("not-in-group");
          }
          current.attached.add(tabId);
          await saveLoan(current);
        })
        .finally(() => current.attaching.delete(tabId));
      current.attaching.set(tabId, attaching);
    }
    await current.attaching.get(tabId);
  }

  // Lets go of one of a loan's tabs: the current loan's, or the one a stop is ending.
  async function detach(tabId, current = loan) {
    if (!current?.attached.delete(tabId)) return;
    await chrome.debugger.detach({ tabId }).catch(() => {});
    await saveLoan(current);
  }

  // Asks before the AI acts on a site: the person's answer, or the owner's lists, may refuse.
  async function permitSite(origin, command, method) {
    const verdict = await permissions.checkSite({ origin, op: command.op, method, commandId: command.id, ...promptDetails() });
    if (verdict !== "allowed") throw new CommandError(verdict, `${REFUSAL_MESSAGES[verdict] || "The site is refused."} (${origin})`);
    stillWanted(command);
  }

  // Where a command sends a tab (open, navigate, cdp Page.navigate): a web address on a site the AI may use.
  async function checkedDestination(value, command) {
    const url = webUrl(value);
    if (!url) throw new CommandError("refused-url", "Only http and https addresses open.");
    await permitSite(url.origin, command);
    return url;
  }

  // Where navigate and cdp Page.navigate send a lent tab: from any page, blank included, by where it goes.
  async function checkedNavigation(tabId, value, command) {
    await lentTab(tabId);
    const url = await checkedDestination(value, command);
    await lentTab(tabId);
    return url;
  }

  // The sites a tab shows or is loading (an address that is not a web page stands for itself); a blank tab has none.
  function tabSites(tab) {
    const addresses = [tab.url, tab.pendingUrl].filter((url) => url && url !== BLANK);
    return [...new Set(addresses.map((url) => webUrl(url)?.origin || url))].sort();
  }

  function sameSites(a, b) {
    return a.length === b.length && a.every((site, index) => site === b[index]);
  }

  // Permits the sites a lent tab shows or is loading, and reads the tab again after: a tab whose sites changed while
  // the person was asked is checked again. A page that is not a web page (a browser or file page the person dragged
  // in) is read or driven by no command but close; a blank tab takes only what blank allows.
  async function permitTab(tabId, command, { method, blank = false, anyPage = false } = {}) {
    const permitted = new Set();
    let tab = await lentTab(tabId);
    for (let round = 0; round < SITE_ROUNDS; round += 1) {
      const sites = tabSites(tab);
      if (sites.length === 0 && !blank) {
        throw new CommandError("refused-url", "The tab is blank: it takes a screenshot, navigate or close until it shows a web page.");
      }
      for (const site of sites) {
        if (permitted.has(site)) continue;
        if (webUrl(site)) await permitSite(site, command, method);
        else if (!anyPage) throw new CommandError("refused-url", "Only web pages are read or driven.");
        permitted.add(site);
      }
      const now = await lentTab(tabId);
      if (sameSites(sites, tabSites(now))) return now;
      tab = now;
    }
    throw new CommandError("refused-url", "The tab kept changing sites while the person was asked.");
  }

  async function confirmStep(kind, origin, command) {
    const details = { kind, origin, commandId: command.id, ...promptDetails() };
    if ((await permissions.confirm(details)) !== "allowed") throw new CommandError("declined", CONFIRMATIONS[kind].declined({ site: origin }));
    stillWanted(command);
  }

  function debug(tabId, method, params) {
    return chrome.debugger.sendCommand({ tabId }, method, params);
  }

  // A world of the page's main frame that shares its DOM but none of its scripts: one per document a tab shows, kept
  // for the loan (a world lives as long as its document, and the browser offers no way to release one).
  async function isolatedWorld(tabId, worlds) {
    const frame = (await debug(tabId, "Page.getFrameTree", {}))?.frameTree?.frame;
    const document = frame?.loaderId ? `${frame.id}:${frame.loaderId}` : "";
    const kept = worlds.get(tabId);
    if (document && kept?.document === document) return kept.contextId;
    const world = await debug(tabId, "Page.createIsolatedWorld", { frameId: frame?.id, worldName: PROBE_WORLD });
    if (!Number.isInteger(world?.executionContextId)) throw new Error("No isolated world.");
    if (document) worlds.set(tabId, { document, contextId: world.executionContextId });
    return world.executionContextId;
  }

  async function probeTarget(tabId, target, contextId) {
    const objectGroup = PROBE_GROUP;
    try {
      if (target === "focused" || target === "page") {
        const expression = target === "focused" ? FOCUSED_FIELD_PROBE : PAGE_FIELDS_PROBE;
        const value = (await debug(tabId, "Runtime.evaluate", { expression, contextId, objectGroup, returnByValue: true }))?.result?.value;
        if (target === "focused") return isSensitiveField(value);
        return !Array.isArray(value) || value.some(isSensitiveField);
      }
      const resolved = await debug(tabId, "DOM.resolveNode", { nodeId: target.nodeId, executionContextId: contextId, objectGroup });
      const objectId = resolved?.object?.objectId;
      // A node the isolated world cannot see is not known to be harmless.
      if (!objectId) return true;
      const probed = await debug(tabId, "Runtime.callFunctionOn",
        { objectId, functionDeclaration: NODE_FIELD_PROBE, objectGroup, returnByValue: true });
      const value = probed?.result?.value;
      return !Array.isArray(value) || value.some(isSensitiveField);
    } finally {
      await debug(tabId, "Runtime.releaseObjectGroup", { objectGroup }).catch(() => {});
    }
  }

  // Whether the field a command types into is sensitive. A probe that fails in a kept world tries once more in a new
  // one (the document may have gone); a probe that fails again counts as sensitive, so it asks.
  async function sensitiveTarget(tabId, target) {
    const worlds = loan?.worlds ?? new Map();
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        return await probeTarget(tabId, target, await isolatedWorld(tabId, worlds));
      } catch {
        worlds.delete(tabId);
      }
    }
    return true;
  }

  // The web pages a tab shows and is loading, without their hash: the page a navigation still loads is the one the
  // command may land on.
  function tabPages(tab) {
    return [...new Set([tab.url, tab.pendingUrl].filter((url) => webUrl(url)).map(withoutHash))];
  }

  // Whether a tab is loading another page than the one it shows: the field a command types into is not known yet.
  function loadingAnotherPage(tab) {
    return Boolean(webUrl(tab.pendingUrl)) && withoutHash(tab.pendingUrl) !== withoutHash(tab.url);
  }

  // Steps the person confirms even on a site they allowed: acting on an authorization page, and typing into a
  // password or payment field. Both read every page the tab shows or is loading, so a navigation still in flight (right
  // after open or navigate) is judged by where it goes; typing into a tab that is loading another page asks, as its
  // field cannot be probed yet.
  async function confirmSensitive(tab, method, params, command) {
    const pages = tabPages(tab);
    if (pages.length === 0) return;
    const authorization = pages.find((page) => isAuthorizationPage(page));
    if (authorization && actsOnPage(command, method)) await confirmStep("authorization", webUrl(authorization).origin, command);
    const target = typingTarget(command, method, params);
    if (!target) return;
    const loading = loadingAnotherPage(tab);
    const origin = webUrl(loading ? tab.pendingUrl : pages[0]).origin;
    if (loading || await sensitiveTarget(tab.id, target)) await confirmStep("sensitive-field", origin, command);
  }

  async function debuggerCommand(tabId, method, params, command, { blank = false } = {}) {
    const tab = await permitTab(tabId, command, { method: command.op === "cdp" ? method : undefined, blank });
    await attach(tabId);
    stillWanted(command);
    const given = command.op === "eval" ? command.params : params;
    await confirmSensitive(tab, method, given, command);
    // What was permitted, and confirmed, is the page the tab showed then: it must show it still as the command runs,
    // after however long the debugger took to attach or the person took to answer. A command that acts on the page or
    // types may land only on a page the tab showed or was loading then, so one that reached another page of the same
    // site (its authorization page) is never driven unconfirmed.
    const now = await lentTab(tabId);
    const confirmed = tabPages(tab);
    const landsElsewhere = (actsOnPage(command, method) || typingTarget(command, method, given))
      && tabPages(now).some((page) => !confirmed.includes(page));
    if (!sameSites(tabSites(tab), tabSites(now)) || landsElsewhere) {
      throw new CommandError("refused-url", "The tab changed pages before the command ran; send the command again.");
    }
    stillWanted(command);
    return debug(tabId, method, params);
  }

  // A download a lent tab starts. A DownloadItem names no tab, so a download is the group's when its address is what
  // a group tab shows or is loading, it is a blob of a group tab's site, or its referrer is a group tab's page (or,
  // for a referrer cut to its origin, a group tab's site). With no referrer at all, it is the group's while a group
  // tab shows a web page. Downloads from the person's other tabs are not matched.
  async function groupDownloadSite(item) {
    if (!lentAndReady() || loan.groupId === null) return "";
    const tabs = await chrome.tabs.query({ groupId: loan.groupId });
    const addresses = new Set([item.url, item.finalUrl].filter(Boolean).map(withoutHash));
    const blob = blobOrigin(item.finalUrl || item.url);
    const downloadSite = webUrl(item.finalUrl || item.url)?.origin || blob;
    const referrer = withoutHash(item.referrer);
    const referrerOrigin = referrer && referrer === `${webUrl(referrer)?.origin}/` ? webUrl(referrer).origin : "";
    let shownSite = "";
    for (const tab of tabs) {
      const pages = [tab.url, tab.pendingUrl].filter(Boolean).map(withoutHash);
      const site = webUrl(tab.url)?.origin || webUrl(tab.pendingUrl)?.origin || "";
      if (!site) continue;
      shownSite ||= site;
      const pageSites = pages.map((page) => webUrl(page)?.origin);
      if (pages.some((page) => addresses.has(page))) return downloadSite || site;
      if (blob && pageSites.includes(blob)) return blob;
      if (referrer && (pages.includes(referrer) || (referrerOrigin && pageSites.includes(referrerOrigin)))) return site;
    }
    return !referrer && shownSite ? downloadSite || shownSite : "";
  }

  // "untouched" for a download that is not the group's, else the person's answer.
  async function downloadVerdict(item) {
    const site = await groupDownloadSite(item);
    if (!site) return "untouched";
    return permissions.confirm({ kind: "download", origin: site, file: fileName(item), ...promptDetails() });
  }

  // chrome.downloads.onDeterminingFilename: while a loan is open, every download waits until the extension knows
  // whether it is the group's; the group's waits for the person, and a declined one is cancelled.
  function onDeterminingFilename(item, suggest) {
    if (!lentAndReady()) return undefined;
    downloadVerdict(item)
      .catch(() => "declined")
      .then((verdict) => (verdict === "declined" ? chrome.downloads.cancel(item.id) : suggest()))
      .catch(() => {});
    return true;
  }

  const operations = {
    async tabs() {
      if (loan.groupId === null) return [];
      const tabs = await chrome.tabs.query({ groupId: loan.groupId });
      return tabs.map((tab) => ({ tabId: tab.id, url: tab.url || "", title: tab.title || "", active: Boolean(tab.active) }));
    },
    async open({ url } = {}, command) {
      const href = await checkedDestination(url, command);
      const tab = await chrome.tabs.create({ url: href.href, active: true });
      await groupTab(tab.id);
      return { tabId: tab.id };
    },
    async navigate({ tabId, url } = {}, command) {
      const href = await checkedNavigation(tabId, url, command);
      await chrome.tabs.update(tabId, { url: href.href });
      return { tabId };
    },
    async close({ tabId } = {}, command) {
      await permitTab(tabId, command, { blank: true, anyPage: true });
      await chrome.tabs.remove(tabId);
      return { tabId };
    },
    async eval({ tabId, expression } = {}, command) {
      const evaluated = await debuggerCommand(tabId, "Runtime.evaluate", {
        expression: String(expression ?? ""),
        returnByValue: true,
        awaitPromise: true
      }, command);
      if (evaluated?.exceptionDetails) {
        throw new CommandError("eval-failed", evaluated.exceptionDetails.exception?.description || evaluated.exceptionDetails.text || "");
      }
      return evaluated?.result?.value;
    },
    async screenshot({ tabId } = {}, command) {
      const shot = await debuggerCommand(tabId, "Page.captureScreenshot", { format: "png" }, command, { blank: true });
      return { format: "png", data: shot?.data || "" };
    },
    async cdp({ tabId, method, params } = {}, command) {
      const refusal = cdpRefusal(method);
      if (refusal) throw new CommandError("refused-method", refusal);
      const sent = cdpParams(method, params);
      if (touchesClipboard(method, sent)) throw new CommandError("refused-method", CLIPBOARD_REFUSAL);
      if (method !== "Page.navigate") return debuggerCommand(tabId, method, sent, command);
      const href = await checkedNavigation(tabId, sent.url, command);
      await attach(tabId);
      stillWanted(command);
      return debug(tabId, method, { ...sent, url: href.href });
    }
  };

  async function runCommand({ id, op, params } = {}) {
    const command = { id, op, params: params || {}, cancelled: false };
    const current = loan;
    if (current && id !== undefined) current.commands.set(id, command);
    let result;
    try {
      if (!lentAndReady()) throw new CommandError("not-lent");
      if (!ALLOWED_OPS.includes(op)) throw new CommandError("unknown-op");
      const value = await operations[op](command.params, command);
      stillWanted(command);
      result = { type: MESSAGE_TYPES.result, id, ok: true, value };
    } catch (error) {
      const code = error instanceof CommandError ? error.code : "failed";
      result = { type: MESSAGE_TYPES.result, id, ok: false, error: { reason: code, message: String(error?.message || code) } };
    }
    if (current?.commands.get(id) === command) current.commands.delete(id);
    if (command.cancelled) dropped.add(result);
    return result;
  }

  // The workspace gave up on a command: it stops waiting on any prompt, and its result is never sent.
  function cancelCommand(id) {
    const command = loan?.commands.get(id);
    if (!command) return;
    command.cancelled = true;
    permissions.cancel(id);
  }

  // Makes the loan's group and starts its alarms and keepalive. A loan stopped while its group was being made starts
  // none of them: its stop waits for this (current.starting), then marks the group ended.
  async function startLoan(current, endsAt) {
    const tab = await chrome.tabs.create({ url: BLANK, active: true });
    current.groupId = await chrome.tabs.group({ tabIds: [tab.id] });
    await chrome.tabGroups.update(current.groupId, { title: GROUP_TITLE, color: GROUP_COLOR });
    if (current.ended) return;
    current.endsAt = endsAt;
    current.ready = true;
    await saveLoan(current);
    await chrome.alarms.create(KEEPALIVE_ALARM, { periodInMinutes: 0.5 });
    if (endsAt !== null) await chrome.alarms.create(END_ALARM, { when: endsAt });
    current.keepalive = clock.setInterval(() => send({ type: MESSAGE_TYPES.keepalive }), KEEPALIVE_MS);
  }

  // Everything a stop does after it tells the workspace, on the loan it ends, whatever loan a pairing begun meanwhile
  // made current.
  async function letGo(ending) {
    await ending.starting?.catch(() => {});
    clock.clearInterval(ending.keepalive);
    await Promise.all([...ending.attaching.values()].map((attaching) => attaching.catch(() => {})));
    await Promise.all([...ending.attached].map((tabId) => detach(tabId, ending)));
    try {
      ending.socket?.close();
    } catch {
      // A socket that is already closing has nothing more to close.
    }
    if (loan === ending) loan = null;
    // Each step runs even when one before it fails, so a loan that ends leaves no alarm or stored loan behind.
    await storage.remove(LOAN_KEY).catch(() => {});
    await chrome.alarms.clear(KEEPALIVE_ALARM).catch(() => {});
    await chrome.alarms.clear(END_ALARM).catch(() => {});
    if (await groupExists(ending.groupId)) await chrome.tabGroups.update(ending.groupId, { title: ENDED_TITLE }).catch(() => {});
  }

  async function stop(reason = "stopped") {
    if (!loan || loan.ended) return;
    const ending = loan;
    ending.ended = true;
    clock.clearTimeout(ending.readyTimer);
    clock.clearInterval(ending.keepalive);
    permissions.declineAll();
    permissions.setSiteLists({});
    send({ type: MESSAGE_TYPES.stop, reason });
    const done = letGo(ending);
    lettingGo = Promise.all([lettingGo, done.catch(() => {})]);
    await done;
  }

  // A pairing that did not happen ends, and the popup shows why.
  async function failPairing(current, code, message = PAIRING_ERRORS[code]) {
    if (loan !== current || current.ended || current.ready) return;
    pairingError = { code, message };
    await stop("pairing-failed");
  }

  // The socket closed: a relay that no longer speaks this extension's protocol says why, and the popup shows it.
  async function onSocketClosed(current, event) {
    if (loan !== current || current.ended) return;
    if (event?.code === CLOSE_OUTDATED) {
      const said = typeof event.reason === "string" ? event.reason.trim() : "";
      pairingError = { code: "outdated-extension", message: said || PAIRING_ERRORS["outdated-extension"] };
      await stop("outdated-extension");
    } else if (current.ready) {
      await stop("socket-closed");
    } else if (event?.code === CLOSE_NOT_PAIRED) {
      await failPairing(current, "not-accepted");
    } else if (event?.code === CLOSE_NO_HELLO) {
      await failPairing(current, "no-hello");
    } else {
      // Any other close that ends a pairing may say why in words (the workspace's own reason, as for an outdated extension).
      const said = typeof event?.reason === "string" ? event.reason.trim() : "";
      await failPairing(current, "closed", event?.code === CLOSE_INTERNAL_ERROR && said ? said : PAIRING_ERRORS.closed);
    }
  }

  async function onReady(current, message) {
    if (current.ready) return;
    // An explicit null is a loan without an end time; a missing or unreadable end refuses the pairing.
    const endsAt = endsAtOf(message.endsAt);
    if (endsAt === null && message.endsAt !== null) {
      await failPairing(current, "bad-ready");
      return;
    }
    clock.clearTimeout(current.readyTimer);
    if (typeof message.project === "string") current.project = message.project;
    if (typeof message.workspace === "string") current.workspace = message.workspace;
    // The owner's lists hold from the first command, before any later site-lists message.
    permissions.setSiteLists(message.siteLists ?? {});
    current.starting = startLoan(current, endsAt);
    await current.starting;
  }

  async function onSocketMessage(current, event) {
    if (loan !== current || current.ended) return;
    let message;
    try {
      message = JSON.parse(String(event.data));
    } catch {
      return;
    }
    if (message?.type === MESSAGE_TYPES.ready) {
      await onReady(current, message);
    } else if (message?.type === MESSAGE_TYPES.command) {
      const result = await runCommand(message);
      if (!dropped.has(result)) send(result);
    } else if (message?.type === MESSAGE_TYPES.cancel) {
      cancelCommand(message.id);
    } else if (message?.type === MESSAGE_TYPES.siteLists) {
      permissions.setSiteLists(message);
    } else if (message?.type === MESSAGE_TYPES.end) {
      await stop("ended-by-editor");
    }
  }

  // Once the person allows it, opens the workspace's socket and waits for its ready.
  async function connect(current, url, code) {
    const verdict = await permissions.confirm({ kind: "pair", origin: url.host });
    if (loan !== current || current.ended) return;
    if (verdict !== "allowed") {
      await failPairing(current, "declined");
      return;
    }
    // A restarted worker first lets go of the loan its previous run stored, and a stop of the loan before this one
    // finishes, so neither cleanup ends this one.
    await lettingGo;
    if (loan !== current || current.ended) return;
    const socket = new WebSocket(url.href);
    current.socket = socket;
    current.readyTimer = clock.setTimeout(() => quietly(failPairing(current, "timed-out")), READY_TIMEOUT_MS);
    socket.onopen = () => socket.send(JSON.stringify({ type: MESSAGE_TYPES.hello, code, version: PROTOCOL_VERSION }));
    socket.onmessage = (event) => quietly(onSocketMessage(current, event).catch(() => stop("failed")));
    socket.onerror = () => {};
    socket.onclose = (event) => quietly(onSocketClosed(current, event));
  }

  // Answers at once, { ok: true, pending: true }, and pairs in the background once the person allows it; status()
  // tells the popup how it went.
  function pair({ code }, url) {
    if (loan && !loan.ended) return pairingRefusal("already-lent");
    if (typeof code !== "string" || !code.trim()) return pairingRefusal("bad-request");
    const current = loanState(url.host);
    loan = current;
    pairingError = null;
    quietly(connect(current, url, code.trim()).catch(() => failPairing(current, "closed")));
    return { ok: true, pending: true };
  }

  // The editor's pairing button: only a page of an editor the manifest lists, and only with its own host and port, so
  // an editor on this machine pairs over ws:// and every other over wss://.
  async function onMessageExternal(message, sender) {
    if (message?.type !== MESSAGE_TYPES.pair) return { ok: false, error: "unknown-message" };
    const url = socketUrlOrNull(message.socketUrl);
    const host = editorHost(sender, editors);
    if (!url || !host || url.host !== host) return pairingRefusal("refused-host");
    return pair(message, url);
  }

  async function onMessage(message) {
    const type = message?.type;
    if (type === MESSAGE_TYPES.pair) {
      // Pasted in the popup: any wss:// workspace, or ws:// on this machine, after the same question.
      const url = socketUrlOrNull(message.socketUrl);
      return url ? pair(message, url) : pairingRefusal("refused-host");
    }
    if (type === MESSAGE_TYPES.stop) {
      await stop("stopped-by-person");
      return { ok: true };
    }
    if (type === MESSAGE_TYPES.status) return status();
    if (type === MESSAGE_TYPES.promptAnswer) return { ok: permissions.onPromptAnswer(message) };
    // An open prompt's message only wakes this worker, which keeps the prompt's answer waiting.
    if (type === MESSAGE_TYPES.promptKeepalive) return { ok: true };
    if (type === MESSAGE_TYPES.allowedSites) return { ok: true, sites: await permissions.alwaysAllowedSites() };
    if (type === MESSAGE_TYPES.removeAllowedSite) {
      return { ok: true, sites: await permissions.removeAlwaysAllowed(String(message.workspace || ""), String(message.origin || "")) };
    }
    return { ok: false, error: "unknown-message" };
  }

  // What the popup shows: whether the browser is lent, until when and how many tabs; while pairing, the host it
  // pairs with; after a pairing that failed, why.
  async function status() {
    const connected = lentAndReady() && socketOpen();
    const tabs = connected && loan.groupId !== null ? (await chrome.tabs.query({ groupId: loan.groupId })).length : 0;
    const answer = { connected, endsAt: connected ? loan.endsAt : null, tabs };
    if (loan && !loan.ready && !loan.ended) answer.pairing = loan.host;
    else if (!connected && pairingError) answer.error = pairingError;
    return answer;
  }

  async function onTabUpdated(tabId, changeInfo) {
    if (!loan || !("groupId" in (changeInfo || {}))) return;
    if (changeInfo.groupId !== loan.groupId) await detach(tabId);
  }

  async function onTabRemoved(tabId) {
    if (!lentAndReady()) return;
    loan.attached.delete(tabId);
    const left = await chrome.tabs.query({ groupId: loan.groupId });
    if (left.length === 0) await stop("group-closed");
  }

  // A debugger the browser let go of. The person pressing Cancel on Chrome's "started debugging this browser" bar
  // wants the AI out: the loan stops.
  async function onDebuggerDetached(source, reason) {
    if (Number.isInteger(source?.tabId)) loan?.attached.delete(source.tabId);
    if (reason === "canceled_by_user" && loan && !loan.ended) await stop("debugger-cancelled");
  }

  // The loan's end: the extension stops it itself, even when the workspace cannot say so; a loan without an end time
  // never ends by an alarm. The keepalive alarm only wakes the worker.
  async function onAlarm(alarm) {
    if (alarm?.name === END_ALARM && lentAndReady() && loan.endsAt !== null) await stop("expired");
  }

  // A worker that restarts has lost its socket: a loan it stored has ended, and its tabs are let go.
  // A pairing begun meanwhile waits for this (connect awaits lettingGo), so nothing stored is its own.
  async function endStaleLoan() {
    const stored = (await storage.get(LOAN_KEY))?.[LOAN_KEY];
    if (!stored || loan?.ready) return;
    await storage.remove(LOAN_KEY);
    const attached = Array.isArray(stored.attached) ? stored.attached.filter(Number.isInteger) : [];
    await Promise.all(attached.map((tabId) => chrome.debugger.detach({ tabId }).catch(() => {})));
    await chrome.alarms.clear(KEEPALIVE_ALARM);
    await chrome.alarms.clear(END_ALARM);
    if (await groupExists(stored.groupId)) await chrome.tabGroups.update(stored.groupId, { title: ENDED_TITLE }).catch(() => {});
  }

  function respond(handler) {
    return (message, sender, sendResponse) => {
      handler(message, sender).then(sendResponse, (error) => sendResponse({ ok: false, error: String(error?.message || error) }));
      return true;
    };
  }

  function listen() {
    chrome.runtime.onMessageExternal.addListener(respond(onMessageExternal));
    chrome.runtime.onMessage.addListener(respond(onMessage));
    chrome.tabs.onUpdated.addListener((tabId, changeInfo) => quietly(onTabUpdated(tabId, changeInfo)));
    chrome.tabs.onRemoved.addListener((tabId) => quietly(onTabRemoved(tabId)));
    chrome.debugger.onDetach.addListener((source, reason) => quietly(onDebuggerDetached(source, reason)));
    chrome.windows.onRemoved.addListener((windowId) => permissions.onWindowRemoved(windowId));
    chrome.downloads?.onDeterminingFilename?.addListener(onDeterminingFilename);
    chrome.alarms.onAlarm.addListener((alarm) => quietly(onAlarm(alarm)));
    lettingGo = endStaleLoan().catch(() => {});
  }

  return {
    stop,
    status,
    runCommand,
    onMessage,
    onMessageExternal,
    onTabUpdated,
    onTabRemoved,
    onDebuggerDetached,
    onDeterminingFilename,
    onWindowRemoved: (windowId) => permissions.onWindowRemoved(windowId),
    onAlarm,
    endStaleLoan,
    listen
  };
}

if (globalThis.chrome?.runtime?.id) {
  createExtension({ chrome: globalThis.chrome, WebSocket: globalThis.WebSocket }).listen();
}
