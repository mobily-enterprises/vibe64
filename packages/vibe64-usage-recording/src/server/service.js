import { randomBytes } from "node:crypto";
import { mkdir, realpath } from "node:fs/promises";
import path from "node:path";

import {
  captureProjectRequestContext,
  currentProjectRequestContext,
  currentProjectScopeKey,
  runWithProjectRequestContext
} from "@local/vibe64-core/server/projectRequestContext";
import { sessionSourcePath } from "@local/vibe64-core/server/sessionSourcePath";
import { resolveVibe64OutputParameters } from "@local/vibe64-genesis/server";
import { sessionClosingReason } from "@local/vibe64-runtime/server/sessionLifecycle";
import {
  isBeneathRefusal,
  lstatBeneath,
  mkdirBeneath,
  readdirBeneath,
  rmBeneath,
  withFolderBeneath
} from "@local/vibe64-execution/server/filesBeneath";
import { normalizeText } from "@jskit-ai/kernel/shared/support/normalize";

import { registerActiveUsageRecording, activeUsageRecording } from "./activeRecordings.js";
import { recordingError } from "./recordingError.js";
import { usageRecordingPath, usageRecordingsPath } from "./recordingFiles.js";
import { createRecordingRecords, isoTime, publicRecording } from "./recordingRecords.js";
import { createRecordingResults } from "./recordingResults.js";
import { createRecordingTargets } from "./recordingTargets.js";
import { readSourceIdentity } from "./sourceIdentity.js";
import {
  RECORDING_FILES,
  appendJsonLines,
  createTraceReader,
  readJsonFile,
  writeJsonFile
} from "./traceStore.js";
import {
  mergePrependEnvironment,
  usageRecordingEnvironment,
  usageTracersForRuntimes
} from "./tracers/index.js";
import {
  USAGE_INTERACTION_ID_PATTERN,
  USAGE_INTERACTION_KINDS,
  USAGE_RECORDING_ID_PATTERN,
  USAGE_RECORDING_LIMITS,
  USAGE_RECORDING_RETENTION,
  USAGE_RECORDING_SCHEMA,
  recordedRequestPath
} from "../shared/contract.js";

/** @typedef {import("@local/vibe64-project/server/types").ProjectService} ProjectService */
/** @typedef {import("@local/vibe64-terminals/server/types").TerminalsService} TerminalsService */
/** @typedef {import("@jskit-ai/kernel/server/types").RuntimeEvents} RuntimeEvents */
/** @typedef {import("@jskit-ai/kernel/server/types").RuntimeLogger} RuntimeLogger */
/** @typedef {import("./admission.js").UsageRecordingAdmission} UsageRecordingAdmission */

const ACTIVE_STATES = new Set(["starting", "recording", "stopping"]);
const CURRENT_WINDOW_MS = 10 * 60 * 1000;
const NOT_LOADED_REASON = "The application did not load the recorder. This Output target may not run a supported runtime directly.";
const DEFAULT_TIMING = Object.freeze({
  durationMs: USAGE_RECORDING_LIMITS.durationMs,
  eventMs: 2000,
  pollMs: USAGE_RECORDING_LIMITS.flushIntervalMs,
  // The Preview readiness timeout (300 s) plus 10 s.
  readyMs: 310_000,
  stopIdleMs: 3000
});
const BASE32 = "abcdefghijklmnopqrstuvwxyz234567";
// What a page loads besides its own requests: dev-server modules, scripts,
// styles, images and fonts. A recording counts them instead of listing each.
const ASSET_FETCH_DESTINATIONS = new Set(["script", "style", "image", "font"]);
const DEV_SERVER_PATH = /^\/(?:@vite\/|@fs\/|@id\/|node_modules\/\.vite\/)/u;
const ASSET_PATH = /\.(?:[cm]?[jt]sx?|vue|svelte|css|scss|sass|less|map|png|jpe?g|gif|svg|webp|avif|ico|woff2?|ttf|otf|eot)$/u;

const newRecordingId = () => `rec_${[...randomBytes(20)].map((byte) => BASE32[byte & 31]).join("")}`;

/**
 * Without Fetch Metadata, a source module or asset is known by its extension.
 */
function isAssetLoad(requestPath = "", fetchDest = "") {
  const destination = String(fetchDest || "").toLowerCase();
  return ASSET_FETCH_DESTINATIONS.has(destination) || DEV_SERVER_PATH.test(requestPath) ||
    (!destination && ASSET_PATH.test(requestPath));
}

