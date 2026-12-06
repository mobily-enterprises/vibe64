// What a session's deep run is checked against (deepRunCoverage's DeepRunSources): its source and connected copies,
// the session's read coverage, which says what its agents received, and what the person asked for in the running
// request.
import { sessionConnectedRoots } from "@local/vibe64-core/server/projectRepository";
import { sessionSourcePath } from "@local/vibe64-core/server/sessionSourcePath";
import { sessionReadCoverage, sessionTranscripts } from "./readCoverage/sessionReadCoverage.js";

/**
 * @param {{ metadata?: Record<string, string> }} session the session, with its metadata
 * @param {{ claudeConfigRoot: () => string, codexHome: string }} homes where Claude Code and Codex keep conversations
 * @param {string} sessionRoot the session's own state folder
 * @param {object | null} [request] the running routing request, whose message names the run the person asked for
 * @returns {import("./deepRunCoverage.js").DeepRunSources}
 */
function deepRunSources(session, homes, sessionRoot, request = null) {
  return {
    sourceRoot: sessionSourcePath(session),
    connectedRoots: sessionConnectedRoots(session),
    requestText: [request?.input?.displayMessage, request?.input?.message, ...(request?.steering || []).map((entry) => entry?.text)]
      .filter((text) => typeof text === "string").join("\n"),
    transcripts: () => sessionTranscripts(session, homes),
    coverage: sessionReadCoverage({ session, sessionRoot, homes })
  };
}

export { deepRunSources };
