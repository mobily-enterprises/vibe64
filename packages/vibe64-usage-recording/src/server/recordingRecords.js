import path from "node:path";

import { serializeByKey } from "@local/vibe64-core/server/atomicFile";
import { vibe64SessionViewersRoom } from "@local/vibe64-core/server/sessionRealtimeEvents";

import { recordingRequestRows, writeJsonFile, writeJsonText } from "./traceStore.js";
import { USAGE_RECORDING_CHANGED_EVENT, USAGE_RECORDING_LIMITS, USAGE_RECORDING_SCHEMA } from "../shared/contract.js";

/** @typedef {import("@jskit-ai/kernel/server/types").RuntimeEvents} RuntimeEvents */
/** @typedef {import("@jskit-ai/kernel/server/types").RuntimeLogger} RuntimeLogger */

// What a tracer that never became ready said about itself.
const DIAGNOSTIC_REASONS = Object.freeze({
  CONFIGURATION_INVALID: "The recorder was started with an invalid recording configuration.",
  NODE_TOO_OLD: "Recording needs Node.js 22.15 or later.",
  NO_FREE_MONITORING_TOOL: "Another tool is already monitoring this Python program.",
  PARSER_UNAVAILABLE: "The Node.js recorder could not load its source parser.",
  PYTHON_TOO_OLD: "Recording needs Python 3.12 or later.",
  READ_FAILED: "The recorder could not read its recording files.",
  RECORDER_FAILED: "The recorder stopped after an internal error."
});

/** An epoch-milliseconds time as an ISO 8601 timestamp. */
const isoTime = (milliseconds) => new Date(milliseconds).toISOString();

function publicRecording(record) {
  const {
    id,
    sessionId,
    state,
    target,
    runtimes,
    tracers,
    startedAt,
    stoppedAt,
    stopReason,
    counts,
    truncated,
    dismissedAt,
    sourceIdentity,
    highestInteraction,
    requestLog
  } = record;
  return structuredClone({
    id,
    sessionId,
    state,
    target,
    runtimes,
    tracers,
    startedAt,
    stoppedAt,
    stopReason,
    counts,
    truncated,
    dismissedAt,
    sourceIdentity: sourceIdentity ?? null,
    highestInteraction: highestInteraction ?? 0,
    requestLog: requestLog ?? {
      assets: 0,
      full: false
    }
  });
}

/**
 * A live recording's record: its file, the change event its viewers get, and
 * what its tracers' trace says about them.
 * @param {object} dependencies
 * @param {RuntimeEvents} dependencies.events
 * @param {RuntimeLogger} dependencies.logger
 * @param {() => number} dependencies.now
 */
