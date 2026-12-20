import { normalizeText } from "@jskit-ai/kernel/shared/support/normalize";

// A session's title, one rule wherever it shows: the editor's tabs and lists, and what the MCP's list_sessions reports.

/** A session's id without its year. @param {string} sessionId */
function shortVibe64SessionId(sessionId = "") {
  return normalizeText(sessionId).replace(/^\d{4}-/u, "");
}

/** A session's own name (its tab name, kept as `sessionName`), or "" when it has none. */
function vibe64SessionShortLabel(session = {}) {
  return normalizeText(session.sessionName || session.metadata?.label);
}

/** The one title a session shows everywhere: its name, else its short id. */
function vibe64SessionDisplayTitle(session = {}) {
  const label = vibe64SessionShortLabel(session);
  if (label) {
    return label;
  }
  const shortId = shortVibe64SessionId(session.sessionId);
  return shortId ? `Session ${shortId}` : "";
}

export { shortVibe64SessionId, vibe64SessionDisplayTitle, vibe64SessionShortLabel };
