import crypto from "node:crypto";
import { createWriteStream } from "node:fs";
import {
  lstat,
  lutimes,
  mkdir,
  readdir,
  readFile,
  rename,
  rm,
  statfs,
  writeFile
} from "node:fs/promises";
import path from "node:path";
import { Transform } from "node:stream";
import { pipeline } from "node:stream/promises";

import { VIBE64_CODEX_ATTACHMENTS_ROOT_ENV, prepareCodexAttachmentRoot } from "@local/vibe64-runtime/server/codexAttachmentPaths";
import {
  vibe64SessionDebugError,
  vibe64SessionDebugLog
} from "@local/vibe64-runtime/server/sessionDebugLog";
import { VIBE64_UPLOAD_MAX_BYTES, VIBE64_UPLOAD_BODY_LIMIT_BYTES } from "@local/vibe64-core/shared";
import { mkdirBeneath, openFileBeneath, rmBeneath, withFolderBeneath } from "@local/vibe64-execution/server/filesBeneath";
import { vibe64SharedModes } from "@local/vibe64-execution/server/hostProfile";
import {
  ATTACHMENT_FILES,
  ATTACHMENT_ID_PATTERN,
  acquireAttachmentDirectoryLock,
  acquireAttachmentSessionLock,
  attachmentFolderBeneath,
  attachmentRelativeDirectory,
  assertAttachmentId,
  ATTACHMENT_LEASE_LOCK_FILE,
  attachmentFilesRoot,
  attachmentHostDirectory,
  attachmentLockWaitMs,
  attachmentSessionKey,
  attachmentUploadValidationError,
  isSuggestionPin,
  readDirectoryEntries,
  withAttachmentDirectoryLock
} from "./codexAttachmentFolders.js";
import {
  ATTACHMENT_HASH_PATTERN,
  ATTACHMENT_RENEW_LOCK_WAIT_MS,
  ATTACHMENT_TTL_MS,
  cleanupCodexAttachments,
  clearAttachmentSessionCleanupTimer,
  releaseCodexSessionAttachments,
  removeRetiredDirectory,
  scanAttachmentSession,
  scheduleAttachmentCleanup,
  scheduleRetiredDirectoryRemoval
} from "./codexAttachmentExpiry.js";
import { doNothing } from "@local/vibe64-core/shared/doNothing";

/** @typedef {import("@jskit-ai/kernel/server/types").RuntimeEnv} RuntimeEnv */
/** @typedef {import("./codexAttachmentFolders.js").AttachmentOptions} AttachmentOptions */

const CODEX_ATTACHMENT_MAX_BYTES = VIBE64_UPLOAD_MAX_BYTES;
const CODEX_ATTACHMENT_REQUEST_BODY_LIMIT_BYTES = VIBE64_UPLOAD_BODY_LIMIT_BYTES;
const GIB = 1024 * 1024 * 1024;
/**
 * What unsent uploads may hold, so repeated uploads cannot fill the disk the editor's own state lives on: in one
 * session, for one person (in all their sessions), in all sessions together (every person's, below the attachment
 * root), and the free space the attachment root's disk keeps. A person's limit is below the workspace's, so no one
 * person's uploads take all of the room the others share. An upload past a limit is refused before it is written, and
 * one that would cross a limit while it streams stops there. They count every upload until it expires, 30 minutes
 * after its last use (a sent attachment's copy kept with its conversation is not counted).
 */
const CODEX_ATTACHMENT_LIMITS = Object.freeze({
  sessionCount: 50,
  sessionBytes: 5 * GIB,
  personCount: 200,
  personBytes: 10 * GIB,
  totalCount: 500,
  totalBytes: 20 * GIB,
  freeBytesFloor: 1 * GIB
});
// Who uploaded each unsent attachment: one file per attachment, named by its id, holding its person's key, in a folder
// of the editor's own beside the files root. Never in the attachment's folder, which holds exactly its one file (renew
// and read refuse any other entry), and which the session can write.
const ATTACHMENT_OWNERS_DIRECTORY = "owners";
function sanitizeAttachmentFileName(fileName = "") {
  const baseName = path.basename(String(fileName || "attachment").replaceAll("\\", "/"));
  const sanitized = baseName
    .replace(/[^\w .@+-]/gu, "_")
    .replace(/^\.+/u, "")
    .trim()
    .slice(0, 160);
  return sanitized || "attachment";
}

