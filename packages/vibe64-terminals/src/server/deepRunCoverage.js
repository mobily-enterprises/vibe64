// A deep run's proof that its parts were read in full, kept beside its plan as `deep-run.json`: the run's request and
// scope, its inventory as it was when the plan was made, the reads its agents made since (deepRunReads), and the parts
// the person accepted as they are. Vibe64 computes it; the agent's word never changes it. A part is ticked (`[~]` or
// `[x]`) only while every one of its files is read in full: reads that still match the file as it is now cover its
// first line to its last. A file changed since its read is read again. Only the person accepts a part as it is, with a
// reason the plan shows.
import { lstat, readFile, rm } from "node:fs/promises";
import path from "node:path";
import { writeFileAtomic } from "@local/vibe64-core/server/atomicFile";
import { sha256Hex } from "@local/vibe64-core/server/sha256Hex";
import { planError } from "./assistantWorkPlanFiles.js";
import { assignPartFiles, parseDeepRunPlan, partKey } from "./deepRunParts.js";
import { deepRunInventory, projectSourceFile } from "./deepRunInventory.js";
import { fileLines, rangeHash, scanTranscripts, transcriptEnds } from "./deepRunReads.js";

const RECORD_NAME = "deep-run.json";
// The reads kept per file: enough for a long file read in many ranges, and its rereads.
const READS_PER_FILE = 64;
// How many files a refusal names before it says how many more.
const NAMED_FILES = 12;

const recordPath = (directory) => path.join(directory, RECORD_NAME);

async function readRecord(directory) {
  const text = await readFile(recordPath(directory), "utf8").catch((error) => error?.code === "ENOENT" ? null : Promise.reject(error));
  if (text === null) return null;
  const record = JSON.parse(text);
  if (record?.schemaVersion !== 1 || !Array.isArray(record.inventory)) {
    throw planError("The deep run's record is invalid. Inspect it before continuing.", "vibe64_deep_run_record_invalid");
  }
  return record;
}

function writeRecord(directory, record) {
  return writeFileAtomic(recordPath(directory), JSON.stringify(record) + "\n", { fileMode: 0o600 });
}

function removeRecord(directory) {
  return rm(recordPath(directory), { force: true });
}

// A list of files a person can read: the first ones, then how many more.
function named(files) {
  const shown = files.slice(0, NAMED_FILES).map((file) => `\`${file}\``).join(", ");
  return files.length > NAMED_FILES ? `${shown} and ${files.length - NAMED_FILES} more` : shown;
}

/** A part's identity for an acceptance: the files it covers. */
const acceptanceKey = (files) => sha256Hex("vibe64-deep-run-part-v1\0" + files.join("\n"));

/**
 * The record for a deep run starting now: its inventory, and its transcripts' ends, from which its reads count.
 * @param {{ request: string, scope: object }} plan
 * @param {DeepRunSources} sources
 */
async function startRecord(plan, sources) {
  if (plan.scope.kind === "since") {
    const asked = (sources.requestText || "").toLowerCase();
    if (!asked.includes(plan.scope.commit.slice(0, 7))) {
      throw planError(
        `This deep run covers only the changes since commit ${plan.scope.commit}, but the person's request does not name ` +
          "that commit. A deep run's scope is the one the person asked for: run the whole app deeply, or the request " +
          "they sent for that commit (Passes sends it). Nothing changed.",
        "vibe64_deep_run_scope_unasked"
      );
    }
  }
  const transcripts = await sources.transcripts();
  return {
    schemaVersion: 1,
    request: plan.request,
    scope: plan.scope,
    startedAt: new Date().toISOString(),
    inventory: await deepRunInventory({
      sourceRoot: sources.sourceRoot, connectedRoots: sources.connectedRoots, scope: plan.scope, git: sources.git
    }),
    reads: { cursors: await transcriptEnds([...transcripts.main, ...transcripts.helpers]), helpers: {}, pending: {} },
    unmeasured: transcripts.unmeasured || [],
    observations: {},
    accepted: []
  };
}