/**
 * highestInteraction is the number of the highest interaction recorded so far
 * (i_0007 → 7, 0 before the first): a Preview page continues after it.
 * requestLog counts the asset loads not listed, and says when the Preview
 * request log reached its limit and later requests were not recorded.
 */
function storedRecording(value) {
  return value?.schema === USAGE_RECORDING_SCHEMA && USAGE_RECORDING_ID_PATTERN.test(String(value.id || "")) ? value : null;
}

// The session's usage recordings folder (recordingFiles.js) is the root of every
// recording's files, read, listed and removed by traceStore's rule: no link is
// followed there, and the folder itself must be no link.

/** The bytes of a recording's regular files; a link counts nothing. */
async function directorySize(directory, id) {
  let total = 0;
  for (const entry of await readdirBeneath(directory, id, { ...RECORDING_FILES, withFileTypes: true }).catch(() => [])) {
    if (!entry.isFile()) continue;
    total += await lstatBeneath(directory, `${id}/${entry.name}`, RECORDING_FILES).then((info) => (info.isFile() ? info.size : 0), () => 0);
  }
  return total;
}

/** The recordings in the session's usage recordings folder, by id; none when it is not there. */
async function recordingIds(directory) {
  const names = await readdirBeneath(directory, "", RECORDING_FILES).catch((error) => {
    if (isBeneathRefusal(error)) throw error;
    return [];
  });
  return names.filter((name) => USAGE_RECORDING_ID_PATTERN.test(name));
}

/** Removes a recording's folder and all it holds, following no link. */
function removeRecording(recordingDirectory) {
  return rmBeneath(path.dirname(recordingDirectory), path.basename(recordingDirectory), {
    ...RECORDING_FILES, force: true, recursive: true
  });
}

/**
 * Removes the recording a person deletes, or refuses: what the recorded application left in a recording can be
 * another account's, which this one cannot remove.
 * @param {RuntimeLogger} logger
 */
async function deleteRecordingFiles(logger, recordingDirectory, recordingId) {
  await removeRecording(recordingDirectory).catch((error) => {
    logger.warn({ error, recordingId }, "Usage recording could not delete a recording.");
    throw recordingError(
      409,
      "This recording has files Vibe64 cannot remove from this session. Try again after the session's Preview has stopped, or ask the session owner.",
      "vibe64_usage_recording_delete_failed"
    );
  });
}

/** Makes `name` a folder of `root` (when missing) that the session's group can write, through no link. */
async function sharedFolder(root, name, options) {
  await mkdirBeneath(root, name, { ...RECORDING_FILES, ...options, mode: 0o2770 });
  await withFolderBeneath(root, name, ({ handle }) => handle.chmod(0o2770), RECORDING_FILES);
}

/**
 * Tells a recording's tracers to stop. The recorded application can write in
 * the recording's folder, so its control file may not be replaceable: the
 * recording still ends, and its tracers stop with their process.
 * @param {RuntimeLogger} logger
 */
async function tellTracersToStop(logger, directory, recordingId) {
  await writeJsonFile(path.join(directory, "control.json"), { state: "stopping" }).catch((error) => logger.warn(
    { error, recordingId },
    "Usage recording could not tell its tracers to stop."
  ));
}

/**
 * The context's session's live recording of this id, or null. One process
 * records for every project, and two projects' sessions can share an id, so a
 * live recording is the session's only when its folder is in the session's
 * usage recordings folder.
 * @param {Map<string, object>} live
 */
function liveRecordingIn(live, context, recordingId) {
  const entry = live.get(recordingId);
  return entry && context.directory && path.dirname(entry.directory) === context.directory ? entry : null;
}

/**
 * A launch's recorder. A launched target inherits this server's environment
 * beneath the launch's own variables, so a prepended value joins the one the
 * process would otherwise see (a PHP_INI_SCAN_DIR the server was started with,
 * a person's own PYTHONPATH). With none, what it stands for depends on the
 * program the launch runs: usageRecordingEnvironment, which the execution
 * gateway calls with the environment it resolved for the launch, follows it
 * with the tracer's unsetEnvironment of that environment, whose PATH is the
 * launch's own and never one the launch's variables name.
 */
function recorderEnvironment({ directory, environment = {}, sourceRoot, target, tracers }) {
  const result = usageRecordingEnvironment({ recordingDirectory: directory, sourceRoot, targetKind: target.kind });
  const inherited = { ...process.env, ...environment };
  let usageRecordingPreload = "";
  for (const { prepared } of tracers) {
    Object.assign(result, prepared.environment || {}, mergePrependEnvironment(prepared.prependEnvironment, inherited));
    usageRecordingPreload = prepared.realPreload || usageRecordingPreload;
  }
  const completed = (resolved = {}) => Object.assign({}, ...tracers.map(({ tracer, prepared }) => {
    return mergePrependEnvironment(prepared.prependEnvironment, inherited, path.delimiter, tracer.unsetEnvironment(resolved));
  }));
  return { environment: result, usageRecordingEnvironment: completed, usageRecordingPreload };
}

