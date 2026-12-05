// A composing host's part in Colleague's MCP door, provided by composition:
// - COLLEAGUE_MCP_HOST_TOKEN: `{ projectsListAction }`, the workspace action that lists the projects a person may
//   open on this host. Without one, the standalone editor's own list runs, in its selected project (it is a project
//   operation there, as its page calls it);
// - COLLEAGUE_MCP_SECURE_REQUESTS_TOKEN: the secure requests owner, `{ create(request, context) -> { id, url },
//   outcome(id, { signal }) -> { status, result? }, cancel?(id) }`, through which a tool that needs the person's
//   secret or confirmation answers with MCP's URL elicitation. Without it those tools are refused.
const COLLEAGUE_MCP_HOST_TOKEN = "vibe64.colleague.mcp.host";
const COLLEAGUE_MCP_SECURE_REQUESTS_TOKEN = "vibe64.colleague.mcp.secure-requests";

/**
 * The project list an MCP client reads: `projectsListAction`, run in the project `projectsListScope()` names, or as a
 * workspace operation when it names none (null). An empty name means there is no project to list from yet.
 * @typedef {{ projectsListAction: string, projectsListScope: () => string | null }} ColleagueMcpHost
 */

/**
 * @param {unknown} host
 * @param {() => string} selectedProjectSlug the standalone editor's selected project
 * @returns {ColleagueMcpHost}
 */
function assertColleagueMcpHost(host, selectedProjectSlug) {
  if (host === undefined || host === null) {
    return { projectsListAction: "vibe64.project.projects.list", projectsListScope: () => selectedProjectSlug() || "" };
  }
  if (typeof host !== "object" || typeof host.projectsListAction !== "string" || !host.projectsListAction.trim()) {
    throw new TypeError("Colleague's MCP host names its projects list action (projectsListAction).");
  }
  return { projectsListAction: host.projectsListAction, projectsListScope: () => null };
}

export { COLLEAGUE_MCP_HOST_TOKEN, COLLEAGUE_MCP_SECURE_REQUESTS_TOKEN, assertColleagueMcpHost };
