import path from "node:path";

import { vibe64Error } from "@local/vibe64-core/server/core";
import { currentProjectRequestContext } from "@local/vibe64-core/server/projectRequestContext";
import { toText } from "@jskit-ai/kernel/shared/support/normalize";

/** @typedef {import("@local/vibe64-project/server/types").ProjectService} ProjectService */

/** A binding with no command-specific fields. */
function captureNothing() {
  return {};
}

function projectContextRoot(project) {
  const root = toText(project?.projectRoot || project?.path);
  return root ? path.resolve(root) : "";
}

/**
 * Binds each agent session to the project that prepared its command, and runs
 * later requests only inside that same project. A session's id is unique only
 * in its project (two projects' sessions started in the same second share
 * one), so bindings are kept by project and id: a request names its project
 * (`projectSlug`, the one its command server was prepared in), else it is the
 * project the request runs in; with neither, the only project that bound a
 * session of that id, never one of several. `errors` gives each command its
 * own [message, code] for: sessionRequired, projectRequired, unbound and
 * changed. `capture()` adds command-specific fields to a new binding.
 * @param {ProjectService} project
 * @param {object} errors
 * @param {object} [options]
 * @param {() => object} [options.capture]
 */
function createAgentCommandProjectBinding(project, errors, { capture = captureNothing } = {}) {
  /** @type {Map<string, Map<string, object>>} each session id's bindings, by project slug */
  const bindings = new Map();
  const fail = ([message, code]) => vibe64Error(message, code);

  async function bind(sessionId = "") {
    const normalizedSessionId = toText(sessionId);
    if (!normalizedSessionId) throw fail(errors.sessionRequired);
    const projectRecord = await project.readCurrentProject();
    const projectSlug = toText(projectRecord?.slug || projectRecord?.name);
    if (!projectSlug) throw fail(errors.projectRequired);
    const binding = { ...capture(), projectContextRoot: projectContextRoot(projectRecord), projectSlug };
    const byProject = bindings.get(normalizedSessionId) || new Map();
    byProject.set(projectSlug, binding);
    bindings.set(normalizedSessionId, byProject);
    return binding;
  }

  /** The session's binding in the project named, else the request's, else its only one; or null. */
  function find(sessionId = "", projectSlug = "") {
    const byProject = bindings.get(toText(sessionId));
    if (!byProject) return null;
    const slug = toText(projectSlug) || toText(currentProjectRequestContext()?.slug);
    if (slug) return byProject.get(slug) || null;
    return byProject.size === 1 ? byProject.values().next().value : null;
  }

  /**
   * Runs operation(binding, project) in the bound project, refusing when the
   * project at that slug is no longer the one that was bound.
   * @param {string} sessionId
   * @param {(binding: object, project: object) => unknown} operation
   * @param {{ projectSlug?: string }} [session] the project whose command server the request came through
   */
  async function run(sessionId, operation, { projectSlug = "" } = {}) {
    const binding = find(sessionId, projectSlug);
    if (!binding?.projectSlug) throw fail(errors.unbound);
    return project.runInProjectContext(binding.projectSlug, async () => {
      const projectRecord = await project.readCurrentProject();
      if (
        toText(projectRecord?.slug || projectRecord?.name) !== binding.projectSlug ||
        binding.projectContextRoot && projectContextRoot(projectRecord) !== binding.projectContextRoot
      ) {
        throw fail(errors.changed);
      }
      return operation(binding, projectRecord);
    });
  }

  /**
   * Removes the session's binding and returns it, or null when none existed.
   * @param {string} [sessionId]
   * @param {{ projectSlug?: string }} [session]
   */
  function forget(sessionId = "", { projectSlug = "" } = {}) {
    const normalizedSessionId = toText(sessionId);
    const binding = find(normalizedSessionId, projectSlug);
    if (!binding) return null;
    const byProject = bindings.get(normalizedSessionId);
    byProject.delete(binding.projectSlug);
    if (byProject.size === 0) bindings.delete(normalizedSessionId);
    return binding;
  }

  /**
   * @param {string} [sessionId]
   * @param {{ projectSlug?: string }} [session]
   */
  const get = (sessionId = "", { projectSlug = "" } = {}) => find(sessionId, projectSlug);

  /**
   * Closes the session's command servers and forgets its binding: in the project the request runs in, else the only
   * project that bound a session of that id (every server of that id when none did). With that id bound in several
   * projects and no request project, which one closes is unknown: it refuses, as run does, and closes none of them.
   * @param {string} sessionId
   * @param {{ closeForSession: (sessionId: string, session: { projectSlug: string }) => Promise<number> }} commandServers
   */
  async function closeSession(sessionId, commandServers) {
    const normalizedSessionId = toText(sessionId);
    const requestSlug = toText(currentProjectRequestContext()?.slug);
    if (!requestSlug && (bindings.get(normalizedSessionId)?.size || 0) > 1) {
      throw vibe64Error(
        `Vibe64 can't tell which project's session ${normalizedSessionId} is closing: sessions of that id are open in ` +
          "more than one project, so it closed none of their command servers.",
        "vibe64_agent_command_close_ambiguous"
      );
    }
    const binding = forget(normalizedSessionId);
    const closed = await commandServers.closeForSession(normalizedSessionId, {
      projectSlug: toText(binding?.projectSlug) || requestSlug
    });
    return { closed: closed + (binding && closed === 0 ? 1 : 0), ok: true };
  }

  return Object.freeze({
    bind,
    closeSession,
    forget,
    get,
    run
  });
}

export { createAgentCommandProjectBinding };
