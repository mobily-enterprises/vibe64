import path from "node:path";
import { randomUUID } from "node:crypto";
import { AppError } from "@jskit-ai/kernel/server/runtime";
import { prepareConversationAttachmentMessage } from "@jskit-ai/assistant-core/shared/conversation";
import {
  conversationAttachmentContentType,
  conversationAttachmentReference,
  normalizeVibe64ConversationAttachments
} from "@local/vibe64-runtime/shared";
import { vibe64Result } from "./terminalShared.js";
import { sessionClosingReason, sessionIsClosing } from "@local/vibe64-runtime/server/sessionLifecycle";
import { vibe64SessionStatusIsOpen } from "@local/vibe64-runtime/server/sessionStore";
import {
  cleanupCodexAttachments,
  renewCodexAttachments,
  storeCodexAttachment,
  withUploadedAgentAttachment
} from "./codexAttachments.js";
import {
  mkdirBeneath,
  openFileBeneath,
  readdirBeneath,
  readFileBeneath,
  renameBeneath,
  rmBeneath,
  writeFileBeneath
} from "@local/vibe64-execution/server/filesBeneath";
import { vibe64SharedModes } from "@local/vibe64-execution/server/hostProfile";
import { sessionSourcePath } from "@local/vibe64-core/server/sessionSourcePath";
import { logOperationalEvent } from "@local/vibe64-core/server/logging";

/** @typedef {import("@local/vibe64-project/server/types").ProjectService} ProjectService */
/** @typedef {import("@jskit-ai/kernel/server/types").RuntimeEnv} RuntimeEnv */
/** @typedef {import("@jskit-ai/kernel/server/types").RuntimeLogger} RuntimeLogger */

const ATTACHMENT_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu;
const RENEW_ATTACHMENTS_MAX = 32;

function assertAttachmentId(id) {
  if (typeof id !== "string" || !ATTACHMENT_ID_PATTERN.test(id)) {
    throw new AppError(400, "Attachment id is invalid.", { code: "vibe64_agent_attachment_id_invalid" });
  }
  return id;
}

function attachmentDirectory(paths, id) {
  return path.join(paths.artifactsRoot, "attachments", assertAttachmentId(id));
}

/**
 * The ids a renewal asks for: 1 to RENEW_ATTACHMENTS_MAX attachment ids, each one checked.
 * @param {unknown} attachmentIds
 */
function renewalIds(attachmentIds) {
  if (!Array.isArray(attachmentIds) || attachmentIds.length < 1 || attachmentIds.length > RENEW_ATTACHMENTS_MAX) {
    throw new AppError(400, `A renewal names 1 to ${RENEW_ATTACHMENTS_MAX} attachments.`, {
      code: "vibe64_agent_attachment_renewal_invalid",
      params: { max: RENEW_ATTACHMENTS_MAX }
    });
  }
  return [...new Set(attachmentIds.map(assertAttachmentId))];
}

/**
 * How the editor opens a sent attachment: it lives in the session's state, which the session can write, so every
 * folder from the artifacts folder down, and each file, is opened as itself, never through a link (filesBeneath,
 * links: "none").
 */
const SAVED_ATTACHMENT_FILES = Object.freeze({ links: "none", area: "the session's sent attachments" });
const SAVED_ATTACHMENT_RECORD_MAX_BYTES = 64 * 1024;
// An archived session's attachment read extracts its artifacts (where attachments are) and its own records only.
const SAVED_ATTACHMENT_READ = Object.freeze({ parts: ["artifacts"] });

function savedAttachmentFile(paths, id, name) {
  attachmentDirectory(paths, id);
  return `attachments/${id}/${name}`;
}

/** A saved attachment whose record is damaged: the person is told what to do, never a parse error. */
function unreadableAttachment() {
  return new AppError(409, "This attachment could not be read. Attach it again.", { code: "vibe64_agent_attachment_unreadable" });
}

async function readSavedAttachment(paths, id) {
  const directory = attachmentDirectory(paths, id);
  let record;
  try {
    record = JSON.parse(await readFileBeneath(paths.artifactsRoot, savedAttachmentFile(paths, id, "attachment.json"), {
      ...SAVED_ATTACHMENT_FILES,
      encoding: "utf8",
      maxBytes: SAVED_ATTACHMENT_RECORD_MAX_BYTES
    }));
  } catch (error) {
    if (error.code === "ENOENT") return null;
    if (error instanceof SyntaxError) throw unreadableAttachment();
    throw error;
  }
  const [attachment] = normalizeVibe64ConversationAttachments([record]);
  if (!attachment || attachment.attachmentId !== id || path.basename(attachment.fileName) !== attachment.fileName) {
    throw unreadableAttachment();
  }
  return {
    ...attachment,
    conversationId: record.conversationId || "",
    contentType: conversationAttachmentContentType(attachment.fileName),
    path: path.join(directory, "file")
  };
}

