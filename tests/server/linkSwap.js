// Swaps a folder (or file) a session controls for a link at an exact moment: right after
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
 * Returns a function telling whether the swap happened: true only once the link
 * is in place, never for a swap that failed.
 * @param {import("node:test").TestContext} t
 * @param {{ trigger: string, folder: string, target: string }} swap
 */
function swapFolderForLinkAfterCheck(t, { trigger, folder, target }) {
  const original = fs.promises.lstat;
  let tried = false;
  let swapped = false;
  fs.promises.lstat = async function lstatThenSwap(file, ...rest) {
    const result = await Reflect.apply(original, this, [file, ...rest]);
    if (!tried && path.resolve(String(file)) === path.resolve(trigger)) {
      tried = true;
      fs.renameSync(folder, `${folder}.aside`);
      fs.symlinkSync(target, folder);
      // Counted only once the link is in place: a swap that failed must not let its test pass with no link ever made.
      swapped = true;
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

/**
 * For the rest of test t, once `arm()` has been called, the `nth` fs.promises.lstat or writeFile
 * call on a path named `name` (any folder, also one reached through /proc/self/fd) first renames
 * that file aside and puts a link to `target` in its place (once): a session swapping a file it
 * owns for a link between the editor's read of it and its write. Returns { arm, swapped }.
 * @param {import("node:test").TestContext} t
 * @param {{ name: string, nth: number, target: string }} swap
 */
function swapFileForLinkOnCall(t, { name, nth, target }) {
  const originals = { lstat: fs.promises.lstat, writeFile: fs.promises.writeFile };
  let armed = false;
  let seen = 0;
  let swapped = false;
  for (const method of Object.keys(originals)) {
    fs.promises[method] = async function swapThenCall(file, ...rest) {
      if (armed && path.basename(String(file)) === name && ++seen === nth) {
        fs.renameSync(String(file), path.join(path.dirname(String(file)), `${name}.aside`));
        fs.symlinkSync(target, String(file));
        swapped = true;
      }
      return Reflect.apply(originals[method], this, [file, ...rest]);
    };
  }
  syncBuiltinESMExports();
  t.after(() => {
    Object.assign(fs.promises, originals);
    syncBuiltinESMExports();
  });
  return { arm: () => { armed = true; }, swapped: () => swapped };
}

export { swapFileForLinkOnCall, swapFolderForLinkAfterCheck };
