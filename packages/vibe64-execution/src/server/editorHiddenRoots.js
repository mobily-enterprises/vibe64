import path from "node:path";

/** @typedef {import("@jskit-ai/kernel/server/types").RuntimeEnv} RuntimeEnv */

// The folders of the daemon's own that every view of the daemon's commands hides, as the editor's env names them: the
// session helpers' folder (every session's helper programs, sockets and attachments) and the agents' runtime folder
// (their providers' state and sign-ins). On a managed host both lie outside the daemon's home and the workspace's
// folder, which every view hides anyway; an env that names neither keeps both in the daemon's state folder, hidden with
// its home. A host whose editor env names one makes it at setup, before the editor starts: the exec helper refuses a
// view that hides a folder that is missing, so a unit then starts nothing rather than see it once it is made.

const VIBE64_CODEX_ATTACHMENTS_ROOT_ENV = "VIBE64_CODEX_ATTACHMENTS_ROOT";
const VIBE64_AGENT_RUNTIME_DIR_ENV = "VIBE64_AGENT_RUNTIME_DIR";

/**
 * The editor's hidden roots, absolute and normalized, each once.
 * @param {RuntimeEnv} env the editor's env
 * @returns {string[]}
 */
function editorHiddenRoots(env) {
  const helpers = String(env[VIBE64_CODEX_ATTACHMENTS_ROOT_ENV] || "").trim();
  const agents = String(env[VIBE64_AGENT_RUNTIME_DIR_ENV] || "").trim();
  return [...new Set([
    ...(helpers ? [path.resolve(helpers)] : []),
    ...(path.isAbsolute(agents) ? [path.resolve(agents)] : [])
  ])];
}

export {
  VIBE64_AGENT_RUNTIME_DIR_ENV,
  VIBE64_CODEX_ATTACHMENTS_ROOT_ENV,
  editorHiddenRoots
};
