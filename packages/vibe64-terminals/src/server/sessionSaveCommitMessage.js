import { randomUUID } from "node:crypto";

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
// The session metadata value holding the commit message its AI recorded for the next Save, with each repository's
// work (`trees`, by its earlier name: the checkpoint's `sessionWork`, what the session changes from its saved version).
const SESSION_SAVE_MESSAGE_METADATA = "session_save_message";
// Why the AI's last recorded message was refused, until a Save says so or a message is recorded after it: its fault, as
// plain text, which every release reads; a record `{ fault, id }` is read as its fault too (refusedFault), so a later
// release may write it (docs/state-upgrades.md: a format changes over two releases).
const SESSION_SAVE_MESSAGE_REFUSED_METADATA = "session_save_message_refused";
// Each refusal's own id, beside it, since faults are a few fixed sentences: a Save spends only the refusal it read.
const SESSION_SAVE_MESSAGE_REFUSED_ID_METADATA = "session_save_message_refused_id";
// The session's own repository among the trees a message was recorded on; each connected copy is there by its name.
const OWN_REPOSITORY_TREE = "";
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

/**
 * What is wrong with a commit subject, in words that name it ("is 81 characters; at most 72"), or "" when it may be
 * used. Quoted words inside a subject are ordinary commit wording; only a subject wrapped whole in quotes is refused
 * (21 Dec 2026: `Requests drop "deeply"` was refused, and its Save committed a generated subject).
 * @param {string} subject
 */
