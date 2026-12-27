import crypto from "node:crypto";
import {
  chmod,
  mkdir,
  open,
  readdir,
  readFile,
  rename
} from "node:fs/promises";
import { constants as fsConstants } from "node:fs";
import path from "node:path";
import { AppError } from "@jskit-ai/kernel/server/runtime";

import {
  sessionSourcePath
} from "@local/vibe64-core/server/sessionSourcePath";
import { openedFileWithin } from "./openedFileWithin.js";
import { writeJsonFileAtomic } from "@local/vibe64-core/server/atomicFile";
import { createKeyedQueue } from "@local/vibe64-core/server/keyedOperations";
import { pathInside } from "@local/vibe64-core/server/core";
import { removeTree } from "@local/vibe64-execution/server/removeTree";

const OUTPUT_RESULTS_DIRECTORY = "output-results";
const OUTPUT_RESULTS_INDEX = "index.json";
const OUTPUT_RESULT_MAX_BYTES = 256 * 1024 * 1024;
const OUTPUT_RUN_MAX_BYTES = 512 * 1024 * 1024;
// A session keeps its newest runs within both bounds; each new snapshot drops
// older runs and their files. The newest run is always kept, so one run can use
// its full OUTPUT_RUN_MAX_BYTES.
const OUTPUT_RESULTS_RETAINED_RUNS = 20;
const OUTPUT_RESULTS_RETAINED_MAX_BYTES = 2 * 1024 * 1024 * 1024;
const COPY_BUFFER_BYTES = 64 * 1024;
const RESULT_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;
const STORAGE_NAME_PATTERN = /^[0-9a-f-]{36}\.blob$/u;
const snapshotQueue = createKeyedQueue();

function outputResultError(code, message, statusCode = 409) {
  return new AppError(statusCode, message, { code });
}

const MEGABYTE = 1024 * 1024;
const DEFAULT_DOWNLOAD_LABEL = "A declared download";

/**
 * How a refusal names the declared download it is about, so a target that declares several says which to fix.
 * @param {{ name?: string, path?: string }} declaration
 */
function downloadLabel(declaration = {}) {
  const name = String(declaration.name || "").trim();
  const declaredPath = String(declaration.path || "").trim();
  if (name && declaredPath && name !== declaredPath) return `The declared download "${name}" (${declaredPath})`;
  const only = name || declaredPath;
  return only ? `The declared download "${only}"` : DEFAULT_DOWNLOAD_LABEL;
}

/**
 * The refusal of a declared download of `size` bytes after `runBytes` of its run's earlier downloads, or null: each
 * download has its own limit, and the run's downloads together have theirs.
 * @param {number} size
 * @param {number} runBytes
 * @param {string} label the declared download the refusal is about
 */
function downloadSizeRefusal(size, runBytes = 0, label = DEFAULT_DOWNLOAD_LABEL) {
  if (size > OUTPUT_RESULT_MAX_BYTES) {
    return outputResultError(
      "vibe64_output_result_too_large",
      `${label} exceeds the ${OUTPUT_RESULT_MAX_BYTES / MEGABYTE} MB result limit.`
    );
  }
  if (runBytes + size > OUTPUT_RUN_MAX_BYTES) {
    return outputResultError(
      "vibe64_output_result_too_large",
      `${label} takes this run's declared downloads past their ${OUTPUT_RUN_MAX_BYTES / MEGABYTE} MB total limit.`
    );
  }
  return null;
}

function canonicalDeclaredPath(value = "") {
  const declaredPath = String(value || "").trim();
  return Boolean(declaredPath) &&
    declaredPath !== "." &&
    !declaredPath.includes("\\") &&
    !path.posix.isAbsolute(declaredPath) &&
    path.posix.normalize(declaredPath) === declaredPath &&
    !declaredPath.split("/").some((part) => !part || part === "..");
}

function outputResultsRoot(session) {
  const sessionRoot = String(session?.sessionRoot || "").trim();
  if (!sessionRoot || !path.isAbsolute(sessionRoot)) {
    throw outputResultError(
      "vibe64_output_results_session_root_unavailable",
      "The session output-result store is unavailable."
    );
  }
  return path.join(sessionRoot, OUTPUT_RESULTS_DIRECTORY);
}

function outputResultsIndexPath(root = "") {
  return path.join(root, OUTPUT_RESULTS_INDEX);
}

function emptyIndex() {
  return {
    schemaVersion: 1,
    runs: []
  };
}

function validIndex(value = {}) {
  return value &&
    typeof value === "object" &&
    !Array.isArray(value) &&
    value.schemaVersion === 1 &&
    Array.isArray(value.runs);
}

