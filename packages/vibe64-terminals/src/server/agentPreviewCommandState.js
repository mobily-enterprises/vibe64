import { normalizeText } from "@jskit-ai/kernel/shared/support/normalize";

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

/**
 * The browser worker registered for the session of the id at `socketPath`, when it is `projectSlug`'s project's (or one
 * of no project, or none is named): a session's id is unique only in its project. Null for none.
 * @param {{ browserWorkers: Map<string, Map<string, object>> }} state
 * @param {string} sessionId
 * @param {string} socketPath
 * @param {string} [projectSlug] the project the session's control was prepared in
 */
function projectBrowserWorker(state, sessionId, socketPath, projectSlug = "") {
  const descriptor = state.browserWorkers.get(normalizeText(sessionId))?.get(normalizeText(socketPath));
  const descriptorProject = normalizeText(descriptor?.project?.slug || descriptor?.project?.name);
  const ofProject = !projectSlug || !descriptorProject || descriptorProject === normalizeText(projectSlug);
  return descriptor && ofProject ? descriptor : null;
}

export {
  createAgentPreviewCommandState,
  projectBrowserWorker,
  testRunKey
};
