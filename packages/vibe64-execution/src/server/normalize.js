import path from "node:path";

function normalizeText(value = "") {
  return String(value ?? "").trim();
}

/**
 * A whole number of at least 0 (a user or group id, say), or null. An absent or blank value is none: Number() reads
 * it as 0, which as an id is root's.
 */
function normalizeInteger(value = null) {
  if (value === null || value === undefined || String(value).trim() === "") return null;
  const number = Number(value);
  return Number.isSafeInteger(number) && number >= 0 ? number : null;
}

function normalizeAbsolutePath(value = "") {
  const normalized = normalizeText(value);
  return normalized ? path.resolve(normalized) : "";
}

/**
 * Whether candidate is root or inside it. A child named like "..cache" is
 * inside; only ".." itself or a "../" prefix leaves the root.
 */
function pathInsideOrEqual(root = "", candidate = "") {
  const normalizedRoot = normalizeAbsolutePath(root);
  const normalizedCandidate = normalizeAbsolutePath(candidate);
  if (!normalizedRoot || !normalizedCandidate) return false;
  const relative = path.relative(normalizedRoot, normalizedCandidate);
  return relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

function recordValue(value = {}) {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value
    : {};
}

function envRecord(value = {}) {
  return Object.fromEntries(Object.entries(recordValue(value))
    .map(([key, envValue]) => [
      normalizeText(key),
      String(envValue ?? "")
    ])
    .filter(([key]) => Boolean(key)));
}

function uniqueStrings(values = []) {
  const output = [];
  const seen = new Set();
  for (const value of Array.isArray(values) ? values : [values]) {
    const normalized = normalizeText(value);
    if (!normalized || seen.has(normalized)) {
      continue;
    }
    seen.add(normalized);
    output.push(normalized);
  }
  return output;
}

/**
 * Milliseconds since the epoch for a stored timestamp; 0 when it is empty or unreadable.
 */
function timestampMs(value) {
  const ms = Date.parse(String(value || "").trim());
  return Number.isFinite(ms) ? ms : 0;
}

function firstText(...values) {
  for (const value of values) {
    const normalized = normalizeText(value);
    if (normalized) {
      return normalized;
    }
  }
  return "";
}

export {
  envRecord,
  firstText,
  normalizeAbsolutePath,
  normalizeInteger,
  normalizeText,
  pathInsideOrEqual,
  recordValue,
  timestampMs,
  uniqueStrings
};
