import { createSchema } from "@jskit-ai/kernel/shared/validators";
import { AppError } from "@jskit-ai/kernel/server/runtime/errors";
import { NOT_A_TOOL, PROJECT_OPERATION, WORKSPACE_OPERATION } from "@local/vibe64-core/server/actionContext";
import { VIBE64_COMMAND, VIBE64_QUERY } from "@local/vibe64-core/shared/actionFields";
import { isValidVibe64SessionId } from "@local/vibe64-runtime/server/sessionStore";

import { EXTENSION_IDS } from "../../extension/protocol.js";
import { BROWSER_LOAN_SOCKET_PATH, UNTIL_STOPPED } from "../shared/browserExtension.js";
import { admitLender } from "./lenderPolicy.js";

/** @typedef {import("./types.js").BrowserLenderPolicy} BrowserLenderPolicy */
/** @typedef {import("./types.js").BrowserLoan} BrowserLoan */
/** @typedef {ReturnType<typeof import("./browserExtensionZip.js").createBrowserExtensionDownload>} BrowserExtensionDownload */
/** @typedef {ReturnType<typeof createBrowserLoanOperations>} BrowserLoanOperations */
/** @typedef {import("./types.js").BrowserSiteLists} BrowserSiteLists */

// The lender's browser (browserLoan.js): never a tool, so Colleague can neither lend, stop nor read it, nor see or change
// the site lists. Every loan action is the project's or the workspace's (anyone who can open it sees the browser is
// lent), and the host's lender policy (lenderPolicy.js) alone decides who lends, stops, reads where the loan is and keeps
// the site lists: owner checks here would refuse the person at a local editor that lists several projects.
// The extension's download (browserExtensionZip.js) is anyone's who opens the editor: the zip holds no secret.
const BROWSER_LOAN_ACTIONS = Object.freeze({
  STATUS: "vibe64.browser-loan.status",
  CURRENT: "vibe64.browser-loan.current",
  LEND: "vibe64.browser-loan.lend",
  STOP: "vibe64.browser-loan.stop",
  SITE_LISTS: "vibe64.browser-loan.site-lists",
  SITE_LISTS_WRITE: "vibe64.browser-loan.site-lists.write",
  EXTENSION_DOWNLOAD: "vibe64.browser-loan.extension-download"
});

// A host as the request names it: a name, an IPv4 address or [::1], and its port.
const REQUEST_HOST = /^(?:[a-z0-9.-]+|\[::1\])(?::\d{1,5})?$/iu;
// The hosts the extension opens a plain ws:// socket to (its background.js LOOPBACK_HOSTS); any other is wss:// only.
const LOOPBACK_HOSTS = Object.freeze(["localhost", "127.0.0.1", "[::1]"]);
// A session id by public's session rule; the loan checks Lend's length against the lender policy.
const sessionId = {
  type: "string",
  required: true,
  validator: (value) => isValidVibe64SessionId(value) ? undefined : "That is not a session."
};
const projectSlug = { type: "string", minLength: 1, required: true };
// Each list's entries are checked one by one by browserSiteLists.js, which names the entry it refuses; this bounds the
// input alone.
const siteList = { type: "array", maxItems: 1000, items: { type: "string", maxLength: 300 }, required: true };
const loanInput = {
  session: { schema: createSchema({ projectSlug, sessionId }), mode: "create" },
  lend: {
    schema: createSchema({
      projectSlug,
      sessionId,
      minutes: {
        type: "none",
        required: true,
        validator: (value) => Number.isInteger(value) || value === UNTIL_STOPPED ? undefined : "Choose how long to lend the browser."
      }
    }),
    mode: "create"
  },
  none: { schema: createSchema({}), mode: "create" },
  siteLists: {
    schema: createSchema({ allow: siteList, block: siteList, askBeforeNewSites: { type: "boolean", strictBoolean: true, required: true } }),
    mode: "create"
  }
};

/**
 * The address the extension opens its socket at: this editor's, as the lender's own request reached it. wss:// unless
 * the request came over plain HTTP to a loopback host (an editor run on the person's own computer), the only ws:// the
 * extension opens. Fastify's request.protocol already reads a trusted proxy's X-Forwarded-Proto (server.js trustProxy).
 * @param {object} context
 */
