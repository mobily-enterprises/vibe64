// The editor runs as the workspace daemon, which is every session's account too (agents, AI terminals, Previews, a
// project's own packages). What keeps a session out of the editor's own /proc (its environment and the secrets in it,
// its memory, its open files) is the editor's group: the kernel lets one process read another's /proc/<pid>/environ,
// or attach to it, only when its user and group match the other's real, effective and saved ones, and sessions run with
// the sessions' shared group while the editor runs with the daemon's own, the shared group only a supplementary one.
// An editor started with the shared group would be open to every session, so a managed editor refuses to start that
// way, before it does anything else (server.js). A person's own computer has no sessions' group and checks nothing.

import { readFile } from "node:fs/promises";

import { execFileCommand } from "./engines/commandSpawner.js";
import { hostIsManaged } from "./policy/permissionPolicy.js";

// The group the helper runs sessions with (host/hostAccounts.js).
const SESSIONS_GROUP = "vibe64";
const GROUP_READ_TIMEOUT_MS = 10_000;

async function sessionsGroupId() {
  const { stdout } = await execFileCommand("getent", ["group", SESSIONS_GROUP], {
    env: { PATH: process.env.PATH || "/usr/bin:/bin" },
    timeout: GROUP_READ_TIMEOUT_MS
  });
  const gid = Number(stdout.split(":")[2]);
  if (!Number.isSafeInteger(gid)) throw new Error(`The host's ${SESSIONS_GROUP} group has no group id.`);
  return gid;
}

function refusal(message) {
  return Object.assign(new Error(message), { code: "vibe64_editor_sessions_group" });
}

/**
 * On a managed host, throws unless none of this process's real, effective, saved and filesystem groups is the
 * sessions' group, or when it cannot tell.
 * @param {{ groupId?: () => Promise<number>, status?: () => Promise<string> }} [readers] where the group's id and this
 *   process's /proc status come from
 */
async function assertManagedEditorGroup({
  groupId = sessionsGroupId,
  status = () => readFile("/proc/self/status", "utf8")
} = {}) {
  if (!hostIsManaged()) return;
  const shared = await groupId();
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
