import crypto from "node:crypto";
import { lstat } from "node:fs/promises";
import path from "node:path";
import { commandFailureMessage } from "@local/vibe64-core/server/commandFailureDetail";
import { isMissingPathError } from "@local/vibe64-core/server/core";
import { vibe64SessionDebugError, vibe64SessionDebugLog } from "@local/vibe64-runtime/server/sessionDebugLog";
import { mkdirBeneath, openFileBeneath, readFileBeneath, statBeneath } from "@local/vibe64-execution/server/filesBeneath";
import { vibe64ErrorResponse, vibe64ServerFault } from "@local/vibe64-core/server/serverResponses";
import { runVibe64Command } from "@local/vibe64-execution/server";
import { writeSourceFileAtomic } from "@local/vibe64-project/server/projectEnvironmentFiles";
import { normalizePolicyPath, sourceEditorPathExcluded } from "./filePolicy.js";
import {
  VIBE64_SOURCE_EDITOR_FILE_CHANGED_EVENT,
  VIBE64_SOURCE_EDITOR_SYNC_ERROR_EVENT,
  VIBE64_SOURCE_EDITOR_SYNC_READY_EVENT
} from "@local/vibe64-core/server/sourceEditorRealtimeEvents";
import { sourceEditorLanguageForPath } from "./sourceEditorLanguage.js";
import {
  normalizeSourceEditorQuery,
  sourceEditorFileMatches,
  sourceEditorResultLimit,
  sourceEditorResultOffset
} from "./sourceFileMatches.js";
import {
  absoluteSourceEditorPath,
  normalizeSourceEditorRelativePath,
  SOURCE_EDITOR_FILES,
  sourceEditorError,
  sourceEditorPathStats
} from "./sourceEditorPaths.js";
import {
  directoryNode,
  sourceEditorDirectoryPage,
  sourceEditorFileRevealTree
} from "./sourceFileTree.js";
import { doNothing } from "@local/vibe64-core/shared/doNothing";
import { toText } from "@jskit-ai/kernel/shared/support/normalize";

/** @typedef {import("./types.js").SourceEditorExplanationStream} SourceEditorExplanationStream */

// Session source files: path policy, tree, file matching, search, resolution
// and read/create/save. The Files areas and integrations reuse these helpers.
const SOURCE_EDITOR_CONFLICT_CODE = "vibe64_source_editor_conflict";
// What the person reads for the server's own failure, and for a path that went away under the editor.
const SOURCE_EDITOR_FAILED = "Source editor operation failed.";
// What the person reads when the disk or the workspace's quota is full: a retry fails the same way until space is freed.
const SOURCE_EDITOR_NO_SPACE = "There is no space left to finish this. Free some space and try again.";
const SOURCE_EDITOR_NO_SPACE_CODE = "vibe64_source_editor_no_space";
const SOURCE_EDITOR_NO_SPACE_CODES = new Set(["ENOSPC", "EDQUOT"]);
const SOURCE_EDITOR_PATH_GONE = "That file or folder is no longer in the session's source. Refresh and try again.";

const SOURCE_EDITOR_SEARCH_RESULT_LIMIT = 120;

const SOURCE_EDITOR_SEARCH_TIMEOUT_MS = 6000;

const SOURCE_EDITOR_RESOLVE_EXTENSIONS = [
  ".js",
  ".jsx",
  ".ts",
  ".tsx",
  ".mjs",
  ".cjs",
  ".vue",
  ".json",
  ".css",
  ".scss",
  ".sass",
  ".less",
  ".html",
  ".md"
];

