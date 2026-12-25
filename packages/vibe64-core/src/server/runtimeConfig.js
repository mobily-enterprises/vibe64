import { isPlainObject, vibe64Error } from "./core.js";
import { toText } from "@jskit-ai/kernel/shared/support/normalize";

const RUNTIME_CONFIG_OWNERS = Object.freeze({
  SYSTEM: "system",
  USER: "user"
});
const RUNTIME_CONFIG_SCOPES = Object.freeze({
  DEV: "dev",
  STAGING: "staging"
});
const RUNTIME_CONFIG_PHASES = Object.freeze({
  CLIENT_BUILD: "client-build",
  STAGING_PUBLISH: "staging-publish",
  GENERATE: "generate",
  INSTALL: "install",
  MIGRATE: "migrate",
  OUTPUT: "output",
  PREVIEW: "preview",
  SERVER: "server"
});
const RUNTIME_CONFIG_TARGETS = Object.freeze({
  CHECKS: "checks",
  COMMAND: "command",
  OUTPUT_TARGET: "output-target",
  SERVER: "server"
});
const RUNTIME_CONFIG_OWNER_VALUES = new Set(Object.values(RUNTIME_CONFIG_OWNERS));
const RUNTIME_CONFIG_SCOPE_VALUES = new Set(Object.values(RUNTIME_CONFIG_SCOPES));
const RUNTIME_CONFIG_PHASE_VALUES = new Set(Object.values(RUNTIME_CONFIG_PHASES));
const RUNTIME_CONFIG_TARGET_VALUES = new Set(Object.values(RUNTIME_CONFIG_TARGETS));
const RUNTIME_CONFIG_KEY_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/u;
const RUNTIME_CONFIG_VIBE64_RESERVED_PREFIX = "VIBE64_";
const RUNTIME_CONFIG_SECRET_KEY_PARTS = new Set([
  "CREDENTIAL",
  "DSN",
  "KEY",
  "PASS",
  "PASSWORD",
  "PWD",
  "SECRET",
  "TOKEN"
]);
const REDACTED_RUNTIME_CONFIG_VALUE = "********";
const RUNTIME_CONFIG_LABEL_MAX_LENGTH = 200;
// A dotenv value made only of these characters needs no quotes.
const DOTENV_PLAIN_VALUE_PATTERN = /^[\w@%+=:,./-]+$/u;

function runtimeConfigError(message, code) {
  return vibe64Error(message, code);
}

function normalizeRuntimeConfigKey(key = "") {
  const normalizedKey = toText(key);
  if (!RUNTIME_CONFIG_KEY_PATTERN.test(normalizedKey)) {
    throw runtimeConfigError(
      `Env names use letters, digits and underscores and cannot start with a digit: ${normalizedKey || "(empty)"}.`,
      "vibe64_runtime_config_key_invalid"
    );
  }
  return normalizedKey;
}

function normalizeRuntimeConfigOwner(owner = RUNTIME_CONFIG_OWNERS.USER) {
  const normalizedOwner = toText(owner || RUNTIME_CONFIG_OWNERS.USER);
  if (!RUNTIME_CONFIG_OWNER_VALUES.has(normalizedOwner)) {
    throw runtimeConfigError(
      `Invalid runtime config owner: ${normalizedOwner || "(empty)"}`,
      "vibe64_runtime_config_owner_invalid"
    );
  }
  return normalizedOwner;
}

function normalizeRuntimeConfigScope(scope = RUNTIME_CONFIG_SCOPES.DEV) {
  const normalizedScope = toText(scope || RUNTIME_CONFIG_SCOPES.DEV);
  if (!RUNTIME_CONFIG_SCOPE_VALUES.has(normalizedScope)) {
    throw runtimeConfigError(
      `Invalid runtime config scope: ${normalizedScope || "(empty)"}`,
      "vibe64_runtime_config_scope_invalid"
    );
  }
  return normalizedScope;
}

