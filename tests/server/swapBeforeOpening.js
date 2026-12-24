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
 * entry named `name` (by its last name, through any path), or fs.readdir lists
 * it (as Node's own recursive fs.rm does, by a Buffer path), renames `folder`
 * aside to `aside` and puts a link to `target` in its place, then lets the
 * opening go on. `folder` and `aside` may be functions of the path being
 * opened, for a folder known only then. Returns a function telling whether the
 * swap happened: true only once the link is in place, never for a swap that failed.
 * @param {import("node:test").TestContext} t
 * @param {{ name: string, folder: string | ((file: string) => string), target: string,
 *   aside: string | ((file: string) => string) }} swap
 */
function swapFolderBeforeOpening(t, { name, folder, target, aside }) {
  const originals = Object.fromEntries(OPENINGS.map((method) => [method, fs.promises[method]]));
  const listing = fs.readdir;
  const named = (value, file) => (typeof value === "function" ? value(file) : value);
  let tried = false;
  let swapped = false;
  const swapIfNamed = (opened) => {
    const file = Buffer.isBuffer(opened) ? opened.toString() : opened;
    if (tried || typeof file !== "string" || path.basename(file) !== name) return;
    tried = true;
    const swappedFolder = named(folder, file);
    fs.renameSync(swappedFolder, named(aside, file));
    fs.symlinkSync(target, swappedFolder);
    // Counted only once the link is in place: a swap that failed must not let its test pass with no link ever made.
    swapped = true;
  };
  for (const method of OPENINGS) {
    fs.promises[method] = async function swapThenOpen(file, ...rest) {
      swapIfNamed(file);
      return Reflect.apply(originals[method], this, [file, ...rest]);
    };
  }
  fs.readdir = function swapThenList(file, ...rest) {
    swapIfNamed(file);
    return Reflect.apply(listing, this, [file, ...rest]);
  };
  syncBuiltinESMExports();
  t.after(() => {
    Object.assign(fs.promises, originals);
    fs.readdir = listing;
    syncBuiltinESMExports();
  });
  return () => swapped;
}

/**
 * For the rest of test t, once fs.promises.lstat has answered for exactly
 * `lookup` (found or not), renames `folder` aside to `aside` and puts a link to
 * `target` in its place (once): the moment after an editor's own check of a
 * path, before what it does with it. Returns whether the swap happened.
 * @param {import("node:test").TestContext} t
 * @param {{ lookup: string, folder: string, target: string, aside: string }} swap
 */
function swapFolderAfterLookup(t, { lookup, folder, target, aside }) {
  const original = fs.promises.lstat;
  let tried = false;
  let swapped = false;
  fs.promises.lstat = async function lstatThenSwap(file, ...rest) {
    try {
      return await Reflect.apply(original, this, [file, ...rest]);
    } finally {
      if (!tried && typeof file === "string" && path.resolve(file) === path.resolve(lookup)) {
        tried = true;
        fs.renameSync(folder, aside);
        fs.symlinkSync(target, folder);
        swapped = true;
      }
    }
  };
  syncBuiltinESMExports();
  t.after(() => {
    fs.promises.lstat = original;
    syncBuiltinESMExports();
  });
  return () => swapped;
}

export { swapFolderAfterLookup, swapFolderBeforeOpening };
