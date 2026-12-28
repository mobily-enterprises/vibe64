// 20261228-pass-and-check-records: one data fix for the pass and plan-check records Vibe64 itself keeps, which replaces
// the upgrades of the old pass and plan-check data (the owner, 28 Dec 2026: no readers of old data, and a one-time data
// fix where one is needed). A plan item's check is one run of its named tests on the session's tree, with no run before
// the plan's change, and that run's exit is its result, so each current plan's item check records (assistantWorkPlan.js's
// item-checks.json) lose the run before the change and the verdict's notes, and a check whose run exited 0 passes. A pass request keeps
// only which run it drives (passRequests.js), and Genesis keeps the run itself (its findings and steps), which Genesis
// 1.12.0 converts. What the removed fix checks and pass checks left goes: each session's `pass_fix_checks` trusted record
// and each chat's `pass-check.json` beside its pass ledgers (backed up and removed as the item check records are
// rewritten), and the plan checks' copies, `check-copies/` beside each session's managed source (throwaway worktrees,
// removed unread with no backup, as 20261124-session-temp-folders removes a session's old temporary folder). Terminals
// owns the conversion; the candidate CLI supplies it.
import { lstat, readdir } from "node:fs/promises";
import path from "node:path";
import { listProjectRuntimeRoots } from "@local/vibe64-core/server/projectState";
import { explicitPathIsManagedSessionSource } from "@local/vibe64-core/server/sessionSourcePath";
import { publishStateUpgradeFiles, readUpgradeFile } from "@local/vibe64-core/server/stateUpgradeFiles";
import { trustedConversationFolder } from "@local/vibe64-core/server/trustedSessionRecords";
import { removeTree } from "@local/vibe64-execution/server/removeTree";
import { createVibe64SessionStore, isValidVibe64SessionId, readActiveSessionMetadataValues } from "@local/vibe64-runtime/server/sessionStore";
import { isRecord } from "@jskit-ai/kernel/shared/support/normalize";
import { projectPlanFolders } from "./planOnFlagUpgrade.js";

// Frozen for this upgrade: the file, its size limit (assistantWorkPlan.js reads at most 1 MiB of it), and the fields
// releases before 28 Dec 2026 recorded that nothing reads now: the run before the change, what reused it, and the notes
// of a verdict read from the tests' results.
const ITEM_CHECKS = "item-checks.json";
const RECORD_LIMIT = 1024 * 1024;
const RETIRED_FIELDS = Object.freeze(["red", "redReusedFrom", "fileDigests", "notes"]);
// Frozen too: the removed records' names and places (passCheckWake.js's PASS_FIX_CHECKS_KEY, passCheckState.js's
// PASS_CHECK_FILE in passLedgerDirectory's plans/, sessionSourcePath.js's check copies folder until 28 Dec 2026).
const PASS_FIX_CHECKS = "pass_fix_checks";
const PASS_CHECK = path.join("plans", "pass-check.json");
const CHECK_COPIES = "check-copies";
const CONVERSATIONS = "conversations";

/**
 * One item check record as this release keeps it. A record of an earlier release that failed though its run on the
 * session's tree exited 0 (it failed on its run before the change, or on a verdict read from its tests' results)
 * passes, without that reason or its fix, as the exit is the run's result now; every record loses the run before the
 * change (`red`, `redReusedFrom`), the digests that reused it (`fileDigests`) and the verdict's `notes`. A record
 * already in this shape, or one that is no object, is returned as it is.
 * @param {unknown} record
 */
function oneRunCheck(record) {
  if (!isRecord(record)) return record;
  const ranGreen = record.passed === false && record.exit === 0;
  const dropped = ranGreen ? [...RETIRED_FIELDS, "reason", "fix"] : RETIRED_FIELDS;
  if (!ranGreen && !dropped.some((field) => Object.hasOwn(record, field))) return record;
  const kept = Object.fromEntries(Object.entries(record).filter(([field]) => !dropped.includes(field)));
  return ranGreen ? { ...kept, passed: true } : kept;
}

/**
 * The text of an item-checks.json in this release's shape, or null when it already is, or is no file this release
 * reads (not JSON, not schemaVersion 1 with its records), which is reported and left as it is: the plan reads it as no
 * record, and an AI that writes the plan's folder never stops the upgrade with it.
 * @param {string} text
 * @param {string} filePath for the warning
 * @param {(level: string, message: string) => void} report
 */
function oneRunChecksText(text, filePath, report) {
  let saved;
  try {
    saved = JSON.parse(text);
  } catch {
    saved = null;
  }
  if (saved?.schemaVersion !== 1 || !Array.isArray(saved.records)) {
    report("warning", `${filePath} is no item check record this release reads; it is left as it is.`);
    return null;
  }
  const records = saved.records.map(oneRunCheck);
  if (records.every((record, index) => record === saved.records[index])) return null;
  return JSON.stringify({ schemaVersion: 1, records }) + "\n";
}

