// Who queued each plan of a session's queue, and the session it came from, as Vibe64 recorded them when it queued it:
// the session's trusted record plan_queue_queuers (Core's trustedSessionRecords.js). The queue's own files (plans/queue/
// <id>.json, workPlanQueue.js) are in the session's own folder, which every session's AI, command and Preview writes as
// the editor's own account, so a queued plan never starts as the person its file names, and its sender's note never
// goes to the session its file names: both come from this record, which only Vibe64's queueing writes
// (queuePlanEntry). A queued plan with no record here (written outside Vibe64, or queued before this record existed)
// never starts: the queue pauses, saying to queue it again (assistantRoutingPlanQueue.js). A started plan's record is
// kept while its notes may still be written (its pause, completion or archive), the last KEPT_STARTED of them. Each
// chat of the session has its own queue (the main chat's, and each temporary chat's: assistantWorkPlan.js's
// planDirectory), so each record names its chat, and a chat reads and drops only its own.
import { queueAdd, queueRemove } from "./assistantWorkPlan.js";

const PLAN_QUEUE_QUEUERS_METADATA = "plan_queue_queuers";
// The started plans whose records are kept for their notes: the current plan's, and a few before it.
const KEPT_STARTED = 5;
// At most as many waiting plans as one queue holds (workPlanQueue.js's QUEUE_LIMIT).
const KEPT_WAITING = 100;

/**
 * @typedef {{ id: string, chat: string, queuedBy: import("./workPlanQueue.js").Queuer,
 *   from: import("./workPlanQueue.js").QueueOrigin | null, startedAt?: string }} QueuerRecord
 *   chat: the temporary chat whose queue holds the plan (its routingConversationId), "" for the main chat
 */

/** @returns {QueuerRecord[]} */
function parseRecords(raw) {
  try {
    const value = JSON.parse(raw || "null");
    if (value?.schemaVersion !== 1 || !Array.isArray(value.entries)) return [];
    return value.entries.filter((entry) => typeof entry?.id === "string" && typeof entry.chat === "string" &&
      entry.queuedBy && typeof entry.queuedBy === "object");
  } catch {
    return [];
  }
}

const sessionOf = (context) => ({ store: context.runtime.store, sessionId: context.session.sessionId });
/** The chat whose queue `context` reads: its temporary chat's id, "" for the main chat. */
const chatOf = (context) => String(context.routingConversationId || "");

async function readRecords(context) {
  const { store, sessionId } = sessionOf(context);
  return parseRecords(await store.readMetadataValue(sessionId, PLAN_QUEUE_QUEUERS_METADATA));
}

/**
 * Changes the records of `context`'s chat under the session store's lock, leaving other chats' as they are: `change`
 * answers that chat's new list, or null to leave it.
 * @param {object} context
 * @param {(records: QueuerRecord[]) => QueuerRecord[] | null} change
 */
async function changeRecords(context, change) {
  const { store, sessionId } = sessionOf(context);
  const chat = chatOf(context);
  await store.mutateSession(sessionId, async () => {
    const records = parseRecords(await store.readMetadataValue(sessionId, PLAN_QUEUE_QUEUERS_METADATA));
    const changed = change(records.filter((record) => record.chat === chat));
    if (!changed) return;
    const entries = [...records.filter((record) => record.chat !== chat), ...changed];
    await store.writeMetadataValue(sessionId, PLAN_QUEUE_QUEUERS_METADATA, JSON.stringify({ schemaVersion: 1, entries }));
  });
}

/**
 * Vibe64's queueing of a plan: its file in the queue (queueAdd), and who queued it and from where in the session's
 * trusted record. A record that can't be written takes the plan out of the queue again, and the queueing fails.
 * @param {object} context
 * @param {{ text: string, queuedBy: import("./workPlanQueue.js").Queuer,
 *   from?: import("./workPlanQueue.js").QueueOrigin | null }} entry
 * @returns {ReturnType<typeof queueAdd>}
 */
async function queuePlanEntry(context, entry) {
  const added = await queueAdd(context, entry);
  const { id, queuedBy, from } = added.entry;
  try {
    await changeRecords(context, (records) => {
      const waiting = records.filter((record) => !record.startedAt && record.id !== id);
      const started = records.filter((record) => record.startedAt);
      return [...started, ...waiting.slice(-(KEPT_WAITING - 1)), { id, chat: chatOf(context), queuedBy, from }];
    });
  } catch (error) {
    await queueRemove(context, id).catch(() => null);
    throw error;
  }
  return added;
}

/**
 * The queued plan as Vibe64 queued it: `entry` with who queued it and where from taken from the trusted record, never
 * from its file; null when Vibe64 has no record of queueing it.
 * @template {{ id: string }} T
 * @param {object} context
 * @param {T} entry
 * @returns {Promise<(T & Pick<QueuerRecord, "queuedBy" | "from">) | null>}
 */
async function trustedQueueEntry(context, entry) {
  if (!entry?.id) return null;
  const chat = chatOf(context);
  const record = (await readRecords(context)).find((candidate) => candidate.id === entry.id && candidate.chat === chat);
  return record ? { ...entry, queuedBy: record.queuedBy, from: record.from ?? null } : null;
}

/** A queued plan started: its record is kept for its notes, with the last KEPT_STARTED started plans'. */
function recordQueuedStart(context, id) {
  return changeRecords(context, (records) => {
    const record = records.find((candidate) => candidate.id === id);
    if (!record) return null;
    const started = records.filter((candidate) => candidate.startedAt && candidate.id !== id);
    const waiting = records.filter((candidate) => !candidate.startedAt && candidate.id !== id);
    return [...started.slice(-(KEPT_STARTED - 1)), { ...record, startedAt: new Date().toISOString() }, ...waiting];
  });
}

/** A queued plan removed by hand: its record goes. */
function forgetQueuer(context, id) {
  return changeRecords(context, (records) => {
    const kept = records.filter((record) => record.id !== id);
    return kept.length === records.length ? null : kept;
  });
}

/** An empty queue: no waiting plan's record is left (a started plan's stays for its notes). */
function forgetWaitingQueuers(context) {
  return changeRecords(context, (records) => {
    const kept = records.filter((record) => record.startedAt);
    return kept.length === records.length ? null : kept;
  });
}

export { PLAN_QUEUE_QUEUERS_METADATA, forgetQueuer, forgetWaitingQueuers, queuePlanEntry, recordQueuedStart, trustedQueueEntry };
