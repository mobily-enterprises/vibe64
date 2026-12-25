import pino from "pino";
import {
  DEFAULT_VIBE64_LOG_LEVEL,
  resolveVibe64LogLevel
} from "../shared/logging.js";
import { SECRET_ASSIGNMENT_PATTERN, isSecretFieldName } from "../shared/secretFieldNames.js";
import { projectContextStorage } from "./practiceContext.js";

/** @typedef {import("@jskit-ai/kernel/server/types").RuntimeEnv} RuntimeEnv */
/** @typedef {import("@jskit-ai/kernel/server/types").RuntimeLogger} RuntimeLogger */

const VIBE64_LOG_REDACT_PATHS = Object.freeze([
  "req.headers.authorization",
  "req.headers.cookie",
  "req.headers['set-cookie']",
  "res.headers['set-cookie']",
  "*.authorization",
  "*.cookie",
  "*.credential",
  "*.credentials",
  "*.databaseUrl",
  "*.database_url",
  "*.dsn",
  "*.password",
  "*.secret",
  "*.token",
  "*.apiToken",
  "*.api_token",
  "*.apiKey",
  "*.api_key",
  "*.accessToken",
  "*.access_token",
  "*.refreshToken",
  "*.refresh_token"
]);
const VIBE64_LOG_REDACTED_VALUE = "[redacted]";
// An assignment whose name holds a secret word, as the field rule reads names: the one text rule a problem report's
// masking shares (secretFieldNames.js).
const VIBE64_LOG_SECRET_ASSIGNMENT_PATTERN = SECRET_ASSIGNMENT_PATTERN;
const VIBE64_LOG_AUTH_VALUE_PATTERN = /\b(authorization|proxy-authorization)\b(\s*[:=]\s*)(?:"[^"]*"|'[^']*'|(?:Bearer|Basic)\s+[^\s,;]+|[^\s,;]+)/giu;
const VIBE64_LOG_BEARER_PATTERN = /\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]+/giu;
const VIBE64_LOG_URL_CREDENTIALS_PATTERN = /\b([a-z][a-z0-9+.-]*:\/\/)([^/@\s:]+):([^/@\s]+)@/giu;
const VIBE64_STREAM_REDACTION_PENDING_LIMIT = 65536;

/**
 * Fastify's logger options at the configured level, and a warning for a level that is not one.
 * @param {object} options
 * @param {RuntimeEnv} options.env the server's runtime env, which may set VIBE64_LOG_LEVEL or LOG_LEVEL
 * @param {string} [options.defaultLevel]
 * @param {string} [options.level] an explicit level, which wins over the env
 */
function createVibe64FastifyLoggerOptions({
  defaultLevel = DEFAULT_VIBE64_LOG_LEVEL,
  env,
  level = ""
}) {
  const resolved = resolveVibe64LogLevel({
    defaultLevel,
    env,
    level
  });
  const warnings = resolved.valid
    ? []
    : [
        {
          defaultLevel: resolved.defaultLevel,
          requestedLevel: resolved.requestedLevel,
          source: resolved.source
        }
      ];
  const logger = resolved.level === "silent"
    ? false
    : {
        level: resolved.level,
        redact: {
          censor: "[redacted]",
          paths: [...VIBE64_LOG_REDACT_PATHS]
        },
        // Fastify's logger serializes only the `err` key, so the same serializer under `error` keeps the message and
        // stack of `logger.warn({ error }, "...")`.
        serializers: {
          error: pino.stdSerializers.err
        }
      };

  return {
    level: resolved.level,
    logger,
    warnings
  };
}

function normalizeLogEventName(value = "", fallback = "vibe64.operational_event") {
  const normalized = String(value || "")
    .trim()
    .replace(/[^a-zA-Z0-9_.:-]+/gu, "_")
    .replace(/^_+|_+$/gu, "");
  return normalized || fallback;
}

function shouldRedactLogField(key = "") {
  return isSecretFieldName(key);
}

function sanitizeLogText(value = "") {
  return String(value || "")
    .replace(VIBE64_LOG_AUTH_VALUE_PATTERN, `$1$2${VIBE64_LOG_REDACTED_VALUE}`)
    .replace(VIBE64_LOG_BEARER_PATTERN, `$1 ${VIBE64_LOG_REDACTED_VALUE}`)
    .replace(VIBE64_LOG_SECRET_ASSIGNMENT_PATTERN, `$1$2${VIBE64_LOG_REDACTED_VALUE}`)
    .replace(VIBE64_LOG_URL_CREDENTIALS_PATTERN, `$1${VIBE64_LOG_REDACTED_VALUE}@`);
}

