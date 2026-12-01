import { lstat, realpath } from "node:fs/promises";
import path from "node:path";
import { toText } from "@jskit-ai/kernel/shared/support/normalize";
import { sourceEditorError } from "./sourceEditorPaths.js";

// Which Files area a link names. A link in a chat, a document or an address
// names a file by its path: absolute, relative to the session's source, or
// below one of the folders the coding agent knows by name. The path is where
// the file really is once links are resolved, so a link that passes through a
// link into another Files area (a folder in Repo linking to Session Dropzone,
// the agent's spelling of a folder through a linked parent) opens in that area,
// and one that leads anywhere else opens nothing. Only names are translated
// here: the area then opens the file itself, with its own access rules and
// without following links (filesBeneath).

// The folders the coding agent knows by these names (agentCommandEnvironment.js).
const AREA_VARIABLES = Object.freeze({
  VIBE64_DROP_ZONE: "drop-zone",
  VIBE64_PROJECT_DROP_ZONE: "project-drop-zone",
  VIBE64_PROJECT_BACKUPS: "backups"
});
const VARIABLE_PATH = /^\$(?:\{([A-Z0-9_]+)\}|([A-Z0-9_]+))(?=\/|$)(.*)$/u;

function outsideFilesError(value) {
  const shown = path.posix.basename(toText(value).replace(/\/+$/u, "")) || toText(value);
  return sourceEditorError(
    `“${shown}” is not in this session's or this project's Files, so Vibe64 cannot open it.`,
    "vibe64_files_link_outside",
    {},
    404
  );
}

/**
 * The absolute path a link names, before links are resolved.
 * @param {string} value
 * @param {Record<string, string>} roots
 */
function linkPath(value, roots) {
  const text = toText(value);
  if (!text || text.includes("\0")) throw outsideFilesError(value);
  const variable = text.match(VARIABLE_PATH);
  if (variable) {
    const root = roots[AREA_VARIABLES[variable[1] || variable[2]]];
    if (!root) throw outsideFilesError(value);
    return path.join(root, variable[3]);
  }
  if (path.isAbsolute(text)) return path.resolve(text);
  // A relative link is relative to the session's source, as the agent writes it.
  if (!roots.repo) throw outsideFilesError(value);
  return path.resolve(roots.repo, text);
}

/**
 * Where a path really is: the deepest part of it that exists, with its links
 * resolved, then the names below that do not exist (yet). Anything that cannot
 * be looked up counts as not existing, so a place outside every area answers
 * the same whether it exists or not.
 * @param {string} absolutePath
 */
async function realLocation(absolutePath) {
  const missing = [];
  let current = absolutePath;
  for (;;) {
    try {
      return { realPath: path.join(await realpath(current), ...missing), missing: missing.length > 0 };
    } catch {
      const parent = path.dirname(current);
      if (parent === current) return { realPath: absolutePath, missing: true };
      missing.unshift(path.basename(current));
      current = parent;
    }
  }
}

function relativeInside(root, candidate) {
  const relative = path.relative(root, candidate);
  return relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative) ? null : relative;
}

/**
 * The Files area and path a link lands in, among `roots` (the areas this
 * caller may open), and whether it is a folder, a file or not there.
 * @param {{ roots: Record<string, string>, value: string }} input
 * @returns {Promise<{ ok: true, area: string, path: string, type: "directory" | "file" | "missing" }>}
 */
async function locateAreaLink({ roots, value }) {
  const target = await realLocation(linkPath(value, roots));
  let found = null;
  for (const [area, root] of Object.entries(roots)) {
    if (!root) continue;
    const { realPath: realRoot } = await realLocation(path.resolve(root));
    const relative = relativeInside(realRoot, target.realPath);
    // An area inside another (Session Dropzone in Session) owns its own files.
    if (relative !== null && (!found || realRoot.length > found.rootLength)) {
      found = { area, relative, rootLength: realRoot.length };
    }
  }
  if (!found) throw outsideFilesError(value);
  const entry = target.missing ? null : await lstat(target.realPath).catch(() => null);
  return {
    ok: true,
    area: found.area,
    path: found.relative.split(path.sep).join("/"),
    type: !entry ? "missing" : entry.isDirectory() ? "directory" : "file"
  };
}

export { AREA_VARIABLES, locateAreaLink };
