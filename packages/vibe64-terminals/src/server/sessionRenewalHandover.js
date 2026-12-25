import crypto from "node:crypto";
import { AppError } from "@jskit-ai/kernel/server/runtime";
import { VIBE64_SESSION_STATUS } from "@local/vibe64-runtime/server/sessionStore";
import { toText } from "@jskit-ai/kernel/shared/support/normalize";

const SESSION_RENEWAL_HANDOVER_SCHEMA_VERSION =
  "vibe64.session-renewal-handover.v1";
const SESSION_RENEWAL_ACKNOWLEDGEMENT_SCHEMA_VERSION =
  "vibe64.session-renewal-acknowledgement.v1";
const SESSION_RENEWAL_MAX_HANDOVER_CHARACTERS = 20_000;
const SESSION_RENEWAL_MAX_OPERATION_ID_CHARACTERS = 128;
const SESSION_RENEWAL_REQUIRED_HANDOVER_HEADINGS = Object.freeze([
  "# Session handover",
  "## Objective",
  "## Decisions",
  "## Saved source",
  "## Touched areas",
  "## Verification",
  "## Unresolved work",
  "## Next action"
]);

function textHasDisallowedControlCharacter(value = "") {
  return Array.from(value).some((character) => {
    const codePoint = character.codePointAt(0);
    return codePoint === 0x7f || (
      codePoint < 0x20 &&
      codePoint !== 0x09 &&
      codePoint !== 0x0a &&
      codePoint !== 0x0d
    );
  });
}

/**
 * The one handover text rule: CR and CRLF become LF, tab and LF are the only
 * control characters, and the text holds at most
 * SESSION_RENEWAL_MAX_HANDOVER_CHARACTERS characters. Whitespace is kept, since
 * it is part of the approved handover's hash. problem is "" when the text
 * passes, else "control_character" or "too_long"; callers choose their errors.
 */
function normalizeSessionRenewalHandoverDraft(value = "") {
  const handover = String(value ?? "")
    .replaceAll("\r\n", "\n")
    .replaceAll("\r", "\n");
  const characterCount = Array.from(handover).length;
  const problem = textHasDisallowedControlCharacter(handover)
    ? "control_character"
    : characterCount > SESSION_RENEWAL_MAX_HANDOVER_CHARACTERS ? "too_long" : "";
  return { characterCount, handover, problem };
}

/**
 * A renewal refusal. `options.messageCode` and `options.messageParams` name the sentence of a refusal that keeps
 * a code the renewal workflow branches on.
 */
function sessionRenewalProtocolError(code, message, details = {}, options = {}) {
  const {
    retryable = false,
    messageCode,
    messageParams
  } = options;
  const error = new AppError(409, message, {
    code,
    details: {
      ...details,
      retryable
    },
    ...(messageCode ? { messageCode, messageParams } : {})
  });
  error.retryable = retryable;
  return error;
}

function assertBoundedPlainText(value = "", options = {}) {
  const {
    code,
    label,
    maxCharacters,
    required = true
  } = options;
  const text = toText(value);
  const characterCount = Array.from(text).length;
  if ((required && !text) || characterCount > maxCharacters || textHasDisallowedControlCharacter(text)) {
    throw sessionRenewalProtocolError(
      code,
      `${label} must be ${required ? "non-empty, " : ""}plain text no longer than ${maxCharacters.toLocaleString("en")} characters.`,
      {
        actualCharacters: characterCount,
        maxCharacters
      }
    );
  }
  return text;
}

function defineSessionRenewalOperationId(value = "") {
  const operationId = assertBoundedPlainText(value, {
    code: "vibe64_session_renewal_operation_id_invalid",
    label: "Session renewal operation id",
    maxCharacters: SESSION_RENEWAL_MAX_OPERATION_ID_CHARACTERS
  });
  if (!/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/u.test(operationId)) {
    throw sessionRenewalProtocolError(
      "vibe64_session_renewal_operation_id_invalid",
      "Session renewal operation id is invalid."
    );
  }
  return operationId;
}

function sessionRenewalClientMessageId(kind = "", operationId = "") {
  const normalizedKind = assertBoundedPlainText(kind, {
    code: "vibe64_session_renewal_operation_kind_invalid",
    label: "Session renewal operation kind",
    maxCharacters: 32
  }).toLowerCase();
  const normalizedOperationId = defineSessionRenewalOperationId(operationId);
  const fingerprint = crypto.createHash("sha256")
    .update(`${normalizedKind}\0${normalizedOperationId}`, "utf8")
    .digest("hex")
    .slice(0, 40);
  return `vibe64:session-renewal:${normalizedKind}:${fingerprint}`;
}