function streamSourceEditorFileChanges(context, file, stream, fileObserver) {
  const {
    emit,
    isClosed,
    onClose
  } = stream;
  if (
    typeof emit !== "function" ||
    typeof isClosed !== "function" ||
    typeof onClose !== "function"
  ) {
    throw new TypeError("Source file change streams require emit(), isClosed(), and onClose().");
  }
  if (isClosed()) {
    return Promise.resolve();
  }

  return new Promise((resolve) => {
    let finished = false;
    let unsubscribe = doNothing;
    const finish = () => {
      if (finished) {
        return;
      }
      finished = true;
      unsubscribe();
      resolve();
    };
    onClose(finish);
    unsubscribe = fileObserver.subscribe({
      relativePath: file.relativePath,
      sourceRoot: context.sourceRoot
    }, (event = {}) => {
      if (finished || isClosed()) {
        return;
      }
      const payload = {
        path: file.relativePath,
        sessionId: context.sessionId
      };
      switch (event.kind) {
        case "ready":
          emit(VIBE64_SOURCE_EDITOR_SYNC_READY_EVENT, payload);
          break;
        case "change":
          emit(VIBE64_SOURCE_EDITOR_FILE_CHANGED_EVENT, {
            ...payload,
            originId: "filesystem",
            updatedAt: toText(event.updatedAt) || new Date().toISOString()
          });
          break;
        case "error":
          try {
            emit(VIBE64_SOURCE_EDITOR_SYNC_ERROR_EVENT, {
              ...payload,
              error: toText(event.error) || "Source file observation failed.",
              fatal: false
            });
          } finally {
            finish();
          }
          break;
        case "closed":
          finish();
          break;
        default:
          break;
      }
    });
    if (finished) {
      unsubscribe();
    }
  });
}

async function downloadSessionFile(context, relativePath) {
  const file = await sourceEditorExistingFile(context, relativePath, { maxFileBytes: Infinity });
  const { handle } = await openFileBeneath(context.sourceRoot, file.relativePath, SOURCE_EDITOR_FILES);
  try {
    const stats = await handle.stat();
    if (!stats.isFile() || stats.dev !== file.stats.dev || stats.ino !== file.stats.ino) {
      throw sourceEditorError("The file changed while opening. Try downloading again.", "vibe64_source_editor_file_changed", {}, 409);
    }
    return { ok: true, fileHandle: handle, name: path.posix.basename(file.relativePath) };
  } catch (error) {
    await handle.close();
    throw error;
  }
}

/**
 * @param {() => Promise<unknown>} operation
 * @param {{ pathGone?: string }} [options] What the person reads for a path that went away: the session's source by
 *   default, a Files area's own words for its operations.
 */
async function runSourceEditorOperation(operation, { pathGone = SOURCE_EDITOR_PATH_GONE } = {}) {
  try {
    return await operation();
  } catch (error) {
    return sourceEditorErrorResponse(error, { pathGone });
  }
}

/**
 * @param {() => Promise<unknown>} operation
 * @param {SourceEditorExplanationStream} stream
 */
async function streamSourceEditorOperation(operation, { emit }) {
  try {
    await operation();
  } catch (error) {
    emit({
      ...sourceEditorErrorResponse(error),
      type: "source-explanation.error"
    });
  }
}

/**
 * The refusal a source editor failure is answered with, as a response or a stream's error event, which cannot leave it
 * to the framework's 500: a refusal keeps its words, and its own status or 400; a path that is gone (ENOENT, ENOTDIR) is
 * a 404 in `pathGone`'s words; a full disk (ENOSPC, EDQUOT) is a 409 that says to free space; the server's own fault
 * (vibe64ServerFault: a read the disk refused, a crash) is logged and answered 500 in the editor's words, since its
 * message may name the host's paths.
 * @param {unknown} error
 * @param {{ pathGone?: string }} [options]
 */
function sourceEditorErrorResponse(error, { pathGone = SOURCE_EDITOR_PATH_GONE } = {}) {
  const failure = /** @type {any} */ (error);
  const refusal = isMissingPathError(failure)
    ? sourceEditorError(pathGone, "vibe64_source_editor_path_missing", {}, 404)
    : SOURCE_EDITOR_NO_SPACE_CODES.has(failure?.code) ? sourceEditorNoSpace(failure)
      : vibe64ServerFault(failure) ? sourceEditorFault(failure) : failure;
  return {
    ...vibe64ErrorResponse(refusal, {
      fallbackCode: "vibe64_source_editor_failed",
      fallbackMessage: SOURCE_EDITOR_FAILED
    }),
    statusCode: refusal.statusCode || 400,
    ...(refusal.fieldErrors ? { fieldErrors: refusal.fieldErrors } : {})
  };
}

/** The server's own failure, logged with its words, as the 500 the person reads in the editor's. @param {unknown} error */
function sourceEditorFault(error) {
  vibe64SessionDebugLog("server.sourceEditor.fault", { error: vibe64SessionDebugError(error) }, { level: "warn" });
  return sourceEditorError(SOURCE_EDITOR_FAILED, "vibe64_source_editor_failed", {}, 500);
}

