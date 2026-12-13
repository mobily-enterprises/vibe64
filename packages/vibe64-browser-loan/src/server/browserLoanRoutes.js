import { createActionRouteScope } from "@jskit-ai/kernel/server/http";
import { requestBody, requestQuery, vibe64RouteHandler, vibe64RouteHttp } from "@local/vibe64-core/server/featureRoutes";

import { BROWSER_LOAN_SOCKET_PATH } from "../shared/browserExtension.js";
import { BROWSER_LOAN_ACTIONS } from "./browserLoanActions.js";

/** @typedef {import("@jskit-ai/kernel/server/types").RuntimeHttp} RuntimeHttp */
/** @typedef {import("@jskit-ai/kernel/server/types").RuntimeFastify} RuntimeFastify */
/** @typedef {import("./types.js").BrowserLoanRelay} BrowserLoanRelay */

/**
 * The browser is the lender's, not a project's: its routes are the editor's (/api/vibe64), and a session's loan names
 * its project in the path, which the project's operations (status, lend, stop) are admitted to.
 * @param {RuntimeHttp} http
 * @param {{ localhostCheckBypassed: boolean }} options
 */
function registerBrowserLoanRoutes(http, { localhostCheckBypassed }) {
  const routes = createActionRouteScope(vibe64RouteHttp(http, { tags: ["studio", "vibe64-browser-loan"] }), {
    relativePath: "vibe64",
    surface: "app",
    wrapHandler: vibe64RouteHandler({ localhostCheckBypassed, projectScoped: false })
  });
  routes.actionRoute("GET", "/projects/:slug/browser-loan", {
    actionId: BROWSER_LOAN_ACTIONS.STATUS,
    buildInput: (request) => ({ projectSlug: request.params.slug, sessionId: String(requestQuery(request).sessionId ?? "") }),
    summary: "Read whether the lender's browser is lent to one session."
  });
  routes.actionRoute("POST", "/projects/:slug/browser-loan", {
    actionId: BROWSER_LOAN_ACTIONS.LEND,
    buildInput: (request) => ({ ...requestBody(request), projectSlug: request.params.slug }),
    summary: "Lend the lender's browser to one session, for one of the lender policy's lengths."
  });
  routes.actionRoute("POST", "/projects/:slug/browser-loan/stop", {
    actionId: BROWSER_LOAN_ACTIONS.STOP,
    buildInput: (request) => ({ sessionId: requestBody(request).sessionId, projectSlug: request.params.slug }),
    summary: "Stop lending the lender's browser to one session."
  });
  routes.actionRoute("GET", "/browser-loan", {
    actionId: BROWSER_LOAN_ACTIONS.CURRENT,
    buildInput: () => ({}),
    summary: "Read where the lender's browser is lent, if anywhere."
  });
  routes.actionRoute("GET", "/browser-loan/site-lists", {
    actionId: BROWSER_LOAN_ACTIONS.SITE_LISTS,
    buildInput: () => ({}),
    summary: "Read the sites the AI may and may not use in the lent browser."
  });
  routes.actionRoute("PUT", "/browser-loan/site-lists", {
    actionId: BROWSER_LOAN_ACTIONS.SITE_LISTS_WRITE,
    buildInput: requestBody,
    summary: "Save the sites the AI may and may not use in the lent browser."
  });
  routes.serviceRoute("GET", "/browser-extension.zip", {
    actionId: BROWSER_LOAN_ACTIONS.EXTENSION_DOWNLOAD,
    summary: "Download the unpacked Vibe64 browser extension, with this editor's addresses."
  }, sendBrowserExtension);
}

/** The unpacked extension as a zip download (BROWSER_EXTENSION_DOWNLOAD_PATH). */
async function sendBrowserExtension(request, reply) {
  const download = await request.executeAction({ actionId: BROWSER_LOAN_ACTIONS.EXTENSION_DOWNLOAD, input: {} });
  reply.header("Cache-Control", "private, no-store")
    .header("Content-Type", "application/zip")
    .header("Content-Disposition", `attachment; filename="${download.fileName}"`)
    .header("X-Content-Type-Options", "nosniff")
    .send(download.zip);
}

/**
 * The lent browser's socket: the Vibe64 extension opens it and pairs with the loan's one-time code (browserLoanRelay.js).
 * It is a WebSocket route of the editor's @fastify/websocket (server.js registers it before every feature).
 *
 * It deliberately skips isTrustedStudioWebSocketRequest, the check of the editor's own sockets: the browser that opens
 * it is the extension, a chrome-extension:// origin that is not the editor's page, and it carries no session of the
 * person. What admits it is its origin, one of the extension's IDs, checked here before the upgrade, and then the relay's
 * own admission: a loan waiting to pair, and its one-time code, which only the lender's Lend answered. The local editor's
 * access gate (server/lib/localAccess.js) leaves this one upgrade path to these checks, as a host's sign-in gate does.
 * @param {RuntimeFastify} fastify
 * @param {{ relay: BrowserLoanRelay }} options
 */
function registerBrowserLoanSocketRoute(fastify, { relay }) {
  fastify.get(BROWSER_LOAN_SOCKET_PATH, {
    websocket: true,
    preHandler: async (request, reply) => {
      if (relay.admits({ origin: request.headers.origin })) return;
      return reply.code(403).send({ ok: false, code: "vibe64_browser_origin_refused", error: "Only the Vibe64 extension opens this socket." });
    }
  }, (socket, request) => {
    // The editor host the extension reached: ready tells the browser, which pairs only with the host it asked.
    relay.accept(socket, { workspace: String(request.host || request.headers.host || "") });
  });
}

export { registerBrowserLoanRoutes, registerBrowserLoanSocketRoute };
