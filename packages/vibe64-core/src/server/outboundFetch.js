// The editor's one fetch for an address a person chose (an integration's server, a model server). It resolves the
// name itself, refuses an address the policy names before connecting, and connects to the address it checked, so a
// name that answers a public address to the check and an internal one to the connection (DNS rebinding) can't pass.
// Redirects are never followed: a redirect answer fails as fetch's `redirect: "error"` does. Given a cap, an answer
// larger than it is refused, by its declared length before any of it is read, or as it arrives.
import dns from "node:dns";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import { Readable } from "node:stream";
import { promisify } from "node:util";
import { internalWhy } from "@local/vibe64-deploy/probe";

const REFUSED_CODE = "VIBE64_OUTBOUND_ADDRESS_REFUSED";
const TOO_LARGE_CODE = "VIBE64_OUTBOUND_ANSWER_TOO_LARGE";
const NULL_BODY_STATUSES = new Set([101, 103, 204, 205, 304]);

/**
 * Where a cloud answers its instance metadata (link-local, AWS's IPv6 address, and NAT64's form of the IPv4 range).
 * An IPv4 address mapped into IPv6 is checked as its IPv4 address (net.BlockList does so).
 */
function metadataAddresses() {
  const list = new net.BlockList();
  list.addSubnet("169.254.0.0", 16, "ipv4");
  list.addSubnet("fe80::", 10, "ipv6");
  list.addAddress("fd00:ec2::254", "ipv6");
  list.addSubnet("64:ff9b::a9fe:0", 112, "ipv6");
  return list;
}

const METADATA_ADDRESSES = metadataAddresses();

/**
 * What an outbound fetch refuses, each a function of a host (an IP address, or a name as given) that answers why, or "".
 * `public`: anything but a public address (vibe64-deploy's internalWhy: loopback, private, link-local, unique-local,
 * this machine's own networks, and names only a local network answers), for an address any member may type.
 * `notMetadata`: only where clouds answer their metadata, for a server the owner runs, often on this computer (Ollama).
 */
const OUTBOUND_POLICIES = Object.freeze({
  public: internalWhy,
  notMetadata: (host) => net.isIP(host) && METADATA_ADDRESSES.check(host, net.isIPv6(host) ? "ipv6" : "ipv4")
    ? "a link-local address, where clouds answer their metadata"
    : ""
});

function refusal(host, address, why) {
  const at = address && address !== host ? `${host} resolves to ${address}, ${why}` : `${host} is ${why}`;
  return Object.assign(new Error(`${at}, which this editor does not connect to.`), { code: REFUSED_CODE, host, address, why });
}

function policyOf(name) {
  if (!Object.hasOwn(OUTBOUND_POLICIES, name)) throw new TypeError(`Unknown outbound address policy ${name}.`);
  return OUTBOUND_POLICIES[name];
}

/** A URL hostname as an address or a name: an IPv6 address's brackets removed. @param {string} hostname */
function hostOf(hostname) {
  return hostname.replace(/^\[(.*)\]$/u, "$1");
}

/**
 * Why the policy refuses a host, after resolving a name to every address it has, or "". A name that doesn't resolve
 * is not refused here: the request then fails as unreachable.
 * @param {string} hostname a URL's hostname (an IPv6 address in brackets or not)
 * @param {{ policy: keyof typeof OUTBOUND_POLICIES, lookup?: typeof dns.lookup }} options
 */
async function outboundAddressRefusal(hostname, { policy, lookup = dns.lookup }) {
  const host = hostOf(hostname);
  const refuse = policyOf(policy);
  const given = refuse(host);
  if (given || net.isIP(host)) return given ? refusal(host, "", given).message : "";
  let addresses = [];
  try {
    addresses = await promisify(lookup)(host, { all: true });
  } catch {
    return "";
  }
  const bad = addresses.map((one) => ({ address: one.address, why: refuse(one.address) })).find((one) => one.why);
  return bad ? refusal(host, bad.address, bad.why).message : "";
}

/** A connection's `lookup` that answers only addresses the policy allows, as dns.lookup does otherwise. */
function guardedLookup(refuse, lookup) {
  return (hostname, options, callback) => {
    const asked = typeof options === "object" && options ? options : { family: options };
    lookup(hostname, { ...asked, all: true }, (error, addresses) => {
      if (error) return callback(error);
      const bad = addresses.map((one) => ({ address: one.address, why: refuse(one.address) })).find((one) => one.why);
      if (bad) return callback(refusal(hostname, bad.address, bad.why));
      if (asked.all) return callback(null, addresses);
      return callback(null, addresses[0].address, addresses[0].family);
    });
  };
}