/**
 * What finished recordings' results are read from, each kept as the promise of its reading, so reads that come together
 * share one: their trace readers and their indexes. The results view reads one or two recordings at a time, and only
 * the two last kept of each stay.
 * @param {{ hitsBytesPerProcess: number, hitsBytesPerRecording: number }} limits
 */
function createFinishedReads(limits) {
  const readers = new Map();
  const indexes = new Map();

  function remember(cache, directory, value) {
    cache.delete(directory);
    cache.set(directory, value);
    while (cache.size > 2) cache.delete(cache.keys().next().value);
    // A reading that failed is not kept: the next read tries again.
    value.catch(() => {
      if (cache.get(directory) === value) cache.delete(directory);
    });
  }

  /** A finished recording's reader, once it has read the recording's trace. */
  function reader(directory) {
    if (!readers.has(directory)) {
      const created = createTraceReader(directory, { limits });
      remember(readers, directory, created.poll().then(() => created));
    }
    return readers.get(directory);
  }

  /**
   * A stopped recording's index, read and parsed once while it is kept, so each page of its requests is a slice of
   * it; null when it has none its reads accept, which is not kept: the next read looks again.
   */
  function index(directory) {
    if (!indexes.has(directory)) {
      const read = readJsonFile(path.join(directory, "index.json"), USAGE_RECORDING_LIMITS.indexBytes);
      remember(indexes, directory, read.then((stored) => {
        if (!Array.isArray(stored?.requests)) throw new Error("A usage recording has no readable index.");
        return stored;
      }));
    }
    return indexes.get(directory).catch(() => null);
  }

  /** Keeps the reader a recording that just finished followed its trace with. */
  function keepReader(directory, followed) {
    remember(readers, directory, Promise.resolve(followed));
  }

  function forget(directory) {
    readers.delete(directory);
    indexes.delete(directory);
  }

  return Object.freeze({
    forget,
    index,
    keepReader,
    reader
  });
}

/**
 * @param {object} dependencies
 * @param {ProjectService} dependencies.project
 * @param {TerminalsService} dependencies.terminals
 * @param {RuntimeEvents} dependencies.events
 * @param {RuntimeLogger} dependencies.logger
 * @param {UsageRecordingAdmission} dependencies.admission
 * @param {() => number} [dependencies.now]
 * @param {object} [dependencies.timing]
 * @param {{ hitsBytesPerProcess: number, hitsBytesPerRecording: number }} [dependencies.limits] the trace-size caps
 *   (the contract's); a caller that proves the caps cheaply gives smaller ones
 */
