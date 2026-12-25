// A composed host's part in a web Preview's launch, optional: what it adds to a Preview process it is about to start
// (environment), the request headers that Preview's proxy sets on every request it forwards to the app once the
// request passed the Preview's own access check (each replacing any value the browser sent under that name; an empty
// value removes the browser's), and its word when that process ends, so it can withdraw what it gave. The host decides
// for whom and which project it adds anything: a start names the person who asked, or none for one Vibe64 makes by
// itself. It is asked while the run a start replaces still runs, and told of that run's end after, so what it gave the
// old run can pass to the new one. Without a host a Preview starts with its own environment, and its proxy adds no
// header.

const TERMINALS_PREVIEW_LAUNCH_HOST_TOKEN = "vibe64.terminals.preview-launch-host";

const PREVIEW_LAUNCH_HOST_OPERATIONS = Object.freeze(["environment", "requestHeaders", "ended"]);
const HEADER_NAME = /^[a-z0-9][a-z0-9-]{0,63}$/u;
const HEADER_VALUE = /^[\x21-\x7e][\x20-\x7e]{0,1023}$/u;
const ENVIRONMENT_NAME = /^[A-Z][A-Z0-9_]{0,63}$/u;

/**
 * @typedef {object} PreviewLaunch
 * @property {string} projectSlug
 * @property {string} sessionId
 * @property {string} outputTargetId
 * @property {object | null} person the signed-in person who asked for the start, or null
 */

/**
 * @typedef {object} PreviewLaunchHost
 * @property {(launch: PreviewLaunch) => Promise<Record<string, string>>} environment what the Preview process about to
 *   start gets beside its own environment
 * @property {(preview: { projectSlug: string, sessionId: string }) => Promise<Record<string, string>>} requestHeaders the
 *   headers the session's Preview proxy sets on each request it forwards, read as the proxy starts
 * @property {(ended: { projectSlug: string, sessionId: string, environment: Record<string, string> }) => Promise<void>} ended
 *   the Preview process that was given `environment` ended
 */

/** @type {PreviewLaunchHost} */
const NO_PREVIEW_LAUNCH_HOST = Object.freeze({
  environment: async () => ({}),
  requestHeaders: async () => ({}),
  ended: async () => {}
});

/** @param {unknown} host */
function assertPreviewLaunchHost(host) {
  if (host === null || host === undefined) return;
  // readable-check: allow method-probe - input validation: a host's Preview launch part is checked when it is received
  const missing = PREVIEW_LAUNCH_HOST_OPERATIONS.filter((operation) => typeof host?.[operation] !== "function");
  if (missing.length > 0) {
    throw new TypeError(`A host's Preview launch part needs ${missing.join(", ")}.`);
  }
}

/**
 * The environment a host adds, refused unless each name is a plain upper-case variable and each value text.
 * @param {unknown} environment
 * @returns {Record<string, string>}
 */
function hostLaunchEnvironment(environment) {
  const entries = Object.entries(environment && typeof environment === "object" ? environment : {});
  for (const [name, value] of entries) {
    if (!ENVIRONMENT_NAME.test(name) || typeof value !== "string") {
      throw new TypeError(`A host's Preview environment names ${name} with no text value.`);
    }
  }
  return Object.freeze(Object.fromEntries(entries));
}

/**
 * The headers a host sets on its Preview's forwarded requests, lower-case, refused unless each is a plain header with a
 * one-line value ("" for one it only removes).
 * @param {unknown} headers
 * @returns {Readonly<Record<string, string>>}
 */
function hostRequestHeaders(headers) {
  const entries = Object.entries(headers && typeof headers === "object" ? headers : {})
    .map(([name, value]) => [String(name).toLowerCase(), value]);
  for (const [name, value] of entries) {
    if (!HEADER_NAME.test(name) || typeof value !== "string" || (value !== "" && !HEADER_VALUE.test(value))) {
      throw new TypeError(`A host's Preview request header ${name} is not a plain header.`);
    }
  }
  return Object.freeze(Object.fromEntries(entries));
}

/**
 * Sets the host's headers on a request's forwarded headers, replacing the browser's own under those names.
 * @param {Record<string, string | string[] | undefined>} headers the forwarded headers, changed in place
 * @param {Readonly<Record<string, string>>} hostHeaders
 */
function applyHostRequestHeaders(headers, hostHeaders) {
  for (const [name, value] of Object.entries(hostHeaders || {})) {
    for (const given of Object.keys(headers)) {
      if (given.toLowerCase() === name) delete headers[given];
    }
    if (value) headers[name] = value;
  }
  return headers;
}

export {
  NO_PREVIEW_LAUNCH_HOST,
  TERMINALS_PREVIEW_LAUNCH_HOST_TOKEN,
  applyHostRequestHeaders,
  assertPreviewLaunchHost,
  hostLaunchEnvironment,
  hostRequestHeaders
};