function socketUrl(context) {
  const request = context.requestMeta?.request;
  const host = String(request?.host || request?.headers?.host || "");
  if (!REQUEST_HOST.test(host)) {
    throw new AppError(400, "Vibe64 could not tell its own address from this request.", { code: "vibe64_browser_host_unknown" });
  }
  const loopback = LOOPBACK_HOSTS.includes(host.replace(/:\d{1,5}$/u, "").toLowerCase());
  const scheme = loopback && request.protocol !== "https" ? "ws" : "wss";
  return `${scheme}://${host}${BROWSER_LOAN_SOCKET_PATH}`;
}

/**
 * @param {object} dependencies
 * @param {BrowserExtensionDownload} dependencies.browserExtensionDownload
 * @param {BrowserLoan} dependencies.browserLoan
 * @param {BrowserLoanOperations} dependencies.browserLoanOperations
 * @param {BrowserSiteLists} dependencies.browserSiteLists
 */
function createBrowserLoanActions({ browserExtensionDownload, browserLoan, browserLoanOperations, browserSiteLists }) {
  return Object.freeze([
    Object.freeze({
      ...VIBE64_QUERY,
      id: BROWSER_LOAN_ACTIONS.STATUS,
      input: loanInput.session,
      extensions: { ...NOT_A_TOOL, vibe64: PROJECT_OPERATION },
      execute: (input, context) => browserLoan.status(input, context)
    }),
    Object.freeze({
      ...VIBE64_QUERY,
      id: BROWSER_LOAN_ACTIONS.CURRENT,
      input: loanInput.none,
      extensions: { ...NOT_A_TOOL, vibe64: WORKSPACE_OPERATION },
      execute: (input, context) => browserLoanOperations.current(input, context)
    }),
    Object.freeze({
      ...VIBE64_COMMAND,
      id: BROWSER_LOAN_ACTIONS.LEND,
      input: loanInput.lend,
      extensions: { ...NOT_A_TOOL, vibe64: PROJECT_OPERATION },
      execute: (input, context) => browserLoanOperations.lend(input, context)
    }),
    Object.freeze({
      ...VIBE64_COMMAND,
      id: BROWSER_LOAN_ACTIONS.STOP,
      input: loanInput.session,
      extensions: { ...NOT_A_TOOL, vibe64: PROJECT_OPERATION },
      execute: (input, context) => browserLoan.stop(input, context)
    }),
    Object.freeze({
      ...VIBE64_QUERY,
      id: BROWSER_LOAN_ACTIONS.SITE_LISTS,
      input: loanInput.none,
      extensions: { ...NOT_A_TOOL, vibe64: WORKSPACE_OPERATION },
      execute: (input, context) => browserSiteLists.read(input, context)
    }),
    Object.freeze({
      ...VIBE64_COMMAND,
      id: BROWSER_LOAN_ACTIONS.SITE_LISTS_WRITE,
      input: loanInput.siteLists,
      extensions: { ...NOT_A_TOOL, vibe64: WORKSPACE_OPERATION },
      execute: (input, context) => browserSiteLists.write(input, context)
    }),
    Object.freeze({
      ...VIBE64_QUERY,
      id: BROWSER_LOAN_ACTIONS.EXTENSION_DOWNLOAD,
      input: loanInput.none,
      extensions: { ...NOT_A_TOOL, vibe64: WORKSPACE_OPERATION },
      execute: () => browserExtensionDownload.read()
    })
  ]);
}

/**
 * What the loan's actions add to browserLoan.js: Lend's answer with where and with which extension the lender's page
 * pairs, and the lender's view of the loan wherever it is.
 * @param {{ browserLoan: BrowserLoan, lenderPolicy: BrowserLenderPolicy }} dependencies
 */
function createBrowserLoanOperations({ browserLoan, lenderPolicy }) {
  /** The pairing code is answered this once, with where the extension pairs and which extensions the page asks. */
  async function lend(input, context) {
    const url = socketUrl(context);
    const { loan, pairingCode } = await browserLoan.lend(input, context);
    return { loan, pairingCode, socketUrl: url, extensionIds: [...EXTENSION_IDS] };
  }

  /** The loan in force, wherever it is, as its lender sees it; never the pairing code or its hash. */
  async function current({ vibe64User }, context = {}) {
    await admitLender(lenderPolicy, "status", vibe64User, context);
    const loan = browserLoan.current();
    if (!loan) return { active: false };
    return browserLoan.status({ projectSlug: loan.projectSlug, sessionId: loan.sessionId, vibe64User }, context);
  }

  return Object.freeze({
    current,
    lend
  });
}

export { BROWSER_LOAN_ACTIONS, createBrowserLoanActions, createBrowserLoanOperations };