/** A full disk or an exhausted quota (ENOSPC, EDQUOT), logged with its words, as the refusal that says what to do. @param {unknown} error */
function sourceEditorNoSpace(error) {
  vibe64SessionDebugLog("server.sourceEditor.noSpace", { error: vibe64SessionDebugError(error) }, { level: "warn" });
  return sourceEditorError(SOURCE_EDITOR_NO_SPACE, SOURCE_EDITOR_NO_SPACE_CODE, {}, 409);
}

function publicSourceEditorPolicy(policy = {}) {
  return {
    exclude: Array.isArray(policy.exclude) ? policy.exclude : [],
    maxFileBytes: policy.maxFileBytes,
    maxTreeDepth: policy.maxTreeDepth,
    maxTreeEntries: policy.maxTreeEntries
  };
}

function sourceEditorPolicyExcludeGlobs(policy = {}) {
  const globs = [];
  const seen = new Set();
  function add(pattern = "") {
    const normalized = normalizePolicyPath(pattern);
    if (!normalized || seen.has(normalized)) {
      return;
    }
    seen.add(normalized);
    globs.push("--glob", `!${normalized}`);
  }

  for (const pattern of Array.isArray(policy.exclude) ? policy.exclude : []) {
    const normalized = normalizePolicyPath(pattern);
    if (!normalized) {
      continue;
    }
    add(normalized);
    if (!normalized.includes("/")) {
      add(`**/${normalized}`);
      add(`**/${normalized}/**`);
    } else if (!normalized.endsWith("/**")) {
      add(`${normalized}/**`);
    }
  }
  return globs;
}

function sourceEditorRipgrepBaseArgs(policy = {}) {
  return [
    "--hidden",
    "--no-ignore",
    "--no-messages",
    "--sort",
    "path",
    ...sourceEditorPolicyExcludeGlobs(policy)
  ];
}

async function sourceEditorFilePaths(context = {}) {
  const paths = [];
  const ripgrepRun = await runRipgrepLines([
    "--files",
    ...sourceEditorRipgrepBaseArgs(context.policy)
  ], {
    cwd: context.sourceRoot,
    onLine(line = "") {
      const relativePath = normalizePolicyPath(line);
      if (
        !relativePath ||
        sourceEditorPathExcluded(context.policy, relativePath)
      ) {
        return true;
      }
      paths.push(relativePath);
      return true;
    }
  });
  return { paths, truncated: ripgrepRun.truncated || ripgrepRun.timedOut };
}

