/** @typedef {import("./types.js").ServiceAssistant} ServiceAssistant */

/**
 * The preparation of a session's assistant (`ensureAgentSession`) that restart recovery and the page's
 * `POST .../agent-session` both run. Preparing a session whose Main chat an earlier server left at work resumes its
 * turn.
 * @param {object} dependencies
 * @param {Pick<ServiceAssistant, "ensureAgentSession">} dependencies.assistant
 * @returns {ServiceAssistant["ensureAgentSession"]}
 */
function createRestartResumeQueue({ assistant }) {
  return assistant.ensureAgentSession;
}

export { createRestartResumeQueue };
