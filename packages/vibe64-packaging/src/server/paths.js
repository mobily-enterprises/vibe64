import path from "node:path";

import { lstatBeneath, readFileBeneath } from "@local/vibe64-execution/server/filesBeneath";

// The saved source a release builds from holds whatever its commits hold, links
// among them, so a packer reads its files from inside it only (filesBeneath): a
// link that leads out of the project is refused, naming the path.
const PROJECT_FILES = Object.freeze({ area: "the project" });

/** The path of `file` below `root`, as filesBeneath takes it. */
function projectRelative(root, file) {
  return path.relative(root, file).split(path.sep).join("/");
}

/** The text of `file` inside the project at `root`, read by the rule above. */
function readProjectFile(root, file, options = {}) {
  return readFileBeneath(root, projectRelative(root, file), { ...PROJECT_FILES, ...options });
}

/**
 * Whether anything is at `file` inside the project at `root` (a link counts,
 * never followed); a path through a link out of the project is refused.
 */
async function projectEntryExists(root, file) {
  return Boolean(await lstatBeneath(root, projectRelative(root, file), PROJECT_FILES).catch((error) => {
    if (error?.code === "ENOENT" || error?.code === "ENOTDIR") return null;
    throw error;
  }));
}

/**
 * Whether `candidate` lies inside `root`; `allowRoot` says whether `root` itself
 * counts. A child named `..cache` is inside; `..` and `../x` are not.
 */
function pathWithin(root, candidate, { allowRoot }) {
  const relative = path.relative(root, candidate);
  if (relative === "") return allowRoot;
  return relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

export { pathWithin, projectEntryExists, readProjectFile };
