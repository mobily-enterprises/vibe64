// Where the editor's own Git, run in a folder, finds the repository it works on. A session can write its source's
// `.git`: made a file (`gitdir: <elsewhere>`), a link, or given a `commondir` or `core.worktree`, it would send the
// editor's Git (Save, Update, a checkpoint, history) to another repository's Git folder or another folder's files, as
// the editor, which can change and read what the session cannot. Git's own answer, read where the command runs, must
// therefore name the folder it runs in: its top folder's real `.git` folder, a linked work tree the repository itself
// registered for that top folder (the editor's own `git worktree add`), or a bare repository it runs in.
// The checkpoint's one-job child loads this too, so it imports no package.
import { realpathSync } from "node:fs";
import { readFile, realpath } from "node:fs/promises";
import path from "node:path";

// Git's own answer: its Git folder, its common folder, whether it is bare, and its work tree's top folder.
const GIT_REPOSITORY_LAYOUT_ARGS = Object.freeze(["rev-parse", "--path-format=absolute", "--git-dir", "--git-common-dir",
  "--is-bare-repository", "--show-toplevel"]);

/** Whether `folder` is `root` or below it. */
function within(folder, root) {
  const relative = path.relative(root, folder);
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
}

/**
 * The lines GIT_REPOSITORY_LAYOUT_ARGS printed: a bare repository, or a command run inside a Git folder, prints the
 * first three and fails on the fourth.
 * @param {string} stdout
 * @returns {{ commonDir: string, gitDir: string, top: string } | null} null where it printed no repository
 */
function gitRepositoryLayout(stdout = "") {
  const [gitDir = "", commonDir = "", , top = ""] = String(stdout || "").split("\n").map((line) => line.trim());
  if (!path.isAbsolute(gitDir) || !path.isAbsolute(commonDir)) return null;
  return { commonDir, gitDir, top: path.isAbsolute(top) ? top : "" };
}

/**
 * Why the repository Git found for a command run in `folder` is not that folder's own, or "".
 * @param {string} folder where the command runs (its -C applied)
 * @param {{ commonDir: string, gitDir: string, top: string }} layout gitRepositoryLayout's
 */
async function gitRepositoryLayoutRefusalReason(folder, { commonDir, gitDir, top }) {
  // Synchronous, as gitRepositoryReadsKept.js's stamps: every editor Git command asks it, and the thread pool's queue
  // behind the editor's large reads would hold each one for as long as those take.
  const here = realpathSync.native(folder);
  if (!top) {
    return gitDir === commonDir && within(here, gitDir) ? "" : "its Git folder is another folder's";
  }
  if (!within(here, top)) return `its work tree is ${top}, another folder (core.worktree)`;
  if (gitDir === commonDir) {
    return gitDir === path.join(top, ".git") ? "" : `its .git leads to ${gitDir}, another folder's Git folder`;
  }
  // A linked work tree: its Git folder is one the repository registered, and names this top folder back.
  if (path.dirname(gitDir) !== path.join(commonDir, "worktrees")) {
    return `its Git folder ${gitDir} is not one of ${commonDir}'s work trees`;
  }
  const named = await readFile(path.join(gitDir, "gitdir"), "utf8").then((text) => text.trim(), () => "");
  const namedTop = path.isAbsolute(named) ? await realpath(path.dirname(named)).catch(() => "") : "";
  return namedTop === top ? "" : `its .git leads to ${gitDir}, a work tree of ${commonDir} registered for another folder`;
}

export {
  GIT_REPOSITORY_LAYOUT_ARGS,
  gitRepositoryLayout,
  gitRepositoryLayoutRefusalReason
};
