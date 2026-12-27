import { constants } from "node:fs";
import { open } from "node:fs/promises";
import path from "node:path";
import { StringDecoder } from "node:string_decoder";
import {
  isBeneathRefusal,
  openFileBeneath,
  readdirBeneath,
  withFolderBeneath,
  writeFileBeneath
} from "@local/vibe64-execution/server/filesBeneath";

import {
  USAGE_INTERACTION_ID_PATTERN,
  USAGE_READINESS_REQUEST_ID,
  USAGE_RECORDING_LIMITS,
  recordedRequestPath,
  usageScopeKind,
  usageTraceLineProblem
} from "../shared/contract.js";

// Reads one recording directory: the tracers' hits files, the Preview proxy's
// request log and the recorded interactions. Every read is bounded, every line
// is validated, and a malformed line is skipped and counted. Trace content is
// data only: nothing in it is ever executed or evaluated.
// The recorded application can write in this directory, so no file of it is
// opened through a link or waited on as a FIFO: reads take regular files
// only, replacements go through a new temporary file, and appends refuse
// anything but a regular file. Neither is the recording's folder: each
// recording is a folder of the session's usage recordings (recordingFiles.js),
// and that folder is the root its files are opened below (filesBeneath), so a
// recording folder swapped for a link is refused, read or written.

const HITS_FILE_PATTERN = /^hits-(nodejs|python|php)-[0-9]+(?:-[0-9]+)?\.ndjson$/u;
const MAX_HITS_FILES = 256;
const READ_CHUNK_BYTES = 1024 * 1024;
const LINE_LIMIT = USAGE_RECORDING_LIMITS.traceLineBytes;
// The request and interaction logs are capped by lines when written; a read
// stops here whatever a file holds.
const LOG_BYTES = 8 * 1024 * 1024;
const APPEND_FLAGS = constants.O_WRONLY | constants.O_CREAT | constants.O_APPEND | constants.O_NOFOLLOW | constants.O_NONBLOCK;
const RECORDING_FILES = Object.freeze({ links: "none", area: "the usage recordings folder" });

/** The usage recordings folder a recording's folder is in, and the recording's name there. */
function recordingFolder(directory) {
  return [path.dirname(directory), path.basename(directory)];
}

/** The usage recordings folder a recording's file is below, and the file's path from it: <id>/<name>. */
function recordingFile(filePath) {
  const [root, id] = recordingFolder(path.dirname(filePath));
  return [root, `${id}/${path.basename(filePath)}`];
}

/** Makes JSON text, and a newline, a recording file's whole content, through a new temporary file. */
async function writeJsonText(filePath, text) {
  const [root, relativePath] = recordingFile(filePath);
  await writeFileBeneath(root, relativePath, `${text}\n`, { ...RECORDING_FILES, fileMode: 0o660 });
}

async function writeJsonFile(filePath, value) {
  await writeJsonText(filePath, JSON.stringify(value, null, 2));
}

/** Appends values to a log as JSON lines, in order, with one append. */
async function appendJsonLines(filePath, values) {
  const [root, id] = recordingFolder(path.dirname(filePath));
  await withFolderBeneath(root, id, async ({ at }) => {
    const handle = await open(at(path.basename(filePath)), APPEND_FLAGS, 0o660);
    try {
      if (!(await handle.stat()).isFile()) throw new Error("A usage recording log is not a regular file.");
      await handle.appendFile(values.map((value) => `${JSON.stringify(value)}\n`).join(""));
    } finally {
      await handle.close();
    }
  }, RECORDING_FILES);
}

/**
 * The first maxBytes of a regular file, and whether that is all of it; null
 * for a missing file, a link or anything but a regular file.
 */