/** A plan folder's item check records' update, or null: none there, nothing to change, or no file it may read. */
async function itemChecksUpdate(plansRoot, report) {
  const filePath = path.join(plansRoot, ITEM_CHECKS);
  let info;
  try {
    if (!(await lstat(plansRoot)).isDirectory()) return null;
    info = await lstat(filePath);
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
  if (!info.isFile() || info.size > RECORD_LIMIT) {
    report("warning", `${filePath} is not a regular file of at most 1 MiB; it is left as it is.`);
    return null;
  }
  const original = await readUpgradeFile(filePath);
  const contents = oneRunChecksText(original, filePath, report);
  return contents === null ? null : { filePath, original, contents };
}

/** A removal of a small record nothing reads now, backed up as it goes; null when it is not there as a plain file. */
async function removedRecord(filePath, report) {
  let info;
  try {
    info = await lstat(filePath);
  } catch (error) {
    if (error.code === "ENOENT" || error.code === "ENOTDIR") return null;
    throw error;
  }
  if (!info.isFile() || info.size > RECORD_LIMIT) {
    report("warning", `${filePath} is not a regular file of at most 1 MiB, so it stays; nothing reads it.`);
    return null;
  }
  return { filePath, original: await readUpgradeFile(filePath), contents: null };
}

/** A folder's entries' names, [] when it is not there (or is no folder). */
const namesIn = (folder) => readdir(folder).catch((error) => {
  if (["ENOENT", "ENOTDIR"].includes(error.code)) return [];
  throw error;
});

/**
 * Each open and closing session's removed pass records in the editor's private state: its `pass_fix_checks`, and the
 * `pass-check.json` of Main chat's and each routed chat's pass ledgers.
 */
async function removedPassRecords(projectRuntimeRoot, report) {
  const store = createVibe64SessionStore({ projectContextRoot: projectRuntimeRoot, projectRuntimeRoot });
  const { activeSessionsRoot, closingSessionsRoot } = store.paths();
  const updates = [];
  for (const sessionsRoot of [activeSessionsRoot, closingSessionsRoot]) {
    for (const sessionId of await namesIn(sessionsRoot)) {
      const recordsRoot = isValidVibe64SessionId(sessionId) ? store.paths(sessionId).trustedRecordsRoot : "";
      if (!recordsRoot) continue;
      const files = [path.join(recordsRoot, PASS_FIX_CHECKS), path.join(recordsRoot, PASS_CHECK)];
      for (const name of await namesIn(path.join(recordsRoot, CONVERSATIONS))) {
        if (!name.endsWith(".json")) files.push(path.join(trustedConversationFolder(recordsRoot, name), PASS_CHECK));
      }
      for (const file of files) {
        const update = await removedRecord(file, report);
        if (update) updates.push(update);
      }
    }
  }
  return updates;
}

/**
 * Each open session's plan check copies, `check-copies/` beside its managed source: removed unread, with what they hold
 * (throwaway worktrees of earlier commits); anything else there by that name (a link, a file) stays, with a warning.
 */
async function removeCheckCopies({ apply, report, systemRoot }) {
  let found = 0;
  for (const projectRuntimeRoot of await listProjectRuntimeRoots(systemRoot)) {
    const project = path.basename(projectRuntimeRoot);
    const store = createVibe64SessionStore({ projectContextRoot: projectRuntimeRoot, projectRuntimeRoot });
    for (const { sessionId, value } of await readActiveSessionMetadataValues({ projectRuntimeRoot, name: "source_kind" })) {
      if (!isValidVibe64SessionId(sessionId) || String(value || "").trim() !== "session_clone") continue;
      const metadata = await store.readMetadata(sessionId);
      const recorded = String(metadata.source_path || metadata.source || "").trim();
      if (!explicitPathIsManagedSessionSource({ metadata, sessionId, sessionRoot: store.paths(sessionId).sessionRoot }, recorded)) continue;
      const copies = path.join(path.dirname(path.resolve(recorded)), CHECK_COPIES);
      const entry = await lstat(copies).catch((error) => (error.code === "ENOENT" ? null : Promise.reject(error)));
      if (!entry) continue;
      const label = `${project}/${sessionId}`;
      if (!entry.isDirectory()) {
        report("warning", `${label}: ${copies} is not a folder Vibe64 made, so it stays; remove it if nothing needs it.`);
        continue;
      }
      found += 1;
      if (!apply) {
        report("info", `${label}: would remove its plan check copies ${copies}.`);
        continue;
      }
      await removeTree(copies, { maxRetries: 20, retryDelay: 100 });
      report("info", `${label}: removed its plan check copies ${copies}.`);
    }
  }
  return found;
}

/**
 * 20261228: every open and closing session's current plans (Main chat's and each temporary chat's) keep their item
 * checks as one run each, its removed pass records go, and each open session's plan check copies go. Nothing is run,
 * sent or replayed.
 */
async function upgradePassAndCheckRecords(context) {
  await publishStateUpgradeFiles({
    ...context,
    prepareUpdates: async () => {
      const updates = [];
      for (const projectRuntimeRoot of await listProjectRuntimeRoots(context.systemRoot)) {
        const staged = [];
        for (const plansRoot of await projectPlanFolders(projectRuntimeRoot)) {
          const update = await itemChecksUpdate(plansRoot, context.report);
          if (update) staged.push(update);
        }
        const removed = await removedPassRecords(projectRuntimeRoot, context.report);
        context.report("info", `${path.basename(projectRuntimeRoot)}: ${staged.length} plan item check file(s) to one run per check, `
          + `${removed.length} removed pass record(s) to remove.`);
        updates.push(...staged, ...removed);
      }
      return updates;
    }
  });
  const copies = await removeCheckCopies(context);
  context.report("info", copies ? `Plan check copies: ${copies} session folder(s) ${context.apply ? "removed" : "to remove"}.`
    : "No plan check copies to remove.");
}

const __testables = Object.freeze({ oneRunCheck });

export { upgradePassAndCheckRecords, __testables };