function normalizeRuntimeConfigPhase(phase = "") {
  const normalizedPhase = toText(phase);
  if (!RUNTIME_CONFIG_PHASE_VALUES.has(normalizedPhase)) {
    throw runtimeConfigError(
      `Invalid runtime config phase: ${normalizedPhase || "(empty)"}`,
      "vibe64_runtime_config_phase_invalid"
    );
  }
  return normalizedPhase;
}

function normalizeRuntimeConfigPhases(phases = []) {
  return [...new Set((Array.isArray(phases) ? phases : [])
    .map(normalizeRuntimeConfigPhase))]
    .sort((left, right) => left.localeCompare(right));
}

function normalizeRuntimeConfigTarget(target = "") {
  const normalizedTarget = toText(target);
  if (!RUNTIME_CONFIG_TARGET_VALUES.has(normalizedTarget)) {
    throw runtimeConfigError(
      `Invalid runtime config target: ${normalizedTarget || "(empty)"}`,
      "vibe64_runtime_config_target_invalid"
    );
  }
  return normalizedTarget;
}

function normalizeRuntimeConfigTargets(targets = []) {
  return [...new Set((Array.isArray(targets) ? targets : [])
    .map(normalizeRuntimeConfigTarget))]
    .sort((left, right) => left.localeCompare(right));
}

/**
 * Whether a key names a secret by one of its words, in any case: DB_PASSWORD, db_password and dbPassword alike. An
 * acronym is a word of its own, so stripeAPIKey's words are STRIPE, API and KEY.
 */
function runtimeConfigKeyLooksSecret(key = "") {
  const parts = toText(key).replace(/([a-z0-9])(?=[A-Z])/gu, "$1_").replace(/([A-Z])(?=[A-Z][a-z])/gu, "$1_").toUpperCase()
    .split(/[^A-Z0-9]+/u).filter(Boolean);
  return parts.includes("DATABASE") && parts.includes("URL") ||
    parts.some((part) => RUNTIME_CONFIG_SECRET_KEY_PARTS.has(part));
}

function runtimeConfigKeyIsVibe64Reserved(key = "") {
  return toText(key).startsWith(RUNTIME_CONFIG_VIBE64_RESERVED_PREFIX);
}

// Names a linked saved value never fills: NODE_OPTIONS, and those a host gives a process itself. APP_ENV names the
// environment; SIDE_EFFECTS, which APP_ENV replaced, stops a JSKIT application from starting; STAGING_REACHES_REAL_PEOPLE
// is a host's to give a Staging, and a development server refuses to start with it; V64_MACHINE_PROFILE names the
// machine a session or a host's Staging runs on, which Vibe64 sets itself.
const RUNTIME_CONFIG_UNLINKABLE_KEYS = new Set(["APP_ENV", "NODE_OPTIONS", "SIDE_EFFECTS", "STAGING_REACHES_REAL_PEOPLE",
  "V64_MACHINE_PROFILE"]);

/** Whether a linked saved value may never fill `key`: one of Vibe64's own (VIBE64_*) or a name a host sets itself. */
function runtimeConfigKeyIsUnlinkable(key = "") {
  return runtimeConfigKeyIsVibe64Reserved(key) || RUNTIME_CONFIG_UNLINKABLE_KEYS.has(toText(key));
}

/**
 * A display-only provenance line a host may give a record it supplies.
 */
function normalizeRuntimeConfigLabel(label) {
  if (label === undefined || label === null || label === "") return "";
  if (typeof label !== "string" || label.length > RUNTIME_CONFIG_LABEL_MAX_LENGTH || /[\r\n]/u.test(label)) {
    throw runtimeConfigError(
      `Runtime config labels must be one line of up to ${RUNTIME_CONFIG_LABEL_MAX_LENGTH} characters.`,
      "vibe64_runtime_config_label_invalid"
    );
  }
  return label.trim();
}