function sessionRenewalHandoverHash(handover = "") {
  const normalizedHandover = defineSessionRenewalHandoverText(handover);
  return crypto.createHash("sha256")
    .update(normalizedHandover, "utf8")
    .digest("hex");
}

function defineSessionRenewalSourceEnvelope(value = {}) {
  const input = value && typeof value === "object" && !Array.isArray(value)
    ? value
    : {};
  const authority = assertBoundedPlainText(input.authority, {
    code: "vibe64_session_renewal_source_invalid",
    label: "Canonical source authority",
    maxCharacters: 128
  });
  const commit = assertBoundedPlainText(input.commit, {
    code: "vibe64_session_renewal_source_invalid",
    label: "Canonical source commit",
    maxCharacters: 128
  });
  if (!/^[0-9a-f]{40,64}$/iu.test(commit)) {
    throw sessionRenewalProtocolError(
      "vibe64_session_renewal_source_commit_invalid",
      "Canonical source commit must be a complete Git object id.",
      { commit }
    );
  }
  const ref = assertBoundedPlainText(input.ref, {
    code: "vibe64_session_renewal_source_invalid",
    label: "Canonical source ref",
    maxCharacters: 1_024
  });
  const repository = assertBoundedPlainText(input.repository, {
    code: "vibe64_session_renewal_source_invalid",
    label: "Canonical source repository",
    maxCharacters: 2_048,
    required: false
  });
  if ([authority, ref, repository].some((field) => /[\t\r\n]/u.test(field))) {
    throw sessionRenewalProtocolError(
      "vibe64_session_renewal_source_multiline",
      "Canonical source envelope fields must each be a single line."
    );
  }
  return Object.freeze({
    authority,
    commit: commit.toLowerCase(),
    ref,
    ...(repository ? { repository } : {})
  });
}

/**
 * The canonical source facts a handover must carry, in their written order.
 */
function sessionRenewalSavedSourceFields(canonical) {
  return [
    ["Authority", canonical.authority],
    ...(canonical.repository ? [["Repository", canonical.repository]] : []),
    ["Ref", canonical.ref],
    ["Commit", canonical.commit]
  ];
}

/**
 * The exact lines under `## Saved source`.
 */
function sessionRenewalSavedSourceLines(canonical) {
  return sessionRenewalSavedSourceFields(canonical).map(([label, value]) => `- ${label}: ${value}`);
}

function defineSessionRenewalHandoverHash(value = "") {
  const hash = assertBoundedPlainText(value, {
    code: "vibe64_session_renewal_handover_hash_invalid",
    label: "Approved handover hash",
    maxCharacters: 96
  }).toLowerCase();
  if (!/^[0-9a-f]{64}$/u.test(hash)) {
    throw sessionRenewalProtocolError(
      "vibe64_session_renewal_handover_hash_invalid",
      "Approved handover hash is invalid."
    );
  }
  return hash;
}