/** Each part's files, refused unless the parts cover the inventory exactly. */
async function partFiles(plan, record, sources) {
  const outside = new Map();
  if (record.scope.kind === "since") {
    const names = plan.parts.flatMap((part) => part.names).filter((name) => !name.endsWith("/") && !record.inventory.includes(name));
    for (const name of new Set(names)) outside.set(name, await projectSourceFile(sources.sourceRoot, name));
  }
  const assigned = assignPartFiles(plan.parts, record.inventory, { allowed: (name) => outside.get(name) === true });
  const problems = [
    assigned.missing.length && `no part names ${assigned.missing.length} inventory file(s): ${named(assigned.missing)}`,
    assigned.invented.length && `${assigned.invented.length} name(s) are no inventory file or folder: ${named(assigned.invented)}`,
    assigned.doubled.length && `two parts name ${assigned.doubled.length} file(s) equally: ${named(assigned.doubled)}`,
    assigned.empty.length && `part(s) left with no file: ${assigned.empty.map((title) => `“${title}”`).join(", ")}`
  ].filter(Boolean);
  if (!plan.parts.length) problems.unshift("it has no parts: checklist items with an indented `Files:` line");
  if (problems.length) {
    throw planError(
      `This deep run's parts must cover its inventory of ${record.inventory.length} files exactly: ${problems.join("; ")}. ` +
        "Give each part an indented `Files:` line of backticked paths (a folder ends with `/`; the most specific name " +
        "wins). Nothing changed.",
      "vibe64_deep_run_inventory_mismatch",
      { missing: assigned.missing.length, invented: assigned.invented.length, doubled: assigned.doubled.length }
    );
  }
  return assigned.files;
}

/**
 * Whether each file is read in full: reads that match the file as it is now (same line count, same lines) cover its
 * first line to its last. An empty file needs one read of it.
 * @param {Record<string, { start: number, end: number, total: number, hash: string }[]>} observations
 * @param {string[]} files
 * @param {string} sourceRoot
 */
async function readInFull(observations, files, sourceRoot) {
  const result = new Map();
  await Promise.all(files.map(async (name) => {
    const reads = observations[name];
    if (!reads?.length) return result.set(name, false);
    const info = await lstat(path.join(sourceRoot, name)).catch(() => null);
    if (!info?.isFile()) return result.set(name, false);
    const lines = fileLines(await readFile(path.join(sourceRoot, name), "utf8"));
    const valid = reads.filter((read) => read.total === lines.length && read.end <= lines.length &&
      rangeHash(lines, read.start, read.end) === read.hash);
    if (!lines.length) return result.set(name, valid.length > 0);
    const ranges = valid.map((read) => [read.start, read.end]).sort((a, b) => a[0] - b[0]);
    let next = 1;
    for (const [start, end] of ranges) {
      if (start > next) break;
      next = Math.max(next, end + 1);
    }
    result.set(name, next > lines.length);
  }));
  return result;
}

/**
 * Reads the run's transcripts and records each proven range against the file as it is now. A range is kept as its
 * lines, the file's line count and their hash.
 */
async function recordReads(record, sources, tracked) {
  const transcripts = await sources.transcripts();
  record.unmeasured = transcripts.unmeasured || [];
  const proven = [];
  await scanTranscripts(transcripts, record.request, record.reads, (range) => {
    proven.push(range);
  });
  for (const { file, start, end } of proven) {
    const name = path.relative(sources.sourceRoot, file).split(path.sep).join("/");
    if (!tracked.has(name)) continue;
    const text = await readFile(file, "utf8").catch(() => null);
    if (text === null) continue;
    const lines = fileLines(text);
    const read = { start, end, total: lines.length, hash: rangeHash(lines, start, end) };
    const reads = (record.observations[name] || []).filter((kept) => kept.start !== start || kept.end !== end || kept.hash !== read.hash);
    record.observations[name] = [...reads, read].slice(-READS_PER_FILE);
  }
}

