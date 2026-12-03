// What an entry below the state root is, for the moves of the stores that may hold secrets and of the trusted records
// into the editor's private state (privateStores.js): whether it is there, what makes it unfit to move (a link, a
// special file, a second name a session could still reach it by), and every entry of a folder that moves whole, which
// the move walks again right before its rename. It reads entries by lstat alone, never a file's contents.

import { lstat, readdir } from "node:fs/promises";
import path from "node:path";

/** The entry at file, or null when it, or a folder on its way, is missing. */
function entryAt(file) {
  return lstat(file).catch(error => {
    if (error.code === "ENOENT" || error.code === "ENOTDIR") return null;
    throw error;
  });
}

/** What an entry that is not a plain folder or file is, in a refusal. */
function kindProblem(info) {
  return info.isSymbolicLink() ? "a link" : "not a plain file or folder";
}

/** What may make a plain file unfit to move: a second name. */
function fileProblem(info) {
  if (!info.isFile()) return kindProblem(info);
  return info.nlink === 1 ? "" : `has another name (${info.nlink} links), which a session could still reach it by`;
}

/**
 * Every folder and file in the folder at relative (below the state root), and what makes any entry unfit to move whole
 * (a link, a special file, a second name), each named.
 * @returns {Promise<{ folders: string[], files: Array<{ name: string, dev: number, ino: number }>, problems: string[] }>}
 */
async function folderTree(systemRoot, relative) {
  const tree = { folders: [], files: [], problems: [] };
  const walk = async (inside) => {
    for (const name of (await readdir(path.join(systemRoot, relative, inside))).sort()) {
      const child = path.join(inside, name);
      const info = await lstat(path.join(systemRoot, relative, child));
      if (info.isDirectory()) {
        tree.folders.push(child);
        await walk(child);
        continue;
      }
      const problem = fileProblem(info);
      if (problem) tree.problems.push(`${path.join(relative, child)}: ${problem}`);
      else tree.files.push({ name: child, dev: info.dev, ino: info.ino });
    }
  };
  await walk("");
  return tree;
}

/** Whether the folder walked again now holds exactly what its check found, every file still of one name. */
async function sameTree(systemRoot, folder) {
  const now = await folderTree(systemRoot, folder.relative);
  const key = (tree) => JSON.stringify([tree.folders, tree.files.map(({ name, dev, ino }) => [name, dev, ino])]);
  return !now.problems.length && key(now) === key(folder.tree);
}

export {
  entryAt,
  fileProblem,
  folderTree,
  kindProblem,
  sameTree
};