function defineSessionRenewalHandoverText(value = "", options = {}) {
  const {
    requireStructure = false,
    source = null
  } = options;
  // Draft review preserves the exact approved text. In particular, leading or
  // trailing whitespace is part of the frozen SHA-256 and must not be trimmed
  // while the handover crosses the provider boundary.
  const { characterCount, handover, problem } = normalizeSessionRenewalHandoverDraft(value);
  if (problem === "control_character") {
    throw sessionRenewalProtocolError(
      "vibe64_session_renewal_handover_invalid",
      "Session handover must be plain text without control characters; line breaks and tabs are fine.",
      { actualCharacters: characterCount, maxCharacters: SESSION_RENEWAL_MAX_HANDOVER_CHARACTERS }
    );
  }
  if (!problem && !handover.trim()) {
    throw sessionRenewalProtocolError(
      "vibe64_session_renewal_handover_invalid",
      "Session handover is empty: write it, or generate one, before going on.",
      { actualCharacters: characterCount, maxCharacters: SESSION_RENEWAL_MAX_HANDOVER_CHARACTERS }
    );
  }
  if (problem) {
    throw sessionRenewalProtocolError(
      "vibe64_session_renewal_handover_invalid",
      `Session handover is ${characterCount.toLocaleString("en")} characters; it can be at most ${SESSION_RENEWAL_MAX_HANDOVER_CHARACTERS.toLocaleString("en")}.`,
      {
        actualCharacters: characterCount,
        maxCharacters: SESSION_RENEWAL_MAX_HANDOVER_CHARACTERS
      },
      {
        messageCode: "vibe64_session_renewal_handover_length_invalid",
        messageParams: { maxCharacters: SESSION_RENEWAL_MAX_HANDOVER_CHARACTERS }
      }
    );
  }
  if (!requireStructure) {
    return handover;
  }
  const handoverLines = handover.split("\n");
  const headingIndexes = [];
  let previousIndex = -1;
  for (const heading of SESSION_RENEWAL_REQUIRED_HANDOVER_HEADINGS) {
    const indexes = handoverLines.reduce((matches, line, index) => (
      line === heading ? [...matches, index] : matches
    ), []);
    const [index = -1] = indexes;
    const occurrenceCount = indexes.length;
    if (index < 0 || index <= previousIndex || occurrenceCount !== 1) {
      throw sessionRenewalProtocolError(
        "vibe64_session_renewal_handover_invalid",
        `Session handover must contain the required ${heading} section exactly once and in order.`,
        { heading, occurrenceCount },
        { messageCode: "vibe64_session_renewal_handover_section_missing", messageParams: { heading } }
      );
    }
    headingIndexes.push(index);
    previousIndex = index;
  }
  for (let index = 1; index < headingIndexes.length; index += 1) {
    const heading = SESSION_RENEWAL_REQUIRED_HANDOVER_HEADINGS[index];
    const sectionStart = headingIndexes[index] + 1;
    const sectionEnd = headingIndexes[index + 1] ?? handoverLines.length;
    const hasContent = handoverLines
      .slice(sectionStart, sectionEnd)
      .some((line) => line.trim());
    if (!hasContent) {
      throw sessionRenewalProtocolError(
        "vibe64_session_renewal_handover_invalid",
        `Session handover section ${heading} must contain a concrete answer.`,
        { heading },
        { messageCode: "vibe64_session_renewal_handover_section_empty", messageParams: { heading } }
      );
    }
  }
  if (source) {
    const expected = defineSessionRenewalSourceEnvelope(source);
    // The section between its own heading line and the next required one, as found above: never text elsewhere that
    // merely quotes the heading, nor a `###` line inside it.
    const savedSource = SESSION_RENEWAL_REQUIRED_HANDOVER_HEADINGS.indexOf("## Saved source");
    const savedSourceLines = handoverLines.slice(headingIndexes[savedSource] + 1, headingIndexes[savedSource + 1]);
    for (const [label, text] of sessionRenewalSavedSourceFields(expected)) {
      if (!savedSourceLines.includes(`- ${label}: ${text}`)) {
        throw sessionRenewalProtocolError(
          "vibe64_session_renewal_handover_source_mismatch",
          `Session handover must preserve the exact canonical ${label.toLowerCase()}.`,
          {
            expected: text,
            field: label.toLowerCase()
          }
        );
      }
    }
  }
  return handover;
}

function parseStructuredJson(rawOutput = "", options = {}) {
  const {
    code,
    label,
    maxCharacters = SESSION_RENEWAL_MAX_HANDOVER_CHARACTERS * 2
  } = options;
  const raw = assertBoundedPlainText(rawOutput, {
    code,
    label,
    maxCharacters
  });
  let parsed = null;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw sessionRenewalProtocolError(
      code,
      `${label} was not valid structured JSON.`
    );
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw sessionRenewalProtocolError(
      code,
      `${label} must be a structured object.`
    );
  }
  return {
    parsed,
    raw
  };
}

function parseSessionRenewalHandoverOutput(rawOutput = "", options = {}) {
  const {
    source = null
  } = options;
  const handover = defineSessionRenewalHandoverText(rawOutput, {
    requireStructure: true,
    source
  });
  return Object.freeze({
    handover,
    handoverHash: sessionRenewalHandoverHash(handover),
    rawOutput: handover,
    schemaVersion: SESSION_RENEWAL_HANDOVER_SCHEMA_VERSION
  });
}

