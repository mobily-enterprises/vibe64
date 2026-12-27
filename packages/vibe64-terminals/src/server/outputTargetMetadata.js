// What a session records about its launched output target, Preview stop and Preview sleep, and reading and clearing it.

import { serializeLaunchRestartBaseline } from "./launchRestart.js";
import { forgetSleepingPreviews, recordSleepingPreview } from "./previewSleepRecord.js";

/** @typedef {import("@local/vibe64-runtime/server/types").Vibe64SessionStore} Vibe64SessionStore */

const OUTPUT_METADATA = Object.freeze({
  agentHref: "output_target_agent_href",
  href: "output_target_open_href",
  id: "output_target_id",
  kind: "output_target_open_kind",
  label: "output_target_label",
  openLabel: "output_target_open_label",
  previewAuth: "output_target_preview_auth",
  parameters: "output_target_parameters",
  restartBaseline: "output_target_restart_baseline",
  sessionRoot: "output_target_session_root",
  startedAt: "output_target_started_at",
  terminalId: "output_target_terminal_id"
});
const OUTPUT_METADATA_NAMES = Object.freeze(Object.values(OUTPUT_METADATA));
const PREVIEW_STOPPED_METADATA = "output_target_preview_stopped";
const PREVIEW_STOP_ERROR_METADATA = "output_target_preview_stop_error";
// Why Vibe64 stopped the Preview itself, in words the Preview shows while it stays stopped; a Start clears it.
const PREVIEW_STOP_REASON_METADATA = "output_target_preview_stop_reason";
// When idle cleanup put the running Preview to sleep (an ISO time, else empty), the public origin its sleeping
// proxy keeps listening at, so a server restart listens there again, and the hash of the access token it had
// (launchPreviewAccess.js; never the token), so the sleeping proxy a restart gives it still admits the browsers that
// held it. Sleep is no Stop: a Start, a Stop, a wake or a Close clears it. Its project's sleeping Previews record
// (previewSleepRecord.js) names the session while it sleeps at a public origin.
const PREVIEW_ASLEEP_METADATA = "output_target_preview_asleep";
const PREVIEW_ASLEEP_ORIGIN_METADATA = "output_target_preview_asleep_origin";
const PREVIEW_ASLEEP_TOKEN_HASH_METADATA = "output_target_preview_asleep_token_hash";
// The restore a finished browser test leaves waiting for the agent's turn to end (outputTargetPreviewTests.js): the test
// target it waits over and the person's saved target, as JSON, so a server restart hands that target back.
const PREVIEW_RESTORE_METADATA = "output_target_preview_restore";

function normalizeOpenTarget(value = {}) {
  return {
    href: String(value.href || "").trim(),
    kind: String(value.kind || "url").trim() || "url",
    label: String(value.label || "Open").trim() || "Open"
  };
}

function launchIsReady(metadata = {}) {
  return metadata.launchReady === true || metadata.launchReady === "true";
}

function openTargetFromMetadata(metadata = {}) {
  const href = String(metadata[OUTPUT_METADATA.href] || "").trim();
  if (!href) {
    return null;
  }
  return normalizeOpenTarget({
    href,
    kind: metadata[OUTPUT_METADATA.kind],
    label: metadata[OUTPUT_METADATA.openLabel]
  });
}

function outputTargetFromMetadata(metadata = {}) {
  const id = String(metadata[OUTPUT_METADATA.id] || "").trim();
  if (!id) {
    return null;
  }
  return {
    id,
    outputParameters: JSON.parse(metadata[OUTPUT_METADATA.parameters] || "{}"),
    agentHref: String(metadata[OUTPUT_METADATA.agentHref] || "").trim(),
    label: String(metadata[OUTPUT_METADATA.label] || id).trim() || id,
    openTarget: openTargetFromMetadata(metadata),
    startedAt: String(metadata[OUTPUT_METADATA.startedAt] || "").trim()
  };
}

function previewStopState(metadata = {}) {
  const value = metadata[PREVIEW_STOPPED_METADATA];
  if (value !== undefined && value !== "" && value !== "true" && value !== "false") {
    throw Object.assign(new Error("Saved Preview stop state is invalid. Stop Preview explicitly before retrying Start."), {
      code: "vibe64_preview_stop_state_invalid"
    });
  }
  return {
    stopped: value === "true",
    error: String(metadata[PREVIEW_STOP_ERROR_METADATA] || "").trim(),
    reason: String(metadata[PREVIEW_STOP_REASON_METADATA] || "").trim()
  };
}

