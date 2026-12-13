// What the extension and a Vibe64 workspace say to each other over the workspace's socket, and what the extension's
// own pages say to its service worker. Plain data with no browser access, so the editor's server imports this same
// file (src/server/browserLoanRelay.js): there is one protocol, never a copy.

export const PROTOCOL_VERSION = 1;

// The extension's IDs, which the editor's pairing button sends its message to. The first is the development ID of an
// unpacked install, fixed by manifest.json's `key` (whose private key was discarded; the store zip leaves the key
// out). The Chrome Web Store assigns its own ID at the owner's first upload, and it is added here then.
export const EXTENSION_IDS = Object.freeze(["dpimmodjlbmplcjnlbmkkkhakchfnmna"]);

export const MESSAGE_TYPES = Object.freeze({
  hello: "hello",
  // The workspace's answer to hello: { endsAt, project, workspace, siteLists }. endsAt is an ISO date, or null for a
  // loan without an end time (the host's policy lets it last until it is stopped); a ready without endsAt is refused.
  // siteLists is { allow, block, askBeforeNewSites }, as each later site-lists message is.
  ready: "ready",
  command: "command",
  // The workspace gave up on a command (it timed out or was aborted): the extension drops it.
  cancel: "cancel",
  result: "result",
  // A result over MAX_FRAME_BYTES, as ordered slices of its JSON: { type, id, index, count, data }.
  resultPart: "result-part",
  asking: "asking",
  // Sent every KEEPALIVE_MS while lent, so the browser keeps the extension's service worker running; the workspace
  // ignores it.
  keepalive: "keepalive",
  stop: "stop",
  end: "end",
  siteLists: "site-lists",
  // Inside the extension only: the popup's pairing, stop and status (the editor's page sends pair too), the site
  // prompt's answer and its keepalive (sent every KEEPALIVE_MS while it is open, so the service worker that waits for
  // the answer keeps running), and the options page's always-allowed sites.
  pair: "pair",
  status: "status",
  promptAnswer: "prompt-answer",
  promptKeepalive: "prompt-keepalive",
  allowedSites: "allowed-sites",
  removeAllowedSite: "remove-allowed-site"
});

// The largest frame the extension sends. The workspace's socket server closes a connection on any message over
// 1 MiB, so a larger result goes as result-part frames under this bound.
export const MAX_FRAME_BYTES = 768 * 1024;

export const KEEPALIVE_MS = 20_000;
// A socket that has not said ready this long after the person allowed pairing is closed.
export const READY_TIMEOUT_MS = 15_000;
// An unanswered prompt declines itself after this long, before the workspace gives up on the command (120 s).
export const PROMPT_TIMEOUT_MS = 110_000;

export const ALLOWED_OPS = Object.freeze(["tabs", "open", "navigate", "close", "eval", "screenshot", "cdp"]);

// The CDP methods a lent tab takes: "Domain.*" is every method of a domain, "Domain.prefix*" every method starting
// so, anything else one method. They read and drive the page itself; nothing reaches the person's cookies, storage,
// cache, downloads, certificates, other tabs or the browser. Page.navigate is checked like the navigate command.
export const CDP_ALLOWED = Object.freeze([
  "Input.*",
  "DOM.*",
  "DOMSnapshot.*",
  "Accessibility.*",
  "CSS.get*",
  "Runtime.evaluate",
  "Runtime.callFunctionOn",
  "Runtime.getProperties",
  "Runtime.releaseObject",
  "Page.captureScreenshot",
  "Page.getLayoutMetrics",
  "Page.reload",
  "Page.navigate",
  "Page.getFrameTree",
  "Emulation.setDeviceMetricsOverride",
  "Emulation.clearDeviceMetricsOverride"
]);

// Methods inside CDP_ALLOWED's domains that are refused all the same: setting a file input reads the person's files,
// and a drag carries the person's files or data into the page.
export const CDP_REFUSED = Object.freeze(["DOM.setFileInputFiles", "Input.dispatchDragEvent"]);

function allowedBy(rule, method) {
  return rule.endsWith("*") ? method.startsWith(rule.slice(0, -1)) : rule === method;
}

/**
 * Why a CDP method is refused, or "" when it may be sent to a lent tab.
 * @param {unknown} method
 * @returns {string}
 */
export function cdpRefusal(method) {
  if (typeof method !== "string" || !/^[A-Za-z]+\.[A-Za-z]+$/u.test(method)) return "A CDP method is named Domain.method.";
  if (!CDP_REFUSED.includes(method) && CDP_ALLOWED.some((rule) => allowedBy(rule, method))) return "";
  return `${method} is not one of the DevTools methods a lent tab takes: they read and drive its page, and never `
    + "reach the person's cookies, storage, downloads, other tabs or the browser.";
}

// The answers a site prompt takes, and those a confirmation takes; anything else declines.
export const PROMPT_ANSWERS = Object.freeze(["once", "always", "decline"]);
export const CONFIRM_ANSWERS = Object.freeze(["allow", "decline"]);