function requestBody(body) {
  if (body === undefined || body === null) return null;
  if (typeof body === "string" || body instanceof Uint8Array) return body;
  if (body instanceof URLSearchParams) return body.toString();
  if (body instanceof ArrayBuffer) return new Uint8Array(body);
  throw new TypeError("This fetch sends a string, bytes or form fields.");
}

function tooLarge(url, maxResponseBytes) {
  return Object.assign(
    new Error(`${url.host} answered with more than ${maxResponseBytes} bytes, more than this editor reads.`),
    { code: TOO_LARGE_CODE }
  );
}

/** The answer's body as a web stream, failing once more than `maxResponseBytes` have arrived (none: as it comes). */
function answerBody(response, url, maxResponseBytes) {
  const body = Readable.toWeb(response);
  if (!maxResponseBytes) return body;
  let size = 0;
  return body.pipeThrough(new TransformStream({
    transform(chunk, controller) {
      size += chunk.byteLength;
      if (size > maxResponseBytes) {
        response.destroy();
        controller.error(tooLarge(url, maxResponseBytes));
        return;
      }
      controller.enqueue(chunk);
    }
  }));
}

function fetchFailure(cause) {
  return Object.assign(
    new TypeError("fetch failed", { cause }),
    [REFUSED_CODE, TOO_LARGE_CODE].includes(cause?.code) ? { code: cause.code } : {}
  );
}

/**
 * A fetch for an address a person chose, held to an outbound address policy (OUTBOUND_POLICIES). It takes fetch's
 * arguments (method, headers, a string or bytes body, signal) and answers a Response. `maxResponseBytes` caps each
 * answer's body (OUTBOUND_ANSWER_TOO_LARGE past it); without one the caller reads to its own limit.
 * @param {{ policy: keyof typeof OUTBOUND_POLICIES, lookup?: typeof dns.lookup, maxResponseBytes?: number }} options
 * @returns {typeof fetch}
 */
function createOutboundFetch({ policy, lookup = dns.lookup, maxResponseBytes = 0 }) {
  const refuse = policyOf(policy);
  const connectLookup = guardedLookup(refuse, lookup);
  return async function outboundFetch(resource, init = {}) {
    const url = new URL(resource instanceof Request ? resource.url : String(resource));
    if (url.protocol !== "http:" && url.protocol !== "https:") throw fetchFailure(new Error(`${url.protocol} is not fetched.`));
    const host = hostOf(url.hostname);
    const given = refuse(host);
    if (given) throw fetchFailure(refusal(host, "", given));
    const signal = init.signal || null;
    if (signal) signal.throwIfAborted();
    const body = requestBody(init.body);
    const headers = Object.fromEntries(new Headers(init.headers || {}).entries());
    if (body !== null) headers["content-length"] = String(Buffer.byteLength(body));
    const transport = url.protocol === "https:" ? https : http;
    return new Promise((resolve, reject) => {
      const request = transport.request(url, {
        method: String(init.method || "GET").toUpperCase(),
        headers,
        lookup: connectLookup,
        ...(signal ? { signal } : {})
      }, (response) => {
        const status = response.statusCode || 0;
        if (status >= 300 && status < 400 && response.headers.location && init.redirect !== "manual") {
          response.resume();
          reject(fetchFailure(new Error("The server answered with a redirect, which is not followed.")));
          return;
        }
        const answerHeaders = new Headers();
        for (const [name, value] of Object.entries(response.headers)) {
          for (const one of Array.isArray(value) ? value : [value]) answerHeaders.append(name, String(one));
        }
        const declared = Number(response.headers["content-length"]);
        if (maxResponseBytes && Number.isFinite(declared) && declared > maxResponseBytes) {
          response.destroy();
          reject(fetchFailure(tooLarge(url, maxResponseBytes)));
          return;
        }
        const bodyStream = NULL_BODY_STATUSES.has(status) ? null : answerBody(response, url, maxResponseBytes);
        if (!bodyStream) response.resume();
        resolve(new Response(bodyStream, { status, statusText: response.statusMessage || "", headers: answerHeaders }));
      });
      request.on("error", (error) => reject(signal?.aborted ? signal.reason : fetchFailure(error)));
      request.end(body ?? undefined);
    });
  };
}

export {
  OUTBOUND_POLICIES,
  REFUSED_CODE as OUTBOUND_ADDRESS_REFUSED,
  TOO_LARGE_CODE as OUTBOUND_ANSWER_TOO_LARGE,
  createOutboundFetch,
  outboundAddressRefusal
};
