import { createHash } from "node:crypto";
import os from "node:os";
import path from "node:path";

import { pathInsideOrEqual } from "./core.js";
import { toText } from "@jskit-ai/kernel/shared/support/normalize";

const SESSION_SOURCE_PATH_AUTHORITY_MANAGED = "managed_session_source";

function normalizedSessionPath(value = "") {
  const normalizedValue = toText(value);
  return normalizedValue ? path.resolve(normalizedValue) : "";
}

function managedSessionSourcePath(managedSessionSourceRoot = "", sessionId = "") {
  const normalizedManagedSessionSourceRoot = normalizedSessionPath(managedSessionSourceRoot);
  const normalizedSessionId = toText(sessionId);
  return normalizedManagedSessionSourceRoot && normalizedSessionId
    ? path.join(normalizedManagedSessionSourceRoot, "sessions", "active", normalizedSessionId, "source")
    : "";
}

/**
 * Whether a path the session's metadata records is its managed source. That metadata is in the session's own folder,
 * which its AI can write, so a session the store read (which names the folder of its project's sessions' sources,
 * `projectSessionSourceRoot`) has a source only at exactly the place Vibe64 made it,
 * `<projectSessionSourceRoot>/sessions/active/<id>/source`, as renewal checks it: never another project's session of
 * the same id, nor a folder of the AI's own named like one. A descriptor made without that root (an offline upgrade's,
 * which reads the metadata with the editor stopped) is held to the source's shape below.
 * @param {{ metadata?: object, sessionId?: string, sessionRoot?: string, projectSessionSourceRoot?: string }} session
 * @param {string} explicitPath
 */
function explicitPathIsManagedSessionSource(session = {}, explicitPath = "") {
  if (toText(session.metadata?.source_path_authority) !== SESSION_SOURCE_PATH_AUTHORITY_MANAGED) {
    return false;
  }
  if (toText(session.metadata?.source_kind) !== "session_clone") {
    return false;
  }
  const normalizedPath = normalizedSessionPath(explicitPath);
  const sessionId = toText(session.sessionId);
  if (!normalizedPath || !sessionId) {
    return false;
  }
  if (Object.hasOwn(session, "projectSessionSourceRoot")) {
    return normalizedPath === managedSessionSourcePath(session.projectSessionSourceRoot, sessionId);
  }
  const sessionRoot = normalizedSessionPath(session.sessionRoot);
  if (sessionRoot && pathInsideOrEqual(sessionRoot, normalizedPath)) {
    return false;
  }
  return path.basename(normalizedPath) === "source" &&
    path.basename(path.dirname(normalizedPath)) === sessionId &&
    path.basename(path.dirname(path.dirname(normalizedPath))) === "active" &&
    path.basename(path.dirname(path.dirname(path.dirname(normalizedPath)))) === "sessions";
}

function explicitSessionSourcePath(session = {}) {
  if (toText(session.metadata?.source_removed).toLowerCase() === "yes") {
    return "";
  }
  const explicitPath = normalizedSessionPath(
    session.metadata?.source_path ||
    session.metadata?.source ||
    session.source ||
    session.sourcePath
  );
  if (!explicitPath) {
    return "";
  }
  return explicitPathIsManagedSessionSource(session, explicitPath) ? explicitPath : "";
}

function sessionSourcePath(session = {}) {
  return explicitSessionSourcePath(session);
}

function sessionHasSource(session = {}) {
  return Boolean(sessionSourcePath(session));
}

// A session's temporary folder is `v64s-` and 12 hex digits of its session
// folder's path, in the editor's own temporary folder: short whatever the
// workspace, project and session are named, so a Unix socket a command makes
// below it fits the 107 bytes a socket's path holds. The host helper accepts
// only this name, directly in the workspace's temporary folder.
const SESSION_TEMP_FOLDER_PREFIX = "v64s-";
const SESSION_TEMP_FOLDER_KEY_LENGTH = 12;

/** The folder that holds sessions' temporary folders: the editor's own TMPDIR. */
function sessionTempRoot() {
  return path.resolve(os.tmpdir());
}

