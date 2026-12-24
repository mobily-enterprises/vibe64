// The session work child's operations, which sessionWorkOperationCommand.js runs one per process: each one's Git
// work, through the runner the caller gives, and the answer the child writes for its parent.
import { AppError } from "@jskit-ai/kernel/server/runtime/errors";
import {
  applySessionWorkUpdateDirect,
  captureSessionWorkUpdateCheckpointDirect,
  checkSessionUpdatesDirect,
  prepareSessionWorkBringInDirect,
  prepareSessionWorkUpdateDirect,
  regenerateSessionWorkUpdateDirect
} from "./sessionWorkUpdate.js";
import { inspectSessionUpdateFailureDirect } from "./sessionWorkUpdateRecovery.js";
import { recordSessionPassFinishedDirect } from "./sessionPassRecords.js";
import {
  captureSessionWorkSaveCheckpointDirect,
  inspectSessionChangeDiffDirect,
  inspectSessionChangesDirect,
  inspectSessionWorkDirect,
  prepareSessionWorkSaveMessageDirect,
  refreshSessionWorkSaveCacheDirect,
  saveSessionWorkDirect
} from "./sessionWorkSave.js";

// Genesis's pass-finished record (@local/vibe64-genesis's recordGenesisPassFinished), loaded only by the operation
// that asks for it.
async function recordGenesisPassFinished(options) {
  const genesis = await import("@local/vibe64-genesis/server");
  return genesis.recordGenesisPassFinished(options);
}

const OPERATION_IMPLEMENTATIONS = {
  "change-diff": inspectSessionChangeDiffDirect,
  "changes": inspectSessionChangesDirect,
  "check-updates": checkSessionUpdatesDirect,
  // A completed plan Vibe64 archived: Genesis records its ledger's pass, or the pass its request ran, if it ran one, and
  // commits that record in the session's source, as the session's own Git identity (serviceSessionWork.js's
  // finishArchivedPlan).
  "pass-finished": (input, { recordPassFinished }) => recordSessionPassFinishedDirect(input, recordPassFinished),
  "save": async (input) => {
    const { refreshGenesisCities } = await import("@local/vibe64-genesis/server");
    return saveSessionWorkDirect({
      ...input,
      deferCacheMaintenance: true,
      refreshDerivedArtifacts: refreshGenesisCities
    });
  },
  "save-checkpoint": captureSessionWorkSaveCheckpointDirect,
  "save-maintenance": refreshSessionWorkSaveCacheDirect,
  "save-message": prepareSessionWorkSaveMessageDirect,
  "work": inspectSessionWorkDirect,
  "update-failure": inspectSessionUpdateFailureDirect,
  "update-checkpoint": captureSessionWorkUpdateCheckpointDirect,
  "update-prepare": prepareSessionWorkUpdateDirect,
  "update-bring-in-prepare": prepareSessionWorkBringInDirect,
  "update-derived": async (input) => {
    const { refreshGenesisCities } = await import("@local/vibe64-genesis/server");
    return regenerateSessionWorkUpdateDirect({ ...input, refreshDerivedArtifacts: refreshGenesisCities });
  },
  "update-apply": applySessionWorkUpdateDirect
};

/**
 * The failure the parent rethrows: a refusal keeps its status, code and message code; any other failure is a 500.
 * @param {unknown} error
 */
function errorResponse(error) {
  return {
    error: {
      code: String(error?.code || "vibe64_session_work_operation_failed"),
      details: error?.details && typeof error.details === "object" && !Array.isArray(error.details)
        ? error.details
        : {},
      message: String(error?.message || "Session repository operation failed."),
      ...(error?.messageCode ? { messageCode: error.messageCode, messageParams: error.messageParams } : {}),
      status: error instanceof AppError ? error.status : 500
    },
    ok: false
  };
}

const MAX_INPUT_BYTES = 1024 * 1024;

/**
 * The session work child's request, read whole from its input (at most MAX_INPUT_BYTES) and parsed. Its bytes are
 * decoded once, all together: a pipe read can end inside a character of several bytes.
 * @param {AsyncIterable<Buffer | string>} input the child's stdin
 */
async function readSessionWorkOperationInput(input) {
  const chunks = [];
  let bytes = 0;
  for await (const chunk of input) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk || ""), "utf8");
    bytes += buffer.length;
    if (bytes > MAX_INPUT_BYTES) {
      throw new Error("Session repository operation input is too large.");
    }
    chunks.push(buffer);
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
}

/**
 * One operation of the session work child, answered as the child writes it: `{ ok: true, value }`, or the failure.
 * @param {{ operation?: string, input?: object }} payload the child's request, without its host profile
 * @param {{ runCommand: (request: object) => Promise<object>,
 *   recordPassFinished?: (options: { projectRoot: string, pass?: string, request?: string }) => Promise<object> }} options
 *   how its Git commands run, and Genesis's pass-finished record (Genesis's own unless a test stands in for it)
 */
async function performSessionWorkOperation(payload, { runCommand, recordPassFinished = recordGenesisPassFinished }) {
  try {
    const implementation = OPERATION_IMPLEMENTATIONS[String(payload?.operation || "")];
    if (!implementation) {
      const error = new Error("Unsupported session repository operation.");
      error.code = "vibe64_session_work_operation_unsupported";
      throw error;
    }
    const value = await implementation({
      ...(payload.input && typeof payload.input === "object" ? payload.input : {}),
      runCommand
    }, { recordPassFinished });
    return { ok: true, value };
  } catch (error) {
    return errorResponse(error);
  }
}

export { errorResponse as sessionWorkOperationFailure, performSessionWorkOperation, readSessionWorkOperationInput };
