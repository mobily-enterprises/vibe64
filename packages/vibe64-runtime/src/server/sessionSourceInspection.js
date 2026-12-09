import { vibe64Error } from "@local/vibe64-core/server/core";
import { toText } from "@jskit-ai/kernel/shared/support/normalize";

const SOURCE_INSPECTION_KINDS = Object.freeze({
  MERGE_CONFLICT: "merge_conflict",
  PLATFORM_ERROR: "platform_error"
});

/**
 * What a failed source inspection shows. A Git conflict is the person's to resolve; any other failure says only that
 * Vibe64 could not inspect the application, and keeps what actually failed (`cause`, such as the command's own error:
 * "Command failed with ENOENT: git …") beside that message, so the refusal it leads to and whoever reads it (a log, a
 * test's failure) name the cause rather than the person-facing sentence alone.
 * @param {{ merge?: { conflictedFiles?: string[] } | null, cause?: unknown }} [failure]
 */
function sourceInspectionFailure({
  merge = null,
  cause = null
} = {}) {
  const conflictedFiles = Array.isArray(merge?.conflictedFiles)
    ? merge.conflictedFiles.map(toText).filter(Boolean)
    : [];
  if (conflictedFiles.length > 0) {
    return {
      error: {
        code: "vibe64_source_merge_conflict",
        message: "The application source has unresolved Git conflicts."
      },
      kind: SOURCE_INSPECTION_KINDS.MERGE_CONFLICT,
      merge: {
        conflictedFiles
      }
    };
  }
  const causeText = toText(cause?.message ?? cause);
  return {
    error: {
      code: "vibe64_source_inspection_unavailable",
      message: "Vibe64 could not inspect this application right now.",
      ...(causeText ? { cause: causeText } : {})
    },
    kind: SOURCE_INSPECTION_KINDS.PLATFORM_ERROR
  };
}

function sourceInspectionDisabledReason(inspection = {}) {
  if (inspection.kind === SOURCE_INSPECTION_KINDS.MERGE_CONFLICT) {
    return "Resolve the source conflicts before changing this session source.";
  }
  return "Application inspection must recover before changing this session source.";
}

function sourceInspectionBlockedError(inspection = {}) {
  const cause = toText(inspection.error?.cause);
  const error = vibe64Error(
    toText(inspection.error?.message) || sourceInspectionDisabledReason(inspection),
    toText(inspection.error?.code) || "vibe64_source_inspection_unavailable",
    cause ? { cause, details: { cause } } : {}
  );
  error.sourceInspection = inspection;
  return error;
}

function assertSourceInspectionHealthy(inspection = null) {
  if (inspection?.status === "error") {
    throw sourceInspectionBlockedError(inspection);
  }
}

export {
  assertSourceInspectionHealthy,
  sourceInspectionFailure
};