function normalizeRuntimeConfigRecord(record = {}) {
  if (!isPlainObject(record)) {
    throw runtimeConfigError("Runtime config records must be objects.", "vibe64_runtime_config_record_invalid");
  }
  const key = normalizeRuntimeConfigKey(record.key);
  const owner = normalizeRuntimeConfigOwner(record.owner);
  const secret = record.secret === undefined
    ? runtimeConfigKeyLooksSecret(key)
    : record.secret === true;
  const label = normalizeRuntimeConfigLabel(record.label);
  return {
    editable: record.editable === undefined ? owner === RUNTIME_CONFIG_OWNERS.USER : record.editable === true,
    key,
    ...(label ? { label } : {}),
    owner,
    requiredFor: normalizeRuntimeConfigPhases(record.requiredFor),
    scope: normalizeRuntimeConfigScope(record.scope),
    secret,
    source: toText(record.source),
    targets: normalizeRuntimeConfigTargets(record.targets),
    value: String(record.value ?? ""),
    valuePresent: record.valuePresent === undefined
      ? String(record.value ?? "").length > 0
      : record.valuePresent === true
  };
}

function runtimeConfigRecordSort(left, right) {
  return left.scope.localeCompare(right.scope) ||
    left.key.localeCompare(right.key) ||
    left.owner.localeCompare(right.owner) ||
    left.source.localeCompare(right.source);
}

function mergeRuntimeConfigRecords(records = []) {
  const byScopeKey = new Map();
  for (const record of (Array.isArray(records) ? records : [])) {
    const normalizedRecord = normalizeRuntimeConfigRecord(record);
    const recordKey = `${normalizedRecord.scope}\0${normalizedRecord.key}`;
    const existingRecord = byScopeKey.get(recordKey);
    if (!runtimeConfigRecordCanReplace(existingRecord, normalizedRecord)) {
      continue;
    }
    byScopeKey.set(recordKey, normalizedRecord);
  }
  return [...byScopeKey.values()].sort(runtimeConfigRecordSort);
}

function runtimeConfigRecordCanReplace(existingRecord = null, incomingRecord = {}) {
  if (!existingRecord) {
    return true;
  }
  if (incomingRecord.owner === RUNTIME_CONFIG_OWNERS.USER && existingRecord.owner !== RUNTIME_CONFIG_OWNERS.USER) {
    return false;
  }
  if (incomingRecord.owner === RUNTIME_CONFIG_OWNERS.USER && existingRecord.editable !== true) {
    return false;
  }
  return true;
}

function resolveRuntimeConfig(records = [], context = {}) {
  if (!Array.isArray(records)) {
    throw runtimeConfigError(
      "Runtime config resolution requires a records array.",
      "vibe64_runtime_config_records_invalid"
    );
  }
  const options = isPlainObject(context) ? context : {};
  const normalizedRecords = mergeRuntimeConfigRecords(records);
  const scope = normalizeRuntimeConfigScope(options.scope || RUNTIME_CONFIG_SCOPES.DEV);
  const phases = normalizeRuntimeConfigPhases(Array.isArray(options.phases)
    ? options.phases
    : options.phase
      ? [options.phase]
      : []);
  const target = toText(options.target);
  const missing = missingRuntimeConfigRecords(normalizedRecords, {
    phases,
    scope,
    target
  });
  return {
    missing,
    ok: missing.length === 0,
    phases,
    records: normalizedRecords,
    scope,
    target,
    values: runtimeConfigEnv(normalizedRecords, {
      scope,
      target
    }),
    view: runtimeConfigViewModel({
      missing,
      records: normalizedRecords,
      scope,
      target
    })
  };
}

function runtimeConfigRecordMatchesTarget(record = {}, target = "") {
  const normalizedTarget = toText(target);
  if (!normalizedTarget) {
    return true;
  }
  const targets = Array.isArray(record.targets) ? record.targets : [];
  return targets.length === 0 || targets.includes(normalizedTarget);
}

function runtimeConfigRecordsForScope(records = [], scope = RUNTIME_CONFIG_SCOPES.DEV, options = {}) {
  const {
    target = ""
  } = options;
  const normalizedScope = normalizeRuntimeConfigScope(scope);
  return mergeRuntimeConfigRecords(records)
    .filter((record) => (
      record.scope === normalizedScope &&
      runtimeConfigRecordMatchesTarget(record, target)
    ));
}

