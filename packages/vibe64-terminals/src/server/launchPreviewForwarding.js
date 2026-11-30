// Forwards a Preview request or WebSocket upgrade to the app, injecting the Preview bridge into its pages,
// and answers for the app while it starts.

import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { setTimeout as delay } from "node:timers/promises";
import { PREVIEW_IDENTITY_CONTROL_PATH } from "@local/vibe64-core/server/previewAuth";
import { vibe64SessionDebugDurationMs, vibe64SessionDebugError } from "@local/vibe64-runtime/server/sessionDebugLog";
import { activeUsageRecording } from "@local/vibe64-usage-recording/server/activeRecordings";
import { USAGE_RECORDING_INTERACTION_HEADER } from "@local/vibe64-usage-recording/shared/contract";
import {
  previewDiagnosticUrl,
  PREVIEW_WINDOW_PATH,
  PREVIEW_WINDOW_TICKET_PATH
} from "../shared/launchPreviewProtocol.js";
import { injectLaunchPreviewBridge } from "./launchPreviewBridge.js";
import { previewProxyDebugEnabled, previewProxyDebugLog } from "./launchPreviewDebugLog.js";
import {
  cleanPreviewTokenRedirectLocation,
  HTML_CONTENT_TYPE_PATTERN,
  presentsOnLoopbackOrigin,
  previewHeldSessionCookie,
  previewRequestHeldSession,
  previewRequestToken,
  previewRequestTokenDiagnostics,
  previewResponseHeaders,
  previewSetCookies,
  previewTokenCookie,
  proxyRequestHeaders,
  proxyUpgradeHeaders,
  requestAcceptsHtml,
  requestHeader,
  requestIsBrowserDocumentNavigation,
  requestShouldCleanPreviewToken,
  targetRequestUrl
} from "./launchPreviewHeaders.js";
import { bindPreviewProxySocketPair, recordPreviewUpgradeSocketError, safeSocketWrite } from "./launchPreviewConnections.js";
import {
  previewIdentityProxyError,
  proxyPreviewIdentityExchange,
  readStreamBuffer,
  writePreviewIdentityJson
} from "./launchPreviewIdentity.js";
import { enterPreviewWindow, issuePreviewWindowTicket } from "./launchPreviewWindow.js";

// An HTML page is buffered to inject the bridge; anything larger is refused
// rather than held in the daemon's memory.
const PREVIEW_HTML_INJECTION_LIMIT_BYTES = 16 * 1024 * 1024;

// A development server that restarts itself, as Vite does when `.env` or its
// config changes, stops listening for a moment and drops the requests it was
// answering. A page loading in that moment would get an error for each module
// it asked for, and an app whose module failed to load shows its own error
// until the page is reloaded. So once the app has answered through this proxy,
// a request the proxy can send again unchanged, a GET or HEAD without a body,
// waits for the app to answer again, trying every
// PREVIEW_TARGET_RETRY_INTERVAL_MS, for up to the proxy's restart wait. An app
// that has never answered is still starting, and gets the proxy's own answer at
// once, as does one that stays away for the whole wait. Vite's restart after an
// `.env` change kept the app away for 3 to 1,352 ms (median 17 ms) in 90
// measured restarts; the wait leaves room for a slower machine.
const DEFAULT_PREVIEW_TARGET_RESTART_WAIT_MS = 3_000;
const PREVIEW_TARGET_RETRY_INTERVAL_MS = 50;
// Refused while the server is down; reset or broken when it closes a
// connection it had not answered on yet.
const PREVIEW_TARGET_AWAY_CODES = new Set(["ECONNREFUSED", "ECONNRESET", "EPIPE"]);

function requestCanBeSentAgain(request) {
  const method = String(request.method || "GET").toUpperCase();
  return ["GET", "HEAD"].includes(method) &&
    !requestHeader(request, "transfer-encoding") &&
    !(Number(requestHeader(request, "content-length")) > 0);
}

