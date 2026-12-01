import { createHash } from "node:crypto";
import dgram from "node:dgram";
import dns from "node:dns";
import { stat } from "node:fs/promises";
import { performance } from "node:perf_hooks";

import { Agent, fetch as undiciFetch } from "undici";

import { prebuiltTar } from "./prebuilt.js";

// The deploy engine's client of mobilynet's API (its OpenAPI document at mobilynet main c6af5ca3: openApiServices.js,
// openApiHosted.js, openApiSetups.js, openApiNetwork.js, openApiBilling.js; an App Service's release tasks and logs at
// main 17340a6a): a mobilynet project's App Services and their releases, instances, refreshes and logs, its hosted
// services and their links, its releases of an app, its domains and routes, the prices and the hosted catalogue, and
// (openApiVps.js, openApiApps.js, openApiReleaseKeys.js) its machines, their apps, a signed prebuilt release of one of
// them and the project's release keys, and (openApiSignRequests.js, main 78b4c5079) the sign request that asks a release
// key's holder to sign a release's manifest on their own device, and (openApiProjectOverview.js, 0cf8b7b9d) a project's
// overview, its picture's lists in one read (createPictureLists), and its machines' apps in one paged list
// (`GET /v1/projects/{p}/vps-apps`, being built 1 Dec). It takes `{ baseUrl, credential }`: mobilynet's
// address and either an API key of one mobilynet project (`mnk_…`) or a token source that refreshes a grant's access
// token. Every request
// is JSON both ways but an upload (a release's tarball, sent as its bytes with its SHA-256; a prebuilt release's plain
// tar, streamed as mn sends it, with `MobilyNet-Release: prebuilt` and its output's SHA-256), carries the
// `Idempotency-Key` the caller gives, follows no redirect and is tried once, unless mobilynet answers `429 rate_limited`
// with a short wait (RATE_WAIT_MAX_MS), which is waited out and the request sent again, a few times at most
// (RATE_RETRIES): otherwise the engine's next step tries again with the same key. Every client of one key in this
// process shares its pace (KEY_PACE), which keeps the key under mobilynet's per-key rate. A refusal is a MobilynetError
// with mobilynet's `{ code, message, details, requestId }`.
// App Services and hosted services carry tags, as every thing a mobilynet customer pays for does (its
// docs/stages/tags.md): `tags` set at create, replaced whole by a PATCH, answered in reads and lists, a list filtered
// by `tag=name:value`, each one held; tags' previous name, labels, is refused `422`. Two parts follow mobilynet's design
// for the engine (its docs/stages/engine-support.md at 7d775240, being built): an App Service's instances times
// its size counted against the mobilynet project's vCPU and memory quotas (M12: `429 quota_exceeded` with `{ quota,
// limit }` at a create, a count raised or a size made larger, as a hosted service's machine already was); and a monthly
// spending cap (M13: once the month's spend reaches it, every new create and scale-up is `409 spending_cap_reached`
// with `{ projectId, capNano, spentNano, month, currency }`, while what runs keeps running and a release, a rollback, a
// scale-down or a delete still works; `GET …/spending-cap` reads it). The leases (`/v1/leases`: a named lease in the
// key's mobilynet project, its holder's text, at most 60 minutes, renewable, `409 lease_held` naming the holder while
// another holds it) are the shape the engine asks mobilynet for; mobilynet has none yet. Routes are as mobilynet's
// stable domain target change (being built, 20 Nov) makes them: a route is its name's, its `target` its own region-free
// name whatever it sends to, kept sending to nothing when its App Service goes or no longer asks for it, and taken by
// the next service asking for the name, or moved with `take`; until mobilynet runs it, a service's route answers the
// service's own name and goes with it.

// mobilynet's refusals that a retry of the same request would only repeat: the step waits for a person (a new key, a
// raised quota, more capacity, a choice) rather than for time, or (`host_not_updated`) for mobilynet to update a
// machine's server, which sending the request again, a prebuilt release's whole output with it, doesn't hasten. A
// secret's read refused for its proof (a code missing, wrong or used, a key that may not read) waits for the person's
// next code: sent again, a wrong code only counts towards their lock (`authenticator_locked`, which waits for time).
const REFUSALS = new Set([
  "unauthenticated", "key_expired", "key_revoked", "address_not_allowed", "payment_required", "organisation_suspended",
  "scope_missing", "no_capacity", "quota_exceeded", "name_taken", "size_unknown", "size_not_offered", "validation_failed",
  "invalid_request", "idempotency_key_reused", "settings_missing", "invalid_state", "need_linked", "hosted_service_linked",
  "no_previous_version", "domain_in_use", "no_backup_store", "lease_held", "spending_cap_reached", "refresh_not_running",
  "refresh_not_held", "host_not_updated", "setting_restore_only", "authenticator_code_required", "authenticator_code_refused",
  "authenticator_not_set_up", "key_creator_role_required", "secret_read_key_refused"
]);
// The refusals a token source may answer by refreshing its access token, once.
const TOKEN_REFUSALS = new Set(["unauthenticated", "key_expired"]);
// A page of mobilynet's listings, its largest.
const PAGE_SIZE = 100;
// What a page of an App Service's logs is asked by (mobilynet's readServiceLogs): `only` and `except` name instances
// by name or id, comma-separated.
const LOGS_QUERY = Object.freeze(["only", "except", "unit", "since", "until", "text", "lines", "before", "after"]);
const REQUEST_TIMEOUT_MS = 20_000;
// An upload (a release's tarball: at most 1 GiB) has longer.
const UPLOAD_TIMEOUT_MS = 10 * 60_000;
// A prebuilt release's upload (its output: at most 4 GiB) has longer still.
const PREBUILT_TIMEOUT_MS = 60 * 60_000;
// A long poll's answer comes when it ends: its own seconds, and these beside them.
const LONG_POLL_SPARE_SECONDS = 10;
// mobilynet's allowance for each API key is 20 requests a second and 600 a minute, each counted in a fixed window of its
// own clock (its keyAuthentication.js takeRate), past which it answers `429 rate_limited`. This process takes at most
// half of each second's and two thirds of each minute's, counted over the last second and minute so that no window of
// mobilynet's can hold more, with at most a few short requests in flight, for every client of the key together: a
// page's reads at once queue here rather than meet mobilynet's 429, and the key keeps room for its other users (the
// attached computers' polls, another process). A long poll (one given its own time) and an upload hold their answer for
// minutes, so they count towards the starts alone, never the requests in flight, which they would otherwise keep from
// every other request. A stand-in's fetch (tests) limits nothing, so a client given one is paced only when its `pace`
// is given.
const KEY_PACE = Object.freeze({ perSecond: 10, perMinute: 400, inFlight: 6 });
// A `429 rate_limited` is waited out, its Retry-After (or the "try again in N s" its message names), and the request
// sent again, at most RATE_RETRIES times, and only while the wait is short: a longer one (the minute's allowance spent,
// a project's value reads for the hour) is thrown, for the engine's next step. mobilynet answers it before anything is
// done (the key's rate is taken before any route runs; a project's uploads arriving and its value reads are counted
// before the upload or the read starts), so a write refused so never happened and is sent again too. A read proved by
// an authenticator code is never sent again: the code is good for one read.
const RATE_RETRIES = 3;
const RATE_WAIT_MAX_MS = 10_000;
const RATE_WAIT_MIN_MS = 100;
// A key's pace is forgotten once it is idle this long.
const PACE_IDLE_MS = 10 * 60_000;
// The reads a client keeps and shares (`keep`): the prices, the hosted catalogue and the regions, which change rarely,
// for minutes (`sharedMs`), across page loads; and the reads of a project's picture (its App Services, hosted services
// and their links and backups, domains, routes, quotas and app secrets' names), which every part of the Deploy page
// asks at once, for a moment (`pictureMs`), emptied by any change the client sends. A read asked `fresh` (a Deploy's,
// between its steps) is always mobilynet's, and kept in its place. The client keeps them when it connects itself; a
// stand-in's (tests) changes under the test's hand, so a client given one keeps them only when its `keep` is given.
// While it keeps them, the picture's reads but the backups are answered by the project's overview where mobilynet gives
// one (`GET /v1/projects/{p}/overview`, its docs/stages/project-overview.md at 0cf8b7b9d: every one of those lists, each
// as the list shows it, in one read), so a page's reads and each step of a Deploy cost one read of it; a mobilynet
// that has none is asked for each list, as before, and not asked for the overview again for `sharedMs`.
const KEPT_READS = Object.freeze({ sharedMs: 5 * 60_000, pictureMs: 10_000 });
// The reads a client keeps at most, the oldest let go past it.
const KEPT_MAX = 500;
// How long mobilynet holds a read of the project's overview that waits for a change (the picture's `wait`), in seconds
// (its docs/stages/project-overview.md, "Waiting for a change").
const OVERVIEW_WAIT_SECONDS = 20;
/** A read of the overview: kept, mobilynet's, or a moment's first (picture). @typedef {boolean | { wait: boolean, signal?: AbortSignal | null }} OverviewFresh */
// An app's name as mobilynet's lists take it (its apps' appName.js): its list of an app's secrets refuses any other
// `422`, which the overview, holding none of it, can't say.
const APP_NAME = /^[a-z][a-z0-9-]{0,40}$/u;

/**
 * One key's pace in this process (KEY_PACE): `take()` waits for its turn and answers the release of its slot in flight,
 * called once its answer is read (a long request takes no slot: `{ long: true }`); `hold(ms)` makes every request of
 * the key wait that long (a 429's Retry-After).
 * @param {{ perSecond: number, perMinute: number, inFlight: number }} limits
 */
