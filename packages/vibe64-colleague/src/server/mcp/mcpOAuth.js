import { CONNECTED_AGENTS_PAGE_PATH } from "../../shared/connectedAgents.js";

// The workspace's own sign-in as an OAuth 2.1 authorization server for Colleague's MCP door, as MCP's authorization
// specification asks: protected resource metadata (RFC 9728) naming this editor as the authorization server, its
// metadata (RFC 8414), dynamic client registration (RFC 7591) of public clients, the authorization code grant with
// PKCE S256 only, refresh tokens that work once, and revocation (RFC 7009). The person approves a client on the
// editor's Connected agents page, signed in as they sign in to the editor; nothing here reads a sign-in itself.

const MCP_PATH = "/mcp";
const PROTECTED_RESOURCE_PATH = "/.well-known/oauth-protected-resource";
const AUTHORIZATION_SERVER_PATH = "/.well-known/oauth-authorization-server";
const OAUTH_PATHS = Object.freeze({
  register: "/oauth/register",
  authorize: "/oauth/authorize",
  token: "/oauth/token",
  revoke: "/oauth/revoke"
});
/**
 * The paths that carry their own authority (a bearer token, a registration, a code and its verifier, or nothing
 * secret at all), which a host's sign-in gate, and the standalone editor's local access gate and development server,
 * let through to the editor without a signed-in session. The authorize
 * path only redirects to the editor's page, which is signed in as usual.
 */
const MCP_PUBLIC_PATHS = Object.freeze([
  MCP_PATH,
  PROTECTED_RESOURCE_PATH,
  `${PROTECTED_RESOURCE_PATH}${MCP_PATH}`,
  AUTHORIZATION_SERVER_PATH,
  OAUTH_PATHS.register,
  OAUTH_PATHS.authorize,
  OAUTH_PATHS.token,
  OAUTH_PATHS.revoke
]);
const FORM_CONTENT_TYPE = "application/x-www-form-urlencoded";
const MAX_FORM_BYTES = 16 * 1024;
const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);
/**
 * How many requests one client address may send to each unauthenticated OAuth path in its window: an agent registers
 * and signs in a few times a day, and refreshes once an hour, so a flood is refused long before it fills the store's
 * tables (mcpAccessStore's caps) or rewrites its file. The address is Fastify's `request.ip`, the client behind the
 * host's trusted proxies.
 */
const OAUTH_RATE_LIMITS = Object.freeze({
  register: Object.freeze({ max: 20, windowMs: 10 * 60 * 1000 }),
  authorize: Object.freeze({ max: 60, windowMs: 10 * 60 * 1000 }),
  token: Object.freeze({ max: 60, windowMs: 60 * 1000 }),
  revoke: Object.freeze({ max: 60, windowMs: 60 * 1000 })
});
const MAX_LIMITED_ADDRESSES = 10_000;

/**
 * The editor's address as the client reached it: the issuer, and the base of every address in the metadata.
 * @param {import("fastify").FastifyRequest} request
 */
function requestOrigin(request) {
  return `${request.protocol}://${request.host || request.headers.host}`;
}

/**
 * Whether a client may receive codes at this address: https anywhere, or http on this computer only (a local
 * client's callback, such as Claude Code's).
 * @param {unknown} value
 */
function acceptableRedirect(value) {
  try {
    const url = new URL(String(value));
    if (url.hash || url.username || url.password) return false;
    return url.protocol === "https:" || url.protocol === "http:" && LOOPBACK_HOSTS.has(url.hostname);
  } catch {
    return false;
  }
}

/**
 * Fixed-window counts per path and client address. The oldest address is forgotten first once the table is full.
 * @param {typeof OAUTH_RATE_LIMITS} limits
 * @param {() => number} now
 */
function createRateLimiter(limits, now) {
  /** @type {Map<string, { count: number, resetAt: number }>} */
  const windows = new Map();
  /**
   * Seconds until this address may send again on this path, or 0 when this request is within its limit.
   * @param {keyof typeof OAUTH_RATE_LIMITS} name
   * @param {string} address
   */
  return function wait(name, address) {
    const at = now();
    const key = `${name} ${address}`;
    let entry = windows.get(key);
    if (!entry || entry.resetAt <= at) {
      windows.delete(key);
      if (windows.size >= MAX_LIMITED_ADDRESSES) windows.delete(windows.keys().next().value);
      entry = { count: 0, resetAt: at + limits[name].windowMs };
      windows.set(key, entry);
    }
    entry.count += 1;
    return entry.count > limits[name].max ? Math.max(1, Math.ceil((entry.resetAt - at) / 1000)) : 0;
  };
}

function withParams(address, params) {
  const url = new URL(address);
  for (const [key, value] of Object.entries(params)) if (value) url.searchParams.set(key, value);
  return url.href;
}