function rejectPreviewRequest(response) {
  response.writeHead(403, {
    "Cache-Control": "no-store",
    "Connection": "close",
    "Content-Type": "text/plain; charset=utf-8"
  });
  response.end("Launch preview token is missing or invalid.");
}

const PREVIEW_BAD_ADDRESS_MESSAGE = "This address is not one the Preview can serve.";

/**
 * The request's address on the Preview, or null when it is none: a request target such as `//` names a host but no
 * address, and parsing it throws, which would end the editor serving the Preview.
 * @param {import("node:http").IncomingMessage} request
 * @param {string} base
 */
function previewRequestUrl(request, base) {
  try {
    return new URL(String(request.url || "/"), base);
  } catch {
    return null;
  }
}

function rejectPreviewUpgrade(socket, options = {}) {
  const {
    message = "Launch preview token is missing or invalid.",
    statusCode = 403,
    statusMessage = "Forbidden"
  } = options;
  socket.on("error", recordPreviewUpgradeSocketError("server.launchPreviewProxy.upgrade.rejectSocketError"));
  if (!socket.writable) {
    socket.destroy();
    return;
  }
  socket.end([
    `HTTP/1.1 ${statusCode} ${statusMessage}`,
    "Connection: close",
    "Content-Type: text/plain; charset=utf-8",
    `Content-Length: ${Buffer.byteLength(message)}`,
    "",
    message
  ].join("\r\n"));
}

function redirectPreviewTokenBootstrap(response, options = {}) {
  const {
    heldSession = "",
    location = "",
    proxyOrigin = "",
    token = ""
  } = options;
  response.writeHead(302, {
    "Cache-Control": "no-store",
    "Connection": "close",
    "Location": location,
    "Set-Cookie": [
      previewTokenCookie(token, { proxyOrigin }),
      ...(heldSession ? [previewHeldSessionCookie(heldSession, { proxyOrigin })] : [])
    ]
  });
  response.end();
}

/**
 * Whether a page coming in with the token starts a held session: only the editor's Preview pane, a frame of an
 * HTTPS Preview, whose windows the browser keeps apart from it (launchPreviewWindow.js). A page in a tab of its
 * own, the agent's browser, a client that is no browser, and an HTTP Preview (on the editor's own loopback name,
 * so its windows share the pane's cookies) keep the app's cookies in the browser, as they always did.
 */
function startsHeldSession(request, proxyOrigin) {
  return String(proxyOrigin).startsWith("https:") &&
    ["frame", "iframe"].includes(requestHeader(request, "sec-fetch-dest").toLowerCase());
}

/**
 * What a page request gets while the target can't be reached, such as in the
 * gap of a development server's restart. The editor requests the frame only
 * when Preview becomes ready, so nothing else would replace this page: it asks
 * for its own address once a second and reloads only when the answer is no
 * longer this 503, so it stays still until then. A redirect stays unfollowed:
 * one to another origin would read as a network error, and it is an answer.
 */
function previewStartingHtml() {
  return `<!doctype html>
<html>
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Starting preview</title>
  <style>
    html, body {
      height: 100%;
      margin: 0;
    }
    body {
      align-items: center;
      background: #f8fafc;
      color: #64748b;
      display: flex;
      font-family: Inter, ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
      justify-content: center;
    }
    .preview-starting {
      align-items: center;
      display: flex;
      flex-direction: column;
      gap: 0.85rem;
    }
    .preview-starting__icon {
      animation: vibe64-preview-pulse 1.4s ease-in-out infinite;
      align-items: center;
      background: #e8f2ff;
      border: 1px solid #d6e8ff;
      border-radius: 999px;
      color: #5b9de8;
      display: flex;
      font-size: 2.4rem;
      height: 5rem;
      justify-content: center;
      width: 5rem;
    }
    .preview-starting__icon::before {
      border: 0.22rem solid currentColor;
      border-bottom-color: transparent;
      border-radius: 999px;
      content: "";
      display: block;
      height: 2.1rem;
      width: 2.1rem;
    }
    .preview-starting__text {
      font-size: 1rem;
      line-height: 1.4;
    }
    @keyframes vibe64-preview-pulse {
      0%,
      100% {
        opacity: 0.55;
        transform: scale(0.96);
      }
      50% {
        opacity: 1;
        transform: scale(1);
      }
    }
  </style>
</head>
<body>
  <div class="preview-starting">
    <div class="preview-starting__icon" aria-hidden="true"></div>
    <div class="preview-starting__text">Starting preview.</div>
  </div>
  <script>
    const wait = () => setTimeout(check, 1000);
    const check = () => fetch(location.href, {
      cache: "no-store",
      headers: { Accept: "text/html" },
      redirect: "manual"
    }).then((response) => response.status === 503 ? wait() : location.reload(), wait);
    wait();
  </script>
</body>
</html>`;
}

