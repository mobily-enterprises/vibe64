import { mkdir, mkdtemp, readdir, rm, stat, utimes } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { publishError } from "../errors.js";
import { COMMIT_ID, releaseGit } from "../git.js";

// Each command reads the repository, never writing it, and writes only the
// export's own index and work tree.
function git(projectRoot, args, env = {}, options = {}) {
  const { workTree = null, write = [] } = options;
  return releaseGit(projectRoot, [...(workTree ? [`--work-tree=${workTree}`] : []), ...args], {
    code: "VIBE64_PUBLISH_EXPORT_FAILED",
    env,
    maxBuffer: 16 * 1024 * 1024,
    read: [projectRoot],
    write: [...write, ...(workTree ? [workTree] : [])]
  });
}

async function setTimes(root, seconds) {
  for (const entry of await readdir(root, { withFileTypes: true })) {
    const file = path.join(root, entry.name);
    if (entry.isDirectory()) await setTimes(file, seconds);
    if (!entry.isSymbolicLink()) await utimes(file, seconds, seconds);
  }
  await utimes(root, seconds, seconds);
}

/**
 * A release builds from exactly one saved commit, never from a working tree.
 * This writes that commit's files into a fresh folder through a private Git index
 * (the repository's own index, HEAD and worktree are untouched) and gives every
 * file the commit's time, so builds that record file times are reproducible.
 *
 * `exclude` names top-level-relative paths (folders or files) left out of the
 * export, such as the project's Genesis and agent files for a package build.
 */
async function exportSavedCommit({ projectRoot, commit, directory, exclude = [] } = {}) {
  if (typeof projectRoot !== "string" || !path.isAbsolute(projectRoot)) {
    throw publishError("VIBE64_PUBLISH_EXPORT_ROOT_INVALID", "The project root must be an absolute path.");
  }
  if (!COMMIT_ID.test(commit || "")) throw publishError("VIBE64_PUBLISH_EXPORT_COMMIT_INVALID", "Export needs a full commit id.");
  if (typeof directory !== "string" || !path.isAbsolute(directory)) {
    throw publishError("VIBE64_PUBLISH_EXPORT_FOLDER_INVALID", "The export folder must be an absolute path.");
  }
  const existing = await stat(directory).catch(() => null);
  if (existing && (await readdir(directory)).length) {
    throw publishError("VIBE64_PUBLISH_EXPORT_FOLDER_NOT_EMPTY", "The export folder must be new or empty.");
  }
  await mkdir(directory, { recursive: true });
  const indexHome = await mkdtemp(path.join(os.tmpdir(), "vibe64-export-index-"));
  try {
    const env = { GIT_INDEX_FILE: path.join(indexHome, "index") };
    await git(projectRoot, ["read-tree", commit], env, { write: [indexHome] });
    if (exclude.length) {
      await git(projectRoot, ["rm", "--cached", "-r", "-q", "--ignore-unmatch", "--", ...exclude], env, {
        workTree: directory,
        write: [indexHome]
      });
    }
    // The export folder is the work tree, so a bare canonical repository exports too.
    await git(projectRoot, ["checkout-index", "--all", "--force", `--prefix=${directory}${path.sep}`], env, {
      workTree: directory,
      write: [indexHome]
    });
  } finally {
    await rm(indexHome, { recursive: true, force: true });
  }
  const commitTime = Number(await git(projectRoot, ["show", "-s", "--format=%ct", commit]));
  await setTimes(directory, commitTime);
  return { directory, commit, commitTime };
}

export { exportSavedCommit };
