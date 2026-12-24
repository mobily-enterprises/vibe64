// The outside-service probe: before an environment uses a service that its host did not make (a PostgreSQL or MySQL
// database, a Redis, a bucket or a secrets store anywhere else), Vibe64 checks it from where the application will run,
// with the kind's own smallest proof. PostgreSQL and MySQL sign in and answer `SELECT 1`, Redis answers `PING`, a
// bucket answers a signed HEAD, and a secrets store (OpenBao or Vault) takes an AppRole sign-in, lets its token read
// its own path and round-trips a value through its transit key, trusting the private CA its `caCertificate` gives (the
// app's own trust) in place of the system's when it gives one. Every kind but a plain one is checked over TLS unless the caller says the service is local, and a
// service that is not local is never reached at an internal address (internalWhy). The answer is `{ ok, reason, words
// }`: `reason` one of PROBE_REASONS when it failed, and `words` plain English that names the host and never a
// credential. It uses Node's built-ins and the engine's own SigV4 signer alone, no package, so
// probeRunner.js beside it can run it wherever Node runs (PROBE_RUNNER_FILES).
import crypto from "node:crypto";
import dns from "node:dns";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import os from "node:os";
import tls from "node:tls";
import { promisify } from "node:util";

import { sha256Hex, signRequest } from "./adapters/aws/sigv4.js";

const PROBE_KINDS = Object.freeze(["postgresql", "mysql", "redis", "bucket", "secrets"]);
const PROBE_REASONS = Object.freeze(["unreachable", "refused", "no_tls", "internal", "not_found", "timeout", "invalid"]);
// What the runner needs where it runs, beside Node: these files, at these places relative to the package's src folder.
const PROBE_RUNNER_FILES = Object.freeze(["probeRunner.js", "probe.js", "adapters/aws/sigv4.js"]);
const PROBE_TIMEOUT_MS = 10_000;
const PROBE_TIMEOUT_MAX_MS = 120_000;
// The most a request on stdin, a server's line or an HTTP answer may hold: a probe reads nothing large.
const PROBE_REQUEST_MAX = 64 * 1024;
const LABELS = Object.freeze({
  bucket: "The bucket service",
  mysql: "MySQL",
  postgresql: "PostgreSQL",
  redis: "Redis",
  secrets: "The secrets store"
});
const DEFAULT_PORTS = Object.freeze({ mysql: 3306, postgresql: 5432, redis: 6379 });
// PostgreSQL's ReadyForQuery message, which ends each exchange.
const PG_READY_FOR_QUERY = String.fromCharCode(90);
// What a secrets store's transit round trip encrypts and decrypts: random bytes, under this context (a key derived per
// context needs one; one that isn't ignores it), never printed.
const TRANSIT_CONTEXT = Buffer.from("vibe64-probe").toString("base64");
const DNS_CODES = new Set(["ENOTFOUND", "EAI_AGAIN", "EAI_NONAME", "EAI_FAIL", "EAI_NODATA"]);
const NETWORK_CODES = new Set(["EHOSTUNREACH", "ENETUNREACH", "ETIMEDOUT", "EADDRNOTAVAIL", "EHOSTDOWN", "ENETDOWN"]);
const CLOSED_CODES = new Set(["ECONNRESET", "EPIPE", "PROBE_CLOSED"]);
const CERTIFICATE_CODES = new Set([
  "CERT_HAS_EXPIRED", "CERT_NOT_YET_VALID", "CERT_REVOKED", "CERT_UNTRUSTED", "CERT_REJECTED",
  "DEPTH_ZERO_SELF_SIGNED_CERT", "SELF_SIGNED_CERT_IN_CHAIN", "UNABLE_TO_GET_ISSUER_CERT", "UNABLE_TO_GET_ISSUER_CERT_LOCALLY",
  "UNABLE_TO_VERIFY_LEAF_SIGNATURE", "HOSTNAME_MISMATCH", "ERR_TLS_CERT_ALTNAME_INVALID"
]);
const pbkdf2 = promisify(crypto.pbkdf2);

/** A probe's failure, its reason and its words. */
class ProbeFailure extends Error {
  /** @param {string} reason @param {string} words */
  constructor(reason, words) {
    super(words);
    this.name = "ProbeFailure";
    this.reason = reason;
  }
}

// Where an outside service can't be: at an address of this machine, of a network it is on, or of the platform it runs
// on, which a person's settings could otherwise point the check, and the app, at. Refused: loopback, private, shared
// (carrier-grade NAT, which hosts' own networks use), link-local (where clouds answer their metadata), unique-local,
// multicast, documentation, benchmarking, reserved and unspecified addresses, an IPv4 one inside IPv6 (mapped, or
// NAT64's), any address of a network one of this machine's interfaces is on (its host's other machines'), and a name only a local network
// or a cloud's metadata answers (localhost, .local, .localdomain, .internal, .home.arpa, a name of one label). A name is
// resolved by the connection itself (its `lookup`), so the address checked is the one connected to.
const INTERNAL_V4 = Object.freeze([
  ["0.0.0.0", 8, "an unspecified address"], ["10.0.0.0", 8, "a private network address"],
  ["100.64.0.0", 10, "a shared network address (carrier-grade NAT)"], ["127.0.0.0", 8, "a loopback address"],
  ["169.254.0.0", 16, "a link-local address, where clouds answer their metadata"], ["172.16.0.0", 12, "a private network address"],
  ["192.0.0.0", 24, "a reserved address"], ["192.0.2.0", 24, "a documentation address"], ["192.168.0.0", 16, "a private network address"],
  ["198.18.0.0", 15, "a benchmarking address"], ["198.51.100.0", 24, "a documentation address"], ["203.0.113.0", 24, "a documentation address"],
  ["224.0.0.0", 4, "a multicast address"], ["240.0.0.0", 4, "a reserved address"]
]);
const INTERNAL_V6 = Object.freeze([
  ["::", 128, "an unspecified address"], ["::1", 128, "a loopback address"], ["100::", 64, "a discard address"],
  ["2001:db8::", 32, "a documentation address"], ["fc00::", 7, "a unique-local address"],
  ["fe80::", 10, "a link-local address, where clouds answer their metadata"], ["fec0::", 10, "a site-local address"],
  ["ff00::", 8, "a multicast address"]
]);
const INTERNAL_NAME = /(?:^|\.)(?:localhost|local|localdomain|internal|home\.arpa)$/u;

/** An IPv6 address's eight 16-bit words, or null. @param {string} address */
function ipv6Words(address) {
  let head = address.split("%")[0];
  const tail = [];
  const quad = /:(\d+\.\d+\.\d+\.\d+)$/u.exec(head);
  if (quad) {
    const parts = quad[1].split(".").map(Number);
    tail.push((parts[0] << 8) | parts[1], (parts[2] << 8) | parts[3]);
    head = `${head.slice(0, -quad[1].length)}0:0`;
  }
  const halves = head.split("::");
  const words = (part) => (part ? part.split(":").map((word) => Number.parseInt(word, 16)) : []);
  const left = words(halves[0]);
  const right = words(halves[1] ?? "");
  const all = halves.length === 2 ? [...left, ...Array(Math.max(0, 8 - left.length - right.length)).fill(0), ...right] : left;
  if (quad) all.splice(6, 2, ...tail);
  return all.length === 8 && all.every((word) => Number.isInteger(word) && word >= 0 && word <= 0xffff) ? all : null;
}