async function readRegularFile(filePath, maxBytes) {
  let handle;
  try {
    ({ handle } = await openFileBeneath(...recordingFile(filePath), RECORDING_FILES));
  } catch {
    return null;
  }
  try {
    const info = await handle.stat();
    if (!info.isFile()) return null;
    const bytes = Buffer.alloc(Math.min(info.size, maxBytes));
    let length = 0;
    while (length < bytes.length) {
      const { bytesRead } = await handle.read(bytes, length, bytes.length - length, length);
      if (!bytesRead) break;
      length += bytesRead;
    }
    return { bytes: bytes.subarray(0, length), whole: info.size <= maxBytes };
  } finally {
    await handle.close();
  }
}

async function readJsonFile(filePath, maxBytes = LINE_LIMIT) {
  try {
    const file = await readRegularFile(filePath, maxBytes);
    if (!file?.whole) return null;
    const value = JSON.parse(file.bytes.toString("utf8"));
    return value && typeof value === "object" && !Array.isArray(value) ? value : null;
  } catch {
    return null;
  }
}

/**
 * Bounded NDJSON objects of a Vibe64-written file; oversized or invalid lines
 * are skipped, and so is a line cut at the read limit.
 */
async function readNdjson(filePath, maxLines) {
  let text = "";
  try {
    const file = await readRegularFile(filePath, LOG_BYTES);
    text = file ? file.bytes.toString("utf8") : "";
    if (file && !file.whole) text = text.slice(0, text.lastIndexOf("\n") + 1);
  } catch {
    return [];
  }
  const rows = [];
  for (const line of text.split("\n")) {
    if (rows.length >= maxLines) break;
    if (!line || line.length > LINE_LIMIT) continue;
    try {
      const value = JSON.parse(line);
      if (value && typeof value === "object" && !Array.isArray(value)) rows.push(value);
    } catch {
      // Skipped like any malformed line.
    }
  }
  return rows;
}

const functionKey = (file, start) => `${file.path}\0${file.hash}\0${start.line}:${start.column}`;
const mergeCount = (left, right) => (left === null || right === null ? null : left + right);
const compareFunctions = (left, right) => left.path.localeCompare(right.path) ||
  left.start.line - right.start.line || left.start.column - right.start.column;

/**
 * Several scopes' functions as one list: each function once, its counts added
 * up, and plumbing when it is plumbing in any of them.
 */
function unionFunctions(lists) {
  const merged = new Map();
  for (const fn of lists.flat()) {
    const key = functionKey(fn, fn.start);
    const known = merged.get(key);
    merged.set(key, known ? { ...known, count: mergeCount(known.count, fn.count), plumbing: known.plumbing || fn.plumbing } : fn);
  }
  return [...merged.values()].sort(compareFunctions);
}

/**
 * An incremental reader of a recording's hits files. poll() reads only bytes
 * added since the last poll, so a live recording is followed cheaply. `limits` are the contract's
 * `hitsBytesPerProcess` and `hitsBytesPerRecording`; a caller that proves the caps cheaply gives smaller ones.
 */
