import {
  VIBE64_AGENT_EXECUTION_PROFILE_IDS,
  VIBE64_AGENT_EXECUTION_WORKLOAD_IDS,
  defineVibe64AgentExecutionProfileRequest
} from "@local/vibe64-runtime/shared";

import { cleanupBackgroundTaskHelper, runBackgroundTaskHelperTurn } from "./assistantHelperTurn.js";
import { SESSION_SAVE_TASK_ID } from "./sessionWorkTasks.js";
import { normalizeText } from "@jskit-ai/kernel/shared/support/normalize";
import { logOperationalEvent } from "@local/vibe64-core/server/logging";
import { doNothing } from "@local/vibe64-core/shared/doNothing";

const MAX_COMMIT_SUBJECT_LENGTH = 72;
// Room for a fix's symptom word for word, its cause and its class: what else could fail the same way, and what was checked.
const MAX_COMMIT_BODY_LENGTH = 6000;
// The session metadata value holding the commit message its AI recorded for the next Save.
const SESSION_SAVE_MESSAGE_METADATA = "session_save_message";
const MAX_PROMPT_FILES = 40;
const MAX_PROMPT_PATH_LENGTH = 180;
const MAX_PROMPT_STATUS_LENGTH = 32;
const SESSION_SAVE_COMMIT_EXECUTION_PROFILE = defineVibe64AgentExecutionProfileRequest({
  profileId: VIBE64_AGENT_EXECUTION_PROFILE_IDS.HELPER,
  workloadId: VIBE64_AGENT_EXECUTION_WORKLOAD_IDS.COMMIT_TITLE
});
const SESSION_SAVE_COMMIT_OUTPUT_SCHEMA = Object.freeze({
  additionalProperties: false,
  properties: {
    subject: {
      maxLength: MAX_COMMIT_SUBJECT_LENGTH,
      minLength: 1,
      type: "string"
    }
  },
  required: ["subject"],
  type: "object"
});

function commitMessageError(message, code, suffix = "failed") {
  const error = new Error(message);
  error.code = code || `vibe64_session_save_message_${suffix}`;
  return error;
}

function boundedPath(value = "") {
  const path = normalizeText(value);
  return path.length <= MAX_PROMPT_PATH_LENGTH
    ? path
    : `…${path.slice(-(MAX_PROMPT_PATH_LENGTH - 1))}`;
}

function changeDescription(file = {}) {
  const status = normalizeText(file.status || file.changeType || "Changed").slice(0, MAX_PROMPT_STATUS_LENGTH);
  const path = boundedPath(file.path || file.newPath || file.oldPath);
  const added = Number.isFinite(Number(file.added)) ? Number(file.added) : 0;
  const deleted = Number.isFinite(Number(file.deleted)) ? Number(file.deleted) : 0;
  return `- ${status}: ${path} (+${added} -${deleted})`;
}

function sessionSaveCommitMessagePrompt(changes = {}) {
  const files = (Array.isArray(changes.files) ? changes.files : []).slice(0, MAX_PROMPT_FILES);
  const totalCount = Math.max(files.length, Number(changes.totalCount) || 0);
  const omitted = Math.max(0, totalCount - files.length);
  return [
    "Write the Git commit subject for the project changes listed below.",
    "Return the subject in the required structured response.",
    `Use an imperative, specific description of the user-visible or architectural outcome. Maximum ${MAX_COMMIT_SUBJECT_LENGTH} characters.`,
    "Do not use Markdown, quotes, a trailing full stop, issue numbers, or generic wording such as 'save work', 'update files', or 'changes'.",
    "Do not inspect the repository and do not use tools. Base the subject only on this bounded change summary.",
    "",
    `Changed files: ${totalCount}`,
    ...files.map(changeDescription),
    ...(omitted ? [`- …and ${omitted} more changed files`] : [])
  ].join("\n");
}

function parseSessionSaveCommitMessage(value = "") {
  let envelope = value;
  if (typeof value === "string") {
    try {
      envelope = JSON.parse(value);
    } catch {
      throw commitMessageError(
        "The assistant did not return a valid structured commit subject. Save was not started.",
        "vibe64_session_save_message_invalid"
      );
    }
  }
  if (
    !envelope ||
    typeof envelope !== "object" ||
    Array.isArray(envelope) ||
    Object.keys(envelope).length !== 1 ||
    typeof envelope.subject !== "string"
  ) {
    throw commitMessageError(
      "The assistant did not return a valid structured commit subject. Save was not started.",
      "vibe64_session_save_message_invalid"
    );
  }
  return normalizeSessionSaveCommitMessage(envelope.subject);
}

const hasControlCharacters = text => [...text].some((character) => {
  const codePoint = character.codePointAt(0);
  return codePoint <= 31 || codePoint === 127;
});

