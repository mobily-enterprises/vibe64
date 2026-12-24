import { savedAssistantRouting } from "@local/vibe64-runtime/shared/assistantRouting";
import crypto from "node:crypto";
import { BROWSER_KEY_PATTERN } from "./inputPatterns.js";

import { isPlainObject, vibe64Error } from "@local/vibe64-core/server/core";
import {
  defineVibe64AssistantSelection
} from "@local/vibe64-runtime/shared";
import {
  SESSION_RENEWAL_MAX_HANDOVER_CHARACTERS,
  normalizeSessionRenewalHandoverDraft
} from "@local/vibe64-terminals/server/sessionRenewalHandover";
import { toText } from "@jskit-ai/kernel/shared/support/normalize";

/** @typedef {import("@local/vibe64-runtime/server/runtime").Vibe64SessionRuntime} Vibe64SessionRuntime */

const SESSION_RENEWAL_KIND = "vibe64.session_renewal";
const SESSION_RENEWAL_SCHEMA_VERSION = 1;

const SESSION_RENEWAL_STAGE = Object.freeze({
  CANCELLED: "cancelled",
  CANCELLING: "cancelling",
  COMPLETED: "completed",
  DRAFT_GENERATING: "draft_generating",
  DRAFT_READY: "draft_ready",
  FAILURE_RESTORING: "failure_restoring",
  OLD_ARCHIVING: "old_archiving",
  OLD_QUIESCING: "old_quiescing",
  SUCCESSOR_ACKNOWLEDGED: "successor_acknowledged",
  SUCCESSOR_ACTIVATING: "successor_activating",
  SUCCESSOR_CREATING: "successor_creating",
  SUCCESSOR_DISCARDING: "successor_discarding",
  SUCCESSOR_SEEDING: "successor_seeding",
  SUCCESSOR_SETUP: "successor_setup"
});

const SESSION_RENEWAL_STATUS = Object.freeze({
  CANCELLED: "cancelled",
  COMPLETED: "completed",
  FAILED: "failed",
  REVIEW: "review",
  RUNNING: "running"
});

const SESSION_RENEWAL_STAGES = new Set(Object.values(SESSION_RENEWAL_STAGE));
const SESSION_RENEWAL_STATUSES = new Set(Object.values(SESSION_RENEWAL_STATUS));
const SESSION_RENEWAL_MAINTENANCE_STATUSES = new Set([
  "completed",
  "failed",
  "pending"
]);
const SESSION_RENEWAL_MAINTENANCE_STEP = Object.freeze({
  ADMISSION_THAWED: "admissionThawed",
  ARCHIVE_FINALIZED: "archiveFinalized",
  ATTACHMENTS_RELEASED: "attachmentsReleased",
  PREDECESSOR_PROCESS_PROOF_RELEASED: "predecessorProcessProofReleased",
  RESOURCES_RELEASED: "resourcesReleased",
  SOURCE_REMOVED: "sourceRemoved",
  SUCCESSOR_FINALIZED: "successorFinalized"
});
const SESSION_RENEWAL_MAINTENANCE_STEPS = Object.freeze(
  Object.values(SESSION_RENEWAL_MAINTENANCE_STEP)
);

/**
 * A renewal-state refusal at its status, or, at 500, a server fault: a plain
 * Error whose message HTTP hides, still carrying its code.
 * @param {string} message
 * @param {string} code
 * @param {{ details?: Record<string, unknown>, statusCode?: number }} [options]
 */
function renewalStateError(message, code, options = {}) {
  const {
    details,
    statusCode = 409
  } = options;
  return statusCode === 500
    ? Object.assign(new Error(message), { code })
    : vibe64Error(message, code, { status: statusCode, ...(details ? { details } : {}) });
}

function renewalTimestamp(value = "") {
  const timestamp = toText(value);
  if (!timestamp || !Number.isFinite(Date.parse(timestamp))) {
    throw renewalStateError(
      "Session renewal has an invalid timestamp.",
      "vibe64_session_renewal_timestamp_invalid",
      { statusCode: 500 }
    );
  }
  return timestamp;
}

function renewalOperationKey(value = "") {
  const key = toText(value);
  if (!BROWSER_KEY_PATTERN.test(key)) {
    throw renewalStateError(
      "Session renewal requires a valid operation key.",
      "vibe64_session_renewal_operation_key_invalid",
      { statusCode: 400 }
    );
  }
  return key;
}