function createTraceReader(directory, { limits = USAGE_RECORDING_LIMITS } = {}) {
  const [root, id] = recordingFolder(directory);
  const hitsBytesPerRecording = limits.hitsBytesPerRecording;
  const fileLimit = limits.hitsBytesPerProcess + LINE_LIMIT;
  const files = new Map();
  const scopes = new Map();
  const functions = new Map();
  const problems = { malformedLines: 0, diagnostics: 0, skippedFiles: 0 };
  const diagnosticCodes = new Map();
  // The counts, kept as lines come: the listed scopes, and each function any of them ran.
  const listedFunctions = new Set();
  let listedCount = 0;
  let hitsBytes = 0;
  let truncated = false;

  /** Whether a scope is one listedScopes() lists once it has run project code. */
  const listable = (scopeId, scope) => scope.kind && scope.kind !== "background" && scopeId !== USAGE_READINESS_REQUEST_ID;

  function applyLine(file, line) {
    if (usageTraceLineProblem(line) || (!file.header && line.type !== "header") || (file.header && line.type === "header")) {
      problems.malformedLines += 1;
      return;
    }
    if (line.type === "header") {
      file.header = { runtime: line.runtime, pid: line.pid };
    } else if (line.type === "tracer") {
      file.state = line.state;
    } else if (line.type === "file") {
      file.files.set(line.fileIndex, { path: line.path, hash: line.hash });
    } else if (line.type === "function") {
      const source = file.files.get(line.fileIndex);
      if (!source) {
        problems.malformedLines += 1;
        return;
      }
      const key = functionKey(source, line.start);
      if (!functions.has(key)) {
        functions.set(key, { path: source.path, hash: source.hash, name: line.name, start: line.start, end: line.end });
      }
      file.functions.set(line.functionIndex, key);
    } else if (line.type === "scope") {
      const scope = scopes.get(line.scope);
      if (scope) {
        scope.endedAt = line.endedAt ?? scope.endedAt;
        scope.label = line.label ?? scope.label;
        scope.startedAt = scope.startedAt || line.startedAt;
      } else {
        scopes.set(line.scope, {
          kind: line.kind,
          label: line.label ?? null,
          startedAt: line.startedAt,
          endedAt: line.endedAt ?? null,
          hits: new Map(),
          summary: null
        });
      }
    } else if (line.type === "hits") {
      if (!scopes.has(line.scope)) {
        scopes.set(line.scope, {
          kind: usageScopeKind(line.scope), label: null, startedAt: null, endedAt: null, hits: new Map(), summary: null
        });
      }
      const scope = scopes.get(line.scope);
      const { hits } = scope;
      const listed = listable(line.scope, scope);
      const ranBefore = hits.size > 0;
      let unknown = false;
      for (const [functionIndex, count] of line.counts) {
        const key = file.functions.get(functionIndex);
        if (!key) {
          unknown = true;
          continue;
        }
        if (hits.has(key)) {
          hits.set(key, mergeCount(hits.get(key), count));
        } else {
          hits.set(key, count);
          scope.summary = null;
          if (listed) listedFunctions.add(key);
        }
      }
      if (listed && !ranBefore && hits.size > 0) listedCount += 1;
      if (unknown) problems.malformedLines += 1;
    } else if (line.type === "diagnostic") {
      problems.diagnostics += 1;
      file.diagnostics.add(line.code);
      diagnosticCodes.set(line.code, (diagnosticCodes.get(line.code) || 0) + 1);
    } else if (line.type === "truncated") {
      file.truncated = true;
      truncated = true;
    }
  }

  function applyText(file, text) {
    const lines = `${file.rest}${text}`.split("\n");
    file.rest = lines.pop();
    for (const raw of lines) {
      if (file.skipping) {
        file.skipping = false;
        continue;
      }
      if (!raw) continue;
      if (raw.length > LINE_LIMIT) {
        problems.malformedLines += 1;
        continue;
      }
      let line = null;
      try {
        line = JSON.parse(raw);
      } catch {
        problems.malformedLines += 1;
        continue;
      }
      applyLine(file, line);
    }
    if (file.rest.length > LINE_LIMIT) {
      problems.malformedLines += 1;
      file.rest = "";
      file.skipping = true;
    }
  }

  async function readNewBytes(name, file) {
    let handle;
    try {
      ({ handle } = await openFileBeneath(root, `${id}/${name}`, RECORDING_FILES));
    } catch (error) {
      // A link is skipped, never read; other failures are the caller's.
      if (isBeneathRefusal(error) || error?.code === "ELOOP") return;
      throw error;
    }
    try {
      const info = await handle.stat();
      if (!info.isFile()) return;
      const end = Math.min(info.size, fileLimit, file.offset + hitsBytesPerRecording - hitsBytes);
      while (file.offset < end) {
        const length = Math.min(READ_CHUNK_BYTES, end - file.offset);
        const buffer = Buffer.alloc(length);
        const { bytesRead } = await handle.read(buffer, 0, length, file.offset);
        if (bytesRead <= 0) break;
        file.offset += bytesRead;
        hitsBytes += bytesRead;
        applyText(file, file.decoder.write(buffer.subarray(0, bytesRead)));
      }
    } finally {
      await handle.close();
    }
  }

  async function poll() {
    let names = [];
    try {
      names = (await readdirBeneath(root, id, RECORDING_FILES)).filter((name) => HITS_FILE_PATTERN.test(name)).sort();
    } catch (error) {
      if (error?.code === "ENOENT") return;
      throw error;
    }
    for (const name of names) {
      if (!files.has(name)) {
        if (files.size >= MAX_HITS_FILES) {
          problems.skippedFiles = names.length - files.size;
          continue;
        }
        files.set(name, {
          decoder: new StringDecoder("utf8"),
          diagnostics: new Set(),
          files: new Map(),
          functions: new Map(),
          header: null,
          offset: 0,
          rest: "",
          skipping: false,
          state: "",
          truncated: false
        });
      }
      if (hitsBytes >= hitsBytesPerRecording) break;
      await readNewBytes(name, files.get(name));
    }
  }

  /**
   * Request-like scopes that ran project code: proxy requests, local requests
   * and terminal runs. They alone make the counts and the plumbing; the launch
   * readiness check, like background work, does not.
   */
  function listedScopes() {
    return [...scopes.entries()].filter(([id, scope]) => listable(id, scope) && scope.hits.size > 0);
  }

  /**
   * Each process's work outside any request, when it ran project code: its
   * start-up, timers, and every request of a server whose requests a tracer
   * cannot tell apart.
   */
  function backgroundScopes() {
    return [...scopes.entries()].filter(([, scope]) => scope.kind === "background" && scope.hits.size > 0);
  }

  function plumbingKeys() {
    const listed = listedScopes();
    if (listed.length < USAGE_RECORDING_LIMITS.plumbingMinimumRequests) return new Set();
    const ran = new Map();
    for (const [, scope] of listed) {
      for (const key of scope.hits.keys()) ran.set(key, (ran.get(key) || 0) + 1);
    }
    return new Set([...ran].filter(([, count]) => count / listed.length >= USAGE_RECORDING_LIMITS.plumbingShare).map(([key]) => key));
  }

  function scopeFunctions(scopeId, plumbing = plumbingKeys()) {
    const scope = scopes.get(scopeId);
    if (!scope) return [];
    return [...scope.hits].map(([key, count]) => ({ ...functions.get(key), count, plumbing: plumbing.has(key) }))
      .sort(compareFunctions);
  }

  /** The listed scopes and the functions they ran, kept as lines come, so a live recording's poll walks none. */
  function counts() {
    return { requests: listedCount, functions: listedFunctions.size };
  }

  /**
   * How many functions a scope ran, and in how many files: a request's row. Kept until the scope runs a function it
   * had not, so listing a live recording's requests again walks only the requests that ran something new.
   */
  function scopeSummary(scopeId) {
    const scope = scopes.get(scopeId);
    if (!scope) return { functions: 0, files: 0 };
    if (!scope.summary) {
      const files = new Set();
      for (const key of scope.hits.keys()) files.add(functions.get(key).path);
      scope.summary = { functions: scope.hits.size, files: files.size };
    }
    return scope.summary;
  }

  /**
   * Per runtime: whether any of its processes became ready, wrote its idle
   * line, or only reported diagnostics.
   */
  function tracerStates() {
    const states = new Map();
    for (const file of files.values()) {
      if (!file.header) continue;
      const current = states.get(file.header.runtime) || { ready: false, active: 0, idle: 0, diagnostics: new Set() };
      if (file.state) current.ready = true;
      if (file.state === "ready") current.active += 1;
      if (file.state === "idle") current.idle += 1;
      for (const code of file.diagnostics) current.diagnostics.add(code);
      states.set(file.header.runtime, current);
    }
    return states;
  }

  function copyDiagnosticCodes() {
    return new Map(diagnosticCodes);
  }

  function readHitsBytes() {
    return hitsBytes;
  }

  function copyProblems() {
    return { ...problems };
  }

  function readScopes() {
    return scopes;
  }

  function readTruncated() {
    return truncated;
  }

  return Object.freeze({
    counts,
    diagnosticCodes: copyDiagnosticCodes,
    hitsBytes: readHitsBytes,
    backgroundScopes,
    listedScopes,
    plumbingKeys,
    poll,
    problems: copyProblems,
    scopeFunctions,
    scopeSummary,
    scopes: readScopes,
    tracerStates,
    truncated: readTruncated
  });
}