/**
 * @param {import("fastify").FastifyInstance} fastify
 * @param {object} options
 * @param {import("../types.js").McpAccessStore} options.store
 * @param {(grantId: string) => void} options.endAccess closes a revoked grant's connections
 * @param {(request: object, reply: object) => Promise<unknown>} options.handleMcp the MCP endpoint
 * @param {() => number} [options.now]
 */
function registerMcpOAuthRoutes(fastify, { store, endAccess, handleMcp, now = Date.now }) {
  const rateLimitWait = createRateLimiter(OAUTH_RATE_LIMITS, now);

  function oauthError(reply, statusCode, error, description) {
    return reply.code(statusCode).header("cache-control", "no-store").send({ error, error_description: description });
  }

  /** A path's handler, refusing an address over its limit before it reads anything. */
  function limited(name, handler) {
    return async (request, reply) => {
      const seconds = rateLimitWait(name, String(request.ip || ""));
      if (!seconds) return handler(request, reply);
      reply.code(429).header("retry-after", String(seconds)).header("cache-control", "no-store");
      const words = `Too many requests from this address. Try again in ${seconds} seconds.`;
      return name === "authorize" ? reply.type("text/plain").send(words) : reply.send({ error: "too_many_requests", error_description: words });
    };
  }

  function protectedResource(request, reply) {
    const origin = requestOrigin(request);
    return reply.header("cache-control", "no-store").send({
      resource: `${origin}${MCP_PATH}`,
      authorization_servers: [origin],
      bearer_methods_supported: ["header"],
      resource_name: "Vibe64"
    });
  }

  function authorizationServer(request, reply) {
    const origin = requestOrigin(request);
    return reply.header("cache-control", "no-store").send({
      issuer: origin,
      authorization_endpoint: `${origin}${OAUTH_PATHS.authorize}`,
      token_endpoint: `${origin}${OAUTH_PATHS.token}`,
      registration_endpoint: `${origin}${OAUTH_PATHS.register}`,
      revocation_endpoint: `${origin}${OAUTH_PATHS.revoke}`,
      response_types_supported: ["code"],
      grant_types_supported: ["authorization_code", "refresh_token"],
      code_challenge_methods_supported: ["S256"],
      token_endpoint_auth_methods_supported: ["none"],
      revocation_endpoint_auth_methods_supported: ["none"],
      scopes_supported: ["vibe64"],
      authorization_response_iss_parameter_supported: true
    });
  }

  async function register(request, reply) {
    const body = request.body && typeof request.body === "object" ? request.body : {};
    const redirectUris = Array.isArray(body.redirect_uris) ? body.redirect_uris.map(String) : [];
    if (!redirectUris.length || redirectUris.length > 10 || !redirectUris.every(acceptableRedirect)) {
      return oauthError(
        reply,
        400,
        "invalid_redirect_uri",
        "Give one to ten redirect_uris, each https, or http on localhost, 127.0.0.1 or [::1]."
      );
    }
    const grantTypes = Array.isArray(body.grant_types) ? body.grant_types : ["authorization_code", "refresh_token"];
    if (!grantTypes.includes("authorization_code") || grantTypes.some(type => !["authorization_code", "refresh_token"].includes(type))) {
      return oauthError(reply, 400, "invalid_client_metadata", "This server issues the authorization_code and refresh_token grants only.");
    }
    const clientName = String(body.client_name || "").replace(/\s+/gu, " ").trim().slice(0, 100) || "An agent";
    let client;
    try {
      client = await store.registerClient({ clientName, redirectUris });
    } catch (error) {
      if (error?.code === "too_many_clients") return oauthError(reply, 400, "invalid_client_metadata", error.message);
      throw error;
    }
    return reply.code(201).header("cache-control", "no-store").send({
      client_id: client.clientId,
      client_id_issued_at: Math.floor(Date.parse(client.createdAt) / 1000),
      client_name: client.clientName,
      redirect_uris: client.redirectUris,
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: "none"
    });
  }

  /**
   * Checks the request, keeps it for the person, and sends their browser to the editor's Connected agents page,
   * which signs them in as the editor always does and asks them.
   */
  async function authorize(request, reply) {
    const query = request.query || {};
    const client = await store.readClient(String(query.client_id || ""));
    // Without a known client and its own redirect address, nothing may be sent back to that address.
    if (!client) return reply.code(400).type("text/plain").send("This agent is not registered here. Start its sign-in again.");
    const redirectUri = String(query.redirect_uri || (client.redirectUris.length === 1 ? client.redirectUris[0] : ""));
    if (!client.redirectUris.includes(redirectUri)) {
      return reply.code(400).type("text/plain").send("This redirect address is not the one the agent registered.");
    }
    const origin = requestOrigin(request);
    const back = (error, description) => reply.code(302).header("location", withParams(redirectUri, {
      error,
      error_description: description,
      state: String(query.state || ""),
      iss: origin
    })).send();
    if (query.response_type !== "code") return back("unsupported_response_type", "Only response_type=code is supported.");
    if (!query.code_challenge || query.code_challenge_method !== "S256") {
      return back("invalid_request", "PKCE with code_challenge_method=S256 is required.");
    }
    if (query.resource && ![`${origin}${MCP_PATH}`, origin, `${origin}/`].includes(String(query.resource))) {
      return back("invalid_target", "This server protects only its own MCP endpoint.");
    }
    let requestId = "";
    try {
      requestId = store.openRequest({
        clientId: client.clientId,
        clientName: client.clientName,
        redirectUri,
        // OAuth 2.1: the token request repeats redirect_uri only when this request named it.
        redirectUriNamed: Boolean(query.redirect_uri),
        state: String(query.state || ""),
        codeChallenge: String(query.code_challenge),
        resource: String(query.resource || ""),
        issuer: origin
      });
    } catch (error) {
      if (error?.code === "too_many_requests") return back("temporarily_unavailable", error.message);
      throw error;
    }
    return reply.code(302).header("cache-control", "no-store")
      .header("location", `${CONNECTED_AGENTS_PAGE_PATH}?request=${encodeURIComponent(requestId)}`).send();
  }

  async function token(request, reply) {
    const body = request.body && typeof request.body === "object" ? request.body : {};
    const clientId = String(body.client_id || "");
    if (!clientId || !await store.readClient(clientId)) {
      return oauthError(reply, 401, "invalid_client", "Unknown client. Register again.");
    }
    let issued = null;
    if (body.grant_type === "authorization_code") {
      issued = await store.exchangeCode({
        code: String(body.code || ""),
        clientId,
        redirectUri: String(body.redirect_uri || ""),
        codeVerifier: String(body.code_verifier || "")
      });
    } else if (body.grant_type === "refresh_token") {
      issued = await store.refresh({ refreshToken: String(body.refresh_token || ""), clientId });
      // A refresh token presented again was stolen or replayed: the store ended its grant, and its connections end too.
      if (issued?.reusedGrantId) {
        endAccess(issued.reusedGrantId);
        issued = null;
      }
    } else {
      return oauthError(reply, 400, "unsupported_grant_type", "Use authorization_code or refresh_token.");
    }
    if (!issued) return oauthError(reply, 400, "invalid_grant", "The code or refresh token is invalid, used, expired or revoked.");
    return reply.header("cache-control", "no-store").header("pragma", "no-cache").send({
      access_token: issued.accessToken,
      token_type: "Bearer",
      expires_in: issued.expiresIn,
      refresh_token: issued.refreshToken,
      scope: "vibe64"
    });
  }

  async function revoke(request, reply) {
    const body = request.body && typeof request.body === "object" ? request.body : {};
    const grantId = body.token ? await store.revokeGrant({ token: String(body.token) }) : "";
    if (grantId) endAccess(grantId);
    // RFC 7009: an unknown token is answered like a revoked one.
    return reply.header("cache-control", "no-store").send({});
  }

  // One scope, so the form parser OAuth's token and revocation requests use applies here alone.
  fastify.register(async (scope) => {
    const parseForm = (_request, body, done) => done(null, Object.fromEntries(new URLSearchParams(String(body || ""))));
    scope.addContentTypeParser(FORM_CONTENT_TYPE, { parseAs: "string", bodyLimit: MAX_FORM_BYTES }, parseForm);
    scope.get(PROTECTED_RESOURCE_PATH, protectedResource);
    scope.get(`${PROTECTED_RESOURCE_PATH}${MCP_PATH}`, protectedResource);
    scope.get(AUTHORIZATION_SERVER_PATH, authorizationServer);
    scope.post(OAUTH_PATHS.register, { bodyLimit: MAX_FORM_BYTES }, limited("register", register));
    scope.get(OAUTH_PATHS.authorize, limited("authorize", authorize));
    scope.post(OAUTH_PATHS.token, limited("token", token));
    scope.post(OAUTH_PATHS.revoke, limited("revoke", revoke));
    scope.route({ method: ["GET", "POST", "DELETE"], url: MCP_PATH, handler: handleMcp });
  });
}

export {
  AUTHORIZATION_SERVER_PATH,
  MCP_PATH,
  MCP_PUBLIC_PATHS,
  OAUTH_PATHS,
  PROTECTED_RESOURCE_PATH,
  registerMcpOAuthRoutes,
  requestOrigin,
  withParams
};
