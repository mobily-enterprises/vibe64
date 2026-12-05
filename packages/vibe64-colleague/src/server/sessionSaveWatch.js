// A session's Save, as a state watch source every watcher of a session can use (Colleague's watch.source.create and
// its MCP door's watch): it reads the session's work through the ordinary work inspection, under the watcher's own
// access, and its readings follow the session's own change events.

const SESSION_WORK_INSPECT = "vibe64.sessions.work.inspect";

/**
 * @param {object} dependencies
 * @param {import("@jskit-ai/kernel/server/types").ActionCatalogue} dependencies.actions
 */
function sessionSaveWatchSource({ actions }) {
  async function read({ projectSlug, sessionId }, context) {
    const work = await actions.execute({
      actionId: SESSION_WORK_INSPECT,
      input: { sessionId },
      context: { ...context, projectSlug }
    });
    // A refused reading (ok false) is reported with its own reason.
    if (work?.ok === false) return work;
    const save = work?.operation || null;
    const status = String(save?.status || "");
    const saved = status === "ready";
    return {
      fingerprint: JSON.stringify([String(save?.operationId || ""), status, work?.unsaved === true]),
      summary: !save ? (work?.unsaved ? "Not saved yet: the session has unsaved work." : "Nothing to save.")
        : saved ? `Saved${work?.unsaved ? "; newer changes are not saved yet" : ""}.`
          : status === "failed" ? `Save failed${save.error ? `: ${String(save.error).slice(0, 300)}` : "."}`
            : "Save is running.",
      conditionsMet: saved ? ["saved"] : status === "failed" ? ["failed"] : []
    };
  }

  return Object.freeze({
    id: "session-save",
    label: "Session save",
    description: "A session's Save: whether its latest Save finished, failed or is running, and whether work is unsaved.",
    input: {
      projectSlug: "The exact project slug.",
      sessionId: "The exact session ID."
    },
    conditions: {
      saved: "The session's latest Save finished (reported at once if it already had).",
      failed: "The session's latest Save failed.",
      changed: "Anything about the session's Save changed: a Save started, finished or failed, or work became unsaved."
    },
    entity: "session",
    read
  });
}

export { sessionSaveWatchSource };
