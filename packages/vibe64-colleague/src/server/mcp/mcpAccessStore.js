import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { readFile } from "node:fs/promises";
import { writeFileAtomic } from "@local/vibe64-core/server/atomicFile";
import { privateStatePath } from "@local/vibe64-core/server/privateStores";
import { ruleStartedAt } from "@local/vibe64-core/server/ruleStart";

// Who may act through Colleague's MCP door, kept in the editor's private state (0600 in a 0700 folder, which no
// session, agent or Preview reaches): the OAuth clients that registered themselves, each person's approved clients
// (grants) with their tokens, and each person's personal access tokens. Every token and refresh token is stored only
// as its SHA-256; the person sees a personal access token once. Authorization requests waiting for the person and
// authorization codes live in memory only: a restart ends them, and the client starts its sign-in again.
//
// A personal access token expires once it goes TOKEN_IDLE_MS unused (each use moves its end), unless the person made
// it never to expire. A token made before this rule began counts its idle time from when the rule first ran on this
// editor (token-expiry-started.json, written once beside the store: ruleStart.js), so none ends on the day the rule
// ships, however late, and no stored token needs rewriting.

const STORE_VERSION = 1;
const ACCESS_TOKEN_MS = 60 * 60 * 1000;
const REFRESH_TOKEN_MS = 30 * 24 * 60 * 60 * 1000;
const CODE_MS = 60 * 1000;
const REQUEST_MS = 10 * 60 * 1000;
// A use moves a token's end at once, in memory; the file gets it at most once a day per grant or token (and at stop),
// so busy agents do not rewrite it on every call, and a crash loses at most a day of a 90-day window.
const LAST_USE_WRITE_MS = 24 * 60 * 60 * 1000;
const TOKEN_IDLE_MS = 90 * 24 * 60 * 60 * 1000;
const MAX_CLIENTS = 200;
const MAX_ACCESS_TOKENS_PER_GRANT = 4;
const MAX_TOKENS_PER_PERSON = 20;
const MAX_PENDING = 200;
const MAX_PENDING_PER_CLIENT = 5;
const MAX_REUSED_REFRESH_HASHES = 8;

const hash = value => createHash("sha256").update(String(value)).digest("hex");
const secret = prefix => `${prefix}${randomBytes(32).toString("base64url")}`;
const sameHash = (left, right) => left.length === right.length && timingSafeEqual(Buffer.from(left), Buffer.from(right));

/**
 * The person a grant or token acts for: `key` names them in the store ("local" for a standalone editor's own person),
 * `username` is what the host resolves them by ("" for the local person), `displayName` what the chat and lists show.
 * @typedef {{ key: string, username: string, displayName: string }} McpPerson
 */

/**
 * When a personal access token expires, in milliseconds, or null for one made never to expire: TOKEN_IDLE_MS after its
 * last use, its creation or the expiry rule's start here, whichever is latest.
 * @param {{ neverExpires?: boolean, lastUsedAt?: string, createdAt?: string }} entry
 * @param {number} ruleStart when the expiry rule first ran on this editor
 * @returns {number | null}
 */
function tokenExpiresAt(entry, ruleStart) {
  if (entry.neverExpires === true) return null;
  const lastActive = Math.max(Date.parse(entry.lastUsedAt || "") || 0, Date.parse(entry.createdAt || "") || 0, ruleStart);
  return lastActive + TOKEN_IDLE_MS;
}

/**
 * The PKCE S256 check: BASE64URL(SHA256(verifier)) equals the challenge.
 * @param {string} verifier
 * @param {string} challenge
 */
function pkceMatches(verifier, challenge) {
  if (!/^[A-Za-z0-9._~-]{43,128}$/u.test(String(verifier || ""))) return false;
  const computed = createHash("sha256").update(verifier).digest("base64url");
  return sameHash(computed, String(challenge || ""));
}

/**
 * @param {object} options
 * @param {string} options.systemRoot
 * @param {() => number} [options.now]
 */
