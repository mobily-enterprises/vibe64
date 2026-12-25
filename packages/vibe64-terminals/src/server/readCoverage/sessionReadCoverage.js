// A session's read coverage (readCoverage.js): its files named from its source's root, the transcripts of its Main
// chat's native conversations and their helper agents, found by each engine's reader, its index kept with the session's
// own state, and a turn's start read from the session's timeline. An engine in use that has no reader (OpenCode) is
// named as one Vibe64 cannot measure. Its files are its source's and its connected copies' only (coveragePlaces.js).
import { readFile } from "node:fs/promises";
import path from "node:path";
import { sessionConnectedRoots } from "@local/vibe64-core/server/projectRepository";
import { sessionTimelinePaths } from "@local/vibe64-core/server/sessionTimeline";
import { sessionSourcePath } from "@local/vibe64-core/server/sessionSourcePath";
import { nativeConversationBindings } from "../nativeConversationRetirement.js";
import { createReadCoverage } from "./readCoverage.js";
import { recordHookEvent } from "./readCoverageHooks.js";
import { claudeTranscripts, codexTranscripts } from "./readCoverageReads.js";

const UNMEASURED_ENGINES = Object.freeze({ opencode: "OpenCode" });
const STATE_DIRECTORY = "read-coverage";
// Timeline events that start a turn, or show it running.
const TURN_EVENTS = new Set(["started", "running", "steered"]);

/**
 * The transcripts of a session's Main chat: each native conversation's own and its helper agents', by engine.
 * @param {{ metadata?: Record<string, string> }} session
 * @param {{ claudeConfigRoot: () => string, codexHome: string }} homes where Claude Code and Codex keep conversations
 */
async function sessionTranscripts(session, homes) {
  const found = { main: [], helpers: [], unmeasured: [] };
  for (const binding of nativeConversationBindings(session).filter((entry) => !entry.retired)) {
    const files = binding.engineId === "claude"
      ? await claudeTranscripts({ configRoot: homes.claudeConfigRoot(), workdir: binding.workdir, conversationId: binding.conversationId })
      : binding.engineId === "codex" && homes.codexHome
        ? await codexTranscripts({ codexHome: homes.codexHome, threadId: binding.conversationId })
        : null;
    if (!files) {
      if (UNMEASURED_ENGINES[binding.engineId]) found.unmeasured.push(UNMEASURED_ENGINES[binding.engineId]);
      continue;
    }
    for (const file of files.main) found.main.push(file);
    for (const file of files.helpers) found.helpers.push(file);
  }
  return found;
}

/**
 * When a turn started, from the session's timeline: its first line naming the turn, or the message that started it.
 * @param {string} timelineRoot the project runtime root the timeline is kept in
 * @param {string} sessionId
 * @param {string} turn a turn id or a message id
 */
async function turnStart(timelineRoot, sessionId, turn) {
  const paths = sessionTimelinePaths(timelineRoot, sessionId);
  for (const file of [paths.previous, paths.current]) {
    const text = await readFile(file, "utf8").catch(() => "");
    for (const line of text.split("\n")) {
      if (!line.includes(turn)) continue;
      let event;
      try {
        event = JSON.parse(line);
      } catch {
        continue;
      }
      if (event?.kind === "turn" && TURN_EVENTS.has(event.event) && (event.turn === turn || event.message === turn)) return event.at;
    }
  }
  return null;
}

/**
 * @param {object} options
 * @param {{ sessionId?: string, metadata?: Record<string, string> }} options.session the session, with its metadata
 * @param {string} options.sessionRoot the session's own state folder (`<runtime>/sessions/active/<id>`)
 * @param {{ claudeConfigRoot: () => string, codexHome: string }} options.homes
 */
function sessionReadCoverage({ session, sessionRoot, homes }) {
  const runtimeRoot = path.resolve(sessionRoot, "..", "..", "..");
  return createReadCoverage({
    ...sessionPlaces(session),
    transcripts: () => sessionTranscripts(session, homes),
    stateDirectory: sessionReadCoverageDirectory(sessionRoot),
    resolveTurn: (turn) => turnStart(runtimeRoot, path.basename(sessionRoot), turn)
  });
}

/** The places a session's read coverage looks at: its source and its connected copies. @param {object} session */
function sessionPlaces(session) {
  return { sourceRoot: sessionSourcePath(session), connectedRoots: sessionConnectedRoots(session) };
}

/**
 * Records what an engine's hook event proves in the session's read log (readCoverageHooks.js), reading only the
 * session's own files.
 * @param {{ session: object, sessionRoot: string, engine: string, event: object }} input
 */
function recordSessionHookEvent({ session, sessionRoot, engine, event }) {
  return recordHookEvent({ directory: sessionReadCoverageDirectory(sessionRoot), ...sessionPlaces(session), engine, event });
}

/** Where a session's read coverage keeps its index and its read log. @param {string} sessionRoot */
function sessionReadCoverageDirectory(sessionRoot) {
  return path.join(sessionRoot, STATE_DIRECTORY);
}

export { recordSessionHookEvent, sessionReadCoverage, sessionReadCoverageDirectory, sessionTranscripts, turnStart };
