import { normalizeObject } from "@jskit-ai/kernel/shared/support/normalize";

function responseDetails(source = {}) {
  return normalizeObject(source.details);
}

function responseCode(source = {}) {
  return String(source.code || source.errors?.[0]?.code || responseDetails(source).code || "").trim();
}

function responseStatus(source = {}) {
  const value = source.status ?? source.statusCode ?? responseDetails(source).status ?? responseDetails(source).statusCode ?? null;
  if (value == null || value === "") {
    return null;
  }
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

function responseOperationOutcome(source = {}) {
  return String(source.operationOutcome || responseDetails(source).operationOutcome || "").trim();
}

function responseRefreshRecommended(source = {}) {
  return source.refreshRecommended === true || responseDetails(source).refreshRecommended === true;
}

// A refusal is stale when the server says to refresh (`refreshRecommended`, which its error answers carry) or names
// the outcome stale.
function isVibe64StaleOperation(source = {}) {
  return responseRefreshRecommended(source) || responseOperationOutcome(source) === "stale_operation";
}

function vibe64StaleOperationResult(source = {}) {
  const stale = isVibe64StaleOperation(source);
  const operationOutcome = responseOperationOutcome(source);
  return {
    code: responseCode(source),
    ok: false,
    operationOutcome: operationOutcome || (stale ? "stale_operation" : ""),
    refreshRecommended: responseRefreshRecommended(source) || stale,
    stale: true,
    status: responseStatus(source)
  };
}

export {
  isVibe64StaleOperation,
  responseCode,
  responseOperationOutcome,
  responseRefreshRecommended,
  responseStatus,
  vibe64StaleOperationResult
};