function createMcpAccessStore({ systemRoot, now = Date.now }) {
  // A folder of its own: Colleague's folder holds only each person's conversations, which its upgrades check.
  const file = privateStatePath(systemRoot, "connected-agents", "access.json");
  const ruleStartFile = privateStatePath(systemRoot, "connected-agents", "token-expiry-started.json");
  // When the expiry rule first ran here (read once, then kept), and its read while it is under way.
  let tokenRuleStart = 0;
  let ruleStartReading = null;
  /** @type {Map<string, object>} */
  const pendingRequests = new Map();
  /** @type {Map<string, object>} */
  const codes = new Map();
  const lastUseWrites = new Map();
  let state = null;
  let writing = Promise.resolve();
  let lastUseTimer = null;

  async function load() {
    // The expiry rule's start, read (or written, the first time) before any token is judged; a failed read is tried
    // again by the next call.
    ruleStartReading ??= ruleStartedAt(ruleStartFile, now()).catch((error) => {
      ruleStartReading = null;
      throw error;
    });
    tokenRuleStart = await ruleStartReading;
    if (state) return state;
    let text = "";
    try {
      text = await readFile(file, "utf8");
    } catch (error) {
      if (error?.code !== "ENOENT") throw error;
    }
    const parsed = text ? JSON.parse(text) : null;
    if (parsed && parsed.version !== STORE_VERSION) {
      throw new Error(`Connected agents file ${file} has version ${parsed.version}; this editor reads ${STORE_VERSION}.`);
    }
    state ??= {
      version: STORE_VERSION,
      clients: Array.isArray(parsed?.clients) ? parsed.clients : [],
      grants: Array.isArray(parsed?.grants) ? parsed.grants : [],
      tokens: Array.isArray(parsed?.tokens) ? parsed.tokens : []
    };
    return state;
  }

  function save() {
    const text = JSON.stringify(state);
    const write = writing.then(() => writeFileAtomic(file, text, { directoryMode: 0o700, fileMode: 0o600 }));
    writing = write.catch(() => {}); // The next save waits; this one's failure reaches its caller.
    return write;
  }

  /** Changes the store one change at a time, then saves it. */
  async function change(operation) {
    await load();
    const result = await operation(state);
    await save();
    return result;
  }

  function prune(current) {
    const at = now();
    for (const grant of current.grants) {
      grant.accessTokens = (grant.accessTokens || []).filter(token => token.expiresAt > at).slice(-MAX_ACCESS_TOKENS_PER_GRANT);
    }
    current.grants = current.grants.filter(grant => grant.refreshExpiresAt > at);
    for (const [key, value] of pendingRequests) if (value.expiresAt <= at) pendingRequests.delete(key);
    for (const [key, value] of codes) if (value.expiresAt <= at) codes.delete(key);
  }

  /**
   * Dynamic client registration (RFC 7591): a public client, with the redirect addresses it gave. When the table is
   * full, the oldest client nobody approved goes first, but only once its sign-in could no longer be waiting
   * (REQUEST_MS): a flood of registrations is refused rather than pushing out the client a person is signing in.
   * @param {{ clientName: string, redirectUris: string[] }} client
   */
  function registerClient({ clientName, redirectUris }) {
    return change(current => {
      if (current.clients.length >= MAX_CLIENTS) {
        const index = idleClientIndex(current);
        if (index < 0) {
          const message = "This editor has too many agents signing in or connected to register another. Try again in a few minutes.";
          throw Object.assign(new Error(message), { code: "too_many_clients" });
        }
        current.clients.splice(index, 1);
      }
      const client = { clientId: `v64c_${randomUUID()}`, clientName, redirectUris, createdAt: new Date(now()).toISOString() };
      current.clients.push(client);
      return { ...client };
    });
  }

  /** The index of the oldest client nobody approved and no sign-in can still be waiting for, or -1. */
  function idleClientIndex(current) {
    const approved = new Set(current.grants.map(grant => grant.clientId));
    const waiting = new Set([...pendingRequests.values()].filter(request => request.expiresAt > now()).map(request => request.clientId));
    const youngest = now() - REQUEST_MS;
    return current.clients.findIndex(client => !approved.has(client.clientId) && !waiting.has(client.clientId) &&
      !(Date.parse(client.createdAt) > youngest));
  }

  async function readClient(clientId) {
    const client = (await load()).clients.find(item => item.clientId === clientId);
    return client ? { ...client } : null;
  }

  /**
   * An authorization request waiting for the person's approval in the editor. One client keeps at most
   * MAX_PENDING_PER_CLIENT (its own oldest goes); when every client's together fill the table, a new one is refused
   * rather than ending a request a person may be answering.
   * @param {object} request client, redirect, PKCE challenge, state and resource as the client sent them
   */
  function openRequest(request) {
    prune(state || { grants: [] });
    const own = [...pendingRequests.values()].filter(pending => pending.clientId === request.clientId);
    if (own.length >= MAX_PENDING_PER_CLIENT) pendingRequests.delete(own[0].requestId);
    if (pendingRequests.size >= MAX_PENDING) {
      throw Object.assign(new Error("Too many agent sign-ins are waiting here. Try again in a few minutes."), { code: "too_many_requests" });
    }
    const requestId = randomBytes(24).toString("base64url");
    pendingRequests.set(requestId, { ...request, requestId, expiresAt: now() + REQUEST_MS });
    return requestId;
  }

  function readRequest(requestId) {
    const request = pendingRequests.get(String(requestId || ""));
    if (!request || request.expiresAt <= now()) return null;
    return { ...request };
  }

  /**
   * The person's answer ends the request: an approval issues a one-minute, single-use code bound to its client,
   * redirect address, PKCE challenge and the approving person.
   * @param {string} requestId
   * @param {McpPerson | null} person null when the person declined
   */
  function answerRequest(requestId, person) {
    const request = readRequest(requestId);
    pendingRequests.delete(String(requestId || ""));
    if (!request) return null;
    if (!person) return { request, code: "" };
    const code = secret("v64code_");
    codes.set(hash(code), {
      clientId: request.clientId,
      clientName: request.clientName,
      redirectUri: request.redirectUri,
      redirectUriNamed: request.redirectUriNamed !== false,
      codeChallenge: request.codeChallenge,
      resource: request.resource,
      person,
      expiresAt: now() + CODE_MS
    });
    return { request, code };
  }

  function issueTokens(grant) {
    const accessToken = secret("v64at_");
    const refreshToken = secret("v64rt_");
    const at = now();
    grant.accessTokens = [...(grant.accessTokens || []).filter(token => token.expiresAt > at), {
      hash: hash(accessToken),
      expiresAt: at + ACCESS_TOKEN_MS
    }].slice(-MAX_ACCESS_TOKENS_PER_GRANT);
    // A refresh token this grant already spent, presented again, ends it (refresh).
    if (grant.refreshHash) {
      grant.spentRefreshHashes = [...(grant.spentRefreshHashes || []), grant.refreshHash].slice(-MAX_REUSED_REFRESH_HASHES);
    }
    grant.refreshHash = hash(refreshToken);
    grant.refreshExpiresAt = at + REFRESH_TOKEN_MS;
    return { accessToken, refreshToken, expiresIn: Math.floor(ACCESS_TOKEN_MS / 1000) };
  }

  /**
   * The token request's authorization code grant. Refuses an unknown, used or expired code, another client's or
   * redirect address's code, and a verifier that does not match the code's challenge (the code is spent either way).
   * A code whose authorization request named no redirect (the client's one registered address) needs none here.
   * @param {{ code: string, clientId: string, redirectUri: string, codeVerifier: string }} input
   */
  async function exchangeCode({ code, clientId, redirectUri, codeVerifier }) {
    const key = hash(code);
    const issued = codes.get(key);
    codes.delete(key);
    if (!issued || issued.expiresAt <= now() || issued.clientId !== clientId) return null;
    if (redirectUri ? issued.redirectUri !== redirectUri : issued.redirectUriNamed) return null;
    if (!pkceMatches(codeVerifier, issued.codeChallenge)) return null;
    if (!await readClient(clientId)) return null;
    return change(current => {
      prune(current);
      const grant = {
        grantId: randomUUID(),
        clientId,
        clientName: issued.clientName,
        person: issued.person,
        resource: issued.resource || "",
        createdAt: new Date(now()).toISOString(),
        lastUsedAt: ""
      };
      const tokens = issueTokens(grant);
      current.grants.push(grant);
      return { ...tokens, grantId: grant.grantId };
    });
  }

  /**
   * The refresh token grant: a refresh token works once, and its answer carries the next one. One presented again
   * after it was spent was stolen or replayed (OAuth 2.1, refresh token rotation): its grant ends, so neither the thief
   * nor the client keeps access, and the answer names it (`reusedGrantId`) for its connections to end too.
   * @param {{ refreshToken: string, clientId: string }} input
   * @returns {Promise<{ accessToken: string, refreshToken: string, expiresIn: number, grantId: string } |
   *   { reusedGrantId: string } | null>}
   */
  async function refresh({ refreshToken, clientId }) {
    const key = hash(refreshToken);
    const current = await load();
    const reused = current.grants.find(item => (item.spentRefreshHashes || []).some(spent => sameHash(spent, key)));
    if (reused) {
      return change(latest => {
        latest.grants = latest.grants.filter(item => item.grantId !== reused.grantId);
        return { reusedGrantId: reused.grantId };
      });
    }
    const grant = current.grants.find(item => item.refreshHash && sameHash(item.refreshHash, key));
    if (!grant || grant.refreshExpiresAt <= now() || grant.clientId !== clientId) return null;
    return change(() => ({ ...issueTokens(grant), grantId: grant.grantId }));
  }

  /** Whether a personal access token has gone unused too long (tokenExpiresAt). */
  function tokenExpired(entry) {
    const expiresAt = tokenExpiresAt(entry, tokenRuleStart);
    return expiresAt !== null && expiresAt <= now();
  }

  /**
   * Who a bearer token acts for, or null: an approved client's unexpired access token, or a personal access token that
   * has not gone unused too long. Records its use, which moves the token's end, written at most once a day.
   * @param {string} token
   * @returns {Promise<{ kind: "grant" | "token", id: string, clientName: string, person: McpPerson } | null>}
   */
  async function authenticate(token) {
    const value = String(token || "");
    if (!value) return null;
    const key = hash(value);
    const current = await load();
    const at = now();
    if (value.startsWith("v64at_")) {
      const grant = current.grants.find(item => (item.accessTokens || []).some(entry => entry.expiresAt > at && sameHash(entry.hash, key)));
      if (!grant) return null;
      await noteUse(grant);
      return { kind: "grant", id: grant.grantId, clientName: grant.clientName, person: { ...grant.person } };
    }
    if (value.startsWith("v64pat_")) {
      const entry = current.tokens.find(item => sameHash(item.hash, key));
      if (!entry || tokenExpired(entry)) return null;
      await noteUse(entry);
      return { kind: "token", id: entry.tokenId, clientName: entry.name, person: { ...entry.person } };
    }
    return null;
  }

  /**
   * Records a use in memory at once; writes it when this grant or token's last write is a day old (awaited, so a
   * day's first call pays for one write), and otherwise leaves it to a deferred write or the stop. A failed write
   * refuses no call: the use stays in memory for the next write.
   */
  async function noteUse(entry) {
    entry.lastUsedAt = new Date(now()).toISOString();
    const id = entry.grantId || entry.tokenId;
    if (now() - (lastUseWrites.get(id) || 0) < LAST_USE_WRITE_MS) {
      if (!lastUseTimer) {
        lastUseTimer = setTimeout(() => {
          lastUseTimer = null;
          void save().catch(() => {});
        }, LAST_USE_WRITE_MS);
        lastUseTimer.unref();
      }
      return;
    }
    lastUseWrites.set(id, now());
    await save().catch(() => {});
  }

  /** A person's approved clients and personal access tokens, without any secret. */
  async function listFor(person) {
    const current = await load();
    prune(current);
    return {
      agents: current.grants.filter(grant => grant.person.key === person.key).map(grant => ({
        grantId: grant.grantId,
        clientName: grant.clientName,
        createdAt: grant.createdAt,
        lastUsedAt: grant.lastUsedAt || ""
      })),
      tokens: current.tokens.filter(entry => entry.person.key === person.key).map(entry => {
        const expiresAt = tokenExpiresAt(entry, tokenRuleStart);
        return {
          tokenId: entry.tokenId,
          name: entry.name,
          createdAt: entry.createdAt,
          lastUsedAt: entry.lastUsedAt || "",
          // "" for a token that never expires; an expired one stays listed, saying so, until the person revokes it.
          expiresAt: expiresAt === null ? "" : new Date(expiresAt).toISOString(),
          expired: tokenExpired(entry)
        };
      })
    };
  }

  /**
   * Ends one of the person's approved clients, or a grant named by any of its tokens (the token endpoint's
   * revocation). Answers the ended grant's id, or "".
   * @param {{ grantId?: string, token?: string, person?: McpPerson }} input
   */
  function revokeGrant({ grantId = "", token = "", person = null }) {
    return change(current => {
      const key = token ? hash(token) : "";
      const index = current.grants.findIndex(grant => grantId ? grant.grantId === grantId && (!person || grant.person.key === person.key)
        : Boolean(key) && (sameHash(grant.refreshHash || "", key) || (grant.accessTokens || []).some(entry => sameHash(entry.hash, key))));
      if (index < 0) return "";
      return current.grants.splice(index, 1)[0].grantId;
    });
  }

  /**
   * A personal access token: shown once, in this answer only. It expires after TOKEN_IDLE_MS unused, unless the person
   * chose that it never expires.
   * @param {McpPerson} person
   * @param {string} name
   * @param {{ neverExpires?: boolean }} [options]
   */
  function createToken(person, name, { neverExpires = false } = {}) {
    return change(current => {
      if (current.tokens.filter(entry => entry.person.key === person.key).length >= MAX_TOKENS_PER_PERSON) {
        throw Object.assign(new Error(`Revoke a token first: a person keeps at most ${MAX_TOKENS_PER_PERSON}.`), { code: "too_many_tokens" });
      }
      const token = secret("v64pat_");
      const entry = {
        tokenId: randomUUID(),
        name,
        hash: hash(token),
        person,
        createdAt: new Date(now()).toISOString(),
        lastUsedAt: "",
        ...(neverExpires === true ? { neverExpires: true } : {})
      };
      current.tokens.push(entry);
      const expiresAt = tokenExpiresAt(entry, tokenRuleStart);
      return { tokenId: entry.tokenId, name, token, expiresAt: expiresAt === null ? "" : new Date(expiresAt).toISOString() };
    });
  }

  function revokeToken(person, tokenId) {
    return change(current => {
      const index = current.tokens.findIndex(entry => entry.tokenId === tokenId && entry.person.key === person.key);
      if (index < 0) return "";
      return current.tokens.splice(index, 1)[0].tokenId;
    });
  }

  /** Whether a grant or token still exists and has not expired: checked on every call and every watch reading. */
  async function active(access) {
    const current = await load();
    return access.kind === "grant" ? current.grants.some(grant => grant.grantId === access.id && grant.refreshExpiresAt > now())
      : current.tokens.some(entry => entry.tokenId === access.id && !tokenExpired(entry));
  }

  /**
   * Drops every grant and personal access token a person holds, by the username the host resolves them by: the host
   * calls it when the person stops being a member, so adding the same login again later restores none of them.
   * Answers the dropped grants' and tokens' ids, for their connections to end; one with none writes nothing.
   * @param {string} username
   * @returns {Promise<string[]>}
   */
  async function forgetPerson(username) {
    const name = String(username || "").trim();
    if (!name) return [];
    const holds = entry => entry.person?.username === name;
    const current = await load();
    if (!current.grants.some(holds) && !current.tokens.some(holds)) return [];
    return change(latest => {
      const dropped = [
        ...latest.grants.filter(holds).map(grant => grant.grantId),
        ...latest.tokens.filter(holds).map(entry => entry.tokenId)
      ];
      latest.grants = latest.grants.filter(grant => !holds(grant));
      latest.tokens = latest.tokens.filter(entry => !holds(entry));
      return dropped;
    });
  }

  /**
   * Writes only the last use a request deferred (noteUse): every other change was written as it was made. The stop
   * once rewrote the unchanged file, flushed, and on a busy workspace that outlasted the editor's whole stop (22 Dec
   * 2026: still stopping at 775 ms of its 850).
   */
  async function close() {
    const deferred = Boolean(lastUseTimer);
    clearTimeout(lastUseTimer);
    lastUseTimer = null;
    if (deferred) await save();
  }

  return Object.freeze({
    file,
    registerClient,
    readClient,
    openRequest,
    readRequest,
    answerRequest,
    exchangeCode,
    refresh,
    authenticate,
    listFor,
    revokeGrant,
    createToken,
    revokeToken,
    active,
    forgetPerson,
    close
  });
}

export { TOKEN_IDLE_MS, createMcpAccessStore, pkceMatches, tokenExpiresAt };