function createService({
  project,
  terminals,
  events,
  logger,
  admission,
  now = () => Date.now(),
  limits = USAGE_RECORDING_LIMITS,
  timing = {}
}) {
  const times = { ...DEFAULT_TIMING, ...timing };
  const records = createRecordingRecords({
    events,
    logger,
    now
  });
  const recordingTargets = createRecordingTargets({ terminals });
  const results = createRecordingResults({ indexFor: (directory) => finished.index(directory), readerFor });
  // Recordings this process is running or finishing, by id.
  const live = new Map();
  // Sessions whose start is between its checks and its registration.
  const startingSessions = new Set();
  const finished = createFinishedReads(limits);

  async function sessionContext(sessionId = "") {
    const id = normalizeText(sessionId);
    if (!id) throw recordingError(400, "A session id is required.", "vibe64_invalid_session_id_required");
    const runtime = await project.createRuntime({ sessionId: id });
    const session = await runtime.getSession(id);
    return {
      directory: usageRecordingsPath(session),
      projectScope: currentProjectScopeKey(),
      projectSlug: String(currentProjectRequestContext()?.slug || ""),
      session,
      sessionId: id,
      sourceRoot: sessionSourcePath(session)
    };
  }

  function clearTimers(entry) {
    for (const timer of Object.values(entry.timers)) clearTimeout(timer);
  }

  async function poll(entry) {
    if (entry.polling || entry.stopRequested) return;
    entry.polling = true;
    try {
      const before = JSON.stringify(entry.record.counts);
      await entry.reader.poll();
      const ready = records.refreshFromReader(entry);
      if (entry.stopRequested) return;
      if (entry.record.state === "starting" && ready) {
        clearTimeout(entry.timers.ready);
        await records.changeState(entry, "recording");
      } else if (JSON.stringify(entry.record.counts) !== before && now() - entry.lastEventAt >= times.eventMs) {
        await records.publish(entry);
      }
      if (entry.record.counts.requests >= USAGE_RECORDING_LIMITS.capturedRequests) await stopEntry(entry, "request-limit");
      else if (entry.reader.hitsBytes() >= limits.hitsBytesPerRecording) await stopEntry(entry, "size-limit");
    } catch (error) {
      logger.warn({ error, recordingId: entry.record.id }, "Usage recording could not read its trace.");
      await stopEntry(entry, "error");
    } finally {
      entry.polling = false;
    }
  }

  /**
   * Runs after the person has been told the recording is stopping: tracers get
   * a moment to write their last hits and their idle line.
   */
  async function finish(entry, reason) {
    const deadline = now() + times.stopIdleMs;
    try {
      await entry.writes;
      do {
        await entry.reader.poll();
        const states = [...entry.reader.tracerStates().values()];
        if (states.every((state) => state.active === 0)) break;
        await new Promise((resolve) => setTimeout(resolve, Math.min(250, times.stopIdleMs)));
      } while (now() < deadline);
      const ready = records.refreshFromReader(entry);
      if (!ready && reason === "target-exited") {
        entry.record.tracers = records.unreadyTracers(entry, NOT_LOADED_REASON);
        await records.changeState(entry, "unavailable");
      } else {
        entry.record.tracers = records.unreadyTracers(entry, NOT_LOADED_REASON)
          .map((tracer) => (tracer.state === "ready" ? { ...tracer, state: "idle" } : tracer));
        await records.writeIndex(entry);
        await records.changeState(entry, "stopped");
      }
    } catch (error) {
      logger.warn({ error, recordingId: entry.record.id }, "Usage recording could not finish cleanly.");
      await records.changeState(entry, "stopped", { stopReason: "error" }).catch(stateError => logger.warn({ error: stateError, recordingId: entry.record.id }, "Usage recording could not save that it stopped after an error."));
    } finally {
      live.delete(entry.record.id);
      finished.keepReader(entry.directory, entry.reader);
    }
  }

  /**
   * Stop always agrees: the first call tells the tracers to stop and returns at
   * once; later calls return the same recording. It never fails, so a stop that
   * a timer or an exiting target starts, which nothing awaits, cannot either.
   */
  async function stopEntry(entry, reason) {
    if (!entry.stopRequested) {
      entry.stopRequested = true;
      entry.unregister();
      clearTimers(entry);
      await tellTracersToStop(logger, entry.directory, entry.record.id);
      await records.changeEndingState(entry, "stopping", { stopReason: reason, stoppedAt: isoTime(now()) });
      entry.finished = finish(entry, reason);
    }
    return entry.record;
  }

  /**
   * A launch that could not start, or a recorder that never loaded, ends the
   * recording without results. It never fails, as stopEntry never does.
   */
  async function endWithoutResults(entry, state, reason) {
    if (entry.stopRequested) return;
    entry.stopRequested = true;
    entry.unregister();
    clearTimers(entry);
    await tellTracersToStop(logger, entry.directory, entry.record.id);
    await entry.reader.poll().catch(error => logger.warn(
      { error, recordingId: entry.record.id },
      "Usage recording could not read its last trace lines before stopping."
    ));
    entry.record.tracers = state === "failed"
      ? entry.record.tracers.map((tracer) => ({ ...tracer, state: tracer.state === "unavailable" ? tracer.state : "failed", reason }))
      : records.unreadyTracers(entry, reason);
    await records.changeEndingState(entry, state, { stoppedAt: isoTime(now()) });
    live.delete(entry.record.id);
    entry.finished = Promise.resolve();
  }

  function readerFor(directory) {
    const running = [...live.values()].find((entry) => entry.directory === directory);
    return running ? Promise.resolve(running.reader) : finished.reader(directory);
  }

  function liveEntry({ context, record, directory, tracers, target, outputParameters }) {
    const entry = {
      directory,
      finished: null,
      interactions: new Set(),
      lastEventAt: 0,
      polling: false,
      projectSlug: context.projectSlug,
      reader: createTraceReader(directory, { limits }),
      record,
      requestSeq: 0,
      requestsLogged: 0,
      stopRequested: false,
      timers: {},
      unregister: () => {},
      writes: Promise.resolve()
    };
    // Lines that come while a write runs wait for the next one, which appends them in the order they came, one append
    // per log they run on: the 20,000 lines of a burst of requests are one append, not 20,000. An append resolves once
    // its line is written, or its failure logged, and a failure stops no later line.
    let queued = [];
    const writeQueued = async () => {
      const lines = queued;
      queued = [];
      let start = 0;
      while (start < lines.length) {
        let end = start + 1;
        while (end < lines.length && lines[end].name === lines[start].name) end += 1;
        await appendJsonLines(path.join(directory, lines[start].name), lines.slice(start, end).map(({ row }) => row))
          .catch((error) => logger.warn({ error, recordingId: record.id }, "Usage recording could not append to its log."));
        start = end;
      }
    };
    const append = (name, row) => {
      if (queued.length === 0) entry.writes = entry.writes.then(writeQueued);
      queued.push({ name, row });
      return entry.writes;
    };
    entry.active = {
      recordingId: record.id,
      web: target.kind === "web",
      launch({ outputTargetId = "", web = false, environment = {} } = {}) {
        const recorded = target.kind === "web" ? web === true : !web && outputTargetId === target.outputTargetId;
        if (!recorded || entry.stopRequested) return null;
        return {
          ...recorderEnvironment({ directory, environment, sourceRoot: context.sourceRoot, target, tracers }),
          exited() {
            if (target.kind === "terminal") void stopEntry(entry, "target-exited");
          }
        };
      },
      proxyRequest({ method = "", path: requestPath = "", interaction = "", fetchDest = "" } = {}) {
        if (target.kind !== "web" || entry.stopRequested || entry.requestSeq >= 999_999) return null;
        if (isAssetLoad(String(requestPath || ""), fetchDest)) {
          entry.record.requestLog.assets += 1;
          return null;
        }
        entry.requestSeq += 1;
        const requestId = `r_${String(entry.requestSeq).padStart(6, "0")}`;
        const accepted = USAGE_INTERACTION_ID_PATTERN.test(String(interaction || "")) ? String(interaction) : null;
        const startedAtMs = now();
        return {
          requestId,
          interaction: accepted,
          finish({ status = null } = {}) {
            if (entry.requestsLogged >= USAGE_RECORDING_LIMITS.proxyRequestLines) {
              entry.record.requestLog.full = true;
              return;
            }
            entry.requestsLogged += 1;
            void append("requests.ndjson", {
              id: requestId,
              seq: Number(requestId.slice(2)),
              method: /^[A-Z]{1,16}$/u.test(String(method).toUpperCase()) ? String(method).toUpperCase() : "OTHER",
              path: recordedRequestPath(requestPath),
              status: Number.isSafeInteger(status) ? status : null,
              startedAt: new Date(startedAtMs).toISOString(),
              durationMs: Math.max(0, now() - startedAtMs),
              interaction: accepted
            });
          }
        };
      },
      stop: (reason) => stopEntry(entry, reason)
    };
    entry.append = append;
    entry.launchTarget = async () => {
      let result = null;
      try {
        if (target.kind === "web") {
          result = await terminals.startOutputTargetTerminal(record.sessionId, { restartPreview: true, requestedBy: "usage-recording" });
          if (result?.ok === false && result.code === "vibe64_preview_not_started") {
            result = await terminals.startOutputTargetTerminal(record.sessionId, {
              ensurePreview: true,
              outputTargetId: target.outputTargetId,
              requestedBy: "usage-recording"
            });
          }
        } else {
          result = await terminals.startOutputTargetTerminal(record.sessionId, {
            forceRestart: true,
            outputParameters,
            outputTargetId: target.outputTargetId,
            requestedBy: "usage-recording"
          });
        }
      } catch (error) {
        result = { ok: false, error: error?.message };
      }
      if (result?.ok === false) {
        await endWithoutResults(entry, "failed", String(result.error || "The recorded target could not start."));
      } else if (!entry.stopRequested && entry.record.state === "starting") {
        entry.timers.ready = setTimeout(() => {
          void endWithoutResults(entry, "unavailable", NOT_LOADED_REASON);
        }, times.readyMs);
        entry.timers.ready.unref();
      }
    };
    return entry;
  }

  /**
   * Keeps the newest recordings within the session's count and size budget
   * and deletes those older than the age limit. Running recordings stay.
   * Returns the kept ones' saved records by id (null where unreadable or live
   * when read), so a read that follows need not read them again.
   */
  async function applyRetention(directory) {
    const recordings = [];
    for (const id of await recordingIds(directory)) {
      const recordingDirectory = path.join(directory, id);
      // A recording live as it is read may finish before its record is used,
      // so only the record of one that is not live is kept for reuse.
      const reusable = !live.has(id);
      const stored = storedRecording(await readJsonFile(path.join(recordingDirectory, "recording.json")));
      const startedAt = Date.parse(stored?.startedAt || "") ||
        await lstatBeneath(directory, id, RECORDING_FILES).then((info) => info.mtimeMs, () => 0);
      const bytes = await directorySize(directory, id);
      recordings.push({ id, recordingDirectory, stored: reusable ? stored : null, startedAt, bytes });
    }
    recordings.sort((left, right) => right.startedAt - left.startedAt);
    const kept = new Map();
    let bytes = 0;
    for (const recording of recordings) {
      const running = live.has(recording.id);
      const keep = running || (kept.size < USAGE_RECORDING_RETENTION.maxRecordings &&
        bytes + recording.bytes <= USAGE_RECORDING_RETENTION.maxBytes && now() - recording.startedAt <= USAGE_RECORDING_RETENTION.maxAgeMs);
      if (keep) {
        kept.set(recording.id, recording.stored);
        bytes += recording.bytes;
      } else {
        // What the recorded application left in an old recording can be another account's, which this one cannot
        // remove; that recording stays on disk, unlisted, and the next retention tries again.
        await removeRecording(recording.recordingDirectory).catch((error) => logger.warn(
          { error, recordingId: recording.id },
          "Usage recording retention could not remove an old recording."
        ));
        finished.forget(recording.recordingDirectory);
      }
    }
    return kept;
  }

  // A recording left running by an earlier server process ends here.
  async function endLeftRunning(recordingDirectory, record) {
    if (ACTIVE_STATES.has(record.state) && !live.has(record.id)) {
      await tellTracersToStop(logger, recordingDirectory, record.id);
      Object.assign(record, { state: "stopped", stopReason: "error", stoppedAt: record.stoppedAt || isoTime(now()) });
      await writeJsonFile(path.join(recordingDirectory, "recording.json"), record);
    }
    return record;
  }

  /**
   * The session's recordings, newest first. `saved` holds records just read
   * by applyRetention, which are used instead of reading each again; one it
   * holds no record for (null) is read here, and one started since is live.
   * @param {object} context
   * @param {Map<string, object | null>} [saved]
   */
  async function storedRecordings(context, saved = null) {
    const recordings = [];
    const ids = saved
      ? new Set([...saved.keys(), ...[...live.keys()].filter((id) => liveRecordingIn(live, context, id))])
      : await recordingIds(context.directory);
    for (const id of ids) {
      const record = liveRecordingIn(live, context, id)?.record || saved?.get(id) ||
        storedRecording(await readJsonFile(path.join(context.directory, id, "recording.json")));
      if (!record || record.sessionId !== context.sessionId) continue;
      recordings.push(await endLeftRunning(path.join(context.directory, id), record));
    }
    return recordings.sort((left, right) => String(right.startedAt).localeCompare(String(left.startedAt)));
  }

  async function recordingFor(context, recordingId = "") {
    const directory = usageRecordingPath(context.session, String(recordingId || ""));
    const entry = liveRecordingIn(live, context, recordingId);
    const record = entry?.record ||
      (directory ? storedRecording(await readJsonFile(path.join(directory, "recording.json"))) : null);
    if (!record || record.sessionId !== context.sessionId) {
      throw recordingError(404, "This recording does not exist.", "vibe64_usage_recording_not_found");
    }
    return { directory, entry, record };
  }

  function assertActiveSession(context) {
    if (String(context.session?.status || "active") !== "active" || sessionClosingReason(context.session)) {
      throw recordingError(409, "Recording needs an active session.", "vibe64_usage_recording_session_inactive");
    }
    if (!context.directory || !context.sourceRoot) {
      throw recordingError(409, "This session has no source to record.", "vibe64_usage_recording_session_source_missing");
    }
  }

  function assertNoActiveRecording(context) {
    if (activeUsageRecording(context.projectScope, context.sessionId) ||
        startingSessions.has(`${context.projectScope}\n${context.sessionId}`)) {
      throw recordingError(409, "A recording is already running in this session. Stop it first.", "vibe64_usage_recording_active");
    }
  }

  async function deleteRecording({ sessionId, recordingId }) {
    const context = await sessionContext(sessionId);
    const { directory, entry } = await recordingFor(context, recordingId);
    if (entry) {
      await stopEntry(entry, "person");
      await entry.finished;
    }
    await deleteRecordingFiles(logger, directory, recordingId);
    finished.forget(directory);
    return { ok: true };
  }

  async function readTargets({ sessionId }) {
    const context = await sessionContext(sessionId);
    return { targets: (await recordingTargets.targetsFor(context)).map(({ outputTarget: _outputTarget, ...target }) => target) };
  }

  async function start({ sessionId, targetId = "", parameters }) {
    const context = await sessionContext(sessionId);
    assertActiveSession(context);
    assertNoActiveRecording(context);
    const sessionKey = `${context.projectScope}\n${context.sessionId}`;
    startingSessions.add(sessionKey);
    try {
      const target = (await recordingTargets.targetsFor(context)).find((candidate) => candidate.id === String(targetId || ""));
      if (!target) throw recordingError(422, "This target cannot be recorded.", "vibe64_usage_recording_target_unknown");
      if (!target.available) throw recordingError(422, target.reason, "vibe64_usage_recording_target_unavailable");
      let outputParameters;
      if (target.kind === "terminal") {
        try {
          outputParameters = resolveVibe64OutputParameters(target.outputTarget, parameters ?? {});
        } catch (error) {
          throw recordingError(422, error.message, "vibe64_usage_recording_parameters_invalid");
        }
      } else if (parameters && Object.keys(parameters).length) {
        throw recordingError(422, "Preview takes no parameters.", "vibe64_usage_recording_parameters_invalid");
      }
      const decision = await admission({
        sessionId: context.sessionId,
        projectSlug: context.projectSlug,
        targetKind: target.kind,
        runtimes: target.runtimes
      });
      if (decision?.admitted !== true) {
        const reason = String(decision?.reason || "Recording cannot start right now.");
        throw recordingError(503, reason, "vibe64_usage_recording_refused", { reason });
      }

      const id = newRecordingId();
      const directory = path.join(context.directory, id);
      // The session's own folder is the editor's; the recordings folder in it and
      // the recording's own are made and opened to the group through no link.
      await mkdir(path.dirname(context.directory), { recursive: true });
      await sharedFolder(path.dirname(context.directory), path.basename(context.directory), { recursive: true });
      await sharedFolder(context.directory, id);
      const tracers = [];
      const tracerRecords = [];
      for (const tracer of usageTracersForRuntimes(target.runtimes)) {
        const prepared = tracer.prepare({
          recordingDirectory: directory,
          sourceRoot: context.sourceRoot,
          recordingId: id,
          targetKind: target.kind
        });
        if (prepared.available && prepared.nodePreload) prepared.realPreload = await realpath(prepared.nodePreload);
        if (prepared.available) tracers.push({ tracer, prepared });
        tracerRecords.push({
          runtime: tracer.runtime,
          state: prepared.available ? "starting" : "unavailable",
          reason: prepared.available ? "" : prepared.reason
        });
      }
      const record = {
        id,
        sessionId: context.sessionId,
        state: "starting",
        target: { id: target.id, kind: target.kind, label: target.label },
        runtimes: target.runtimes,
        tracers: tracerRecords,
        startedAt: isoTime(now()),
        stoppedAt: null,
        stopReason: null,
        counts: { requests: 0, functions: 0 },
        truncated: false,
        dismissedAt: null,
        sourceIdentity: await readSourceIdentity(context.sourceRoot),
        highestInteraction: 0,
        requestLog: { assets: 0, full: false }
      };
      const entry = liveEntry({
        context,
        record,
        directory,
        tracers,
        outputParameters,
        target: { ...target, outputTargetId: target.outputTarget.id }
      });
      // Registered before its files exist, so no reader takes it for a
      // recording an earlier server process left behind. Tracers read the
      // control file and the target label as soon as the target starts.
      // Retention, which keeps it as running, comes before it is registered or
      // timed, so a start that fails leaves nothing running.
      live.set(id, entry);
      try {
        await writeJsonFile(path.join(directory, "control.json"), { state: "recording" });
        await records.writeRecord(entry);
        await applyRetention(context.directory);
      } catch (error) {
        live.delete(id);
        await removeRecording(directory);
        throw error;
      }
      entry.unregister = registerActiveUsageRecording(context.projectScope, context.sessionId, entry.active);
      entry.timers.poll = setInterval(() => void poll(entry), times.pollMs);
      entry.timers.limit = setTimeout(() => void stopEntry(entry, "time-limit"), times.durationMs);
      entry.timers.poll.unref();
      entry.timers.limit.unref();
      await records.publish(entry);
      // The target's start can take a while; the recording reports it.
      const requestContext = captureProjectRequestContext();
      void runWithProjectRequestContext(requestContext || {}, () => entry.launchTarget());
      return { recording: publicRecording(record) };
    } finally {
      startingSessions.delete(sessionKey);
    }
  }

  async function readCurrent({ sessionId }) {
    const context = await sessionContext(sessionId);
    const recordings = await storedRecordings(context, await applyRetention(context.directory));
    const current = recordings.find((record) => ACTIVE_STATES.has(record.state)) ||
      recordings.find((record) => !record.dismissedAt && record.stoppedAt && now() - Date.parse(record.stoppedAt) <= CURRENT_WINDOW_MS);
    return { recording: current ? publicRecording(current) : null, serverTime: isoTime(now()) };
  }

  async function stop({ sessionId, recordingId }) {
    const context = await sessionContext(sessionId);
    const { directory, entry, record } = await recordingFor(context, recordingId);
    if (entry) return { recording: publicRecording(await stopEntry(entry, "person")) };
    return { recording: publicRecording(await endLeftRunning(directory, record)) };
  }

  async function dismiss({ sessionId, recordingId }) {
    const context = await sessionContext(sessionId);
    const { directory, entry, record } = await recordingFor(context, recordingId);
    if (entry) {
      await records.dismiss(entry, isoTime(now()));
      return { recording: publicRecording(entry.record) };
    }
    record.dismissedAt ||= isoTime(now());
    await writeJsonFile(path.join(directory, "recording.json"), record);
    return { recording: publicRecording(record) };
  }

  async function list({ sessionId }) {
    const context = await sessionContext(sessionId);
    return { recordings: (await storedRecordings(context)).slice(0, USAGE_RECORDING_RETENTION.maxRecordings).map(publicRecording) };
  }

  /** A results read, handed the recording the session names; an unknown recording is not found before the read checks anything. */
  const resultsRead = (read) => async (input) => read(await recordingFor(await sessionContext(input.sessionId), input.recordingId), input);

  // readable-check: allow dependency-default - data: an interaction the page could not tie to a component file records none
  async function recordInteraction({ sessionId, recordingId, id, at, label, kind = "click", componentFile = null }) {
    const context = await sessionContext(sessionId);
    const { entry } = await recordingFor(context, recordingId);
    if (!entry || entry.stopRequested || entry.record.target.kind !== "web") {
      throw recordingError(409, "Interactions are recorded only while Preview is being recorded.", "vibe64_usage_recording_not_recording");
    }
    const valid = USAGE_INTERACTION_ID_PATTERN.test(String(id || "")) && Number.isFinite(Date.parse(at)) &&
      typeof label === "string" && label.length > 0 && label.length <= 80 && USAGE_INTERACTION_KINDS.includes(kind) &&
      (componentFile === null || (typeof componentFile === "string" && componentFile.length <= 512 &&
        !componentFile.startsWith("/") && !componentFile.split("/").some((part) => !part || part === "." || part === "..")));
    if (!valid) throw recordingError(422, "This interaction is not valid.", "vibe64_usage_recording_interaction_invalid");
    // Another Preview page of this recording already used this number; it
    // continues from the next free one.
    if (entry.interactions.has(id)) {
      throw recordingError(
        409,
        "This interaction number is already recorded.",
        "vibe64_usage_recording_interaction_taken",
        { nextInteraction: entry.record.highestInteraction + 1 }
      );
    }
    if (entry.interactions.size >= USAGE_RECORDING_LIMITS.interactions) {
      throw recordingError(422, "This recording has reached its interaction limit.", "vibe64_usage_recording_interaction_limit");
    }
    entry.interactions.add(id);
    entry.record.highestInteraction = Math.max(entry.record.highestInteraction, Number(id.slice(2)));
    await entry.append("interactions.ndjson", { id, at: new Date(Date.parse(at)).toISOString(), label, kind, componentFile });
    return { ok: true };
  }

  /**
   * Server shutdown stops every running recording and waits for each to finish, so none stays registered for the
   * launcher or the Preview proxy. Each ends as one an earlier server process left running ends: with an error.
   */
  async function close() {
    const results = await Promise.allSettled([...live.values()].map(async (entry) => {
      await stopEntry(entry, "error");
      await entry.finished;
    }));
    const failures = results.flatMap((result) => (result.status === "rejected" ? [result.reason] : []));
    if (failures.length > 0) throw new AggregateError(failures, "Usage recordings did not stop cleanly.");
  }

  return Object.freeze({
    readTargets,
    start,
    readCurrent,
    stop,
    dismiss,
    list,
    readRequests: resultsRead(results.readRequests),
    readRequestFunctions: resultsRead(results.readRequestFunctions),
    readInteractionFunctions: resultsRead(results.readInteractionFunctions),
    recordInteraction,
    delete: deleteRecording,
    close
  });
}

export { createService };