function createRecordingRecords({
  events,
  logger,
  now
}) {
  async function publish(entry) {
    entry.lastEventAt = now();
    if (!entry.projectSlug) return;
    const { record } = entry;
    try {
      await events.publish({
        type: "entity.changed",
        source: "vibe64",
        entity: "usage-recording",
        operation: "updated",
        entityId: record.id,
        scope: { kind: "global", id: null },
        occurredAt: isoTime(now()),
        realtime: {
          audience: { room: vibe64SessionViewersRoom(entry.projectSlug, record.sessionId) },
          event: USAGE_RECORDING_CHANGED_EVENT,
          payload: {
            projectSlug: entry.projectSlug,
            sessionId: record.sessionId,
            recordingId: record.id,
            state: record.state,
            counts: { ...record.counts },
            startedAt: record.startedAt,
            stoppedAt: record.stoppedAt,
            stopReason: record.stopReason
          }
        }
      });
    } catch (error) {
      logger.warn({ error, recordingId: record.id }, "Usage recording change could not be published.");
    }
  }

  async function writeRecord(entry, record = entry.record) {
    await writeJsonFile(path.join(entry.directory, "recording.json"), {
      schema: USAGE_RECORDING_SCHEMA,
      ...publicRecording(record),
      limits: {
        durationMs: USAGE_RECORDING_LIMITS.durationMs,
        capturedRequests: USAGE_RECORDING_LIMITS.capturedRequests,
        hitsBytesPerProcess: USAGE_RECORDING_LIMITS.hitsBytesPerProcess,
        hitsBytesPerRecording: USAGE_RECORDING_LIMITS.hitsBytesPerRecording,
        proxyRequestLines: USAGE_RECORDING_LIMITS.proxyRequestLines,
        interactions: USAGE_RECORDING_LIMITS.interactions
      }
    });
  }

  // A recording's state changes one at a time, in the order asked, and its
  // recording.json changes first: whoever reads the state (readCurrent reads a
  // live recording's own record) finds the file saying the same, so a
  // recording reads as stopped only once its files are final.
  const stateChanges = new Map();
  async function changeState(entry, state, fields = {}) {
    await serializeByKey(stateChanges, entry.directory, async () => {
      await writeRecord(entry, { ...entry.record, state, ...fields });
      Object.assign(entry.record, { state, ...fields });
    });
    await publish(entry);
  }

  /**
   * Dismisses a live recording in the same queue as its state changes, so neither write puts back what the other
   * changed: a dismiss while the recording saves that it stopped keeps both.
   */
  async function dismiss(entry, dismissedAt) {
    await serializeByKey(stateChanges, entry.directory, async () => {
      const at = entry.record.dismissedAt || dismissedAt;
      await writeRecord(entry, { ...entry.record, dismissedAt: at });
      entry.record.dismissedAt = at;
    });
  }

  /**
   * An ending recording's state change. One whose record cannot be saved
   * still changes in memory, so the recording goes on to its end; a record
   * that still says it runs once it has ended ends as an error when next read.
   */
  async function changeEndingState(entry, state, fields) {
    try {
      await changeState(entry, state, fields);
    } catch (error) {
      logger.warn({ error, recordingId: entry.record.id }, "Usage recording could not save its state.");
      Object.assign(entry.record, { state, ...fields });
    }
  }

  /**
   * A tracer that never became ready explains itself through its diagnostics.
   */
  function unreadyTracers(entry, fallback) {
    const states = entry.reader.tracerStates();
    return entry.record.tracers.map((tracer) => {
      if (tracer.state === "unavailable" || states.get(tracer.runtime)?.ready) return tracer;
      const code = [...(states.get(tracer.runtime)?.diagnostics || [])].find((name) => DIAGNOSTIC_REASONS[name]);
      return { ...tracer, state: "unavailable", reason: code ? DIAGNOSTIC_REASONS[code] : fallback };
    });
  }

  function refreshFromReader(entry) {
    const states = entry.reader.tracerStates();
    entry.record.counts = entry.reader.counts();
    entry.record.truncated = entry.reader.truncated() || entry.record.requestLog.full;
    entry.record.tracers = entry.record.tracers.map((tracer) => {
      const state = states.get(tracer.runtime);
      if (!state?.ready || tracer.state === "unavailable") return tracer;
      return { ...tracer, state: state.active === 0 && state.idle > 0 ? "idle" : "ready" };
    });
    return [...states.values()].some((state) => state.ready);
  }

  async function writeIndex(entry) {
    const requests = await recordingRequestRows(entry.directory, entry.reader, { runLabel: entry.record.target.label });
    // Written compact, the text its limit measures, and kept only when that text and its newline fit the limit its
    // reads take; otherwise the results are read from the logs and the trace.
    const text = JSON.stringify({ schema: USAGE_RECORDING_SCHEMA, counts: entry.record.counts, requests });
    if (Buffer.byteLength(text) < USAGE_RECORDING_LIMITS.indexBytes) {
      await writeJsonText(path.join(entry.directory, "index.json"), text);
    }
  }

  return Object.freeze({
    changeEndingState,
    changeState,
    dismiss,
    publish,
    refreshFromReader,
    unreadyTracers,
    writeIndex,
    writeRecord
  });
}

/** @typedef {ReturnType<typeof createRecordingRecords>} RecordingRecords */

export { createRecordingRecords, isoTime, publicRecording };