function attachmentLimitLabel(maxBytes = CODEX_ATTACHMENT_MAX_BYTES) {
  if (maxBytes % GIB === 0) return `${maxBytes / GIB} GiB`;
  if (maxBytes % (1024 * 1024) === 0) return `${maxBytes / (1024 * 1024)} MiB`;
  const megabytes = maxBytes / 1_000_000;
  return Number.isInteger(megabytes) && megabytes >= 1
    ? `${megabytes} MB`
    : `${maxBytes} bytes`;
}

function fileTooLargeError(maxBytes) {
  return attachmentUploadValidationError(
    "vibe64_agent_attachment_too_large",
    `Attachment file is too large. Maximum allowed size is ${attachmentLimitLabel(maxBytes)}.`,
    413
  );
}

/**
 * Counts an upload's bytes and stops it past `maxBytes`, with the error `tooLarge` makes, or past `limit.maxBytes`
 * (a room left that is smaller than one file's maximum) with `limit.error()`.
 * @param {number} maxBytes
 * @param {{ maxBytes: number, error: () => Error } | null} [limit]
 */
function attachmentByteCounter(maxBytes = CODEX_ATTACHMENT_MAX_BYTES, limit = null) {
  let size = 0;
  const counter = new Transform({
    transform(chunk, encoding, callback) {
      const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, encoding);
      size += bytes.length;
      if (size > maxBytes) {
        callback(fileTooLargeError(maxBytes));
        return;
      }
      if (limit && size > limit.maxBytes) {
        callback(limit.error());
        return;
      }
      callback(null, bytes);
    }
  });
  Object.defineProperty(counter, "size", {
    enumerable: true,
    get: () => size
  });
  return counter;
}

/** The folder of the attachments' owners index, beside the files root. @param {string} filesRoot */
function attachmentOwnersRoot(filesRoot) {
  return path.join(path.dirname(filesRoot), ATTACHMENT_OWNERS_DIRECTORY);
}

/** The key an attachment's person is indexed by, "" for an upload no person made. @param {unknown} person */
function attachmentOwnerKey(person) {
  const id = String(person ?? "").trim();
  return id ? crypto.createHash("sha256").update(id).digest("hex").slice(0, 32) : "";
}

/**
 * The owners index: each indexed attachment's id and its person's key, with when its entry was written.
 * @param {string} filesRoot
 * @returns {Promise<Map<string, { owner: string, writtenAt: number }>>}
 */
async function readAttachmentOwners(filesRoot) {
  const owners = new Map();
  const root = attachmentOwnersRoot(filesRoot);
  for (const entry of await readDirectoryEntries(root)) {
    if (!entry.isFile() || !ATTACHMENT_ID_PATTERN.test(entry.name)) continue;
    const file = path.join(root, entry.name);
    const [owner, stats] = await Promise.all([readFile(file, "utf8").catch(() => ""), lstat(file).catch(() => null)]);
    if (stats) owners.set(entry.name.toLowerCase(), { owner: owner.trim(), writtenAt: stats.mtimeMs });
  }
  return owners;
}

// An index entry whose attachment is gone (expired, removed or sent and released) goes at the next count, once it is
// older than any upload that may be making its folder.
const ATTACHMENT_OWNER_STALE_MS = 60_000;

// The uploads this process is writing, by attachment id: each holds, until it ends, the most bytes it may write
// (`bytes`) below its files root, and what it has written (`written()`). One session's uploads run one at a time (its
// write lock), but uploads in different sessions stream at once, so each count takes in the room the others may still
// fill, not only what they wrote so far. The editor is the one process that stores attachments.
// readable-check: allow no-process-state - per-process: the uploads this process is streaming, gone when each ends
const uploadsInFlight = new Map();
// Room checks run one at a time, each registering its upload before the next counts.
let roomCheckTail = Promise.resolve();