function createPace({ perSecond, perMinute, inFlight }) {
  const started = [];
  const waiting = [];
  let running = 0;
  let heldUntil = 0;
  let timer = null;
  let usedAt = Date.now();

  /** Starts each waiting request whose turn has come, and sets a timer for the next one's. */
  function pump() {
    if (timer) clearTimeout(timer);
    timer = null;
    while (waiting.length > 0) {
      // The first waiting in turn, or while the short requests in flight are as many as the pace takes, the first long one.
      const index = running < inFlight ? 0 : waiting.findIndex((one) => one.long);
      if (index < 0) return;
      const now = Date.now();
      while (started.length > 0 && started[0] <= now - 60_000) started.shift();
      const firstInSecond = started.findIndex((at) => at > now - 1000);
      const inSecond = firstInSecond < 0 ? 0 : started.length - firstInSecond;
      const secondWait = inSecond >= perSecond ? started[started.length - perSecond] + 1000 - now : 0;
      const minuteWait = started.length >= perMinute ? started[started.length - perMinute] + 60_000 - now : 0;
      const wait = Math.max(heldUntil - now, secondWait, minuteWait);
      if (wait > 0) {
        timer = setTimeout(pump, wait);
        return;
      }
      const [next] = waiting.splice(index, 1);
      if (!next.long) running += 1;
      started.push(now);
      usedAt = now;
      next.start();
    }
  }

  return {
    get idle() {
      return running === 0 && waiting.length === 0 && Date.now() - usedAt > PACE_IDLE_MS;
    },
    /**
     * @param {AbortSignal} [signal] a request ended early leaves the queue at once, its own fetch failing as no answer
     * @param {{ long?: boolean }} [kind] a long poll or an upload: counted towards the starts, never in flight
     */
    take(signal, { long = false } = {}) {
      return new Promise((resolve) => {
        let released = false;
        const release = () => {
          if (released) return;
          released = true;
          if (!long) running -= 1;
          usedAt = Date.now();
          pump();
        };
        const entry = {
          long,
          start: () => {
            signal?.removeEventListener("abort", leave);
            resolve(release);
          }
        };
        function leave() {
          const at = waiting.indexOf(entry);
          if (at >= 0) waiting.splice(at, 1);
          resolve(() => {});
        }
        if (signal?.aborted) return leave();
        signal?.addEventListener("abort", leave, { once: true });
        waiting.push(entry);
        pump();
      });
    },
    /** @param {number} ms */
    hold(ms) {
      heldUntil = Math.max(heldUntil, Date.now() + ms);
      pump();
    }
  };
}

/** @type {Map<string, ReturnType<typeof createPace>>} each key's pace in this process, by mobilynet's address and the key's hash */
const paces = new Map();

/**
 * The pace of a key at mobilynet's address, shared by every client of it in this process.
 * @param {URL} root @param {string} token @param {{ perSecond: number, perMinute: number, inFlight: number }} limits
 */
function paceOf(root, token, limits) {
  const id = `${root.origin} ${createHash("sha256").update(token).digest("hex")}`;
  let pace = paces.get(id);
  if (!pace) {
    for (const [other, kept] of paces) if (kept.idle) paces.delete(other);
    pace = createPace(limits);
    paces.set(id, pace);
  }
  return pace;
}

/**
 * How long a `429 rate_limited` says to wait, in ms: its Retry-After (seconds, or an HTTP date), else the seconds its
 * details or its message name ("try again in N s"); null when it names none.
 * @param {string | null} retryAfter @param {any} errorBody
 */
function rateWaitOf(retryAfter, errorBody) {
  const header = String(retryAfter ?? "").trim();
  if (/^\d+(?:\.\d+)?$/u.test(header)) return Number(header) * 1000;
  if (header && Number.isFinite(Date.parse(header))) return Math.max(0, Date.parse(header) - Date.now());
  const named = errorBody?.details?.retryAfter ?? errorBody?.details?.retryAfterSeconds;
  if (Number.isFinite(Number(named)) && named !== null && named !== "") return Number(named) * 1000;
  const said = /try again in (\d+(?:\.\d+)?) ?s\b/u.exec(String(errorBody?.message ?? ""));
  return said ? Number(said[1]) * 1000 : null;
}

/** Waits `ms`, or less when `signal` ends it (the next exchange then fails as no answer). @param {number} ms @param {AbortSignal} [signal] */
function waitFor(ms, signal) {
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve();
    const done = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal?.addEventListener("abort", done, { once: true });
  });
}

/**
 * Whether this machine has a route to an address: a UDP socket connected to it, which sends nothing, is refused at once
 * where the kernel has none (ENETUNREACH), as getaddrinfo's own ordering checks (RFC 6724, rule 1).
 * @param {string} address @param {number} family
 * @returns {Promise<boolean>}
 */
function routable(address, family) {
  return new Promise((resolve) => {
    let socket = null;
    const done = (reachable) => {
      try {
        socket?.close();
      } catch {
        // Closed already.
      }
      resolve(reachable);
    };
    try {
      socket = dgram.createSocket(family === 6 ? "udp6" : "udp4");
      socket.once("error", () => done(false));
      socket.connect(9, address, (error) => done(!error));
    } catch {
      done(false);
    }
  });
}

/**
 * The lookup mobilynet's connections take: DNS's addresses without those this machine has no route to (all of them
 * when it has a route to none, for the connection to say why). Node tries the addresses of a host in turn, each for at
 * most its attempt time (500 ms), giving up on one that is slow to connect and trying the next. Where the next is one
 * it can't reach, the request fails, at undici's connect timeout (10 s), although the first would have answered: on 23
 * Nov an editor on a machine with no IPv6 route ("mobilynet did not answer: fetch failed" six times in 20 minutes
 * of a Deploy, each read answered at once when tried again) gave up on mobilynet's IPv4 address while it was too busy
 * to see its connection in time, and tried its IPv6 one.
 * @param {typeof dns.lookup} [resolve] DNS's own (a test's)
 */
function routableLookup(resolve = dns.lookup) {
  return (hostname, options, callback) => {
    resolve(hostname, { ...options, all: true }, async (error, addresses) => {
      if (error) return callback(error);
      const reachable = await Promise.all(addresses.map((one) => routable(one.address, one.family)));
      const kept = addresses.filter((one, index) => reachable[index]);
      const answer = kept.length > 0 ? kept : addresses;
      if (options?.all) return callback(null, answer);
      return callback(null, answer[0].address, answer[0].family);
    });
  };
}

/** The reasons a connection gave under fetch's own "fetch failed": each address's error, where it tried several. */
function causeOf(error) {
  const cause = error?.cause;
  const words = (cause?.errors ?? (cause ? [cause] : [])).map((one) => [one.code, one.address].filter(Boolean).join(" ")).filter(Boolean);
  return words.length > 0 ? ` (${words.join(", ")})` : "";
}
const LOOPBACK = new Set(["127.0.0.1", "localhost", "[::1]"]);

/** A request's signal: its time, and the caller's own when it gives one. @param {AbortSignal} timeout @param {AbortSignal} [given] */
const abortOn = (timeout, given) => (given ? AbortSignal.any([timeout, given]) : timeout);

/** mobilynet's answer when it was not a success, or no answer at all (`status` null, code `unreachable`). */
class MobilynetError extends Error {
  /**
   * @param {{ status: number | null, code: string, message: string, details?: unknown, requestId?: string | null }} answer
   */
  constructor({ status, code, message, details = null, requestId = null }) {
    super(message);
    this.name = "MobilynetError";
    this.status = status;
    this.code = code;
    this.details = details;
    this.requestId = requestId;
    // A refusal waits for a person; anything else (no answer, a 5xx, the rate limit) is tried again later, as is a
    // thing busy with another of its jobs (`409 invalid_state` "working") and a link to an App Service whose move
    // mobilynet can't check yet (`422`, `consumer`: its refresh queued or not yet read its release; M14).
    const busy = code === "invalid_state" && /** @type {any} */ (details)?.state === "working";
    const unread = code === "validation_failed" && /isn't read yet/u.test(/** @type {any} */ (details)?.fieldErrors?.consumer ?? "");
    this.retryable = busy || unread || (!REFUSALS.has(code) && status !== 404);
  }
}

/**
 * The `tag` query a list is filtered by: `name:value` for each tag, every one needed.
 * @param {Record<string, string> | undefined} tags
 */
function tagQuery(tags) {
  return Object.entries(tags ?? {}).map(([name, value]) => `${name}:${value}`);
}

/**
 * mobilynet's address: https, or http on this machine only (a stand-in or a tunnel).
 * @param {string} baseUrl
 */
function apiRoot(baseUrl) {
  const root = new URL(String(baseUrl ?? ""));
  if (root.protocol === "https:" || (root.protocol === "http:" && LOOPBACK.has(root.hostname))) return root;
  throw new TypeError(`mobilynet's address is https://…, or http:// on this machine only; ${root.protocol} was given.`);
}

/**
 * The credential's access token now: an API key as it is, or a token source's current token.
 * @param {string | { token: () => string | Promise<string>, refresh?: () => string | Promise<string> }} credential
 */
async function tokenOf(credential) {
  const token = typeof credential === "string" ? credential : await credential.token();
  if (typeof token !== "string" || token.length === 0) throw new TypeError("The mobilynet credential gave no token.");
  return token;
}