async function readOutputResultsIndex(root = "") {
  try {
    const parsed = JSON.parse(await readFile(outputResultsIndexPath(root), "utf8"));
    if (!validIndex(parsed)) {
      throw new Error("invalid output-result index");
    }
    return parsed;
  } catch (error) {
    if (error?.code === "ENOENT") {
      return emptyIndex();
    }
    throw outputResultError(
      "vibe64_output_results_index_invalid",
      "The session output-result index is invalid."
    );
  }
}

async function writeOutputResultsIndex(root = "", index = {}) {
  await writeJsonFileAtomic(outputResultsIndexPath(root), index, { directoryMode: 0o700, fileMode: 0o600 });
}

function sameFileSnapshot(before, after) {
  return before.dev === after.dev &&
    before.ino === after.ino &&
    before.nlink === after.nlink &&
    before.size === after.size &&
    before.mtimeNs === after.mtimeNs &&
    before.ctimeNs === after.ctimeNs;
}

async function writeAll(fileHandle, buffer, length, position) {
  let written = 0;
  while (written < length) {
    const result = await fileHandle.write(buffer, written, length - written, position + written);
    if (!Number.isInteger(result.bytesWritten) || result.bytesWritten < 1) {
      throw new Error("Output-result snapshot write made no progress.");
    }
    written += result.bytesWritten;
  }
}

async function snapshotRegularFile(sourcePath = "", destinationPath = "", options = {}) {
  const {
    label = DEFAULT_DOWNLOAD_LABEL,
    runBytes = 0,
    sourceRoot = ""
  } = options;
  const sourceFlags = fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | (fsConstants.O_CLOEXEC || 0);
  const destinationFlags = fsConstants.O_WRONLY |
    fsConstants.O_CREAT |
    fsConstants.O_EXCL |
    fsConstants.O_NOFOLLOW |
    (fsConstants.O_CLOEXEC || 0);
  let source = null;
  let destination = null;
  try {
    source = await open(sourcePath, sourceFlags);
    const before = await source.stat({ bigint: true });
    if (!before.isFile() || before.nlink !== 1n) {
      throw outputResultError(
        "vibe64_output_result_not_regular_file",
        `${label} must be one ordinary, non-linked file.`
      );
    }
    const tooLarge = downloadSizeRefusal(Number(before.size), runBytes, label);
    if (tooLarge) {
      throw tooLarge;
    }
    if (!await openedFileWithin(source, sourcePath, (openedPath) => pathInside(sourceRoot, openedPath))) {
      throw outputResultError(
        "vibe64_output_result_outside_source",
        `${label} resolved outside the session source.`
      );
    }
    destination = await open(destinationPath, destinationFlags, 0o600);
    const hash = crypto.createHash("sha256");
    const buffer = Buffer.allocUnsafe(COPY_BUFFER_BYTES);
    let position = 0;
    while (true) {
      const { bytesRead } = await source.read(buffer, 0, buffer.length, position);
      if (bytesRead === 0) {
        break;
      }
      position += bytesRead;
      const grown = downloadSizeRefusal(position, runBytes, label);
      if (grown) {
        throw grown;
      }
      hash.update(buffer.subarray(0, bytesRead));
      await writeAll(destination, buffer, bytesRead, position - bytesRead);
    }
    await destination.sync();
    const after = await source.stat({ bigint: true });
    if (!sameFileSnapshot(before, after) || BigInt(position) !== before.size) {
      throw outputResultError(
        "vibe64_output_result_changed",
        `${label} changed while Vibe64 was snapshotting it. Run the output again.`
      );
    }
    return {
      sha256: hash.digest("hex"),
      size: position
    };
  } catch (error) {
    if (["ELOOP", "ENOENT", "ENOTDIR"].includes(error?.code)) {
      throw outputResultError(
        "vibe64_output_result_missing",
        `${label} is missing or is a symbolic link.`
      );
    }
    throw error;
  } finally {
    await destination?.close().catch(() => null);
    await source?.close().catch(() => null);
  }
}

function publicOutputResult(result = {}) {
  return {
    createdAt: String(result.createdAt || ""),
    downloadId: String(result.downloadId || ""),
    id: String(result.id || ""),
    mediaType: String(result.mediaType || "application/octet-stream"),
    name: String(result.name || "download"),
    sha256: String(result.sha256 || ""),
    size: Number(result.size || 0)
  };
}