function renewalHandoverText(value = "", options = {}) {
  const {
    allowEmpty = true
  } = options;
  const { characterCount, handover, problem } = normalizeSessionRenewalHandoverDraft(value);
  const details = { characterCount, maximumCharacters: SESSION_RENEWAL_MAX_HANDOVER_CHARACTERS };
  if (problem === "control_character") {
    throw renewalStateError(
      "Session handover must be plain text without control characters.",
      "vibe64_session_renewal_handover_invalid",
      { details, statusCode: 400 }
    );
  }
  if (problem === "too_long") {
    throw renewalStateError(
      `Session handover text cannot exceed ${SESSION_RENEWAL_MAX_HANDOVER_CHARACTERS.toLocaleString("en")} characters.`,
      "vibe64_session_renewal_handover_too_long",
      { details, statusCode: 400 }
    );
  }
  if (!allowEmpty && !handover.trim()) {
    throw renewalStateError(
      "Write or generate a handover before renewing this session.",
      "vibe64_session_renewal_handover_missing",
      { statusCode: 400 }
    );
  }
  return handover;
}

function renewalHandoverHash(value = "") {
  return crypto.createHash("sha256")
    .update(renewalHandoverText(value), "utf8")
    .digest("hex");
}

function renewalDraft(value = {}, options = {}) {
  const {
    allowEmpty = true
  } = options;
  const draft = isPlainObject(value) ? value : {};
  const handover = renewalHandoverText(draft.text, { allowEmpty });
  const revision = Number(draft.revision);
  if (!Number.isSafeInteger(revision) || revision < 1) {
    throw renewalStateError(
      "Session renewal draft has an invalid revision.",
      "vibe64_session_renewal_draft_revision_invalid",
      { statusCode: 500 }
    );
  }
  const hash = renewalHandoverHash(handover);
  if (toText(draft.hash) !== hash) {
    throw renewalStateError(
      "Session renewal draft integrity check failed.",
      "vibe64_session_renewal_draft_integrity_failed",
      { statusCode: 500 }
    );
  }
  return {
    hash,
    origin: ["edited", "generated", "manual"].includes(toText(draft.origin))
      ? toText(draft.origin)
      : "manual",
    revision,
    text: handover,
    updatedAt: renewalTimestamp(draft.updatedAt)
  };
}

function renewalActor(value = null) {
  if (!isPlainObject(value)) {
    return null;
  }
  const actor = {
    id: toText(value.id),
    name: toText(value.name)
  };
  return actor.id || actor.name ? actor : null;
}

function renewalCommit(value = null, options = {}) {
  const {
    sessionId = "",
    successorSessionId = ""
  } = options;
  if (!isPlainObject(value)) {
    return null;
  }
  const normalized = {
    committedAt: renewalTimestamp(value.committedAt),
    selectedBeforeArchive: toText(value.selectedBeforeArchive),
    sourceSessionId: toText(value.sourceSessionId),
    successorSessionId: toText(value.successorSessionId),
    successorWillBeSelected: value.successorWillBeSelected === true
  };
  if (
    normalized.sourceSessionId !== toText(sessionId) ||
    normalized.successorSessionId !== toText(successorSessionId) ||
    ![normalized.sourceSessionId, "none"].includes(normalized.selectedBeforeArchive)
  ) {
    throw renewalStateError(
      "Session renewal has an invalid commit marker.",
      "vibe64_session_renewal_commit_marker_invalid",
      { statusCode: 500 }
    );
  }
  return normalized;
}

function renewalMaintenance(value = null, commit = null) {
  if (!commit || !isPlainObject(value)) {
    return null;
  }
  const status = toText(value.status);
  const attempt = Number(value.attempt || 0);
  const steps = isPlainObject(value.steps) ? value.steps : {};
  if (
    !SESSION_RENEWAL_MAINTENANCE_STATUSES.has(status) ||
    !Number.isSafeInteger(attempt) ||
    attempt < 0 ||
    SESSION_RENEWAL_MAINTENANCE_STEPS.some((name) => (
      Object.hasOwn(steps, name) && typeof steps[name] !== "boolean"
    ))
  ) {
    throw renewalStateError(
      "Session renewal has invalid post-commit maintenance state.",
      "vibe64_session_renewal_maintenance_invalid",
      { statusCode: 500 }
    );
  }
  const normalizedSteps = Object.fromEntries(
    SESSION_RENEWAL_MAINTENANCE_STEPS.map((name) => [name, steps[name] === true])
  );
  if (
    status === "completed" &&
    Object.values(normalizedSteps).some((completed) => !completed)
  ) {
    throw renewalStateError(
      "Completed session-renewal maintenance has unfinished work.",
      "vibe64_session_renewal_maintenance_unfinished",
      { statusCode: 500 }
    );
  }
  return {
    attempt,
    error: isPlainObject(value.error) ? value.error : null,
    status,
    steps: normalizedSteps,
    updatedAt: renewalTimestamp(value.updatedAt)
  };
}

