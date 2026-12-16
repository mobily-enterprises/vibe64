import { vibe64Error as projectDeletionError } from "./core.js";
import { sanitizeLogText } from "./logging.js";

const PROJECT_DELETION_STEP_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/u;
const PROJECT_DELETION_FAILURE_CODE_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/u;
const PROJECT_DELETION_FAILURE_MESSAGE_MAX = 500;

/**
 * The first three non-empty lines of an error's message, with credentials redacted as the log redacts them, cut to
 * 500 characters: enough to say why work failed without carrying a whole command's output or its secrets.
 * @param {unknown} error
 * @returns {string}
 */
function errorFirstLines(error) {
  return String(error?.message || "")
    .split(/\r?\n/u)
    .map(line => sanitizeLogText(line).trim())
    .filter(Boolean)
    .slice(0, 3)
    .join("\n")
    .slice(0, PROJECT_DELETION_FAILURE_MESSAGE_MAX);
}

/**
 * Why a deletion stopped, as its record keeps it. Never carries error.result.
 * @param {unknown} error
 * @param {string} at ISO time of the failure
 */
function deletionFailure(error, at) {
  const code = String(error?.code || "");
  return {
    // A code the record can't keep would drop the whole failure, so its reason goes under the general code.
    code: PROJECT_DELETION_FAILURE_CODE_PATTERN.test(code) ? code : "vibe64_project_delete_failed",
    message: errorFirstLines(error),
    at
  };
}

/**
 * `failure` is optional and only explains a stopped deletion, so an invalid one
 * is dropped rather than refused. Older releases drop it when they rewrite the
 * record, losing only the reason, so it needs no state upgrade.
 */
function normalizeProjectDeletionFailure(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return null;
  }
  const code = String(value.code || "").trim();
  const message = typeof value.message === "string" ? value.message : "";
  const at = String(value.at || "").trim();
  if (
    !PROJECT_DELETION_FAILURE_CODE_PATTERN.test(code) ||
    message.length > PROJECT_DELETION_FAILURE_MESSAGE_MAX ||
    !at ||
    !Number.isFinite(Date.parse(at))
  ) {
    return null;
  }
  return { code, message, at: new Date(at).toISOString() };
}

function normalizeProjectDeletion(value = null) {
  if (!value) {
    return null;
  }
  if (typeof value !== "object" || Array.isArray(value)) {
    throw projectDeletionError(
      "Project deletion state is invalid.",
      "vibe64_project_deletion_invalid"
    );
  }
  const startedAt = String(value.startedAt || "").trim();
  if (!startedAt || !Number.isFinite(Date.parse(startedAt))) {
    throw projectDeletionError(
      "Project deletion state requires a valid start time.",
      "vibe64_project_deletion_started_at_invalid"
    );
  }
  if (!value.steps || typeof value.steps !== "object" || Array.isArray(value.steps)) {
    throw projectDeletionError(
      "Project deletion steps are invalid.",
      "vibe64_project_deletion_step_invalid"
    );
  }
  const steps = {};
  for (const [step, completedAtValue] of Object.entries(value.steps)) {
    const completedAt = String(completedAtValue || "").trim();
    if (
      !PROJECT_DELETION_STEP_PATTERN.test(step) ||
      !completedAt ||
      !Number.isFinite(Date.parse(completedAt))
    ) {
      throw projectDeletionError(
        "Project deletion step state is invalid.",
        "vibe64_project_deletion_step_invalid"
      );
    }
    steps[step] = new Date(completedAt).toISOString();
  }
  const failure = normalizeProjectDeletionFailure(value.failure);
  return {
    startedAt: new Date(startedAt).toISOString(),
    steps,
    ...(failure ? { failure } : {})
  };
}

export {
  deletionFailure,
  errorFirstLines,
  normalizeProjectDeletion
};