/**
 * The reads a client keeps (`keep`, KEPT_READS), by what was asked: each its answer and when it came, or its request
 * while it goes on, with how many changes the client had sent when it was asked (counted as each starts and as it
 * ends), so that a picture read asked before a change, or while one goes on, is never answered after it. Without
 * `keep`, each read is mobilynet's. It also remembers, for `sharedMs`, a read mobilynet said it doesn't answer (a
 * project's overview), so that it isn't asked again with every read.
 * @param {{ sharedMs: number, pictureMs: number, now?: () => number } | null} keep
 */
function createKeptReads(keep) {
  const kept = new Map();
  const lacking = new Map();
  let changes = 0;
  const clock = keep?.now ?? Date.now;
  return {
    /** Whether the picture's reads are kept: a project's overview answers them only then. */
    keeps: Boolean(keep?.pictureMs),
    /** Whether mobilynet said, within `sharedMs`, that it doesn't answer `id`. @param {string} id */
    lacks(id) {
      if (!lacking.has(id)) return false;
      if (clock() < lacking.get(id)) return true;
      lacking.delete(id);
      return false;
    },
    /** Remembers for `sharedMs` that mobilynet doesn't answer `id`. @param {string} id */
    lack(id) {
      lacking.set(id, clock() + (keep?.sharedMs ?? 0));
    },
    /** @template T @param {() => Promise<T>} send a change, counted as it starts and as it ends @returns {Promise<T>} */
    async change(send) {
      changes += 1;
      try {
        return await send();
      } finally {
        changes += 1;
      }
    },
    /**
     * A read kept and shared: one going on is joined and one answered within its time answered again, each caller its
     * own copy of what it takes of it (`pick`, the whole answer by default), unless a change was sent since (a picture
     * read's) or `fresh` asks for mobilynet's, then kept in its place. One that `waits` for a change is never joined.
     * @template T @template [P=T] @param {"shared" | "picture"} kind @param {string} id what was asked @param {boolean} fresh
     * @param {() => Promise<T>} read @param {(value: T) => P} [pick] @param {boolean} [waits] @returns {Promise<P>}
     */
    async read(kind, id, fresh, read, pick = (value) => value, waits = false) {
      const ms = kind === "shared" ? keep?.sharedMs : keep?.pictureMs;
      if (!ms) return pick(await read());
      const since = kind === "shared" ? 0 : changes;
      const held = kept.get(id);
      if (!fresh && held?.since === since && (held.pending ? !held.waits : clock() - held.at < ms)) {
        return structuredClone(pick(await (held.pending ?? held.value)));
      }
      const asked = { since, waits, pending: read() };
      kept.set(id, asked);
      try {
        const value = await asked.pending;
        if (kept.get(id) === asked) {
          kept.delete(id);
          kept.set(id, { since, at: clock(), value });
          if (kept.size > KEPT_MAX) kept.delete(kept.keys().next().value);
        }
        return structuredClone(pick(value));
      } catch (error) {
        if (kept.get(id) === asked) kept.delete(id);
        throw error;
      }
    }
  };
}

/**
 * Whether mobilynet answered that it has no overview of a project to give: `404` (a mobilynet before its overview, which
 * has no such route; or a project the key doesn't reach, which its lists then refuse as they do), `409
 * overview_too_large` (past 1,000 of a part, which its list pages), or `403 scope_missing` (a key holding none of the
 * lists' read scopes, which its lists then refuse as they do).
 * @param {unknown} error
 */
function overviewMissing(error) {
  if (!(error instanceof MobilynetError)) return false;
  return error.status === 404 || (error.status === 409 && error.code === "overview_too_large") || (error.status === 403 && error.code === "scope_missing");
}

/**
 * Whether mobilynet answered that it has no such route (its not-found handler: `404 not_found` naming no resource, "No such
 * endpoint: GET /v1/…", `details: {}`), not a route answering it has none of a thing (`404 not_found` naming it in
 * `details.resource`, "No such project." for a project the key doesn't reach). @param {unknown} error
 */
function routeMissing(error) {
  return error instanceof MobilynetError && error.status === 404 && error.code === "not_found" && !(/** @type {any} */ (error.details)?.resource);
}

/**
 * A hosted service as its project's list shows it, from its overview, which adds its backups' counts (`bases`, `disk`).
 * @param {any} one
 */
function listedHosted(one) {
  if (!one.backups) return one;
  const { bases: _bases, disk: _disk, ...backups } = one.backups;
  return { ...one, backups };
}

/**
 * The lists of a project's picture (the client's project calls): its App Services, hosted services and their links,
 * domains, routes, quotas and app secrets' names, each kept as the picture's reads are (createKeptReads), and each its
 * overview's where mobilynet answers one (overviewOr), so that a page's reads, or one moment of the picture
 * (`picture`), cost one read of mobilynet.
 * @param {object} parts
 * @param {ReturnType<typeof createKeptReads>} parts.reads
 * @param {(method: string, path: string, request?: { query?: Record<string, unknown> }) => Promise<any>} parts.call
 * @param {(path: string, query: Record<string, unknown>, asked: { fresh: boolean }) => Promise<any[]>} parts.pictureList
 *   a list's every page, kept
 * @param {(path: string, asked: { fresh: boolean }) => Promise<any>} parts.pictureRead a read, kept
 * @param {string} parts.projectAt the project's path
 * @param {(hostedServiceId: string) => string} parts.hostedPath a hosted service's path
 */
