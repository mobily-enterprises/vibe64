import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { signRequest } from "../../packages/vibe64-deploy/src/adapters/aws/sigv4.js";
import { PROBE_KINDS, PROBE_REASONS, PROBE_RUNNER_FILES, internalWhy, probeRequestText, probeResource } from "../../packages/vibe64-deploy/src/probe.js";
import { refuseNetwork } from "./deployNoNetwork.js";

// The outside-service probe against small stand-ins that speak each protocol's part it uses (Redis's RESP, S3's signed
// HEAD, OpenBao's AppRole sign-in and list), on this machine's loopback only. Real PostgreSQL, MariaDB, Valkey, OpenBao
// and S3 servers, TLS included, are its proof on a test host; here each answer's reason and words are checked, and that
// no answer ever holds a credential.
const SOURCE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../packages/vibe64-deploy/src");
const PASSWORD = "pa55-Word-never-printed";
const SECRET_KEY = "S3cretAccessKey-never-printed";
const SECRET_ID = "secret-id-never-printed";
const SECRETS = [PASSWORD, SECRET_KEY, SECRET_ID, encodeURIComponent(PASSWORD)];
const answers = [];
// The longest the probe runner program may take to answer one request: it answers in milliseconds (the runner test takes
// about 0.8 s on a test machine, 24 Dec 2026), so the limit only ends a runner that hangs.
const RUNNER_LIMIT_MS = 8_000;

/** Every answer is checked for its shape and for every credential, wherever the test made it. */
async function probe(request) {
  const answer = await probeResource(request);
  answers.push(answer);
  assert.deepEqual(Object.keys(answer).sort(), ["ok", "reason", "words"]);
  assert.equal(answer.ok, answer.reason === null);
  if (!answer.ok) assert.ok(PROBE_REASONS.includes(answer.reason), answer.reason);
  assert.equal(typeof answer.words, "string");
  return answer;
}

async function listen(server) {
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return server.address().port;
}

async function closed(server) {
  server.closeAllConnections?.();
  await new Promise((resolve) => server.close(resolve));
}

test.after(() => {
  for (const answer of answers) {
    for (const secret of SECRETS) assert.ok(!JSON.stringify(answer).includes(secret), `an answer held a credential: ${answer.words}`);
  }
});

/**
 * Runs `check` with every outbound connection, fetch and DNS lookup of this process refused and kept, and proves it
 * tried none. The loopback stand-ins of the other tests stay outside it. With `lookupRuns`, a connection that names its
 * own `lookup` (as the probe's guarded one) has it run as Node does, so a name resolving to an internal address is
 * refused by the probe itself; the connection is refused and kept only if that lookup accepts every address.
 */
async function withoutNetwork(check, { lookupRuns = false } = {}) {
  const network = refuseNetwork();
  if (lookupRuns) {
    net.Socket.prototype.connect = function connect(...args) {
      // net.connect hands connect() its already normalized arguments, `[options, callback]`.
      const [first, second] = args;
      const given = Array.isArray(first) ? first[0] : first;
      const options = typeof given === "object" && given !== null ? given : { port: given, host: second };
      const end = (error) => process.nextTick(() => this.destroy(error));
      if (typeof options.lookup !== "function" || !options.host) {
        network.attempts.push(`connect ${options.host ?? options.path ?? "?"}:${options.port ?? ""}`);
        end(Object.assign(new Error("A test reached for the network"), { code: "ENETUNREACH" }));
        return this;
      }
      options.lookup(options.host, { all: true }, (error, addresses) => {
        if (!error) network.attempts.push(`connect ${options.host} at ${addresses.map((one) => one.address).join(", ")}`);
        end(error ?? Object.assign(new Error("A test reached for the network"), { code: "ENETUNREACH" }));
      });
      return this;
    };
  }
  try {
    await check();
  } finally {
    network.restore();
  }
  assert.deepEqual(network.attempts, [], "nothing reached for the network");
}