function runtimeConfigEnv(records = [], options = {}) {
  const {
    scope = RUNTIME_CONFIG_SCOPES.DEV,
    target = ""
  } = options;
  return Object.fromEntries(runtimeConfigRecordsForScope(records, scope, {
    target
  })
    .map((record) => [record.key, record.value]));
}

function missingRuntimeConfigRecords(records = [], options = {}) {
  const {
    phases = [],
    scope = RUNTIME_CONFIG_SCOPES.DEV,
    target = ""
  } = options;
  const requiredPhases = new Set(normalizeRuntimeConfigPhases(phases));
  if (requiredPhases.size === 0) {
    return [];
  }
  return runtimeConfigRecordsForScope(records, scope, {
    target
  })
    .filter((record) => {
      if (record.requiredFor.length === 0) {
        return false;
      }
      if (!record.requiredFor.some((phase) => requiredPhases.has(phase))) {
        return false;
      }
      return record.valuePresent !== true;
    })
    .map((record) => ({
      key: record.key,
      owner: record.owner,
      requiredFor: record.requiredFor,
      scope: record.scope,
      source: record.source
    }))
    .sort((left, right) => left.key.localeCompare(right.key));
}

function redactRuntimeConfigValue(record = {}) {
  return record.secret ? REDACTED_RUNTIME_CONFIG_VALUE : record.value;
}

function runtimeConfigViewRecord(record = {}, options = {}) {
  const {
    missingKeys = new Set()
  } = options;
  const normalizedRecord = normalizeRuntimeConfigRecord(record);
  return {
    editable: normalizedRecord.editable,
    key: normalizedRecord.key,
    ...(normalizedRecord.label ? { label: normalizedRecord.label } : {}),
    missing: missingKeys.has(normalizedRecord.key),
    owner: normalizedRecord.owner,
    requiredFor: normalizedRecord.requiredFor,
    scope: normalizedRecord.scope,
    secret: normalizedRecord.secret,
    source: normalizedRecord.source,
    value: redactRuntimeConfigValue(normalizedRecord),
    valuePresent: normalizedRecord.valuePresent === true
  };
}

function runtimeConfigViewModel({
  missing = [],
  records = [],
  scope = RUNTIME_CONFIG_SCOPES.DEV,
  target = ""
} = {}) {
  const missingKeys = new Set((Array.isArray(missing) ? missing : []).map((entry) => entry.key));
  return {
    records: runtimeConfigRecordsForScope(records, scope, {
      target
    })
      .map((record) => runtimeConfigViewRecord(record, {
        missingKeys
      })),
    scope: normalizeRuntimeConfigScope(scope)
  };
}

function runtimeConfigEnvViewModel(config = {}) {
  const source = isPlainObject(config) ? config : {};
  const scope = normalizeRuntimeConfigScope(source.scope || RUNTIME_CONFIG_SCOPES.DEV);
  const view = isPlainObject(source.view)
    ? source.view
    : runtimeConfigViewModel({
      missing: source.missing,
      records: source.records,
      scope,
      target: toText(source.target)
    });
  return {
    environment: scope,
    records: Array.isArray(view.records) ? view.records : [],
    unavailable: source.unavailable || null
  };
}

/**
 * How a value is written in a .env file, and whether npm dotenv, Node's parseEnv and Docker Compose all read it back
 * exactly (composeReadsAlike). Where all three can, on one line: bare when plain; else single-quoted, which they keep
 * literally, unless it holds ' or a line break, or ends with \ (which Compose reads as escaping the closing quote); else
 * double-quoted with \n for each break, unless it holds " (where Node and dotenv end it), \ or $ (which Compose reads as
 * an escape and a variable there); else single-quoted across lines. Any other value gets the quotes Node and dotenv keep
 * literally (single, then backticks, then double), which Compose reads otherwise; one that none of them holds gets
 * value null, and `holds` says why: a carriage return, which Node and dotenv turn into a line end or drop and Node has
 * no escape for in any quoting, or ', ` and " or \ together.
 * @param {string} text
 * @returns {{ composeReadsAlike: boolean, value: string | null, holds?: string }}
 */