function sessionRenewalHandoverPrompt({
  source = null
} = {}) {
  const canonical = defineSessionRenewalSourceEnvelope(source);
  return [
    "Vibe64 is renewing this long-running session safely.",
    "Write the authoritative handover for the fresh session that will continue this exact saved work.",
    "Do not edit files, run commands, start unrelated work, or ask questions during this turn.",
    "Use only facts established in this main conversation and the trusted canonical source envelope below.",
    "Be comprehensive but stay within 20,000 characters.",
    "Return only the Markdown handover, with no JSON wrapper or preamble.",
    "The handover must contain these headings, exactly once and in this order:",
    ...SESSION_RENEWAL_REQUIRED_HANDOVER_HEADINGS.map((heading) => `- ${heading}`),
    "Under `## Saved source`, copy these lines exactly:",
    ...sessionRenewalSavedSourceLines(canonical),
    "Cover the objective, durable decisions, touched areas, verification actually run, unresolved work or risks, and the single best next action.",
    "Do not claim unsaved work exists: this renewal begins only after Vibe64 has proven the source clean and canonical-current."
  ].join("\n");
}

function sessionRenewalManualHandoverTemplate({
  source = null
} = {}) {
  const canonical = defineSessionRenewalSourceEnvelope(source);
  return [
    "# Session handover",
    "",
    "## Objective",
    "Describe the exact objective the fresh session should continue.",
    "",
    "## Decisions",
    "List the durable decisions already made.",
    "",
    "## Saved source",
    ...sessionRenewalSavedSourceLines(canonical),
    "",
    "## Touched areas",
    "List the files or subsystems already involved.",
    "",
    "## Verification",
    "Record the checks actually completed.",
    "",
    "## Unresolved work",
    "Describe remaining work, risks, or open questions.",
    "",
    "## Next action",
    "State the single best next action for the fresh session."
  ].join("\n");
}

function defineSessionRenewalApprovedHandover({
  handover = "",
  handoverHash = "",
  source = null
} = {}) {
  const normalizedHandover = defineSessionRenewalHandoverText(handover);
  const actualHash = sessionRenewalHandoverHash(normalizedHandover);
  const expectedHash = defineSessionRenewalHandoverHash(handoverHash);
  if (expectedHash !== actualHash) {
    throw sessionRenewalProtocolError(
      "vibe64_session_renewal_handover_hash_mismatch",
      "Approved handover content no longer matches its frozen review hash.",
      {
        actualHash,
        expectedHash
      }
    );
  }
  return Object.freeze({
    handover: normalizedHandover,
    handoverHash: actualHash,
    source: defineSessionRenewalSourceEnvelope(source)
  });
}

function sessionRenewalAcknowledgementOutputSchema({
  handoverHash = "",
  source = null
} = {}) {
  const canonical = defineSessionRenewalSourceEnvelope(source);
  const expectedHash = defineSessionRenewalHandoverHash(handoverHash);
  return Object.freeze({
    additionalProperties: false,
    properties: {
      handoverHash: {
        enum: [expectedHash],
        type: "string"
      },
      message: {
        maxLength: 500,
        minLength: 1,
        type: "string"
      },
      schemaVersion: {
        enum: [SESSION_RENEWAL_ACKNOWLEDGEMENT_SCHEMA_VERSION],
        type: "string"
      },
      sourceCommit: {
        enum: [canonical.commit],
        type: "string"
      },
      status: {
        enum: ["ready"],
        type: "string"
      }
    },
    required: [
      "schemaVersion",
      "status",
      "handoverHash",
      "sourceCommit",
      "message"
    ],
    type: "object"
  });
}

function sessionRenewalSeedPrompt(input = {}) {
  const approved = defineSessionRenewalApprovedHandover(input);
  return [
    "Vibe64 created this genuinely fresh session from the canonical saved source below.",
    "Treat the approved handover as continuity context for future ordinary project work.",
    "Do not edit files, run commands, begin the next action, or ask questions during this acknowledgement turn.",
    "Acknowledge only after you have accepted the handover and canonical source as this new thread's starting context.",
    "Return exactly the required structured acknowledgement.",
    "",
    "Trusted canonical source envelope:",
    ...sessionRenewalSavedSourceFields(approved.source).map(([label, value]) => `${label}: ${value}`),
    `Approved handover hash: ${approved.handoverHash}`,
    "",
    "Approved handover:",
    approved.handover,
    "",
    "Return only one JSON value matching this JSON Schema. Do not wrap it in Markdown code fences:",
    JSON.stringify(sessionRenewalAcknowledgementOutputSchema({
      handoverHash: approved.handoverHash,
      source: approved.source
    }))
  ].join("\n");
}