/** Each part's counts, as the plan shows them. */
async function partCounts(plan, files, record, sourceRoot) {
  const all = [...new Set([...files.values()].flat())];
  const full = await readInFull(record.observations, all, sourceRoot);
  return plan.parts.map((part) => {
    const list = files.get(part);
    const missing = list.filter((file) => !full.get(file));
    const accepted = record.accepted.find((entry) => entry.key === acceptanceKey(list)) || null;
    return {
      item: part.item,
      title: part.title,
      mark: part.mark,
      files: list.length,
      readInFull: list.length - missing.length,
      missing: missing.length,
      missingFiles: missing,
      key: acceptanceKey(list),
      accepted
    };
  });
}

/** Why Vibe64 has no reads to go on, when it has none: an engine it cannot measure, or no transcript found. */
function unmeasuredReason(record) {
  if (record.unmeasured?.length) {
    return ` Vibe64 cannot measure what ${record.unmeasured.join(" and ")} reads, so it cannot prove any read in this conversation.`;
  }
  return Object.keys(record.reads.cursors).length ? "" : " Vibe64 found no transcript of this conversation to measure.";
}

/**
 * The refusal for parts ticked while files lack a full read: each part, its files without one, and the way on.
 * @param {object[]} parts partCounts rows
 */
function unreadRefusal(parts, record) {
  const lines = parts.map((part) => `“${part.title}”: ${part.missing} of ${part.files} file(s) not read in full: ${named(part.missingFiles)}`);
  return planError(
    `A deep run's part is ticked only once every one of its files is read in full, which Vibe64 checks from the ` +
      `agents' recorded tool calls. ${lines.join("; ")}.${unmeasuredReason(record)} Read each file whole (Read to its ` +
      "last line, or cat, nl -ba or sed -n ranges that join up); grep, rg, head and searches never count, and a file " +
      "changed since its read is read again. A part too big to read is split into smaller parts, never searched. Only " +
      "the person can accept a part as it is, from the plan. Nothing changed.",
    "vibe64_deep_run_unread",
    { parts: parts.map((part) => ({ title: part.title, missing: part.missingFiles.slice(0, 50) })) }
  );
}

/**
 * @typedef {object} DeepRunSources
 * @property {string} sourceRoot the session's source
 * @property {string[]} connectedRoots its connected copies
 * @property {() => Promise<{ main: string[], helpers: string[], unmeasured?: string[] }>} transcripts the session
 *   agent's transcripts, its helper agents', and the engines in use whose reads Vibe64 cannot measure
 * @property {string} [requestText] what the person asked for in the running request
 * @property {(root: string, args: string[]) => Promise<string>} [git]
 */

/**
 * The gate on an agent's plan change, under the plan's queue, before it is saved: a plan that reads like a deep run
 * declares it; a deep run's request stays the one it started with, its parts cover its inventory exactly, and a part
 * whose mark rises is refused while any of its files lacks a full read, unless the person accepted it. Completing the
 * plan needs every part read in full or accepted. Returns the record to save with the change, or null.
 * @param {{ operation: string, current: { text: string } | null, nextText: string, directory: string,
 *   sources: () => Promise<DeepRunSources> }} change sources: read only for a deep run's plan
 * @returns {Promise<object | null>}
 */
async function gateDeepRunChange({ operation, current, nextText, directory, sources: loadSources }) {
  const next = parseDeepRunPlan(nextText);
  const before = current ? parseDeepRunPlan(current.text) : null;
  if (!next.request) {
    if (next.deepWording) {
      throw planError(
        "This plan reads like a deep run (Genesis's request says “deeply”) but has no `Deep run:` line. A deep run's plan " +
          "starts with a line `Deep run: <the run's request, word for word>` and gives each part an indented `Files:` " +
          "line, so Vibe64 can prove each part was read in full. Nothing changed.",
        "vibe64_deep_run_undeclared"
      );
    }
    if (operation === "write" && before?.request) {
      throw planError(`This plan is the deep run “${before.request}”: keep its \`Deep run:\` line. Nothing changed.`, "vibe64_deep_run_request_fixed");
    }
    return null;
  }
  if (!next.scope) {
    throw planError(
      `The \`Deep run:\` line names “${next.request}”, which is not a deep run's request: it is Genesis's request word ` +
        "for word, a pass's request ending “deeply.”, or “<pass> deeply: the changes since commit <commit>, judged " +
        "against the whole app.”. Nothing changed.",
      "vibe64_deep_run_request_invalid"
    );
  }
  if (operation === "write" && before?.request && before.request !== next.request) {
    throw planError(
      `This plan is the deep run “${before.request}”, and its request stays. Another run is a new plan. Nothing changed.`,
      "vibe64_deep_run_request_fixed"
    );
  }
  const sources = await loadSources();
  let record = operation === "new" ? null : await readRecord(directory);
  if (record && record.request !== next.request) record = null;
  record ||= await startRecord(next, sources);
  const files = await partFiles(next, record, sources);
  await recordReads(record, sources, new Set([...files.values()].flat()));
  const counts = await partCounts(next, files, record, sources.sourceRoot);
  // The marks before this change, by part: a part the change makes, or reshapes, starts unticked.
  const marks = new Map((before?.parts || []).map((part) => [partKey(part), part.mark]));
  const rising = counts.filter((part, index) => part.mark > (marks.get(partKey(next.parts[index])) ?? 0));
  const refused = (operation === "complete" ? counts : rising).filter((part) => part.missing && !part.accepted);
  if (refused.length) throw unreadRefusal(refused, record);
  return record;
}