/**
 * The unsent uploads below the files root: how many, and the bytes their files hold, in one session, for one person
 * (by the owners index) and in all. The index is read before the folders, so an entry whose attachment the walk does
 * not find is one whose attachment is gone: it is removed. Only real folders and files count, never through a link
 * (lstat), so a link a session put in its folder counts nothing.
 * @param {string} filesRoot
 * @param {string} sessionFolder the session's folder below the files root ("<project key>/<session key>")
 * @param {string} [owner] the uploading person's key (attachmentOwnerKey), "" for none
 */
async function attachmentStorageUse(filesRoot, sessionFolder, owner = "") {
  const owners = await readAttachmentOwners(filesRoot);
  const found = new Set();
  const use = { sessionCount: 0, sessionBytes: 0, personCount: 0, personBytes: 0, totalCount: 0, totalBytes: 0 };
  for (const projectEntry of await readDirectoryEntries(filesRoot)) {
    if (!projectEntry.isDirectory() || !ATTACHMENT_HASH_PATTERN.test(projectEntry.name)) continue;
    for (const sessionEntry of await readDirectoryEntries(path.join(filesRoot, projectEntry.name))) {
      if (!sessionEntry.isDirectory() || !ATTACHMENT_HASH_PATTERN.test(sessionEntry.name)) continue;
      const ownSession = `${projectEntry.name}/${sessionEntry.name}` === sessionFolder;
      const sessionDirectory = path.join(filesRoot, projectEntry.name, sessionEntry.name);
      for (const attachmentEntry of await readDirectoryEntries(sessionDirectory)) {
        if (!attachmentEntry.isDirectory() || !ATTACHMENT_ID_PATTERN.test(attachmentEntry.name)) continue;
        if (uploadsInFlight.get(attachmentEntry.name.toLowerCase())?.filesRoot === filesRoot) {
          // Counted below by the room it holds.
          found.add(attachmentEntry.name.toLowerCase());
          continue;
        }
        let bytes = 0;
        const attachmentDirectory = path.join(sessionDirectory, attachmentEntry.name);
        for (const fileEntry of await readDirectoryEntries(attachmentDirectory)) {
          if (!fileEntry.isFile()) continue;
          bytes += (await lstat(path.join(attachmentDirectory, fileEntry.name)).catch(() => null))?.size || 0;
        }
        use.totalCount += 1;
        use.totalBytes += bytes;
        if (ownSession) {
          use.sessionCount += 1;
          use.sessionBytes += bytes;
        }
        const id = attachmentEntry.name.toLowerCase();
        found.add(id);
        if (owner && owners.get(id)?.owner === owner) {
          use.personCount += 1;
          use.personBytes += bytes;
        }
      }
    }
  }
  use.unwrittenBytes = 0;
  for (const upload of uploadsInFlight.values()) {
    if (upload.filesRoot !== filesRoot) continue;
    use.totalCount += 1;
    use.totalBytes += upload.bytes;
    if (upload.sessionFolder === sessionFolder) {
      use.sessionCount += 1;
      use.sessionBytes += upload.bytes;
    }
    if (owner && upload.owner === owner) {
      use.personCount += 1;
      use.personBytes += upload.bytes;
    }
    use.unwrittenBytes += Math.max(0, upload.bytes - upload.written());
  }
  const staleBefore = Date.now() - ATTACHMENT_OWNER_STALE_MS;
  for (const [id, entry] of owners) {
    if (!found.has(id) && entry.writtenAt < staleBefore) {
      await rm(path.join(attachmentOwnersRoot(filesRoot), id), { force: true });
    }
  }
  return use;
}

/**
 * Records who uploaded an attachment, in the owners index, or nothing for an upload no person made.
 * @param {string} filesRoot @param {string} attachmentId @param {string} owner the person's key
 */
