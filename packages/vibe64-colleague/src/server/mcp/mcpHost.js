// A composing host's part in Colleague's MCP door, provided by composition:
// COLLEAGUE_MCP_HOST_TOKEN: `{ projectsListAction }`, the workspace action that lists the projects a person may open
// on this host. Without one, the standalone editor's own list runs, in its selected project (it is a project operation
// there, as its page calls it). A host with members also gives `watchPeopleRemoved`: Colleague drops the grants and
// personal access tokens of each person who stops being a member, so adding the same login again restores none.
const COLLEAGUE_MCP_HOST_TOKEN = "vibe64.colleague.mcp.host";

/** A host without members (the standalone editor) reports no one removed: its watch does nothing and stops at once. */
const NO_PEOPLE_REMOVED = () => () => {};

/**
 * Calls `forget(username)` for each person who is no longer a member: those already removed when it starts, and each
 * removed while it runs. A failure goes to `onFailure`. Answers the stop.
 * @typedef {(forget: (username: string) => Promise<unknown>, onFailure: (error: Error) => void) => () => void} WatchPeopleRemoved
 */

/**
 * The project list an MCP client reads: `projectsListAction`, run in the project `projectsListScope()` names, or as a
 * workspace operation when it names none (null). An empty name means there is no project to list from yet.
 * `watchPeopleRemoved` is the host's news of former members (NO_PEOPLE_REMOVED on a host without members).
 * @typedef {{ projectsListAction: string, projectsListScope: () => string | null,
 *   watchPeopleRemoved: WatchPeopleRemoved }} ColleagueMcpHost
 */

/**
 * @param {unknown} host
 * @param {() => string} selectedProjectSlug the standalone editor's selected project
 * @returns {ColleagueMcpHost}
 */
function assertColleagueMcpHost(host, selectedProjectSlug) {
  if (host === undefined || host === null) {
    return {
      projectsListAction: "vibe64.project.projects.list",
      projectsListScope: () => selectedProjectSlug() || "",
      watchPeopleRemoved: NO_PEOPLE_REMOVED
    };
  }
  if (typeof host !== "object" || typeof host.projectsListAction !== "string" || !host.projectsListAction.trim()) {
    throw new TypeError("Colleague's MCP host names its projects list action (projectsListAction).");
  }
  // readable-check: allow method-probe - input validation: a host's watchPeopleRemoved, when given, must be a function
  if (host.watchPeopleRemoved !== undefined && typeof host.watchPeopleRemoved !== "function") {
    throw new TypeError("Colleague's MCP host's watchPeopleRemoved, when given, is a function (mcpHost.js).");
  }
  return {
    projectsListAction: host.projectsListAction,
    projectsListScope: () => null,
    watchPeopleRemoved: host.watchPeopleRemoved || NO_PEOPLE_REMOVED
  };
}

export { COLLEAGUE_MCP_HOST_TOKEN, NO_PEOPLE_REMOVED, assertColleagueMcpHost };
