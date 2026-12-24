function vibe64ErrorResponse(error, options = {}) {
  const {
    fallbackCode = "vibe64_request_failed",
    fallbackMessage = "Vibe64 request failed."
  } = options;
  const code = String(error?.code || fallbackCode);
  const message = String(error?.message || error || fallbackMessage);
  const details = vibe64ErrorDetails(error, code);
  return {
    code,
    details,
    error: message,
    errors: [
      {
        code,
        message
      }
    ],
    ok: false,
    ...messageFields(error),
    ...(error?.retryable === true ? { retryable: true } : {}),
    operationOutcome: String(error?.operationOutcome || ""),
    refreshRecommended: error?.refreshRecommended === true,
    sessionId: error?.sessionId || "",
    revision: error?.revision ?? null
  };
}

/**
 * The values a coded sentence interpolates, and the per-sentence code of a
 * refusal that keeps a shared code, so a client can show it in the user's language.
 */
function messageFields(error) {
  return {
    ...(error?.params && Object.keys(error.params).length > 0 ? { params: error.params } : {}),
    ...(error?.messageCode ? { messageCode: error.messageCode, messageParams: error.messageParams } : {})
  };
}

function vibe64ErrorDetails(error, code = "") {
  const details = error?.details && typeof error.details === "object" && !Array.isArray(error.details)
    ? {
        ...error.details
      }
    : {};
  for (const [key, value] of Object.entries({
    code,
    operationOutcome: String(error?.operationOutcome || ""),
    refreshRecommended: error?.refreshRecommended === true,
    sessionId: error?.sessionId || "",
    revision: error?.revision ?? null
  })) {
    if (value !== "" && value !== null && value !== false) {
      details[key] = value;
    }
  }
  return Object.keys(details).length > 0 ? details : null;
}

async function vibe64Result(operation, options = {}) {
  try {
    return await operation();
  } catch (error) {
    return vibe64ErrorResponse(error, options);
  }
}

function vibe64StatusCode(response, options = {}) {
  const { missingStatus = 404 } = options;
  const code = response?.errors?.[0]?.code || response?.code || "";
  if (code === "vibe64_session_not_found") {
    return missingStatus;
  }
  if (code.startsWith("vibe64_invalid")) {
    return 400;
  }
  if (
    code === "vibe64_command_requires_terminal" ||
    code === "vibe64_agent_write_mode_busy" ||
    code === "vibe64_agent_attachment_session_unavailable" ||
    code === "vibe64_project_not_selected" ||
    code === "vibe64_project_not_ready" ||
    code === "vibe64_project_source_lock_timeout" ||
    code === "vibe64_development_database_scope_busy" ||
    code === "vibe64_project_session_policy_lock_timeout" ||
    code === "vibe64_session_creation_limit" ||
    code === "vibe64_workspace_setup_retry_not_available" ||
    code === "vibe64_workspace_setup_running" ||
    // A crucial operation refused while a planned restart notice is in force (plannedRestart.js).
    code === "vibe64_planned_restart"
  ) {
    return 409;
  }
  return response?.ok === false ? 400 : 200;
}

function requestBodyObject(request) {
  const body = request.input?.body || request.body || {};
  return body && typeof body === "object" && !Array.isArray(body) ? body : {};
}

function requestQueryObject(request) {
  const query = request.input?.query || request.query || {};
  return query && typeof query === "object" && !Array.isArray(query) ? query : {};
}

/**
 * Whether a failure is the server's own fault rather than a refusal the person can act on: it has no status of its own,
 * and no code, or a Node system error's (EACCES, ENOSPC), Node's own (ERR_…) or a command's exit status. Its message
 * is the error's own, which may name the host's paths, so an answer made of it uses the editor's words instead.
 * @param {unknown} error
 */
function vibe64ServerFault(error) {
  const failure = /** @type {{ statusCode?: unknown, code?: unknown } | null | undefined} */ (error);
  if (Number.isInteger(failure?.statusCode)) return false;
  const code = typeof failure?.code === "string" ? failure.code : "";
  return !code || /^E[A-Z0-9]+$/u.test(code) || code.startsWith("ERR_") || /^\d+$/u.test(code);
}

function normalizePlainObject(value) {
  return value && typeof value === "object" && !Array.isArray(value) ? value : {};
}

export {
  vibe64ErrorResponse,
  vibe64Result,
  vibe64ServerFault,
  vibe64StatusCode,
  normalizePlainObject,
  requestBodyObject,
  requestQueryObject
};
