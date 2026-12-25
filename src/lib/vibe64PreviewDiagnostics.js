import { normalizeObject } from "@jskit-ai/kernel/shared/support/normalize";
import { isSecretFieldName } from "@local/vibe64-core/shared/secretFieldNames";
import { PREVIEW_PROXY_TOKEN_QUERY_PARAM } from "@local/vibe64-terminals/shared/launchPreviewProtocol";

const PREVIEW_DIAGNOSTICS_MAX_TEXT_CHARACTERS = 700000;
const PREVIEW_DIAGNOSTICS_MAX_VALUE_CHARACTERS = 24000;
// The attachment goes to the session's AI and is kept with the conversation, so it carries no secret the app sent
// or got: a header or body field whose name looks like one (the server log's rule, isSecretFieldName, cookies
// included) keeps its name and loses its value. The Preview's bridge records its network log by the same rule; this
// applies it again to whatever the page sent.
const PREVIEW_DIAGNOSTICS_REDACTED_VALUE = "[redacted]";
// A JSON member: its name (no escapes), and a string value (closed or cut off) or a bare one.
const PREVIEW_DIAGNOSTICS_JSON_MEMBER_PATTERN = /"([^"\\]*)"(\s*:\s*)("(?:[^"\\]|\\.)*"?|[^,{}[\]\s"]*)/gu;
const PREVIEW_DIAGNOSTICS_FORM_FIELD_PATTERN = /(^|&)([^=&]*)=([^&]*)/gu;

function clippedDiagnosticsValue(value, limit = PREVIEW_DIAGNOSTICS_MAX_VALUE_CHARACTERS) {
  const text = String(value ?? "");
  return text.length > limit
    ? `${text.slice(0, Math.max(0, limit - 18))}… [truncated]`
    : text;
}

function diagnosticsUrl(value = "") {
  const text = clippedDiagnosticsValue(value, 12000);
  try {
    const url = new URL(text);
    url.searchParams.delete(PREVIEW_PROXY_TOKEN_QUERY_PARAM);
    return url.toString();
  } catch {
    return text;
  }
}

function diagnosticsNameIsSecret(name = "") {
  let text = String(name);
  try {
    text = decodeURIComponent(text.replace(/\+/gu, " "));
  } catch {
    // A malformed escape is judged as written.
  }
  return isSecretFieldName(text);
}

function diagnosticsHeaders(value = {}) {
  return Object.fromEntries(Object.entries(normalizeObject(value))
    .slice(0, 100)
    .map(([name, headerValue]) => [
      clippedDiagnosticsValue(name, 500),
      diagnosticsNameIsSecret(name) ? PREVIEW_DIAGNOSTICS_REDACTED_VALUE : clippedDiagnosticsValue(headerValue, 4000)
    ]));
}

/** A request or response body with the value of each JSON member or form field whose name looks secret redacted. */
function diagnosticsBody(value = "") {
  const body = clippedDiagnosticsValue(value);
  if (/^\s*[[{]/u.test(body)) {
    return body.replace(PREVIEW_DIAGNOSTICS_JSON_MEMBER_PATTERN, (member, name, separator, memberValue) => (
      diagnosticsNameIsSecret(name) && memberValue
        ? `"${name}"${separator}"${PREVIEW_DIAGNOSTICS_REDACTED_VALUE}"`
        : member
    ));
  }
  return body.replace(PREVIEW_DIAGNOSTICS_FORM_FIELD_PATTERN, (field, start, name) => (
    diagnosticsNameIsSecret(name) ? `${start}${name}=${PREVIEW_DIAGNOSTICS_REDACTED_VALUE}` : field
  ));
}

function diagnosticsJson(value = {}) {
  return JSON.stringify(value, null, 2);
}

function indentedDiagnosticsValue(value = "") {
  const text = clippedDiagnosticsValue(value);
  return text
    ? text.split("\n").map((line) => `    ${line}`).join("\n")
    : "    (empty)";
}

function previewConsoleEntryText(entry = {}) {
  const source = clippedDiagnosticsValue(entry.source || "console", 80);
  const level = clippedDiagnosticsValue(entry.level || "log", 40).toUpperCase();
  const timestamp = clippedDiagnosticsValue(entry.timestamp || "unknown time", 80);
  return `[${timestamp}] [${level}] [${source}] ${clippedDiagnosticsValue(entry.text)}`;
}

function previewNetworkEntryText(entry = {}) {
  const timestamp = clippedDiagnosticsValue(entry.timestamp || "unknown time", 80);
  const kind = clippedDiagnosticsValue(entry.kind || "resource", 80);
  const method = clippedDiagnosticsValue(entry.method || "GET", 40).toUpperCase();
  const phase = clippedDiagnosticsValue(entry.phase || "complete", 40);
  const status = Number(entry.status) || 0;
  const statusText = clippedDiagnosticsValue(entry.statusText || "", 500);
  const durationMs = Number.isFinite(Number(entry.durationMs))
    ? Math.max(0, Number(entry.durationMs))
    : 0;
  const details = [
    `  Result: ${phase}${status ? ` · ${status}${statusText ? ` ${statusText}` : ""}` : ""}${durationMs ? ` · ${durationMs} ms` : ""}`
  ];
  const error = clippedDiagnosticsValue(entry.error || "");
  if (error) {
    details.push(`  Error:\n${indentedDiagnosticsValue(error)}`);
  }
  const requestHeaders = diagnosticsHeaders(entry.requestHeaders);
  if (Object.keys(requestHeaders).length > 0) {
    details.push(`  Request headers:\n${indentedDiagnosticsValue(diagnosticsJson(requestHeaders))}`);
  }
  if (entry.requestBody !== undefined && String(entry.requestBody || "")) {
    details.push(`  Request body:\n${indentedDiagnosticsValue(diagnosticsBody(entry.requestBody))}`);
  }
  const responseHeaders = diagnosticsHeaders(entry.responseHeaders);
  if (Object.keys(responseHeaders).length > 0) {
    details.push(`  Response headers:\n${indentedDiagnosticsValue(diagnosticsJson(responseHeaders))}`);
  }
  if (entry.responseBody !== undefined && String(entry.responseBody || "")) {
    details.push(`  Response body:\n${indentedDiagnosticsValue(diagnosticsBody(entry.responseBody))}`);
  }
  if (Number(entry.transferSize) > 0) {
    details.push(`  Transfer size: ${Number(entry.transferSize)} bytes`);
  }
  return [
    `[${timestamp}] [${kind}] ${method} ${diagnosticsUrl(entry.url) || "(unknown URL)"}`,
    ...details
  ].join("\n");
}

function diagnosticsSection(title, entries = [], formatEntry) {
  const values = Array.isArray(entries) ? entries : [];
  return [
    `## ${title} (${values.length})`,
    values.length > 0 ? values.map(formatEntry).join("\n\n") : "(none captured)"
  ].join("\n");
}

function previewDiagnosticsText(snapshot = {}) {
  const source = normalizeObject(snapshot);
  const consoleData = normalizeObject(source.console);
  const networkData = normalizeObject(source.network);
  const text = [
    "# Vibe64 proxied app diagnostics",
    "",
    "This snapshot was collected inside the proxied app iframe only.",
    `Captured: ${clippedDiagnosticsValue(source.capturedAt || new Date().toISOString(), 80)}`,
    `Page: ${diagnosticsUrl(source.href) || "(unknown)"}`,
    `Title: ${clippedDiagnosticsValue(source.title || "(untitled)", 1000)}`,
    `Dropped console entries before capture: ${Math.max(0, Number(consoleData.droppedEntryCount) || 0)}`,
    `Dropped network entries before capture: ${Math.max(0, Number(networkData.droppedEntryCount) || 0)}`,
    `Routine passive resource entries omitted: ${Math.max(0, Number(networkData.suppressedResourceCount) || 0)}`,
    "Network details retain fetch, XHR, WebSocket activity, and passive resource failures.",
    "",
    diagnosticsSection("Console", consoleData.entries, previewConsoleEntryText),
    "",
    diagnosticsSection("Network", networkData.entries, previewNetworkEntryText),
    ""
  ].join("\n");
  return text.length > PREVIEW_DIAGNOSTICS_MAX_TEXT_CHARACTERS
    ? `${text.slice(0, PREVIEW_DIAGNOSTICS_MAX_TEXT_CHARACTERS - 38)}\n\n[attachment truncated by Vibe64]\n`
    : text;
}

function previewDiagnosticsFileName(date = new Date(), sequence = 1) {
  const captureDate = date instanceof Date ? date : new Date(date);
  const timestamp = captureDate.toISOString().replace(/[:.]/gu, "-");
  return `vibe64-preview-diagnostics-${timestamp}-${String(sequence).padStart(2, "0")}.log`;
}

function previewDiagnosticsFile(snapshot = {}, {
  fileConstructor = globalThis.File,
  now = new Date(),
  sequence = 1
} = {}) {
  if (typeof fileConstructor !== "function") {
    throw new Error("This browser cannot create the preview diagnostics attachment.");
  }
  return new fileConstructor([
    previewDiagnosticsText(snapshot)
  ], previewDiagnosticsFileName(now, sequence), {
    lastModified: now.getTime(),
    type: "text/plain"
  });
}

export {
  PREVIEW_DIAGNOSTICS_MAX_TEXT_CHARACTERS,
  previewDiagnosticsFile,
  previewDiagnosticsFileName,
  previewDiagnosticsText
};
