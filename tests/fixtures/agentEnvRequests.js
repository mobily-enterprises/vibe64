// The session records the agent Env command reads for each command, as the editor keeps them: each session's routed
// request (assistant_routing_request), whose submitter is the person the command acts for while it is open. The store
// keeps no trusted records of its own, so a session with no open request acts for nobody (no maker is read).

/** A routed request the session's AI is working on, submitted by `person`. */
const openRequest = (person) => ({ status: "working", submittedBy: person });

/** A routed request that has ended, submitted by `person`. */
const endedRequest = (person) => ({ status: "ended", submittedBy: person });

/**
 * Gives a fake project service the session store the Env command reads: `requests` holds each session's routed
 * request by session id (none, no request); change it to change what the next command reads.
 * @template {object} T
 * @param {T} project
 * @param {Map<string, object>} [requests]
 */
function withSessionRequests(project, requests = new Map()) {
  return Object.assign(project, {
    requests,
    async createSessionStore({ sessionId }) {
      return {
        // A store that keeps no trusted records of its own, so no session's maker is read (readSessionMaker).
        paths: () => ({ trustedRecordsRoot: "" }),
        async readMetadataValue(id, name) {
          if (id !== sessionId || name !== "assistant_routing_request") return "";
          return requests.has(id) ? JSON.stringify(requests.get(id)) : "";
        }
      };
    }
  });
}

export { endedRequest, openRequest, withSessionRequests };