async function writeAttachmentOwner(filesRoot, attachmentId, owner) {
  if (!owner) return;
  const root = attachmentOwnersRoot(filesRoot);
  await mkdir(root, { mode: vibe64SharedModes().directory, recursive: true });
  await writeFile(path.join(root, attachmentId), `${owner}\n`, { flag: "wx", mode: vibe64SharedModes().file });
}

/** Removes an attachment's entry from the owners index. @param {string} filesRoot @param {string} attachmentId */
function removeAttachmentOwner(filesRoot, attachmentId) {
  return rm(path.join(attachmentOwnersRoot(filesRoot), attachmentId), { force: true });
}

/**
 * The bytes free for an unprivileged writer on the disk that holds `directory` (or its nearest folder that exists).
 * @param {string} directory
 */
async function attachmentFreeBytes(directory) {
  let folder = path.resolve(directory);
  while (true) {
    try {
      const { bavail, bsize } = await statfs(folder);
      return Number(bavail) * Number(bsize);
    } catch (error) {
      const parent = path.dirname(folder);
      if (error?.code !== "ENOENT" || parent === folder) throw error;
      folder = parent;
    }
  }
}

function storageRefusal(code, error, statusCode) {
  return { code, error, ok: false, statusCode };
}

/**
 * Whether one more upload fits the limits (CODEX_ATTACHMENT_LIMITS), and the most bytes it may then take: a refusal
 * when nothing fits, else `{ limit }` for the byte counter, null when one file's maximum fits everywhere. An upload no
 * person made (`owner` "") has no person's limit.
 * @param {{ filesRoot: string, sessionFolder: string, owner: string, limits: typeof CODEX_ATTACHMENT_LIMITS,
 *   maxBytes: number, freeBytes: (directory: string) => Promise<number> }} input
 */
async function attachmentStorageRoom({ filesRoot, sessionFolder, owner, limits, maxBytes, freeBytes }) {
  const use = await attachmentStorageUse(filesRoot, sessionFolder, owner);
  if (use.sessionCount >= limits.sessionCount) {
    return storageRefusal(
      "vibe64_agent_attachment_session_count",
      `This session already holds ${limits.sessionCount} unsent attachments, the most it may hold. ` +
        "Send or remove some, then attach this file again.",
      429
    );
  }
  if (owner && use.personCount >= limits.personCount) {
    return storageRefusal(
      "vibe64_agent_attachment_person_count",
      `You already have ${limits.personCount} unsent attachments in this workspace's sessions, the most one person may have. ` +
        "Send or remove some, or wait for unused ones to expire, then attach this file again.",
      429
    );
  }
  if (use.totalCount >= limits.totalCount) {
    return storageRefusal(
      "vibe64_agent_attachment_storage_count",
      `This workspace already holds ${limits.totalCount} unsent attachments, the most it may hold. ` +
        "Send or remove some, or wait for unused ones to expire, then attach this file again.",
      429
    );
  }
  const free = await freeBytes(filesRoot);
  const rooms = [
    {
      bytes: limits.sessionBytes - use.sessionBytes,
      code: "vibe64_agent_attachment_session_full",
      error: `This session's unsent attachments may take at most ${attachmentLimitLabel(limits.sessionBytes)} together. ` +
        "Send or remove some, then attach this file again.",
      statusCode: 413
    },
    ...(owner ? [{
      bytes: limits.personBytes - use.personBytes,
      code: "vibe64_agent_attachment_person_full",
      error: `Your unsent attachments in this workspace's sessions may take at most ${attachmentLimitLabel(limits.personBytes)} ` +
        "together. Send or remove some, or wait for unused ones to expire, then attach this file again.",
      statusCode: 413
    }] : []),
    {
      bytes: limits.totalBytes - use.totalBytes,
      code: "vibe64_agent_attachment_storage_full",
      error: `This workspace's unsent attachments may take at most ${attachmentLimitLabel(limits.totalBytes)} together. ` +
        "Send or remove some, or wait for unused ones to expire, then attach this file again.",
      statusCode: 413
    },
    {
      bytes: free - use.unwrittenBytes - limits.freeBytesFloor,
      code: "vibe64_agent_attachment_disk_full",
      error: "The workspace's disk is too full to store attachments. Free some space, then attach this file again.",
      statusCode: 507
    }
  ];
  const tightest = rooms.reduce((smallest, room) => (room.bytes < smallest.bytes ? room : smallest));
  if (tightest.bytes < 1) return storageRefusal(tightest.code, tightest.error, tightest.statusCode);
  if (tightest.bytes >= maxBytes) return { limit: null };
  return {
    limit: {
      maxBytes: tightest.bytes,
      error: () => attachmentUploadValidationError(tightest.code, tightest.error, tightest.statusCode)
    }
  };
}