function subjectFault(subject) {
  if (!subject) return "is empty";
  if (subject.length > MAX_COMMIT_SUBJECT_LENGTH) return `is ${subject.length} characters; at most ${MAX_COMMIT_SUBJECT_LENGTH}`;
  if (hasControlCharacters(subject)) return "has control characters";
  if (/^([`'"])(?:(?!\1).)*\1$/u.test(subject)) return "is wrapped in quotes";
  if (/^[-*#]\s/u.test(subject)) return "starts with a list or heading mark";
  if (/\.$/u.test(subject)) return "ends with a full stop";
  return "";
}

/** Why a commit subject is refused, as an error code suffix, or "" when it may be used. */
function subjectProblem(subject) {
  if (subjectFault(subject)) return "subject_invalid";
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
    throw Object.assign(commitMessageError(
      "The commit message's subject is generic: say what changed. Nothing was recorded.",
      "vibe64_session_save_message_generic"
    ), { fault: "its subject is generic" });
  }
  if (problem || subject !== subject.trim()) {
    const fault = !text ? "has no subject" : subject !== subject.trim() ? "subject starts or ends with spaces" : `subject ${subjectFault(subject.trim())}`;
    throw Object.assign(commitMessageError(
      `The commit message ${fault}: its first line is its subject, one line of at most ${MAX_COMMIT_SUBJECT_LENGTH} ` +
        "characters, not wrapped in quotes, with no list or heading mark and no trailing full stop. Nothing was recorded.",
      "vibe64_session_save_message_subject_invalid"
    ), { fault: fault.replace(/^subject /u, "its subject ") });
  }
  if (separator !== undefined) {
    // The one fault found, named: a tab in the body is no blank-line problem.
    const fault = separator.trim() ? "its subject is not followed by one blank line"
      : !body ? "its body is empty after the blank line"
          : body.length > MAX_COMMIT_BODY_LENGTH ? `its body is ${body.length} characters; at most ${MAX_COMMIT_BODY_LENGTH}`
            : hasControlCharacters(body.replace(/\n/gu, "")) ? "its body has control characters, such as tabs; only line breaks are allowed" : "";
    if (fault) {
      throw Object.assign(commitMessageError(
        `The commit message ${fault}. After the subject it needs one blank line, then a body of at most ` +
          `${MAX_COMMIT_BODY_LENGTH} characters without control characters other than line breaks. Nothing was recorded.`,
        "vibe64_session_save_message_body_invalid"
      ), { fault });
    }
  }
  return body ? `${subject}\n\n${body}` : subject;
}

/** A stored record's message and the trees it was recorded on, or null for none or one without its trees. */
function savedRecord(stored) {
  try {
    const record = JSON.parse(stored);
    const trees = record?.trees;
    return typeof record?.message === "string" && trees && typeof trees === "object" && !Array.isArray(trees)
      ? { message: record.message, trees }
      : null;
  } catch {
    return null;
  }
}

/**
 * The fault a stored refusal names: the whole value, plain text as refusals are written, or its record's.
 * @param {string} stored
 */
function refusedFault(stored) {
  try {
    const record = JSON.parse(stored);
    if (typeof record?.fault === "string") return record.fault;
  } catch {
    // Plain text: the fault itself.
  }
  return stored;
}

/**
 * Records the commit message for the session's next Save (`vibe64-helper session save-message`), checked by
 * `sessionSaveStory` before anything is captured, with the session's work Save would commit in each repository
 * now: the session's own (`OWN_REPOSITORY_TREE`) and each connected copy's, by its name. Resolves to the message.
 * @param {{ writeMetadataValue: Function, deleteMetadataValue: Function }} store the session's store
 * @param {string} sessionId
 * @param {unknown} value the message as the AI wrote it
 * @param {() => Promise<Record<string, string>>} captureTrees
 */
async function recordSessionSaveMessage(store, sessionId, value, captureTrees) {
  let message;
  try {
    message = sessionSaveStory(value);
  } catch (error) {
    // A refused message is never lost silently: the next Save that names its commit itself says why (sessionSaveMessage).
    // It replaces any message recorded before it, which is no longer the AI's last word on the work. Its id tells it
    // from an earlier refusal in the same words, which a Save that read that one spends.
    await store.writeMetadataValue(sessionId, SESSION_SAVE_MESSAGE_REFUSED_ID_METADATA, randomUUID());
    await store.writeMetadataValue(sessionId, SESSION_SAVE_MESSAGE_REFUSED_METADATA, error.fault || error.message);
    await store.deleteMetadataValue(sessionId, SESSION_SAVE_MESSAGE_METADATA);
    throw error;
  }
  const trees = await captureTrees();
  await store.writeMetadataValue(sessionId, SESSION_SAVE_MESSAGE_METADATA, JSON.stringify({ message, trees }));
  await store.deleteMetadataValue(sessionId, SESSION_SAVE_MESSAGE_REFUSED_METADATA);
  await store.deleteMetadataValue(sessionId, SESSION_SAVE_MESSAGE_REFUSED_ID_METADATA);
  return message;
}

/**
 * The commit message the session's AI recorded, or "" when none is, or one was recorded without its work's trees.
 * @param {{ readMetadataValue: Function }} store the session's store
 * @param {string} sessionId
 */
async function recordedSessionSaveMessage(store, sessionId) {
  return savedRecord(await store.readMetadataValue(sessionId, SESSION_SAVE_MESSAGE_METADATA))?.message || "";
}

/**
 * The message one Save commits: the one a caller in this process gives, else the one the session's AI recorded since
 * the last Save, while it still describes the work, else "" (the Helper names each commit). A recorded message
 * describes only the work it was recorded on: every repository Save commits is compared (`compare`) with the work it
 * had then, which an Update bringing in other sessions' work leaves as it was, and once one differs, or the record has
 * no trees or other repositories, the message is not used and `older` says so. `spend` passes Save's result through
 * once it saved, marked `recordedMessageOlder` then, deleting the record unless the AI recorded a newer one while Save
 * ran, and the refusal it read unless the AI's message was refused again meanwhile, in the same words or not.
 * @param {{ readMetadataValue: Function, deleteMetadataValue: Function }} store the session's store
 * @param {string} sessionId
 * @param {string} callerMessage
 * @param {string[]} repositories the repositories this Save may commit: `OWN_REPOSITORY_TREE` and each copy's name
 */
async function sessionSaveMessage(store, sessionId, callerMessage, repositories) {
  const stored = callerMessage ? "" : await store.readMetadataValue(sessionId, SESSION_SAVE_MESSAGE_METADATA);
  const refusal = await store.readMetadataValue(sessionId, SESSION_SAVE_MESSAGE_REFUSED_METADATA) || "";
  const refusalId = refusal ? await store.readMetadataValue(sessionId, SESSION_SAVE_MESSAGE_REFUSED_ID_METADATA) || "" : "";
  const refused = refusal ? refusedFault(refusal) : "";
  const record = stored ? savedRecord(stored) : null;
  const sameRepositories = record &&
    JSON.stringify(Object.keys(record.trees).sort()) === JSON.stringify([...repositories].sort());
  let older = Boolean(stored) && !sameRepositories;
  return {
    /**
     * Compares one repository's work, as Save commits it, with the one the message was recorded on.
     * @param {string} repository
     * @param {() => Promise<string> | string} tree read only while the message could still be used
     */
    async compare(repository, tree) {
      if (record && !older && record.trees[repository] !== await tree()) older = true;
    },
    get message() {
      return callerMessage || (record && !older ? record.message : "");
    },
    get older() {
      return older;
    },
    spend: async (result) => {
      if (stored && await store.readMetadataValue(sessionId, SESSION_SAVE_MESSAGE_METADATA) === stored) {
        await store.deleteMetadataValue(sessionId, SESSION_SAVE_MESSAGE_METADATA);
      }
      // A refusal written while Save ran is about the work after it, and stays for the next Save, even in the same words:
      // its id is its own.
      if (refusal && await store.readMetadataValue(sessionId, SESSION_SAVE_MESSAGE_REFUSED_METADATA) === refusal &&
          (await store.readMetadataValue(sessionId, SESSION_SAVE_MESSAGE_REFUSED_ID_METADATA) || "") === refusalId) {
        await store.deleteMetadataValue(sessionId, SESSION_SAVE_MESSAGE_REFUSED_METADATA);
        await store.deleteMetadataValue(sessionId, SESSION_SAVE_MESSAGE_REFUSED_ID_METADATA);
      }
      // The AI's last message was refused and Save named its commit itself: it says why (21 Dec 2026).
      const named = !callerMessage && !(record && !older);
      return {
        ...result,
        ...(older ? { recordedMessageOlder: true } : {}),
        ...(refused && named ? { recordedMessageRefused: refused } : {})
      };
    }
  };
}

/**
 * The commit message the session's AI recorded, for a pass's record commit when Vibe64 archives the pass's completed
 * plan: used only while it describes the work as it is now in the session's own repository (`ownTree`, read only when
 * a message is recorded), and `spend` deletes it once used, unless the AI recorded a newer one meanwhile, so the next
 * Save names the work after it afresh. Null when none is recorded or it describes other work.
 * @param {{ readMetadataValue: Function, deleteMetadataValue: Function }} store the session's store
 * @param {string} sessionId
 * @param {() => Promise<string>} ownTree the work Save would commit now in the session's own repository
 * @returns {Promise<{ message: string, spend: () => Promise<void> } | null>}
 */
async function recordedPassSaveMessage(store, sessionId, ownTree) {
  const stored = await store.readMetadataValue(sessionId, SESSION_SAVE_MESSAGE_METADATA);
  const record = stored ? savedRecord(stored) : null;
  if (!record || record.trees[OWN_REPOSITORY_TREE] !== await ownTree()) return null;
  return {
    message: record.message,
    async spend() {
      if (await store.readMetadataValue(sessionId, SESSION_SAVE_MESSAGE_METADATA) === stored) {
        await store.deleteMetadataValue(sessionId, SESSION_SAVE_MESSAGE_METADATA);
      }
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
 * The version name for one Save without a recorded message: the session's own commits' messages, oldest first and
 * whole, when it made commits of its own; else the assistant's, or a checkpoint-based one when naming is unavailable.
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
  if (prepared.ownMessages) return { executionProfile: null, subject: prepared.ownMessages };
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
  OWN_REPOSITORY_TREE,
  SESSION_SAVE_MESSAGE_METADATA,
  SESSION_SAVE_MESSAGE_REFUSED_METADATA,
  cleanupSessionSaveCommitMessage,
  generateSessionSaveCommitMessage,
  nameSessionSave,
  recordSessionSaveMessage,
  recordedPassSaveMessage,
  recordedSessionSaveMessage,
  sessionSaveMessage,
  sessionSaveStory,
  __testables
};
