// Preview proxy headers: what is forwarded to the app and back, the Preview access token, its cookie and
// query parameter, and the origins and redirects the browser sees.

import crypto from "node:crypto";
import { withoutWideningCookieDomain } from "@local/vibe64-core/server/cookieDomainGuard";
import { isLoopbackAddress } from "@local/vibe64-core/server/localStudioRequest";
import { USAGE_RECORDING_INTERACTION_HEADER, USAGE_RECORDING_REQUEST_HEADER } from "@local/vibe64-usage-recording/shared/contract";
import { PREVIEW_PROXY_TOKEN_QUERY_PARAM } from "../shared/launchPreviewProtocol.js";
import { PREVIEW_CHECK_HEADER } from "./launchPreviewWaitingPage.js";

const HTML_CONTENT_TYPE_PATTERN = /\btext\/html\b/iu;

const PREVIEW_PROXY_TOKEN_COOKIE = PREVIEW_PROXY_TOKEN_QUERY_PARAM;
// The held session a browser page of the Preview is (launchPreviewAccess.js): the id the Preview holds that
// page's app cookies under, kept beside its access cookie with the same attributes.
const PREVIEW_HELD_SESSION_COOKIE = "vibe64_preview_session";
const PREVIEW_HELD_SESSION_PATTERN = /^[A-Za-z0-9_-]{43}$/u;

const VIBE64_LAUNCH_ALIAS_PATTERN = /^vibe64-launch-[a-f0-9]{12}$/u;

function normalizePreviewTargetHref(value = "") {
  const text = String(value || "").trim();
  if (!text) {
    throw new Error("Launch preview target URL is missing.");
  }
  const url = new URL(text);
  if (!["http:", "https:"].includes(url.protocol)) {
    throw new Error("Launch preview target URL must use HTTP.");
  }
  if (!isLoopbackAddress(url.hostname) && !VIBE64_LAUNCH_ALIAS_PATTERN.test(url.hostname)) {
    throw new Error("Launch preview target URL must be loopback.");
  }
  return url;
}

/**
 * The proxy alone names recorded requests: a client's own recording headers
 * never reach the application.
 */
function stripUsageRecordingHeaders(headers) {
  delete headers[USAGE_RECORDING_REQUEST_HEADER];
  delete headers[USAGE_RECORDING_INTERACTION_HEADER];
  return headers;
}

function proxyRequestHeaders(headers, targetUrl, options = {}) {
  const {
    clientAddress = "",
    freshDocument = false,
    heldCookies = null,
    method = "GET",
    proxyOrigin = "",
    targetHost = "",
    usageRequestId = ""
  } = options;
  const nextHeaders = stripUsageRecordingHeaders({ ...headers });
  if (usageRequestId) {
    nextHeaders[USAGE_RECORDING_REQUEST_HEADER] = usageRequestId;
  }
  delete nextHeaders["accept-encoding"];
  delete nextHeaders.connection;
  delete nextHeaders.host;
  delete nextHeaders.upgrade;
  if (freshDocument) {
    delete nextHeaders["if-modified-since"];
    delete nextHeaders["if-none-match"];
  }
  const cookie = appCookieHeader(nextHeaders, { heldCookies, method, proxyOrigin, requestPath: targetUrl.pathname });
  if (cookie) {
    nextHeaders.cookie = cookie;
  } else {
    delete nextHeaders.cookie;
  }
  nextHeaders["accept-encoding"] = "identity";
  nextHeaders.host = targetHost || targetUrl.host;
  forwardedHeaders(nextHeaders, proxyOrigin, clientAddress);
  remapPreviewOrigin(nextHeaders, proxyOrigin);
  return nextHeaders;
}

function proxyUpgradeHeaders(headers, targetUrl, options = {}) {
  const {
    clientAddress = "",
    heldCookies = null,
    proxyOrigin = "",
    targetHost = ""
  } = options;
  const nextHeaders = stripUsageRecordingHeaders({ ...headers });
  const cookie = appCookieHeader(nextHeaders, { heldCookies, proxyOrigin, requestPath: targetUrl.pathname });
  if (cookie) {
    nextHeaders.cookie = cookie;
  } else {
    delete nextHeaders.cookie;
  }
  nextHeaders.host = targetHost || targetUrl.host;
  forwardedHeaders(nextHeaders, proxyOrigin, clientAddress);
  remapPreviewOrigin(nextHeaders, proxyOrigin);
  return nextHeaders;
}

