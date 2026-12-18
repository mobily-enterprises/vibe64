import { lstat, mkdir, readdir } from "node:fs/promises";
import path from "node:path";

import { vibe64Error } from "@local/vibe64-core/server/core";
import {
  SESSION_TEMP_FOLDER_KEY_LENGTH,
  SESSION_TEMP_FOLDER_PREFIX,
  sessionTempPath,
  sessionTempRoot
} from "@local/vibe64-core/server/sessionSourcePath";
import { sessionSecretsFolder } from "@local/vibe64-execution/server/sessionSecrets";
import { removeTree } from "@local/vibe64-execution/server/removeTree";
import { UNUSED_FILE_IDLE_MS, expireUnusedFiles, processUid } from "./unusedFiles.js";

// A session's own temporary folder, `v64s-<key>` in the editor's own temporary
// folder (sessionTempPath). Its AI's commands get it as TMPDIR, so their
// throwaway files and repositories stay apart from every other session's, and
// its short path leaves room for the Unix sockets tests and tools make below it.
// On a managed host the editor's TMPDIR is the workspace's temporary folder:
// setgid and group `vibe64` (2770), so the new folder takes that group and
// setgid as it is made, and the managed writers' umask 0007 leaves it 2770.
// Nothing repairs it afterwards. Archive and renewal remove it with the
// session's folder (removeSessionThrowawayFiles), and what is left there never
// stops them. While the session is open, what has gone unused in it for a day
// is removed (expireSessionTempFiles), whatever tool made it.

// A session's leftover throwaway files: the folder, and why it could not be removed.
const SESSION_TEMP_LEFTOVER_METADATA = "session_temp_leftover";

// A Unix socket's path holds 107 bytes on Linux and 103 on macOS and the BSDs
// (sun_path, with its NUL).
const UNIX_SOCKET_PATH_MAX = process.platform === "linux" ? 107 : 103;
// What a command makes below its TMPDIR for a socket: a folder mkdtemp names
// (13 characters, as mb-net-XXXXXX) and a 20-character socket in it.
const SESSION_TEMP_SOCKET_ROOM = "/mb-net-XXXXXX".length + "/".length + 20;

/**
 * Refuses a temporary folder too long for the sockets made below it, naming
 * the fix; it is never shortened silently.
 * @param {string} tempPath
 */
function assertSessionTempFolderFits(tempPath) {
  const length = Buffer.byteLength(tempPath);
  const max = UNIX_SOCKET_PATH_MAX - SESSION_TEMP_SOCKET_ROOM;
  if (length <= max) return;
  const root = path.dirname(tempPath);
  throw vibe64Error(
    `This session's temporary folder ${tempPath} is ${length} bytes, too long for a Unix socket below it: one that a ` +
      `command makes there, in a folder mkdtemp names, passes the ${UNIX_SOCKET_PATH_MAX} bytes a socket's path holds. ` +
      `Start Vibe64 with a TMPDIR of at most ${max - (length - Buffer.byteLength(root))} bytes (it is ${root}), such as /tmp, then retry.`,
    "vibe64_session_temp_folder_too_long"
  );
}

/**
 * Refuses, when the AI starts, a TMPDIR whose sessions' temporary folders
 * would be too long for a socket (assertSessionTempFolderFits).
 */
function assertSessionTempRootFits() {
  assertSessionTempFolderFits(sessionTempPath(path.join(sessionTempRoot(), "session", "source")));
}

/**
 * Makes the session's temporary folder when it is missing and answers its path,
 * or "" when the session's folder is gone. A link, a file, a folder of another
 * account or one others may enter in its place is refused.
 * @param {string} sourcePath the session's managed source
 */
async function prepareSessionTempFolder(sourcePath = "") {
  const tempPath = sessionTempPath(sourcePath);
  if (!tempPath) return "";
  const sessionFolder = await lstat(path.dirname(path.resolve(sourcePath))).catch((error) => {
    if (error?.code === "ENOENT") return null;
    throw error;
  });
  if (!sessionFolder?.isDirectory()) return "";
  assertSessionTempFolderFits(tempPath);
  try {
    await mkdir(tempPath, { mode: 0o770 });
  } catch (error) {
    if (error?.code !== "EEXIST") throw error;
  }
  const entry = await lstat(tempPath);
  const uid = processUid();
  if (entry.isSymbolicLink() || !entry.isDirectory() || (uid !== null && entry.uid !== uid) || (entry.mode & 0o007) !== 0) {
    throw vibe64Error(
      `The session's temporary folder ${tempPath} is not a folder of this account's that only it and its group may enter. ` +
        "Remove what is there; Vibe64 makes the folder again.",
      "vibe64_session_temp_folder_invalid"
    );
  }
  return tempPath;
}

/**
 * Removes `folder` and everything in it (a link in its place is removed, never
 * followed), when it is this account's; false when it is missing or another
 * account's, which is left alone.
 * @param {string} folder
 */