function createPictureLists({ reads, call, pictureList, pictureRead, projectAt, hostedPath }) {
  const overviewAt = `${projectAt}/overview`;
  // The version of each overview (by its tags) a moment's first read read last, by its reader (its `signal`, or none),
  // which its read that waits waits for a change of: another Deploy's read in between, or a page's, never hides one.
  const versionsRead = new WeakMap();
  const unsignalled = new Map();
  const versionsOf = (/** @type {AbortSignal | null | undefined} */ signal) => {
    if (signal && !versionsRead.has(signal)) versionsRead.set(signal, new Map());
    return signal ? versionsRead.get(signal) : unsignalled;
  };

  /**
   * A list of the project's picture as its overview answers it (mobilynet's `GET …/overview`: the project's App
   * Services, app secrets' names, hosted services, their links, domains, routes and quotas, each as its list shows it,
   * in one read), kept as the picture's reads are, `overviewFresh` asking mobilynet's, `pick` taking the list from it;
   * or the list's own read (`list`, which asks mobilynet as it was asked) where the overview doesn't answer it: while
   * the reads aren't kept (one list would cost a whole overview), where `pick` answers null (a part whose scope the key
   * lacks, which its list then refuses as it does), and where mobilynet has no overview to give (overviewMissing),
   * which it is then not asked for again within `sharedMs`. Any other refusal is thrown as a list's. A moment's first
   * read (`{ wait, signal }`) keeps its version for its reader, and with `wait` asks `since` the version that reader read
   * last, mobilynet holding it until it is another (OVERVIEW_WAIT_SECONDS at most), `signal` ending it as no answer.
   * @template T
   * @param {{ tags?: Record<string, string>, overviewFresh: OverviewFresh }} asked
   * @param {(overview: any) => T | null} pick @param {() => Promise<T>} list
   * @returns {Promise<T>}
   */
  async function overviewOr({ tags, overviewFresh }, pick, list) {
    if (!reads.keeps || reads.lacks(overviewAt)) return list();
    const tag = tagQuery(tags);
    const id = `${overviewAt} ${JSON.stringify({ tag })}`;
    const moment = typeof overviewFresh === "object" ? overviewFresh : null;
    const versions = moment && versionsOf(moment.signal);
    const since = moment?.wait ? versions.get(id) : undefined;
    const read = async () => {
      const overview = await call("GET", overviewAt, since ? {
        query: { tag, since, wait: OVERVIEW_WAIT_SECONDS }, signal: moment.signal ?? undefined, timeoutMs: (OVERVIEW_WAIT_SECONDS + LONG_POLL_SPARE_SECONDS) * 1000
      } : { query: { tag } });
      versions?.set(id, overview.version);
      return overview;
    };
    let part;
    try {
      part = await reads.read("picture", id, Boolean(overviewFresh), read, pick, Boolean(since));
    } catch (error) {
      if (!overviewMissing(error)) throw error;
      reads.lack(overviewAt);
      return list();
    }
    return part ?? list();
  }

  // Each list of the picture, `fresh` how its own read asks, `overviewFresh` how the overview's does.
  /** @param {{ tags?: Record<string, string>, fresh: boolean }} asked @param {OverviewFresh} overviewFresh */
  const servicesListed = ({ tags, fresh }, overviewFresh) => overviewOr({ tags, overviewFresh }, (overview) => overview.services ?? null,
    () => pictureList(`${projectAt}/services`, { tag: tagQuery(tags) }, { fresh }));
  /** @param {{ tags?: Record<string, string>, fresh: boolean }} asked @param {OverviewFresh} overviewFresh */
  const hostedListed = ({ tags, fresh }, overviewFresh) => overviewOr({ tags, overviewFresh }, (overview) => overview.hostedServices?.map(listedHosted) ?? null,
    () => pictureList(`${projectAt}/hosted-services`, { tag: tagQuery(tags) }, { fresh }));
  /**
   * A hosted service's links from the overview where it lists the hosted service (its links are all its links but the
   * revoked ones, as the hosted service's own list shows them); one it doesn't list (deleted, or another project's) is
   * read from its own list.
   * @param {string} hostedServiceId @param {{ fresh: boolean }} asked @param {OverviewFresh} overviewFresh
   */
  const linksListed = (hostedServiceId, { fresh }, overviewFresh) => overviewOr({ overviewFresh },
    (overview) => (overview.links && (overview.hostedServices ?? []).some((one) => one.id === hostedServiceId)
      ? overview.links.filter((link) => link.hostedServiceId === hostedServiceId)
      : null),
    () => pictureList(`${hostedPath(hostedServiceId)}/links`, {}, { fresh }));
  // The domains and routes: mobilynet with no edge answers them empty in its overview where their lists refuse `503
  // edge_unavailable`, so an empty part is read from its list.
  /** @param {"domains" | "routes"} kind @param {{ fresh?: boolean }} [asked] */
  const networkListed = (kind, { fresh = false } = {}) => overviewOr({ overviewFresh: fresh }, (overview) => (overview[kind]?.length ? overview[kind] : null),
    () => pictureList(`${projectAt}/${kind}`, {}, { fresh }));

  return Object.freeze({
    /** The mobilynet project's domains, every page (kept a moment unless `fresh`). @param {{ fresh?: boolean }} [asked] */
    listDomains: (asked) => networkListed("domains", asked),
    /**
     * The mobilynet project's routes, every page: each a name's, its `target` its own name (`rte-…`), the CNAME its owner
     * adds once, whatever it sends to (`serviceId`, `vpsId`, `group`, or none while it sends to nothing). Kept a moment
     * unless `fresh`. @param {{ fresh?: boolean }} [asked]
     */
    listRoutes: (asked) => networkListed("routes", asked),
    /**
     * Every App Service of the mobilynet project, newest first, deleted ones left out (`services:read`); with `tags`,
     * those carrying every one. Kept a moment unless `fresh`.
     * @param {{ tags?: Record<string, string>, fresh?: boolean }} [filter]
     */
    listServices: ({ tags, fresh = false } = {}) => servicesListed({ tags, fresh }, fresh),
    /**
     * Every hosted service of the mobilynet project, newest first, deleted ones left out (`hosted:read`); `app`, `state`
     * and `tags` narrow it, those narrowed by `app` or `state`, which the overview doesn't take, read from the list.
     * Kept a moment unless `fresh`.
     * @param {{ tags?: Record<string, string>, app?: string, state?: string, fresh?: boolean }} [filter]
     */
    listHostedServices: ({ tags, app, state, fresh = false } = {}) => (app === undefined && state === undefined
      ? hostedListed({ tags, fresh }, fresh)
      : pictureList(`${projectAt}/hosted-services`, { tag: tagQuery(tags), app, state }, { fresh })),
    /**
     * A hosted service of the project's links not revoked (`hosted:read`), with no secret field, as its own list (the
     * client's listHostedLinks) shows them. Kept a moment unless `fresh`.
     * @param {string} hostedServiceId @param {{ fresh?: boolean }} [asked]
     */
    listHostedLinks: (hostedServiceId, { fresh = false } = {}) => linksListed(hostedServiceId, { fresh }, fresh),
    /**
     * One moment of the project's picture, for a reader that reads its lists in turn and needs them to agree (the
     * adapter's inventory: the App Services and the hosted services, then each one's links): its first read of the
     * overview is mobilynet's when `fresh`, and its later reads take that answer, kept in its place, unless a change was
     * sent since; so on mobilynet's overview one read answers all of it. A list the overview doesn't answer is read as
     * its own read is, each of them mobilynet's when `fresh`. With `wait` too, that first read is mobilynet's once the
     * overview is another than its reader (`signal`, or none) read last (overviewOr), `signal` ending it as no answer.
     * @param {{ fresh?: boolean, wait?: boolean, signal?: AbortSignal | null }} [asked]
     */
    picture: ({ fresh = false, wait = false, signal = null } = {}) => {
      let first = /** @type {OverviewFresh} */ (fresh ? { wait, signal } : false);
      /** How this read of the overview asks: the moment's first, when it is fresh, mobilynet's (waiting, with `wait`). */
      const overviewFresh = () => {
        const asked = first;
        first = false;
        return asked;
      };
      return Object.freeze({
        listServices: () => servicesListed({ fresh }, overviewFresh()),
        listHostedServices: () => hostedListed({ fresh }, overviewFresh()),
        /** @param {string} hostedServiceId */
        listHostedLinks: (hostedServiceId) => linksListed(hostedServiceId, { fresh }, overviewFresh())
      });
    },
    /**
     * The mobilynet project's quotas with their limits and use (any key of the project; mobilynet's readQuotas): `[{
     * quota, unit, limit, used }]`, `machines`, `vcpus`, `memoryGib` and `diskGib` among them. Kept a moment unless
     * `fresh`. @param {{ fresh?: boolean }} [asked]
     */
    readQuotas: ({ fresh = false } = {}) => overviewOr({ overviewFresh: fresh }, (overview) => overview.quotas ?? null,
      async () => (await pictureRead(`${projectAt}/quotas`, { fresh })).quotas),
    /**
     * The secrets of one app of the mobilynet project (`services:read`), at most 100 by name: each its name, `setAt`,
     * `setBy` and `revision` (the `asr_…` id of the value it holds), never a value. Every App Service taking the app's
     * secrets takes them as they are when its next release or settings refresh starts. The overview holds every app's;
     * an app's name mobilynet's list refuses (APP_NAME) is read from the list. Kept a moment unless `fresh`; a set or a
     * removal is a change, after which it is read again.
     * @param {string} app @param {{ fresh?: boolean }} [asked]
     */
    listAppSecrets: (app, { fresh = false } = {}) => overviewOr({ overviewFresh: fresh },
      (overview) => (overview.appSecrets && APP_NAME.test(app)
        ? overview.appSecrets.filter((one) => one.app === app).map(({ app: _app, ...listed }) => listed)
        : null),
      async () => (await pictureRead(`${projectAt}/apps/${encodeURIComponent(app)}/secrets`, { fresh })).items)
  });
}

/**
 * The client.
 * @param {object} options
 * @param {string} options.baseUrl mobilynet's API, such as https://api.mobilynet.cloud
 * @param {string | { token: () => string | Promise<string>, refresh?: () => string | Promise<string> }} options.credential
 *   an API key of one mobilynet project, or a token source: `token()` its access token now, `refresh()` a new one after
 *   mobilynet refused the last (`401 unauthenticated` or `key_expired`), tried once a request
 * @param {typeof fetch} [options.fetch] the stand-in's in tests; without one, the client connects through its own
 *   dispatcher, whose lookup (`lookup`, routableLookup's by default) leaves out the addresses this machine can't reach
 * @param {Function} [options.lookup]
 * @param {(entry: { method: string, path: string, idempotencyKey: string | null, status: number | null, errorCode: string | null, requestId: string | null, ms: number }) => void} [options.onRequest]
 *   told of each request, never its body: a body can hold secrets
 * @param {number} [options.timeoutMs]
 * @param {{ perSecond: number, perMinute: number, inFlight: number } | null} [options.pace] the key's pace in this
 *   process, shared by every client of the key (KEY_PACE when the client connects itself; none over a given fetch)
 * @param {{ sharedMs: number, pictureMs: number, now?: () => number } | null} [options.keep] how long the reads it shares
 *   are kept (KEPT_READS when the client connects itself; none over a given fetch), `now` the clock they are kept by
 */