function forwardedHeaders(headers, browserOrigin, clientAddress = "") {
  // Host addresses the loopback app. Proxy-aware apps build absolute URLs and
  // secure cookies from these, so only the proxy's own origin supplies them.
  // X-Forwarded-For names the proxy's own TCP peer, never a value that peer
  // sent. A private Unix-socket listener is reached only through the host's
  // ingress, so its X-Forwarded-For chain is kept.
  for (const name of Object.keys(headers)) {
    if (name === "forwarded" || (name.startsWith("x-forwarded-") && name !== "x-forwarded-for")) {
      delete headers[name];
    }
  }
  if (clientAddress) {
    headers["x-forwarded-for"] = clientAddress;
  }
  if (!browserOrigin) {
    return;
  }
  const url = new URL(browserOrigin);
  headers["x-forwarded-host"] = url.host;
  headers["x-forwarded-proto"] = url.protocol.slice(0, -1);
  headers["x-forwarded-port"] = url.port || (url.protocol === "https:" ? "443" : "80");
}

function presentsOnLoopbackOrigin(headers, proxyOrigin) {
  return Boolean(proxyOrigin) && headers?.origin === proxyOrigin;
}

function remapPreviewOrigin(headers, proxyOrigin) {
  // Host addresses the loopback app. Translate only this preview's own browser
  // origin to match it; foreign and opaque origins must still fail app checks.
  // The forwarded host and port go too, so an app that trusts them compares
  // the same loopback origin; only the browser-facing scheme is kept.
  if (presentsOnLoopbackOrigin(headers, proxyOrigin)) {
    const protocol = new URL(proxyOrigin).protocol;
    headers.origin = new URL(`${protocol}//${headers.host}`).origin;
    delete headers["x-forwarded-host"];
    delete headers["x-forwarded-port"];
  }
}

function parseCookies(header = "") {
  const cookies = {};
  for (const part of String(header || "").split(";")) {
    const separatorIndex = part.indexOf("=");
    if (separatorIndex < 0) {
      continue;
    }
    const name = part.slice(0, separatorIndex).trim();
    if (!name) {
      continue;
    }
    try {
      cookies[name] = decodeURIComponent(part.slice(separatorIndex + 1).trim());
    } catch {
      cookies[name] = part.slice(separatorIndex + 1).trim();
    }
  }
  return cookies;
}

/**
 * A token belongs to one session's Preview at one public origin. The app run
 * behind it, its terminal and loopback port, changes on every restart and so
 * is no part of the token's scope.
 */
function previewTokenScopeMaterial({
  projectScope = "",
  publicOrigin = "",
  sessionId = ""
} = {}) {
  return JSON.stringify([
    String(projectScope || "").trim(),
    String(sessionId || "").trim(),
    String(publicOrigin || "").trim()
  ]);
}

function previewTokenHash(token = "", scope = {}) {
  return crypto
    .createHash("sha256")
    .update(String(token || ""))
    .update("\0")
    .update(previewTokenScopeMaterial(scope))
    .digest("hex");
}

function previewRequestToken(request, requestUrl, options = {}) {
  const {
    proxyOrigin = ""
  } = options;
  const cookies = parseCookies(request.headers?.cookie || "");
  return requestUrl.searchParams.get(PREVIEW_PROXY_TOKEN_QUERY_PARAM) ||
    cookies[previewTokenCookieName(proxyOrigin)] ||
    "";
}

function previewRequestTokenDiagnostics(request, requestUrl, options = {}) {
  const {
    proxyOrigin = ""
  } = options;
  const cookieName = previewTokenCookieName(proxyOrigin);
  const cookies = parseCookies(request.headers?.cookie || "");
  return {
    cookieName,
    hasCookieToken: Boolean(cookies[cookieName]),
    hasQueryToken: requestUrl.searchParams.has(PREVIEW_PROXY_TOKEN_QUERY_PARAM)
  };
}

/**
 * HTTPS Preview gates use a __Host- cookie: Secure, Path=/ and no Domain, so a
 * sibling host under the same parent domain cannot set or replace it.
 */
function previewCookieName(baseName, proxyOrigin = "") {
  try {
    const url = new URL(proxyOrigin);
    const https = url.protocol === "https:";
    const suffix = url.port || (https ? "443" : "80");
    return `${https ? "__Host-" : ""}${baseName}_${suffix}`;
  } catch {
    return baseName;
  }
}