/**
 * The Preview proxy's request log and the recorded interactions, capped by
 * lines when written and read up to LOG_BYTES.
 */
async function readRequestLog(directory) {
  return (await readNdjson(path.join(directory, "requests.ndjson"), USAGE_RECORDING_LIMITS.proxyRequestLines))
    .filter((row) => /^r_[0-9]{6}$/u.test(String(row.id || "")));
}

async function readInteractions(directory) {
  return (await readNdjson(path.join(directory, "interactions.ndjson"), USAGE_RECORDING_LIMITS.interactions))
    .filter((row) => USAGE_INTERACTION_ID_PATTERN.test(String(row.id || "")));
}

function requestRow(id, fields, reader) {
  const ran = reader.scopeSummary(id);
  return {
    id,
    method: fields.method ?? null,
    // A request's path, logged by the proxy or a tracer; a run's label is kept.
    path: fields.method && fields.path ? recordedRequestPath(fields.path) : fields.path ?? null,
    status: fields.status ?? null,
    startedAt: fields.startedAt ?? null,
    durationMs: fields.durationMs ?? null,
    interaction: fields.interaction ?? null,
    functionCount: ran.functions,
    fileCount: ran.files
  };
}

/**
 * Every request of a recording, in start order: the proxy's requests, local
 * request scopes and terminal runs that tracers reported themselves, each
 * process's background work (kind "background", no method, path or status),
 * and Vibe64's launch readiness check (kind "readiness", likewise).
 */