/**
 * Prepares attachment storage at start: retires quarantined sessions and scans each session's expired files.
 * @param {{ env: RuntimeEnv, busyRetryMs?: number, lockWaitMs?: number, now?: number }} options
 */
async function prepareCodexAttachmentStorage({
  busyRetryMs,
  env,
  lockWaitMs = ATTACHMENT_RENEW_LOCK_WAIT_MS,
  now = Date.now()
}) {
  await prepareCodexAttachmentRoot({ env });
  const filesRoot = attachmentFilesRoot({ env });
  await mkdir(filesRoot, { mode: vibe64SharedModes().directory, recursive: true });
  const projectEntries = await readDirectoryEntries(filesRoot);
  for (const projectEntry of projectEntries) {
    if (!projectEntry.isDirectory() || !ATTACHMENT_HASH_PATTERN.test(projectEntry.name)) {
      continue;
    }
    const projectDirectory = path.join(filesRoot, projectEntry.name);
    const sessionEntries = await readDirectoryEntries(projectDirectory);
    for (const sessionEntry of sessionEntries) {
      if (sessionEntry.name.startsWith(".expired-session-")) {
        try {
          await removeRetiredDirectory(path.join(projectDirectory, sessionEntry.name));
        } catch (error) {
          vibe64SessionDebugLog("server.codexAttachments.startupSessionQuarantine.error", {
            directory: path.join(projectDirectory, sessionEntry.name),
            error: vibe64SessionDebugError(error)
          });
          scheduleRetiredDirectoryRemoval(path.join(projectDirectory, sessionEntry.name));
        }
        continue;
      }
      if (!sessionEntry.isDirectory() || !ATTACHMENT_HASH_PATTERN.test(sessionEntry.name)) {
        continue;
      }
      await scanAttachmentSession(
        projectEntry.name,
        sessionEntry.name,
        {
          busyRetryMs,
          env,
          lockWaitMs: attachmentLockWaitMs({ lockWaitMs }, ATTACHMENT_RENEW_LOCK_WAIT_MS),
          now
        }
      );
    }
  }
  return filesRoot;
}

/**
 * @param {string} executionRoot
 * @param {string} sessionId
 * @param {string[]} attachmentIds
 * @param {AttachmentOptions} options
 */
async function renewCodexAttachments(executionRoot, sessionId, attachmentIds, options) {
  const busy = [];
  const retained = [];
  const missing = [];
  const candidates = Array.isArray(attachmentIds) ? attachmentIds : [];
  for (const candidate of new Set(candidates)) {
    const attachmentId = assertAttachmentId(candidate);
    const attachmentDirectory = attachmentHostDirectory(executionRoot, sessionId, attachmentId, options);
    // A link in the folder's place is refused before anything is locked or touched through it.
    if (!await attachmentFolderBeneath(executionRoot, sessionId, attachmentId, options)) {
      missing.push(attachmentId);
      continue;
    }
    const relativeDirectory = attachmentRelativeDirectory(executionRoot, sessionId, attachmentId);
    const renewal = await withAttachmentDirectoryLock(attachmentDirectory, () => withFolderBeneath(
      attachmentFilesRoot(options),
      relativeDirectory,
      async ({ at }) => {
        const entries = (await readdir(at(), { withFileTypes: true }))
          .filter((entry) => entry.name !== ATTACHMENT_LEASE_LOCK_FILE && !isSuggestionPin(entry));
        const storedFiles = entries.filter((entry) => entry.isFile() && !entry.name.startsWith(".uploading-"));
        if (storedFiles.length !== 1 || entries.length !== 1) {
          return false;
        }
        const renewalTime = new Date();
        await lutimes(at(storedFiles[0].name), renewalTime, renewalTime);
        return true;
      },
      ATTACHMENT_FILES
    ), {
      waitMs: attachmentLockWaitMs(options, ATTACHMENT_RENEW_LOCK_WAIT_MS)
    });
    if (renewal.busy) {
      busy.push(attachmentId);
      continue;
    }
    if (!renewal.exists || renewal.value !== true) {
      missing.push(attachmentId);
      continue;
    }
    scheduleAttachmentCleanup(attachmentDirectory);
    retained.push(attachmentId);
  }
  return {
    ...(busy.length > 0 ? { busy } : {}),
    missing,
    retained
  };
}