function normalizeSessionRenewalState(value = {}, options = {}) {
  const {
    expectedSessionId = ""
  } = options;
  if (
    !isPlainObject(value) ||
    value.kind !== SESSION_RENEWAL_KIND ||
    Number(value.schemaVersion) !== SESSION_RENEWAL_SCHEMA_VERSION
  ) {
    throw renewalStateError(
      "Session renewal state is invalid.",
      "vibe64_session_renewal_state_invalid",
      { statusCode: 500 }
    );
  }
  const sessionId = toText(value.sessionId);
  if (!sessionId || (expectedSessionId && sessionId !== toText(expectedSessionId))) {
    throw renewalStateError(
      "Session renewal state belongs to a different session.",
      "vibe64_session_renewal_state_session_mismatch",
      { statusCode: 500 }
    );
  }
  const stage = toText(value.stage);
  const status = toText(value.status);
  const revision = Number(value.revision);
  if (!SESSION_RENEWAL_STAGES.has(stage) || !SESSION_RENEWAL_STATUSES.has(status)) {
    throw renewalStateError(
      "Session renewal state has an invalid lifecycle.",
      "vibe64_session_renewal_lifecycle_invalid",
      { statusCode: 500 }
    );
  }
  if (!Number.isSafeInteger(revision) || revision < 1) {
    throw renewalStateError(
      "Session renewal state has an invalid revision.",
      "vibe64_session_renewal_revision_invalid",
      { statusCode: 500 }
    );
  }
  const normalized = {
    ...value,
    actor: renewalActor(value.actor) || {},
    ...(value.confirmedBy ? { confirmedBy: renewalActor(value.confirmedBy) } : {}),
    ...(value.continuedBy ? { continuedBy: renewalActor(value.continuedBy) } : {}),
    createdAt: renewalTimestamp(value.createdAt),
    kind: SESSION_RENEWAL_KIND,
    operationKey: renewalOperationKey(value.operationKey),
    ...(value.predecessorArchivedAt
      ? { predecessorArchivedAt: renewalTimestamp(value.predecessorArchivedAt) }
      : {}),
    renewalId: toText(value.renewalId),
    revision,
    schemaVersion: SESSION_RENEWAL_SCHEMA_VERSION,
    sessionId,
    stage,
    status,
    updatedAt: renewalTimestamp(value.updatedAt)
  };
  if (!normalized.renewalId) {
    throw renewalStateError(
      "Session renewal state has no renewal id.",
      "vibe64_session_renewal_id_missing",
      { statusCode: 500 }
    );
  }
  if (value.draft) {
    normalized.draft = renewalDraft(value.draft, {
      allowEmpty: stage === SESSION_RENEWAL_STAGE.DRAFT_READY
    });
  }
  if (value.approved) {
    normalized.approved = renewalDraft(value.approved, { allowEmpty: false });
  }
  if (isPlainObject(value.successor)) {
    normalized.successor = {
      ...value.successor,
      ...(value.successor.assistantRouting ? { assistantRouting: savedAssistantRouting(value.successor.assistantRouting) } : {}),
      ...(value.successor.assistantSelection
        ? {
            assistantSelection: defineVibe64AssistantSelection(
              value.successor.assistantSelection
            )
          }
        : {})
    };
  }
  const successorSessionId = toText(value.successor?.sessionId);
  const commit = renewalCommit(value.commit, {
    sessionId,
    successorSessionId
  });
  if (commit) {
    normalized.commit = commit;
    normalized.maintenance = renewalMaintenance(value.maintenance, commit);
    if (!normalized.maintenance) {
      throw renewalStateError(
        "Committed session renewal has no maintenance ledger.",
        "vibe64_session_renewal_maintenance_missing",
        { statusCode: 500 }
      );
    }
  }
  if (commit && !(
    (
      stage === SESSION_RENEWAL_STAGE.SUCCESSOR_ACTIVATING &&
      status === SESSION_RENEWAL_STATUS.RUNNING
    ) || (
      stage === SESSION_RENEWAL_STAGE.COMPLETED &&
      status === SESSION_RENEWAL_STATUS.COMPLETED
    )
  )) {
    throw renewalStateError(
      "Session renewal has a commit marker outside its forward-only completion boundary.",
      "vibe64_session_renewal_commit_marker_out_of_bounds",
      { statusCode: 500 }
    );
  }
  if (normalized.predecessorArchivedAt && !commit) {
    throw renewalStateError(
      "Session renewal claims a predecessor archive before its commit marker.",
      "vibe64_session_renewal_archive_claim_before_commit",
      { statusCode: 500 }
    );
  }
  const lifecycleValid = (
    status === SESSION_RENEWAL_STATUS.CANCELLED &&
    stage === SESSION_RENEWAL_STAGE.CANCELLED
  ) || (
    status === SESSION_RENEWAL_STATUS.COMPLETED &&
    stage === SESSION_RENEWAL_STAGE.COMPLETED &&
    Boolean(normalized.approved)
  ) || (
    status === SESSION_RENEWAL_STATUS.REVIEW &&
    stage === SESSION_RENEWAL_STAGE.DRAFT_READY &&
    Boolean(normalized.draft)
  ) || (
    [SESSION_RENEWAL_STATUS.RUNNING, SESSION_RENEWAL_STATUS.FAILED].includes(status) &&
    ![
      SESSION_RENEWAL_STAGE.CANCELLED,
      SESSION_RENEWAL_STAGE.COMPLETED,
      SESSION_RENEWAL_STAGE.DRAFT_READY
    ].includes(stage) &&
    (
      stage === SESSION_RENEWAL_STAGE.DRAFT_GENERATING ||
      Boolean(normalized.approved)
    )
  );
  if (!lifecycleValid) {
    throw renewalStateError(
      "Session renewal state has an inconsistent lifecycle.",
      "vibe64_session_renewal_lifecycle_inconsistent",
      { statusCode: 500 }
    );
  }
  if (
    status === SESSION_RENEWAL_STATUS.COMPLETED &&
    (!normalized.commit || !successorSessionId)
  ) {
    throw renewalStateError(
      "Completed session renewal has no durable commit marker.",
      "vibe64_session_renewal_completed_commit_marker_missing",
      { statusCode: 500 }
    );
  }
  return normalized;
}

