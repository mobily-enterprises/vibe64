/**
 * The preview command service's shared state: each session's registered
 * browser workers, by socket path (each project's session of an id has its
 * own sockets), and the one browser test run a session may have, by its
 * project and id (testRunKey): a session's id is unique only in its project.
 */
function createAgentPreviewCommandState() {
  const browserWorkers = new Map();
  const browserTestRuns = new Map();

  return Object.freeze({
    browserTestRuns,
    browserWorkers
  });
}

/**
 * The key of a session's browser test run: its project and its id.
 * @param {string} projectSlug
 * @param {string} sessionId
 */
function testRunKey(projectSlug, sessionId) {
  return `${projectSlug}\n${sessionId}`;
}

export {
  createAgentPreviewCommandState,
  testRunKey
};