function normalizeSourceEditorImportTarget(value = "") {
  const target = toText(value)
    .replaceAll("\\", "/")
    .split(/[?#]/u)[0]
    .trim();
  if (!target || target.startsWith("//") || /^[A-Za-z][A-Za-z0-9+.-]*:/u.test(target)) {
    return "";
  }
  if (target.startsWith("./") || target.startsWith("../") || target.startsWith("/")) {
    return target;
  }
  return "";
}

function resolveSourceEditorTargetPath(fromPath = "", target = "") {
  const fromRelativePath = normalizeSourceEditorRelativePath(fromPath);
  const normalizedTarget = normalizeSourceEditorImportTarget(target);
  if (!fromRelativePath || !normalizedTarget) {
    return "";
  }
  const baseDirectory = path.posix.dirname(fromRelativePath);
  const joined = normalizedTarget.startsWith("/")
    ? normalizedTarget.slice(1)
    : path.posix.join(baseDirectory === "." ? "" : baseDirectory, normalizedTarget);
  return normalizeSourceEditorRelativePath(joined);
}

function sourceEditorResolveCandidates(relativePath = "") {
  const normalizedPath = normalizeSourceEditorRelativePath(relativePath);
  if (!normalizedPath) {
    return [];
  }
  const extension = path.posix.extname(normalizedPath);
  const candidates = [normalizedPath];
  if (!extension) {
    candidates.push(...SOURCE_EDITOR_RESOLVE_EXTENSIONS.map((suffix) => `${normalizedPath}${suffix}`));
  }
  const directoryPath = normalizedPath.replace(/\/+$/u, "");
  candidates.push(...SOURCE_EDITOR_RESOLVE_EXTENSIONS.map((suffix) => `${directoryPath}/index${suffix}`));
  return [...new Set(candidates)];
}

async function sourceEditorResolvableFile(context = {}, relativePath = "") {
  if (sourceEditorPathExcluded(context.policy, relativePath)) {
    return null;
  }
  let stats = null;
  try {
    stats = await sourceEditorPathStats(context.sourceRoot, relativePath);
  } catch (error) {
    if (isMissingPathError(error) || error?.code === "vibe64_source_editor_symlink") {
      return null;
    }
    throw error;
  }
  if (stats.isFile()) {
    return {
      language: sourceEditorLanguageForPath(relativePath),
      path: relativePath
    };
  }
  return null;
}

async function resolveSourceEditorPath(context = {}, input = {}) {
  let basePath = "";
  try {
    basePath = resolveSourceEditorTargetPath(input.fromPath, input.target);
  } catch {
    return {
      resolved: false,
      target: toText(input.target)
    };
  }
  if (!basePath) {
    return {
      resolved: false,
      target: toText(input.target)
    };
  }
  for (const candidatePath of sourceEditorResolveCandidates(basePath)) {
    const file = await sourceEditorResolvableFile(context, candidatePath);
    if (file) {
      return {
        file,
        path: file.path,
        resolved: true,
        target: toText(input.target)
      };
    }
  }
  return {
    resolved: false,
    target: toText(input.target)
  };
}

async function runRipgrepLines(args = [], options = {}) {
  const {
    cwd = "",
    onLine = () => true,
    timeoutMs = SOURCE_EDITOR_SEARCH_TIMEOUT_MS
  } = options;
  const result = await runVibe64Command({
    actor: "app",
    allowedRoots: [
      cwd
    ],
    args,
    command: "rg",
    cwd,
    mode: "capture",
    purpose: "source-editor",
    runtimes: ["ripgrep"],
    timeout: timeoutMs
  });

  const output = String(result.stdout || "");
  let stopped = false;
  const lines = output.split("\n");
  for (let index = 0; index < lines.length; index += 1) {
    const rawLine = lines[index];
    if (index === lines.length - 1 && rawLine === "") {
      continue;
    }
    const line = rawLine.replace(/\r$/u, "");
    if (onLine(line) === false) {
      stopped = true;
      break;
    }
  }

  const failure = stopped ? null : ripgrepListingFailure(result);
  if (failure) throw failure;
  return {
    timedOut: result.timedOut === true,
    truncated: stopped || result.timedOut === true
  };
}

// A command that never started, as its runner reports it here (its error) or in a managed runner (its stderr).
const SPAWN_FAILURE = /\bspawn \S+ E[A-Z]+\b/u;
// rg's own start failing: rg is not on the host.
const RIPGREP_MISSING = /\bspawn (?:\S*\/)?rg ENOENT\b/u;
// rg's line for a path it could not read ("rg: ./gone.js: No such file or directory (os error 2)"), which
// --no-messages keeps off stderr.
const RIPGREP_PATH_ERROR = /^rg: .+ \(os error \d+\)$/u;

/**
 * Whether rg ran to its own end: it started, no signal stopped it, and its stderr holds nothing but its lines for
 * paths it could not read (a run its runner refused says why there).
 * @param {Awaited<ReturnType<typeof runVibe64Command>>} result
 */
function ripgrepRanToItsEnd(result) {
  const stderr = String(result.stderr || "");
  if (result.signal || SPAWN_FAILURE.test(`${result.error}\n${stderr}`)) return false;
  return stderr.split("\n").every((line) => !line.trim() || RIPGREP_PATH_ERROR.test(line.trim()));
}

/**
 * The error a finished rg listing fails with, or null when what it listed is the answer.
 * @param {Awaited<ReturnType<typeof runVibe64Command>>} result
 */
function ripgrepListingFailure(result) {
  // Exit 1 lists no file. Exit 2 says some path could not be read (a folder
  // another identity keeps to itself, a file removed mid-walk), whether or not
  // anything was listed: what was read is the listing, as the editor could not
  // open the rest either.
  if (result.ok || result.timedOut || ([1, 2].includes(result.exitCode) && ripgrepRanToItsEnd(result))) {
    return null;
  }

  // The listing on stdout is never read as an error: a path named like one
  // is not a missing ripgrep, and a failure never echoes the source's names.
  if (RIPGREP_MISSING.test(`${result.error}\n${result.stderr}`)) {
    return sourceEditorError("Source search requires ripgrep (rg) on the Vibe64 host.", "vibe64_source_editor_rg_missing", {}, 500);
  }
  // A search stopped by a signal says so before what it printed; its listing on stdout is left out, as above.
  return sourceEditorError(
    commandFailureMessage("Source search failed.", { ...result, stdout: "" }),
    "vibe64_source_editor_rg_failed",
    { exitCode: result.exitCode },
    500
  );
}

function normalizeNewSourceEditorFilePath(value = "") {
  const raw = toText(value).replaceAll("\\", "/");
  if (/\/$/u.test(raw)) {
    throw sourceEditorError("Choose a file path, not a directory path.", "vibe64_invalid_source_editor_file_path");
  }
  if (raw.split("/").some((segment) => segment === "." || segment === "..")) {
    throw sourceEditorError(
      "New source file paths cannot include current- or parent-directory segments.",
      "vibe64_invalid_source_editor_path_segment"
    );
  }
  const relativePath = normalizeSourceEditorRelativePath(raw);
  if (!relativePath || relativePath.endsWith("/")) {
    throw sourceEditorError("Choose a file path before creating a file.", "vibe64_invalid_source_editor_new_path");
  }
  const basename = path.posix.basename(relativePath);
  if (!basename || basename === "." || basename === "..") {
    throw sourceEditorError("Choose a valid file name before creating a file.", "vibe64_invalid_source_editor_file_name", {
      path: relativePath
    });
  }
  return relativePath;
}

async function ensureSourceEditorParentDirectory(context = {}, parentRelativePath = "") {
  const parentPath = normalizePolicyPath(parentRelativePath);
  if (parentPath && sourceEditorPathExcluded(context.policy, parentPath)) {
    throw sourceEditorError("The selected directory is excluded from source editing.", "vibe64_source_editor_directory_excluded", {
      path: parentPath
    }, 403);
  }
  let currentPath = path.resolve(context.sourceRoot);
  let below = "";
  for (const segment of parentPath.split("/").filter(Boolean)) {
    currentPath = absoluteSourceEditorPath(currentPath, segment);
    below = below ? `${below}/${segment}` : segment;
    try {
      const stats = await lstat(currentPath);
      if (stats.isSymbolicLink()) {
        throw sourceEditorError("Source editor does not write through symbolic links.", "vibe64_source_editor_symlink_write", {
          path: parentPath
        }, 403);
      }
      if (!stats.isDirectory()) {
        throw sourceEditorError("Choose a source directory.", "vibe64_invalid_source_editor_directory", {
          path: parentPath
        });
      }
    } catch (error) {
      if (!isMissingPathError(error)) {
        throw error;
      }
      // Made inside the folder already checked, held open: one swapped for a link meanwhile refuses it.
      await mkdirBeneath(context.sourceRoot, below, SOURCE_EDITOR_FILES);
      const stats = await lstat(currentPath);
      if (!stats.isDirectory() || stats.isSymbolicLink()) {
        throw sourceEditorError("Choose a source directory.", "vibe64_invalid_source_editor_directory", {
          path: parentPath
        });
      }
    }
  }
  return currentPath;
}

async function createSourceEditorFile(context = {}, input = {}) {
  const relativePath = normalizeNewSourceEditorFilePath(input.path);
  const content = Buffer.from(String(input.text ?? ""), "utf8");
  if (content.byteLength > context.policy.maxFileBytes) {
    throw sourceEditorError("The new file is too large for the source editor.", "vibe64_source_editor_file_too_large", {}, 413, {
      messageCode: "vibe64_source_editor_new_file_too_large"
    });
  }
  assertTextBuffer(content, relativePath);
  if (sourceEditorPathExcluded(context.policy, relativePath)) {
    throw sourceEditorError("The selected file is excluded from source editing.", "vibe64_source_editor_file_excluded", {
      path: relativePath
    }, 403);
  }

  const absolutePath = absoluteSourceEditorPath(context.sourceRoot, relativePath);
  await ensureSourceEditorParentDirectory(context, path.posix.dirname(relativePath) === "."
    ? ""
    : path.posix.dirname(relativePath));
  try {
    await writeSourceFileAtomic(context.sourceRoot, absolutePath, content, { ...SOURCE_EDITOR_FILES, exclusive: true });
  } catch (error) {
    if (error?.code === "EEXIST") {
      throw sourceEditorError("A source file already exists at that path.", "vibe64_source_editor_file_exists", {
        path: relativePath
      }, 409);
    }
    throw error;
  }
  const { buffer: savedBuffer, stats: savedStats } = await readSourceEditorBytes(context, relativePath).catch((error) => {
    if (error?.code !== "vibe64_invalid_source_editor_not_file" && error?.code !== "vibe64_path_link") throw error;
    throw sourceEditorError("Source editor created path is not a regular file.", "vibe64_invalid_source_editor_created_path", {
      path: relativePath
    });
  });
  return sourceEditorFilePayload(relativePath, savedBuffer, savedStats);
}

async function sourceEditorExistingFile(context = {}, relativePathValue = "", options = {}) {
  const {
    maxFileBytes = context.policy.maxFileBytes
  } = options;
  const relativePath = normalizeSourceEditorRelativePath(relativePathValue);
  if (!relativePath) {
    throw sourceEditorError("Choose a file before editing.", "vibe64_invalid_source_editor_edit_path");
  }
  if (sourceEditorPathExcluded(context.policy, relativePath)) {
    throw sourceEditorError("The selected file is excluded from source editing.", "vibe64_source_editor_file_excluded", {
      path: relativePath
    }, 403);
  }

  const absolutePath = absoluteSourceEditorPath(context.sourceRoot, relativePath);
  const stats = await sourceEditorPathStats(context.sourceRoot, relativePath);
  if (!stats.isFile()) {
    throw sourceEditorError("Choose a source file, not a directory.", "vibe64_invalid_source_editor_not_file", {
      path: relativePath
    });
  }
  if (stats.size > maxFileBytes) {
    throw sourceEditorError("The selected file is too large for the source editor.", "vibe64_source_editor_file_too_large", {
      maxFileBytes: context.policy.maxFileBytes,
      path: relativePath,
      size: stats.size
    }, 413, {
      messageCode: "vibe64_source_editor_selected_file_too_large"
    });
  }
  return {
    absolutePath,
    relativePath,
    stats
  };
}

function sourceEditorFileTooLarge(context, relativePath, size) {
  return sourceEditorError("The selected file is too large for the source editor.", "vibe64_source_editor_file_too_large", {
    maxFileBytes: context.policy.maxFileBytes,
    path: relativePath,
    size
  }, 413, {
    messageCode: "vibe64_source_editor_selected_file_too_large"
  });
}

/**
 * The bytes of a checked source file, read through its folders held open and
 * never through a link (SOURCE_EDITOR_FILES), with what it is as it was read.
 * The session can write the file: one grown past the editor's limit after its
 * size was taken is refused, read no further than one byte past the limit
 * (24 Dec 2026, security pass: the read went to the file's end).
 */
async function readSourceEditorBytes(context = {}, relativePath = "") {
  const notFile = () => sourceEditorError("Choose a source file, not a directory.", "vibe64_invalid_source_editor_not_file", {
    path: relativePath
  });
  const stats = await statBeneath(context.sourceRoot, relativePath, SOURCE_EDITOR_FILES);
  if (!stats.isFile()) throw notFile();
  if (stats.size > context.policy.maxFileBytes) throw sourceEditorFileTooLarge(context, relativePath, stats.size);
  try {
    const buffer = await readFileBeneath(context.sourceRoot, relativePath, {
      ...SOURCE_EDITOR_FILES,
      maxBytes: context.policy.maxFileBytes
    });
    return { buffer, stats };
  } catch (error) {
    if (error?.code === "EFBIG") throw sourceEditorFileTooLarge(context, relativePath, error.size);
    if (error?.code === "EISDIR") throw notFile();
    throw error;
  }
}

async function readSourceEditorFile(context = {}, relativePathValue = "") {
  const file = await sourceEditorExistingFile(context, relativePathValue);
  const { buffer, stats } = await readSourceEditorBytes(context, file.relativePath);
  assertTextBuffer(buffer, file.relativePath);
  return sourceEditorFilePayload(file.relativePath, buffer, stats);
}

async function saveSourceEditorFile(context = {}, input = {}) {
  const file = await sourceEditorExistingFile(context, input.path);
  const { buffer: currentBuffer } = await readSourceEditorBytes(context, file.relativePath);
  assertTextBuffer(currentBuffer, file.relativePath);
  const currentHash = sourceEditorHash(currentBuffer);
  const baseHash = toText(input.baseHash);
  if (baseHash && baseHash !== currentHash) {
    throw sourceEditorError("This file changed on disk. Reload it before saving.", SOURCE_EDITOR_CONFLICT_CODE, {
      currentHash,
      path: file.relativePath
    }, 409);
  }

  const nextText = String(input.text ?? "");
  const nextBuffer = Buffer.from(nextText, "utf8");
  if (nextBuffer.byteLength > context.policy.maxFileBytes) {
    throw sourceEditorError("The edited file is too large for the source editor.", "vibe64_source_editor_file_too_large", {
      maxFileBytes: context.policy.maxFileBytes,
      path: file.relativePath,
      size: nextBuffer.byteLength
    }, 413, {
      messageCode: "vibe64_source_editor_edited_file_too_large"
    });
  }
  assertTextBuffer(nextBuffer, file.relativePath);
  await writeSourceFileAtomic(context.sourceRoot, file.absolutePath, nextBuffer, {
    ...SOURCE_EDITOR_FILES,
    fileMode: file.stats.mode & 0o777
  });
  const { buffer: savedBuffer, stats: savedStats } = await readSourceEditorBytes(context, file.relativePath);
  return sourceEditorFilePayload(file.relativePath, savedBuffer, savedStats, {
    text: undefined
  });
}

function sourceEditorFileChange(context = {}, input = {}, file = {}) {
  return {
    hash: toText(file.hash),
    mtimeMs: file.mtimeMs,
    originId: toText(input.originId),
    path: normalizeSourceEditorRelativePath(file.path || input.path),
    projectSlug: toText(input.projectSlug),
    sessionId: toText(context.sessionId || input.sessionId),
    size: file.size,
    updatedAt: new Date().toISOString()
  };
}

function assertTextBuffer(buffer, relativePath = "") {
  if (buffer.includes(0)) {
    throw sourceEditorError("The selected file appears to be binary.", "vibe64_source_editor_binary_file", {
      path: relativePath
    }, 415, {
      messageCode: "vibe64_source_editor_selected_file_binary"
    });
  }
}

function sourceEditorTempRoot(temporaryRoot = "", sessionId = "") {
  const root = toText(temporaryRoot);
  if (!path.isAbsolute(root)) {
    throw sourceEditorError("Source editor requires an absolute runtime temp root.", "vibe64_source_editor_temp_root_missing", {}, 500);
  }
  const sessionKey = crypto.createHash("sha256")
    .update(toText(sessionId))
    .digest("hex")
    .slice(0, 24);
  return path.join(root, "vibe64-source-editor", sessionKey);
}

function sourceEditorHash(buffer) {
  return crypto.createHash("sha256").update(buffer).digest("hex");
}

function sourceEditorFilePayload(relativePath, buffer, stats, overrides = {}) {
  return {
    hash: sourceEditorHash(buffer),
    language: sourceEditorLanguageForPath(relativePath),
    mtimeMs: stats.mtimeMs,
    path: relativePath,
    size: buffer.byteLength,
    text: buffer.toString("utf8"),
    ...overrides
  };
}

const __testables = Object.freeze({ ripgrepListingFailure });

export {
  __testables,
  SOURCE_EDITOR_CONFLICT_CODE,
  SOURCE_EDITOR_SEARCH_RESULT_LIMIT,
  absoluteSourceEditorPath,
  createSourceEditorFile,
  directoryNode,
  downloadSessionFile,
  ensureSourceEditorParentDirectory,
  normalizeNewSourceEditorFilePath,
  normalizeSourceEditorQuery,
  normalizeSourceEditorRelativePath,
  publicSourceEditorPolicy,
  readSourceEditorFile,
  resolveSourceEditorPath,
  runSourceEditorOperation,
  saveSourceEditorFile,
  sourceEditorDirectoryPage,
  sourceEditorError,
  sourceEditorErrorResponse,
  sourceEditorExistingFile,
  sourceEditorFileChange,
  sourceEditorFileMatches,
  sourceEditorFilePaths,
  sourceEditorFileRevealTree,
  sourceEditorHash,
  sourceEditorLanguageForPath,
  sourceEditorPathStats,
  sourceEditorResultLimit,
  sourceEditorResultOffset,
  sourceEditorTempRoot,
  streamSourceEditorFileChanges,
  streamSourceEditorOperation
};