/**
 * An uploaded attachment's record without the ways to open and touch it, for messages and answers.
 * @param {Record<string, unknown>} upload
 */
function plainUpload(upload) {
  return Object.fromEntries(Object.entries(upload).filter(([, value]) => typeof value !== "function"));
}

/**
 * @param {object} dependencies
 * @param {ProjectService} dependencies.project
 * @param {RuntimeEnv} dependencies.env
 * @param {RuntimeLogger} [dependencies.logger] Gets one line per upload (stored or refused) and per renewal that finds
 *   uploads gone: ids, sizes, media types and codes, never a file's name or contents.
 */
function createSessionAttachments({ project, env, logger = null }) {
  function log(level, fields, message) {
    if (logger) logOperationalEvent(logger, level, { component: "vibe64.agent-attachments", ...fields }, message);
  }

  function logRefused(sessionId, code, status) {
    const fields = { event: "vibe64.agent-attachment.refused", sessionId, code: String(code || ""), status: Number(status) || 500 };
    log("info", fields, "Agent attachment upload refused.");
  }

  async function attachmentContext(context) {
    const runtime = context.runtime || await project.createRuntimeWithoutSource();
    const session = context.session || await runtime.getSessionWithoutSource(context.sessionId);
    const executionRoot = sessionSourcePath(session);
    if (!executionRoot) {
      throw new AppError(409, "This session has no source to keep attachments in right now. Try again in a moment.", {
        code: "vibe64_agent_attachment_session_unavailable"
      });
    }
    return { runtime, session, executionRoot, sessionId: context.sessionId };
  }

  async function retainAttachment(context, id, conversationId) {
    const { runtime, executionRoot, sessionId } = context;
    return runtime.store.mutateSession(sessionId, async (paths) => {
      const saved = await readSavedAttachment(paths, id);
      if (saved) {
        if (saved.conversationId !== conversationId) {
          throw new AppError(409, "This attachment belongs to another conversation.", { code: "vibe64_attachment_conversation_mismatch" });
        }
        return saved;
      }
      return withUploadedAgentAttachment(executionRoot, sessionId, id, async (upload) => {
        attachmentDirectory(paths, id);
        // The copy is made and published in the session's artifacts through folders held open, never through a
        // link the session put in a folder's place (SAVED_ATTACHMENT_FILES).
        const incoming = `attachments/${id}.preparing-${randomUUID()}`;
        const keeping = { ...SAVED_ATTACHMENT_FILES, createDirectory: false, createMode: vibe64SharedModes().file, durable: false };
        await mkdirBeneath(paths.artifactsRoot, incoming, {
          ...SAVED_ATTACHMENT_FILES, recursive: true, mode: vibe64SharedModes().directory
        });
        try {
          // The upload is copied from the file itself, never through a link the session put in its place.
          const source = await upload.open();
          try {
            await writeFileBeneath(paths.artifactsRoot, `${incoming}/file`, source.createReadStream({ autoClose: false }), {
              ...keeping,
              exclusive: true
            });
          } finally {
            await source.close();
          }
          const [record] = normalizeVibe64ConversationAttachments([plainUpload(upload)]);
          await writeFileBeneath(paths.artifactsRoot, `${incoming}/attachment.json`, JSON.stringify({
            ...record,
            conversationId
          }), keeping);
          await renameBeneath(paths.artifactsRoot, incoming, `attachments/${id}`, SAVED_ATTACHMENT_FILES);
        } finally {
          await rmBeneath(paths.artifactsRoot, incoming, { ...SAVED_ATTACHMENT_FILES, force: true, recursive: true });
        }
        return readSavedAttachment(paths, id);
      }, { env });
    });
  }

  async function uploadAttachment(context, input) {
    const { sessionId } = context;
    let result;
    try {
      result = await storeAttachment(context, input);
    } catch (error) {
      logRefused(sessionId, error?.code, error?.status ?? error?.statusCode);
      throw error;
    }
    if (result?.ok === true) {
      log("info", {
        event: "vibe64.agent-attachment.stored",
        sessionId,
        attachmentId: result.attachmentId,
        bytes: result.size,
        mediaType: result.contentType,
        extension: path.extname(result.fileName || "").toLowerCase()
      }, "Agent attachment stored.");
    } else {
      logRefused(sessionId, result?.code, result?.statusCode ?? 400);
    }
    return result;
  }

  async function storeAttachment(context, input) {
    const { executionRoot, runtime, sessionId } = await attachmentContext(context);
    return storeCodexAttachment({
      executionRoot,
      sessionId,
      input,
      env,
      // Who uploads it, which the upload action gave (serviceAgentConversations), for the person's storage limit.
      person: String(input?.attachmentPerson ?? ""),
      beforeCreate: async () => {
        const session = await runtime.getSessionWithoutSource(sessionId);
        if (sessionIsClosing(session) || !vibe64SessionStatusIsOpen(session.status)) {
          const closingReason = sessionClosingReason(session);
          throw new AppError(409, closingReason
            ? `Session is ${closingReason}. Attachments cannot be added while it is closing.`
            : "This session is closing. Attachments cannot be added now.", {
            code: "vibe64_agent_attachment_session_unavailable",
            params: { reason: closingReason }
          });
        }
      }
    });
  }

  /**
   * Renews uploads the person has not sent yet, so they outlive the upload expiry while still in the composer.
   * @param {{ sessionId: string, runtime?: object, session?: object }} context
   * @param {{ attachmentIds: string[] }} input
   * @returns {Promise<{ ok: true, renewed: string[], missing: string[] }>}
   */
  async function renewAttachments(context, input) {
    const ids = renewalIds(input?.attachmentIds);
    const { executionRoot, sessionId } = await attachmentContext(context);
    const { busy = [], missing = [], retained = [] } = await renewCodexAttachments(executionRoot, sessionId, ids, { env });
    if (missing.length > 0) {
      const fields = { event: "vibe64.agent-attachment.missing", sessionId, attachmentIds: missing };
      log("warn", fields, "Agent attachments asked to be renewed are gone.");
    }
    // A busy upload is still present: whoever holds it (its delivery, or its upload) is touching it already.
    const present = new Set([...retained, ...busy]);
    return { ok: true, renewed: ids.filter((id) => present.has(id)), missing };
  }

  async function deleteAttachment(context, input) {
    const { executionRoot, runtime, sessionId } = await attachmentContext(context);
    const saved = await runtime.store.withReadableSessionPaths(
      sessionId,
      (paths) => readSavedAttachment(paths, input.attachmentId),
      SAVED_ATTACHMENT_READ
    );
    if (saved) {
      return {
        ok: false,
        statusCode: 409,
        code: "vibe64_agent_attachment_retained",
        error: "Sent attachments stay with the conversation."
      };
    }
    await cleanupCodexAttachments(executionRoot, sessionId, input.attachmentId, { env });
    return { ok: true, attachmentId: input.attachmentId };
  }

  async function prepareMessage(context, input, options = {}) {
    const { durable = true, conversationId = "" } = options;
    const ids = [...new Set(Array.isArray(input.attachmentIds) ? input.attachmentIds : [])];
    if (ids.length > 10) throw new AppError(400, "A message can include at most 10 attachments.", { code: "vibe64_agent_attachment_limit_exceeded", params: { max: 10 } });
    const attachments = [];
    if (ids.length) {
      const resolved = await attachmentContext(context);
      for (const id of ids) {
        if (durable) {
          attachments.push(await retainAttachment(resolved, id, conversationId));
        } else {
          attachments.push(await withUploadedAgentAttachment(resolved.executionRoot, resolved.sessionId, id, async (upload) => {
            await upload.touch(new Date());
            return plainUpload(upload);
          }, { env }));
        }
      }
    }
    let imageNumber = 0;
    let fileNumber = 0;
    for (const attachment of attachments) {
      attachment.contentType = conversationAttachmentContentType(attachment.fileName);
      const number = attachment.contentType.startsWith("image/") ? ++imageNumber : ++fileNumber;
      attachment.reference = conversationAttachmentReference(attachment, number);
    }
    return prepareConversationAttachmentMessage(input, attachments, normalizeVibe64ConversationAttachments(attachments));
  }

  async function deleteConversationAttachments(context, { conversationId }) {
    const { runtime, executionRoot, sessionId } = await attachmentContext(context);
    await runtime.store.mutateSession(sessionId, async (paths) => {
      let entries;
      try {
        entries = await readdirBeneath(paths.artifactsRoot, "attachments", { ...SAVED_ATTACHMENT_FILES, withFileTypes: true });
      } catch (error) {
        if (error.code === "ENOENT") return;
        throw error;
      }
      for (const entry of entries) {
        if (!entry.isDirectory() || !ATTACHMENT_ID_PATTERN.test(entry.name)) continue;
        // The session can write this folder: a record the editor cannot read is no conversation's it can tell, and
        // stays where it is rather than stopping this close.
        const saved = await readSavedAttachment(paths, entry.name).catch((error) => {
          log("warn", {
            event: "vibe64.agent-attachment.unreadable",
            sessionId,
            attachmentId: entry.name,
            code: String(error?.code || "")
          }, "A saved attachment record could not be read; it was left in place.");
          return null;
        });
        if (saved?.conversationId !== conversationId) continue;
        // Retain the ownership record until uploaded-file cleanup also succeeds.
        await cleanupCodexAttachments(executionRoot, sessionId, entry.name, { env });
        attachmentDirectory(paths, entry.name);
        await rmBeneath(paths.artifactsRoot, `attachments/${entry.name}`, { ...SAVED_ATTACHMENT_FILES, recursive: true, force: true });
      }
    });
  }

  async function readAttachment(context, id) {
    const { sessionId } = context;
    const runtime = context.runtime || await project.createRuntimeWithoutSource();
    const session = context.session || await runtime.getSessionWithoutSource(sessionId);
    return runtime.store.withReadableSessionPaths(sessionId, async (paths) => {
      // Served from the file itself, never through a link the session put in its place or a folder's.
      const openAttachment = async (attachment, openFile) => ({
        attachment: { ...plainUpload(attachment), contentType: conversationAttachmentContentType(attachment.fileName) },
        fileHandle: await openFile()
      });
      const openSavedFile = async () => (
        await openFileBeneath(paths.artifactsRoot, savedAttachmentFile(paths, id, "file"), SAVED_ATTACHMENT_FILES)
      ).handle;
      const saved = await readSavedAttachment(paths, id);
      if (!saved) {
        const executionRoot = sessionSourcePath(session);
        if (!executionRoot || !vibe64SessionStatusIsOpen(session.status)) {
          throw new AppError(404, "This session has no such attachment.", { code: "vibe64_agent_attachment_not_found" });
        }
        return withUploadedAgentAttachment(executionRoot, sessionId, id, (upload) => openAttachment(upload, upload.open), { env });
      }
      try {
        return await openAttachment(saved, openSavedFile);
      } catch (error) {
        if (error.code === "ENOENT" && !vibe64SessionStatusIsOpen(session.status)) {
          throw new AppError(410, "This attachment is no longer retained. Its description remains in the chat.", { code: "vibe64_agent_attachment_expired" });
        }
        throw error;
      }
    }, SAVED_ATTACHMENT_READ);
  }

  return Object.freeze({
    uploadAttachment,
    renewAttachments,
    deleteAttachment,
    prepareMessage,
    deleteConversationAttachments,
    readAttachment
  });
}

function createCodexSessionAttachmentRenewal({ sessionRuntimeHost, sessionEnvironment }) {
  const { createRuntimeForSession } = sessionRuntimeHost;
  const { codexAttachmentEnv } = sessionEnvironment;

  async function renewAttachments(sessionId, attachmentIds = []) {
    return vibe64Result(async () => {
      if (!Array.isArray(attachmentIds) || attachmentIds.length < 1) {
        return {
          missing: [],
          ok: true,
          retained: []
        };
      }
      const runtime = await createRuntimeForSession();
      const session = await runtime.getSession(sessionId);
      const executionRoot = sessionSourcePath(session);
      if (!executionRoot) {
        return {
          code: "vibe64_agent_attachment_source_root_missing",
          error: "Vibe64 Codex session source root is not available.",
          ok: false
        };
      }
      return {
        ...await renewCodexAttachments(executionRoot, sessionId, attachmentIds, {
          env: codexAttachmentEnv()
        }),
        ok: true
      };
    });
  }

  return Object.freeze({ renewAttachments });
}

export { createCodexSessionAttachmentRenewal, createSessionAttachments };
