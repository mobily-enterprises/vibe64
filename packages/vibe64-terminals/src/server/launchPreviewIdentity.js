// Exchanges a managed app identity grant through the Preview proxy, once per grant.
import { AppError } from "@jskit-ai/kernel/server/runtime";

import { PREVIEW_IDENTITY_LOGOUT_OPERATION, verifyPreviewIdentityGrant } from "@local/vibe64-core/server/previewAuth";
import { vibe64ServerFault } from "@local/vibe64-core/server/serverResponses";
import { vibe64SessionDebugError, vibe64SessionDebugLog } from "@local/vibe64-runtime/server/sessionDebugLog";
import { previewSetCookies, previewTokenCookie } from "./launchPreviewHeaders.js";

const PREVIEW_IDENTITY_REQUEST_BODY_LIMIT_BYTES = 64 * 1024;
// readable-check: allow no-process-state - multi-instance gap: the Preview identity grants already used, which refuse a grant used twice, tracked
const consumedPreviewIdentityGrantNonces = new Map();

async function readStreamBuffer(stream, options = {}) {
  const {
    maxBytes = 0,
    tooLargeError = () => new Error("Stream is too large.")
  } = options;
  const chunks = [];
  let totalBytes = 0;
  for await (const chunk of stream) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    totalBytes += buffer.length;
    if (maxBytes > 0 && totalBytes > maxBytes) {
      throw tooLargeError();
    }
    chunks.push(buffer);
  }
  return Buffer.concat(chunks);
}

function requestBody(request, {
  maxBytes
}) {
  return readStreamBuffer(request, {
    maxBytes,
    tooLargeError: () => previewIdentityProxyError(
      "Preview identity request is too large.",
      "vibe64_preview_identity_request_too_large",
      413
    )
  });
}

async function previewIdentityRequestGrant(request) {
  const contentLength = Number(request.headers?.["content-length"] || 0);
  if (Number.isFinite(contentLength) && contentLength > PREVIEW_IDENTITY_REQUEST_BODY_LIMIT_BYTES) {
    throw previewIdentityProxyError(
      "Preview identity request is too large.",
      "vibe64_preview_identity_request_too_large",
      413
    );
  }
  const body = await requestBody(request, {
    maxBytes: PREVIEW_IDENTITY_REQUEST_BODY_LIMIT_BYTES
  });
  let payload;
  try {
    payload = JSON.parse(body.toString("utf8"));
  } catch {
    throw previewIdentityProxyError(
      "Preview identity request is invalid.",
      "vibe64_preview_identity_request_invalid",
      400
    );
  }
  const grant = String(payload?.grant || "").trim();
  if (!grant) {
    throw previewIdentityProxyError(
      "Preview identity grant is required.",
      "vibe64_preview_identity_grant_missing",
      400
    );
  }
  return grant;
}

function previewIdentityProxyError(message, code, statusCode = 400) {
  return new AppError(statusCode, message, { code });
}

/**
 * The refusal a failed exchange answers, as a raw proxy response that cannot leave it to the framework's 500: a refusal
 * keeps its words, and its own status or 400; the server's own fault (vibe64ServerFault: the Preview auth secret's file
 * unreadable, a crash) is logged and answered 500 in the proxy's words, since its message may name the host's paths.
 * @param {any} error
 */
function previewIdentityRefusal(error) {
  if (!vibe64ServerFault(error)) return error;
  vibe64SessionDebugLog("server.previewIdentity.fault", { error: vibe64SessionDebugError(error) }, { level: "warn" });
  return previewIdentityProxyError("Preview identity exchange failed.", "vibe64_preview_identity_exchange_failed", 500);
}

function previewIdentityErrorPayload(error, options = {}) {
  const {
    signedOut = false
  } = options;
  return {
    code: String(error.code || "vibe64_preview_identity_exchange_failed"),
    error: String(error.message || "Preview identity exchange failed."),
    ok: false,
    signedOut: signedOut === true
  };
}

function writePreviewIdentityJson(response, statusCode, payload = {}, setCookie = []) {
  const body = JSON.stringify(payload);
  const headers = {
    "Cache-Control": "no-store",
    "Connection": "close",
    "Content-Length": Buffer.byteLength(body),
    "Content-Type": "application/json; charset=utf-8"
  };
  if (setCookie.length > 0) {
    headers["Set-Cookie"] = setCookie;
  }
  response.writeHead(statusCode, headers);
  response.end(body);
}