function previewTokenCookieName(proxyOrigin = "") {
  return previewCookieName(PREVIEW_PROXY_TOKEN_COOKIE, proxyOrigin);
}

// The base names of the cookies the Preview keeps for itself: its access cookie and its held session cookie.
const PREVIEW_OWN_COOKIES = Object.freeze([PREVIEW_PROXY_TOKEN_COOKIE, PREVIEW_HELD_SESSION_COOKIE]);

/**
 * Whether `name` is one of the Preview's own cookies on any Preview origin (previewCookieName): a base name, alone or
 * with a port, with or without a cookie prefix (`__Host-`, `__Secure-`, which a browser reads in any case).
 */
function isPreviewOwnCookieName(name = "") {
  const base = String(name || "").replace(/^__(?:host|secure)-/iu, "");
  return PREVIEW_OWN_COOKIES.some((own) => base === own || base.startsWith(`${own}_`));
}

/** The held session a request's page is, from its cookie, or "" for none. */
function previewRequestHeldSession(request, options = {}) {
  const value = parseCookies(request.headers?.cookie || "")[previewCookieName(PREVIEW_HELD_SESSION_COOKIE, options.proxyOrigin)];
  return PREVIEW_HELD_SESSION_PATTERN.test(String(value || "")) ? value : "";
}

/**
 * An HTTPS Preview is on another site than the editor that frames it (a host
 * gives Previews a domain of their own), so its cookies are third-party ones
 * in the editor's Preview pane: SameSite=None lets the pane send them, and
 * Partitioned keeps them to the site of the page that frames the Preview, so a
 * browser that blocks third-party cookies still keeps them there. A page of
 * another site that frames the Preview gets a partition of its own, with no
 * token cookie and so no application page; a Preview opened in its own tab is
 * its own site's page and gets its token from its address, as the pane does.
 */
const CROSS_SITE_COOKIE_ATTRIBUTES = Object.freeze(["Secure", "SameSite=None", "Partitioned"]);

function previewTokenCookie(token = "", options = {}) {
  return previewOwnCookie(PREVIEW_PROXY_TOKEN_COOKIE, token, options);
}

/** The cookie that keeps a browser page's held session (launchPreviewAccess.js), made as the access cookie is. */
function previewHeldSessionCookie(heldSession = "", options = {}) {
  return previewOwnCookie(PREVIEW_HELD_SESSION_COOKIE, heldSession, options);
}

function previewOwnCookie(baseName, value = "", options = {}) {
  const {
    proxyOrigin = ""
  } = options;
  // An HTTP Preview runs on this computer beside its editor, on the editor's
  // own loopback name (vibe64LaunchPreviewDestination's sameSiteLoopbackPreviewUrl),
  // so it is same-site with it and Lax suffices; a browser need not keep a
  // Secure cookie there.
  const policy = previewOriginUsesHttps(proxyOrigin)
    ? `HttpOnly; ${CROSS_SITE_COOKIE_ATTRIBUTES.join("; ")}`
    : "SameSite=Lax; HttpOnly";
  return `${previewCookieName(baseName, proxyOrigin)}=${encodeURIComponent(String(value || ""))}; Path=/; ${policy}`;
}

/**
 * One app cookie as an HTTPS Preview's browser gets it: the app's own
 * SameSite, Secure and Partitioned give way to the Preview's cross-site ones
 * (CROSS_SITE_COOKIE_ATTRIBUTES), so signing in to the app inside the pane
 * keeps working; every other attribute is the app's.
 * @param {string} header
 */
function crossSiteSetCookie(header = "") {
  const [pair = "", ...attributes] = String(header || "").split(";");
  const kept = attributes.filter((part) => !["partitioned", "samesite", "secure"].includes(cookiePairName(part).toLowerCase()));
  return [pair, ...kept, ...CROSS_SITE_COOKIE_ATTRIBUTES.map((attribute) => ` ${attribute}`)].join(";");
}

/**
 * The app's Set-Cookie headers as the browser gets them from its Preview: no
 * Domain attribute shares a cookie beyond the Preview's own host (each one
 * taken off is reported, so a project that tries it shows in the log); a
 * cookie the Preview holds for the page (`holdCookie`, its HttpOnly ones) is
 * kept from the browser; and an HTTPS Preview's other cookies are cross-site
 * ones (crossSiteSetCookie). Every caller passes `reportWidenedCookieDomain`, so no answer of the Preview takes a
 * Domain off unseen.
 * @param {string | string[] | undefined} value one header, a list of them, or none
 * @param {{ holdCookie?: (header: string) => boolean, proxyOrigin?: string, reportWidenedCookieDomain: (widened: { cookie: string, domain: string, host: string }) => void }} options
 * @returns {string[] | undefined}
 */
