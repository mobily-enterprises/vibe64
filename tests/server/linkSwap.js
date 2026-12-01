// Swaps a folder a session controls for a link at an exact moment: right after
// the editor's own check of a path has looked at it, and before the editor
// opens it. A session can do the same with a rename loop; this makes the race
// land every time, so a test shows whether the editor's read can be steered
// out of the folder after its check.
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import path from "node:path";

/**
 * For the rest of test t, once fs.promises.lstat has answered for `trigger`,
 * renames `folder` aside and puts a link to `target` in its place (once).
 * Returns a function telling whether the swap happened.
 * @param {import("node:test").TestContext} t
 * @param {{ trigger: string, folder: string, target: string }} swap
 */
function swapFolderForLinkAfterCheck(t, { trigger, folder, target }) {
  const original = fs.promises.lstat;
  let swapped = false;
  fs.promises.lstat = async function lstatThenSwap(file, ...rest) {
    const result = await Reflect.apply(original, this, [file, ...rest]);
    if (!swapped && path.resolve(String(file)) === path.resolve(trigger)) {
      swapped = true;
      fs.renameSync(folder, `${folder}.aside`);
      fs.symlinkSync(target, folder);
    }
    return result;
  };
  syncBuiltinESMExports();
  t.after(() => {
    fs.promises.lstat = original;
    syncBuiltinESMExports();
  });
  return () => swapped;
}

export { swapFolderForLinkAfterCheck };