async function removeOwnFolder(folder) {
  const entry = await lstat(folder).catch((error) => {
    if (error?.code === "ENOENT") return null;
    throw error;
  });
  const uid = processUid();
  if (!entry || (uid !== null && entry.uid !== uid)) return false;
  await removeTree(folder, { maxRetries: 20, retryDelay: 100 });
  return true;
}

/**
 * The folder that holds the private values a person gave the session's secret
 * questions: beside its temporary folder, in the sessions' secrets folder
 * (Execution's sessionSecrets.js).
 * @param {string} sourcePath the session's managed source
 */
function sessionSecretsPath(sourcePath = "") {
  const tempPath = sessionTempPath(sourcePath);
  return tempPath ? sessionSecretsFolder(tempPath) : "";
}

/**
 * Removes the session's temporary folder and everything in it, and the
 * session's given values with it (sessionSecretsPath). A link in either place
 * is removed, never followed; anything another account put there is left
 * alone. True when the temporary folder was removed.
 * @param {string} sourcePath the session's managed source
 */
async function removeSessionTempFolder(sourcePath = "") {
  const tempPath = sessionTempPath(sourcePath);
  if (!tempPath) return false;
  await removeOwnFolder(sessionSecretsFolder(tempPath));
  return removeOwnFolder(tempPath);
}

/**
 * Archive's and renewal's removal of the session's throwaway files (removeSessionTempFolder), which never stops
 * them: what this account cannot remove, such as a folder another account made there with mode 0700, is left to
 * whatever has the rights to remove it, the host's temporary-folder cleanup (on a managed host its seven-day rule
 * for the workspace's temporary folder; on a computer the system's own). null when nothing is left, otherwise the
 * leftover, to record with the session (recordSessionTempLeftover).
 * @param {string} sourcePath the session's managed source
 * @returns {Promise<{ path: string, error: string, code: string } | null>}
 */
async function removeSessionThrowawayFiles(sourcePath = "") {
  try {
    await removeSessionTempFolder(sourcePath);
    return null;
  } catch (error) {
    return {
      code: String(error?.code || ""),
      error: String(error?.message || error),
      path: sessionTempPath(sourcePath)
    };
  }
}

/**
 * Records a leftover of the session's throwaway files on the session (`session_temp_leftover`) for the host's
 * temporary-folder cleanup and whoever looks into it. Recording never stops archive or renewal either.
 * @param {import("./types.js").Vibe64SessionStore} store
 * @param {string} sessionId
 * @param {{ path: string, error: string, code: string } | null} leftover
 */
async function recordSessionTempLeftover(store, sessionId, leftover) {
  if (!leftover) return;
  await store.writeMetadataValue(sessionId, SESSION_TEMP_LEFTOVER_METADATA, JSON.stringify({
    ...leftover,
    recordedAt: new Date().toISOString()
  })).catch(() => null);
}

// How long a file in a session's temporary folder may go unused before it is removed: a day (unusedFiles.js's rule).
const SESSION_TEMP_IDLE_MS = UNUSED_FILE_IDLE_MS;
const SESSION_TEMP_FOLDER_NAME = new RegExp(`^${SESSION_TEMP_FOLDER_PREFIX}[0-9a-f]{${SESSION_TEMP_FOLDER_KEY_LENGTH}}$`, "u");

/**
 * Removes what has gone unused for a day (maxIdleMs) from every session's temporary folder: each real `v64s-<key>`
 * folder of this account's in temporaryRoot, the TMPDIR of its session's commands, where any tool's cache lands
 * (Node's `module.enableCompileCache()`, Python's, Go's, Rust's, Java's, ...) whatever made it, by unusedFiles.js's
 * rule, the one the host's shared caches follow too. The session's folder itself always stays, for archive or renewal
 * to remove (removeSessionTempFolder).
 * @param {{ temporaryRoot?: string, now?: () => number, maxIdleMs?: number, dryRun?: boolean, signal?: AbortSignal }} [options]
 * @returns {ReturnType<typeof expireUnusedFiles>}
 */
async function expireSessionTempFiles({ temporaryRoot = sessionTempRoot(), ...options } = {}) {
  const uid = processUid();
  const folders = [];
  for (const entry of await readdir(temporaryRoot, { withFileTypes: true }).catch(() => [])) {
    if (!entry.isDirectory() || !SESSION_TEMP_FOLDER_NAME.test(entry.name)) continue;
    const folder = path.join(temporaryRoot, entry.name);
    const info = await lstat(folder).catch(() => null);
    if (info?.isDirectory() && (uid === null || info.uid === uid)) folders.push(folder);
  }
  return expireUnusedFiles(folders, { maxIdleMs: SESSION_TEMP_IDLE_MS, ...options });
}

export {
  SESSION_TEMP_IDLE_MS,
  SESSION_TEMP_LEFTOVER_METADATA,
  assertSessionTempFolderFits,
  assertSessionTempRootFits,
  expireSessionTempFiles,
  prepareSessionTempFolder,
  processUid,
  recordSessionTempLeftover,
  removeSessionTempFolder,
  removeSessionThrowawayFiles,
  sessionSecretsPath
};
