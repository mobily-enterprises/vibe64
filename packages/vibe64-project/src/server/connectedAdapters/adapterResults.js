// What an adapter answers when a connection is not in effect, or refuses one.
import { realpath } from "node:fs/promises";
import { vibe64Error } from "@local/vibe64-core/server/core";

/** A proof's answer when the connection is not in effect, with the one-sentence reason. */
function notInEffect(reason) {
  return { inEffect: false, reason };
}

/**
 * The answer for a connection nothing in the session installs, with why: apply returns
 * { lines, unused } and proof { inEffect: false, unused: true, reason }. It is not a failure;
 * preparation goes on and says so.
 */
function notUsed(reason) {
  return { inEffect: false, unused: true, reason };
}

/** A refusal naming the connection, with its repository in the error's params. */
function connectionError(connection, message, code) {
  return vibe64Error(`Connected ${connection.name}: ${message}`, code, { params: { repository: connection.repository } });
}

/**
 * The real path of a connection's connected copy. A copy that is not there (removed, or a preparation that stopped
 * before making it) is a refusal that names the connection and what to do, never a bare errno.
 * @param {{ name: string, repository: string, sourceRoot: string }} connection
 * @param {string} adapter the adapter's name, for the refusal's code
 */
async function connectedCopyRoot(connection, adapter) {
  try {
    return await realpath(connection.sourceRoot);
  } catch (error) {
    if (!["ENOENT", "ENOTDIR"].includes(error?.code)) throw error;
    throw connectionError(
      connection,
      `its connected copy ${connection.sourceRoot} is missing; prepare the workspace again.`,
      `vibe64_connected_${adapter}_copy_missing`
    );
  }
}

export { connectedCopyRoot, connectionError, notInEffect, notUsed };