/**
 * The deep run's counts for the plan view and the agent's read, after reading the transcripts; null for a plan that is
 * no deep run. The record is saved with the reads found.
 * @param {{ text: string }} current
 * @param {string} directory
 * @param {() => Promise<DeepRunSources>} loadSources
 */
async function deepRunStatus(current, directory, loadSources) {
  const plan = parseDeepRunPlan(current.text);
  if (!plan.request || !plan.scope) return null;
  const sources = await loadSources();
  let record = await readRecord(directory);
  if (record && record.request !== plan.request) record = null;
  if (!record) {
    try {
      record = await startRecord(plan, sources);
    } catch (error) {
      return { request: plan.request, problem: error.message };
    }
  }
  let files;
  try {
    files = await partFiles(plan, record, sources);
  } catch (error) {
    await writeRecord(directory, record);
    return { request: plan.request, scope: record.scope, inventory: record.inventory.length, problem: error.message, parts: [] };
  }
  await recordReads(record, sources, new Set([...files.values()].flat()));
  await writeRecord(directory, record);
  const parts = await partCounts(plan, files, record, sources.sourceRoot);
  return {
    request: plan.request,
    scope: record.scope,
    startedAt: record.startedAt,
    inventory: record.inventory.length,
    unmeasured: record.unmeasured || [],
    parts: parts.map((part) => ({ ...part, missingFiles: part.missingFiles.slice(0, 50) }))
  };
}

/**
 * The person's acceptance of a part as it is: kept in the record, keyed by the files the part covers, so a part
 * reshaped later is judged again. Returns the accepted part's title and counts.
 * @param {{ text: string }} current
 * @param {string} directory
 * @param {{ item: number, reason: string, by: string }} acceptance
 * @param {() => Promise<DeepRunSources>} loadSources
 */
async function acceptDeepRunPart(current, directory, { item, reason, by }, loadSources) {
  const plan = parseDeepRunPlan(current.text);
  if (!plan.request || !plan.scope) throw planError("The current plan is no deep run.", "vibe64_deep_run_missing");
  const sources = await loadSources();
  let record = await readRecord(directory);
  if (!record || record.request !== plan.request) record = await startRecord(plan, sources);
  const files = await partFiles(plan, record, sources);
  const part = plan.parts.find((entry) => entry.item === item);
  if (!part) throw planError("That checklist item is not one of the deep run's parts.", "vibe64_deep_run_part_missing");
  await recordReads(record, sources, new Set([...files.values()].flat()));
  const [counts] = await partCounts({ ...plan, parts: [part] }, files, record, sources.sourceRoot);
  const at = new Date().toISOString();
  const acceptance = { key: counts.key, title: part.title, reason, by, at };
  record.accepted = [...record.accepted.filter((entry) => entry.key !== counts.key), acceptance];
  await writeRecord(directory, record);
  return { ...counts, accepted: { reason, by, at } };
}

export { acceptDeepRunPart, deepRunStatus, gateDeepRunChange, readRecord, removeRecord, writeRecord };