/** An address as a number, and its family's width. @param {string} address */
function addressNumber(address) {
  if (net.isIPv4(address)) return { bits: 32, value: address.split(".").reduce((sum, part) => (sum << 8n) | BigInt(Number(part)), 0n) };
  const words = net.isIPv6(address) ? ipv6Words(address) : null;
  return words ? { bits: 128, value: words.reduce((sum, word) => (sum << 16n) | BigInt(word), 0n) } : null;
}

/** Whether an address is in `base/prefix`. */
function inSubnet(address, base, prefix) {
  const one = addressNumber(address);
  const other = addressNumber(base);
  if (!one || !other || one.bits !== other.bits) return false;
  const shift = BigInt(one.bits - prefix);
  return (one.value >> shift) === (other.value >> shift);
}

/** The networks this machine's interfaces are on, but loopback: `[base, prefix]`. */
function ownNetworks() {
  return Object.values(os.networkInterfaces()).flat().filter((one) => one && !one.internal && typeof one.cidr === "string")
    .map((one) => [one.address, Number(one.cidr.split("/")[1])]);
}

/**
 * Why an outside service can't be at this address, or "": an internal range's words, or a network this machine is on.
 * @param {string} address an IP address
 */
function internalAddressWhy(address) {
  const words = net.isIPv6(address) ? ipv6Words(address) : null;
  // An IPv4 address inside IPv6, mapped (::ffff:a.b.c.d) or NAT64's (64:ff9b::a.b.c.d, and its local-use
  // 64:ff9b:1::a.b.c.d, RFC 8215), is its IPv4 address. A local-use NAT64 may put it elsewhere in the address (RFC 6052's
  // shorter prefixes), which can't be told from a public one: an address there that doesn't end in it is refused.
  const prefix = words ? words.slice(0, 6).join() : "";
  if (prefix === "0,0,0,0,0,65535" || prefix === "100,65435,0,0,0,0" || prefix === "100,65435,1,0,0,0") {
    return internalAddressWhy([words[6] >> 8, words[6] & 255, words[7] >> 8, words[7] & 255].join("."));
  }
  if (words && words[0] === 0x64 && words[1] === 0xff9b && words[2] === 1) return "a local-use NAT64 address that doesn't end in its IPv4 address";
  const found = (net.isIPv4(address) ? INTERNAL_V4 : INTERNAL_V6).find(([base, prefix]) => inSubnet(address, base, prefix));
  if (found) return found[2];
  return ownNetworks().some(([base, prefix]) => inSubnet(address, base, prefix)) ? "an address of a network this machine is on" : "";
}

/** Why an outside service can't be at this host, as given, or "". @param {string} host an address or a name */
function internalWhy(host) {
  if (net.isIP(host)) return internalAddressWhy(host);
  const name = host.toLowerCase().replace(/\.$/u, "");
  if (INTERNAL_NAME.test(name)) return "a name only a local network or a cloud's metadata service answers";
  return name.includes(".") ? "" : "a name of one label, which only a local network answers";
}

/** The refusal of an outside service at an internal host, or at a name that resolves to an internal address. */
function internalFailure(host, address, why) {
  const at = address && address !== host ? `${host} resolves to ${address}, ${why}` : `${host} is ${why}`;
  return new ProbeFailure("internal", `${at}: an outside service must be reached at a public address, so the check did not connect.`);
}

/**
 * A connection's `lookup` that refuses a name resolving to any internal address (internalAddressWhy), answering as
 * dns.lookup does otherwise. @param {typeof dns.lookup} resolve
 */
function guardedLookup(resolve) {
  return (hostname, options, callback) => {
    const asked = typeof options === "object" && options ? options : { family: options };
    resolve(hostname, { ...asked, all: true }, (error, addresses) => {
      if (error) return callback(error);
      const bad = addresses.map((one) => ({ ...one, why: internalAddressWhy(one.address) })).find((one) => one.why);
      if (bad) return callback(Object.assign(new Error(bad.why), { code: "PROBE_INTERNAL", address: bad.address, why: bad.why }));
      if (asked.all) return callback(null, addresses);
      return callback(null, addresses[0].address, addresses[0].family);
    });
  };
}

/** @param {unknown} value */
function text(value) {
  if (typeof value === "string") return value.trim();
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  return "";
}

