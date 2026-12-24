function normalizeSourceRoot(value = "") {
  return String(value || "").trim().replace(/\/+$/u, "");
}

function safeDecodePath(value = "") {
  try {
    return decodeURIComponent(String(value || ""));
  } catch {
    return String(value || "");
  }
}

function stripFileUrl(value = "") {
  const text = String(value || "").trim();
  if (!text.startsWith("file://")) {
    return text;
  }
  try {
    return new URL(text).pathname;
  } catch {
    return text.replace(/^file:\/\//u, "");
  }
}

function splitLineSuffix(value = "") {
  const text = String(value || "").trim();
  const match = text.match(/^(.*?)(?::(\d+)(?:-\d+)?)(?::(\d+))?$/u);
  if (!match) {
    return {
      column: 0,
      line: 0,
      path: text
    };
  }
  return {
    column: Number(match[3] || 0) || 0,
    line: Number(match[2] || 0) || 0,
    path: match[1]
  };
}

// The source editor's one spelling of a project-relative path.
function normalizeSourceEditorPath(value = "") {
  return String(value || "").trim().replaceAll("\\", "/").replace(/^\.\/+/u, "");
}

// Distinct, sorted directory paths without trailing slashes.
function normalizeSourceEditorDirectoryPaths(value = []) {
  return [...new Set((Array.isArray(value) ? value : [])
    .map((directoryPath) => normalizeSourceEditorPath(directoryPath).replace(/\/+$/u, ""))
    .filter(Boolean))]
    .sort((left, right) => left.localeCompare(right));
}

// A path's segments resolved inside the source tree: "." stays, ".." goes up one. A path that climbs out of the tree,
// wherever its ".." stands, or that names only the root, names no file in it ("").
function pathInsideTree(segments = []) {
  const parts = [];
  for (const part of segments) {
    if (!part || part === ".") continue;
    if (part === "..") {
      if (!parts.length) return "";
      parts.pop();
    } else {
      parts.push(part);
    }
  }
  return parts.join("/");
}

function normalizeRelativeSourcePath(value = "") {
  const normalized = normalizeSourceEditorPath(value);
  if (normalized.startsWith("/") || /^[A-Za-z][A-Za-z0-9+.-]*:/u.test(normalized)) {
    return "";
  }
  return pathInsideTree(normalized.split("/"));
}

function sessionRelativeSourcePath(value = "") {
  const normalized = String(value || "")
    .trim()
    .replaceAll("\\", "/")
    .replace(/\/+/gu, "/");
  const match = normalized.match(/(?:^|\/)sessions\/active\/[^/]+\/(?:source|worktree)\/(.+)$/u);
  return match ? normalizeRelativeSourcePath(match[1]) : "";
}

function sourceEditorLinkTarget({
  href = "",
  sourceRoot = "",
  text = ""
} = {}) {
  const root = normalizeSourceRoot(sourceRoot);
  const candidate = safeDecodePath(stripFileUrl(href || text))
    .replace(/^<|>$/gu, "")
    .trim();
  if (!candidate || /^(https?:|mailto:|#)/iu.test(candidate)) {
    return null;
  }

  const withLocation = splitLineSuffix(candidate);
  const normalizedPath = withLocation.path.replace(/\/+$/u, "");
  if (root && (normalizedPath === root || normalizedPath.startsWith(`${root}/`))) {
    // The root itself, or a path that climbs out of it, names no file in the tree.
    const rootRelativePath = normalizeRelativeSourcePath(normalizedPath.slice(root.length + 1));
    return rootRelativePath
      ? {
          column: withLocation.column,
          line: withLocation.line,
          path: rootRelativePath
        }
      : null;
  }

  const sessionRelativePath = sessionRelativeSourcePath(withLocation.path);
  if (sessionRelativePath) {
    return {
      column: withLocation.column,
      line: withLocation.line,
      path: sessionRelativePath
    };
  }

  const relativePath = normalizeRelativeSourcePath(withLocation.path);
  if (!relativePath) {
    return null;
  }
  return {
    column: withLocation.column,
    line: withLocation.line,
    path: relativePath
  };
}

// The folders the coding agent knows by name; a link may start with one,
// written $NAME or ${NAME}, and the server says where it is.
const FILE_AREA_VARIABLE_PATH = /^\$(?:\{VIBE64_[A-Z0-9_]+\}|VIBE64_[A-Z0-9_]+)(?:\/|$)/u;

/**
 * The file a chat link names, for Files to find: a path relative to the
 * session's source (a session source path, of this session or an earlier one,
 * becomes one), an absolute path, or a path below a folder the coding agent
 * knows by name. Web addresses, other schemes and in-page anchors name no file.
 * An absolute path may still be a page of the app; the caller tells them apart.
 * @param {string} href
 * @returns {{ column: number, line: number, path: string } | null}
 */
function fileLinkTarget(href = "") {
  const candidate = safeDecodePath(stripFileUrl(href)).replace(/^<|>$/gu, "").trim();
  if (!candidate || candidate.startsWith("#") || candidate.startsWith("//") || /^[A-Za-z][A-Za-z0-9+.-]*:/u.test(candidate)) {
    return null;
  }
  const { column, line, path: linkedPath } = splitLineSuffix(candidate);
  const normalizedPath = linkedPath.replaceAll("\\", "/").replace(/(.)\/+$/u, "$1");
  const target = (path) => path ? { column, line, path } : null;
  if (FILE_AREA_VARIABLE_PATH.test(normalizedPath)) return target(normalizedPath);
  if (normalizedPath.startsWith("/")) return target(sessionRelativeSourcePath(normalizedPath) || normalizedPath.replace(/\/+/gu, "/"));
  return target(normalizeRelativeSourcePath(normalizedPath));
}

// A link inside a Markdown document names another file relative to that
// document, or to the source root when it starts with "/". It never leaves the
// source tree; external URLs, other schemes and in-page anchors return "".
function markdownDocumentLinkTarget(documentPath = "", href = "") {
  const [linkPath] = String(href || "").trim().split(/[?#]/u);
  if (!linkPath || /^[A-Za-z][A-Za-z0-9+.-]*:/u.test(linkPath)) {
    return "";
  }
  const base = linkPath.startsWith("/") ? [] : String(documentPath || "").split("/").slice(0, -1);
  return pathInsideTree([...base, ...safeDecodePath(linkPath).split("/")]);
}

function sourcePathReferenceAtLineColumn(lineText = "", column = 0) {
  return sourcePathReferencesInLine(lineText)
    .find((reference) => column >= reference.from && column <= reference.to) || null;
}

function sourcePathReferencesInLine(lineText = "") {
  const references = [];
  collectQuotedSourcePathReferences(lineText, references);
  collectUrlSourcePathReferences(lineText, references);
  return references;
}

function collectQuotedSourcePathReferences(lineText = "", references = []) {
  for (let index = 0; index < lineText.length; index += 1) {
    const quote = lineText[index];
    if (!["\"", "'", "`"].includes(quote)) {
      continue;
    }
    let cursor = index + 1;
    let value = "";
    while (cursor < lineText.length) {
      const character = lineText[cursor];
      if (character === "\\") {
        value += lineText[cursor + 1] || "";
        cursor += 2;
        continue;
      }
      if (character === quote) {
        const target = sourcePathReferenceTarget(value);
        if (target) {
          references.push({
            from: index + 1,
            target,
            to: cursor
          });
        }
        index = cursor;
        break;
      }
      value += character;
      cursor += 1;
    }
  }
}

function collectUrlSourcePathReferences(lineText = "", references = []) {
  const urlPattern = /url\(\s*([^"'`\s)]+)\s*\)/giu;
  for (const match of lineText.matchAll(urlPattern)) {
    const rawTarget = match[1] || "";
    const target = sourcePathReferenceTarget(rawTarget);
    if (!target) {
      continue;
    }
    const from = Number(match.index || 0) + match[0].indexOf(rawTarget);
    references.push({
      from,
      target,
      to: from + rawTarget.length
    });
  }
}

function sourcePathReferenceTarget(value = "") {
  const target = String(value || "").trim();
  if (!target || target.startsWith("//") || /^[a-z][a-z0-9+.-]*:/iu.test(target)) {
    return "";
  }
  if (target.startsWith("./") || target.startsWith("../") || target.startsWith("/")) {
    return target;
  }
  return "";
}

export {
  fileLinkTarget,
  markdownDocumentLinkTarget,
  normalizeSourceEditorDirectoryPaths,
  normalizeSourceEditorPath,
  sourceEditorLinkTarget,
  sourcePathReferenceAtLineColumn
};
