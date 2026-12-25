import { BlockList, isIP } from "node:net";
import { resolveTrustedProxies } from "@jskit-ai/kernel/server/http";
/**
 * How a Studio request is checked: the server computes once, from its runtime
 * env, whether it was started with the localhost check bypassed.
 * @typedef {object} LocalStudioRequestCheck
 * @property {boolean} localhostCheckBypassed
 * @property {(address: unknown) => boolean} [trustedProxy] the proxies whose X-Forwarded-Proto is believed
 *   (requestScheme); unset, the server's own (serverTrustedProxy)
 */

// proxy-addr's range names, which Fastify's trustProxy, and so JSKIT's TRUSTED_PROXIES, takes beside addresses and
// ranges.
const PROXY_RANGE_NAMES = Object.freeze({
  linklocal: ["169.254.0.0/16", "fe80::/10"],
  loopback: ["127.0.0.0/8", "::1/128"],
  uniquelocal: ["10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16", "fc00::/7"]
});

/** An address as text, an IPv4-mapped IPv6 one as its IPv4 address, as proxy-addr compares them. */
function plainAddress(address) {
  const text = String(address ?? "").trim();
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/iu.exec(text);
  return mapped ? mapped[1] : text;
}

/**
 * A range's prefix length: its own, or an IPv4 netmask's (255.254.0.0 is 15); null for a single address, and -1 for
 * what is neither, or a netmask whose ones are not all before its zeros.
 * @param {string | undefined} mask what follows the range's "/" @param {number} family the address's
 */
function prefixLength(mask, family) {
  if (mask === undefined) return null;
  if (family === 4 && isIP(mask) === 4) {
    const bits = mask.split(".").map((part) => Number(part).toString(2).padStart(8, "0")).join("");
    return /^1*0*$/u.test(bits) ? bits.replace(/0+$/u, "").length : -1;
  }
  return /^\d+$/u.test(mask) ? Number(mask) : -1;
}

/**
 * Whether an address is one of the proxies `entries` name, in proxy-addr's syntax as JSKIT's resolveTrustedProxies
 * gives them: addresses, ranges (address/prefix length, or an IPv4 address/netmask) and the range names linklocal,
 * loopback and uniquelocal. An IPv4-mapped IPv6 address is its IPv4 address; what is no address is no proxy.
 * @param {string[]} entries
 * @returns {(address: unknown) => boolean}
 */
function trustedProxyTest(entries) {
  const list = new BlockList();
  for (const entry of entries.flatMap((one) => PROXY_RANGE_NAMES[one] ?? [one])) {
    const [given, mask, ...rest] = String(entry).split("/");
    const address = plainAddress(given);
    const family = isIP(address);
    const prefix = prefixLength(mask, family);
    if (family === 0 || rest.length > 0 || (prefix !== null && (prefix < 0 || prefix > (family === 4 ? 32 : 128)))) {
      throw new TypeError(`The proxy "${entry}" is not an address, a range or loopback, linklocal or uniquelocal.`);
    }
    const type = family === 4 ? "ipv4" : "ipv6";
    if (prefix === null) list.addAddress(address, type);
    else list.addSubnet(address, prefix, type);
  }
  return (address) => {
    const plain = plainAddress(address);
    const family = isIP(plain);
    return family !== 0 && list.check(plain, family === 4 ? "ipv4" : "ipv6");
  };
}

// readable-check: allow no-process-state - per-process: the trusted-proxy matcher built from this process's own environment
const serverProxies = { entries: "", test: /** @type {((address: unknown) => boolean) | null} */ (null) };

/**
 * The proxies this server believes: JSKIT's resolveTrustedProxies over the process's environment, the list server.js
 * gives Fastify's trustProxy (its runtime env spreads process.env). Built again only when that list changes.
 */
function serverTrustedProxy() {
  const entries = resolveTrustedProxies(process.env);
  if (!serverProxies.test || serverProxies.entries !== entries.join(",")) {
    serverProxies.test = trustedProxyTest(entries);
    serverProxies.entries = entries.join(",");
  }
  return serverProxies.test;
}

/**
 * The scheme the browser used for a request, "https" or "http", by one rule: a proxy's X-Forwarded-Proto is believed
 * only from the proxies the server trusts, its last value, as Fastify reads it. So a Fastify request's own
 * request.protocol (whose trustProxy has already decided) answers, a TLS socket is https, and a request without a
 * protocol (a socket's handshake, or a copy of a request) is judged by its peer: the header only from a trusted proxy
 * (`trustedProxy`, unset the server's own, serverTrustedProxy). Until 24 Dec 2026 the origin checks, a page's origin
 * and a Preview's public routing took any sender's header.
 * @param {{ headers?: Record<string, string | string[] | undefined>, protocol?: string, socket?: { encrypted?: boolean, remoteAddress?: string }, raw?: { socket?: { encrypted?: boolean, remoteAddress?: string } } }} request
 * @param {{ trustedProxy?: (address: unknown) => boolean }} [options]
 * @returns {"https" | "http"}
 */