/**
 * @typedef {object} UploadedAttachment
 * @property {string} attachmentId
 * @property {string} fileName
 * @property {string} path where the file is, for the session's own engine, which reads no more than the session can
 * @property {number} size
 * @property {() => Promise<import("node:fs/promises").FileHandle>} open the file itself, never through a link, for the
 *   editor to copy or serve; the caller closes it
 * @property {(time: Date) => Promise<void>} touch marks the upload as just used, through its open folder
 */
/**
 * The shared conversation layer uses the same upload lease as expiry and deletion.
 * Keep it held until the caller has copied or opened the file. The session can write its upload folder, so the folder
 * and the file are reached as themselves, never through a link (ATTACHMENT_FILES): a link in an attachment folder's
 * place is refused before anything is locked, listed or opened through it.
 * @param {string} executionRoot
 * @param {string} sessionId
 * @param {string} attachmentId
 * @param {(upload: UploadedAttachment) => Promise<unknown>} operation
 * @param {AttachmentOptions} options
 */
async function withUploadedAgentAttachment(executionRoot, sessionId, attachmentId, operation, options) {
  const id = assertAttachmentId(attachmentId);
  const directory = attachmentHostDirectory(executionRoot, sessionId, id, options);
  const filesRoot = attachmentFilesRoot(options);
  const relativeDirectory = attachmentRelativeDirectory(executionRoot, sessionId, id);
  const present = await attachmentFolderBeneath(executionRoot, sessionId, id, options);
  const absent = { busy: false, exists: false, value: null };
  const result = !present ? absent : await withAttachmentDirectoryLock(directory, () => withFolderBeneath(
    filesRoot,
    relativeDirectory,
    async ({ at }) => {
      const entries = (await readdir(at(), { withFileTypes: true }))
        .filter((entry) => entry.name !== ATTACHMENT_LEASE_LOCK_FILE && !isSuggestionPin(entry));
      if (entries.length !== 1 || !entries[0].isFile() || entries[0].name.startsWith(".uploading-")) {
        return null;
      }
      const fileName = entries[0].name;
      const relativePath = `${relativeDirectory}/${fileName}`;
      const opened = await openFileBeneath(filesRoot, relativePath, ATTACHMENT_FILES);
      let size;
      try {
        const stats = await opened.handle.stat();
        if (!stats.isFile()) return null;
        size = stats.size;
      } finally {
        await opened.handle.close();
      }
      return operation({
        attachmentId: id,
        fileName,
        path: path.join(directory, fileName),
        size,
        open: async () => (await openFileBeneath(filesRoot, relativePath, ATTACHMENT_FILES)).handle,
        touch: (time) => lutimes(at(fileName), time, time)
      });
    },
    ATTACHMENT_FILES
  ), { waitMs: attachmentLockWaitMs(options, ATTACHMENT_RENEW_LOCK_WAIT_MS) });
  if (result.busy || !result.exists || !result.value) {
    // Refused while a message's input is prepared, before anything reaches the AI: the message is known not sent, so
    // its request fails with Retry instead of staying uncertain and holding its chat (16 Dec 2026).
    throw Object.assign(attachmentUploadValidationError(
      result.busy ? "vibe64_agent_attachment_busy" : "vibe64_agent_attachment_missing",
      result.busy ? "The attachment is busy. Try again."
        : "This attachment is no longer available. Remove it and attach it again, then Retry.",
      result.busy ? 409 : 404
    ), { delivery: "not-sent" });
  }
  return result.value;
}