function previewSetCookies(value, options) {
  const {
    holdCookie = holdNoCookie,
    proxyOrigin = "",
    reportWidenedCookieDomain
  } = options;
  if (typeof reportWidenedCookieDomain !== "function") {
    throw new TypeError("previewSetCookies needs reportWidenedCookieDomain: a Domain it takes off is always reported.");
  }
  if (value === undefined) {
    return value;
  }
  const host = previewOriginHost(proxyOrigin);
  const https = previewOriginUsesHttps(proxyOrigin);
  return (Array.isArray(value) ? value : [value]).flatMap((entry) => {
    const guarded = withoutWideningCookieDomain(String(entry ?? ""), host);
    for (const domain of guarded.widenedDomains) {
      reportWidenedCookieDomain({ cookie: guarded.name, domain, host });
    }
    if (holdCookie(guarded.header)) {
      return [];
    }
    return [https ? crossSiteSetCookie(guarded.header) : guarded.header];
  });
}

function holdNoCookie() {
  return false;
}

/** The host name of a Preview's origin, or "" for none. */
function previewOriginHost(value = "") {
  try {
    return new URL(String(value || "")).hostname;
  } catch {
    return "";
  }
}

function previewOriginUsesHttps(value = "") {
  try {
    return new URL(String(value || "")).protocol === "https:";
  } catch {
    return false;
  }
}

/**
 * The Cookie header the app gets: the cookies the Preview holds for the page's
 * held session (launchPreviewHeldCookies.js), then the browser's own, without
 * the Preview's own cookies and without an older copy of a cookie it holds.
 * @param {Record<string, string | string[] | undefined>} headers the browser's request headers
 * @param {{ heldCookies?: ReturnType<typeof import("./launchPreviewHeldCookies.js").createHeldCookieJar> | null, method?: string, proxyOrigin?: string, requestPath?: string }} options
 */
function appCookieHeader(headers, {
  heldCookies = null,
  method = "GET",
  proxyOrigin = "",
  requestPath = "/"
} = {}) {
  const browserCookies = stripPreviewTokenCookie(headers.cookie, { proxyOrigin });
  if (!heldCookies) {
    return browserCookies;
  }
  const held = heldCookies.cookieHeaderPairs(requestPath, {
    crossSite: requestHeader({ headers }, "sec-fetch-site").toLowerCase() === "cross-site",
    navigation: ["GET", "HEAD"].includes(String(method).toUpperCase()) &&
      requestHeader({ headers }, "sec-fetch-mode").toLowerCase() === "navigate"
  });
  const own = browserCookies.split("; ").filter((part) => part && !heldCookies.holds(cookiePairName(part)));
  return [...held.map((cookie) => cookie.pair), ...own].join("; ");
}

/**
 * The app sees the browser's cookies without this proxy's own: its access and held session cookies.
 */
function stripPreviewTokenCookie(header = "", options = {}) {
  const {
    proxyOrigin = ""
  } = options;
  const ownNames = PREVIEW_OWN_COOKIES.map((name) => previewCookieName(name, proxyOrigin));
  return String(header || "")
    .split(";")
    .map((part) => part.trim())
    .filter((part) => part && !ownNames.includes(cookiePairName(part)))
    .join("; ");
}

/**
 * The name of one `name=value` cookie pair; a bare token is all name.
 */
function cookiePairName(part = "") {
  const separatorIndex = part.indexOf("=");
  return (separatorIndex < 0 ? part : part.slice(0, separatorIndex)).trim();
}

function responseHeaders(response, options = {}) {
  const {
    holdCookie = holdNoCookie,
    injected = false,
    proxyOrigin = "",
    reportWidenedCookieDomain,
    targetOrigin = ""
  } = options;
  const headers = {};
  for (const [key, value] of Object.entries(response.headers || {})) {
    if (value !== undefined) {
      headers[key] = value;
    }
  }
  if (headers["set-cookie"] !== undefined) {
    headers["set-cookie"] = previewSetCookies(headers["set-cookie"], { holdCookie, proxyOrigin, reportWidenedCookieDomain });
  }
  delete headers["content-length"];
  if (injected) {
    headers["cache-control"] = "no-store";
    delete headers["content-encoding"];
    delete headers.etag;
    delete headers.expires;
    delete headers["last-modified"];
  }
  if (headers.location && proxyOrigin && targetOrigin) {
    headers.location = proxiedLocation(headers.location, {
      proxyOrigin,
      targetOrigin
    });
  }
  headers.connection = "close";
  return headers;
}

