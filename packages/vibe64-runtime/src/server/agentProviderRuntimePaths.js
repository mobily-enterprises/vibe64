import { chmodSync, lstatSync, mkdirSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { toText } from "@jskit-ai/kernel/shared/support/normalize";

/** @typedef {import("@jskit-ai/kernel/server/types").RuntimeEnv} RuntimeEnv */

// Runtime path policy kept apart so the offline upgrade can inventory the same
// native owners without loading execution/Genesis.

function processUid() {
  // readable-check: allow method-probe - platform object: process.getuid() and process.getgid() exist only on POSIX
  return typeof process.getuid === "function" ? process.getuid() : null;
}

/**
 * This account's own folder in the temporary folder, `vibe64-<uid>`: made only
 * this account's (0700) when missing, and refused when it is a link or another
 * account's, since any account on the machine can make that predictable name
 * before this one does. One of this account's that others may enter (an earlier
 * release made it with the umask's mode) is made its alone.
 */
function privateTemporaryFolder() {
  const uid = processUid();
  const folder = path.join(os.tmpdir(), `vibe64-${uid ?? "user"}`);
  try {
    mkdirSync(folder, { mode: 0o700 });
  } catch (error) {
    if (error?.code !== "EEXIST") throw error;
  }
  const entry = lstatSync(folder);
  if (entry.isSymbolicLink() || !entry.isDirectory() || (uid !== null && entry.uid !== uid)) {
    throw Object.assign(new Error(
      `${folder} is not a folder of this account's, so Vibe64 keeps no AI runtime there. ` +
        "Remove it, or set VIBE64_AGENT_RUNTIME_DIR to a private folder."
    ), { code: "vibe64_agent_runtime_dir_unsafe" });
  }
  if ((entry.mode & 0o077) !== 0) chmodSync(folder, 0o700);
  return folder;
}

/**
 * The directory that holds native agent provider runtimes: the one the
 * environment names, else the host's runtime directory, else a per-user cache,
 * else this account's own folder in the temporary folder (privateTemporaryFolder).
 * @param {object} options
 * @param {RuntimeEnv} options.env
 */
function codexAppServerRuntimeBaseDir({ env }) {
  const explicitDir = toText(env.VIBE64_AGENT_RUNTIME_DIR);
  if (explicitDir) {
    return path.resolve(explicitDir);
  }
  const xdgRuntimeDir = toText(env.XDG_RUNTIME_DIR);
  if (xdgRuntimeDir && path.isAbsolute(xdgRuntimeDir)) {
    return path.join(xdgRuntimeDir, "vibe64", "agent-providers");
  }
  const homeDir = toText(os.homedir());
  if (homeDir && path.isAbsolute(homeDir)) {
    return path.join(homeDir, ".cache", "vibe64", "agent-providers");
  }
  return path.join(privateTemporaryFolder(), "agent-providers");
}

export { codexAppServerRuntimeBaseDir };