/**
 * Whether idle cleanup left the session's Preview asleep: since when, the public origin it keeps listening at
 * ("" for a Preview served on this computer's own port, which a restart cannot keep), and the hash of the access
 * token it had.
 * @param {Record<string, string>} [metadata]
 * @returns {{ asleepSince: string, publicOrigin: string, tokenHash: string }}
 */
function previewSleepState(metadata = {}) {
  return {
    asleepSince: String(metadata[PREVIEW_ASLEEP_METADATA] || "").trim(),
    publicOrigin: String(metadata[PREVIEW_ASLEEP_ORIGIN_METADATA] || "").trim(),
    tokenHash: String(metadata[PREVIEW_ASLEEP_TOKEN_HASH_METADATA] || "").trim()
  };
}

/**
 * Records the Preview asleep since `asleepSince`, at `publicOrigin`, with the hash of the access token it had
 * (`tokenHash`), or, given no time, awake. It never sets stopped. A sleep at a public origin, which a restart listens at
 * again, is named in the project's sleeping Previews record before it is written; any other leaves the record without
 * the session once written (writeSleepingPreviewRecord).
 * @param {Vibe64SessionStore} store
 * @param {string} sessionId
 * @param {{ asleepSince?: string, publicOrigin?: string, tokenHash?: string }} options
 */
async function writePreviewSleepState(store, sessionId, { asleepSince = "", publicOrigin = "", tokenHash = "" }) {
  const listening = Boolean(asleepSince && String(publicOrigin || "").trim());
  if (listening) await writeSleepingPreviewRecord(store, sessionId, { asleep: true });
  await store.mutateSession(sessionId, async () => {
    await store.writeMetadataValue(sessionId, PREVIEW_ASLEEP_METADATA, String(asleepSince || ""));
    await store.writeMetadataValue(sessionId, PREVIEW_ASLEEP_ORIGIN_METADATA, asleepSince ? String(publicOrigin || "") : "");
    await store.writeMetadataValue(sessionId, PREVIEW_ASLEEP_TOKEN_HASH_METADATA, asleepSince ? String(tokenHash || "") : "");
  });
  if (!listening) await writeSleepingPreviewRecord(store, sessionId, { asleep: false });
}

/**
 * Names the session in its project's sleeping Previews record (`asleep`), or removes it. A record that cannot be read
 * is left as it is, with a warning, and never fails the sleep, Start, Stop or Close that changes the session: the
 * metadata is the truth, and the restart's recovery reports that record.
 * @param {Vibe64SessionStore} store
 * @param {string} sessionId
 * @param {{ asleep: boolean }} change
 */
async function writeSleepingPreviewRecord(store, sessionId, { asleep }) {
  const projectRuntimeRoot = store.paths().stateRoot;
  try {
    if (asleep) await recordSleepingPreview(projectRuntimeRoot, sessionId);
    else await forgetSleepingPreviews(projectRuntimeRoot, [sessionId]);
  } catch (error) {
    console.warn(`Vibe64 Preview sleep: the sleeping Previews record of ${projectRuntimeRoot} could not ${asleep ? "name" : "drop"} ${sessionId}: ${error?.message || error}`);
  }
}

/**
 * Records a Stop, or a Start's end of one; either way the Preview is no longer asleep, and a sleep it ends leaves the
 * project's sleeping Previews record.
 * @param {Vibe64SessionStore} store
 * @param {string} sessionId
 * @param {object} options
 * @param {boolean} options.stopped
 * @param {string} [options.error] why the stop's cleanup failed; a Start is refused until Stop succeeds
 * @param {string} [options.reason] why Vibe64 stopped the Preview itself; it refuses no Start
 */
