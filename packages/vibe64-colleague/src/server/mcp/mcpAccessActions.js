import { createSchema } from "@jskit-ai/kernel/shared/validators";
import { createActionRouteScope } from "@jskit-ai/kernel/server/http";
import { NOT_A_TOOL, WORKSPACE_OPERATION } from "@local/vibe64-core/server/actionContext";
import { VIBE64_COMMAND, VIBE64_QUERY } from "@local/vibe64-core/shared/actionFields";
import { requestBody, requestQuery, vibe64RouteHandler, vibe64RouteHttp } from "@local/vibe64-core/server/featureRoutes";

// The person's own side of Colleague's MCP door, on the editor's Connected agents page: approving or declining an
// agent's sign-in, and listing and revoking the agents and personal access tokens that act for them. Only the
// person's own signed-in browser reaches these (HTTP only, never a tool: neither Colleague nor an agent can approve
// itself), and each person sees and changes only their own.

const ACTION_AGENTS_READ = "vibe64.colleague.agents.read";
const ACTION_AGENT_REQUEST_READ = "vibe64.colleague.agents.request.read";
const ACTION_AGENT_REQUEST_ANSWER = "vibe64.colleague.agents.request.answer";
const ACTION_AGENT_REVOKE = "vibe64.colleague.agents.revoke";
const ACTION_AGENT_TOKEN_CREATE = "vibe64.colleague.agents.token.create";
const ACTION_AGENT_TOKEN_REVOKE = "vibe64.colleague.agents.token.revoke";

const BROWSER_ONLY = Object.freeze(["api"]);
const id = { type: "string", minLength: 8, maxLength: 100, required: true };

/**
 * @param {object} dependencies
 * @param {import("../types.js").ColleagueMcp["agents"]} dependencies.agents
 */
function createMcpAccessActions({ agents }) {
  const definition = (base, fields) => ({
    ...base,
    channels: BROWSER_ONLY,
    input: { schema: createSchema(fields), mode: "create" },
    extensions: { ...NOT_A_TOOL, vibe64: WORKSPACE_OPERATION }
  });
  return Object.freeze([
    Object.freeze({
      ...definition(VIBE64_QUERY, {}),
      id: ACTION_AGENTS_READ,
      execute: (input, context) => agents.list(input, { context })
    }),
    Object.freeze({
      ...definition(VIBE64_QUERY, { requestId: id }),
      id: ACTION_AGENT_REQUEST_READ,
      execute: (input) => agents.readRequest(input)
    }),
    Object.freeze({
      ...definition(VIBE64_COMMAND, { requestId: id, approve: { type: "boolean", required: true } }),
      id: ACTION_AGENT_REQUEST_ANSWER,
      execute: (input, context) => agents.answerRequest(input, { context })
    }),
    Object.freeze({
      ...definition(VIBE64_COMMAND, { grantId: id }),
      id: ACTION_AGENT_REVOKE,
      execute: (input, context) => agents.revoke(input, { context })
    }),
    Object.freeze({
      ...definition(VIBE64_COMMAND, {
        name: { type: "string", minLength: 1, maxLength: 80, required: true },
        // Without it, the token expires after 90 days unused (mcpAccessStore.js).
        neverExpires: { type: "boolean", required: false }
      }),
      id: ACTION_AGENT_TOKEN_CREATE,
      execute: (input, context) => agents.createToken(input, { context })
    }),
    Object.freeze({
      ...definition(VIBE64_COMMAND, { tokenId: id }),
      id: ACTION_AGENT_TOKEN_REVOKE,
      execute: (input, context) => agents.revokeToken(input, { context })
    })
  ]);
}

/**
 * The Connected agents page's routes: one action route per operation.
 * @param {import("@jskit-ai/kernel/server/types").RuntimeHttp} http
 * @param {{ localhostCheckBypassed: boolean }} options
 */
function registerMcpAccessRoutes(http, { localhostCheckBypassed }) {
  const routes = createActionRouteScope(vibe64RouteHttp(http, { tags: ["vibe64-colleague"] }), {
    relativePath: "vibe64/colleague/agents",
    surface: "app",
    wrapHandler: vibe64RouteHandler({ localhostCheckBypassed, projectScoped: false })
  });
  routes.actionRoute("GET", "", {
    actionId: ACTION_AGENTS_READ,
    buildInput: requestQuery,
    summary: "List the agents and personal access tokens that act for you."
  });
  routes.actionRoute("GET", "/requests", {
    actionId: ACTION_AGENT_REQUEST_READ,
    buildInput: requestQuery,
    summary: "Read an agent's sign-in request waiting for you."
  });
  routes.actionRoute("POST", "/requests", {
    actionId: ACTION_AGENT_REQUEST_ANSWER,
    buildInput: requestBody,
    summary: "Approve or decline an agent's sign-in request."
  });
  routes.actionRoute("POST", "/revoke", {
    actionId: ACTION_AGENT_REVOKE,
    buildInput: requestBody,
    summary: "Revoke an agent's access at once."
  });
  routes.actionRoute("POST", "/tokens", {
    actionId: ACTION_AGENT_TOKEN_CREATE,
    buildInput: requestBody,
    summary: "Create a personal access token for an agent without OAuth; it is shown once, and expires after 90 days unused unless made never to expire."
  });
  routes.actionRoute("POST", "/tokens/revoke", {
    actionId: ACTION_AGENT_TOKEN_REVOKE,
    buildInput: requestBody,
    summary: "Revoke a personal access token at once."
  });
}

export {
  ACTION_AGENTS_READ,
  ACTION_AGENT_REQUEST_ANSWER,
  ACTION_AGENT_REQUEST_READ,
  ACTION_AGENT_REVOKE,
  ACTION_AGENT_TOKEN_CREATE,
  ACTION_AGENT_TOKEN_REVOKE,
  createMcpAccessActions,
  registerMcpAccessRoutes
};