function proxiedLoopbackHtml(html = "", options = {}) {
  const {
    proxyOrigin = "",
    targetOrigin = ""
  } = options;
  // A write presented on the loopback origin carries no forwarded host, so a
  // proxy-aware app names the loopback target in the page it returns. Translate
  // those absolute URLs back exactly like redirect Locations.
  const proxy = new URL(proxyOrigin);
  const forwardedTarget = new URL(targetOrigin);
  forwardedTarget.protocol = proxy.protocol;
  let text = html;
  for (const origin of new Set([targetOrigin, forwardedTarget.origin])) {
    for (const [from, to] of [[origin, proxy.origin], [origin.replaceAll("/", "\\/"), proxy.origin.replaceAll("/", "\\/")]]) {
      text = text.replace(new RegExp(`${from.replace(/[.*+?^${}()|[\]\\/]/gu, "\\$&")}(?![0-9])`, "gu"), () => to);
    }
  }
  return text;
}

/**
 * One browser request to a Preview: its gate (the Preview's access token, from
 * the address or the access cookie; a window's ticket at the window path), then
 * the app's answer, with the app cookies held for the page's held session
 * (launchPreviewAccess.js). The debug log gets each request's path, never its
 * query, which can carry a token or a ticket.
 */
async function proxyPreviewRequest(request, response, {
  access,
  connectOrigin = "",
  consumeIdentityGrant = null,
  editorOrigins = [],
  executePreviewIdentityCommand = null,
  frameLoads,
  locatorSource = "",
  previewAuth = null,
  proxyOrigin = "",
  reportWidenedCookieDomain,
  targetRestartWaitMs = DEFAULT_PREVIEW_TARGET_RESTART_WAIT_MS,
  targetState = { answered: false },
  tracker,
  tokenScope = {},
  targetHost = "",
  targetOrigin = ""
}) {
  const startedAtMs = Date.now();
  const requestUrl = previewRequestUrl(request, proxyOrigin || targetOrigin);
  if (!requestUrl) {
    response.writeHead(400, {
      "Cache-Control": "no-store",
      "Connection": "close",
      "Content-Type": "text/plain; charset=utf-8"
    });
    response.end(PREVIEW_BAD_ADDRESS_MESSAGE);
    return;
  }
  const tokenDiagnostics = previewRequestTokenDiagnostics(request, requestUrl, {
    proxyOrigin
  });
  const requestDetails = {
    ...tokenDiagnostics,
    method: String(request.method || "GET").toUpperCase(),
    pathname: requestUrl.pathname,
    proxyOrigin,
    sessionId: String(tokenScope.sessionId || ""),
    connectOrigin,
    targetOrigin,
    terminalSessionId: String(tokenScope.terminalSessionId || "")
  };
  const heldSession = previewRequestHeldSession(request, { proxyOrigin });
  if (requestUrl.pathname === PREVIEW_WINDOW_PATH) {
    const entered = enterPreviewWindow(request, response, { access, proxyOrigin, requestUrl });
    previewProxyDebugLog(`server.launchPreviewProxy.request.${entered ? "windowEntered" : "windowRefused"}`, {
      ...requestDetails,
      durationMs: vibe64SessionDebugDurationMs(startedAtMs)
    });
    return;
  }
  const token = access.token;
  if (!access.admits(previewRequestToken(request, requestUrl, { proxyOrigin }))) {
    previewProxyDebugLog("server.launchPreviewProxy.request.rejected", {
      ...requestDetails,
      durationMs: vibe64SessionDebugDurationMs(startedAtMs),
      reason: "preview_token_invalid"
    });
    rejectPreviewRequest(response);
    return;
  }
  if (requestShouldCleanPreviewToken(request, requestUrl)) {
    const location = cleanPreviewTokenRedirectLocation(requestUrl);
    // The pane coming in with the token is a held session from now on, or stays the one it is.
    redirectPreviewTokenBootstrap(response, {
      heldSession: heldSession || (startsHeldSession(request, proxyOrigin) ? access.newHeldSession() : ""),
      location,
      proxyOrigin,
      token
    });
    previewProxyDebugLog("server.launchPreviewProxy.request.bootstrapRedirect", {
      ...requestDetails,
      durationMs: vibe64SessionDebugDurationMs(startedAtMs),
      location: previewDiagnosticUrl(location)
    });
    return;
  }
  if (requestUrl.pathname === PREVIEW_WINDOW_TICKET_PATH) {
    issuePreviewWindowTicket(request, response, { access, heldSession });
    return;
  }
  // A request of no held session (anything but the pane and its windows) keeps the app's cookies itself.
  const heldCookies = heldSession ? access.heldCookies(heldSession) : null;
  const holdCookie = (header) => Boolean(heldCookies?.hold(header, requestUrl.pathname));
  if (requestUrl.pathname === PREVIEW_IDENTITY_CONTROL_PATH) {
    if (String(request.method || "GET").toUpperCase() !== "POST") {
      writePreviewIdentityJson(response, 405, {
        code: "vibe64_preview_identity_method_not_allowed",
        error: "Preview identity exchange requires POST.",
        ok: false
      });
      return;
    }
    await proxyPreviewIdentityExchange(request, response, {
      consumeIdentityGrant,
      executePreviewIdentityCommand,
      holdCookie,
      previewAuth,
      proxyOrigin,
      token
    });
    return;
  }
  // A browser gone before the app's answer is all given on ends the app's request: the app sees its visitor go.
  const browserGone = new AbortController();
  response.once("close", () => response.writableFinished || browserGone.abort());
  try {
    const targetUrl = targetRequestUrl(request.url, connectOrigin || targetOrigin);
    const method = String(request.method || "GET").toUpperCase();
    // While the session's Preview is recorded, each request gets the id its
    // functions are counted under, and its method, path and status are logged.
    // Module and asset loads are only counted.
    const recording = activeUsageRecording(tokenScope.projectScope, tokenScope.sessionId);
    const recordedRequest = recording?.proxyRequest({
      fetchDest: requestHeader(request, "sec-fetch-dest"),
      interaction: requestHeader(request, USAGE_RECORDING_INTERACTION_HEADER),
      method,
      path: requestUrl.pathname
    }) || null;
    if (recordedRequest) {
      response.once("close", () => recordedRequest.finish({ status: response.statusCode }));
    }
    const targetResponse = await requestPreviewTarget(targetUrl, {
      body: request,
      headers: proxyRequestHeaders(request.headers, targetUrl, {
        clientAddress: request.socket?.remoteAddress || "",
        freshDocument: requestIsBrowserDocumentNavigation(request),
        heldCookies,
        method,
        proxyOrigin,
        targetHost,
        usageRequestId: recordedRequest?.requestId || ""
      }),
      method,
      restartWaitMs: targetState.answered && requestCanBeSentAgain(request) ? targetRestartWaitMs : 0,
      signal: browserGone.signal,
      tracker
    });
    targetState.answered = true;
    const contentType = String(targetResponse.headers["content-type"] || "");
    if (HTML_CONTENT_TYPE_PATTERN.test(contentType)) {
      const html = await streamText(targetResponse, {
        maxBytes: PREVIEW_HTML_INJECTION_LIMIT_BYTES
      });
      const page = presentsOnLoopbackOrigin(request.headers, proxyOrigin)
        ? proxiedLoopbackHtml(html, { proxyOrigin, targetOrigin })
        : html;
      const body = injectLaunchPreviewBridge(page, {
        debug: previewProxyDebugEnabled(),
        locatorSource,
        parentOrigins: editorOrigins,
        recording: {
          active: recording?.web === true,
          recordingId: recording?.web === true ? recording.recordingId : null
        },
        targetOrigin
      });
      response.writeHead(targetResponse.statusCode || 200, previewResponseHeaders(targetResponse, {
        holdCookie,
        injected: true,
        proxyOrigin,
        reportWidenedCookieDomain,
        targetOrigin,
        token
      }));
      response.end(body);
      frameLoads.pageServed(request, targetResponse.statusCode || 200);
      previewProxyDebugLog("server.launchPreviewProxy.request.done", {
        ...requestDetails,
        contentType,
        durationMs: vibe64SessionDebugDurationMs(startedAtMs),
        injectedBridge: body !== html,
        responseStatus: targetResponse.statusCode || 200,
        targetHref: previewDiagnosticUrl(targetUrl)
      });
      return;
    }

    response.writeHead(targetResponse.statusCode || 200, previewResponseHeaders(targetResponse, {
      holdCookie,
      proxyOrigin,
      reportWidenedCookieDomain,
      targetOrigin,
      token
    }));
    previewProxyDebugLog("server.launchPreviewProxy.request.done", {
      ...requestDetails,
      contentType,
      durationMs: vibe64SessionDebugDurationMs(startedAtMs),
      injectedBridge: false,
      responseStatus: targetResponse.statusCode || 200,
      targetHref: previewDiagnosticUrl(targetUrl)
    });
    pipePreviewResponseBody(targetResponse, response);
  } catch (error) {
    if (browserGone.signal.aborted) {
      const durationMs = vibe64SessionDebugDurationMs(startedAtMs);
      previewProxyDebugLog("server.launchPreviewProxy.request.browserGone", { ...requestDetails, durationMs });
      return;
    }
    if (error?.code === "vibe64_preview_html_too_large") {
      response.writeHead(error.statusCode, {
        "Cache-Control": "no-store",
        "Connection": "close",
        "Content-Type": "text/plain; charset=utf-8",
        "Set-Cookie": previewTokenCookie(token, { proxyOrigin })
      });
      response.end(error.message);
      previewProxyDebugLog("server.launchPreviewProxy.request.htmlTooLarge", {
        ...requestDetails,
        durationMs: vibe64SessionDebugDurationMs(startedAtMs)
      });
      return;
    }
    if (String(request.method || "GET").toUpperCase() === "GET" && requestAcceptsHtml(request)) {
      response.writeHead(503, {
        "Cache-Control": "no-store",
        "Connection": "close",
        "Content-Type": "text/html; charset=utf-8",
        "Set-Cookie": previewTokenCookie(token, { proxyOrigin })
      });
      response.end(previewStartingHtml());
      frameLoads.startingPageServed(request);
      previewProxyDebugLog("server.launchPreviewProxy.request.startingHtml", {
        ...requestDetails,
        durationMs: vibe64SessionDebugDurationMs(startedAtMs),
        error: vibe64SessionDebugError(error)
      });
      return;
    }
    response.writeHead(502, {
      "Connection": "close",
      "Content-Type": "text/plain; charset=utf-8"
    });
    response.end(`Launch preview proxy failed: ${String(error?.message || error)}`);
    previewProxyDebugLog("server.launchPreviewProxy.request.error", {
      ...requestDetails,
      durationMs: vibe64SessionDebugDurationMs(startedAtMs),
      error: vibe64SessionDebugError(error)
    });
  }
}