async function writePreviewStopState(store, sessionId, { stopped, error = "", reason = "" }) {
  let wasAsleep = false;
  await store.mutateSession(sessionId, async () => {
    wasAsleep = Boolean(String(await store.readMetadataValue(sessionId, PREVIEW_ASLEEP_METADATA) || "").trim());
    await store.writeMetadataValue(sessionId, PREVIEW_STOPPED_METADATA, stopped ? "true" : "false");
    await store.writeMetadataValue(sessionId, PREVIEW_STOP_ERROR_METADATA, String(error || ""));
    await store.writeMetadataValue(sessionId, PREVIEW_STOP_REASON_METADATA, String(reason || ""));
    await store.writeMetadataValue(sessionId, PREVIEW_ASLEEP_METADATA, "");
    await store.writeMetadataValue(sessionId, PREVIEW_ASLEEP_ORIGIN_METADATA, "");
    await store.writeMetadataValue(sessionId, PREVIEW_ASLEEP_TOKEN_HASH_METADATA, "");
  });
  if (wasAsleep) await writeSleepingPreviewRecord(store, sessionId, { asleep: false });
}

/**
 * The record of a saved target: its id, label and parameters.
 * @param {{ id: string, label?: string, outputParameters?: object }} target
 */
function savedTargetMetadata(target) {
  return {
    [OUTPUT_METADATA.id]: target.id,
    [OUTPUT_METADATA.label]: target.label || target.id,
    [OUTPUT_METADATA.parameters]: JSON.stringify(target.outputParameters || {})
  };
}

/**
 * Makes a target the session's saved target, with its label and parameters.
 * @param {Vibe64SessionStore} store
 * @param {string} sessionId
 * @param {{ id: string, label?: string, outputParameters?: object }} target
 */
async function writeSavedOutputTarget(store, sessionId, target) {
  await store.mutateSession(sessionId, async () => {
    for (const [name, value] of Object.entries(savedTargetMetadata(target))) {
      await store.writeMetadataValue(sessionId, name, value);
    }
  });
}

/**
 * The restore a finished browser test left waiting, or null.
 * @param {Record<string, string>} [metadata]
 * @returns {{ testTargetId: string, target: { id: string, label: string, outputParameters: object } } | null}
 */
function previewRestoreFromMetadata(metadata = {}) {
  try {
    const restore = JSON.parse(metadata[PREVIEW_RESTORE_METADATA] || "null");
    return restore?.testTargetId && restore.target?.id ? restore : null;
  } catch {
    return null;
  }
}

/**
 * Records the restore a finished browser test leaves waiting, or, given null, removes it.
 * @param {Vibe64SessionStore} store
 * @param {string} sessionId
 * @param {{ testTargetId: string, target: { id: string, label: string, outputParameters: object } } | null} restore
 */
async function writePreviewRestore(store, sessionId, restore) {
  if (restore) await store.writeMetadataValue(sessionId, PREVIEW_RESTORE_METADATA, JSON.stringify(restore));
  else await store.deleteMetadataValue(sessionId, PREVIEW_RESTORE_METADATA);
}

/**
 * Deletes a session's launch record, keeping its saved target when `preserveSelection`; the caller holds the session's
 * lock (mutateSession).
 */
function deleteLaunchValues(store, sessionId, preserveSelection) {
  const names = preserveSelection
    ? OUTPUT_METADATA_NAMES.filter((name) => ![OUTPUT_METADATA.id, OUTPUT_METADATA.label, OUTPUT_METADATA.parameters].includes(name))
    : OUTPUT_METADATA_NAMES;
  return Promise.all(names.map((name) => store.deleteMetadataValue(sessionId, name)));
}

/**
 * @param {Vibe64SessionStore} store
 * @param {string} [sessionId]
 * @param {object} [options]
 * @param {boolean} [options.preserveSelection]
 */
async function clearLaunchMetadata(store, sessionId = "", options = {}) {
  const { preserveSelection = false } = options;
  const normalizedSessionId = String(sessionId || "").trim();
  if (!normalizedSessionId || !store) {
    return false;
  }
  await store.mutateSession(normalizedSessionId, () => deleteLaunchValues(store, normalizedSessionId, preserveSelection));
  return true;
}

/**
 * Clears the launch record only while it is still `terminalSessionId`'s, deciding again under the lock it deletes in: a
 * replacement run that recorded itself meanwhile keeps its record (26 Dec 2026, data pass: the old run's late close
 * read the id outside the lock, then deleted the replacement's record, leaving a running Preview with none). Another
 * run's record is seen first without the lock, so a close that clears nothing takes no lock, as before.
 * @param {Vibe64SessionStore} store
 * @param {string} [sessionId]
 * @param {string} [terminalSessionId]
 */
