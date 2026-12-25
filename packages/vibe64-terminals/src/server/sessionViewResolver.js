// Which sessions a unit of one session sees (Execution's host sessionView.js): every open session the person who made
// it made, and none of another person's. One person's sessions are one another's (the owner's decision of 9 Dec 2026);
// different people's are walled (security pass, item 19). The editor answers it here for each execution it starts in a
// session, and the root helper checks every folder it names.
//
// Who made a session is its trusted record `created_by` (Core's trustedSessionRecords.js), in the editor's private
// state, which no session can write; a project whose runtime root keeps no private state (not below a state root's
// projects folder) has no trusted records, so its sessions are placed nowhere and their units keep the workspace's
// whole view, as before the wall. A session with no `created_by` (one made before session creation recorded it, or a
// renewal's successor from before renewal carried it) is the workspace owner's: it sees, and is seen by, the owner's
// sessions (owner decision 19).
//
// The workspace owner is the host's setting VIBE64_WORKSPACE_OWNER, their username: `ownerSession` is true only for a
// session whose recorded created_by is the owner, which alone may take the owner's own credentials (Execution's host
// sessionSecrets.js, ownerCredentialLines). A session with no record is never an owner session, though it is placed
// with the owner's: nothing proves the owner made it, and a member's renewed session from before renewal carried
// created_by has none (20261224-session-creators fills those its renewal records prove). A host that names no owner has
// no owner's session, and a session with no record there is placed nowhere.
//
// For each of that person's sessions the view names:
// - folder: its session folder, <projects root>/<project>/sessions/active/<id>, which holds its source;
// - helpers: its Git command helpers' folder (its controls and wrappers, codexGitCommandWrappers.js's commandHostDir)
//   and its uploads' folder (codexAttachmentFolders.js's files/<project key>/<session key>);
// - temp: its temporary folder (Core's sessionTempPath).
// Only catalog projects' open sessions are placed: a session elsewhere (a practice project's, an external folder's) is
// placed nowhere, and is in no other session's view.
//
// At each execution's start it lists every catalog project's open sessions afresh (one folder list per project), so a
// session made or closed a moment ago is never answered wrongly. A session's created_by is written once, when the
// session is made (a renewal's successor is a session of its own, and 20261224-session-creators runs with the editor
// stopped), so each recorded one is read once and kept while that session is open: an answer reads the records of the
// sessions made since the last one, and of those with none, never every open session's.

import { lstat } from "node:fs/promises";
import path from "node:path";
import { stableHash } from "@local/vibe64-execution/server";
import { projectSessionKey } from "@local/vibe64-core/server/projectRequestContext";
import { listProjectRuntimeRoots, normalizeProjectSlug } from "@local/vibe64-core/server/projectState";
import { projectRuntimeIdentity } from "@local/vibe64-core/server/projectRuntimeIdentity";
import { sessionTempPath } from "@local/vibe64-core/server/sessionSourcePath";
import { trustedSessionRecordsRoot } from "@local/vibe64-core/server/trustedSessionRecords";
import { isValidVibe64SessionId, readActiveSessionMetadataValues } from "@local/vibe64-runtime/server/sessionStore";
import { attachmentFilesRoot } from "./codexAttachmentFolders.js";
import { commandHostDir } from "./codexGitCommandWrappers.js";

/** @typedef {import("@jskit-ai/kernel/server/types").RuntimeEnv} RuntimeEnv */

const WORKSPACE_OWNER_ENV = "VIBE64_WORKSPACE_OWNER";

function catalogSlug(name) {
  try {
    return normalizeProjectSlug(name) === name ? name : "";
  } catch {
    return "";
  }
}

async function isRealFolder(folder) {
  try {
    return (await lstat(folder)).isDirectory();
  } catch (error) {
    if (error?.code === "ENOENT" || error?.code === "ENOTDIR") return false;
    throw error;
  }
}

/**
 * Builds the resolver the terminals feature installs (Execution's installVibe64SessionViewResolver).
 * @param {object} options
 * @param {RuntimeEnv} options.env names the workspace owner and the session helpers' folder
 * @param {string} options.systemRoot the editor's state root, whose projects/<slug> are the catalog projects' runtime roots
 * @param {string} options.projectsRoot the folder of the catalog projects' sources, <projectsRoot>/<slug>/sessions/active
 */
function createSessionViewResolver({ env, systemRoot, projectsRoot }) {
  const owner = String(env[WORKSPACE_OWNER_ENV] || "").trim();
  // The open sessions' recorded created_by, by projectSessionKey (a session id is unique only within its project), as
  // the last answer read them.
  let recordedCreators = new Map();

  // Every catalog project's open sessions whose trusted records the editor keeps, each with the person who made it.
  async function openSessions() {
    const sessions = [];
    const recordedNow = new Map();
    // A link a session planted among the project state folders is left out, never followed (listProjectRuntimeRoots).
    for (const projectRuntimeRoot of await listProjectRuntimeRoots(systemRoot, { links: "skip" })) {
      const projectSlug = catalogSlug(path.basename(projectRuntimeRoot));
      if (!projectSlug || !trustedSessionRecordsRoot(projectRuntimeRoot, "probe")) continue;
      const known = (sessionId) => recordedCreators.get(projectSessionKey(sessionId, projectSlug));
      for (const { sessionId, value } of await readActiveSessionMetadataValues({ projectRuntimeRoot, name: "created_by", known })) {
        if (!isValidVibe64SessionId(sessionId)) continue;
        const recorded = String(value || "").trim();
        if (recorded) recordedNow.set(projectSessionKey(sessionId, projectSlug), value);
        sessions.push({
          projectRuntimeRoot,
          projectSlug,
          sessionId,
          person: recorded || owner,
          recorded: Boolean(recorded)
        });
      }
    }
    recordedCreators = recordedNow;
    return sessions;
  }

  async function viewEntry({ projectRuntimeRoot, projectSlug, sessionId }) {
    const folder = path.join(projectsRoot, projectSlug, "sessions", "active", sessionId);
    if (!await isRealFolder(folder)) return null;
    return {
      folder,
      helpers: [
        commandHostDir({ env, sessionId, stateRoot: projectRuntimeRoot }),
        path.join(attachmentFilesRoot({ env }), stableHash(projectRuntimeIdentity(projectSlug)), stableHash(sessionId))
      ],
      temp: sessionTempPath(path.join(folder, "source"))
    };
  }

  /**
   * @param {{ projectSlug: string, sessionId: string }} session
   * @returns {Promise<{ person: string, ownerSession: boolean, sessions: { folder: string, helpers: string[], temp: string }[] } | null>}
   */
  return async function resolveSessionView({ projectSlug, sessionId }) {
    const all = await openSessions();
    const asked = all.find((session) => session.projectSlug === projectSlug && session.sessionId === sessionId);
    if (!asked?.person) return null;
    const own = await viewEntry(asked);
    if (!own) return null;
    const others = [];
    for (const session of all) {
      if (session === asked || session.person !== asked.person) continue;
      const entry = await viewEntry(session);
      if (entry) others.push(entry);
    }
    return { person: asked.person, ownerSession: Boolean(owner) && asked.recorded && asked.person === owner, sessions: [own, ...others] };
  };
}

export { WORKSPACE_OWNER_ENV, createSessionViewResolver };