function createSessionRenewalState({
  actor = {},
  at = new Date().toISOString(),
  operationKey = "",
  renewalId = crypto.randomUUID(),
  sessionId = ""
} = {}) {
  const timestamp = renewalTimestamp(at);
  return normalizeSessionRenewalState({
    actor: {
      id: toText(actor.id),
      name: toText(actor.name)
    },
    createdAt: timestamp,
    error: null,
    kind: SESSION_RENEWAL_KIND,
    operationKey: renewalOperationKey(operationKey),
    renewalId: toText(renewalId),
    revision: 1,
    schemaVersion: SESSION_RENEWAL_SCHEMA_VERSION,
    sessionId: toText(sessionId),
    stage: SESSION_RENEWAL_STAGE.DRAFT_GENERATING,
    status: SESSION_RENEWAL_STATUS.RUNNING,
    updatedAt: timestamp
  }, { expectedSessionId: sessionId });
}

function createSessionRenewalDraft(text = "", options = {}) {
  const {
    at = new Date().toISOString(),
    origin = "manual",
    revision = 1
  } = options;
  const handover = renewalHandoverText(text);
  return renewalDraft({
    hash: renewalHandoverHash(handover),
    origin,
    revision,
    text: handover,
    updatedAt: renewalTimestamp(at)
  });
}

/**
 * The renewal a change names by its operation key: a session with no renewal
 * (`state` null) refuses as not found, another renewal as a conflict.
 * @param {object | null} state
 * @param {string} [operationKey]
 */
function assertSessionRenewalOperation(state, operationKey = "") {
  const expected = renewalOperationKey(operationKey);
  if (!state) {
    throw renewalStateError(
      "This session has no renewal to change.",
      "vibe64_session_renewal_not_found",
      { statusCode: 404 }
    );
  }
  if (toText(state.operationKey) !== expected) {
    throw renewalStateError(
      "Another session renewal operation is already in progress.",
      "vibe64_session_renewal_operation_conflict",
      {
        details: {
          currentRenewalId: toText(state.renewalId)
        }
      }
    );
  }
  return state;
}