test("a request it cannot check is refused as invalid, saying what it needs, without reaching for the network", () => withoutNetwork(async () => {
  assert.deepEqual(PROBE_KINDS, ["postgresql", "mysql", "redis", "bucket", "secrets"]);
  assert.equal((await probe({ kind: "mongodb", values: {} })).reason, "invalid");
  assert.match((await probe({ kind: "postgresql" })).words, /needs its settings/u);
  assert.match((await probe({ kind: "postgresql", values: { password: PASSWORD } })).words, /needs its url, or its host/u);
  assert.match((await probe({ kind: "mysql", values: { url: `ftp://u:${PASSWORD}@db.example.com/x` } })).words, /must start with mysql:\/\/ or mariadb:\/\//u);
  assert.match((await probe({ kind: "postgresql", values: { host: "db.example.com", port: "99999", username: "u" } })).words, /port must be/u);
  assert.match((await probe({ kind: "bucket", values: { endpoint: "https://s3.example.com", bucket: "media" } })).words, /needs its bucket, region/u);
  assert.match((await probe({ kind: "secrets", values: { url: "https://bao.example.com", mount: "secret" } })).words, /needs its url, mount, path, role id, secret id, transit mount and transit key/u);
}));

test("an outside service addressed without TLS is refused as no_tls before anything connects", () => withoutNetwork(async () => {
  const cases = [
    [{ kind: "redis", values: { url: `redis://default:${PASSWORD}@cache.example.com:6379` } }, /cache\.example\.com:6379 is addressed as redis:\/\/; .*rediss:\/\//u],
    [{ kind: "postgresql", values: { url: `postgres://u:${PASSWORD}@db.example.com/app?sslmode=disable` } }, /url turns TLS off/u],
    [{ kind: "mysql", values: { url: `mysql://u:${PASSWORD}@db.example.com/app?ssl-mode=DISABLED` } }, /url turns TLS off/u],
    [{ kind: "bucket", values: { endpoint: "http://s3.example.com", bucket: "media", region: "auto", accessKeyId: "AK", secretAccessKey: SECRET_KEY } }, /s3\.example\.com:80 is addressed as http:\/\//u],
    [{ kind: "secrets", values: { url: "http://bao.example.com:8200", mount: "secret", path: "app", roleId: "role", secretId: SECRET_ID, transitMount: "transit", transitKey: "app" } }, /bao\.example\.com:8200 is addressed as http:\/\//u]
  ];
  for (const [request, words] of cases) {
    const answer = await probe(request);
    assert.equal(answer.reason, "no_tls", answer.words);
    assert.match(answer.words, words);
  }
}));

test("an outside service at an internal address or name is refused as internal before anything connects, and a name resolving to one as it connects", () => withoutNetwork(async () => {
  const dbAt = (host) => ({ kind: "postgresql", values: { host, port: "5432", database: "app", username: "u", password: PASSWORD, url: "" } });
  const cases = [
    [dbAt("10.1.2.3"), "10.1.2.3 is a private network address"],
    [dbAt("172.20.0.4"), "172.20.0.4 is a private network address"],
    [dbAt("100.72.1.9"), "100.72.1.9 is a shared network address (carrier-grade NAT)"],
    [{ kind: "bucket", values: { endpoint: "https://169.254.169.254", bucket: "media", region: "auto", accessKeyId: "AK", secretAccessKey: SECRET_KEY } },
      "169.254.169.254 is a link-local address, where clouds answer their metadata"],
    [{ kind: "redis", values: { url: `rediss://default:${PASSWORD}@localhost:6380` } }, "localhost is a name only a local network or a cloud's metadata service answers"],
    [{ kind: "secrets", values: { url: "https://metadata.google.internal", mount: "secret", path: "app", roleId: "role", secretId: SECRET_ID, transitMount: "transit", transitKey: "app" } },
      "metadata.google.internal is a name only a local network or a cloud's metadata service answers"],
    [{ kind: "mysql", values: { url: `mysql://u:${PASSWORD}@[fe80::1]:3306/app?ssl-mode=REQUIRED` } }, "fe80::1 is a link-local address"],
    [{ kind: "mysql", values: { url: `mysql://u:${PASSWORD}@[::ffff:127.0.0.1]/app?ssl-mode=REQUIRED` } }, "::ffff:7f00:1 is a loopback address"],
    // NAT64's local-use prefix (RFC 8215) as its well-known one: the IPv4 address it ends in, else refused unread.
    [{ kind: "mysql", values: { url: `mysql://u:${PASSWORD}@[64:ff9b:1::a00:1]/app?ssl-mode=REQUIRED` } }, "64:ff9b:1::a00:1 is a private network address"],
    [{ kind: "mysql", values: { url: `mysql://u:${PASSWORD}@[64:ff9b:1:a00:1::]/app?ssl-mode=REQUIRED` } },
      "64:ff9b:1:a00:1:: is a local-use NAT64 address that doesn't end in its IPv4 address"],
    [{ kind: "redis", values: { url: `rediss://:${PASSWORD}@[fd00:ec2::254]:6379` } }, "fd00:ec2::254 is a unique-local address"],
    [dbAt("db"), "db is a name of one label, which only a local network answers"]
  ];
  for (const [request, words] of cases) {
    const answer = await probe(request);
    assert.equal(answer.reason, "internal", answer.words);
    assert.ok(answer.words.startsWith(words), answer.words);
    assert.match(answer.words, /must be reached at a public address, so the check did not connect\.$/u);
  }
  // A public name resolving to an internal address is refused as the connection resolves it, never connected to.
  const asked = [];
  const lookup = (hostname, options, callback) => {
    asked.push(hostname);
    callback(null, [{ address: "93.184.216.34", family: 4 }, { address: "10.0.0.9", family: 4 }]);
  };
  const rebound = await probe({ ...dbAt("db.example.com"), lookup });
  assert.deepEqual([rebound.reason, rebound.words], ["internal",
    "db.example.com resolves to 10.0.0.9, a private network address: an outside service must be reached at a public address, so the check did not connect."]);
  const viaHttp = await probe({ kind: "secrets", lookup, values: { url: "https://bao.example.com", mount: "secret", path: "app", roleId: "role", secretId: SECRET_ID, transitMount: "transit", transitKey: "app" } });
  assert.equal(viaHttp.reason, "internal", viaHttp.words);
  assert.deepEqual(asked, ["db.example.com", "bao.example.com"]);
  // A runner's request can't let an internal address through: only a caller in this process can, for its own servers.
  const asRunner = await probeRequestText(JSON.stringify({ ...dbAt("10.1.2.3"), allowInternal: true }));
  assert.equal(asRunner.reason, "internal", asRunner.words);
  answers.push(asRunner);
  // Public addresses and names pass.
  for (const host of ["8.8.8.8", "2606:4700:4700::1111", "64:ff9b:1::5db8:d822", "db.example.com", "eu-1.cache.example.net."]) assert.equal(internalWhy(host), "", host);
}, { lookupRuns: true }));

test("any address of a network this machine is on (its host's other machines) is refused like the internal ranges", (t) => {
  // The machine's interfaces as the test says, so this holds on a machine with no network of its own.
  t.mock.method(os, "networkInterfaces", () => ({
    lo: [{ address: "127.0.0.1", family: "IPv4", internal: true, cidr: "127.0.0.1/8" }],
    eth0: [{ address: "8.8.8.8", family: "IPv4", internal: false, cidr: "8.8.8.8/24" }]
  }));
  assert.equal(internalWhy("8.8.8.77"), "an address of a network this machine is on");
  assert.equal(internalWhy("8.8.9.1"), "");
});

test("a host's own local service (requireTls false) is reached where it is, never refused as internal", async () => {
  const dbAt = (host) => ({ kind: "postgresql", values: { host, port: "5432", database: "app", username: "u", password: PASSWORD, url: "" } });
  const local = await probe({ ...dbAt("127.0.0.1"), requireTls: false, values: { ...dbAt("127.0.0.1").values, port: "1" } });
  assert.notEqual(local.reason, "internal", local.words);
});

test("nothing listening is unreachable, silence is a timeout, and the caller's signal stops a check", async () => {
  const spare = net.createServer();
  const port = await listen(spare);
  await closed(spare);
  const nothing = await probe({ kind: "postgresql", requireTls: false, values: { host: "127.0.0.1", port, username: "u", password: PASSWORD } });
  assert.equal(nothing.reason, "unreachable");
  assert.equal(nothing.words, `Nothing answers at 127.0.0.1:${port}: the connection was refused.`);

  const sockets = new Set();
  const silent = net.createServer((socket) => sockets.add(socket));
  const silentPort = await listen(silent);
  try {
    const started = Date.now();
    const quiet = await probe({ kind: "mysql", requireTls: false, timeoutMs: 300, values: { url: `mysql://u:${PASSWORD}@127.0.0.1:${silentPort}/app` } });
    assert.equal(quiet.reason, "timeout");
    assert.equal(quiet.words, `MySQL at 127.0.0.1:${silentPort} did not answer within 0.3 s.`);
    assert.ok(Date.now() - started < 3000);
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 50);
    const stopped = await probe({ kind: "redis", requireTls: false, signal: controller.signal, values: { url: `redis://127.0.0.1:${silentPort}` } });
    assert.equal(stopped.reason, "timeout");
    assert.match(stopped.words, /was stopped before it finished/u);
  } finally {
    for (const socket of sockets) socket.destroy();
    await closed(silent);
  }
});

/** RESP commands complete in what a Redis stand-in holds, and the rest. @param {string} held */
function respCommands(held) {
  const commands = [];
  let index = 0;
  for (let header = /^\*(\d+)\r\n/u.exec(held); header; header = /^\*(\d+)\r\n/u.exec(held.slice(index))) {
    let at = index + header[0].length;
    const parts = [];
    for (let count = Number(header[1]); count > 0; count -= 1) {
      const bulk = /^\$(\d+)\r\n/u.exec(held.slice(at));
      if (!bulk || held.length < at + bulk[0].length + Number(bulk[1]) + 2) return { commands, rest: held.slice(index) };
      parts.push(held.slice(at + bulk[0].length, at + bulk[0].length + Number(bulk[1])));
      at += bulk[0].length + Number(bulk[1]) + 2;
    }
    commands.push(parts);
    index = at;
  }
  return { commands, rest: held.slice(index) };
}

/** A Redis stand-in: AUTH with one password, SELECT 0 to 15, PING; a command before AUTH is refused as Redis does. */
function redisStandIn() {
  return net.createServer((socket) => {
    let signedIn = false;
    let held = "";
    socket.on("data", (chunk) => {
      const { commands, rest } = respCommands(held + chunk.toString("utf8"));
      held = rest;
      for (const [command, ...args] of commands) {
        if (command === "AUTH") {
          signedIn = args.at(-1) === PASSWORD;
          socket.write(signedIn ? "+OK\r\n" : "-WRONGPASS invalid username-password pair or user is disabled.\r\n");
        } else if (!signedIn) {
          socket.write("-NOAUTH Authentication required.\r\n");
        } else if (command === "SELECT") {
          socket.write(Number(args[0]) < 16 ? "+OK\r\n" : "-ERR DB index is out of range\r\n");
        } else if (command === "PING") {
          socket.write("+PONG\r\n");
        } else if (command === "QUIT") {
          socket.end("+OK\r\n");
        }
      }
    });
    socket.on("error", () => {});
  });
}

test("Redis: the right password answers PING; a wrong or missing one is refused; a missing database is not_found", async () => {
  const server = redisStandIn();
  const port = await listen(server);
  try {
    const url = (password, database = "") => `redis://${password === null ? "" : `default:${encodeURIComponent(password)}@`}127.0.0.1:${port}${database}`;
    const ok = await probe({ kind: "redis", requireTls: false, values: { url: url(PASSWORD, "/2") } });
    assert.deepEqual(ok, { ok: true, reason: null, words: `Redis at 127.0.0.1:${port} answered PING without TLS.` });
    const wrong = await probe({ kind: "redis", requireTls: false, values: { url: url(`${PASSWORD}x`) } });
    assert.deepEqual([wrong.reason, wrong.words], ["refused", `Redis at 127.0.0.1:${port} refused the password.`]);
    const missing = await probe({ kind: "redis", requireTls: false, values: { url: url(null) } });
    assert.equal(missing.reason, "refused");
    const database = await probe({ kind: "redis", requireTls: false, values: { url: url(PASSWORD, "/99") } });
    assert.deepEqual([database.reason, database.words], ["not_found", `Redis at 127.0.0.1:${port} has no database 99.`]);
  } finally {
    await closed(server);
  }
});

/** An S3 stand-in: a HEAD of `/<bucket>` signed with SigV4 by the one key it knows, checked by recomputing it. */
function s3StandIn(buckets, seen) {
  return http.createServer((request, response) => {
    seen.push({ authorization: request.headers.authorization, method: request.method, url: request.url });
    const credential = /Credential=([^/]+)\/(\d{8})\/([^/]+)\/s3\/aws4_request/u.exec(request.headers.authorization || "");
    const expected = credential && signRequest({
      credentials: { accessKeyId: "AKIDPROBE", secretAccessKey: SECRET_KEY },
      date: new Date(request.headers["x-amz-date"].replace(/^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/u, "$1-$2-$3T$4:$5:$6Z")),
      headers: { "x-amz-content-sha256": request.headers["x-amz-content-sha256"] },
      method: request.method,
      payloadHash: request.headers["x-amz-content-sha256"],
      region: credential[3],
      service: "s3",
      url: `http://${request.headers.host}${request.url}`
    }).headers.authorization;
    if (credential?.[3] !== "auto") {
      response.writeHead(400, { "x-amz-bucket-region": "auto" }).end();
    } else if (request.headers.authorization !== expected) {
      response.writeHead(403).end();
    } else {
      response.writeHead(buckets.includes(request.url.slice(1)) ? 200 : 404).end();
    }
  });
}

test("a bucket: a signed HEAD of the bucket passes; a wrong key is refused, an unknown bucket not_found, a wrong region named", async () => {
  const seen = [];
  const server = s3StandIn(["media"], seen);
  const port = await listen(server);
  try {
    const values = (overrides) => ({ accessKeyId: "AKIDPROBE", bucket: "media", endpoint: `http://127.0.0.1:${port}`, region: "auto", secretAccessKey: SECRET_KEY, ...overrides });
    const ok = await probe({ kind: "bucket", requireTls: false, values: values({}) });
    assert.deepEqual(ok, { ok: true, reason: null, words: `The bucket media at 127.0.0.1:${port} answered a signed request without TLS.` });
    assert.deepEqual([seen[0].method, seen[0].url], ["HEAD", "/media"]);
    assert.equal((await probe({ kind: "bucket", requireTls: false, values: values({ secretAccessKey: `${SECRET_KEY}x` }) })).reason, "refused");
    const unknown = await probe({ kind: "bucket", requireTls: false, values: values({ bucket: "photos" }) });
    assert.deepEqual([unknown.reason, unknown.words], ["not_found", `The bucket service at 127.0.0.1:${port} has no bucket photos.`]);
    const region = await probe({ kind: "bucket", requireTls: false, values: values({ region: "us-east-1" }) });
    assert.deepEqual([region.reason, region.words], ["invalid", `The bucket media at 127.0.0.1:${port} is in region auto, not us-east-1.`]);
    for (const { authorization } of seen) assert.ok(!authorization.includes(SECRET_KEY));
  } finally {
    await closed(server);
  }
});

/**
 * An OpenBao stand-in: AppRole sign-in, its path's list (or 403 and capabilities-self), and revoke-self, recorded; over
 * TLS with `tls`'s key and certificate.
 */
function openBaoStandIn(state, tls = null) {
  const handler = (request, response) => {
    let body = "";
    request.on("data", (chunk) => {
      body += chunk;
    });
    request.on("end", () => {
      state.calls.push(`${request.method} ${request.url}`);
      const send = (status, json) => response.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(json));
      if (request.url === "/v1/auth/approle/login") {
        const { role_id: roleId, secret_id: secretId } = JSON.parse(body);
        return roleId === "role-1" && secretId === SECRET_ID ? send(200, { auth: { client_token: "tok-1" } }) : send(400, { errors: ["invalid role or secret ID"] });
      }
      if (request.headers["x-vault-token"] !== "tok-1") return send(403, { errors: ["permission denied"] });
      if (request.url.startsWith("/v1/secret/metadata/apps/one/?list=true")) return state.list === 200 ? send(200, { data: { keys: ["a"] } }) : send(state.list, { errors: [] });
      if (request.url === "/v1/sys/capabilities-self") return send(200, { capabilities: state.capabilities, [JSON.parse(body).paths[0]]: state.capabilities });
      if (request.url === "/v1/auth/token/revoke-self") return send(204, {});
      // Transit: encrypt and decrypt with the key app-one under transit, each under the context the probe gives.
      const transit = /^\/v1\/transit\/(encrypt|decrypt)\/([^/]+)$/u.exec(request.url);
      if (transit) {
        const [, action, key] = transit;
        const asked = JSON.parse(body);
        state.transit.push({ action, key, context: asked.context });
        if (state.transitRefused === action) return send(403, { errors: ["1 error occurred:\n\t* permission denied\n\n"] });
        if (key !== "app-one") return send(400, { errors: ["encryption key not found"] });
        if (action === "encrypt") {
          state.ciphertext = `vault:v1:${Buffer.from(`${asked.context}|${asked.plaintext}`).toString("base64")}`;
          return send(200, { data: { ciphertext: state.ciphertext } });
        }
        const [context, plaintext] = Buffer.from(String(asked.ciphertext).slice("vault:v1:".length), "base64").toString().split("|");
        state.plaintext = plaintext;
        if (context !== asked.context) return send(400, { errors: ["cipher: message authentication failed"] });
        return send(200, { data: { plaintext: state.decryptOther ? "b3RoZXI=" : plaintext } });
      }
      return send(404, { errors: [] });
    });
  };
  return tls ? https.createServer(tls, handler) : http.createServer(handler);
}

/** A private CA of this test's own and a server certificate it signed for 127.0.0.1, each as PEM, made by openssl. */
async function privateCa(t) {
  const folder = await mkdtemp(path.join(os.tmpdir(), "vibe64-probe-ca-"));
  t.after(() => rm(folder, { recursive: true, force: true }));
  const at = (name) => path.join(folder, name);
  // Each openssl call takes milliseconds (the whole private CA is made in about 0.15 s on a test machine, 24 Dec 2026): the
  // limit only ends one that hangs.
  const openssl = (args) => execFileSync("openssl", args, { cwd: folder, stdio: ["ignore", "ignore", "pipe"], timeout: 8_000 });
  const ecKey = ["-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes"];
  openssl(["req", "-x509", ...ecKey, "-keyout", at("ca.key"), "-out", at("ca.pem"), "-days", "2", "-subj", "/CN=Probe test CA",
    "-addext", "basicConstraints=critical,CA:TRUE", "-addext", "keyUsage=critical,keyCertSign"]);
  openssl(["req", "-new", ...ecKey, "-keyout", at("server.key"), "-out", at("server.csr"), "-subj", "/CN=127.0.0.1"]);
  await writeFile(at("server.ext"), "subjectAltName=IP:127.0.0.1\nbasicConstraints=CA:FALSE\n");
  openssl(["x509", "-req", "-in", at("server.csr"), "-CA", at("ca.pem"), "-CAkey", at("ca.key"), "-set_serial", "1", "-days", "2",
    "-extfile", at("server.ext"), "-out", at("server.pem")]);
  const [ca, key, cert] = await Promise.all(["ca.pem", "server.key", "server.pem"].map((name) => readFile(at(name), "utf8")));
  return { ca, key, cert };
}

test("a secrets store on TLS of its own private CA is trusted through the caCertificate it gives, and refused as untrusted without it", async (t) => {
  const { ca, key, cert } = await privateCa(t);
  const state = { calls: [], capabilities: [], list: 404, transit: [] };
  const server = openBaoStandIn(state, { key, cert });
  const port = await listen(server);
  try {
    const values = { mount: "secret", path: "apps/one", roleId: "role-1", secretId: SECRET_ID, transitMount: "transit", transitKey: "app-one", url: `https://127.0.0.1:${port}` };
    // allowInternal: this test's own server on loopback, still checked as an outside one, over TLS.
    const untrusted = await probe({ kind: "secrets", allowInternal: true, values });
    assert.equal(untrusted.reason, "no_tls", untrusted.words);
    assert.match(untrusted.words, /has a TLS certificate this check cannot trust/u);
    assert.deepEqual(state.calls, [], "nothing is asked of a store this check can't trust");
    const trusted = await probe({ kind: "secrets", allowInternal: true, values: { ...values, caCertificate: ca } });
    assert.deepEqual(trusted, { ok: true, reason: null, words: `The secrets store at 127.0.0.1:${port} accepted the AppRole sign-in over TLS, its token read its own path, `
      + "and its transit key app-one encrypted and decrypted a test value." });
    assert.equal(state.calls.at(-1), "POST /v1/auth/token/revoke-self", "every request went to the store it trusted");
    // An empty one is none: the system's CAs alone, which don't know this one.
    assert.equal((await probe({ kind: "secrets", allowInternal: true, values: { ...values, caCertificate: "" } })).reason, "no_tls");
    const garbled = await probe({ kind: "secrets", allowInternal: true, values: { ...values, caCertificate: "not a certificate" } });
    assert.deepEqual([garbled.reason, garbled.words], ["invalid", "The secrets store's CA certificate is not a PEM certificate: give its private CA's certificate, or nothing when its TLS has a public CA's."]);
  } finally {
    await closed(server);
  }
});

test("a secrets store: an AppRole sign-in whose token reads its own path and round-trips a value through its transit key passes, and the token is given back", async () => {
  const state = { calls: [], capabilities: [], list: 404, transit: [] };
  const server = openBaoStandIn(state);
  const port = await listen(server);
  try {
    const values = (overrides) => ({
      mount: "secret", path: "apps/one", roleId: "role-1", secretId: SECRET_ID, transitMount: "transit", transitKey: "app-one", url: `http://127.0.0.1:${port}`, ...overrides
    });
    const empty = await probe({ kind: "secrets", requireTls: false, values: values({}) });
    assert.deepEqual(empty, { ok: true, reason: null, words: `The secrets store at 127.0.0.1:${port} accepted the AppRole sign-in without TLS, its token read its own path, `
      + "and its transit key app-one encrypted and decrypted a test value." });
    assert.deepEqual(state.calls, [
      "POST /v1/auth/approle/login", "GET /v1/secret/metadata/apps/one/?list=true", "POST /v1/transit/encrypt/app-one", "POST /v1/transit/decrypt/app-one",
      "POST /v1/auth/token/revoke-self"
    ]);
    // Both under the test context; neither the test value nor its ciphertext is ever in an answer.
    assert.deepEqual(state.transit.map(({ action, context }) => [action, Buffer.from(context, "base64").toString()]), [["encrypt", "vibe64-probe"], ["decrypt", "vibe64-probe"]]);
    for (const material of [state.ciphertext, state.plaintext]) assert.ok(material && !JSON.stringify(answers).includes(material), "no key material in any answer");

    // The transit part failing is said as the transit part, the token given back all the same.
    state.transitRefused = "encrypt";
    const noEncrypt = await probe({ kind: "secrets", requireTls: false, values: values({}) });
    assert.deepEqual([noEncrypt.reason, noEncrypt.words], ["refused",
      `The secrets store at 127.0.0.1:${port} signed in and read its path, but its transit key app-one under transit may not encrypt with it.`]);
    assert.equal(state.calls.at(-1), "POST /v1/auth/token/revoke-self");
    state.transitRefused = "decrypt";
    assert.match((await probe({ kind: "secrets", requireTls: false, values: values({}) })).words, /its transit key app-one under transit may not decrypt with it\.$/u);
    state.transitRefused = null;
    const noKey = await probe({ kind: "secrets", requireTls: false, values: values({ transitKey: "app-two" }) });
    assert.deepEqual([noKey.reason, noKey.words], ["not_found",
      `The secrets store at 127.0.0.1:${port} signed in and read its path, but its transit key app-two under transit isn't there: no transit engine at transit, or no key app-two in it.`]);
    const noEngine = await probe({ kind: "secrets", requireTls: false, values: values({ transitMount: "elsewhere" }) });
    assert.equal(noEngine.reason, "not_found", noEngine.words);
    state.decryptOther = true;
    const other = await probe({ kind: "secrets", requireTls: false, values: values({}) });
    assert.deepEqual([other.reason, other.words], ["invalid", `The secrets store at 127.0.0.1:${port}: its transit key app-one under transit decrypted the test value to other bytes.`]);
    state.decryptOther = false;
    for (const material of [state.ciphertext, state.plaintext]) assert.ok(!JSON.stringify(answers).includes(material), "no key material in any answer");
    state.calls.length = 0;
    state.list = 200;
    assert.equal((await probe({ kind: "secrets", requireTls: false, values: values({}) })).ok, true);
    state.list = 403;
    state.capabilities = ["read", "list"];
    assert.equal((await probe({ kind: "secrets", requireTls: false, values: values({}) })).ok, true);
    state.capabilities = ["deny"];
    state.calls.length = 0;
    const denied = await probe({ kind: "secrets", requireTls: false, values: values({}) });
    assert.deepEqual([denied.reason, denied.words], ["refused", `The secrets store at 127.0.0.1:${port} signed in, but its token may not read its path under secret.`]);
    assert.ok(!state.calls.some((call) => call.includes("/transit/")), "the path refused, transit is never asked");
    assert.equal(state.calls.at(-1), "POST /v1/auth/token/revoke-self");
    const wrong = await probe({ kind: "secrets", requireTls: false, values: values({ secretId: `${SECRET_ID}x` }) });
    assert.deepEqual([wrong.reason, wrong.words], ["refused", `The secrets store at 127.0.0.1:${port} refused the role id and secret id.`]);
  } finally {
    await closed(server);
  }
});

/** Runs the runner as a program with this request on stdin and no argument, answering its exit code and its output. */
async function runRunner(input) {
  const child = spawn(process.execPath, [path.join(SOURCE, "probeRunner.js")], { stdio: ["pipe", "pipe", "pipe"] });
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (chunk) => {
    stdout += chunk;
  });
  child.stderr.on("data", (chunk) => {
    stderr += chunk;
  });
  // The runner answers in milliseconds; one that doesn't is stopped and named, never left running.
  const stopped = setTimeout(() => child.kill("SIGKILL"), RUNNER_LIMIT_MS);
  try {
    child.stdin.end(input);
    const [code, signal] = await new Promise((resolve) => child.on("close", (...ended) => resolve(ended)));
    assert.equal(signal, null, `the runner was stopped by ${signal} after ${RUNNER_LIMIT_MS} ms: ${stderr}`);
    return { code, stderr, stdout };
  } finally {
    clearTimeout(stopped);
    child.kill("SIGKILL");
  }
}

test("the runner reads its request on stdin and prints one JSON line: exit 0 when the service passed, 1 when not", async () => {
  assert.deepEqual(PROBE_RUNNER_FILES, ["probeRunner.js", "probe.js", "adapters/aws/sigv4.js"]);
  const server = redisStandIn();
  const port = await listen(server);
  try {
    const passed = await runRunner(JSON.stringify({ kind: "redis", requireTls: false, values: { url: `redis://default:${PASSWORD}@127.0.0.1:${port}` } }));
    assert.deepEqual([passed.code, passed.stderr], [0, ""]);
    assert.deepEqual(JSON.parse(passed.stdout), { ok: true, reason: null, words: `Redis at 127.0.0.1:${port} answered PING without TLS.` });
    assert.equal(passed.stdout.split("\n").length, 2);
    const refused = await runRunner(JSON.stringify({ kind: "redis", values: { url: `redis://default:${PASSWORD}@127.0.0.1:${port}` } }));
    assert.equal(refused.code, 1);
    assert.equal(JSON.parse(refused.stdout).reason, "no_tls");
    const garbled = await runRunner("{ kind: redis");
    assert.equal(garbled.code, 1);
    assert.deepEqual(JSON.parse(garbled.stdout), { ok: false, reason: "invalid", words: "The request is not JSON: { kind, values, requireTls, timeoutMs }." });
    // A request past the limit, read through the pipe a chunk at a time, is said to be too large, never cut short into
    // one that isn't JSON.
    const large = await runRunner(JSON.stringify({ kind: "redis", values: { url: `redis://${"a".repeat(100 * 1024)}` } }));
    assert.equal(large.code, 1);
    assert.deepEqual(JSON.parse(large.stdout), { ok: false, reason: "invalid", words: "The request is too large." });
    for (const output of [passed, refused, garbled]) {
      for (const secret of SECRETS) assert.ok(!`${output.stdout}${output.stderr}`.includes(secret));
    }
  } finally {
    await closed(server);
  }
});