function requestScheme(request, { trustedProxy } = {}) {
  if (typeof request.protocol === "string" && request.protocol) {
    return request.protocol === "https" ? "https" : "http";
  }
  if (request.socket?.encrypted === true || request.raw?.socket?.encrypted === true) return "https";
  const peer = request.socket?.remoteAddress || request.raw?.socket?.remoteAddress;
  if (!peer || !(trustedProxy ?? serverTrustedProxy())(peer)) return "http";
  const sent = [request.headers?.["x-forwarded-proto"] ?? []].flat().join(",");
  return sent.split(",").at(-1).trim().toLowerCase() === "https" ? "https" : "http";
}

function normalizeHostName(value = "") {
  const host = String(value || "").trim();
  if (!host) {
    return "";
  }
  const ipv6Host = /^\[([^\]]+)\](?::\d+)?$/u.exec(host);
  if (ipv6Host) {
    return ipv6Host[1];
  }
  // A bare IPv6 address is whole; only a name or IPv4 address may carry a port after its colon.
  return host.includes(":") && isIP(host) !== 6 ? host.split(":")[0] : host;
}

function isLoopbackAddress(value = "") {
  const normalized = normalizeHostName(value).toLowerCase();
  return !normalized ||
    normalized === "localhost" ||
    normalized === "::1" ||
    normalized === "0:0:0:0:0:0:0:1" ||
    (isIP(normalized) === 4 && normalized.startsWith("127.")) ||
    (isIP(normalized) === 6 && normalized.startsWith("::ffff:127."));
}

function hostFromOrigin(value = "") {
  const origin = String(value || "").trim();
  if (!origin) {
    return "";
  }
  try {
    return new URL(origin).hostname;
  } catch {
    return origin;
  }
}

function hasAuthenticatedVibe64User(request = {}) {
  const user = request.vibe64User;
  return Boolean(
    user &&
    typeof user === "object" &&
    (String(user.username || "").trim() || String(user.email || "").trim())
  );
}

/**
 * Whether the request's Origin is the origin it was sent to: its scheme (requestScheme) and its Host header.
 * @param {object} request
 * @param {{ trustedProxy?: (address: unknown) => boolean }} [options]
 */
function originMatchesRequest(request = {}, { trustedProxy } = {}) {
  const origin = request.headers?.origin;
  const host = request.headers?.host;
  if (typeof origin !== "string" || typeof host !== "string" || !origin || !host) {
    return false;
  }
  try {
    const originUrl = new URL(origin);
    const requestUrl = new URL(`${requestScheme(request, { trustedProxy })}://${host}`);
    return ["http:", "https:"].includes(originUrl.protocol) &&
      originUrl.origin === origin &&
      !requestUrl.username && !requestUrl.password && requestUrl.pathname === "/" &&
      !requestUrl.search && !requestUrl.hash && originUrl.origin === requestUrl.origin;
  } catch {
    return false;
  }
}

/**
 * Whether a WebSocket upgrade comes from this Studio's own page, or from a
 * local command-line client that sends no Origin and no signed-in session.
 * @param {object} request
 * @param {LocalStudioRequestCheck} check
 */
function isTrustedStudioWebSocketRequest(request, check) {
  if (request.headers?.origin !== undefined) {
    return originMatchesRequest(request, check) && isLocalStudioRequest(request, check);
  }
  // Local command-line clients may omit Origin; signed-in cookie sessions may not.
  return !hasAuthenticatedVibe64User(request) && isLocalStudioRequest(request, check);
}

/**
 * Whether a request is this computer's Studio: a signed-in person's, or one
 * whose address (the client behind any trusted proxy), Host header and origin
 * are all loopback, unless the server was started with the localhost check
 * bypassed.
 * @param {object} request
 * @param {LocalStudioRequestCheck} check
 */
function isLocalStudioRequest(request, { localhostCheckBypassed }) {
  if (localhostCheckBypassed) {
    return true;
  }
  if (hasAuthenticatedVibe64User(request)) {
    return true;
  }
  const remoteAddress = request.ip || request.socket?.remoteAddress || request.raw?.socket?.remoteAddress || "";
  // The Host this connection carries, as originMatchesRequest compares it. Behind a trusted proxy Fastify's
  // request.hostname is X-Forwarded-Host instead: here only output routing (a Preview's public address), and
  // a header that a proxy passing on its client's own would let that client choose.
  const host = request.headers?.host || "";
  const originHost = hostFromOrigin(request.headers?.origin);
  return isLoopbackAddress(remoteAddress) && isLoopbackAddress(host) && isLoopbackAddress(originHost);
}

/**
 * Answers 403 to a request that is not this computer's Studio.
 * @param {object} request
 * @param {object} reply
 * @param {LocalStudioRequestCheck & { message?: string }} options
 */
function requireLocalStudioRequest(request, reply, {
  localhostCheckBypassed,
  message = "This Studio route only accepts loopback requests."
}) {
  if (!isLocalStudioRequest(request, { localhostCheckBypassed })) {
    reply.code(403).send({
      ok: false,
      errors: [
        {
          code: "studio_local_request_required",
          message,
          repairCommand: "Open Studio on localhost or 127.0.0.1."
        }
      ]
    });
    return false;
  }
  return true;
}

export {
  isLocalStudioRequest,
  isLoopbackAddress,
  isTrustedStudioWebSocketRequest,
  normalizeHostName,
  originMatchesRequest,
  requestScheme,
  requireLocalStudioRequest,
  trustedProxyTest
};
