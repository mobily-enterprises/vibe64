// The editor runs as the workspace daemon, which is every session's account too (agents, AI terminals, Previews, a
// project's own packages). A session's own process space (accountUnitLines' PrivatePIDs=) lists none of the host's
// processes; what keeps the rest that runs as the daemon with the sessions' shared group, as a managed service does
// (serviceAccountUnitLines), out of the editor's own /proc (its environment and the secrets in it, its memory, its open
// files) is the editor's group: the kernel lets one process read another's /proc/<pid>/environ, or attach to it, only
// when its user and group match the other's real, effective and saved ones, and those run with the shared group while
// the editor runs with the daemon's own, the shared group only a supplementary one. An editor started with the shared
// group would be open to every managed service, so a managed editor refuses to start that way, before it does anything
// else (server.js). A person's own computer checks nothing. Nor does a managed host without
// the sessions' group (getent's "not found"): the helper runs every session with that group and refuses to run one
// without it (hostAccounts.js's ensureGroup), so no session runs there to read the editor (a test machine, a CI runner,
// a person's computer running the editor with a helper). Any other failure to read the group refuses, saying why.

import { readFile } from "node:fs/promises";

import { execFileCommand } from "./engines/commandSpawner.js";
import { hostIsManaged } from "./policy/permissionPolicy.js";

// The group the helper runs sessions with (host/hostAccounts.js).
const SESSIONS_GROUP = "vibe64";
const GROUP_READ_TIMEOUT_MS = 10_000;
// getent's exit status when the database has no such key (osUserIdentity.js reads a missing account the same way).
const GETENT_NOT_FOUND = 2;

function getentFailure(error) {
  if (error.code === "ENOENT") return "getent is not on this host's PATH";
  if (error.signal) return `getent was stopped by ${error.signal}`;
  if (Number.isInteger(error.code)) {
    const said = String(error.stderr || "").trim().split("\n")[0];
    return `getent exited ${error.code}${said ? `: ${said}` : ""}`;
  }
  return `getent failed: ${error.message}`;
}

// The sessions' group's id, or null when this host has no such group; any other answer throws, saying what it was.
async function sessionsGroupId() {
  const answer = await execFileCommand("getent", ["group", SESSIONS_GROUP], {
    env: { PATH: process.env.PATH || "/usr/bin:/bin" },
    timeout: GROUP_READ_TIMEOUT_MS
  }).catch((error) => {
    if (error.code === GETENT_NOT_FOUND) return null;
    throw new Error(getentFailure(error), { cause: error });
  });
  if (answer === null) return null;
  const gid = answer.stdout.split(":")[2];
  if (!/^\d+$/u.test(gid || "")) throw new Error(`getent named the ${SESSIONS_GROUP} group without a group id`);
  return Number(gid);
}

function refusal(message, options) {
  return Object.assign(new Error(message, options), { code: "vibe64_editor_sessions_group" });
}

/**
 * On a managed host that has the sessions' group, throws unless none of this process's real, effective, saved and
 * filesystem groups is that group, or when it cannot tell; throws, too, when it cannot tell whether the host has it.
 * @param {{ groupId?: () => Promise<number|null>, status?: () => Promise<string> }} [readers] where the group's id
 *   (null for a host without the group) and this process's /proc status come from
 */
async function assertManagedEditorGroup({
  groupId = sessionsGroupId,
  status = () => readFile("/proc/self/status", "utf8")
} = {}) {
  if (!hostIsManaged()) return;
  let shared;
  try {
    shared = await groupId();
  } catch (error) {
    throw refusal(`Vibe64 could not read the host's sessions' group (${SESSIONS_GROUP}): ${error.message}. ` +
      "So it cannot tell whether every session could read the editor, and does not start.", { cause: error });
  }
  // No session runs on a host without the sessions' group, so none could read the editor.
  if (shared === null) return;
  const line = (await status()).split("\n").find((entry) => entry.startsWith("Gid:")) || "";
  const gids = line.slice("Gid:".length).trim().split(/\s+/u).map(Number);
  if (gids.length !== 4 || !gids.every(Number.isSafeInteger)) {
    throw refusal("Vibe64 could not read the editor's groups from /proc/self/status, so it cannot tell whether every " +
      "session could read the editor, and does not start.");
  }
  if (gids.includes(shared)) {
    throw refusal(`The editor runs with the sessions' group (${SESSIONS_GROUP}, ${shared}) as its own group, so every ` +
      "session could read its environment and memory through /proc, and it does not start. Start it with the " +
      `workspace daemon's own group as its primary group, and ${SESSIONS_GROUP} as a supplementary one.`);
  }
}

export {
  assertManagedEditorGroup
};
