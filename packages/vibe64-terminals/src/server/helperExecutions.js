import { constants } from "node:fs";
import { readFile, rm, rmdir } from "node:fs/promises";
import path from "node:path";
import { writeFileAtomic } from "@local/vibe64-core/server/atomicFile";
import { trustedProjectRoot } from "@local/vibe64-core/server/trustedSessionRecords";

// The execution each tool-less assistant helper's turn reported (its trusted helper-execution event), kept where no
// session writes, so the helper's cleanup stops only that one. Every helper keeps a record of itself for its cleanup (a
// background task's, a database question's, a source explanation's, a progress summary's, a review's), most of them
// in a session's own folder or below the state root, which a session can rewrite: every session's AI, its commands and
// its Preview run as the editor's own account. A record naming another session's execution, or one the session made up,
// stops nothing: its cleanup hands on the record's execution id only when it is the one kept here, otherwise "".
//
// A project's helpers keep theirs in the project's private folder, editor-private/projects/<key>/assistant-helpers/
// (Core's trustedSessionRecords.js, trustedProjectRoot), which every session, agent and Preview has hidden; a runtime
// root with no private state (a test's, a fixture's) keeps them beside its helpers, below it. A helper that is not a
// project's (a retained Helper) names its own folder.
//
//   <kept root>/<helper id>/execution-id
//
// The helper's owner is kept there too (keepHelperOwner): the native conversation its turn reported and the AI
// selection it ran with, which pick the conversation its cleanup deletes and the AI, so the credential, the cleanup
// acts with. Every kind keeps it: a session's name, a Save's commit subject, a prompt hint, a database question, a
// source explanation, a progress summary, a Colleague summary and a lesson review. A record's own conversationId and
// selection, a session's to write, are never read; a helper with no owner kept here is closed without a native call,
// its own folder removed. Two upgrades kept the owners of helpers an earlier release left open:
// 20261224-helper-owners those of the first three kinds, 20261225-helper-owners-other-kinds the rest.
//
//   <kept root>/<helper id>/owner.json   { conversationId, selection, executionProfile }

const HELPERS_FOLDER = "assistant-helpers";
const EXECUTION_FILE = "execution-id";
const OWNER_FILE = "owner.json";
const HELPER_ID = /^[a-z][a-z0-9]{0,31}_[a-f0-9-]+$/u;

/**
 * Where a project's helpers keep the executions their turns reported.
 * @param {string} projectRuntimeRoot the project's runtime root (a runtime's stateRoot)
 */
function projectHelperExecutions(projectRuntimeRoot) {
  return path.join(trustedProjectRoot(projectRuntimeRoot) || projectRuntimeRoot, HELPERS_FOLDER);
}

function keptFile(keptRoot, helperId, name = EXECUTION_FILE) {
  if (!path.isAbsolute(keptRoot || "") || !HELPER_ID.test(String(helperId || ""))) return "";
  return path.join(keptRoot, helperId, name);
}

async function readKept(file) {
  return readFile(file, { encoding: "utf8", flag: constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK })
    .catch(() => "");
}

/**
 * Keeps the execution a helper's own turn reported.
 * @param {string} keptRoot
 * @param {string} helperId
 * @param {string} executionId
 */
async function keepHelperExecution(keptRoot, helperId, executionId) {
  const file = keptFile(keptRoot, helperId);
  if (!file) throw new Error("A helper's execution is kept only for a helper of its own folder.");
  if (!executionId || await readKept(file) === executionId) return;
  await writeFileAtomic(file, executionId, { directoryMode: 0o700, fileMode: 0o600 });
}

/**
 * The execution id a helper's record names, when it is the one the helper's turn reported; "" for any other.
 * @param {string} keptRoot
 * @param {string} helperId
 * @param {string} executionId
 */
async function provenHelperExecution(keptRoot, helperId, executionId) {
  const file = keptFile(keptRoot, helperId);
  const named = typeof executionId === "string" ? executionId.trim() : "";
  if (!file || !named) return "";
  return await readKept(file) === named ? named : "";
}

/**
 * Keeps a helper's owner as its own turn reported it: the native conversation, the AI selection and the execution
 * profile its cleanup uses.
 * @param {string} keptRoot
 * @param {string} helperId
 * @param {{ conversationId?: string, selection?: unknown, executionProfile?: unknown }} owner
 */
async function keepHelperOwner(keptRoot, helperId, { conversationId = "", selection = null, executionProfile = null } = {}) {
  const file = keptFile(keptRoot, helperId, OWNER_FILE);
  if (!file) throw new Error("A helper's owner is kept only for a helper of its own folder.");
  const owner = {
    conversationId: String(conversationId || ""),
    selection: selection ?? null,
    executionProfile: executionProfile ?? null
  };
  const text = `${JSON.stringify(owner)}\n`;
  if (await readKept(file) === text) return;
  await writeFileAtomic(file, text, { directoryMode: 0o700, fileMode: 0o600 });
}

/**
 * A helper's kept owner, or null when none is kept (a helper record the editor never made, or a session made up).
 * @param {string} keptRoot
 * @param {string} helperId
 * @returns {Promise<{ conversationId: string, selection: unknown, executionProfile: unknown } | null>}
 */
async function keptHelperOwner(keptRoot, helperId) {
  const file = keptFile(keptRoot, helperId, OWNER_FILE);
  const text = file ? await readKept(file) : "";
  if (!text) return null;
  try {
    const owner = JSON.parse(text);
    if (!owner || typeof owner !== "object" || Array.isArray(owner)) return null;
    return {
      conversationId: typeof owner.conversationId === "string" ? owner.conversationId : "",
      selection: owner.selection ?? null,
      executionProfile: owner.executionProfile ?? null
    };
  } catch {
    return null;
  }
}

/**
 * What a helper's cleanup deletes, from its kept owner: the native conversation and execution profile its turn reported,
 * the execution its record names only when it is the one kept (provenHelperExecution), and the AI selection whose
 * credential the cleanup acts with; null when no owner is kept, and such a helper is closed with no native call.
 * @param {string} keptRoot
 * @param {string} helperId
 * @param {unknown} executionId the execution the helper's record names
 * @returns {Promise<null | { input: { conversationId: string, cleanupExecutionId: string, executionProfile?: unknown },
 *   assistantSelection: unknown }>}
 */
async function helperCleanupRequest(keptRoot, helperId, executionId) {
  const owner = await keptHelperOwner(keptRoot, helperId);
  if (!owner) return null;
  return {
    input: {
      conversationId: owner.conversationId,
      cleanupExecutionId: await provenHelperExecution(keptRoot, helperId, String(executionId ?? "")),
      ...(owner.executionProfile ? { executionProfile: owner.executionProfile } : {})
    },
    assistantSelection: owner.selection
  };
}

/**
 * Forgets a closed helper's execution.
 * @param {string} keptRoot
 * @param {string} helperId
 */
async function forgetHelperExecution(keptRoot, helperId) {
  const file = keptFile(keptRoot, helperId);
  if (!file) return;
  await rm(file, { force: true });
  await rm(keptFile(keptRoot, helperId, OWNER_FILE), { force: true });
  // Beside its helper (a runtime root with no private state) the folder is the helper's own, which its cleanup removes.
  await rmdir(path.dirname(file)).catch(() => undefined);
}

export {
  forgetHelperExecution,
  helperCleanupRequest,
  keepHelperExecution,
  keepHelperOwner,
  keptHelperOwner,
  projectHelperExecutions,
  provenHelperExecution
};