async function recordingRequestRows(directory, reader, options = {}) {
  const { runLabel = null } = options;
  const logged = await readRequestLog(directory);
  const rows = logged.map((row) => requestRow(row.id, row, reader));
  const seen = new Set(logged.map((row) => row.id));
  for (const [id, scope] of reader.listedScopes()) {
    if (seen.has(id)) continue;
    const [method, ...rest] = scope.kind === "local-request" ? String(scope.label || "").split(" ") : [null];
    const durationMs = scope.startedAt && scope.endedAt ? Math.max(0, Date.parse(scope.endedAt) - Date.parse(scope.startedAt)) : null;
    rows.push(requestRow(id, {
      method: method || null,
      path: scope.kind === "local-request" ? rest.join(" ") || null : scope.kind === "run" ? scope.label || runLabel : null,
      startedAt: scope.startedAt,
      durationMs: Number.isFinite(durationMs) ? durationMs : null
    }, reader));
  }
  for (const [id, scope] of reader.backgroundScopes()) {
    rows.push({ ...requestRow(id, { startedAt: scope.startedAt }, reader), kind: "background" });
  }
  const readiness = reader.scopes().get(USAGE_READINESS_REQUEST_ID);
  if (readiness?.hits.size) {
    rows.push({ ...requestRow(USAGE_READINESS_REQUEST_ID, { startedAt: readiness.startedAt }, reader), kind: "readiness" });
  }
  return rows.sort((left, right) => String(left.startedAt || "").localeCompare(String(right.startedAt || "")) ||
    left.id.localeCompare(right.id));
}

function pageOf(items, options = {}) {
  const { cursor = "", limit = 100, maxLimit = 200 } = options;
  const offset = /^[0-9]{1,7}$/u.test(String(cursor || "")) ? Number(cursor) : 0;
  const size = Math.min(Math.max(Number.parseInt(limit, 10) || 100, 1), maxLimit);
  return { items: items.slice(offset, offset + size), more: offset + size < items.length, next: String(offset + size) };
}

export {
  RECORDING_FILES,
  appendJsonLines,
  createTraceReader,
  pageOf,
  readInteractions,
  readJsonFile,
  recordingRequestRows,
  unionFunctions,
  writeJsonFile,
  writeJsonText
};
