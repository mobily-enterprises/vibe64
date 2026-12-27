import path from "node:path";
import { normalizeText } from "@jskit-ai/kernel/shared/support/normalize";
import { vibe64Error } from "@local/vibe64-core/server/core";

const GIT_HISTORY_RECORD_FORMAT = "%H%x00%P%x00%an%x00%ae%x00%aI%x00%s";
const DEFAULT_CHANGE_FILE_LIMIT = 200;
const MAX_CHANGE_FILE_LIMIT = 500;
const DEFAULT_CHANGE_DIFF_LINE_LIMIT = 800;
const MAX_CHANGE_DIFF_LINE_LIMIT = 5000;

function parseGitHistoryRecords(value = "") {
  const fields = String(value || "").split("\0");
  const versions = [];
  for (let index = 0; index + 5 < fields.length; index += 6) {
    const commit = normalizeText(fields[index]);
    if (!commit) {
      continue;
    }
    const parents = normalizeText(fields[index + 1]).split(/\s+/u).filter(Boolean);
    versions.push({
      author: normalizeText(fields[index + 2]),
      authorEmail: normalizeText(fields[index + 3]),
      committedAt: normalizeText(fields[index + 4]),
      commit,
      isMerge: parents.length > 1,
      message: normalizeText(fields[index + 5]),
      parents,
      shortCommit: commit.slice(0, 8)
    });
  }
  return versions;
}

function boundedInteger(value, fallback, maximum) {
  const number = Number.parseInt(String(value ?? ""), 10);
  return Number.isSafeInteger(number) && number > 0
    ? Math.min(number, maximum)
    : fallback;
}

function parseGitNameStatusZ(value = "") {
  const fields = String(value || "").split("\0");
  const files = new Map();
  for (let index = 0; index < fields.length;) {
    const status = normalizeText(fields[index++]);
    if (!status) {
      continue;
    }
    const previousPath = /^[CR]/u.test(status) ? fields[index++] : "";
    const filePath = fields[index++];
    if (!filePath) {
      continue;
    }
    files.set(filePath, {
      path: filePath,
      ...(previousPath ? { previousPath } : {}),
      status: status.slice(0, 1)
    });
  }
  return files;
}

function numericStat(value = "") {
  const normalized = normalizeText(value);
  if (normalized === "-") {
    return null;
  }
  const number = Number.parseInt(normalized, 10);
  return Number.isSafeInteger(number) && number >= 0 ? number : 0;
}

function parseGitNumstatZ(value = "") {
  const fields = String(value || "").split("\0");
  const stats = new Map();
  for (let index = 0; index < fields.length;) {
    const record = fields[index++];
    if (!record) {
      continue;
    }
    const firstTab = record.indexOf("\t");
    const secondTab = record.indexOf("\t", firstTab + 1);
    const filePath = record.slice(secondTab + 1);
    const renamed = !filePath;
    if (renamed) {
      index += 1;
    }
    const targetPath = renamed ? fields[index++] : filePath;
    if (!targetPath) {
      continue;
    }
    stats.set(targetPath, {
      added: numericStat(record.slice(0, firstTab)),
      deleted: numericStat(record.slice(firstTab + 1, secondTab))
    });
  }
  return stats;
}

/**
 * `diff-tree -M --name-status -z` output as path-sorted file records, without line stats: cheap for every changed
 * file, so a list pages these and counts lines for the page alone (pageLineStatArgs, withLineStats).
 */
function changedFileNames(statusOutput = "") {
  return [...parseGitNameStatusZ(statusOutput).values()]
    .sort((left, right) => left.path.localeCompare(right.path));
}

/**
 * The Git arguments of the `--numstat` of a comparison that counts lines for exactly `files`, a page of its listing.
 * It names each file's path and the path it was renamed from, so Git pairs each rename as it did for the whole list.
 * They go after `--`, read literally (`--literal-pathspecs` before the command), so no name is read as a pattern. Line
 * counts read both versions of each file they cover, which for a version or session that changed thousands of files
 * would be every one of them.
 * @param {string[]} comparisonArgs the comparison's commits or trees, as its `--name-status` listing named them
 * @param {{ path: string, previousPath?: string }[]} files
 */
function pageLineStatArgs(comparisonArgs, files) {
  return [
    "--literal-pathspecs", "diff-tree", "--no-commit-id", "-r", "-M", "--numstat", "-z", ...comparisonArgs, "--",
    ...new Set(files.flatMap((file) => (file.previousPath ? [file.path, file.previousPath] : [file.path])))
  ];
}

/**
 * `files` with the line stats `diff-tree -M --numstat -z` output of the same comparison gives them.
 * @param {{ path: string }[]} files
 * @param {string} numstatOutput
 */
function withLineStats(files, numstatOutput = "") {
  const stats = parseGitNumstatZ(numstatOutput);
  return files.map((file) => ({ ...file, ...(stats.get(file.path) || { added: 0, deleted: 0 }) }));
}

function pageRecords(items, { offset = 0, limit, defaultLimit, maxLimit }) {
  const boundedLimit = boundedInteger(limit, defaultLimit, maxLimit);
  const boundedOffset = Math.max(0, Number.parseInt(String(offset ?? ""), 10) || 0);
  return {
    items: items.slice(boundedOffset, boundedOffset + boundedLimit),
    limit: boundedLimit,
    offset: boundedOffset,
    totalCount: items.length,
    truncated: boundedOffset + boundedLimit < items.length
  };
}

function boundedDiff(output, lineLimit) {
  const lines = String(output || "").replaceAll("\r\n", "\n").split("\n");
  const boundedLimit = boundedInteger(lineLimit, DEFAULT_CHANGE_DIFF_LINE_LIMIT, MAX_CHANGE_DIFF_LINE_LIMIT);
  return {
    diff: lines.slice(0, boundedLimit).join("\n"),
    lineLimit: boundedLimit,
    shownLines: Math.min(lines.length, boundedLimit),
    totalLines: lines.length,
    truncated: lines.length > boundedLimit
  };
}

function safeChangePath(value = "") {
  const filePath = String(value || "");
  if (
    !filePath ||
    filePath.includes("\0") ||
    path.posix.isAbsolute(filePath) ||
    path.posix.normalize(filePath) !== filePath ||
    filePath === ".." ||
    filePath.startsWith("../")
  ) {
    throw vibe64Error("Choose a changed project file.", "vibe64_session_change_path_invalid");
  }
  return filePath;
}

function exactFileDiffPathspecs(filePath) {
  // Literal pathspecs still include descendants; exclude those, not the entry itself.
  const escapedPath = filePath.replace(/[*?[\]\\]/gu, "\\$&");
  return [`:(literal)${filePath}`, `:(glob,exclude)${escapedPath}/**`];
}

export {
  DEFAULT_CHANGE_DIFF_LINE_LIMIT,
  DEFAULT_CHANGE_FILE_LIMIT,
  GIT_HISTORY_RECORD_FORMAT,
  MAX_CHANGE_FILE_LIMIT,
  boundedDiff,
  boundedInteger,
  changedFileNames,
  exactFileDiffPathspecs,
  pageLineStatArgs,
  pageRecords,
  parseGitHistoryRecords,
  parseGitNameStatusZ,
  safeChangePath,
  withLineStats
};