function assertSessionRenewalDraftVersion(state = {}, options = {}) {
  const {
    expectedHash = "",
    expectedRevision = 0
  } = options;
  const revision = Number(expectedRevision);
  const hash = toText(expectedHash);
  if (
    !state.draft ||
    !Number.isSafeInteger(revision) ||
    revision < 1 ||
    revision !== state.draft.revision ||
    !hash ||
    hash !== state.draft.hash
  ) {
    throw renewalStateError(
      "The handover changed in another tab. Review the latest draft before continuing.",
      "vibe64_session_renewal_draft_stale",
      {
        details: state.draft
          ? { hash: state.draft.hash, revision: state.draft.revision }
          : null
      }
    );
  }
  return state.draft;
}

/**
 * @param {Vibe64SessionRuntime} runtime
 * @param {string} [sessionId]
 */
async function readSessionRenewalState(runtime, sessionId = "") {
  const raw = await runtime.store.readSessionRenewalStateRecord(sessionId);
  if (!toText(raw)) {
    return null;
  }
  try {
    return normalizeSessionRenewalState(JSON.parse(raw), {
      expectedSessionId: sessionId
    });
  } catch (error) {
    if (toText(error?.code).startsWith("vibe64_session_renewal_")) {
      throw error;
    }
    throw renewalStateError(
      "Session renewal state is not readable.",
      "vibe64_session_renewal_state_unreadable",
      { statusCode: 500 }
    );
  }
}

/**
 * @param {Vibe64SessionRuntime} runtime
 * @param {string} [sessionId]
 * @param {object} [value]
 */
async function writeSessionRenewalState(runtime, sessionId = "", value = {}) {
  const state = normalizeSessionRenewalState(value, {
    expectedSessionId: sessionId
  });
  await runtime.store.writeSessionRenewalStateRecord(sessionId, state);
  return state;
}

/**
 * @param {Vibe64SessionRuntime} runtime
 * @param {string} [sessionId]
 * @param {(state: object) => object | Promise<object>} operation
 */
async function mutateSessionRenewalState(runtime, sessionId, operation) {
  return runtime.store.runSessionRenewalStateExclusive(sessionId, async () => {
    const current = await readSessionRenewalState(runtime, sessionId);
    const next = await operation(current);
    if (next === undefined) {
      return current;
    }
    return writeSessionRenewalState(runtime, sessionId, {
      ...next,
      revision: current ? current.revision + 1 : Number(next.revision) || 1
    });
  });
}

function publicSessionRenewalState(value = null) {
  if (!value) {
    return null;
  }
  const state = normalizeSessionRenewalState(value, {
    expectedSessionId: value.sessionId
  });
  return {
    actor: state.actor,
    basis: isPlainObject(state.basis) ? state.basis : null,
    createdAt: state.createdAt,
    draft: state.draft || null,
    error: isPlainObject(state.error) ? state.error : null,
    manualRequired: state.manualRequired === true,
    manualTemplateHash: toText(state.manualTemplateHash) || null,
    maintenance: state.maintenance
      ? {
          error: state.maintenance.error,
          status: state.maintenance.status,
          updatedAt: state.maintenance.updatedAt
        }
      : null,
    operationKey: state.operationKey,
    predecessorArchivedAt: toText(state.predecessorArchivedAt) || null,
    renewalId: state.renewalId,
    revision: state.revision,
    sessionId: state.sessionId,
    stage: state.stage,
    status: state.status,
    successor: isPlainObject(state.successor)
      ? {
          sessionId: toText(state.successor.sessionId),
          acknowledgedAt: toText(state.successor.acknowledgedAt),
          availableAt: toText(state.successor.availableAt)
        }
      : null,
    updatedAt: state.updatedAt
  };
}

const __testables = Object.freeze({ normalizeSessionRenewalState, renewalHandoverHash });

export {
  SESSION_RENEWAL_MAINTENANCE_STEP,
  SESSION_RENEWAL_STAGE,
  SESSION_RENEWAL_STATUS,
  assertSessionRenewalDraftVersion,
  assertSessionRenewalOperation,
  createSessionRenewalDraft,
  createSessionRenewalState,
  mutateSessionRenewalState,
  publicSessionRenewalState,
  readSessionRenewalState,
  renewalHandoverText,
  writeSessionRenewalState,
  __testables
};
