import { randomUUID } from "node:crypto";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { CallToolRequestSchema, ListToolsRequestSchema, isInitializeRequest } from "@modelcontextprotocol/sdk/types.js";
import { AppError } from "@jskit-ai/kernel/server/runtime";
import { createMcpAccessStore } from "./mcpAccessStore.js";
import { createConnectedAgents } from "./connectedAgents.js";
import { ELICIT_TIMEOUT_MS, createMcpTools } from "./mcpTools.js";
import { createMcpWatches } from "./mcpWatches.js";
import { PROTECTED_RESOURCE_PATH, MCP_PATH, requestOrigin } from "./mcpOAuth.js";
import { NO_PEOPLE_REMOVED } from "./mcpHost.js";

// Colleague's second door: an MCP server (Streamable HTTP, with its SSE stream for notifications) over the same
// mechanisms Colleague's own tools use, for an outside agent acting for one person. Each connection is bound to the
// grant or token that opened it; each call checks that the access still exists and runs as the person now.

const SERVER_VERSION = "1.0.0";
const AGENT_GUIDE = "https://github.com/mobily-enterprises/vibe64/blob/main/docs/colleague-usage/drive-vibe64-from-another-agent.md#connect-claude-code";
const HTML_ESCAPES = { "&": "&amp;", "<": "&lt;", ">": "&gt;", "\"": "&quot;", "'": "&#39;" };
const html = value => String(value).replace(/[&<>"']/gu, character => HTML_ESCAPES[character]);

/**
 * What a person who opens the MCP address in a browser reads: it is an address for agents, and how to connect one.
 * @param {string} address the MCP address
 */
function agentAddressPage(address) {
  const command = `claude mcp add --transport http --scope user vibe64 ${address}`;
  return `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Vibe64 for AI agents</title>
<style>body{font:16px/1.5 system-ui,sans-serif;max-width:40rem;margin:3rem auto;padding:0 1rem}code{background:#eee;padding:.1em .3em;border-radius:4px;overflow-wrap:anywhere}</style>
</head>
<body>
<h1>Vibe64 for AI agents</h1>
<p>This is your workspace's address for AI agents, not a page to open.</p>
<p>To connect Claude Code: run <code>${html(command)}</code>, then type <code>/mcp</code>, choose <strong>vibe64</strong>, then
<strong>Authenticate</strong>.</p>
<p><a href="${AGENT_GUIDE}">Connect an agent</a></p>
</body>
</html>
`;
}

/** A person's browser opening the address: a GET that takes a page, with no token (an agent sends one, or no text/html). */
const browserVisit = (request, token) => request.method === "GET" && !token && /\btext\/html\b/u.test(String(request.headers.accept || ""));
const MAX_CONNECTIONS_PER_ACCESS = 8;
const MAX_CONNECTIONS = 200;
const INSTRUCTIONS = [
  "Vibe64: drive this workspace's coding sessions for the person who signed you in, with exactly their access.",
  "list_projects, then list_sessions; read_chat shows a chat and the questions it waits on; send_message and",
  "answer_question reach its AI as if typed (shown as from the orchestrator, for the person); stop_turn stops it.",
  "A plan waiting for the person (needsUser, waitsFor) goes on only with the person's own message; a paused plan only with their Resume.",
  "watch tells you when a chat replies, asks, finishes, fails or saves, as notifications/message (logger \"vibe64.watch\")",
  "on this connection; wait_for_events gives the same events to a client that does not show notifications. Never poll.",
  "Save is the person's own: tell them to answer the session's Save question in its chat, or press Save; no tool or message",
  "of yours saves. Secrets go only through Vibe64's own one-time pages; access, Env values, publishing, Staging and",
  "Production, releases, account, billing and permissions stay in the Vibe64 editor."
].join(" ");

/** The person as the assistant host knows them: by username, or null for the standalone editor's own person. */
const hostPerson = access => (access.person.key === "local" ? null : { username: access.person.username });

/**
 * @param {object} dependencies
 * @param {import("@jskit-ai/kernel/server/types").ActionCatalogue} dependencies.actions
 * @param {import("../types.js").WatchReading} dependencies.watchReading
 * @param {{ list: () => object[] }} dependencies.watchSources
 * @param {import("@jskit-ai/kernel/server/types").RuntimeEvents} dependencies.events
 * @param {(person: { username: string } | null) => Promise<object>} dependencies.personActionContext the assistant
 *   host's context for a person, resolving them afresh (terminals.personActionContext)
 * @param {(person: { username: string } | null) => Promise<object | null>} dependencies.resolvePerson the person as the
 *   assistant host resolves them now (terminals.resolvePerson)
 * @param {string} dependencies.systemRoot
 * @param {string} dependencies.projectsListAction
 * @param {() => string | null} dependencies.projectsListScope the project the list runs in; null for none
 * @param {object} dependencies.secureRequests the secure requests owner (vibe64.secure-requests)
 * @param {number} [dependencies.watchDebounceMs]
 * @param {number} [dependencies.elicitTimeoutMs] how long a client may take to show a secure request's link (mcpTools.js)
 * @param {import("./mcpHost.js").WatchPeopleRemoved} [dependencies.watchPeopleRemoved] the host's news of people who
 *   stopped being members, whose grants and tokens go (mcpHost.js); NO_PEOPLE_REMOVED on a host without members
 * @param {import("@jskit-ai/kernel/server/types").RuntimeLogger} dependencies.logger
 */
function createColleagueMcp({
  actions,
  watchReading,
  watchSources,
  events,
  personActionContext,
  resolvePerson,
  systemRoot,
  projectsListAction,
  projectsListScope,
  secureRequests,
  watchDebounceMs = 250,
  elicitTimeoutMs = ELICIT_TIMEOUT_MS,
  watchPeopleRemoved = NO_PEOPLE_REMOVED,
  logger
}) {
  const store = createMcpAccessStore({ systemRoot });
  /** @type {Map<string, object>} live connections, by MCP session ID */
  const connections = new Map();

  /**
   * The person's action context, once their grant or token still exists and the host still admits them.
   * @param {{ kind: string, id: string, person: object }} access
   */
  async function personContext(access) {
    if (!await store.active(access)) {
      throw new AppError(401, "This agent's access was revoked. Sign it in again.", { code: "vibe64_colleague_mcp_revoked" });
    }
    return personActionContext(hostPerson(access));
  }

  /** The person as the host resolves them now, for an owner that takes the actor itself (secure requests). */
  async function personActor(access) {
    await personContext(access);
    return resolvePerson(hostPerson(access));
  }

  const watches = createMcpWatches({ watchReading, watchSources, events, personContext, debounceMs: watchDebounceMs, logger });
  const tools = createMcpTools({
    actions,
    watchReading,
    watches,
    personContext,
    personActor,
    projectsListAction,
    projectsListScope,
    secureRequests,
    elicitTimeoutMs,
    logger
  });

  function closeConnection(sessionId) {
    const connection = connections.get(sessionId);
    if (!connection) return;
    connections.delete(sessionId);
    watches.closeConnection(connection);
    void connection.transport.close().catch(() => {});
  }

  /** Ends a revoked grant's or token's live connections at once. */
  function endAccess(accessId) {
    for (const [sessionId, connection] of connections) if (connection.access.id === accessId) closeConnection(sessionId);
  }

  /**
   * Drops a person's grants and tokens, and ends their live connections: they stopped being a member, so adding the
   * same login again later restores none of them.
   * @param {string} username
   */
  async function forgetPerson(username) {
    const dropped = await store.forgetPerson(username);
    for (const accessId of dropped) endAccess(accessId);
    return dropped;
  }

  const reportForgetFailure = error => logger.warn(`Dropping a former member's connected agents failed: ${error.message}`);
  const stopWatchingPeople = watchPeopleRemoved(forgetPerson, reportForgetFailure);

  async function openConnection(access, origin) {
    const own = [...connections.values()].filter(connection => connection.access.id === access.id);
    if (own.length >= MAX_CONNECTIONS_PER_ACCESS) closeConnection(own[0].transport.sessionId);
    if (connections.size >= MAX_CONNECTIONS) closeConnection(connections.keys().next().value);
    const server = new Server({ name: "vibe64", title: "Vibe64", version: SERVER_VERSION }, {
      capabilities: { tools: {}, logging: {} },
      instructions: INSTRUCTIONS
    });
    const connection = {
      access,
      origin,
      server,
      transport: null,
      watchIds: new Set(),
      events: [],
      waiters: [],
      notify: event => server.sendLoggingMessage({ level: "info", logger: "vibe64.watch", data: event })
    };
    connection.transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: () => randomUUID(),
      onsessioninitialized: sessionId => {
        connections.set(sessionId, connection);
      },
      onsessionclosed: sessionId => closeConnection(sessionId)
    });
    connection.transport.onclose = () => {
      const sessionId = connection.transport.sessionId;
      if (sessionId && connections.get(sessionId) === connection) {
        connections.delete(sessionId);
        watches.closeConnection(connection);
      }
    };
    server.setRequestHandler(ListToolsRequestSchema, () => ({ tools: tools.list() }));
    server.setRequestHandler(CallToolRequestSchema, (request, extra) => tools.callTool(
      request.params.name,
      request.params.arguments || {},
      { access: connection.access, session: connection, server, origin: connection.origin, signal: extra.signal }
    ));
    await server.connect(connection.transport);
    return connection;
  }

  function bearerToken(request) {
    const match = /^Bearer\s+(\S+)$/iu.exec(String(request.headers.authorization || "").trim());
    return match ? match[1] : "";
  }

  function jsonRpcError(reply, statusCode, message, code = -32000) {
    return reply.code(statusCode).send({ jsonrpc: "2.0", error: { code, message }, id: null });
  }

  /**
   * The MCP endpoint. Without a valid bearer token it answers 401 with the resource metadata MCP clients start their
   * OAuth sign-in from.
   */
  async function handleMcp(request, reply) {
    const origin = requestOrigin(request);
    const token = bearerToken(request);
    const access = token ? await store.authenticate(token) : null;
    if (!access) {
      reply.code(401)
        .header("www-authenticate", `Bearer resource_metadata="${origin}${PROTECTED_RESOURCE_PATH}${MCP_PATH}"` +
          (token ? ", error=\"invalid_token\", error_description=\"The token is invalid, expired or revoked.\"" : ""));
      if (browserVisit(request, token)) return reply.type("text/html; charset=utf-8").send(agentAddressPage(`${origin}${MCP_PATH}`));
      return reply.send({ error: token ? "invalid_token" : "unauthorized", error_description: "Sign in to Vibe64 through MCP's OAuth." });
    }
    try {
      await personContext(access);
    } catch (error) {
      // A refusal (a 4xx AppError) says why in its own words; any other failure is the server's, never a permission refusal.
      const status = Number(error?.statusCode);
      if (status === 401 || status === 403) return jsonRpcError(reply, status, String(error.message || "This person cannot use the workspace."));
      if (status >= 400 && status < 500) return jsonRpcError(reply, 403, String(error.message || "This person cannot use the workspace."));
      logger.warn({ error }, "Colleague MCP could not resolve the person for an agent's access.");
      return jsonRpcError(reply, 503, "Vibe64 could not check this agent's access. Try again.");
    }
    const sessionId = String(request.headers["mcp-session-id"] || "");
    let connection = sessionId ? connections.get(sessionId) : null;
    if (sessionId && (!connection || connection.access.id !== access.id)) {
      return jsonRpcError(reply, 404, "This MCP session is not open here. Initialize a new one.", -32001);
    }
    if (!connection) {
      if (request.method !== "POST" || !isInitializeRequest(request.body)) {
        return jsonRpcError(reply, 400, "Send initialize first: no MCP session is open.");
      }
      connection = await openConnection(access, origin);
    }
    connection.access = access;
    reply.hijack();
    await connection.transport.handleRequest(request.raw, reply.raw, request.body);
  }

  async function close() {
    stopWatchingPeople();
    watches.close();
    for (const sessionId of [...connections.keys()]) closeConnection(sessionId);
    await store.close();
  }

  return Object.freeze({
    store,
    agents: createConnectedAgents({ store, endAccess }),
    handleMcp,
    endAccess,
    forgetPerson,
    close
  });
}

export { createColleagueMcp };
