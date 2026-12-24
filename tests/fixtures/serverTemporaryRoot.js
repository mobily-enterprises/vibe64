import { rmSync } from "node:fs";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

/**
 * A temporary root for a real editor server (createServer) that a test starts, stops and then removes. Work the closed
 * server left running can recreate its state folder after the test's own removal, so the finished process removes the
 * root once more and a passing run leaves nothing in the temp folder.
 * @param {string} prefix the folder name's start, such as "vibe64-signal-socket-"
 * @returns {Promise<string>}
 */
async function serverTemporaryRoot(prefix) {
  const root = await mkdtemp(path.join(tmpdir(), prefix));
  process.once("exit", () => rmSync(root, { force: true, recursive: true }));
  return root;
}

export { serverTemporaryRoot };
