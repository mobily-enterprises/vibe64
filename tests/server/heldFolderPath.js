import { readlinkSync } from "node:fs";
import path from "node:path";

/**
 * The place a file path names, for a test that watches the store's own fs calls: the store reaches a session's files
 * through their folder held open (/proc/self/fd/N/<name> on Linux), which N names; any other path is resolved as given.
 * @param {string | URL | Buffer} target
 */
function heldFolderPath(target) {
  const through = /^\/proc\/self\/fd\/(\d+)\/(.+)$/u.exec(String(target));
  return through ? path.join(readlinkSync(`/proc/self/fd/${through[1]}`), through[2]) : path.resolve(String(target));
}

export { heldFolderPath };