function createMobilynetClient({
  baseUrl, credential, fetch: given, lookup = routableLookup(), onRequest = () => {}, timeoutMs = REQUEST_TIMEOUT_MS, pace = given ? null : KEY_PACE,
  keep = given ? null : KEPT_READS
}) {
  const root = apiRoot(baseUrl);
  const reads = createKeptReads(keep);
  const dispatcher = given ? null : new Agent({ connect: { lookup } });
  const fetchImpl = given ?? undiciFetch;
  if (typeof credential !== "string" && typeof credential?.token !== "function") {
    throw new TypeError("A mobilynet credential is an API key, or a token source with token().");
  }

  /** One exchange with mobilynet: its status, body and request id, or the failure that left no answer. */
  async function exchange(method, path, { body, query, idempotencyKey, contentSha256, tar, release, authenticatorCode, signal, timeoutMs: givenMs }, token) {
    const upload = Buffer.isBuffer(body);
    const url = new URL(path, root);
    for (const [name, value] of Object.entries(query ?? {})) {
      for (const one of Array.isArray(value) ? value : [value]) {
        if (one !== undefined && one !== null && one !== "") url.searchParams.append(name, String(one));
      }
    }
    const headers = { accept: "application/json", authorization: `Bearer ${token}`, "user-agent": "vibe64-deploy" };
    if (body !== undefined) headers["content-type"] = upload ? "application/gzip" : "application/json";
    if (tar) Object.assign(headers, { "content-type": "application/x-tar", "mobilynet-release": release });
    if (upload || tar) headers["mobilynet-content-sha256"] = String(contentSha256 ?? "");
    if (idempotencyKey) headers["idempotency-key"] = idempotencyKey;
    if (authenticatorCode) headers["mobilynet-authenticator-code"] = String(authenticatorCode);
    const response = await fetchImpl(url, {
      method,
      headers,
      body: tar ? tar() : body === undefined ? undefined : upload ? body : JSON.stringify(body),
      ...(tar ? { duplex: "half" } : {}),
      redirect: "manual",
      signal: abortOn(AbortSignal.timeout(tar ? Math.max(timeoutMs, PREBUILT_TIMEOUT_MS) : upload ? Math.max(timeoutMs, UPLOAD_TIMEOUT_MS) : Math.max(timeoutMs, givenMs ?? 0)), signal),
      ...(dispatcher ? { dispatcher } : {})
    });
    const text = await response.text();
    let parsed = null;
    try {
      parsed = text ? JSON.parse(text) : null;
    } catch {
      parsed = { error: { code: `http_${response.status}`, message: "mobilynet's answer was not JSON." } };
    }
    return { status: response.status, body: parsed, requestId: response.headers.get("request-id"), retryAfter: response.headers.get("retry-after") };
  }

  /**
   * One request: answered with mobilynet's body, or thrown as a MobilynetError. A token source refused its token gets
   * one refresh and the same request again.
   * @param {string} method
   * @param {string} path
   * @param {{ body?: unknown, query?: Record<string, unknown>, idempotencyKey?: string, contentSha256?: string, tar?: () => AsyncIterable<Buffer>, release?: string, authenticatorCode?: string, signal?: AbortSignal, timeoutMs?: number }} [request]
   *   `body` as a Buffer is an upload, sent as it is with its SHA-256 (`contentSha256`); `tar` makes a plain tar's
   *   body, streamed, each time it is sent, as a `release` (`prebuilt`) with its output's SHA-256; `authenticatorCode`
   *   goes as `MobilyNet-Authenticator-Code` (a secret's read); `signal` ends it early (as no answer); `timeoutMs` gives
   *   a long poll longer than the client's own time. Sent at the key's pace (`pace`), and a `429 rate_limited` with a
   *   short wait waited out and sent again (RATE_RETRIES), a write too: mobilynet refused it before doing anything.
   */
  async function send(method, path, request = {}) {
    let refreshed = false;
    let rateWaits = 0;
    for (;;) {
      const token = await tokenOf(credential);
      const keyPace = pace ? paceOf(root, token, pace) : null;
      // A long poll (a wait asked, or more time than the client's own) or an upload: no slot in flight.
      const long = Buffer.isBuffer(request.body) || Boolean(request.tar) || Number(request.query?.wait) > 0 || (request.timeoutMs ?? 0) > timeoutMs;
      const release = keyPace ? await keyPace.take(request.signal, { long }) : () => {};
      const started = performance.now();
      let answer = null;
      let failure = null;
      try {
        answer = await exchange(method, path, request, token);
      } catch (error) {
        failure = error;
      } finally {
        release();
      }
      const status = answer ? answer.status : null;
      const ok = status !== null && status >= 200 && status < 300;
      const errorBody = answer && !ok ? answer.body?.error ?? {} : null;
      const code = failure ? "unreachable" : errorBody ? String(errorBody.code || `http_${status}`) : null;
      onRequest({
        method,
        path,
        idempotencyKey: request.idempotencyKey ?? null,
        status,
        errorCode: code,
        requestId: answer?.requestId ?? errorBody?.requestId ?? null,
        ms: Math.round(performance.now() - started)
      });
      if (failure) throw new MobilynetError({ status: null, code: "unreachable", message: `mobilynet did not answer: ${failure.message}${causeOf(failure)}` });
      if (ok) return answer.body;
      if (status === 401 && TOKEN_REFUSALS.has(code) && !refreshed && typeof credential.refresh === "function") {
        refreshed = true;
        await credential.refresh();
        continue;
      }
      // mobilynet's rate: waited out and sent again while the wait is short, every request of the key waiting with it.
      // A write is sent again too: mobilynet answers `429 rate_limited` before anything is done (its takeRate runs
      // before any route), so the write never happened.
      const rateWait = status === 429 && code === "rate_limited" && !request.authenticatorCode ? rateWaitOf(answer.retryAfter, errorBody) : null;
      if (rateWait !== null && rateWait <= RATE_WAIT_MAX_MS && rateWaits < RATE_RETRIES) {
        rateWaits += 1;
        const ms = Math.max(rateWait, RATE_WAIT_MIN_MS);
        keyPace?.hold(ms);
        await waitFor(ms, request.signal);
        continue;
      }
      throw new MobilynetError({
        status,
        code,
        message: String(errorBody.message || `mobilynet answered ${status}`),
        details: errorBody.details ?? null,
        requestId: answer.requestId ?? errorBody.requestId ?? null
      });
    }
  }

  /** One request (send), a change counted by the reads kept (createKeptReads) as it starts and as it ends. @type {typeof send} */
  const call = (method, path, request = {}) => (method === "GET" ? send(method, path, request) : reads.change(() => send(method, path, request)));

  /** Every item of a paged listing, page after page. @param {string} path @param {Record<string, unknown>} [query] */
  async function listAll(path, query = {}) {
    const items = [];
    let after;
    do {
      const page = await call("GET", path, { query: { ...query, limit: PAGE_SIZE, after } });
      items.push(...page.items);
      after = page.next ?? undefined;
    } while (after);
    return items;
  }

  // The project's picture's listings and reads, kept a moment, and the reads that change rarely, kept for minutes.
  const pictureList = (path, query = {}, { fresh = false } = {}) => reads.read("picture", `${path} ${JSON.stringify(query)}`, fresh, () => listAll(path, query));
  const pictureRead = (path, { fresh = false } = {}) => reads.read("picture", path, fresh, () => call("GET", path));
  const sharedRead = (path) => reads.read("shared", path, false, () => call("GET", path));

  /** A read answered null when mobilynet has no such thing (404). @param {() => Promise<any>} read */
  async function orNull(read) {
    try {
      return await read();
    } catch (error) {
      if (error instanceof MobilynetError && error.status === 404) return null;
      throw error;
    }
  }

  /** A removal answered `{ removed: true }` when mobilynet no longer has it (404). @param {() => Promise<any>} remove */
  async function removedOn404(remove) {
    try {
      return await remove();
    } catch (error) {
      if (error instanceof MobilynetError && error.status === 404) return { removed: true };
      throw error;
    }
  }

  /** @param {string} serviceId */
  const servicePath = (serviceId) => `/v1/services/${encodeURIComponent(serviceId)}`;
  /** @param {string} hostedServiceId */
  const hostedPath = (hostedServiceId) => `/v1/hosted-services/${encodeURIComponent(hostedServiceId)}`;
  /** @param {string} leaseId */
  const leasePath = (leaseId) => `/v1/leases/${encodeURIComponent(leaseId)}`;
  /** @param {string} signRequestId */
  const signRequestPath = (signRequestId) => `/v1/sign-requests/${encodeURIComponent(signRequestId)}`;
  /** @param {string} vpsId @param {string} [app] */
  const appsPath = (vpsId, app) => `/v1/vps/${encodeURIComponent(vpsId)}/apps${app === undefined ? "" : `/${encodeURIComponent(app)}`}`;

  /**
   * The calls within one mobilynet project.
   * @param {string} projectId
   */
  function project(projectId) {
    if (!projectId) throw new TypeError("A call within a mobilynet project needs the mobilynet project's id.");
    const projectAt = `/v1/projects/${encodeURIComponent(projectId)}`;
    /** @param {string} kind @param {string} id */
    const at = (kind, id) => `${projectAt}/${kind}/${encodeURIComponent(id)}`;
    /** @param {string} app @param {string} name */
    const appSecretPath = (app, name) => `${projectAt}/apps/${encodeURIComponent(app)}/secrets/${encodeURIComponent(name)}`;
    const lists = createPictureLists({ reads, call, pictureList, pictureRead, projectAt, hostedPath });
    const vpsAppsAt = `${projectAt}/vps-apps`;

    return Object.freeze({
      projectId,
      /**
       * A domain name for the mobilynet project (`network:manage`), answered with the DNS records that verify it.
       * @param {string} name @param {{ idempotencyKey: string }} context
       */
      createDomain: (name, { idempotencyKey }) => call("POST", `${projectAt}/domains`, { body: { name }, idempotencyKey }),
      // The project's picture's lists, each its overview's where mobilynet answers one (createPictureLists).
      listDomains: lists.listDomains,
      listRoutes: lists.listRoutes,
      listServices: lists.listServices,
      listHostedServices: lists.listHostedServices,
      listHostedLinks: lists.listHostedLinks,
      picture: lists.picture,
      readQuotas: lists.readQuotas,
      listAppSecrets: lists.listAppSecrets,
      /** A domain, or null. @param {string} domainId */
      readDomain: (domainId) => orNull(() => call("GET", at("domains", domainId))),
      /** Checks a domain's DNS again now. @param {string} domainId */
      checkDomain: (domainId) => call("POST", `${at("domains", domainId)}/actions/check`, { body: {} }),
      /**
       * Removes a domain no route uses, with its certificate; one mobilynet no longer has is `{ removed: true }`. A
       * domain a route still uses is refused `409 domain_in_use`.
       * @param {string} domainId
       */
      deleteDomain: (domainId) => removedOn404(() => call("DELETE", at("domains", domainId))),
      /** A route: its target, whether it is live and what it waits for; null when there is none. @param {string} routeId */
      readRoute: (routeId) => orNull(() => call("GET", at("routes", routeId))),
      /**
       * A release of an app of the mobilynet project, uploaded as its tarball (`services:deploy`): `{ release }`, its
       * build begun on no machine, which an App Service is made from or refreshed onto. The same bytes again answer
       * the release they made; a declaration mobilynet refuses is `422 validation_failed` with its field errors.
       * @param {string} app @param {{ archive: Buffer, sha256: string }} upload
       */
      createRelease: (app, { archive, sha256 }) => call("POST", `${projectAt}/apps/${encodeURIComponent(app)}/releases`, { body: archive, contentSha256: sha256 }),
      /** The mobilynet project's machines not destroyed (`vps:read`), every page: each its id, name, state and region. */
      listVpses: () => listAll(`${projectAt}/vps`, { destroyed: "false" }),
      /**
       * Every app on the mobilynet project's machines not destroyed (`vps:read`), every page of one list: `[{ vps: { id,
       * name, state, region }, app }]`, each app as its machine's own list (listVpsApps) shows it, a catalogue package's
       * among them. Null from a mobilynet before the list (routeMissing), which is then not asked for it again within
       * `sharedMs`, for its caller to read each machine's apps; any other refusal (a project the key doesn't reach,
       * `404` naming it) is thrown.
       */
      listVpsApps: async () => {
        if (reads.lacks(vpsAppsAt)) return null;
        try {
          return await listAll(vpsAppsAt);
        } catch (error) {
          if (!routeMissing(error)) throw error;
          reads.lack(vpsAppsAt);
          return null;
        }
      },
      /**
       * Files a release's manifest for the signature of one of the project's release keys (`signatures:request`), which
       * the key's holder approves on their own device: `{ signRequest }`, `waiting`, with the `matchCode` the holder
       * picks there, its `expiresAt` (10 minutes on) and `signers: { registered, online }`, how many of the
       * organisation's signers hold the key and poll now. A manifest that doesn't name the key, or a key that isn't one
       * of the project's release keys, is `422 validation_failed` under `subject` or `key`.
       * @param {{ key: string, manifest: Buffer, name?: string }} request the key's fingerprint and the manifest's bytes
       */
      fileSignRequest: async ({ key, manifest, name }) => (await call("POST", "/v1/sign-requests", {
        body: {
          kind: "release-manifest", key, project: projectId, subject: manifest.toString("base64"), sha256: createHash("sha256").update(manifest).digest("hex"),
          ...(name === undefined ? {} : { name })
        }
      })).signRequest,
      /**
       * The mobilynet project's release keys (`vps:read`): each its name, fingerprint (the SHA-256 of its SPKI DER, in
       * hex, as a manifest names it), public key (the base64 of its SPKI DER), who added it and when.
       */
      listReleaseKeys: async () => (await call("GET", `${projectAt}/release-keys`)).releaseKeys,
      /**
       * An App Service (`services:manage`): `{ service, refresh }`, `creating`, its first refresh (kind `create`) onto
       * the release `app` names (`{ name, version }`). Its name is its own among the project's services and hosted
       * services (`409 name_taken`); a route's name needs a domain of the project covering it, and its route, where it
       * has one, sends to it: made, taken (one kept sending to nothing), or with `take` moved from what it sends to,
       * which mobilynet otherwise refuses `409 name_taken` with `{ host, routeId }`; an internal one has no
       * routes and is reached as `<name>.<project label>.internal`; `connections` open a port of another service of
       * the project to its instances. Its instances times its size count against the project's vCPU and memory quotas
       * (`429 quota_exceeded`), and a project at its spending cap makes none (`409 spending_cap_reached`). `task` names a
       * task of the release's declaration its first refresh runs once before any instance starts, as a release's.
       * `secretsApp` names the app of the project whose secrets (listAppSecrets) the service takes as each release or
       * settings refresh starts, its own app's unless named (a PATCH names another), and of them those `appSecretNames`
       * names (sorted, at most 100), every one when null or not given (a PATCH names others). `hold` keeps its first
       * refresh held (mobilynet's M-B): built, then waiting with no instance and no task started until startServiceRefresh.
       * @param {{ name: string, region: string, exposure?: "public" | "internal", size: string, instances: number, app: { name?: string, version: string }, settings?: Record<string, unknown>, secrets?: Record<string, string>, routes?: Array<{ host: string, tls?: "edge", take?: boolean }>, connections?: Array<{ to: string, port: number }>, healthCheck?: object, drainSeconds?: number, tags?: Record<string, string>, secretsApp?: string, appSecretNames?: string[] | null, task?: string, hold?: boolean }} spec
       * @param {{ idempotencyKey: string }} context
       */
      createService: (spec, { idempotencyKey }) => call("POST", `${projectAt}/services`, { body: spec, idempotencyKey }),
      /**
       * A hosted service of the catalogue (`hosted:manage`): `{ hostedService, links, operation }`, `creating`, each of
       * its `links` (`[{ consumer: { service }, need? }]`) with its secret fields shown this once, never again. Its
       * machine counts against the project's quotas (`429 quota_exceeded`), and a project at its spending cap makes none
       * (`409 spending_cap_reached`).
       * @param {{ app: string, name?: string, size?: string, region?: string, settings?: Record<string, unknown>, links?: Array<{ consumer: object, need?: string }>, tags?: Record<string, string> }} spec
       * @param {{ idempotencyKey: string }} context
       */
      createHostedService: (spec, { idempotencyKey }) => call("POST", `${projectAt}/hosted-services`, { body: spec, idempotencyKey }),
      /**
       * The mobilynet project's monthly spending cap and this month's spend (`usage:read`): `{ projectId, capNano,
       * month, spentNano, state, currency, meteredUntil, changedAt }`, amounts as whole nano-units in decimal text, `state`
       * `none`, `under`, `warning` (80%) or `reached`, when creates and scale-ups are refused.
       */
      readSpendingCap: async () => (await call("GET", `${projectAt}/spending-cap`)).spendingCap,
      /**
       * One app secret's value (`secrets:read`): `{ name, value, setAt, revision }`. A key a person made sends that
       * person's fresh authenticator code (`authenticatorCode`, good for one read: `403 authenticator_code_required`,
       * `authenticator_code_refused`, `429 authenticator_locked`); a key no person made reads only when it holds
       * `secrets:read` alone and lives at most 10 minutes (`403 secret_read_key_refused`). `404` when none.
       * @param {string} app @param {string} name @param {{ authenticatorCode?: string }} [proof]
       */
      readAppSecret: async (app, name, { authenticatorCode } = {}) => (await call("GET", appSecretPath(app, name), { authenticatorCode })).secret,
      /**
       * Sets one app secret (`services:manage`): `{ name, setAt, revision }`, a new revision each set. A name the
       * release of a service taking them fixes, a link fills, or mobilynet sets is `422 validation_failed` under
       * `name`; a value empty, past 4096 characters or with a NUL under `value`.
       * @param {string} app @param {string} name @param {string} value @param {{ idempotencyKey: string }} context
       */
      putAppSecret: async (app, name, value, { idempotencyKey }) => (await call("PUT", appSecretPath(app, name), { body: { value }, idempotencyKey })).secret,
      /**
       * Removes one app secret (`services:manage`): `{ name, removed: true }`; `404` when none. Services keep the copy
       * they took until their next refresh.
       * @param {string} app @param {string} name
       */
      deleteAppSecret: (app, name) => call("DELETE", appSecretPath(app, name)),
      /**
       * One page of the mobilynet project's events after the id given, oldest first (`events:read`): `{ items, next }`.
       * @param {{ after?: string }} [cursor]
       */
      listEvents: ({ after } = {}) => call("GET", `${projectAt}/events`, { query: { after, limit: PAGE_SIZE } })
    });
  }

  return Object.freeze({
    project,
    /**
     * The calling key as mobilynet names it (any key; mobilynet's whoami): `{ key: { id, name, scopes, expiresAt,
     * provider }, project: { id, name, sandbox } | null, organisation: { id, name } }`, `project` null for an
     * organisation's key. Never names the key's secret.
     */
    whoami: () => call("GET", "/v1/whoami"),
    /** mobilynet's price table in force and those scheduled, and every offered size with its price (any key), kept for minutes. */
    readPrices: () => sharedRead("/v1/prices"),
    /**
     * Every region with its edge's addresses and how many settings and secrets an App Service there holds now
     * (`serviceSettingsMax`, its links' among them), kept for minutes.
     */
    listRegions: async () => (await sharedRead("/v1/regions")).items,
    /** The apps that run as hosted services (any key): `{ currency, items }`, each its interface, sizes and prices; kept for minutes. */
    readHostedCatalogue: () => sharedRead("/v1/hosted-services/catalogue"),
    /**
     * An App Service (`services:read`), or null when mobilynet has none by that id (deleted ones too). A public one has
     * its own name as `target` (`svc-…`, null for an internal one), and lists the routes sending to it (`routes`), each
     * with its id, its own name as its `target` and whether it is live.
     * @param {string} serviceId
     */
    readService: async (serviceId) => (await orNull(() => call("GET", servicePath(serviceId))))?.service ?? null,
    /**
     * Changes an App Service: `{ service, refresh }`. Its count (`instances`, `services:deploy`) changes at once, with
     * no refresh (`409 no_capacity` when its region has no room, the count kept); its size is a refresh (`202`); its
     * health check, drain, routes, connections and tags change at once (`services:manage`), tags replaced whole and
     * starting no refresh; a name its `routes` no longer hold keeps its route, sending to nothing. A count raised or a size made larger is refused past a quota (`429 quota_exceeded`) or at
     * the spending cap (`409 spending_cap_reached`); a count lowered or a smaller size never is.
     * @param {string} serviceId
     * @param {{ instances?: number, size?: string, healthCheck?: object, drainSeconds?: number, routes?: Array<{ host: string, tls?: "edge", take?: boolean }>, connections?: Array<{ to: string, port: number }>, tags?: Record<string, string> }} change
     * @param {{ idempotencyKey?: string }} [context]
     */
    changeService: (serviceId, change, { idempotencyKey } = {}) => call("PATCH", servicePath(serviceId), { body: change, idempotencyKey }),
    /**
     * Deletes an App Service (`services:manage`): `{ service }`, `deleting`, its refreshes stopped, its instances gone
     * with it and its routes kept, sending to nothing; one mobilynet no longer has answers `{ removed: true }`.
     * @param {string} serviceId
     */
    deleteService: (serviceId) => removedOn404(() => call("DELETE", servicePath(serviceId))),
    /**
     * Replaces an App Service's own settings and secrets (`services:manage`): `{ service, refresh }`, a refresh of kind
     * `settings`. Its needs' settings are its links' alone and kept: naming one is refused `422` under its name.
     * @param {string} serviceId @param {{ settings: Record<string, unknown>, secrets: Record<string, string> }} values
     * @param {{ idempotencyKey?: string }} [context]
     */
    putServiceSettings: (serviceId, { settings, secrets }, { idempotencyKey } = {}) => call("PUT", `${servicePath(serviceId)}/settings`, { body: { settings, secrets }, idempotencyKey }),
    /**
     * A new release of an App Service's app, uploaded as its tarball (`services:deploy`): `{ release, build, service,
     * refresh }`, a refresh of kind `release` onto it once it built; a refresh that fails leaves the version before
     * serving. `task` names a task of the release's declaration its refresh runs once (`?task=`, mobilynet's release
     * tasks): after its build passed and before any instance starts, on a temporary instance of its own, the steps
     * `task_started` (its instance) then `task_succeeded`, or `task_failed` with the refresh failed `release_task_failed`
     * (`details: { task, instanceId, outcome }`, the outcome `failed`, `timeout` or `machine_failed`) and nothing rolled
     * out. A malformed name is `422`; one the release doesn't declare fails the refresh `release_task_not_declared` once it
     * built. The task's output is its instance's logs (readServiceLogs `only`), kept 2 days.
     * @param {string} serviceId @param {{ archive: Buffer, sha256: string }} upload @param {{ task?: string | null }} [asked]
     */
    createServiceRelease: (serviceId, { archive, sha256 }, { task = null } = {}) => call("POST", `${servicePath(serviceId)}/releases`, {
      body: archive, contentSha256: sha256, ...(task ? { query: { task } } : {})
    }),
    /**
     * Hands an App Service a release of its app the project has, by its `version` (createRelease uploads it), with the
     * settings it brings (`services:deploy`, and `services:manage` for the settings; mobilynet main c3575399): `{
     * release, build, service, refresh }` as createServiceRelease's. `settings` and `secrets` set those names and
     * `remove` takes names out, over the service's settings and secrets as they are when its refresh starts; every
     * other name is kept, a need's setting refused `422` as its link's alone. Its refresh's new instances and release
     * task start with them while the version before keeps serving with its own, and the service takes them only once
     * the refresh succeeded: one that fails or is aborted leaves them as they were. Checked as a replace is, against
     * the release it moves to: at the call (`422 validation_failed` or `settings_missing`, nothing queued) once its
     * declaration is read and no other refresh is open, else as its build passed (the refresh failed with that code).
     * `hold` keeps its refresh held (mobilynet's M-B): built, then waiting with no instance and no task started until
     * startServiceRefresh, the version before serving untouched. The same Idempotency-Key and body answer the first
     * answer again.
     * @param {string} serviceId
     * @param {{ version: string, settings?: Record<string, unknown>, secrets?: Record<string, string>, remove?: string[], task?: string | null, hold?: boolean }} asked
     * @param {{ idempotencyKey?: string }} [context]
     */
    releaseServiceVersion: (serviceId, { version, settings, secrets, remove, task = null, hold = false }, { idempotencyKey } = {}) => call("POST", `${servicePath(serviceId)}/releases`, {
      body: { version, ...(settings ? { settings } : {}), ...(secrets ? { secrets } : {}), ...(remove?.length ? { remove } : {}), ...(task ? { task } : {}), ...(hold ? { hold: true } : {}) },
      idempotencyKey
    }),
    /**
     * Rolls an App Service back to the version it ran before (`services:deploy`): `{ service, refresh }`, kind
     * `rollback`; `409 no_previous_version` when it has none.
     * @param {string} serviceId
     */
    rollBackService: (serviceId) => call("POST", `${servicePath(serviceId)}/actions/rollback`, { body: {} }),
    /**
     * An App Service's instances not gone (`services:read`), each its version, rotation and health; with `removed`,
     * those removed in the last 2 days too, whose logs are still readable (a release task's instance among them, which
     * is never one of the live ones).
     * @param {string} serviceId @param {{ removed?: boolean }} [filter]
     */
    listServiceInstances: (serviceId, { removed } = {}) => listAll(`${servicePath(serviceId)}/instances`, { removed: removed ? "true" : undefined }),
    /**
     * A page of an App Service's logs (`services:read`): its instances' lines merged in time order, of every instance
     * live or removed in the last 2 days, `only` those named or all `except` those (by name or id; one it has no logs of
     * is `422` naming it), the newest `lines` (200 when absent, at most 1000) before `until` or a page's `before`
     * cursor, or the oldest after an `after` cursor (to follow); `unit` one of the app's services alone, `since` and
     * `text` narrowing it. Read from the instances' hosts by operations, as mobilynet answers it: `{ instances, units,
     * lines, before, after, more, readAt, operations }`, `instances` each `{ id, name, live, removedAt, error }` (an
     * instance whose host couldn't read it has its `error`), `units` the app's services. The first ask answers `202`
     * with `lines` null and the operations running; once they end the same ask answers `200` with `lines`, each `{ at,
     * instance, name, unit, text, error }` (`at` to the microsecond, `unit` the app's service or `start` or `check`,
     * `error` whether it reads as one), a first page for 30 seconds. mobilynet masks each secret's value as `[secret]`.
     * @param {string} serviceId
     * @param {{ only?: string | string[], except?: string | string[], unit?: string, since?: string, until?: string, text?: string, lines?: number, before?: string, after?: string }} [asked]
     */
    readServiceLogs: async (serviceId, asked = {}) => {
      const unknown = Object.keys(asked).find((name) => !LOGS_QUERY.includes(name));
      if (unknown) throw new TypeError(`readServiceLogs takes no ${unknown}: name instances with only (or except), as mobilynet's logs take them.`);
      const query = Object.fromEntries(LOGS_QUERY.map((name) => [name, Array.isArray(asked[name]) ? asked[name].join(",") : asked[name]]));
      return call("GET", `${servicePath(serviceId)}/logs`, { query });
    },
    /**
     * A build's log from byte `after` (`GET /v1/builds/{id}/log`, `vps:read` or `packages:publish`): `{ text, next,
     * state, done }`, at most 256 KiB, `next` the byte to ask from next; with `wait` (0 to 25 seconds) and nothing new
     * it answers when text comes, the build ends or the wait passes.
     * @param {string} buildId @param {{ after?: number, wait?: number }} [from]
     */
    readBuildLog: (buildId, { after = 0, wait } = {}) => call("GET", `/v1/builds/${encodeURIComponent(buildId)}/log`, { query: { after, wait } }),
    /**
     * A build (`GET /v1/builds/{id}`; an App Service's with `services:read`), or null when mobilynet has none by that id:
     * `{ id, state, waiting, estimate, error, createdAt, startedAt, finishedAt, … }`, its state `queued`, `building`,
     * `succeeded` or `failed`. A queued one's `waiting` is what it waits for in mobilynet's own words (`{ for, words,
     * ahead, latestAt? }`: `for` its project's builds before it, a build server holding its base, a free build server, a
     * retry, or being sent within seconds), and a queued or running one's `estimate` when it should start and end
     * (`{ startsBy, endsBy, limitAt, words }`, each time null when mobilynet can't say).
     * @param {string} buildId
     */
    readBuild: async (buildId) => (await orNull(() => call("GET", `/v1/builds/${encodeURIComponent(buildId)}`)))?.build ?? null,
    /**
     * Ends a build (`POST /v1/builds/{id}/actions/end`; an App Service's with `services:deploy`): `{ build }`. A queued
     * one fails `cancelled` at once and a running one when its host has stopped it; whatever waited on it is told. One
     * that ended already is `409 invalid_state`.
     * @param {string} buildId
     */
    endBuild: (buildId) => call("POST", `/v1/builds/${encodeURIComponent(buildId)}/actions/end`, { body: {} }),
    /** An App Service's refreshes, newest first (`services:read`). @param {string} serviceId */
    listServiceRefreshes: (serviceId) => listAll(`${servicePath(serviceId)}/refreshes`),
    /**
     * One refresh of an App Service (`services:read`): `{ id, serviceId, kind, state, fromVersion, toVersion, buildId,
     * held, task, steps, error, createdAt, startedAt, finishedAt }`, `task` the name of the release task it was asked
     * for, or null. @param {string} serviceId @param {string} refreshId
     */
    readServiceRefresh: async (serviceId, refreshId) => (await call("GET", `${servicePath(serviceId)}/refreshes/${encodeURIComponent(refreshId)}`)).refresh,
    /**
     * Aborts a refresh of an App Service (`services:deploy`): `{ refresh }`. A queued one ends `aborted` at once; one
     * building or rolling is `aborting` until mobilynet's next pass drains its new instances and ends it `aborted`, the
     * version before kept. One that ended is `409 refresh_not_running`. Its build goes on: endBuild ends it.
     * @param {string} serviceId @param {string} refreshId
     */
    abortServiceRefresh: async (serviceId, refreshId) => (await call("POST",
      `${servicePath(serviceId)}/refreshes/${encodeURIComponent(refreshId)}/actions/abort`, { body: {} })).refresh,
    /**
     * Starts a held refresh of an App Service (`services:deploy`, mobilynet's M-B): `{ refresh }`, no longer held, step
     * `started`; it rolls once its build passed, its settings (a link's made while it waited among them) checked then.
     * One not held, or ended, is `409 refresh_not_held`.
     * @param {string} serviceId @param {string} refreshId
     */
    startServiceRefresh: async (serviceId, refreshId) => (await call("POST",
      `${servicePath(serviceId)}/refreshes/${encodeURIComponent(refreshId)}/actions/start`, { body: {} })).refresh,
    /** A hosted service (`hosted:read`), or null when mobilynet has none by that id (deleted ones too). @param {string} hostedServiceId */
    readHostedService: async (hostedServiceId) => (await orNull(() => call("GET", hostedPath(hostedServiceId))))?.hostedService ?? null,
    /**
     * Resizes a hosted service to another of its app's sizes, or replaces its tags (`hosted:manage`): `{ hostedService,
     * operation }`, `202` `resizing`, or `200` with no operation when its machine already is that size or only its
     * tags changed. A larger size is refused past a quota or at the spending cap, as a create is.
     * @param {string} hostedServiceId @param {{ size?: string, tags?: Record<string, string> }} change
     * @param {{ idempotencyKey?: string }} [context]
     */
    changeHostedService: (hostedServiceId, change, { idempotencyKey } = {}) => call("PATCH", hostedPath(hostedServiceId), { body: change, idempotencyKey }),
    /**
     * Deletes a hosted service (`hosted:manage`): `{ hostedService, operation }`, its data kept 72 hours. One with
     * links is refused `409 hosted_service_linked` unless `revokeLinks` ends them with it; one mobilynet no longer has
     * answers `{ removed: true }`.
     * @param {string} hostedServiceId @param {{ revokeLinks?: boolean }} [options]
     */
    deleteHostedService: (hostedServiceId, { revokeLinks = false } = {}) => removedOn404(() => call(
      "DELETE",
      hostedPath(hostedServiceId),
      revokeLinks ? { query: { links: "revoke" } } : {}
    )),
    /**
     * A hosted service's backups (`hosted:read`), as a machine's are read: `{ enabled, apps: [{ app, lastLog, lastLogAt,
     * failure, restorable: { from, to } | null }], bases, restoredFrom, disk: { enabled, available, server, everyHours,
     * failure, held, newest, storedBytes, backups: [{ label, at, restorableUntil, ... }] } }`, the disk's newest first.
     * Kept a moment unless `fresh`.
     * @param {string} hostedServiceId @param {{ fresh?: boolean }} [asked]
     */
    readHostedBackups: async (hostedServiceId, asked) => (await pictureRead(`${hostedPath(hostedServiceId)}/backups`, asked)).backups,
    /**
     * A hosted service's links not revoked (`hosted:read`), with no secret field; kept a moment unless `fresh`.
     * @param {string} hostedServiceId @param {{ fresh?: boolean }} [asked]
     */
    listHostedLinks: (hostedServiceId, asked) => pictureList(`${hostedPath(hostedServiceId)}/links`, {}, asked),
    /**
     * Links a hosted service to a consumer, an App Service of its project (`hosted:manage` and `services:manage`):
     * `{ link, connection }`, `connection` with the secret fields shown this once. The consumer holds the link's fields
     * under its need (`DB.host`), which fill the names its release's need names (design C), through a settings refresh;
     * `need` names one when it declares several.
     * @param {string} hostedServiceId
     * @param {{ consumer: { service: string }, need?: string }} link
     * @param {{ idempotencyKey?: string }} [context]
     */
    linkHostedService: (hostedServiceId, { consumer, need }, { idempotencyKey } = {}) => call(
      "POST",
      `${hostedPath(hostedServiceId)}/links`,
      { body: { consumer, ...(need === undefined ? {} : { need }) }, idempotencyKey }
    ),
    /**
     * Removes a link (`hosted:manage`): `{ link }`, `revoking` until its credential is gone, its need's settings taken
     * out of its consumer; one mobilynet no longer has answers `{ removed: true }`.
     * @param {string} hostedServiceId @param {string} linkId
     */
    unlinkHostedService: (hostedServiceId, linkId) => removedOn404(() => call("DELETE", `${hostedPath(hostedServiceId)}/links/${encodeURIComponent(linkId)}`)),
    /**
     * Takes a named lease in the credential's mobilynet project (`services:deploy`): `{ lease }`, `{ id, name, holder,
     * since, expiresAt }`, for at most 60 minutes. While another holds it, `409 lease_held` with its `holder`, `since`
     * and `expiresAt`.
     * @param {{ name: string, holder: string, seconds: number }} lease
     */
    takeLease: ({ name, holder, seconds }) => call("POST", "/v1/leases", { body: { name, holder, seconds } }),
    /** Renews a lease this credential holds for `seconds` from now. @param {string} leaseId @param {{ seconds: number }} renewal */
    renewLease: (leaseId, { seconds }) => call("PATCH", leasePath(leaseId), { body: { seconds } }),
    /** Gives a lease up; one already gone answers `{ removed: true }`. @param {string} leaseId */
    releaseLease: (leaseId) => removedOn404(() => call("DELETE", leasePath(leaseId))),
    /**
     * A sign request this key filed (`signatures:request`), or null when mobilynet has none by that id: its `state`
     * (`waiting`, `chosen`, `approved`, `refused`, `expired` or `cancelled`), `reason`, `matchCode`, `expiresAt`, its
     * `signers` while open and its `signature` (base64) once approved. `wait` (seconds, at most 25) holds the answer
     * while it is open until it changes; `signal` ends the wait early, as no answer.
     * @param {string} signRequestId @param {{ wait?: number, signal?: AbortSignal }} [options]
     */
    readSignRequest: async (signRequestId, { wait = 0, signal } = {}) => (await orNull(() => call("GET", signRequestPath(signRequestId), {
      query: { wait: wait > 0 ? wait : undefined }, signal, timeoutMs: (wait + LONG_POLL_SPARE_SECONDS) * 1000
    })))?.signRequest ?? null,
    /**
     * Cancels an open sign request this key filed (`signatures:request`): `{ signRequest }`, `cancelled`. One that ended
     * is `409 invalid_state`, one past its 10 minutes `409 sign_request_expired`. @param {string} signRequestId
     */
    cancelSignRequest: async (signRequestId) => (await call("POST", `${signRequestPath(signRequestId)}/cancel`, { body: {} })).signRequest,
    /** A machine's apps (`vps:read`): each its name, package (a catalogue app's), version, wanted version and state. @param {string} vpsId */
    listVpsApps: async (vpsId) => (await call("GET", appsPath(vpsId))).items,
    /** A machine's app (`vps:read`), or null when the machine or the app is none. @param {string} vpsId @param {string} app */
    readVpsApp: async (vpsId, app) => (await orNull(() => call("GET", appsPath(vpsId, app))))?.app ?? null,
    /**
     * A machine's app's secrets (`vps:read`): each its name, `setAt` (null before mobilynet kept it), `required` and
     * `restoreOnly`, never a value. Reading one (`secrets:read`) takes an app secret's proof; setting one (`vps:manage`)
     * reaches the app at once (`{ app, operation, secret }`); removing a setting (`vps:manage`, `{ app, operation }`)
     * refuses a required one `422` under its name. A restore-only one is `409 setting_restore_only` to a read and a set,
     * and `422` under its name to a removal, with the field code `setting_restore_only` (`details.fieldCodes`, from
     * mobilynet's release 3). @param {string} vpsId @param {string} app
     */
    listVpsAppSecrets: async (vpsId, app) => (await call("GET", `${appsPath(vpsId, app)}/secrets`)).items,
    /** @param {string} vpsId @param {string} app @param {string} name @param {{ authenticatorCode?: string }} [proof] */
    readVpsAppSecret: async (vpsId, app, name, { authenticatorCode } = {}) => (await call("GET", `${appsPath(vpsId, app)}/secrets/${encodeURIComponent(name)}`, { authenticatorCode })).secret,
    /** @param {string} vpsId @param {string} app @param {string} name @param {string} value */
    putVpsAppSecret: (vpsId, app, name, value) => call("PUT", `${appsPath(vpsId, app)}/secrets/${encodeURIComponent(name)}`, { body: { value } }),
    /** @param {string} vpsId @param {string} app @param {string} name */
    deleteVpsAppSetting: (vpsId, app, name) => call("DELETE", `${appsPath(vpsId, app)}/settings/${encodeURIComponent(name)}`),
    /**
     * Hands a machine's app a signed prebuilt release (`vps:manage`), as mn's app release --prebuilt sends it: a plain
     * tar of manifest.json, manifest.sig and output.tar, streamed from the output's file, with `MobilyNet-Release:
     * prebuilt` and the output's SHA-256, and no Idempotency-Key (the same output again answers the release it made).
     * `202 { release, build, app }`; a release mobilynet refuses is `422 validation_failed` under its field.
     * @param {string} vpsId @param {string} app
     * @param {{ manifest: Buffer, signature: string, output: { path: string, sha256: string } }} release
     */
    releasePrebuilt: async (vpsId, app, { manifest, signature, output }) => {
      const { size } = await stat(output.path);
      return call("POST", `${appsPath(vpsId, app)}/releases`, {
        tar: () => prebuiltTar({ manifest, signature, output, size }),
        release: "prebuilt",
        contentSha256: output.sha256
      });
    }
  });
}

export { KEPT_READS, KEY_PACE, MobilynetError, createMobilynetClient, routableLookup, tagQuery };
