// A browser test's sign-in. Its target starts and prints its own ready line once every app server it serves answers its
// Ready when; only then does the editor run the app's Preview identity command for the app server the suite tests and
// hand back Playwright's signed-in state for that server's own address. Nothing goes through the Preview's proxy and no
// grant is issued, so nothing can expire or hang up while a test app comes up.
import { vibe64Error } from "@local/vibe64-core/server/core";
import { launchIsReady } from "./outputTargetMetadata.js";
import { launchTerminalIsRunning } from "./launchPreviewReadiness.js";

const SAME_SITE = Object.freeze({ strict: "Strict", lax: "Lax", none: "None" });

/**
 * The address the suite tests on the Preview's target's first app server: status's directApplicationEndpoint
 * (agentPreviewStatusText.js) and the sign-in both read it here, so the state is always made for the address tested.
 * @param {object} status the Preview's launch status
 */
function previewApplicationUrl(status = {}) {
  return String(status.lastOutputTarget?.agentHref || status.activeTerminal?.metadata?.targetUrl || status.openTarget?.href || "")
    .trim();
}

/**
 * The address of app server `worker` of the Preview's running target, as status lists them (testWorkers while it serves
 * several, else the one above), once the target printed its own ready line.
 * @param {object} status the Preview's launch status
 * @param {unknown} worker
 */
function signInAppServer(status, worker) {
  const terminal = status?.activeTerminal || null;
  if (!launchTerminalIsRunning(terminal || {}) || !launchIsReady(terminal?.metadata || {})) {
    throw vibe64Error("The Preview's target has not printed its ready line yet, so nothing signs in on it. " +
      "Wait for Preview to be ready, then sign in.", "vibe64_preview_identity_preview_not_ready");
  }
  const workers = terminal.metadata.testWorkers;
  const href = Array.isArray(workers) && workers.length > 1 ? workers[worker]?.url
    : worker === 0 ? previewApplicationUrl(status) : "";
  if (!Number.isSafeInteger(worker) || worker < 0 || !href) {
    throw vibe64Error("This Preview serves no such browser-test worker.", "vibe64_preview_identity_worker_unavailable");
  }
  return href;
}

/**
 * One Set-Cookie header the app's identity command answered, as Playwright's storage state keeps a cookie for `origin`;
 * null for a cookie the header removes.
 * @param {string} header
 * @param {URL} origin
 * @param {number} nowSeconds
 */
function storageStateCookie(header, origin, nowSeconds) {
  const [pair, ...attributes] = String(header).split(";");
  const separator = pair.indexOf("=");
  const secure = origin.protocol === "https:";
  const cookie = {
    name: pair.slice(0, separator).trim(),
    value: pair.slice(separator + 1).trim(),
    domain: origin.hostname,
    path: "/",
    expires: -1,
    httpOnly: false,
    secure,
    sameSite: "Lax"
  };
  for (const attribute of attributes) {
    const equals = attribute.indexOf("=");
    const key = (equals < 0 ? attribute : attribute.slice(0, equals)).trim().toLowerCase();
    const value = equals < 0 ? "" : attribute.slice(equals + 1).trim();
    if (key === "path" && value.startsWith("/")) cookie.path = value;
    if (key === "httponly") cookie.httpOnly = true;
    if (key === "samesite" && SAME_SITE[value.toLowerCase()]) cookie.sameSite = SAME_SITE[value.toLowerCase()];
    if (key === "expires" && cookie.expires === -1 && Number.isFinite(Date.parse(value))) {
      cookie.expires = Math.floor(Date.parse(value) / 1000);
    }
    if (key === "max-age" && /^-?\d+$/u.test(value)) cookie.expires = nowSeconds + Number(value);
  }
  // A cookie sent to every site must be secure, so over plain HTTP it stays with the tested site.
  if (!secure && cookie.sameSite === "None") cookie.sameSite = "Lax";
  return cookie.expires !== -1 && cookie.expires <= nowSeconds ? null : cookie;
}

/**
 * Playwright's signed-in state for the app server at `href`, from the Set-Cookie headers its identity command answered.
 * @param {string[]} setCookie
 * @param {string} href
 * @param {{ nowSeconds?: number }} [options]
 */
function signedInStorageState(setCookie, href, { nowSeconds = Math.floor(Date.now() / 1000) } = {}) {
  const origin = new URL(href);
  return {
    cookies: setCookie.map((header) => storageStateCookie(header, origin, nowSeconds)).filter(Boolean),
    origins: []
  };
}

export {
  previewApplicationUrl,
  signInAppServer,
  signedInStorageState
};
