// What a session's deep run is checked against (deepRunCoverage's DeepRunSources): its source and connected copies,
// the transcripts of its Main chat's native conversations and their helper agents, by engine, and what the person asked
// for in the running request. An engine whose reads Vibe64 cannot measure (OpenCode) is named, so a tick it asks for is
// refused saying so.
import { sessionConnectedRoots } from "@local/vibe64-core/server/projectRepository";
import { sessionSourcePath } from "@local/vibe64-core/server/sessionSourcePath";
import { claudeTranscripts, codexTranscripts } from "./deepRunReads.js";
import { nativeConversationBindings } from "./nativeConversationRetirement.js";

const UNMEASURED_ENGINES = Object.freeze({ opencode: "OpenCode" });

/**
 * @param {{ metadata?: Record<string, string> }} session the session, with its metadata
 * @param {{ claudeConfigRoot: () => string, codexHome: string }} homes where Claude Code and Codex keep conversations
 * @param {object | null} [request] the running routing request, whose message names the run the person asked for
 * @returns {import("./deepRunCoverage.js").DeepRunSources}
 */
function deepRunSources(session, homes, request = null) {
  return {
    sourceRoot: sessionSourcePath(session),
    connectedRoots: sessionConnectedRoots(session),
    requestText: [request?.input?.displayMessage, request?.input?.message, ...(request?.steering || []).map((entry) => entry?.text)]
      .filter((text) => typeof text === "string").join("\n"),
    async transcripts() {
      const found = { main: [], helpers: [], unmeasured: [] };
      for (const binding of nativeConversationBindings(session).filter((entry) => !entry.retired)) {
        const files = binding.engineId === "claude"
          ? await claudeTranscripts({
            configRoot: homes.claudeConfigRoot(), workdir: binding.workdir, conversationId: binding.conversationId
          })
          : binding.engineId === "codex" && homes.codexHome
            ? await codexTranscripts({ codexHome: homes.codexHome, threadId: binding.conversationId })
            : null;
        if (!files) {
          if (UNMEASURED_ENGINES[binding.engineId]) found.unmeasured.push(UNMEASURED_ENGINES[binding.engineId]);
          continue;
        }
        found.main.push(...files.main);
        found.helpers.push(...files.helpers);
      }
      return found;
    }
  };
}

export { deepRunSources };
