import { chmod, lstat, mkdir, rename } from "node:fs/promises";
import path from "node:path";
import { listProjectRuntimeRoots } from "@local/vibe64-core/server/projectState";
import { explicitPathIsManagedSessionSource, sessionTempPath } from "@local/vibe64-core/server/sessionSourcePath";
import { sessionSecretsFolder } from "@local/vibe64-execution/server/sessionSecrets";
import { createVibe64SessionStore, isValidVibe64SessionId, readActiveSessionMetadataValues } from "./sessionStore.js";
import { processUid } from "./sessionTempFolder.js";
import { missingAsNull } from "./sessionTempFolderUpgrade.js";

// Where release 22 kept a session's given values: this folder of its temporary folder.
const OLD_VALUES_FOLDER = "secrets";

/** A real folder of this account's that nobody else enters, as the secret questions keep their folders. */
function ownPrivateFolder(entry) {
  const uid = processUid();
  return entry.isDirectory() && !entry.isSymbolicLink() && (uid === null || entry.uid === uid) && (entry.mode & 0o077) === 0;
}

/**
 * The sessions' secrets folder beside the temporary folders, checked, and in an apply made (exactly 0700) when
 * missing. A link, another account's folder or one others may enter there stops the check and the apply, naming it.
 * @param {string} folder @param {boolean} apply
 */
async function preparedSecretsRoot(folder, apply) {
  const entry = await lstat(folder).catch(missingAsNull);
  if (entry && !ownPrivateFolder(entry)) {
    throw new Error(`${folder} is not a folder only this account enters, so no session's values were moved. ` +
      "Remove what is there and run the upgrade again; Vibe64 makes the folder again.");
  }
  if (entry || !apply) return;
  await mkdir(folder, { mode: 0o700 }).catch((error) => {
    if (error?.code !== "EEXIST") throw error;
  });
  // Exactly 0700: below the setgid temporary folder it would take the setgid bit too.
  await chmod(folder, 0o700);
}

/**
 * 20261203: the values a person gives a session's secret questions moved from `secrets` in the session's temporary
 * folder to the session's folder of the sessions' secrets folder beside the temporary folders (sessionSecretsPath). A
 * workspace's sessions see one another, so every execution of the daemon or a person still reads every session's
 * values there, as before; a managed service sees that folder empty (Execution's sessionSecrets.js). Each session's
 * folder of values is renamed there whole, on the same filesystem, never copied or read. It reads each session's
 * `source_kind` recorded in `sessions/active`; for each session clone, its metadata (every metadata file and trusted
 * record, for its recorded source) and one lstat; and for one that has values, one rename. Anything else named
 * `secrets` there (a link, a file, another account's folder or one others may enter) is not what Vibe64 made and
 * stays, unread and never followed, with a warning. A folder of values already in both places, or one on another
 * filesystem, stops the check and the apply, naming both, so nothing is overwritten or copied; a rerun after a stop
 * finds each moved session done.
 */
async function moveSessionSecretValues({ apply, report, systemRoot }) {
  let found = 0;
  let moved = 0;
  const roots = new Set();
  for (const projectRuntimeRoot of await listProjectRuntimeRoots(systemRoot)) {
    const project = path.basename(projectRuntimeRoot);
    const store = createVibe64SessionStore({ projectContextRoot: projectRuntimeRoot, projectRuntimeRoot });
    for (const { sessionId, value } of await readActiveSessionMetadataValues({ projectRuntimeRoot, name: "source_kind" })) {
      // Creation staging lives beside the sessions.
      if (!isValidVibe64SessionId(sessionId) || String(value || "").trim() !== "session_clone") continue;
      const label = `${project}/${sessionId}`;
      const metadata = await store.readMetadata(sessionId);
      const recorded = String(metadata.source_path || metadata.source || "").trim();
      if (!explicitPathIsManagedSessionSource({ metadata, sessionId, sessionRoot: store.paths(sessionId).sessionRoot }, recorded)) continue;
      const temp = sessionTempPath(recorded);
      const old = path.join(temp, OLD_VALUES_FOLDER);
      const entry = await lstat(old).catch(missingAsNull);
      if (!entry) continue;
      if (!ownPrivateFolder(entry)) {
        report("warning", `${label}: ${old} is not a folder of values Vibe64 made, so it stays, unread; remove it if nothing needs it.`);
        continue;
      }
      const next = sessionSecretsFolder(temp);
      if (await lstat(next).catch(missingAsNull)) {
        throw new Error(`${label}: its given values are in both ${old} and ${next}, so none were moved. ` +
          `Keep the folder that holds the values it needs, remove the other, and run the upgrade again.`);
      }
      found += 1;
      const root = path.dirname(next);
      if (!roots.has(root)) {
        await preparedSecretsRoot(root, apply);
        roots.add(root);
      }
      if (!apply) {
        report("info", `${label}: would move its given values from ${old} to ${next}.`);
        continue;
      }
      try {
        await rename(old, next);
      } catch (error) {
        if (error?.code !== "EXDEV") throw error;
        throw new Error(`${label}: ${old} and ${next} are on different filesystems, so its given values were not moved ` +
          "(they are never copied). Give the session's temporary folder the filesystem of the folder it is in, and run the upgrade again.");
      }
      await chmod(next, 0o700);
      moved += 1;
      report("info", `${label}: moved its given values from ${old} to ${next}.`);
    }
  }
  report("info", found
    ? `Sessions' given values: ${apply ? `${moved} of ${found} sessions' moved` : `${found} sessions' to move`}.`
    : "No sessions' given values to move.");
}

export { moveSessionSecretValues };