function requestAcceptsHtml(request) {
  const accept = String(request?.headers?.accept || "");
  return !accept || HTML_CONTENT_TYPE_PATTERN.test(accept) || accept.includes("*/*");
}

function requestHeader(request, name = "") {
  const headers = request?.headers || {};
  const key = String(name || "").toLowerCase();
  const value = headers[key] ?? headers[name];
  return Array.isArray(value) ? value.join(", ") : String(value || "");
}

function requestPreviewOrigin(request, proxyOrigin) {
  const proxyUrl = new URL(proxyOrigin);
  if (!isLoopbackAddress(proxyUrl.hostname)) {
    return proxyOrigin;
  }
  try {
    const host = requestHeader(request, "host").toLowerCase();
    const requestOrigin = new URL(`${proxyUrl.protocol}//${host}`);
    return requestOrigin.host === host &&
      isLoopbackAddress(requestOrigin.hostname) &&
      requestOrigin.port === proxyUrl.port
      ? requestOrigin.origin
      : proxyOrigin;
  } catch {
    return proxyOrigin;
  }
}

function requestIsBrowserDocumentNavigation(request) {
  const fetchDest = requestHeader(request, "sec-fetch-dest").toLowerCase();
  const fetchMode = requestHeader(request, "sec-fetch-mode").toLowerCase();
  const accept = requestHeader(request, "accept");
  return ["document", "iframe"].includes(fetchDest) ||
    fetchMode === "navigate" ||
    HTML_CONTENT_TYPE_PATTERN.test(accept);
}

const PAGE_LOAD_DESTINATIONS = new Set(["document", "iframe"]);

/**
 * Whether a request is a page the browser loads, a document or a frame's, as a person opening it makes: what the
 * browser names it (`Sec-Fetch-Dest`), so a page's own script asking for a page is none; a client that names nothing
 * is judged by what it accepts. A waiting page's check of its own address names itself (PREVIEW_CHECK_HEADER), and is
 * none either way: a plain-HTTP origin, or an older Safari, sends no Sec-Fetch-Dest.
 */
function requestIsPageLoad(request) {
  if (requestHeader(request, PREVIEW_CHECK_HEADER)) {
    return false;
  }
  const fetchDest = requestHeader(request, "sec-fetch-dest").toLowerCase();
  return fetchDest
    ? PAGE_LOAD_DESTINATIONS.has(fetchDest)
    : HTML_CONTENT_TYPE_PATTERN.test(requestHeader(request, "accept"));
}

/**
 * Whether a GET for HTML that is no page load is a waiting page's check of its own address: it names itself
 * (PREVIEW_CHECK_HEADER), or, from a waiting page that does not (one another host served, or one of an older
 * release), it asks for the very address it was sent from (its Referer). A page's own script asking for HTML from
 * another address (a partial, a frame's content) is neither. One asking for HTML from the very address it shows (a
 * poll of `location.href`) sends what such a waiting page sends, so it counts as a check: the trade-off keeps those
 * pages waking, and costs at most one wake per sleep, since a check wakes only a Preview no wake was tried for.
 * @param {import("node:http").IncomingMessage} request
 * @param {URL} requestUrl the address asked for
 */
function requestIsWaitingPageCheck(request, requestUrl) {
  if (!requestIsBrowserDocumentNavigation(request)) {
    return false;
  }
  if (requestHeader(request, PREVIEW_CHECK_HEADER)) {
    return true;
  }
  try {
    const referer = new URL(requestHeader(request, "referer"));
    return referer.pathname === requestUrl.pathname && referer.search === requestUrl.search;
  } catch {
    return false;
  }
}

function requestShouldCleanPreviewToken(request, requestUrl) {
  const method = String(request?.method || "GET").toUpperCase();
  return ["GET", "HEAD"].includes(method) &&
    requestUrl.searchParams.has(PREVIEW_PROXY_TOKEN_QUERY_PARAM) &&
    requestIsBrowserDocumentNavigation(request);
}