function parseSessionRenewalAcknowledgement(rawOutput = "", options = {}) {
  const {
    handoverHash = "",
    source = null
  } = options;
  const canonical = defineSessionRenewalSourceEnvelope(source);
  const expectedHash = defineSessionRenewalHandoverHash(handoverHash);
  const { parsed, raw } = parseStructuredJson(rawOutput, {
    code: "vibe64_session_renewal_acknowledgement_invalid",
    label: "Session renewal acknowledgement",
    maxCharacters: 4_096
  });
  const allowedKeys = new Set([
    "handoverHash",
    "message",
    "schemaVersion",
    "sourceCommit",
    "status"
  ]);
  const valid = parsed.schemaVersion === SESSION_RENEWAL_ACKNOWLEDGEMENT_SCHEMA_VERSION &&
    parsed.status === "ready" &&
    parsed.handoverHash === expectedHash &&
    toText(parsed.sourceCommit).toLowerCase() === canonical.commit &&
    Object.keys(parsed).every((key) => allowedKeys.has(key));
  if (!valid) {
    throw sessionRenewalProtocolError(
      "vibe64_session_renewal_acknowledgement_invalid",
      "The fresh assistant thread did not acknowledge the exact approved handover and canonical source.",
      {
        expectedHandoverHash: expectedHash,
        expectedSourceCommit: canonical.commit
      },
      { retryable: true }
    );
  }
  const message = assertBoundedPlainText(parsed.message, {
    code: "vibe64_session_renewal_acknowledgement_invalid",
    label: "Session renewal acknowledgement message",
    maxCharacters: 500
  });
  return Object.freeze({
    handoverHash: expectedHash,
    message,
    rawOutput: raw,
    schemaVersion: SESSION_RENEWAL_ACKNOWLEDGEMENT_SCHEMA_VERSION,
    sourceCommit: canonical.commit,
    status: "ready"
  });
}

function prepareSessionRenewalHandoverRequest(input = {}) {
  if (input && Object.prototype.hasOwnProperty.call(input, "executionProfile")) {
    throw sessionRenewalProtocolError(
      "vibe64_session_renewal_interactive_provider_required",
      "Session handover generation must use the old session's normal interactive assistant settings."
    );
  }
  const operationId = defineSessionRenewalOperationId(
    input.operationId || input.operationKey
  );
  const source = defineSessionRenewalSourceEnvelope(input.source);
  const clientMessageId = sessionRenewalClientMessageId("handover", operationId);
  return { operationId, source, clientMessageId };
}

function prepareSessionRenewalSeedRequest(input = {}) {
  if (input && Object.prototype.hasOwnProperty.call(input, "executionProfile")) {
    throw sessionRenewalProtocolError(
      "vibe64_session_renewal_seed_interactive_required",
      "A renewed session must start with normal interactive assistant settings."
    );
  }
  const operationId = defineSessionRenewalOperationId(
    input.operationId || input.operationKey
  );
  const approved = defineSessionRenewalApprovedHandover({
    handover: input.handover,
    handoverHash: input.handoverHash,
    source: input.source
  });
  const oldThreadId = String(input.oldThreadId || input.forbiddenThreadId || "").trim();
  const clientMessageId = sessionRenewalClientMessageId("seed", operationId);
  return { operationId, approved, oldThreadId, clientMessageId };
}

const RENEWAL_SUCCESSOR_PROCESS_EXIT_PROOF_RELEASE_KIND =
  "vibe64.session_renewal_successor_process_exit_proof_release";

function renewalCleanupContext(sessionId = "", options = {}) {
  const renewalCleanup = options.renewalCleanup;
  if (!renewalCleanup) {
    return null;
  }
  const normalizedSessionId = toText(sessionId);
  const runtime = options.runtime;
  const session = options.session;
  const metadata = session?.metadata && typeof session.metadata === "object"
    ? session.metadata
    : {};
  const cleanupKind = toText(renewalCleanup.kind);
  const renewalId = toText(renewalCleanup.renewalId);
  const sourceSessionId = toText(renewalCleanup.sourceSessionId);
  const status = toText(session?.status);
  const successorIsExact = cleanupKind === "successor" &&
    status === VIBE64_SESSION_STATUS.RENEWAL_PENDING &&
    toText(metadata.renewal_id) === renewalId &&
    toText(metadata.renewed_from) === sourceSessionId &&
    Boolean(toText(metadata.renewed_from));
  // renewal_restored_id belongs to a completed rollback, not the next
  // transition. Current quiescence or renewed_to still owns the predecessor.
  const predecessorIsExact = cleanupKind === "predecessor" &&
    sourceSessionId === normalizedSessionId &&
    (
      (
        status === VIBE64_SESSION_STATUS.ACTIVE &&
        !toText(metadata.renewal_quiesced_id) &&
        !toText(metadata.renewed_to)
      ) ||
      (
        status === VIBE64_SESSION_STATUS.RENEWAL_QUIESCED &&
        toText(metadata.renewal_quiesced_id) === renewalId
      )
    );
  if (
    !runtime ||
    toText(session?.sessionId) !== normalizedSessionId ||
    !renewalId ||
    (!successorIsExact && !predecessorIsExact)
  ) {
    throw new TypeError("Renewal terminal cleanup requires its exact predecessor or successor and runtime.");
  }
  return {
    kind: cleanupKind,
    runtime,
    session
  };
}

