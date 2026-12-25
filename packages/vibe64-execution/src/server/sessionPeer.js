// Which session's work sent a request to a session's control (unixJsonCommand.js). On a managed host every session
// runs as the workspace daemon, so every session can read every other session's control tokens (their control files,
// and their environments through /proc): a token proves nothing about who sent it. The connection does. Its caller's
// process comes from the socket itself (SO_PEERPIDFD, a pidfd the kernel takes at connect(), which a caller cannot
// choose), its unit from that process's cgroup (vibe64-exec-<workspace>-<execution id>.service, which root made and no
// session can leave or join), and that unit's session from the executions this editor started (managedExecution.js).
// Node cannot read a socket's peer, so a small fixed Python program reads it, with the connection as its stdin, from a
// python3 only root can change; it reads the pidfd's pid again after the cgroup, so a pid reused in between is refused.
// A person's own computer has no managed host: every session there runs as the person, and nothing is checked.

import { lstat, realpath } from "node:fs/promises";
import path from "node:path";

import { execFileCommand } from "./engines/commandSpawner.js";
import { vibe64ExecutionMayActForSession, vibe64ManagedExecutionProvider } from "./managedExecution.js";

/** @typedef {import("@jskit-ai/kernel/server/types").RuntimeEnv} RuntimeEnv */

const PEER_READ_TIMEOUT_MS = 10_000;
// SO_PEERPIDFD (Linux 6.5); Python names no constant for it. It runs on every request to a control, and the AI's Git
// sends one for every command, so it imports only the C socket module: socket and json doubled its cost. It answers
// the pid, a newline and the cgroup.
const PEER_PROCESS_PROGRAM = `
import _socket, sys
peer = _socket.socket(fileno=0)
try:
    pidfd = peer.getsockopt(_socket.SOL_SOCKET, 77)
finally:
    peer.detach()
def pid():
    with open(f"/proc/self/fdinfo/{pidfd}") as info:
        for line in info:
            if line.startswith("Pid:"):
                return int(line.split()[1])
    return -1
first = pid()
if first <= 0:
    sys.exit(3)
with open(f"/proc/{first}/cgroup") as groups:
    cgroup = groups.read()
if pid() != first:
    sys.exit(3)
sys.stdout.write(f"{first}\\n{cgroup}")
`;
const EXECUTION_UNIT = /^vibe64-exec-[a-z0-9-]+-([0-9a-f]{8})([0-9a-f]{4})([0-9a-f]{4})([0-9a-f]{4})([0-9a-f]{12})\.service$/u;

let python = null;

// The file and every folder above it are root's, and nobody else may change them; a sticky folder (/nix/store) lets
// others add entries, never replace root's.
async function onlyRootChanges(file) {
  for (let current = file; ; current = path.dirname(current)) {
    const entry = await lstat(current);
    const othersWrite = (entry.mode & 0o022) !== 0 && !(entry.isDirectory() && (entry.mode & 0o1000) !== 0);
    if (entry.uid !== 0 || othersWrite) return false;
    if (current === path.dirname(current)) return true;
  }
}

/**
 * The first python3 on the editor's PATH that only root can change, by its real path.
 * @param {RuntimeEnv} env the editor's environment
 * @param {(file: string) => Promise<boolean>} trusts whether only root can change a file (a test stands in for a host
 *   whose python3 is not root's)
 */
async function rootPython(env, trusts) {
  for (const folder of String(env.PATH || "").split(path.delimiter).filter((entry) => path.isAbsolute(entry))) {
    const real = await realpath(path.join(folder, "python3")).catch(() => "");
    if (real && await trusts(real).catch(() => false)) return real;
  }
  throw new Error("No python3 that only root can change is on the editor's PATH.");
}

/**
 * The process at the other end of a connected Unix socket, and its cgroup.
 * @param {import("node:net").Socket} socket
 * @param {RuntimeEnv} env the editor's environment, whose PATH names python3
 * @param {(file: string) => Promise<boolean>} trusts
 * @returns {Promise<{ pid: number, cgroup: string }>}
 */
async function socketPeerProcess(socket, env, trusts) {
  python ??= rootPython(env, trusts).catch((error) => {
    python = null;
    throw error;
  });
  const { stdout } = await execFileCommand(await python, ["-I", "-S", "-c", PEER_PROCESS_PROGRAM], {
    env: {},
    stdin: socket,
    timeout: PEER_READ_TIMEOUT_MS
  });
  const newline = stdout.indexOf("\n");
  const pid = Number(stdout.slice(0, newline));
  if (newline < 0 || !Number.isSafeInteger(pid) || pid <= 0) throw new Error("The caller's process could not be read.");
  return { pid, cgroup: stdout.slice(newline + 1) };
}

/**
 * The execution id of the managed execution unit a cgroup (/proc/<pid>/cgroup) is in, or "".
 * @param {string} cgroup
 */
function executionOfCgroup(cgroup = "") {
  const line = String(cgroup).split("\n").find((entry) => entry.startsWith("0::")) || "";
  const unit = line.slice(3).split("/").find((part) => part.endsWith(".service")) || "";
  const parts = EXECUTION_UNIT.exec(unit);
  return parts ? parts.slice(1).join("-") : "";
}

/**
 * Whether a session's control admits the caller at the other end of `socket`: on a managed host, the editor itself, or
 * a process in a unit of one of that session's executions, in that session's project (another project's session of the
 * same id is another session), or of an engine runtime that serves the person who made that session (or, until each
 * names its person, every session).
 * @param {import("node:net").Socket} socket
 * @param {string} sessionId
 * @param {{ env: RuntimeEnv, projectSlug?: string, trusts?: (file: string) => Promise<boolean> }} options the editor's
 *   environment, whose PATH names python3; the project of the session whose control it is; `trusts` defaults to "only
 *   root can change the file and every folder above it"
 * @returns {Promise<{ admitted: boolean, executionId?: string, pid?: number }>} throws when the caller cannot be read
 */
async function admitSessionControlCaller(socket, sessionId, { env, projectSlug = "", trusts = onlyRootChanges }) {
  if (!vibe64ManagedExecutionProvider()) return { admitted: true };
  const peer = await socketPeerProcess(socket, env, trusts);
  if (peer.pid === process.pid) return { admitted: true, pid: peer.pid };
  const executionId = executionOfCgroup(peer.cgroup);
  return { admitted: await vibe64ExecutionMayActForSession(executionId, sessionId, projectSlug), executionId, pid: peer.pid };
}

export {
  admitSessionControlCaller,
  executionOfCgroup
};