/**
 * The app's response, sent again while the app is away for up to `restartWaitMs` (see
 * DEFAULT_PREVIEW_TARGET_RESTART_WAIT_MS; 0 sends once) until `signal`, the browser leaving, aborts.
 * @param {URL} targetUrl
 * @param {object} options
 * @param {import("node:http").IncomingMessage} options.body the browser's request, streamed upstream
 * @param {number} [options.restartWaitMs]
 * @param {AbortSignal} options.signal
 */
async function requestPreviewTarget(targetUrl, {
  body,
  headers = {},
  method = "GET",
  restartWaitMs = 0,
  signal,
  tracker
}) {
  const deadline = Date.now() + restartWaitMs;
  for (let attempt = 0; ; attempt += 1) {
    try {
      // The first attempt carries the browser's request; one sent again has no body to carry.
      return await requestPreviewTargetOnce(targetUrl, { body: attempt === 0 ? body : null, headers, method, signal, tracker });
    } catch (error) {
      if (!PREVIEW_TARGET_AWAY_CODES.has(error?.code) || Date.now() + PREVIEW_TARGET_RETRY_INTERVAL_MS > deadline) {
        throw error;
      }
      await delay(PREVIEW_TARGET_RETRY_INTERVAL_MS);
      if (signal.aborted) {
        throw error;
      }
    }
  }
}

