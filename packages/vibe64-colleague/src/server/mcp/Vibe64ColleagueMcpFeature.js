import { defineFeature } from "@jskit-ai/kernel/server/features";
import { isLocalhostCheckBypassEnabled } from "@local/vibe64-core/server/localhostCheckBypass";
import { getStudioProjectContext } from "@local/vibe64-core/server/studioProjectContext";
import { createColleagueMcp } from "./colleagueMcp.js";
import { createMcpAccessActions, registerMcpAccessRoutes } from "./mcpAccessActions.js";
import { registerMcpOAuthRoutes } from "./mcpOAuth.js";
import { COLLEAGUE_MCP_HOST_TOKEN, assertColleagueMcpHost } from "./mcpHost.js";

/** @typedef {import("../types.js").ColleagueMcp} ColleagueMcp */

/**
 * Colleague's mechanisms as an MCP server at the editor's /mcp, with the workspace's sign-in as its OAuth
 * authorization server, so an outside agent drives this workspace's sessions for one person.
 */
const Vibe64ColleagueMcpFeature = defineFeature({
  id: "vibe64.colleague.mcp",
  domain: "vibe64-colleague",
  requires: {
    colleague: "vibe64.colleague",
    terminals: "vibe64.terminals",
    env: "runtime.env",
    events: "runtime.events",
    fastify: "runtime.fastify",
    http: "runtime.http",
    logger: "runtime.logger",
    // Secrets through the person's one-time page.
    secureRequests: "vibe64.secure-requests"
  },
  optional: {
    host: COLLEAGUE_MCP_HOST_TOKEN
  },
  provides: {
    mcp: "vibe64.colleague.mcp"
  },
  /**
   * @param {object} capabilities
   * @param {import("../types.js").ColleagueService} capabilities.colleague
   * @param {import("@local/vibe64-terminals/server/types").TerminalsService} capabilities.terminals
   * @param {import("@jskit-ai/kernel/server/types").RuntimeEnv} capabilities.env
   * @param {import("@jskit-ai/kernel/server/types").RuntimeEvents} capabilities.events
   * @param {import("@jskit-ai/kernel/server/types").RuntimeFastify} capabilities.fastify
   * @param {import("@jskit-ai/kernel/server/types").RuntimeHttp} capabilities.http
   * @param {import("@jskit-ai/kernel/server/types").RuntimeLogger} capabilities.logger
   * @param {unknown} [capabilities.host]
   * @param {import("@local/vibe64-terminals/server/types").SecureRequestsService} capabilities.secureRequests
   * @param {import("@jskit-ai/kernel/server/types").FeatureSetupContext} context
   */
  setup({ colleague, terminals, env, events, fastify, http, logger, host, secureRequests }, { actionCatalogue }) {
    const projectContext = getStudioProjectContext();
    const { projectsListAction, projectsListScope, watchPeopleRemoved } = assertColleagueMcpHost(host, () => projectContext.selectedProject?.slug || "");
    const mcp = createColleagueMcp({
      actions: actionCatalogue,
      watchReading: colleague.watchReading,
      watchSources: { list: () => colleague.listWatchSources().sources },
      events,
      personActionContext: terminals.personActionContext,
      resolvePerson: terminals.resolvePerson,
      systemRoot: projectContext.systemRoot,
      projectsListAction,
      projectsListScope,
      secureRequests,
      watchPeopleRemoved,
      logger
    });
    registerMcpOAuthRoutes(fastify, { store: mcp.store, endAccess: mcp.endAccess, handleMcp: mcp.handleMcp });
    registerMcpAccessRoutes(http, { localhostCheckBypassed: isLocalhostCheckBypassEnabled({ env }) });
    return { mcp };
  },
  /**
   * @param {{ mcp: ColleagueMcp }} capabilities
   */
  actions({ mcp }) {
    return createMcpAccessActions({ agents: mcp.agents });
  },
  /**
   * @param {object} _capabilities
   * @param {{ outputs: { mcp: ColleagueMcp } }} context
   */
  shutdown(_capabilities, { outputs }) {
    return outputs.mcp.close();
  }
});

export { Vibe64ColleagueMcpFeature };