/** @param {string} value */
function decoded(value) {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

/** `host:port`, an IPv6 address in brackets. @param {{ host: string, port: number }} target */
function whereOf({ host, port }) {
  return `${net.isIPv6(host) ? `[${host}]` : host}:${port}`;
}

/** @param {string} value @param {number} fallback @param {string} label */
function portOf(value, fallback, label) {
  if (!text(value)) return fallback;
  const port = Number(text(value));
  if (!Number.isInteger(port) || port < 1 || port > 65_535) throw new ProbeFailure("invalid", `${label}'s port must be a number from 1 to 65535.`);
  return port;
}

/** A URL's host, without an IPv6 address's brackets. @param {URL} url */
function hostOf(url) {
  return url.hostname.replace(/^\[(.*)\]$/u, "$1");
}

/** @param {string} value @param {string} label @param {string[]} schemes */
function urlOf(value, label, schemes) {
  let url;
  try {
    url = new URL(value);
  } catch {
    throw new ProbeFailure("invalid", `${label}'s url is not a valid address.`);
  }
  if (!schemes.includes(url.protocol)) {
    throw new ProbeFailure("invalid", `${label}'s url must start with ${schemes.map((scheme) => `${scheme}//`).join(" or ")}.`);
  }
  if (!hostOf(url)) throw new ProbeFailure("invalid", `${label}'s url names no host.`);
  return url;
}

/**
 * The TLS a database url asks for: "off", "" (not said), "on" (encrypted, the certificate not checked, as
 * sslmode=require), "verify-ca" (its issuer checked) or "verify" (its issuer and its name checked).
 * @param {string} kind @param {URLSearchParams} params
 */
function tlsModeOf(kind, params) {
  const pick = (...names) => names.map((name) => text(params.get(name)).toLowerCase()).find(Boolean) || "";
  const mode = kind === "postgresql" ? pick("sslmode") : pick("ssl-mode", "sslmode", "ssl_mode").replace(/_/gu, "-");
  const modes = {
    allow: "off", disable: "off", disabled: "off", "no-verify": "on", prefer: "", preferred: "", require: "on", required: "on",
    "verify-ca": "verify-ca", "verify-full": "verify", "verify-identity": "verify"
  };
  if (Object.hasOwn(modes, mode)) return modes[mode];
  const accept = pick("sslaccept");
  if (accept === "strict") return "verify";
  if (accept === "accept_invalid_certs") return "on";
  const ssl = pick("ssl");
  if (["0", "false"].includes(ssl)) return "off";
  return ssl ? "on" : "";
}

/**
 * Where a database is and how to sign in: from its `url`, or from host, port, database, username and password.
 * @param {"postgresql" | "mysql"} kind @param {Record<string, unknown>} values
 */
function databaseTarget(kind, values) {
  const label = LABELS[kind];
  const url = text(values.url);
  if (url) {
    const parsed = urlOf(url, label, kind === "postgresql" ? ["postgres:", "postgresql:"] : ["mysql:", "mariadb:"]);
    const username = decoded(parsed.username);
    if (!username) throw new ProbeFailure("invalid", `${label}'s url names no username.`);
    return {
      database: decoded(parsed.pathname.replace(/^\//u, "")),
      host: hostOf(parsed),
      password: decoded(parsed.password),
      port: portOf(parsed.port, DEFAULT_PORTS[kind], label),
      tlsMode: tlsModeOf(kind, parsed.searchParams),
      username
    };
  }
  const host = text(values.host);
  const username = text(values.username);
  if (!host || !username) {
    throw new ProbeFailure("invalid", `${label} needs its url, or its host, port, database, username and password.`);
  }
  return {
    database: text(values.database),
    host,
    password: typeof values.password === "string" ? values.password : text(values.password),
    port: portOf(text(values.port), DEFAULT_PORTS[kind], label),
    tlsMode: "",
    username
  };
}

/**
 * How a database connection is encrypted, or null when it is not: a url that turns TLS off is refused when TLS is
 * required, and otherwise TLS is used when required or asked for.
 */
function databaseTls(target, requireTls, label) {
  if (target.tlsMode === "off") {
    if (requireTls) throw new ProbeFailure("no_tls", `${label}'s url turns TLS off; an outside service needs it on (sslmode=require or verify-full).`);
    return null;
  }
  if (!target.tlsMode && !requireTls) return null;
  return { hostname: target.tlsMode === "verify", verify: target.tlsMode === "verify" || target.tlsMode === "verify-ca" };
}

/**
 * A socket's bytes as reads: `read(count)` answers exactly count bytes, `line()` up to and with the next CRLF; both
 * fail when the socket closes or errs. `release()` stops reading and answers what it held, before a TLS upgrade.
 * @param {import("node:net").Socket} socket
 */
function wireOf(socket) {
  let held = Buffer.alloc(0);
  let wanted = null;
  let failure = null;
  const settle = () => {
    if (!wanted) return;
    const size = wanted.size(held);
    if (size >= 0) {
      const { resolve } = wanted;
      wanted = null;
      const chunk = held.subarray(0, size);
      held = held.subarray(size);
      resolve(chunk);
    } else if (failure) {
      const { reject } = wanted;
      wanted = null;
      reject(failure);
    }
  };
  const listeners = {
    close: () => {
      failure ??= Object.assign(new Error("The connection closed."), { code: "PROBE_CLOSED" });
      settle();
    },
    data: (chunk) => {
      held = held.length ? Buffer.concat([held, chunk]) : chunk;
      if (held.length > PROBE_REQUEST_MAX * 16) failure ??= Object.assign(new Error("Too much data."), { code: "PROBE_TOO_LARGE" });
      settle();
    },
    error: (error) => {
      failure ??= error;
      settle();
    }
  };
  for (const [event, listener] of Object.entries(listeners)) socket.on(event, listener);
  const take = (size) => new Promise((resolve, reject) => {
    wanted = { reject, resolve, size };
    settle();
  });
  return {
    line: () => take((bytes) => {
      const end = bytes.indexOf("\r\n");
      return end < 0 ? (bytes.length > PROBE_REQUEST_MAX ? 0 : -1) : end + 2;
    }),
    read: (count) => take((bytes) => (bytes.length >= count ? count : -1)),
    release() {
      for (const [event, listener] of Object.entries(listeners)) socket.off(event, listener);
      return held;
    },
    socket,
    write: (bytes) => socket.write(bytes)
  };
}

/**
 * One probe's connections and deadline: everything it opens is closed when it ends, and all of it is stopped when the
 * time runs out or the caller's signal aborts.
 */
function sessionOf({ requireTls, timeoutMs, signal, lookup = dns.lookup, allowInternal = false }) {
  const controller = new AbortController();
  const sockets = new Set();
  const state = { stoppedByCaller: false };
  const stop = (byCaller) => {
    if (controller.signal.aborted) return;
    state.stoppedByCaller = byCaller;
    controller.abort();
    for (const socket of sockets) socket.destroy(Object.assign(new Error("The check stopped."), { code: "PROBE_STOPPED" }));
  };
  const timer = setTimeout(() => stop(false), timeoutMs);
  const onAbort = () => stop(true);
  signal?.addEventListener("abort", onAbort, { once: true });
  if (signal?.aborted) stop(true);
  const keep = (socket) => {
    sockets.add(socket);
    if (controller.signal.aborted) socket.destroy(Object.assign(new Error("The check stopped."), { code: "PROBE_STOPPED" }));
    return socket;
  };
  /** Waits for a socket's event, failing on its error. */
  const opened = (socket, event) => new Promise((resolve, reject) => {
    socket.once("error", reject);
    socket.once(event, () => {
      socket.off("error", reject);
      // A later error reaches the wire's reads; this keeps it from being thrown as an unhandled event meanwhile.
      socket.on("error", () => {});
      resolve(socket);
    });
  });
  // A service that is not local is refused at an internal host before anything connects, and at a name that resolves
  // to an internal address as it connects.
  const reach = (host) => {
    if (!requireTls || allowInternal) return {};
    const why = internalWhy(host);
    if (why) throw internalFailure(host, "", why);
    return { lookup: guardedLookup(lookup) };
  };
  const tlsOptions = (host, plan) => ({
    host,
    rejectUnauthorized: plan.verify,
    ...(net.isIP(host) ? {} : { servername: host }),
    ...(plan.hostname ? {} : { checkServerIdentity: () => undefined })
  });
  return {
    close() {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      for (const socket of sockets) socket.destroy();
    },
    async connect(host, port) {
      const socket = keep(net.connect({ host, port, ...reach(host) }));
      socket.setNoDelay(true);
      return wireOf(await opened(socket, "connect"));
    },
    async connectTls(host, port, plan) {
      return wireOf(await opened(keep(tls.connect({ host, port, ...reach(host), ...tlsOptions(host, plan) })), "secureConnect"));
    },
    reach,
    requireTls,
    signal: controller.signal,
    state,
    timeoutMs,
    async upgrade(wire, host, plan) {
      // Bytes a server sent before the handshake would be read as if they came over TLS: refuse them.
      if (wire.release().length) throw new ProbeFailure("invalid", "The server sent data before TLS began.");
      wire.socket.on("error", () => {});
      return wireOf(await opened(keep(tls.connect({ socket: wire.socket, ...tlsOptions(host, plan) })), "secureConnect"));
    }
  };
}

/** What a thrown error means, in a probe's reason and words. */
function failureOf(error, session, label, where, host) {
  if (error instanceof ProbeFailure) return error;
  if (session.signal.aborted) {
    return session.state.stoppedByCaller
      ? new ProbeFailure("timeout", `The check of ${label} at ${where} was stopped before it finished.`)
      : new ProbeFailure("timeout", `${label} at ${where} did not answer within ${Math.round(session.timeoutMs / 100) / 10} s.`);
  }
  const code = text(error?.code);
  if (code === "PROBE_INTERNAL") return internalFailure(host, error.address, error.why);
  if (DNS_CODES.has(code)) return new ProbeFailure("unreachable", `The name ${host} does not resolve from here.`);
  if (code === "ECONNREFUSED") return new ProbeFailure("unreachable", `Nothing answers at ${where}: the connection was refused.`);
  if (NETWORK_CODES.has(code)) return new ProbeFailure("unreachable", `The network cannot reach ${where} from here (${code}).`);
  if (CLOSED_CODES.has(code)) return new ProbeFailure("unreachable", `${label} at ${where} closed the connection before the check finished.`);
  if (CERTIFICATE_CODES.has(code) || code.startsWith("ERR_TLS_CERT")) {
    return new ProbeFailure("no_tls", `${label} at ${where} has a TLS certificate this check cannot trust (${code}).`);
  }
  if (code.startsWith("ERR_SSL") || code.startsWith("ERR_TLS") || code === "EPROTO") {
    return new ProbeFailure("no_tls", `${label} at ${where} did not complete a TLS handshake (${code}).`);
  }
  return new ProbeFailure("invalid", `The check of ${label} at ${where} failed (${code || text(error?.name) || "an unknown error"}).`);
}

/** @param {...(string | Buffer | number)} parts */
function bytes(...parts) {
  return Buffer.concat(parts.map((part) => (Buffer.isBuffer(part) ? part : Buffer.from(String(part), "utf8"))));
}

/** @param {string} value */
function cstring(value) {
  return bytes(value, Buffer.alloc(1));
}

/** @param {number} value */
function int32(value) {
  const buffer = Buffer.alloc(4);
  buffer.writeInt32BE(value);
  return buffer;
}

/** @param {Buffer} left @param {Buffer} right */
function xor(left, right) {
  return Buffer.from(left.map((byte, index) => byte ^ right[index % right.length]));
}

/** @param {string} algorithm @param {...(string | Buffer)} parts */
function digest(algorithm, ...parts) {
  const hash = crypto.createHash(algorithm);
  for (const part of parts) hash.update(part);
  return hash.digest();
}

/** @param {string | Buffer} key @param {string} data */
function hmac(key, data) {
  return crypto.createHmac("sha256", key).update(data).digest();
}

// PostgreSQL: the startup message, then cleartext, MD5 or SCRAM-SHA-256 sign-in, then a simple query.

/** @param {string} type @param {Buffer} body */
function pgPacket(type, body = Buffer.alloc(0)) {
  return bytes(type, int32(body.length + 4), body);
}

async function pgMessage(wire) {
  const head = await wire.read(5);
  const length = head.readInt32BE(1);
  if (length < 4 || length > PROBE_REQUEST_MAX * 16) throw new ProbeFailure("invalid", "The server does not speak PostgreSQL's protocol.");
  return { body: length > 4 ? await wire.read(length - 4) : Buffer.alloc(0), type: String.fromCharCode(head[0]) };
}

/** An ErrorResponse in words, by its SQLSTATE; the server's own message names the user, so it is left out. */
function pgError(body, where, target) {
  const fields = {};
  for (let index = 0; index < body.length && body[index] !== 0;) {
    const end = body.indexOf(0, index + 1);
    fields[String.fromCharCode(body[index])] = body.subarray(index + 1, end < 0 ? body.length : end).toString("utf8");
    index = end < 0 ? body.length : end + 1;
  }
  const state = fields.C || "";
  const message = (fields.M || "").toLowerCase();
  if (state === "28P01") return new ProbeFailure("refused", `PostgreSQL at ${where} refused the username and password.`);
  if (state === "28000" && message.includes("no encryption")) return new ProbeFailure("no_tls", `PostgreSQL at ${where} refuses connections without TLS.`);
  if (state === "3D000") return new ProbeFailure("not_found", `PostgreSQL at ${where} has no database ${target.database || "of that name"}.`);
  if (state === "53300" || state === "57P03") return new ProbeFailure("unreachable", `PostgreSQL at ${where} takes no connection now (${state}).`);
  return new ProbeFailure("refused", `PostgreSQL at ${where} refused the sign-in (SQLSTATE ${state || "unknown"}).`);
}

function scramClient(password) {
  const nonce = crypto.randomBytes(18).toString("base64");
  const firstBare = `n=,r=${nonce}`;
  let expected = null;
  return {
    first: `n,,${firstBare}`,
    async final(serverFirst) {
      const fields = Object.fromEntries(serverFirst.split(",").map((field) => [field.slice(0, 1), field.slice(2)]));
      const iterations = Number(fields.i);
      if (!fields.r?.startsWith(nonce) || !fields.s || !Number.isInteger(iterations) || iterations < 1 || iterations > 10_000_000) {
        throw new ProbeFailure("invalid", "The server's SCRAM sign-in is not one this check can answer.");
      }
      const salted = await pbkdf2(password, Buffer.from(fields.s, "base64"), iterations, 32, "sha256");
      const clientKey = hmac(salted, "Client Key");
      const withoutProof = `c=biws,r=${fields.r}`;
      const message = `${firstBare},${serverFirst},${withoutProof}`;
      expected = hmac(hmac(salted, "Server Key"), message).toString("base64");
      return `${withoutProof},p=${xor(clientKey, hmac(digest("sha256", clientKey), message)).toString("base64")}`;
    },
    proves(serverFinal) {
      return Boolean(expected) && serverFinal.split(",").some((field) => field === `v=${expected}`);
    }
  };
}

async function pgSignIn(wire, target, where) {
  let scram = null;
  for (;;) {
    const { body, type } = await pgMessage(wire);
    if (type === "E") throw pgError(body, where, target);
    if (type !== "R") continue;
    const code = body.readInt32BE(0);
    if (code === 0) return;
    if (code === 3) {
      wire.write(pgPacket("p", cstring(target.password)));
    } else if (code === 5) {
      const inner = digest("md5", target.password, target.username).toString("hex");
      wire.write(pgPacket("p", cstring(`md5${digest("md5", inner, body.subarray(4, 8)).toString("hex")}`)));
    } else if (code === 10) {
      if (!body.subarray(4).toString("utf8").split("\0").includes("SCRAM-SHA-256")) {
        throw new ProbeFailure("invalid", `PostgreSQL at ${where} asks for a sign-in this check does not speak.`);
      }
      scram = scramClient(target.password);
      wire.write(pgPacket("p", bytes(cstring("SCRAM-SHA-256"), int32(Buffer.byteLength(scram.first)), scram.first)));
    } else if (code === 11 && scram) {
      wire.write(pgPacket("p", bytes(await scram.final(body.subarray(4).toString("utf8")))));
    } else if (code === 12 && scram) {
      if (!scram.proves(body.subarray(4).toString("utf8"))) {
        throw new ProbeFailure("invalid", `PostgreSQL at ${where} did not prove it knows the password.`);
      }
    } else {
      throw new ProbeFailure("invalid", `PostgreSQL at ${where} asks for a sign-in this check does not speak (${code}).`);
    }
  }
}

async function probePostgresql(values, session) {
  const target = databaseTarget("postgresql", values);
  const where = whereOf(target);
  try {
    const plan = databaseTls(target, session.requireTls, LABELS.postgresql);
    let wire = await session.connect(target.host, target.port);
    if (plan) {
      wire.write(bytes(int32(8), int32(80_877_103)));
      if ((await wire.read(1)).toString("latin1") !== "S") {
        throw new ProbeFailure("no_tls", `PostgreSQL at ${where} does not offer TLS, which an outside service needs.`);
      }
      wire = await session.upgrade(wire, target.host, plan);
    }
    const parameters = ["user", target.username, "database", target.database || target.username, "application_name", "vibe64-probe"];
    const startup = bytes(int32(196_608), ...parameters.map(cstring), Buffer.alloc(1));
    wire.write(bytes(int32(startup.length + 4), startup));
    await pgSignIn(wire, target, where);
    for (let message = await pgMessage(wire); message.type !== PG_READY_FOR_QUERY; message = await pgMessage(wire)) {
      if (message.type === "E") throw pgError(message.body, where, target);
    }
    wire.write(pgPacket("Q", cstring("SELECT 1")));
    let rows = 0;
    for (let message = await pgMessage(wire); message.type !== PG_READY_FOR_QUERY; message = await pgMessage(wire)) {
      if (message.type === "E") throw pgError(message.body, where, target);
      if (message.type === "D") rows += 1;
    }
    wire.write(pgPacket("X"));
    if (rows !== 1) throw new ProbeFailure("invalid", `PostgreSQL at ${where} did not answer SELECT 1 with one row.`);
    return `PostgreSQL at ${where} accepted the sign-in ${plan ? "over TLS" : "without TLS"} and answered SELECT 1.`;
  } catch (error) {
    throw failureOf(error, session, LABELS.postgresql, where, target.host);
  }
}

// MySQL and MariaDB: the server's greeting, TLS when it is needed, the sign-in (mysql_native_password or
// caching_sha2_password, switched to when the server asks), then COM_QUERY.

const MYSQL = Object.freeze({
  CONNECT_WITH_DB: 0x8, LONG_PASSWORD: 0x1, MULTI_RESULTS: 0x2_0000, PLUGIN_AUTH: 0x8_0000, PROTOCOL_41: 0x200,
  SECURE_CONNECTION: 0x8000, SSL: 0x800, TRANSACTIONS: 0x2000
});

async function mysqlPacket(wire) {
  const head = await wire.read(4);
  const length = head.readUIntLE(0, 3);
  return { body: length ? await wire.read(length) : Buffer.alloc(0), sequence: head[3] };
}

/** @param {Buffer} body @param {number} sequence */
function mysqlFrame(body, sequence) {
  const head = Buffer.alloc(4);
  head.writeUIntLE(body.length, 0, 3);
  head[3] = sequence & 0xff;
  return bytes(head, body);
}

/** A sign-in method's answer to the server's nonce, or null for one this check does not speak. */
function mysqlScramble(plugin, password, nonce) {
  if (!password) return Buffer.alloc(0);
  if (plugin === "mysql_native_password") {
    const once = digest("sha1", password);
    return xor(once, digest("sha1", nonce, digest("sha1", once)));
  }
  if (plugin === "caching_sha2_password") {
    const once = digest("sha256", password);
    return xor(once, digest("sha256", digest("sha256", once), nonce));
  }
  return null;
}

/** An ERR packet in words, by its error number; the server's own message names the user, so it is left out. */
function mysqlError(body, where, target) {
  const code = body.length >= 3 ? body.readUInt16LE(1) : 0;
  if (code === 1045) return new ProbeFailure("refused", `MySQL at ${where} refused the username and password.`);
  if (code === 1044) return new ProbeFailure("refused", `MySQL at ${where} refused access to database ${target.database}.`);
  if (code === 1049) return new ProbeFailure("not_found", `MySQL at ${where} has no database ${target.database}.`);
  if (code === 3159) return new ProbeFailure("no_tls", `MySQL at ${where} refuses connections without TLS.`);
  if (code === 1040 || code === 1129) return new ProbeFailure("unreachable", `MySQL at ${where} takes no connection now (error ${code}).`);
  return new ProbeFailure("refused", `MySQL at ${where} refused the sign-in (error ${code || "unknown"}).`);
}

function mysqlGreeting(body, where) {
  if (body[0] !== 10) throw new ProbeFailure("invalid", `The server at ${where} does not speak MySQL's protocol.`);
  let index = body.indexOf(0, 1) + 1;
  const first = body.subarray(index + 4, index + 12);
  index += 13;
  let capabilities = body.readUInt16LE(index);
  index += 2;
  let nonce = first;
  let plugin = "mysql_native_password";
  if (body.length > index) {
    capabilities |= body.readUInt16LE(index + 3) << 16;
    const dataLength = body[index + 5];
    index += 16;
    const restLength = Math.max(13, dataLength - 8);
    nonce = bytes(first, body.subarray(index, index + restLength - 1));
    index += restLength;
    if (capabilities & MYSQL.PLUGIN_AUTH) plugin = body.subarray(index, body.indexOf(0, index) < 0 ? body.length : body.indexOf(0, index)).toString("latin1");
  }
  return { capabilities, nonce, plugin };
}

/** The client's capabilities, its largest packet and its character set (utf8mb4): the SSL request's and the sign-in's head. */
function mysqlHead(greeting, target, secure) {
  const flags = MYSQL.LONG_PASSWORD | MYSQL.PROTOCOL_41 | MYSQL.SECURE_CONNECTION | MYSQL.TRANSACTIONS | MYSQL.MULTI_RESULTS
    | (greeting.capabilities & MYSQL.PLUGIN_AUTH) | (secure ? MYSQL.SSL : 0)
    | (target.database ? greeting.capabilities & MYSQL.CONNECT_WITH_DB : 0);
  const head = Buffer.alloc(32);
  head.writeUInt32LE(flags >>> 0, 0);
  head.writeUInt32LE(0x100_0000, 4);
  head[8] = 45;
  return { flags, head };
}

async function mysqlSignIn(wire, target, where, greeting, secure, firstSequence) {
  const usable = mysqlScramble(greeting.plugin, target.password, greeting.nonce) ? greeting.plugin : "mysql_native_password";
  const scramble = mysqlScramble(usable, target.password, greeting.nonce);
  const { flags, head } = mysqlHead(greeting, target, secure);
  wire.write(mysqlFrame(bytes(
    head, cstring(target.username), Buffer.from([scramble.length]), scramble,
    flags & MYSQL.CONNECT_WITH_DB ? cstring(target.database) : Buffer.alloc(0),
    flags & MYSQL.PLUGIN_AUTH ? cstring(usable) : Buffer.alloc(0)
  ), firstSequence));
  let nonce = greeting.nonce;
  for (;;) {
    const { body, sequence } = await mysqlPacket(wire);
    const reply = (answer) => wire.write(mysqlFrame(answer, sequence + 1));
    if (body[0] === 0x00) return;
    if (body[0] === 0xff) throw mysqlError(body, where, target);
    if (body[0] === 0xfe) {
      const end = body.indexOf(0, 1);
      const plugin = body.subarray(1, end).toString("latin1");
      nonce = body.subarray(end + 1, body.at(-1) === 0 ? body.length - 1 : body.length);
      const answer = mysqlScramble(plugin, target.password, nonce);
      if (!answer) throw new ProbeFailure("invalid", `MySQL at ${where} asks for the sign-in method ${plugin}, which this check does not speak.`);
      reply(answer);
    } else if (body[0] === 0x01 && body[1] === 0x04) {
      // caching_sha2_password's full sign-in: the password itself over TLS, or sealed with the server's own key.
      if (secure) {
        reply(cstring(target.password));
      } else {
        reply(Buffer.from([0x02]));
        const key = await mysqlPacket(wire);
        if (key.body[0] !== 0x01) throw mysqlError(key.body, where, target);
        const sealed = crypto.publicEncrypt({ key: key.body.subarray(1).toString("latin1"), padding: crypto.constants.RSA_PKCS1_OAEP_PADDING },
          xor(cstring(target.password), nonce));
        wire.write(mysqlFrame(sealed, key.sequence + 1));
      }
    } else if (body[0] !== 0x01) {
      throw new ProbeFailure("invalid", `MySQL at ${where} answered the sign-in in a way this check does not understand.`);
    }
  }
}

async function probeMysql(values, session) {
  const target = databaseTarget("mysql", values);
  const where = whereOf(target);
  try {
    const plan = databaseTls(target, session.requireTls, LABELS.mysql);
    let wire = await session.connect(target.host, target.port);
    const first = await mysqlPacket(wire);
    if (first.body[0] === 0xff) throw mysqlError(first.body, where, target);
    const greeting = mysqlGreeting(first.body, where);
    if (!(greeting.capabilities & MYSQL.PROTOCOL_41)) throw new ProbeFailure("invalid", `MySQL at ${where} is too old for this check.`);
    let sequence = first.sequence + 1;
    if (plan) {
      if (!(greeting.capabilities & MYSQL.SSL)) throw new ProbeFailure("no_tls", `MySQL at ${where} does not offer TLS, which an outside service needs.`);
      wire.write(mysqlFrame(mysqlHead(greeting, target, true).head, sequence));
      sequence += 1;
      wire = await session.upgrade(wire, target.host, plan);
    }
    await mysqlSignIn(wire, target, where, greeting, Boolean(plan), sequence);
    wire.write(mysqlFrame(bytes(Buffer.from([0x03]), "SELECT 1"), 0));
    const head = await mysqlPacket(wire);
    if (head.body[0] === 0xff) throw mysqlError(head.body, where, target);
    const columns = head.body[0];
    if (columns !== 1) throw new ProbeFailure("invalid", `MySQL at ${where} did not answer SELECT 1 with one column.`);
    let rows = 0;
    let ends = 0;
    while (ends < 2) {
      const { body } = await mysqlPacket(wire);
      if (body[0] === 0xff) throw mysqlError(body, where, target);
      if (body[0] === 0xfe && body.length < 9) ends += 1;
      else if (ends === 1) rows += 1;
    }
    wire.write(mysqlFrame(Buffer.from([0x01]), 0));
    if (rows !== 1) throw new ProbeFailure("invalid", `MySQL at ${where} did not answer SELECT 1 with one row.`);
    return `MySQL at ${where} accepted the sign-in ${plan ? "over TLS" : "without TLS"} and answered SELECT 1.`;
  } catch (error) {
    throw failureOf(error, session, LABELS.mysql, where, target.host);
  }
}

// Redis: AUTH when the url holds a password, SELECT when it names a database, then PING.

/** @param {...string} parts */
function resp(...parts) {
  return bytes(`*${parts.length}\r\n`, ...parts.flatMap((part) => [`$${Buffer.byteLength(part)}\r\n`, part, "\r\n"]));
}

async function probeRedis(values, session) {
  const label = LABELS.redis;
  const url = text(values.url);
  if (!url) throw new ProbeFailure("invalid", "Redis needs its url.");
  const parsed = urlOf(url, label, ["redis:", "rediss:"]);
  const target = { host: hostOf(parsed), port: portOf(parsed.port, DEFAULT_PORTS.redis, label) };
  const where = whereOf(target);
  const secure = parsed.protocol === "rediss:";
  if (!secure && session.requireTls) {
    throw new ProbeFailure("no_tls", `Redis at ${where} is addressed as redis://; an outside Redis needs TLS, as rediss://.`);
  }
  try {
    const wire = secure ? await session.connectTls(target.host, target.port, { hostname: true, verify: true }) : await session.connect(target.host, target.port);
    const ask = async (...parts) => {
      wire.write(resp(...parts));
      return (await wire.line()).toString("utf8").trim();
    };
    const username = decoded(parsed.username);
    const password = decoded(parsed.password);
    if (password) {
      const answer = await ask("AUTH", ...(username && username !== "default" ? [username] : []), password);
      if (answer.startsWith("-")) throw new ProbeFailure("refused", `Redis at ${where} refused the password.`);
    }
    const database = parsed.pathname.replace(/^\//u, "");
    if (database && database !== "0") {
      if (!/^\d+$/u.test(database)) throw new ProbeFailure("invalid", "Redis's url names a database that is not a number.");
      if ((await ask("SELECT", database)).startsWith("-")) throw new ProbeFailure("not_found", `Redis at ${where} has no database ${database}.`);
    }
    const pong = await ask("PING");
    if (/^-(NOAUTH|WRONGPASS|NOPERM)/u.test(pong)) throw new ProbeFailure("refused", `Redis at ${where} asks for a password the url does not give, or refuses it.`);
    if (pong !== "+PONG") throw new ProbeFailure("invalid", `Redis at ${where} did not answer PING.`);
    wire.write(resp("QUIT"));
    return `Redis at ${where} answered PING ${secure ? "over TLS" : "without TLS"}.`;
  } catch (error) {
    throw failureOf(error, session, label, where, target.host);
  }
}

// HTTP, for a bucket and a secrets store: one request, no redirect followed, its answer read up to a small limit.

function request(session, url, { body, ca = "", headers = {}, method = "GET" } = {}) {
  return new Promise((resolve, reject) => {
    const client = url.protocol === "https:" ? https : http;
    const trust = ca && url.protocol === "https:" ? { ca } : {};
    const call = client.request(url, { agent: false, headers, method, signal: session.signal, ...trust, ...session.reach(hostOf(url)) }, (response) => {
      const chunks = [];
      let size = 0;
      response.on("data", (chunk) => {
        size += chunk.length;
        if (size <= PROBE_REQUEST_MAX) chunks.push(chunk);
      });
      response.on("end", () => {
        let json = null;
        try {
          json = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        } catch { /* Not every answer is JSON. */ }
        resolve({ headers: response.headers, json, status: response.statusCode || 0 });
      });
      response.on("error", reject);
    });
    call.on("error", reject);
    call.end(body);
  });
}

/** An HTTP service's address: https unless the caller says the service is local. */
function httpTarget(value, label, requireTls) {
  const raw = text(value);
  if (!raw) throw new ProbeFailure("invalid", `${label} needs its address.`);
  const url = urlOf(/^[a-z][a-z0-9+.-]*:\/\//iu.test(raw) ? raw : `https://${raw}`, label, ["https:", "http:"]);
  const target = { host: hostOf(url), port: Number(url.port) || (url.protocol === "https:" ? 443 : 80) };
  if (url.protocol !== "https:" && requireTls) {
    throw new ProbeFailure("no_tls", `${label} at ${whereOf(target)} is addressed as http://; an outside service needs https://.`);
  }
  return { secure: url.protocol === "https:", target, url };
}

async function probeBucket(values, session) {
  const label = LABELS.bucket;
  const { secure, target, url } = httpTarget(values.endpoint, label, session.requireTls);
  const where = whereOf(target);
  const bucket = text(values.bucket);
  const region = text(values.region);
  const accessKeyId = text(values.accessKeyId);
  const secretAccessKey = typeof values.secretAccessKey === "string" ? values.secretAccessKey : "";
  if (!bucket || !region || !accessKeyId || !secretAccessKey) {
    throw new ProbeFailure("invalid", "A bucket needs its bucket, region, endpoint, access key id and secret access key.");
  }
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,254}$/u.test(bucket)) throw new ProbeFailure("invalid", "The bucket's name is not one S3 allows.");
  try {
    // Path-style addressing, which every S3 service answers: the endpoint's own path, then the bucket.
    const address = new URL(`${url.pathname.replace(/\/+$/u, "")}/${bucket}`, url.origin);
    const payloadHash = sha256Hex("");
    const signed = signRequest({
      credentials: { accessKeyId, secretAccessKey }, headers: { "x-amz-content-sha256": payloadHash }, method: "HEAD",
      payloadHash, region, service: "s3", url: address.href
    });
    const { headers, status } = await request(session, address, { headers: { ...signed.headers, host: address.host }, method: "HEAD" });
    const via = secure ? "over TLS" : "without TLS";
    if (status === 200) return `The bucket ${bucket} at ${where} answered a signed request ${via}.`;
    if (status === 301 || (status === 400 && headers["x-amz-bucket-region"])) {
      throw new ProbeFailure("invalid", `The bucket ${bucket} at ${where} is in region ${text(headers["x-amz-bucket-region"]) || "another region"}, not ${region}.`);
    }
    if (status === 403 || status === 401) {
      throw new ProbeFailure("refused", `${label} at ${where} refused the access key, or the key may not use the bucket ${bucket}.`);
    }
    if (status === 404) throw new ProbeFailure("not_found", `${label} at ${where} has no bucket ${bucket}.`);
    if (status >= 500) throw new ProbeFailure("unreachable", `${label} at ${where} answered with a server error (${status}).`);
    throw new ProbeFailure("invalid", `${label} at ${where} answered the request with status ${status}; check the endpoint and region.`);
  } catch (error) {
    throw failureOf(error, session, label, where, target.host);
  }
}

/**
 * A secrets store's transit part: a random value encrypted with the transit key, then decrypted to the same bytes,
 * under a test context. A failure says it was the transit part, and which step; neither value is ever said.
 */
async function transitRoundTrip({ session, api, ca, headers, label, where, transitMount, transitKey }) {
  const route = (action) => api(`${transitMount.split("/").map(encodeURIComponent).join("/")}/${action}/${encodeURIComponent(transitKey)}`);
  const ask = (action, body) => request(session, route(action), {
    body: JSON.stringify({ ...body, context: TRANSIT_CONTEXT }), ca, headers: { ...headers, "content-type": "application/json" }, method: "POST"
  });
  const refused = (step, answer) => {
    const said = (Array.isArray(answer.json?.errors) ? answer.json.errors.join(" ") : "").toLowerCase();
    const at = `${label} at ${where} signed in and read its path, but its transit key ${transitKey} under ${transitMount}`;
    if (answer.status === 403) return new ProbeFailure("refused", `${at} may not ${step} with it.`);
    if (answer.status === 404 || /not found|no handler|unsupported path/u.test(said)) {
      return new ProbeFailure("not_found", `${at} isn't there: no transit engine at ${transitMount}, or no key ${transitKey} in it.`);
    }
    if (answer.status >= 500) return new ProbeFailure("unreachable", `${at} could not ${step} now (${answer.status}).`);
    return new ProbeFailure("invalid", `${at} answered the transit ${step} with status ${answer.status}.`);
  };
  const plaintext = crypto.randomBytes(24).toString("base64");
  const encrypted = await ask("encrypt", { plaintext });
  const ciphertext = text(encrypted.json?.data?.ciphertext);
  if (encrypted.status !== 200 || !ciphertext) throw refused("encrypt", encrypted);
  const decrypted = await ask("decrypt", { ciphertext });
  if (decrypted.status !== 200) throw refused("decrypt", decrypted);
  if (text(decrypted.json?.data?.plaintext) !== plaintext) {
    throw new ProbeFailure("invalid", `${label} at ${where}: its transit key ${transitKey} under ${transitMount} decrypted the test value to other bytes.`);
  }
}

async function probeSecrets(values, session) {
  const label = LABELS.secrets;
  const { secure, target, url } = httpTarget(values.url, label, session.requireTls);
  const where = whereOf(target);
  const mount = text(values.mount).replace(/^\/+|\/+$/gu, "");
  const path = text(values.path).replace(/^\/+|\/+$/gu, "");
  const roleId = text(values.roleId);
  const secretId = typeof values.secretId === "string" ? values.secretId : "";
  const transitMount = text(values.transitMount).replace(/^\/+|\/+$/gu, "");
  const transitKey = text(values.transitKey);
  if (!mount || !path || !roleId || !secretId || !transitMount || !transitKey) {
    throw new ProbeFailure("invalid", "A secrets store needs its url, mount, path, role id, secret id, transit mount and transit key.");
  }
  const ca = typeof values.caCertificate === "string" ? values.caCertificate.trim() : "";
  if (ca) {
    try {
      // Its first certificate read whole, and every one of them taken as a CA (a bundle may hold several).
      new crypto.X509Certificate(ca);
      tls.createSecureContext({ ca });
    } catch {
      throw new ProbeFailure("invalid", "The secrets store's CA certificate is not a PEM certificate: give its private CA's certificate, or nothing when its TLS has a public CA's.");
    }
  }
  const api = (route) => new URL(`${url.pathname.replace(/\/+$/u, "")}/v1/${route}`, url.origin);
  const encodedPath = (route) => route.split("/").map(encodeURIComponent).join("/");
  try {
    const login = await request(session, api("auth/approle/login"), {
      body: JSON.stringify({ role_id: roleId, secret_id: secretId }), ca, headers: { "content-type": "application/json" }, method: "POST"
    });
    if (login.status === 400 || login.status === 403) throw new ProbeFailure("refused", `${label} at ${where} refused the role id and secret id.`);
    if (login.status === 404) throw new ProbeFailure("not_found", `${label} at ${where} has no AppRole sign-in (auth/approle).`);
    if (login.status >= 500) throw new ProbeFailure("unreachable", `${label} at ${where} cannot sign anyone in now (${login.status}; it may be sealed).`);
    const token = text(login.json?.auth?.client_token);
    if (login.status !== 200 || !token) throw new ProbeFailure("invalid", `${label} at ${where} answered the sign-in with status ${login.status}.`);
    const headers = { "x-vault-token": token };
    try {
      // The token reads its own path: a list of its secrets there (404 while it holds none yet).
      const listed = await request(session, api(`${encodedPath(mount)}/metadata/${encodedPath(path)}/?list=true`), { ca, headers });
      if (listed.status === 403) {
        const probePath = `${mount}/data/${path}/probe`;
        const granted = await request(session, api("sys/capabilities-self"), {
          body: JSON.stringify({ paths: [probePath] }), ca, headers: { ...headers, "content-type": "application/json" }, method: "POST"
        });
        const capabilities = [granted.json?.[probePath], granted.json?.capabilities, granted.json?.data?.[probePath]].find(Array.isArray) || [];
        if (!capabilities.includes("read") && !capabilities.includes("root")) {
          throw new ProbeFailure("refused", `${label} at ${where} signed in, but its token may not read its path under ${mount}.`);
        }
      } else if (listed.status !== 200 && listed.status !== 404) {
        throw new ProbeFailure(listed.status >= 500 ? "unreachable" : "invalid", `${label} at ${where} answered the read of its path with status ${listed.status}.`);
      }
      await transitRoundTrip({ session, api, ca, headers, label, where, transitMount, transitKey });
    } finally {
      // The probe's token is given back at once, so no probe leaves one behind.
      await request(session, api("auth/token/revoke-self"), { ca, headers, method: "POST" }).catch(() => undefined);
    }
    return `${label} at ${where} accepted the AppRole sign-in ${secure ? "over TLS" : "without TLS"}, its token read its own path, and its `
      + `transit key ${transitKey} encrypted and decrypted a test value.`;
  } catch (error) {
    throw failureOf(error, session, label, where, target.host);
  }
}

const PROBES = Object.freeze({ bucket: probeBucket, mysql: probeMysql, postgresql: probePostgresql, redis: probeRedis, secrets: probeSecrets });

/** Every credential among a service's values, and a url's password, for the words never to hold one. */
function credentialsOf(values) {
  const found = [];
  for (const [name, value] of Object.entries(values)) {
    if (typeof value !== "string" || value.length < 3) continue;
    if (["password", "secretAccessKey", "secretId", "accessKeyId", "url"].includes(name)) found.push(value);
    if (name === "url") {
      try {
        const password = decoded(new URL(value).password);
        if (password.length >= 3) found.push(password, encodeURIComponent(password));
      } catch { /* Not an address: the whole value is hidden already. */ }
    }
  }
  return found.sort((left, right) => right.length - left.length);
}

/**
 * Checks a service from here with its kind's smallest proof.
 * @param {object} request
 * @param {string} request.kind one of PROBE_KINDS
 * @param {Record<string, unknown>} request.values the service's values by the kind's binding semantics
 * @param {boolean} [request.requireTls] false only for a service its own host made on a private network, which is then
 *   neither required to use TLS nor refused at an internal address
 * @param {number} [request.timeoutMs]
 * @param {AbortSignal} [request.signal]
 * @param {typeof dns.lookup} [request.lookup] how names resolve, dns.lookup's shape (tests give their own)
 * @param {boolean} [request.allowInternal] true only for a check of a service on this machine's own network that is
 *   still checked as an outside one, over TLS (a proof against servers it started); never taken from a runner's request
 * @returns {Promise<{ ok: boolean, reason: string | null, words: string }>}
 */
async function probeResource({ kind, values, requireTls = true, timeoutMs = PROBE_TIMEOUT_MS, signal, lookup, allowInternal = false } = {}) {
  const fields = values && typeof values === "object" && !Array.isArray(values) ? values : {};
  const hide = (words) => credentialsOf(fields).reduce((said, secret) => said.split(secret).join("[hidden]"), words);
  const probe = Object.hasOwn(PROBES, String(kind)) ? PROBES[kind] : null;
  if (!probe) return { ok: false, reason: "invalid", words: `This check knows no service kind ${JSON.stringify(String(kind ?? "")).slice(0, 40)}; it knows ${PROBE_KINDS.join(", ")}.` };
  if (fields !== values) return { ok: false, reason: "invalid", words: `${LABELS[kind]} needs its settings.` };
  const limit = Number(timeoutMs);
  const session = sessionOf({
    requireTls: requireTls !== false,
    signal,
    ...(lookup ? { lookup } : {}),
    allowInternal: allowInternal === true,
    timeoutMs: Number.isFinite(limit) && limit > 0 ? Math.min(limit, PROBE_TIMEOUT_MAX_MS) : PROBE_TIMEOUT_MS
  });
  try {
    return { ok: true, reason: null, words: hide(await probe(fields, session)) };
  } catch (error) {
    const failure = error instanceof ProbeFailure ? error : new ProbeFailure("invalid", `The check of ${LABELS[kind]} failed (${text(error?.code) || "an unknown error"}).`);
    return { ok: false, reason: failure.reason, words: hide(failure.message) };
  } finally {
    session.close();
  }
}

/**
 * The runner's request, `{ kind, values, requireTls, timeoutMs }` as JSON text, checked and answered.
 * @param {string} body
 */
async function probeRequestText(body) {
  if (Buffer.byteLength(String(body)) > PROBE_REQUEST_MAX) return { ok: false, reason: "invalid", words: "The request is too large." };
  let parsed;
  try {
    parsed = JSON.parse(String(body));
  } catch {
    return { ok: false, reason: "invalid", words: "The request is not JSON: { kind, values, requireTls, timeoutMs }." };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { ok: false, reason: "invalid", words: "The request is not an object: { kind, values, requireTls, timeoutMs }." };
  }
  return probeResource({ kind: parsed.kind, requireTls: parsed.requireTls, timeoutMs: parsed.timeoutMs, values: parsed.values });
}

export { PROBE_KINDS, PROBE_REASONS, PROBE_REQUEST_MAX, PROBE_RUNNER_FILES, PROBE_TIMEOUT_MS, internalWhy, probeRequestText, probeResource };
