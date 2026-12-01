// Swaps a folder a session controls for a link at the last possible moment:
// just before the editor opens, reads or lists an entry with a given name, after
// every check it made of the path. A session can do the same with a rename loop;
// this makes the race land every time, whether the editor opens by path (and so
// follows the new link) or through a folder it already holds open (and so does
// not), so a test shows which one the editor does.
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import path from "node:path";

const OPENINGS = ["open", "opendir", "readFile", "readdir"];

/**
 * For the rest of test t, the first time fs.promises opens, reads or lists an
 * entry named `name` (by its last name, through any path), renames `folder`
 * aside to `aside` and puts a link to `target` in its place, then lets the
 * opening go on. Returns a function telling whether the swap happened.
 * @param {import("node:test").TestContext} t
 * @param {{ name: string, folder: string, target: string, aside: string }} swap
 */
function swapFolderBeforeOpening(t, { name, folder, target, aside }) {
  const originals = Object.fromEntries(OPENINGS.map((method) => [method, fs.promises[method]]));
  let swapped = false;
  for (const method of OPENINGS) {
    fs.promises[method] = async function swapThenOpen(file, ...rest) {
      if (!swapped && typeof file === "string" && path.basename(file) === name) {
        swapped = true;
        fs.renameSync(folder, aside);
        fs.symlinkSync(target, folder);
      }
      return Reflect.apply(originals[method], this, [file, ...rest]);
    };
  }
  syncBuiltinESMExports();
  t.after(() => {
    Object.assign(fs.promises, originals);
    syncBuiltinESMExports();
  });
  return () => swapped;
}

export { swapFolderBeforeOpening };