function cleanPreviewTokenRedirectLocation(requestUrl) {
  const redirectUrl = new URL(requestUrl.toString());
  redirectUrl.search = stripPreviewTokenQueryParam(redirectUrl.search);
  return redirectUrl.toString();
}

function proxiedLocation(location = "", options = {}) {
  const {
    proxyOrigin = "",
    targetOrigin = ""
  } = options;
  const text = String(location || "").trim();
  if (!text || !proxyOrigin || !targetOrigin) {
    return text;
  }
  try {
    const target = new URL(text, targetOrigin);
    const proxy = new URL(proxyOrigin);
    const forwardedTarget = new URL(targetOrigin);
    forwardedTarget.protocol = proxy.protocol;
    if (target.origin !== targetOrigin && target.origin !== forwardedTarget.origin) {
      return text;
    }
    proxy.pathname = target.pathname;
    proxy.search = stripPreviewTokenQueryParam(target.search);
    proxy.hash = target.hash;
    return proxy.toString();
  } catch {
    return text;
  }
}

function targetRequestUrl(requestUrl = "/", targetOrigin = "") {
  const url = new URL(String(requestUrl || "/"), targetOrigin);
  if (url.origin !== targetOrigin) {
    throw new Error("Launch preview request escaped the target origin.");
  }
  url.search = stripPreviewTokenQueryParam(url.search);
  return url;
}

function stripPreviewTokenQueryParam(search = "") {
  const text = String(search || "");
  if (!text || text === "?") {
    return "";
  }
  const query = text.startsWith("?") ? text.slice(1) : text;
  if (!query) {
    return "";
  }
  const parts = query.split("&").filter((part) => {
    const separatorIndex = part.indexOf("=");
    const rawName = separatorIndex < 0 ? part : part.slice(0, separatorIndex);
    return queryParamName(rawName) !== PREVIEW_PROXY_TOKEN_QUERY_PARAM;
  });
  return parts.length > 0 ? `?${parts.join("&")}` : "";
}

function appendPreviewTokenQueryParam(search = "", token = "") {
  const text = String(search || "");
  const tokenPart = `${encodeURIComponent(PREVIEW_PROXY_TOKEN_QUERY_PARAM)}=${encodeURIComponent(String(token || ""))}`;
  if (!text || text === "?") {
    return `?${tokenPart}`;
  }
  return `${text}&${tokenPart}`;
}

function queryParamName(rawName = "") {
  try {
    return decodeURIComponent(String(rawName || "").replace(/\+/gu, " "));
  } catch {
    return String(rawName || "");
  }
}

function previewResponseHeaders(response, options = {}) {
  const headers = responseHeaders(response, options);
  appendResponseHeader(headers, "set-cookie", previewTokenCookie(options.token, options));
  return headers;
}

/**
 * An editor origin is the scheme, host and port of the page that shows the
 * Preview; anything else cannot name a page that frames it.
 */
function normalizePreviewEditorOrigin(value = "") {
  try {
    const url = new URL(String(value || "").trim());
    return ["http:", "https:"].includes(url.protocol) ? url.origin : "";
  } catch {
    return "";
  }
}

function appendResponseHeader(headers, name, value) {
  const current = headers[name];
  if (!current) {
    headers[name] = value;
    return;
  }
  headers[name] = Array.isArray(current) ? [...current, value] : [current, value];
}

const __testables = Object.freeze({ previewTokenCookieName, proxiedLocation });

export {
  appendPreviewTokenQueryParam,
  cleanPreviewTokenRedirectLocation,
  HTML_CONTENT_TYPE_PATTERN,
  isPreviewOwnCookieName,
  normalizePreviewEditorOrigin,
  PREVIEW_OWN_COOKIES,
  normalizePreviewTargetHref,
  presentsOnLoopbackOrigin,
  previewHeldSessionCookie,
  previewOriginHost,
  previewRequestHeldSession,
  previewRequestToken,
  previewRequestTokenDiagnostics,
  previewResponseHeaders,
  previewSetCookies,
  previewTokenCookie,
  previewTokenHash,
  proxyRequestHeaders,
  proxyUpgradeHeaders,
  requestAcceptsHtml,
  requestHeader,
  requestIsBrowserDocumentNavigation,
  requestIsPageLoad,
  requestIsWaitingPageCheck,
  requestPreviewOrigin,
  requestShouldCleanPreviewToken,
  stripPreviewTokenQueryParam,
  targetRequestUrl,
  VIBE64_LAUNCH_ALIAS_PATTERN,
  __testables
};