function publicOutputRun(run = {}) {
  return {
    createdAt: String(run.createdAt || ""),
    id: String(run.id || ""),
    outputTargetId: String(run.outputTargetId || ""),
    results: (Array.isArray(run.results) ? run.results : []).map(publicOutputResult),
    terminalSessionId: String(run.terminalSessionId || "")
  };
}

function normalizeDownload(download) {
  const declaredPath = String(download?.path || "").trim();
  if (!canonicalDeclaredPath(declaredPath)) {
    throw outputResultError(
      "vibe64_output_result_path_invalid",
      `${downloadLabel({ name: download?.name || download?.id, path: declaredPath })} has an invalid path.`
    );
  }
  return {
    id: String(download?.id || "").trim(),
    mediaType: String(download?.mediaType || "application/octet-stream").trim(),
    name: String(download?.name || download?.id || "download").trim(),
    path: declaredPath
  };
}

// A run's folder in the store: staged (`.run-<id>.tmp`) while its files are copied, then published (`run-<id>`).
const RUN_FOLDER_PATTERN = /^(?:\.run-(.+)\.tmp|run-(.+))$/u;

/**
 * Removes each run folder of `root` its index doesn't name: a staging folder or a published run a stopped process or a
 * failed removal left behind, which no read reaches and retention, counting only the index's runs, never dropped
 * (26 Dec 2026, data pass: each one, up to a run's 512 MiB, stayed until the session closed). Runs in the root's
 * snapshot queue, so no capture is staging there meanwhile; whatever can't be removed now goes at the next capture.
 */
async function removeUnindexedRuns(root, index) {
  const indexed = new Set(index.runs.map((run) => String(run?.id || "")));
  const left = (await readdir(root)).filter((name) => {
    const [, staged, published] = RUN_FOLDER_PATTERN.exec(name) || [];
    const id = staged ?? published ?? "";
    return RESULT_ID_PATTERN.test(id) && (staged !== undefined || !indexed.has(id));
  });
  await Promise.all(left.map((name) => removeTree(path.join(root, name)).catch(() => null)));
}

async function snapshotDeclaredOutputResults({
  downloads = [],
  outputTargetId = "",
  session = {},
  terminalSessionId = ""
} = {}) {
  const declarations = (Array.isArray(downloads) ? downloads : []).map(normalizeDownload);
  if (declarations.length === 0) {
    return {
      captured: false,
      results: [],
      run: null
    };
  }
  const sessionSourceRoot = String(sessionSourcePath(session) || "").trim();
  if (!sessionSourceRoot || !path.isAbsolute(sessionSourceRoot)) {
    throw outputResultError(
      "vibe64_output_results_source_unavailable",
      "The session source is unavailable for output-result snapshotting."
    );
  }
  const sourceRoot = path.resolve(sessionSourceRoot);
  const root = outputResultsRoot(session);
  const normalizedTerminalSessionId = String(terminalSessionId || "").trim();
  return snapshotQueue.run(root, async () => {
    await mkdir(root, { recursive: true, mode: 0o700 });
    await chmod(root, 0o700);
    const index = await readOutputResultsIndex(root);
    const existing = index.runs.find((run) => run.terminalSessionId === normalizedTerminalSessionId);
    if (existing) {
      return {
        captured: false,
        results: existing.results.map(publicOutputResult),
        run: publicOutputRun(existing)
      };
    }
    await removeUnindexedRuns(root, index);
    const runId = crypto.randomUUID();
    const stagedDirectory = path.join(root, `.run-${runId}.tmp`);
    const runDirectory = path.join(root, `run-${runId}`);
    let runPublished = false;
    await mkdir(stagedDirectory, { mode: 0o700 });
    try {
      const results = [];
      let runBytes = 0;
      for (const declaration of declarations) {
        const label = downloadLabel(declaration);
        const resultId = crypto.randomUUID();
        const storageName = `${resultId}.blob`;
        const sourcePath = path.resolve(sourceRoot, declaration.path);
        if (!pathInside(sourceRoot, sourcePath)) {
          throw outputResultError(
            "vibe64_output_result_outside_source",
            `${label} resolved outside the session source.`
          );
        }
        const snapshot = await snapshotRegularFile(
          sourcePath,
          path.join(stagedDirectory, storageName),
          {
            label,
            runBytes,
            sourceRoot
          }
        );
        runBytes += snapshot.size;
        await chmod(path.join(stagedDirectory, storageName), 0o400);
        results.push({
          createdAt: new Date().toISOString(),
          downloadId: declaration.id,
          id: resultId,
          mediaType: declaration.mediaType,
          name: declaration.name,
          sha256: snapshot.sha256,
          size: snapshot.size,
          storageName
        });
      }
      await rename(stagedDirectory, runDirectory);
      runPublished = true;
      const run = {
        createdAt: new Date().toISOString(),
        id: runId,
        outputTargetId: String(outputTargetId || "").trim(),
        results,
        terminalSessionId: normalizedTerminalSessionId
      };
      const { dropped, kept } = retainedOutputRuns([run, ...index.runs]);
      index.runs = kept;
      await writeOutputResultsIndex(root, index);
      await Promise.all(dropped
        .filter((droppedRun) => RESULT_ID_PATTERN.test(String(droppedRun?.id || "")))
        .map((droppedRun) => removeTree(path.join(root, `run-${droppedRun.id}`))
          .catch(() => null)));
      return {
        captured: true,
        results: results.map(publicOutputResult),
        run: publicOutputRun(run)
      };
    } catch (error) {
      await removeTree(stagedDirectory).catch(() => null);
      if (runPublished) {
        await removeTree(runDirectory).catch(() => null);
      }
      throw error;
    }
  });
}

