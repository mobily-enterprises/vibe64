import { chmod, lstat, mkdir, unlink } from "node:fs/promises";
import path from "node:path";
import { writeFileAtomic } from "@local/vibe64-core/server/atomicFile";
import { vibe64Error } from "@local/vibe64-core/server/core";
import { prepareSessionTempFolder, sessionSecretsPath } from "@local/vibe64-runtime/server/sessionTempFolder";

// The files that hold the values a person gives a session's secret questions: one per name in the session's folder of
// the sessions' secrets folder, beside the sessions' temporary folders (sessionSecretsPath; Execution's
// sessionSecrets.js), each folder only this account enters (0700), each file only this account reads (0600). On a
// managed host every session runs as this account, and a session's units see the values of the sessions the same
// person started (one person's sessions are one another's), never another person's; a managed service's see none.
// There the temporary folder is 2770 with a default ACL for the vibe64 group: a folder made 0700 there takes that ACL
// with an empty mask, so the group reaches nothing, and nothing repairs it afterwards. A value is written atomically,
// never through a link or over anything but a file. Archive, renewal and project deletion remove the session's folder
// of values with its temporary folder.

/** The process's own uid, which the secrets folder must have. */
function processUid() {
  // readable-check: allow method-probe - platform object: process.getuid() exists only on POSIX
  return typeof process.getuid === "function" ? process.getuid() : null;
}

/** The file that holds `name`'s value for the session whose managed source is `sourceRoot`. */
function secretFilePath(sourceRoot, name) {
  return path.join(sessionSecretsPath(sourceRoot), name);
}

function refused(message) {
  return vibe64Error(message, "vibe64_secret_question_file_invalid", { status: 409 });
}

/**
 * A folder of the values as it is: null when missing, else a folder of this account's that nobody else enters.
 * @param {string} folder
 */
async function checkedFolder(folder) {
  const entry = await lstat(folder).catch((error) => {
    if (error?.code === "ENOENT") return null;
    throw error;
  });
  if (!entry) return null;
  const uid = processUid();
  if (entry.isSymbolicLink() || !entry.isDirectory() || (uid !== null && entry.uid !== uid) || (entry.mode & 0o077) !== 0) {
    throw refused(`${folder} is not a folder only this account enters, so no value was written or removed. Remove what is there; Vibe64 makes the folder again.`);
  }
  return entry;
}

/**
 * Makes `folder` when missing, exactly 0700, and checks it as checkedFolder does.
 * @param {string} folder
 */
async function ownFolder(folder) {
  if (await checkedFolder(folder)) return;
  try {
    await mkdir(folder, { mode: 0o700 });
    // Exactly 0700: below the setgid temporary folder it would take the setgid bit too.
    await chmod(folder, 0o700);
  } catch (error) {
    if (error?.code !== "EEXIST") throw error;
  }
  await checkedFolder(folder);
}

/**
 * Writes `value` as `name`'s file, making the session's temporary folder, the sessions' secrets folder and the
 * session's folder there when missing.
 * @param {string} sourceRoot the session's managed source
 * @param {string} name a name the session asked
 * @param {string} value
 * @returns {Promise<string>} the file's path
 */
async function writeSecretFile(sourceRoot, name, value) {
  if (!await prepareSessionTempFolder(sourceRoot)) {
    throw vibe64Error("This session's folder is gone, so its value can't be kept.", "vibe64_secret_question_session_gone", { status: 409 });
  }
  const folder = sessionSecretsPath(sourceRoot);
  await ownFolder(path.dirname(folder));
  await ownFolder(folder);
  const filePath = path.join(folder, name);
  const existing = await lstat(filePath).catch((error) => {
    if (error?.code === "ENOENT") return null;
    throw error;
  });
  if (existing && !existing.isFile()) {
    throw refused(`${filePath} is not a file, so the value was not written. Remove what is there and give it again.`);
  }
  await writeFileAtomic(filePath, value, { createDirectory: false, fileMode: 0o600 });
  return filePath;
}

/**
 * Removes `name`'s file (a link in its place is removed, never followed); false when there is none.
 * @param {string} sourceRoot @param {string} name
 */
async function removeSecretFile(sourceRoot, name) {
  const folder = sessionSecretsPath(sourceRoot);
  if (!await checkedFolder(path.dirname(folder)) || !await checkedFolder(folder)) return false;
  const filePath = path.join(folder, name);
  const entry = await lstat(filePath).catch((error) => {
    if (error?.code === "ENOENT") return null;
    throw error;
  });
  if (!entry) return false;
  if (entry.isDirectory()) {
    throw refused(`${filePath} is a folder, not a value's file, so it was left alone.`);
  }
  await unlink(filePath);
  return true;
}

export { removeSecretFile, secretFilePath, writeSecretFile };