/**
 * Stores one uploaded attachment for a session. Under the session's lock, after its admission, the upload must fit the
 * storage limits (attachmentStorageRoom), counting an upload still streaming in another session by the most it may
 * write, or it is refused before anything is written. `person` is who uploads it (the
 * upload action's signed-in person), whose attachments the owners index counts for the person's limit; "" for none.
 * @param {{ beforeCreate?: () => Promise<void> | void, env: RuntimeEnv, freeBytes?: (directory: string) => Promise<number>,
 *   input?: object, limits?: Partial<typeof CODEX_ATTACHMENT_LIMITS>, lockWaitMs?: number, maxBytes?: number,
 *   person?: string, sessionId?: string, executionRoot?: string }} options
 */
async function storeCodexAttachment(options) {
  const attachmentId = crypto.randomUUID();
  try {
    return await storeCodexAttachmentAs(attachmentId, options);
  } finally {
    // Whatever ended the upload, the room it held is free for the next count.
    uploadsInFlight.delete(attachmentId);
  }
}

/**
 * storeCodexAttachment's work for the upload `attachmentId` names.
 * @param {string} attachmentId
 * @param {Parameters<typeof storeCodexAttachment>[0]} options
 */
async function storeCodexAttachmentAs(attachmentId, {
  beforeCreate = doNothing,
  env,
  freeBytes = attachmentFreeBytes,
  input = {},
  limits = CODEX_ATTACHMENT_LIMITS,
  lockWaitMs = undefined,
  maxBytes = CODEX_ATTACHMENT_MAX_BYTES,
  person = "",
  sessionId = "",
  executionRoot = ""
}) {
  const fileName = sanitizeAttachmentFileName(input.fileName);
  // readable-check: allow method-probe - platform object: an upload stream is a Node readable stream
  if (!input.stream || typeof input.stream.pipe !== "function") {
    return {
      ok: false,
      code: "vibe64_agent_attachment_stream_required",
      error: "Attachment upload stream is required."
    };
  }

  const hostDirectory = attachmentHostDirectory(executionRoot, sessionId, attachmentId, { env });
  const hostPath = path.join(hostDirectory, fileName);
  // The session can change its upload folder: the new folder is made, written and removed through folders held open,
  // never through a link (filesBeneath, ATTACHMENT_FILES).
  const filesRoot = attachmentFilesRoot({ env });
  const sessionFolder = attachmentRelativeDirectory(executionRoot, sessionId, "");
  const hostFolder = attachmentRelativeDirectory(executionRoot, sessionId, attachmentId);
  const owner = attachmentOwnerKey(person);
  const removeHostFolder = async () => {
    await rmBeneath(filesRoot, hostFolder, { ...ATTACHMENT_FILES, force: true, recursive: true });
    await removeAttachmentOwner(filesRoot, attachmentId);
  };
  let counter = null;
  const storageLockWaitMs = attachmentLockWaitMs({ lockWaitMs }, ATTACHMENT_RENEW_LOCK_WAIT_MS);
  const sessionLock = await acquireAttachmentSessionLock(executionRoot, sessionId, { env }, {
    waitMs: storageLockWaitMs
  });
  if (!sessionLock.release) {
    return {
      code: "vibe64_agent_attachment_busy",
      error: "Attachment storage is busy. Try uploading the file again.",
      ok: false,
      statusCode: 409
    };
  }
  let attachmentLock = null;
  try {
    await beforeCreate();
    const storageSessionFolder = attachmentSessionKey(executionRoot, sessionId).split(path.sep).join("/");
    const roomCheck = roomCheckTail.then(async () => {
      const found = await attachmentStorageRoom({
        filesRoot,
        sessionFolder: storageSessionFolder,
        owner,
        limits: { ...CODEX_ATTACHMENT_LIMITS, ...limits },
        maxBytes,
        freeBytes
      });
      if (found.ok !== false) {
        uploadsInFlight.set(attachmentId, {
          bytes: found.limit ? found.limit.maxBytes : maxBytes,
          filesRoot,
          owner,
          sessionFolder: storageSessionFolder,
          written: () => counter?.size || 0
        });
      }
      return found;
    });
    roomCheckTail = roomCheck.catch(doNothing);
    const room = await roomCheck;
    // Refused before anything is written; the session's lock is released below.
    if (room.ok === false) return room;
    counter = attachmentByteCounter(maxBytes, room.limit);
    clearAttachmentSessionCleanupTimer(executionRoot, sessionId, { env });
    // The files root is the editor's own; below it, the session's.
    await mkdir(filesRoot, { mode: vibe64SharedModes().directory, recursive: true });
    await mkdirBeneath(filesRoot, sessionFolder, { ...ATTACHMENT_FILES, mode: vibe64SharedModes().directory, recursive: true });
    await mkdirBeneath(filesRoot, hostFolder, { ...ATTACHMENT_FILES, mode: vibe64SharedModes().directory });
    // After its folder, so a count that reads the index finds the folder of every entry it reads.
    await writeAttachmentOwner(filesRoot, attachmentId, owner).catch(async (error) => {
      await removeHostFolder();
      throw error;
    });
    attachmentLock = await acquireAttachmentDirectoryLock(hostDirectory, {
      waitMs: storageLockWaitMs
    });
    if (!attachmentLock.release) {
      await removeHostFolder();
    }
  } finally {
    await sessionLock.release();
  }
  if (!attachmentLock.release) {
    return {
      code: "vibe64_agent_attachment_busy",
      error: "Attachment storage is busy. Try uploading the file again.",
      ok: false,
      statusCode: 409
    };
  }
  try {
    await withFolderBeneath(filesRoot, hostFolder, async ({ at }) => {
      const partialPath = at(`.uploading-${crypto.randomUUID()}`);
      await pipeline(
        input.stream,
        counter,
        createWriteStream(partialPath, {
          flags: "wx",
          mode: vibe64SharedModes().file
        })
      );
      if (input.stream.truncated === true) {
        throw fileTooLargeError(maxBytes);
      }
      if (counter.size < 1) {
        throw attachmentUploadValidationError(
          "vibe64_agent_attachment_empty",
          "Attachment file is empty."
        );
      }
      await rename(partialPath, at(fileName));
    }, ATTACHMENT_FILES);
  } catch (error) {
    await removeHostFolder();
    if (
      error?.code === "FST_REQ_FILE_TOO_LARGE" ||
      error?.code === "FST_FILES_LIMIT"
    ) {
      return {
        code: "vibe64_agent_attachment_too_large",
        error: `Attachment file is too large. Maximum allowed size is ${attachmentLimitLabel(maxBytes)}.`,
        ok: false,
        statusCode: 413
      };
    }
    if (String(error?.code || "").startsWith("vibe64_agent_attachment_")) {
      return {
        code: error.code,
        error: error.message,
        ok: false,
        statusCode: error.statusCode
      };
    }
    throw error;
  } finally {
    await attachmentLock.release();
  }
  scheduleAttachmentCleanup(hostDirectory);

  return {
    ok: true,
    attachmentId,
    path: hostPath,
    contentType: String(input.contentType || ""),
    expiresInMs: ATTACHMENT_TTL_MS,
    fileName,
    size: counter.size
  };
}

export {
  CODEX_ATTACHMENT_LIMITS,
  CODEX_ATTACHMENT_MAX_BYTES,
  CODEX_ATTACHMENT_REQUEST_BODY_LIMIT_BYTES,
  VIBE64_CODEX_ATTACHMENTS_ROOT_ENV,
  cleanupCodexAttachments,
  prepareCodexAttachmentStorage,
  prepareCodexAttachmentRoot,
  releaseCodexSessionAttachments,
  renewCodexAttachments,
  withUploadedAgentAttachment,
  storeCodexAttachment
};