/**
 * The session's own temporary folder (`<TMPDIR>/v64s-<key>`, the key from its
 * session folder, `sessions/active/<id>`): the TMPDIR of its AI's commands,
 * where the AI's Git runs plain local Git. Archive and renewal remove it.
 * @param {string} sourcePath the session's managed source
 */
function sessionTempPath(sourcePath = "") {
  const normalizedSourcePath = normalizedSessionPath(sourcePath);
  if (!normalizedSourcePath) return "";
  const key = createHash("sha256").update(path.dirname(normalizedSourcePath)).digest("hex")
    .slice(0, SESSION_TEMP_FOLDER_KEY_LENGTH);
  return path.join(sessionTempRoot(), `${SESSION_TEMP_FOLDER_PREFIX}${key}`);
}

// Where a session's processes see their temporary folder on a host whose units bind it there: never the machine's /tmp.
const SESSION_UNIT_TEMP_PATH = "/tmp";

/**
 * A path a session's process sent, as the editor finds it: /tmp, or a path under it, is the session's temporary
 * folder, which the session's units see at /tmp; any other path is returned as it is. Its prefix alone is replaced, so
 * each part after it, a link or `..`, resolves from the folder as it does in the unit; one whose `..` climbs out of
 * /tmp is not under it, and stays as it is. The caller maps only a session's path on a host whose units bind the
 * folder there (a managed host's); elsewhere /tmp is the machine's own.
 * @param {string} givenPath the path the session's process sent
 * @param {string} sourcePath the session's managed source
 */
function sessionPathFromUnit(givenPath = "", sourcePath = "") {
  const given = String(givenPath ?? "");
  const tempPath = sessionTempPath(sourcePath);
  const underTemp = given === SESSION_UNIT_TEMP_PATH || given.startsWith(`${SESSION_UNIT_TEMP_PATH}/`);
  if (!tempPath || !underTemp || !pathInsideOrEqual(SESSION_UNIT_TEMP_PATH, path.resolve(given))) return given;
  return `${tempPath}${given.slice(SESSION_UNIT_TEMP_PATH.length)}`;
}

// A session's copies of its project at other commits that Vibe64 makes for a check (a plan item's red run on the
// commit the plan starts from), in its session folder beside its source: outside the project, so nothing that walks
// the project's tree (its lint, its tests) ever reads one (E61, 8 Dec 2026: a project's final check linted a copy left in
// .worktrees/ inside the source, 377 errors not its own).
const SESSION_CHECK_COPIES_FOLDER = "check-copies";

/**
 * The folder of the session's check copies, beside its managed source (`sessions/active/<id>/check-copies`), or "".
 * @param {string} sourcePath the session's managed source
 */
function sessionCheckCopiesPath(sourcePath = "") {
  const normalizedSourcePath = normalizedSessionPath(sourcePath);
  return normalizedSourcePath ? path.join(path.dirname(normalizedSourcePath), SESSION_CHECK_COPIES_FOLDER) : "";
}

// The project's setup cache, beside its sessions in the folder that holds their
// sources: the VIBE64_SETUP_CACHE_DIR of its Workspace setup steps, which
// outlives every session, on the filesystem where their programs run. Nothing
// in it is the project's: a project archive leaves it out.
const PROJECT_SETUP_CACHE_FOLDER = "setup-cache";

/**
 * The project's setup cache, or "" without the folder of its sessions' sources.
 * @param {string} projectSessionSourceRoot
 */
function projectSetupCachePath(projectSessionSourceRoot = "") {
  const root = normalizedSessionPath(projectSessionSourceRoot);
  return root ? path.join(root, PROJECT_SETUP_CACHE_FOLDER) : "";
}

const __testables = Object.freeze({ explicitSessionSourcePath });

export {
  explicitPathIsManagedSessionSource,
  managedSessionSourcePath,
  PROJECT_SETUP_CACHE_FOLDER,
  projectSetupCachePath,
  SESSION_CHECK_COPIES_FOLDER,
  SESSION_SOURCE_PATH_AUTHORITY_MANAGED,
  SESSION_TEMP_FOLDER_KEY_LENGTH,
  SESSION_TEMP_FOLDER_PREFIX,
  sessionCheckCopiesPath,
  sessionHasSource,
  sessionPathFromUnit,
  sessionSourcePath,
  sessionTempPath,
  sessionTempRoot,
  __testables
};