/** Why a commit subject is refused, as an error code suffix, or "" when it may be used. */
function subjectProblem(subject) {
  if (
    !subject ||
    subject.length > MAX_COMMIT_SUBJECT_LENGTH ||
    hasControlCharacters(subject) ||
    /^([`'"]|[-*#]\s)/u.test(subject) ||
    /([`'"])$/u.test(subject) ||
    /\.$/u.test(subject)
  ) return "subject_invalid";
  return /^(save( vibe64)? work|update files|changes)$/iu.test(subject) ? "generic" : "";
}

function normalizeSessionSaveCommitMessage(value = "") {
  const subject = normalizeText(value);
  const problem = subjectProblem(subject);
  if (problem === "subject_invalid") {
    throw commitMessageError(
      "The assistant did not return one valid commit subject. Save was not started.",
      "vibe64_session_save_message_subject_invalid"
    );
  }
  if (problem === "generic") {
    throw commitMessageError(
      "The assistant returned a generic commit subject. Save was not started.",
      "vibe64_session_save_message_generic"
    );
  }
  return subject;
}

/**
 * The commit message the session's AI records for the next Save (`vibe64-helper session save-message`), trimmed:
 * a subject line held to the Helper's rules, then optionally a blank line and a body of at most
 * MAX_COMMIT_BODY_LENGTH characters whose only control characters are line breaks. Refused with the Helper's codes.
 * @param {unknown} value
 */
function sessionSaveStory(value) {
  const text = typeof value === "string" ? value.replace(/\r\n/gu, "\n").trim() : "";
  const [subject = "", separator, ...bodyLines] = text.split("\n");
  const body = bodyLines.join("\n").trim();
  const problem = subjectProblem(subject.trim());
  if (problem === "generic") {
    throw commitMessageError(
      "The commit message's subject is generic: say what changed. Nothing was recorded.",
      "vibe64_session_save_message_generic"
    );
  }
  if (problem || subject !== subject.trim()) {
    throw commitMessageError(
      `The commit message's first line must be its subject: one line of at most ${MAX_COMMIT_SUBJECT_LENGTH} ` +
        "characters, without quotes, a list or heading mark, or a trailing full stop. Nothing was recorded.",
      "vibe64_session_save_message_subject_invalid"
    );
  }
  if (separator !== undefined && (separator.trim() || !body || body.length > MAX_COMMIT_BODY_LENGTH ||
    hasControlCharacters(body.replace(/\n/gu, "")))) {
    throw commitMessageError(
      "After the subject, the commit message needs one blank line, then a body of at most " +
        `${MAX_COMMIT_BODY_LENGTH} characters without control characters other than line breaks. Nothing was recorded.`,
      "vibe64_session_save_message_body_invalid"
    );
  }
  return body ? `${subject}\n\n${body}` : subject;
}

/**
 * The message one Save commits: the one a caller in this process gives, else the one the session's AI recorded since
 * the last Save, else "" (the Helper names each commit). `spend` passes Save's result through once it saved, deleting
 * the recorded message it used unless the AI recorded a newer one while Save ran.
 * @param {{ readMetadataValue: Function, deleteMetadataValue: Function }} store the session's store
 * @param {string} sessionId
 * @param {string} [callerMessage]
 */
async function sessionSaveMessage(store, sessionId, callerMessage = "") {
  const recorded = callerMessage ? "" : await store.readMetadataValue(sessionId, SESSION_SAVE_MESSAGE_METADATA);
  return {
    message: callerMessage || recorded,
    spend: async (result) => {
      if (recorded && await store.readMetadataValue(sessionId, SESSION_SAVE_MESSAGE_METADATA) === recorded) {
        await store.deleteMetadataValue(sessionId, SESSION_SAVE_MESSAGE_METADATA);
      }
      return result;
    }
  };
}

function cleanupSessionSaveCommitMessage({ agent, agentContext = {} } = {}) {
  return cleanupBackgroundTaskHelper({ agent, agentContext, taskId: SESSION_SAVE_TASK_ID, fail: commitMessageError, prefix: "naming" });
}

async function generateSessionSaveCommitMessage({ agent, agentContext = {}, changes = {} } = {}) {
  const result = await runBackgroundTaskHelperTurn({
    agent,
    agentContext,
    taskId: SESSION_SAVE_TASK_ID,
    profile: SESSION_SAVE_COMMIT_EXECUTION_PROFILE,
    outputSchema: SESSION_SAVE_COMMIT_OUTPUT_SCHEMA,
    prompt: () => sessionSaveCommitMessagePrompt(changes),
    promptLabel: "Name saved work",
    stableContext: "Write only a commit subject from supplied changes. You have no tools or project access.",
    fail: commitMessageError,
    prefix: "naming"
  });
  return { executionProfile: result.executionProfile, subject: parseSessionSaveCommitMessage(result.text) };
}

/**
 * The version name for one Save: the assistant's, or a checkpoint-based one when naming is unavailable.
 * @param {{ changes: object, checkpoint: { checkpointTree: string } }} prepared
 * @param {object} options
 * @param {SessionAgentManager} options.agent
 * @param {object} options.agentContext
 * @param {RuntimeLogger} options.logger
 * @param {Function} [options.onProgress]
 * @param {string} options.operationId
 * @param {string} options.sessionId
 */
async function nameSessionSave(prepared, { agent, agentContext, logger, onProgress = doNothing, operationId, sessionId }) {
  try {
    return await generateSessionSaveCommitMessage({
      agent,
      agentContext,
      changes: prepared.changes
    });
  } catch (error) {
    // Naming is optional. Leave failed thread ownership intact and let the
    // repository owner enforce the normal checkpoint and publish checks.
    logOperationalEvent(logger, "warn", {
      code: error.code || "vibe64_session_save_message_failed",
      component: "vibe64.session_save",
      event: "vibe64.session_save.message_fallback",
      operationId,
      sessionId
    }, "Assistant naming was unavailable; Save is using a checkpoint-based version name.");
    await onProgress({
      code: error.code || "vibe64_session_save_message_failed",
      kind: "message",
      message: "Assistant naming is unavailable. Saving with a checkpoint-based version name.",
      stage: "message-fallback"
    });
    return {
      executionProfile: null,
      subject: `Save work ${prepared.checkpoint.checkpointTree.slice(0, 12)}`
    };
  }
}

const __testables = Object.freeze({ normalizeSessionSaveCommitMessage, sessionSaveCommitMessagePrompt });

export {
  SESSION_SAVE_MESSAGE_METADATA,
  cleanupSessionSaveCommitMessage,
  generateSessionSaveCommitMessage,
  nameSessionSave,
  sessionSaveMessage,
  sessionSaveStory,
  __testables
};