function previewIdentityResult(payload = {}, selection = {}) {
  if (selection.operation === PREVIEW_IDENTITY_LOGOUT_OPERATION) {
    return {
      identity: null,
      ok: true
    };
  }
  const identityPayload = payload.identity && typeof payload.identity === "object" && !Array.isArray(payload.identity)
    ? payload.identity
    : payload;
  const selector = selection.subject?.selector || selection.selector || selection.subject?.identifiers?.[0] || {};
  return {
    identity: {
      displayName: String(identityPayload.displayName || identityPayload.name || "").trim(),
      email: String(identityPayload.email || (selector.type === "email" ? selector.value : "")).trim().toLowerCase(),
      login: String(identityPayload.login || (selector.type === "login" ? selector.value : "")).trim(),
      selector,
      userId: String(identityPayload.userId || "").trim(),
      username: String(identityPayload.username || "").trim()
    },
    ok: true
  };
}

/**
 * Uses a grant once: a grant used again, another preview's, or one older than its 60 s is refused.
 * @param {object} previewAuth the Preview's authorization scope
 * @param {{ now?: () => number }} [options] the clock, in milliseconds
 */
function createPreviewIdentityGrantConsumer(previewAuth = {}, { now = Date.now } = {}) {
  return function consume(grant = "") {
    const nowSeconds = Math.floor(now() / 1000);
    for (const [nonce, expiresAt] of consumedPreviewIdentityGrantNonces) {
      if (expiresAt <= nowSeconds) {
        consumedPreviewIdentityGrantNonces.delete(nonce);
      }
    }
    const verified = verifyPreviewIdentityGrant(grant, previewAuth, {
      nowSeconds
    });
    if (consumedPreviewIdentityGrantNonces.has(verified.nonce)) {
      throw previewIdentityProxyError(
        "Preview identity grant has already been used.",
        "vibe64_preview_identity_grant_replayed",
        409
      );
    }
    consumedPreviewIdentityGrantNonces.set(verified.nonce, verified.expiresAt);
    return { selection: verified.selection, worker: verified.worker };
  };
}

/**
 * @param {import("node:http").IncomingMessage} request
 * @param {import("node:http").ServerResponse} response
 * @param {object} options
 * @param {((grant: string) => { selection: object, worker: number }) | null} options.consumeIdentityGrant null when the
 *   Preview has no identity signing
 * @param {((input: object) => Promise<object>) | null} options.executePreviewIdentityCommand null when the Preview was launched without identity switching
 * @param {(header: string) => boolean} [options.holdCookie] keeps an app cookie the Preview holds for the page's held session
 * @param {(widened: { cookie: string, domain: string, host: string }) => void} options.reportWidenedCookieDomain logs a
 *   cookie Domain taken off, as for the Preview's other answers
 */
async function proxyPreviewIdentityExchange(request, response, {
  consumeIdentityGrant,
  executePreviewIdentityCommand,
  holdCookie,
  previewAuth = null,
  proxyOrigin = "",
  reportWidenedCookieDomain,
  token = ""
} = {}) {
  const setCookie = [];
  let signedOut = false;
  try {
    if (!consumeIdentityGrant) {
      throw previewIdentityProxyError(
        "This preview does not support identity switching.",
        "vibe64_preview_identity_unsupported",
        404
      );
    }
    const grant = await previewIdentityRequestGrant(request);
    const { selection, worker } = consumeIdentityGrant(grant);
    if (!executePreviewIdentityCommand) {
      throw previewIdentityProxyError(
        "Application preview identity command is unavailable. Restart the preview.",
        "vibe64_preview_identity_command_unavailable",
        409
      );
    }
    const commandResult = await executePreviewIdentityCommand({
      previewAuth,
      selection,
      worker
    });
    // The app's session cookies, as the Preview's other answers give them (previewSetCookies).
    const appSetCookie = Array.isArray(commandResult?.setCookie) ? commandResult.setCookie : [];
    setCookie.push(...previewSetCookies(appSetCookie, { holdCookie, proxyOrigin, reportWidenedCookieDomain }));
    signedOut = commandResult?.signedOut === true;
    if (commandResult?.ok !== true) {
      throw previewIdentityProxyError(
        String(commandResult?.error || "Application preview identity was rejected."),
        String(commandResult?.code || "vibe64_preview_identity_application_rejected"),
        Number(commandResult?.statusCode || 400)
      );
    }
    writePreviewIdentityJson(
      response,
      200,
      previewIdentityResult(commandResult, selection),
      [
        ...setCookie,
        previewTokenCookie(token, { proxyOrigin })
      ]
    );
  } catch (error) {
    const refusal = previewIdentityRefusal(error);
    writePreviewIdentityJson(
      response,
      Number.isInteger(refusal.statusCode) ? refusal.statusCode : 400,
      previewIdentityErrorPayload(refusal, {
        signedOut
      }),
      setCookie
    );
  }
}

export {
  createPreviewIdentityGrantConsumer,
  previewIdentityProxyError,
  proxyPreviewIdentityExchange,
  readStreamBuffer,
  writePreviewIdentityJson
};