async function clearLaunchMetadataForTerminal(store, sessionId = "", terminalSessionId = "") {
  const normalizedTerminalSessionId = String(terminalSessionId || "").trim();
  const normalizedSessionId = String(sessionId || "").trim();
  if (!normalizedTerminalSessionId || !normalizedSessionId || !store) {
    return false;
  }
  const recorded = async () => String(
    await store.readMetadataValue(normalizedSessionId, OUTPUT_METADATA.terminalId) || ""
  ).trim() === normalizedTerminalSessionId;
  if (!(await recorded())) {
    return false;
  }
  let cleared = false;
  await store.mutateSession(normalizedSessionId, async () => {
    if (!(await recorded())) return;
    // A stopped or sleeping Preview keeps its saved target for the Start or wake that runs it again.
    const preserveSelection = await store.readMetadataValue(normalizedSessionId, PREVIEW_STOPPED_METADATA) === "true" ||
      Boolean(String(await store.readMetadataValue(normalizedSessionId, PREVIEW_ASLEEP_METADATA) || "").trim());
    await deleteLaunchValues(store, normalizedSessionId, preserveSelection);
    cleared = true;
  }, { changed: () => cleared });
  return cleared;
}

/**
 * The application URL the agent's own checks use, beside the browser-facing Preview.
 */
function launchAgentHref(metadata = {}) {
  return String(
    metadata.agentTargetHref ||
    metadata.targetUrl ||
    normalizeOpenTarget(metadata.openTarget || {}).href ||
    ""
  ).trim();
}

/**
 * @param {Vibe64SessionStore} store
 * @param {string} sessionId
 * @param {object} [terminalSession]
 */
async function writeLaunchMetadata(store, sessionId, terminalSession = {}) {
  const metadata = terminalSession.metadata || {};
  const openTarget = normalizeOpenTarget(metadata.openTarget || {});
  if (!metadata.outputTargetId || !openTarget.href) {
    return;
  }
  const agentHref = launchAgentHref(metadata);
  await store.mutateSession(sessionId, async () => {
    await Promise.all([
      store.writeMetadataValue(sessionId, OUTPUT_METADATA.agentHref, agentHref),
      store.writeMetadataValue(sessionId, OUTPUT_METADATA.id, metadata.outputTargetId),
      store.writeMetadataValue(sessionId, OUTPUT_METADATA.parameters, JSON.stringify(metadata.outputParameters || {})),
      store.writeMetadataValue(sessionId, OUTPUT_METADATA.label, metadata.outputTargetLabel || metadata.outputTargetId),
      store.writeMetadataValue(sessionId, OUTPUT_METADATA.kind, openTarget.kind),
      store.writeMetadataValue(sessionId, OUTPUT_METADATA.openLabel, openTarget.label),
      store.writeMetadataValue(sessionId, OUTPUT_METADATA.href, openTarget.href),
      store.writeMetadataValue(sessionId, OUTPUT_METADATA.previewAuth, metadata.previewAuth || ""),
      store.writeMetadataValue(
        sessionId,
        OUTPUT_METADATA.restartBaseline,
        serializeLaunchRestartBaseline(metadata.launchRestartBaseline)
      ),
      store.writeMetadataValue(sessionId, OUTPUT_METADATA.sessionRoot, metadata.sessionRoot || ""),
      store.writeMetadataValue(sessionId, OUTPUT_METADATA.startedAt, new Date().toISOString()),
      store.writeMetadataValue(sessionId, OUTPUT_METADATA.terminalId, terminalSession.id || "")
    ]);
  });
}

/**
 * The app servers a launch serves: its metadata's testWorkers (a browser-test run's test target), else one.
 * @param {{ metadata?: { testWorkers?: unknown[] } }} launch a running terminal or a launch spec
 */
function launchWorkerCount(launch = {}) {
  return Array.isArray(launch.metadata?.testWorkers) ? launch.metadata.testWorkers.length : 1;
}

export {
  clearLaunchMetadata,
  clearLaunchMetadataForTerminal,
  launchAgentHref,
  launchIsReady,
  launchWorkerCount,
  normalizeOpenTarget,
  OUTPUT_METADATA,
  outputTargetFromMetadata,
  previewRestoreFromMetadata,
  previewSleepState,
  previewStopState,
  savedTargetMetadata,
  writeLaunchMetadata,
  writePreviewRestore,
  writePreviewSleepState,
  writePreviewStopState,
  writeSavedOutputTarget
};