function outputRunBytes(run = {}) {
  return (Array.isArray(run.results) ? run.results : [])
    .reduce((total, result) => total + Math.max(0, Number(result?.size) || 0), 0);
}

/**
 * Splits newest-first runs into the newest ones within the retention bounds
 * and every older one, which is dropped.
 */
function retainedOutputRuns(runs = []) {
  const kept = [];
  const dropped = [];
  let keptBytes = 0;
  for (const run of runs) {
    const bytes = outputRunBytes(run);
    if (kept.length === 0 || (
      dropped.length === 0 &&
      kept.length < OUTPUT_RESULTS_RETAINED_RUNS &&
      keptBytes + bytes <= OUTPUT_RESULTS_RETAINED_MAX_BYTES
    )) {
      kept.push(run);
      keptBytes += bytes;
    } else {
      dropped.push(run);
    }
  }
  return { dropped, kept };
}

async function listOutputResults(session = {}) {
  const root = outputResultsRoot(session);
  const index = await readOutputResultsIndex(root);
  return index.runs.map(publicOutputRun);
}

async function readOutputResult(session = {}, resultId = "") {
  const normalizedResultId = String(resultId || "").trim().toLowerCase();
  if (!RESULT_ID_PATTERN.test(normalizedResultId)) {
    throw outputResultError(
      "vibe64_output_result_not_found",
      "Output result not found.",
      404
    );
  }
  const root = outputResultsRoot(session);
  const index = await readOutputResultsIndex(root);
  for (const run of index.runs) {
    const result = (Array.isArray(run.results) ? run.results : [])
      .find((entry) => entry.id === normalizedResultId);
    if (!result) {
      continue;
    }
    const storageName = String(result.storageName || "").trim();
    if (!STORAGE_NAME_PATTERN.test(storageName)) {
      break;
    }
    const runDirectory = path.join(root, `run-${String(run.id || "")}`);
    const filePath = path.join(runDirectory, storageName);
    if (!pathInside(root, filePath)) {
      break;
    }
    try {
      const fileHandle = await open(
        filePath,
        fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | (fsConstants.O_CLOEXEC || 0)
      );
      const fileStat = await fileHandle.stat({ bigint: true });
      if (!fileStat.isFile() || fileStat.nlink !== 1n || fileStat.size !== BigInt(result.size)) {
        await fileHandle.close();
        break;
      }
      if (!await openedFileWithin(fileHandle, filePath, (openedPath) => pathInside(root, openedPath))) {
        await fileHandle.close();
        break;
      }
      return {
        fileHandle,
        result: publicOutputResult(result),
        run: publicOutputRun(run)
      };
    } catch (error) {
      if (!["ENOENT", "ENOTDIR", "ELOOP"].includes(error?.code)) {
        throw error;
      }
      break;
    }
  }
  throw outputResultError(
    "vibe64_output_result_not_found",
    "Output result not found.",
    404
  );
}

async function removeOutputResults(session = {}) {
  const root = outputResultsRoot(session);
  await removeTree(root);
}

const __testables = Object.freeze({
  OUTPUT_RESULT_MAX_BYTES,
  OUTPUT_RESULTS_RETAINED_MAX_BYTES,
  OUTPUT_RESULTS_RETAINED_RUNS,
  OUTPUT_RUN_MAX_BYTES,
  downloadSizeRefusal,
  outputResultsRoot,
  retainedOutputRuns
});

export {
  listOutputResults,
  readOutputResult,
  removeOutputResults,
  snapshotDeclaredOutputResults,
  __testables
};
