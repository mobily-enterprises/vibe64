// A composing host's part in Colleague's MCP door, provided by composition:
// - COLLEAGUE_MCP_HOST_TOKEN: `{ projectsListAction }`, the workspace action that lists the projects a person may
//   open on this host. Without one, the standalone editor's own list runs, in its selected project (it is a project
//   operation there, as its page calls it);
// Saving and secrets come from the editor's own secure requests owner (the `vibe64.secure-requests` capability),
// where it is composed: without it those tools are refused as staying in the editor.
const COLLEAGUE_MCP_HOST_TOKEN = "vibe64.colleague.mcp.host";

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

export { COLLEAGUE_MCP_HOST_TOKEN, assertColleagueMcpHost };