function createStreamingLogSanitizer({
  pendingLimit = VIBE64_STREAM_REDACTION_PENDING_LIMIT,
  secrets = []
} = {}) {
  const exactSecrets = normalizedRedactionSecrets(secrets);
  const maxSecretLength = exactSecrets.reduce((maximum, secret) => (
    Math.max(maximum, secret.length)
  ), 0);
  const maximumPending = Math.max(
    1024,
    Number.isSafeInteger(pendingLimit) ? pendingLimit : VIBE64_STREAM_REDACTION_PENDING_LIMIT,
    maxSecretLength * 2
  );
  let pending = "";

  function push(value = "") {
    pending += String(value || "");
    const completeLineEnd = pending.lastIndexOf("\n") + 1;
    let cut = completeLineEnd;
    if (cut === 0 && pending.length > maximumPending) {
      cut = pending.length - Math.max(512, maxSecretLength - 1);
    }
    cut = safeRedactionCut(pending, cut, exactSecrets);
    if (cut <= 0) {
      return "";
    }
    const output = sanitizeOperationText(pending.slice(0, cut), exactSecrets);
    pending = pending.slice(cut);
    return output;
  }

  function flush() {
    const output = sanitizeOperationText(pending, exactSecrets);
    pending = "";
    return output;
  }

  return Object.freeze({
    flush,
    push
  });
}

function normalizedRedactionSecrets(secrets = []) {
  return [...new Set((Array.isArray(secrets) ? secrets : [])
    .map((secret) => String(secret || ""))
    .filter((secret) => secret.length >= 4))]
    .sort((left, right) => right.length - left.length);
}

function safeRedactionCut(value = "", requestedCut = 0, secrets = []) {
  let cut = Math.max(0, Math.min(String(value).length, Number(requestedCut) || 0));
  for (const secret of secrets) {
    const occurrence = String(value).lastIndexOf(secret, cut - 1);
    if (occurrence >= 0 && occurrence < cut && occurrence + secret.length > cut) {
      cut = occurrence;
    }
  }
  return cut;
}

function sanitizeOperationText(value = "", secrets = []) {
  let output = sanitizeLogText(value);
  for (const secret of secrets) {
    output = output.split(secret).join(VIBE64_LOG_REDACTED_VALUE);
  }
  return output;
}

function redactLogValue(value, options = {}) {
  const {
    field = "",
    seen = new WeakSet()
  } = options;
  if (shouldRedactLogField(field)) {
    return VIBE64_LOG_REDACTED_VALUE;
  }
  if (typeof value === "string") {
    return sanitizeLogText(value);
  }
  if (!value || typeof value !== "object") {
    return value;
  }
  if (seen.has(value)) {
    return "[circular]";
  }
  seen.add(value);
  if (value instanceof Error) {
    // An aggregate's inner errors and a wrapped cause say what actually failed.
    return {
      code: String(value.code || ""),
      message: sanitizeLogText(value.message),
      name: String(value.name || "Error"),
      ...(Array.isArray(value.errors) ? { errors: value.errors.map((entry) => redactLogValue(entry, { seen })) } : {}),
      ...(value.cause !== undefined ? { cause: redactLogValue(value.cause, { seen }) } : {})
    };
  }
  if (Array.isArray(value)) {
    return value.map((entry) => redactLogValue(entry, {
      seen
    }));
  }
  return Object.fromEntries(Object.entries(value)
    .map(([key, entry]) => [key, redactLogValue(entry, {
      field: key,
      seen
    })]));
}

function operationalLogFields(fields = {}) {
  const source = fields && typeof fields === "object" && !Array.isArray(fields)
    ? fields
    : {};
  return redactLogValue({
    ...source,
    ...sessionProject(source),
    component: normalizeLogEventName(source.component, "vibe64"),
    event: normalizeLogEventName(source.event, "vibe64.operational_event")
  });
}

/**
 * The project of an event about a session that names none: the project its request runs in. A session's id is unique
 * only within its project, so a reader of one session's events (vibe64-helper logs) tells it from another project's
 * session of the same id only by its project.
 * @param {Record<string, unknown>} fields
 * @returns {{ projectSlug?: string }}
 */
function sessionProject(fields) {
  if (!fields.sessionId || fields.projectSlug) return {};
  const slug = String(projectContextStorage.getStore()?.slug || "").trim();
  return slug ? { projectSlug: slug } : {};
}

/**
 * Writes one redacted operational line.
 * @param {RuntimeLogger} logger
 * @param {"debug" | "info" | "warn" | "error"} level
 * @param {object} fields
 * @param {string} message
 */
function logOperationalEvent(logger, level, fields, message) {
  logger[level](operationalLogFields(fields), message);
}

const __testables = Object.freeze({ operationalLogFields });

export { EVENT_LOOP_DELAY_RESOLUTION_MS, eventLoopDelaySince, startEventLoopDelay } from "./eventLoopDelay.js";
export {
  createVibe64FastifyLoggerOptions,
  createStreamingLogSanitizer,
  logOperationalEvent,
  sanitizeLogText,
  sanitizeOperationText,
  shouldRedactLogField,
  VIBE64_LOG_REDACTED_VALUE,
  __testables
};
