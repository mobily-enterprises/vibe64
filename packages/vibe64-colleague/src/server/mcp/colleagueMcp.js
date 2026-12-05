import { randomUUID } from "node:crypto";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { CallToolRequestSchema, ListToolsRequestSchema, isInitializeRequest } from "@modelcontextprotocol/sdk/types.js";
import { AppError } from "@jskit-ai/kernel/server/runtime";
import { createMcpAccessStore } from "./mcpAccessStore.js";
import { createConnectedAgents } from "./connectedAgents.js";
import { createMcpTools } from "./mcpTools.js";
import { createMcpWatches } from "./mcpWatches.js";
import { PROTECTED_RESOURCE_PATH, MCP_PATH, requestOrigin } from "./mcpOAuth.js";

// Colleague's second door: an MCP server (Streamable HTTP, with its SSE stream for notifications) over the same
// mechanisms Colleague's own tools use, for an outside agent acting for one person. Each connection is bound to the
// grant or token that opened it; each call checks that the access still exists and runs as the person now.

const SERVER_VERSION = "1.0.0";
const MAX_CONNECTIONS_PER_ACCESS = 8;
const MAX_CONNECTIONS = 200;
const INSTRUCTIONS = [
  "Vibe64: drive this workspace's coding sessions for the person who signed you in, with exactly their access.",
  "list_projects, then list_sessions; read_chat shows a chat and the questions it waits on; send_message and",
  "answer_question reach its AI as if typed (shown as from the orchestrator, for the person); stop_turn stops it.",
  "watch tells you when a chat replies, asks, finishes, fails or saves, as notifications/message (logger \"vibe64.watch\")",
  "on this connection; wait_for_events gives the same events to a client that does not show notifications. Never poll.",
  "Saving needs the person's confirmation and secrets go only through Vibe64's own one-time pages; access, Env values,",
  "publishing, Staging and Production, releases, account, billing and permissions stay in the Vibe64 editor."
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
 * @param {object | null} dependencies.secureRequests the secure requests owner, or null where there is none
 * @param {number} [dependencies.watchDebounceMs]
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
    actions, watchReading, watches, personContext, personActor, projectsListAction, projectsListScope, secureRequests, logger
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
      return reply.code(401)
        .header("www-authenticate", `Bearer resource_metadata="${origin}${PROTECTED_RESOURCE_PATH}${MCP_PATH}"` +
          (token ? ", error=\"invalid_token\", error_description=\"The token is invalid, expired or revoked.\"" : ""))
        .send({ error: token ? "invalid_token" : "unauthorized", error_description: "Sign in to Vibe64 through MCP's OAuth." });
    }
    try {
      await personContext(access);
    } catch (error) {
      return jsonRpcError(reply, error?.statusCode === 401 ? 401 : 403, String(error?.message || "This person cannot use the workspace."));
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
    watches.close();
    for (const sessionId of [...connections.keys()]) closeConnection(sessionId);
    await store.close();
  }

  return Object.freeze({
    store,
    agents: createConnectedAgents({ store, endAccess }),
    handleMcp,
    endAccess,
    close
  });
}

export { createColleagueMcp };