// The steps the extension confirms with the person even on a site they always allow, and lending the browser at all:
// the question its prompt asks, and the refusal's sentence when they decline.
export const CONFIRMATIONS = Object.freeze({
  pair: Object.freeze({
    question: ({ site }) => `Lend this browser to ${site}?`,
    declined: ({ site }) => `The person declined lending this browser to ${site}.`
  }),
  "sensitive-field": Object.freeze({
    question: ({ site }) => `Type into a password or payment field on ${site}?`,
    declined: ({ site }) => `The person declined typing into a password or payment field on ${site}.`
  }),
  download: Object.freeze({
    question: ({ site, file }) => `Download ${file || "a file"} from ${site}?`,
    declined: ({ site, file }) => `The person declined downloading ${file || "a file"} from ${site}.`
  }),
  authorization: Object.freeze({
    question: ({ site }) => `Act on an authorization page on ${site}?`,
    declined: ({ site }) => `The person declined acting on an authorization page on ${site}.`
  })
});

const SENSITIVE_AUTOCOMPLETE = Object.freeze(["current-password", "new-password", "one-time-code"]);
// Within a field's name or id: anywhere in it, or as a whole word of it (pinCode, sms_otp, but not shipping).
const SENSITIVE_TEXT = /card|cvv|cvc|iban|password|passcode|ccnum|security[_-]?code/iu;
const SENSITIVE_WORDS = Object.freeze(["pin", "otp", "ssn"]);

function words(value) {
  return value.replace(/([a-z])([A-Z])/gu, "$1 $2").toLowerCase().split(/[^a-z0-9]+/u);
}

/**
 * Whether a form field takes a password, a one-time code, an identity number or payment details. info is what the
 * page says of the field (its type, autocomplete, name and id), or { unreadableFrame: true } for a focused frame the
 * extension cannot read into, such as a cross-origin payment field.
 * @param {{ type?: unknown, autocomplete?: unknown, name?: unknown, id?: unknown, unreadableFrame?: unknown } | null | undefined} info
 * @returns {boolean}
 */
export function isSensitiveField(info) {
  if (!info || typeof info !== "object") return false;
  if (info.unreadableFrame === true) return true;
  const text = (value) => (typeof value === "string" ? value.trim() : "");
  if (text(info.type).toLowerCase() === "password") return true;
  // autocomplete may list several tokens ("section-pay shipping cc-number"); the field's purpose is the last.
  const purpose = text(info.autocomplete).toLowerCase().split(/\s+/u).at(-1) || "";
  if (purpose.startsWith("cc-") || SENSITIVE_AUTOCOMPLETE.includes(purpose)) return true;
  return [text(info.name), text(info.id)].some((value) =>
    SENSITIVE_TEXT.test(value) || words(value).some((word) => SENSITIVE_WORDS.includes(word)));
}

// Pages where a person grants another application access to an account: OAuth consent, sign-in for it, and device
// login. hosts, when given, must include the page's host; path is matched against its pathname, query against its
// search.
export const AUTHORIZATION_PAGES = Object.freeze([
  Object.freeze({ path: /\/oauth\/authorize(?:\/|$)/iu }),
  Object.freeze({ path: /\/oauth\/v2\/authorize(?:\/|$)/iu }),
  Object.freeze({ path: /\/oauth\/consent(?:\/|$)/iu }),
  Object.freeze({ path: /\/oauth2\/auth(?:\/|$)/iu }),
  Object.freeze({ path: /\/o\/oauth2\//iu }),
  Object.freeze({ path: /\/login\/oauth\/authorize(?:\/|$)/iu }),
  Object.freeze({ path: /\/authorize(?:\/|$)/iu, query: /[?&]response_type=/iu }),
  Object.freeze({ hosts: Object.freeze(["accounts.google.com"]), path: /\/signin\/oauth/iu }),
  Object.freeze({ hosts: Object.freeze(["login.microsoftonline.com"]), path: /\/oauth2(?:\/|$)/iu }),
  Object.freeze({ hosts: Object.freeze(["login.live.com"]), path: /^\/oauth20_authorize\.srf$/iu }),
  Object.freeze({ hosts: Object.freeze(["github.com"]), path: /^\/login\/device(?:\/|$)/iu }),
  Object.freeze({ hosts: Object.freeze(["microsoft.com", "www.microsoft.com"]), path: /^\/(?:[a-z]{2}-[a-z]{2}\/)?devicelogin(?:\/|$)/iu }),
  Object.freeze({ hosts: Object.freeze(["google.com", "www.google.com"]), path: /^\/device(?:\/|$)/iu })
]);

/**
 * Whether a web address is an authorization page.
 * @param {unknown} value
 * @returns {boolean}
 */
export function isAuthorizationPage(value) {
  let url;
  try {
    url = new URL(String(value));
  } catch {
    return false;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return false;
  const host = url.hostname.toLowerCase();
  return AUTHORIZATION_PAGES.some((page) =>
    (!page.hosts || page.hosts.includes(host)) && page.path.test(url.pathname) && (!page.query || page.query.test(url.search)));
}