/**
 * @param {URL} targetUrl
 * @param {object} options
 * @param {import("node:http").IncomingMessage | null} options.body the browser's request, streamed upstream; null sends none
 * @param {AbortSignal} options.signal ends the app's request, its answer included
 */
function requestPreviewTargetOnce(targetUrl, {
  body,
  headers = {},
  method = "GET",
  signal,
  tracker
}) {
  const requestFactory = targetUrl.protocol === "https:" ? httpsRequest : httpRequest;
  return new Promise((resolve, reject) => {
    const upstreamRequest = requestFactory(targetUrl, {
      headers,
      method,
      signal
    }, (upstreamResponse) => {
      resolve(upstreamResponse);
    });
    tracker.trackRequest(upstreamRequest, "upstream-http-request");
    upstreamRequest.once("error", reject);
    if (!body) {
      upstreamRequest.end();
      return;
    }
    // The browser's body streams through for every method, keeping its own
    // content-length or chunked framing; an aborted upload aborts upstream.
    body.once("close", () => {
      if (!body.readableEnded) {
        upstreamRequest.destroy();
      }
    });
    body.once("error", (error) => upstreamRequest.destroy(error));
    body.pipe(upstreamRequest);
  });
}

async function streamText(stream, {
  maxBytes
}) {
  return (await readStreamBuffer(stream, {
    maxBytes,
    tooLargeError: () => previewIdentityProxyError(
      "Preview page is too large to inject the bridge.",
      "vibe64_preview_html_too_large",
      502
    )
  })).toString("utf8");
}

