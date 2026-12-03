import { readFile } from "node:fs/promises";
import { writeJsonFileAtomic } from "@local/vibe64-core/server/atomicFile";
import { privateStatePath } from "@local/vibe64-core/server/privateStores";
import { sha256Hex } from "@local/vibe64-core/server/sha256Hex";
import { failure } from "./colleagueFailure.js";

// The workspace's one Colleague memory: short shared notes Colleague reads on
// every Develop turn and rewrites as a whole, which everyone in the workspace
// can read and edit. Learn threads never read or change it.
const COLLEAGUE_MEMORY_MAX_CHARS = 8000;
// How many recent request IDs a save remembers, so a retried save replays its result.
const MEMORY_REQUESTS = 20;
const REQUEST_ID = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/u;

const invalidMemory = () => failure(
  "Colleague's saved memory is invalid. The file was left unchanged; restore or repair it, then retry.",
  "vibe64_colleague_memory_invalid"
);

function validRecord(value) {
  return value && typeof value === "object" && !Array.isArray(value) && value.schemaVersion === 1 &&
    Number.isSafeInteger(value.revision) && value.revision > 0 &&
    typeof value.text === "string" && value.text.length <= COLLEAGUE_MEMORY_MAX_CHARS &&
    typeof value.updatedAt === "string" &&
    value.updatedBy && typeof value.updatedBy.name === "string" &&
    Array.isArray(value.requests) && value.requests.every(request =>
      REQUEST_ID.test(request?.requestId || "") && typeof request.textHash === "string" && Number.isSafeInteger(request.revision));
}

const projection = record => record
  ? { text: record.text, revision: record.revision, updatedAt: record.updatedAt, updatedBy: record.updatedBy.name }
  : { text: "", revision: 0, updatedAt: null, updatedBy: null };

/**
 * @param {object} dependencies
 * @param {string} dependencies.systemRoot
 */
function createColleagueMemory({ systemRoot }) {
  const file = privateStatePath(systemRoot, "colleague", "memory.json");
  let saving = Promise.resolve();

  async function readRecord() {
    let value;
    try {
      value = JSON.parse(await readFile(file, "utf8"));
    } catch (error) {
      if (error.code === "ENOENT") return null;
      if (error instanceof SyntaxError) throw invalidMemory();
      throw error;
    }
    if (!validRecord(value)) throw invalidMemory();
    return value;
  }

  async function read() {
    return projection(await readRecord());
  }

  /**
   * Replaces the whole memory (an empty text clears it). The same request ID
   * with the same text replays the saved result; a save that read an older
   * revision is refused, so nobody's change is silently overwritten.
   * @param {{ text: string, requestId: string, expectedRevision: number, author: { actorId: string, name: string } }} input
   */
  function save({ text, requestId, expectedRevision, author }) {
    const value = typeof text === "string" ? text.trim() : null;
    if (value === null || value.length > COLLEAGUE_MEMORY_MAX_CHARS) {
      throw failure(
        `Colleague's memory is at most ${COLLEAGUE_MEMORY_MAX_CHARS} characters. Shorten it and save again.`,
        "ACTION_VALIDATION_FAILED",
        400,
        { messageCode: "vibe64_colleague_memory_too_long", messageParams: { limit: COLLEAGUE_MEMORY_MAX_CHARS } }
      );
    }
    const operation = saving.then(async () => {
      const record = await readRecord();
      const textHash = sha256Hex(value);
      const replay = record?.requests.find(request => request.requestId === requestId);
      if (replay) {
        if (replay.textHash !== textHash) {
          throw failure("This request ID already saved a different memory. Use a new request ID.",
            "vibe64_colleague_memory_request_reused", 409);
        }
        return { ok: true, memory: projection(record), replayed: true, changed: false };
      }
      const current = record?.revision || 0;
      if (expectedRevision !== current) {
        throw failure(
          "Colleague's memory changed since it was read. Read it again and combine the changes before saving.",
          "vibe64_colleague_memory_changed",
          409,
          { messageParams: { revision: current } }
        );
      }
      if (record && record.text === value) return { ok: true, memory: projection(record), changed: false };
      const next = {
        schemaVersion: 1,
        revision: current + 1,
        text: value,
        updatedAt: new Date().toISOString(),
        updatedBy: { actorId: String(author?.actorId || ""), name: String(author?.name || "Someone") },
        requests: [...(record?.requests || []), { requestId, textHash, revision: current + 1 }].slice(-MEMORY_REQUESTS)
      };
      await writeJsonFileAtomic(file, next, { directoryMode: 0o700, fileMode: 0o600 });
      return { ok: true, memory: projection(next), changed: true };
    });
    saving = operation.catch(() => {}); // The next save waits; this failure reaches its caller.
    return operation;
  }

  return Object.freeze({ read, save });
}

export { COLLEAGUE_MEMORY_MAX_CHARS, createColleagueMemory };
