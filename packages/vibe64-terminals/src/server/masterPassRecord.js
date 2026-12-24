// Interrupting a Master pass saves the pass: however a Master pass request ends (it finished, it was stopped, it failed,
// its plan was archived unfinished, a new request replaced it), Vibe64 has Genesis record, in each individual pass, what
// the run did (`passes done --request <the Master pass's request>`: each pass that settled at the commit it had seen
// through; the others keep their earlier records). Genesis reads that from the Master pass's run log, which its Master
// pass writes itself (its own `start` names the request), so Vibe64 records only from a log that names this request,
// and records nothing when there is none: Genesis would otherwise record every pass at HEAD. What became of it is kept
// beside the plan's archive (assistantWorkPlan.js's plan finish), keyed by the request, so it is recorded once; a
// failure is kept too, and Retry records it again.
import { sha256Hex } from "@local/vibe64-core/server/sha256Hex";
import { assistantRoutingRequestFromMetadata } from "@local/vibe64-runtime/shared/assistantRouting";

const MASTER_PASS_TASK = "master-pass";

/** The finish record's key for one Master pass request. @param {string} messageId */
const masterPassFinishId = (messageId) => sha256Hex(`vibe64-master-pass-record\0${messageId}`);

/** Whether a routing request is a Master pass that has ended. @param {object | null} state */
function endedMasterPass(state) {
  return state?.task === MASTER_PASS_TASK && state.status === "complete" && Boolean(state.messageId);
}

/**
 * Whether a routing request is a Master pass still going on: Save, Update, automatic saves and the per-plan finish wait
 * for its end, since its passes keep commit ids those would rewrite. @param {object | null} state
 */
function runningMasterPass(state) {
  return state?.task === MASTER_PASS_TASK && Boolean(state.messageId) && state.status !== "complete";
}

/**
 * Whether one of the session's temporary chats runs a Master pass: a chat keeps its request in its own record
 * (temporaryConversationTurns.js routingContext), and its passes keep commit ids as Main chat's do. A closing chat's run
 * is being stopped. @param {{ listSessionConversations: (sessionId: string) => Promise<object[]> }} store
 * @param {string} sessionId
 */
async function temporaryChatRunsMasterPass(store, sessionId) {
  return Boolean(await temporaryChatMasterPass(store, sessionId));
}

/**
 * The record of the session's temporary chat that runs a Master pass (temporaryChatRunsMasterPass), or null.
 * @param {{ listSessionConversations: (sessionId: string) => Promise<object[]> }} store
 * @param {string} sessionId
 */
async function temporaryChatMasterPass(store, sessionId) {
  return (await store.listSessionConversations(sessionId)).find((record) => record.state !== "closing" &&
    runningMasterPass(assistantRoutingRequestFromMetadata(record.routingMetadata))) || null;
}

/**
 * Records what an ended Master pass did, once. Answers the finish: `{ recorded, commit }`, `{ refused }` when the run log
 * is missing or another run's, or `{ error }` when Genesis could not record it; a kept finish without an error is
 * answered again as it is (`again: true`), and a kept error is recorded again.
 * @param {object} dependencies
 * @param {(id: string) => Promise<object | null>} dependencies.readFinish
 * @param {(id: string, finish: object) => Promise<void>} dependencies.writeFinish
 * @param {() => Promise<{ state: string, request?: string }>} dependencies.inspectRun Genesis's Master pass run status
 * @param {(request: string) => Promise<{ recorded: string[], commit: string | null }>} dependencies.record Genesis's
 *   record of the passes the request ran, in a record commit Save keeps
 * @param {{ messageId: string, request: string }} masterPass
 */
async function recordMasterPass({ readFinish, writeFinish, inspectRun, record }, { messageId, request }) {
  const id = masterPassFinishId(messageId);
  const kept = await readFinish(id);
  if (kept && !kept.error) return { ...kept, again: true };
  let finish;
  try {
    const run = await inspectRun();
    if (run.state === "none") {
      finish = { recorded: [], commit: null, refused: "the Master pass logged no run, so no pass had settled" };
    } else if (String(run.request || "").trim() !== String(request || "").trim()) {
      finish = { recorded: [], commit: null, refused: `its run log is another Master pass's (“${run.request}”)` };
    } else {
      finish = await record(request);
    }
  } catch (error) {
    finish = { recorded: [], commit: null, error: error?.message || "Genesis could not record what the Master pass did." };
  }
  await writeFinish(id, finish);
  return finish;
}

/** The chat's note on an ended Master pass's record, with Retry when it failed. @param {object} finish @param {object} state */
function masterPassRecordNote(finish, state) {
  const ended = state.stopped ? "Master pass stopped" : "Master pass ended";
  if (finish.error) {
    return `${ended}, but Genesis could not record what it did in its passes: ${finish.error} [Retry](#vibe64-master-pass-record-retry)`;
  }
  if (finish.refused) return `${ended}: nothing was recorded, since ${finish.refused}.`;
  if (!finish.recorded.length) return `${ended} before any pass settled: nothing was recorded.`;
  return `${ended}: Genesis recorded ${finish.recorded.join(", ")}, each at the commit it had seen through, in a record ` +
    `commit of its own (${String(finish.commit).slice(0, 12)}) that Save keeps. Passes that had not settled keep their earlier records.`;
}

/**
 * The chat's note with a Master pass's live page, which Vibe64 published as it started. A page whose layout someone
 * changed keeps it and gets only the page's data, which since 24 Dec 2026 holds only each pass's state and the running
 * pass's counts (passRunPage.js passRunPageData), so a layout made for the earlier data may show nothing: the note says
 * so, and that an archived page is published again with Vibe64's own layout.
 * @param {{ title: string, link: string, keptLayout?: boolean }} page
 */
function masterPassPageNote(page) {
  const kept = page.keptLayout ? " Its layout was changed by hand, so Vibe64 keeps that layout and updates only its data. That " +
    "data now holds only each pass's state and the running pass's counts: a layout made before 24 Dec 2026 may show nothing; " +
    "archive the page and Vibe64 publishes its own again." : "";
  return `Master pass started. Its live page, which Vibe64 keeps current from the pass ledgers and Genesis's records: [${page.title}](${page.link})${kept}`;
}

export {
  endedMasterPass, MASTER_PASS_TASK, masterPassFinishId, masterPassPageNote, masterPassRecordNote, recordMasterPass, runningMasterPass,
  temporaryChatMasterPass,
  temporaryChatRunsMasterPass
};