function dotenvValueForm(text) {
  const alike = (value) => ({ composeReadsAlike: true, value });
  const nodeOnly = (value) => ({ composeReadsAlike: false, value });
  const doubleQuoted = () => `"${text.replace(/\n/gu, "\\n")}"`;
  const singleQuotable = !text.includes("'");
  if (text.includes("\r")) return { composeReadsAlike: false, value: null, holds: "a carriage return" };
  if (!text || DOTENV_PLAIN_VALUE_PATTERN.test(text)) return alike(text);
  if (singleQuotable && !text.includes("\n") && !text.endsWith("\\")) return alike(`'${text}'`);
  if (!/["\\$]/u.test(text)) return alike(doubleQuoted());
  if (singleQuotable && !text.endsWith("\\")) return alike(`'${text}'`);
  if (singleQuotable) return nodeOnly(`'${text}'`);
  if (!text.includes("`")) return nodeOnly(`\`${text}\``);
  if (!/["\\]/u.test(text)) return nodeOnly(doubleQuoted());
  return { composeReadsAlike: false, value: null, holds: "', ` and \" or \\" };
}

/** A .env value as dotenvValueForm writes it; "" for one no .env reader holds. */
function runtimeConfigDotenvValue(value = "") {
  return dotenvValueForm(String(value ?? "")).value ?? "";
}

function dotenvComment(text = "") {
  return `# ${String(text ?? "").replace(/[\r\n]+/gu, " ")}`;
}

/**
 * The whole environment as one plain .env file: a short header, then the
 * person's values and the system values in the Env panel's grouping, each
 * record with its real value (KEY= when it has none). A value Docker Compose
 * reads otherwise, or that no .env reader holds (written KEY=), has a comment
 * line above it saying so.
 */
function runtimeConfigDotenvFile({
  downloadedAt = new Date(),
  environment = "",
  isUserRecord = (record) => record.editable === true,
  project = "",
  records = [],
  values = {}
} = {}) {
  const assignment = (record) => {
    const key = normalizeRuntimeConfigKey(record.key);
    const form = dotenvValueForm(String((record.valuePresent === true ? values[record.key] : "") ?? ""));
    const line = `${key}=${form.value ?? ""}`;
    if (form.value === null) {
      return `${dotenvComment(`No .env quoting keeps ${key}'s value (it holds ${form.holds}): set it by hand.`)}\n${line}`;
    }
    return form.composeReadsAlike ? line : `${dotenvComment(`Docker Compose reads ${key}'s value below otherwise.`)}\n${line}`;
  };
  const groups = [
    ["User values", records.filter(isUserRecord)],
    ["System values", records.filter((record) => !isUserRecord(record))]
  ].filter(([, groupRecords]) => groupRecords.length > 0);
  return `${[
    [
      dotenvComment(`Project: ${project}`),
      dotenvComment(`Environment: ${environment}`),
      dotenvComment(`Downloaded: ${new Date(downloadedAt).toISOString()}`)
    ],
    ...groups.map(([title, groupRecords]) => [dotenvComment(title), ...groupRecords.map(assignment)])
  ].map((lines) => lines.join("\n")).join("\n\n")}\n`;
}

const __testables = Object.freeze({
  mergeRuntimeConfigRecords,
  RUNTIME_CONFIG_TARGETS,
  runtimeConfigDotenvValue,
  runtimeConfigViewRecord
});

export {
  RUNTIME_CONFIG_OWNERS,
  RUNTIME_CONFIG_PHASES,
  RUNTIME_CONFIG_SCOPES,
  normalizeRuntimeConfigKey,
  normalizeRuntimeConfigOwner,
  normalizeRuntimeConfigRecord,
  normalizeRuntimeConfigScope,
  resolveRuntimeConfig,
  runtimeConfigDotenvFile,
  runtimeConfigEnv,
  runtimeConfigEnvViewModel,
  runtimeConfigKeyIsUnlinkable,
  runtimeConfigKeyIsVibe64Reserved,
  runtimeConfigKeyLooksSecret,
  runtimeConfigRecordsForScope,
  __testables
};
