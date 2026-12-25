import { randomBytes, timingSafeEqual } from "node:crypto";
import { BROWSER_LOAN_SOCKET_PATH } from "@local/vibe64-browser-loan/shared";
import { MCP_PUBLIC_PATHS } from "@local/vibe64-colleague/server/mcp";

// A server on a TCP port is reachable by every process and Unix account on this
// computer, so loopback alone does not show a request is the person's. Each
// start makes a secret access key: the address Vibe64 prints carries it once,
// the server answers with a cookie, and every request and WebSocket upgrade
// must bring the cookie (or, from a development proxy, the header).
const LOCAL_ACCESS_TOKEN_ENV = "VIBE64_LOCAL_ACCESS_TOKEN";
const LOCAL_ACCESS_QUERY_PARAMETER = "vibe64-access";
const LOCAL_ACCESS_HEADER = "x-vibe64-local-access";
const LOCAL_ACCESS_MIN_TOKEN_LENGTH = 32;
// Health, and Colleague's MCP door with its OAuth paths, which an outside agent on this computer reaches without the
// page's cookie: each carries its own authority (a bearer token, a registration, a code and its verifier), and the
// person approves an agent on the Connected agents page, which needs the key as every page does.
const LOCAL_ACCESS_OPEN_PATHS = new Set(["/api/health", ...MCP_PUBLIC_PATHS]);
// The lent browser's socket, which the Vibe64 extension opens from its own origin, without the page's cookie: its
// route admits only the extension's origin, and the relay only a loan waiting to pair, with that loan's one-time code
// (packages/vibe64-browser-loan). Its path is compared as sent, so no other route's address can pass for it.
const LOCAL_ACCESS_OPEN_UPGRADE_PATHS = new Set([BROWSER_LOAN_SOCKET_PATH]);
// Open paths are compared as sent, never normalised: "/api/x/../../mcp" is not the MCP door, whatever a router makes of it.
const requestPath = (request) => String(request.url || "").split("?")[0];
const LOCAL_ACCESS_REFUSAL = Object.freeze({
  code: "vibe64_local_access_required",
  message: "Open Vibe64 from the address it printed when it started."
});
const LOCAL_ACCESS_BAD_ADDRESS = Object.freeze({
  code: "vibe64_request_address_invalid",
  message: "This address is not one Vibe64 can open."
});

/**
 * This start's key: the configured one (a development proxy or test harness
 * that must send it), otherwise a new random one.
 * @param {object} input
 * @param {Record<string, string | undefined>} input.env
 */
function resolveLocalAccessToken({ env }) {
  const configured = String(env[LOCAL_ACCESS_TOKEN_ENV] || "").trim();
  if (!configured) {
    return randomBytes(32).toString("base64url");
  }
  if (configured.length < LOCAL_ACCESS_MIN_TOKEN_LENGTH || !/^[A-Za-z0-9_-]+$/u.test(configured)) {
    const error = new Error(
      `${LOCAL_ACCESS_TOKEN_ENV} must be at least ${LOCAL_ACCESS_MIN_TOKEN_LENGTH} letters, digits, "-" or "_".`
    );
    error.code = "vibe64_local_access_token_invalid";
    throw error;
  }
  return configured;
}

/**
 * The key this start needs, or "" for none: a socket reaches only this user,
 * and a host that signs its people in serves them through its own proxy.
 * @param {object} input
 * @param {Record<string, string | undefined>} input.env
 * @param {{ transport: string }} input.listenTarget
 * @param {{ local?: boolean }} input.runtimeProfile
 * @param {boolean} [input.required] false only for a harness that starts the server in-process
 */
function localAccessTokenForStart({ env, listenTarget, runtimeProfile, required = true }) {
  return required && runtimeProfile.local === true && listenTarget.transport === "tcp"
    ? resolveLocalAccessToken({ env })
    : "";
}

/** Cookies ignore ports, so each port's server keeps its own cookie. */
function localAccessCookieName(port) {
  return `vibe64_local_access_${port}`;
}

function sameToken(candidate = "", token = "") {
  const given = Buffer.from(String(candidate || ""));
  const expected = Buffer.from(token);
  return expected.length > 0 && given.length === expected.length && timingSafeEqual(given, expected);
}

function requestCookie(request, name) {
  for (const part of String(request.headers.cookie || "").split(";")) {
    const separator = part.indexOf("=");
    if (separator > 0 && part.slice(0, separator).trim() === name) {
      return part.slice(separator + 1).trim();
    }
  }
  return "";
}

function hasLocalAccess(request, { cookieName, token }) {
  const header = request.headers[LOCAL_ACCESS_HEADER];
  return sameToken(requestCookie(request, cookieName), token) ||
    sameToken(Array.isArray(header) ? header[0] : header, token);
}

