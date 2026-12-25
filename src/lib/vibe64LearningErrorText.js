import { isGenericHttpErrorMessage } from "@jskit-ai/http-runtime/client";

// A browser's own words for a request that never got an answer (Chrome, Firefox, Safari).
const BROWSER_NETWORK_FAILURE = /failed to fetch|networkerror|load failed|network request failed/iu;

/**
 * What a learner reads for a failed Training request: the server's own words when it gave some, otherwise `fallback`.
 * The HTTP client's text for a failure nobody worded ("Request failed with status 504."), a request past its deadline
 * ("signal timed out") and a dropped connection ("Failed to fetch") are never shown to a person.
 * @param {unknown} cause
 * @param {string} fallback
 * @returns {string}
 */
function learningErrorText(cause, fallback) {
  const message = String(cause?.message || "").trim();
  if (!message) return fallback;
  if (cause?.code) return message;
  if (isGenericHttpErrorMessage(cause) || BROWSER_NETWORK_FAILURE.test(message) || /\bstatus \d{3}\b/u.test(message)) return fallback;
  return message;
}

export { learningErrorText };