function pipePreviewResponseBody(stream, response) {
  stream.once("error", (error) => {
    if (!response.destroyed) {
      response.destroy(error);
    }
  });
  response.once("error", () => {
    stream.destroy();
  });
  response.once("close", () => {
    stream.destroy();
  });
  stream.pipe(response);
}

function proxyPreviewUpgrade(request, socket, head, {
  access,
  connectOrigin = "",
  proxyOrigin = "",
  reportWidenedCookieDomain,
  tracker,
  targetHost = "",
  targetOrigin = ""
}) {
  const requestUrl = previewRequestUrl(request, proxyOrigin || targetOrigin);
  if (!requestUrl) {
    rejectPreviewUpgrade(socket, {
      message: PREVIEW_BAD_ADDRESS_MESSAGE,
      statusCode: 400,
      statusMessage: "Bad Request"
    });
    return;
  }
  if (!access.admits(previewRequestToken(request, requestUrl, { proxyOrigin }))) {
    rejectPreviewUpgrade(socket);
    return;
  }
  const heldSession = previewRequestHeldSession(request, { proxyOrigin });
  const heldCookies = heldSession ? access.heldCookies(heldSession) : null;
  const cookieOptions = {
    holdCookie: (header) => Boolean(heldCookies?.hold(header, requestUrl.pathname)),
    proxyOrigin,
    reportWidenedCookieDomain
  };

  let targetUrl;
  try {
    targetUrl = targetRequestUrl(request.url, connectOrigin || targetOrigin);
  } catch (error) {
    rejectPreviewUpgrade(socket, {
      message: String(error?.message || error),
      statusCode: 400,
      statusMessage: "Bad Request"
    });
    return;
  }

  let settled = false;
  const requestFactory = targetUrl.protocol === "https:" ? httpsRequest : httpRequest;
  const upstreamRequest = requestFactory(targetUrl, {
    headers: proxyUpgradeHeaders(request.headers, targetUrl, {
      clientAddress: request.socket?.remoteAddress || "",
      heldCookies,
      proxyOrigin,
      targetHost
    }),
    method: request.method || "GET"
  });
  tracker.trackSocket(socket, "browser-upgrade");
  tracker.trackRequest(upstreamRequest, "upstream-upgrade-request");
  socket.on("error", (error) => {
    recordPreviewUpgradeSocketError("server.launchPreviewProxy.upgrade.browserSocketError")(error);
    upstreamRequest.destroy();
  });
  socket.on("close", () => {
    upstreamRequest.destroy();
  });

  upstreamRequest.on("upgrade", (upstreamResponse, upstreamSocket, upstreamHead) => {
    settled = true;
    bindPreviewProxySocketPair(socket, upstreamSocket, {
      tracker
    });
    safeSocketWrite(socket, upgradeResponseHead(upstreamResponse, cookieOptions));
    if (upstreamHead?.length) {
      safeSocketWrite(socket, upstreamHead);
    }
    if (head?.length && !upstreamSocket.destroyed && upstreamSocket.writable) {
      upstreamSocket.write(head);
    }
    upstreamSocket.pipe(socket).pipe(upstreamSocket);
  });

  upstreamRequest.on("response", (upstreamResponse) => {
    settled = true;
    upstreamResponse.on("error", () => socket.destroy());
    upstreamResponse.on("aborted", () => socket.destroy());
    socket.on("close", () => upstreamResponse.destroy());
    socket.on("end", () => upstreamResponse.destroy());
    safeSocketWrite(socket, upgradeResponseHead(upstreamResponse, cookieOptions));
    upstreamResponse.on("data", (chunk) => {
      safeSocketWrite(socket, chunk);
    });
    upstreamResponse.on("end", () => {
      if (!socket.destroyed && socket.writable) {
        socket.end();
      }
    });
  });

  upstreamRequest.on("error", (error) => {
    if (settled) {
      socket.destroy();
      return;
    }
    rejectPreviewUpgrade(socket, {
      message: `Launch preview WebSocket proxy failed: ${String(error?.message || error)}`,
      statusCode: 502,
      statusMessage: "Bad Gateway"
    });
  });

  upstreamRequest.end();
}

/**
 * The app's answer to a WebSocket upgrade, with its cookies as the Preview's other answers give them
 * (previewSetCookies): a held one is left out.
 * @param {import("node:http").IncomingMessage} response
 * @param {Parameters<typeof previewSetCookies>[1]} cookieOptions
 */
function upgradeResponseHead(response, cookieOptions) {
  const headers = [`HTTP/${response.httpVersion} ${response.statusCode} ${response.statusMessage || ""}`];
  const rawHeaders = Array.isArray(response.rawHeaders) ? response.rawHeaders : [];
  for (let index = 0; index < rawHeaders.length; index += 2) {
    const values = String(rawHeaders[index]).toLowerCase() === "set-cookie"
      ? previewSetCookies(String(rawHeaders[index + 1]), cookieOptions)
      : [rawHeaders[index + 1]];
    for (const value of values) {
      headers.push(`${rawHeaders[index]}: ${value}`);
    }
  }
  headers.push("", "");
  return headers.join("\r\n");
}

export {
  DEFAULT_PREVIEW_TARGET_RESTART_WAIT_MS,
  proxyPreviewRequest,
  proxyPreviewUpgrade
};