/** The address to open: the browser address with this start's key. */
function urlWithLocalAccessToken(url, token) {
  const parsed = new URL(url);
  parsed.searchParams.set(LOCAL_ACCESS_QUERY_PARAMETER, token);
  return parsed.href;
}

const LOCAL_ACCESS_REFUSAL_PAGE = `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Open Vibe64 from its own address</title></head>
<body style="font-family: system-ui, sans-serif; margin: 3rem auto; max-width: 36rem; padding: 0 1rem">
<h1 style="font-size: 1.25rem">Open Vibe64 from its own address</h1>
<p>${LOCAL_ACCESS_REFUSAL.message}</p>
</body>
</html>
`;

/** A person's browser opening a page (not an API call) is told in a page; every other caller gets the JSON refusal. */
function wantsPage(request, url) {
  return ["GET", "HEAD"].includes(request.method) && !url.pathname.startsWith("/api/") &&
    /\btext\/html\b/iu.test(String(request.headers.accept || ""));
}

function refuseRequest(response, { page = false } = {}) {
  const body = page ? LOCAL_ACCESS_REFUSAL_PAGE : JSON.stringify({ ok: false, errors: [LOCAL_ACCESS_REFUSAL] });
  response.writeHead(403, {
    "cache-control": "no-store",
    "content-length": Buffer.byteLength(body),
    "content-type": page ? "text/html; charset=utf-8" : "application/json; charset=utf-8"
  });
  response.end(body);
}

/**
 * The request's address, or null when its target is no address: `//` names a host but no address, and a port past
 * 65535 is none, yet Node's parser lets both through. Parsing one throws, and here, outside Fastify, the throw would end
 * the editor.
 * @param {import("node:http").IncomingMessage} request
 */
function requestAddress(request) {
  const target = request.url || "/";
  return URL.canParse(target, "http://localhost") ? new URL(target, "http://localhost") : null;
}

function refuseBadAddress(response) {
  const body = JSON.stringify({ ok: false, errors: [LOCAL_ACCESS_BAD_ADDRESS] });
  response.writeHead(400, {
    "cache-control": "no-store",
    connection: "close",
    "content-length": Buffer.byteLength(body),
    "content-type": "application/json; charset=utf-8"
  });
  response.end(body);
}

function refuseUpgrade(socket) {
  socket.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
  socket.destroy();
}

/**
 * Lets through only requests and upgrades that carry this start's key (health,
 * Colleague's MCP door and the lent browser's socket aside), before Fastify, its WebSocket routes or
 * realtime see them; a request whose target is no address gets 400 first. A GET bringing the key
 * in its address gets the cookie and goes to the same address without it.
 * @param {import("node:http").Server} server
 * @param {object} input
 * @param {string} input.token
 */
function requireLocalAccessToken(server, { token }) {
  const emit = server.emit;
  const cookieName = () => localAccessCookieName(server.address()?.port);
  server.emit = function emitWithLocalAccess(event, ...args) {
    if (event === "request") {
      const [request, response] = args;
      // Refused before the key is looked at: whoever sends it, no route could serve it.
      const url = requestAddress(request);
      if (!url) {
        refuseBadAddress(response);
        return true;
      }
      const access = { cookieName: cookieName(), token };
      if (LOCAL_ACCESS_OPEN_PATHS.has(requestPath(request)) || hasLocalAccess(request, access)) {
        return emit.call(this, event, ...args);
      }
      if (["GET", "HEAD"].includes(request.method) && sameToken(url.searchParams.get(LOCAL_ACCESS_QUERY_PARAMETER), token)) {
        url.searchParams.delete(LOCAL_ACCESS_QUERY_PARAMETER);
        response.writeHead(302, {
          "cache-control": "no-store",
          // One leading slash keeps the redirect on this server.
          location: `/${url.pathname.replace(/^\/+/u, "")}${url.search}`,
          "set-cookie": `${access.cookieName}=${token}; Path=/; HttpOnly; SameSite=Lax`
        });
        response.end();
        return true;
      }
      refuseRequest(response, { page: wantsPage(request, url) });
      return true;
    }
    if (event === "upgrade" && !LOCAL_ACCESS_OPEN_UPGRADE_PATHS.has(requestPath(args[0])) &&
      !hasLocalAccess(args[0], { cookieName: cookieName(), token })) {
      refuseUpgrade(args[1]);
      return true;
    }
    return emit.call(this, event, ...args);
  };
}

export {
  LOCAL_ACCESS_HEADER,
  LOCAL_ACCESS_QUERY_PARAMETER,
  LOCAL_ACCESS_TOKEN_ENV,
  localAccessCookieName,
  localAccessTokenForStart,
  requireLocalAccessToken,
  resolveLocalAccessToken,
  urlWithLocalAccessToken
};