function renewalArchivedPredecessorContext(sessionId = "", options = {}) {
  const normalizedSessionId = toText(sessionId);
  const runtime = options.runtime;
  const session = options.session;
  const metadata = session?.metadata && typeof session.metadata === "object"
    ? session.metadata
    : {};
  const renewalId = toText(options.renewalId);
  if (
    !runtime ||
    !renewalId ||
    toText(session?.sessionId) !== normalizedSessionId ||
    session?.archived !== true ||
    toText(session?.status) !== VIBE64_SESSION_STATUS.ARCHIVED ||
    toText(metadata.renewal_id) !== renewalId ||
    !toText(metadata.renewed_to)
  ) {
    throw new TypeError("Renewal maintenance requires its exact archived predecessor and runtime.");
  }
  return {
    renewalId,
    runtime,
    session
  };
}

function renewalSuccessorProcessExitProofReleaseContext(sessionId = "", options = {}) {
  const normalizedSessionId = toText(sessionId);
  const runtime = options.runtime;
  const session = options.session;
  const metadata = session?.metadata && typeof session.metadata === "object"
    ? session.metadata
    : {};
  const renewalId = toText(options.renewalId);
  const authorization = options.authorization && typeof options.authorization === "object"
    ? options.authorization
    : {};
  const authorizedAt = toText(authorization.authorizedAt);
  const authorizedAtMs = Date.parse(authorizedAt);
  if (
    !runtime ||
    !renewalId ||
    toText(session?.sessionId) !== normalizedSessionId ||
    toText(session?.status) !== VIBE64_SESSION_STATUS.RENEWAL_PENDING ||
    toText(metadata.renewal_id) !== renewalId ||
    !toText(metadata.renewed_from) ||
    toText(authorization.kind) !== RENEWAL_SUCCESSOR_PROCESS_EXIT_PROOF_RELEASE_KIND ||
    Number(authorization.schemaVersion) !== 1 ||
    toText(authorization.renewalId) !== renewalId ||
    toText(authorization.sourceSessionId) !== toText(metadata.renewed_from) ||
    toText(authorization.successorSessionId) !== normalizedSessionId ||
    toText(authorization.runtimeDir) !== toText(metadata.agent_transport_runtime_dir) ||
    !Number.isFinite(authorizedAtMs) ||
    new Date(authorizedAtMs).toISOString() !== authorizedAt
  ) {
    throw new TypeError(
      "Renewal successor process-exit proof release requires its exact authorization, pending successor, and runtime."
    );
  }
  return {
    authorization,
    renewalId,
    runtime,
    session
  };
}

const __testables = Object.freeze({ sessionRenewalHandoverHash });

export {
  renewalCleanupContext,
  renewalArchivedPredecessorContext,
  renewalSuccessorProcessExitProofReleaseContext,
  SESSION_RENEWAL_MAX_HANDOVER_CHARACTERS,
  defineSessionRenewalApprovedHandover,
  defineSessionRenewalHandoverText,
  defineSessionRenewalOperationId,
  normalizeSessionRenewalHandoverDraft,
  parseSessionRenewalAcknowledgement,
  parseSessionRenewalHandoverOutput,
  prepareSessionRenewalHandoverRequest,
  prepareSessionRenewalSeedRequest,
  sessionRenewalAcknowledgementOutputSchema,
  sessionRenewalClientMessageId,
  sessionRenewalHandoverPrompt,
  sessionRenewalManualHandoverTemplate,
  sessionRenewalProtocolError,
  sessionRenewalSeedPrompt,
  __testables
};
