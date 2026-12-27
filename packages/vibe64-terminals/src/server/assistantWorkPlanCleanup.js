import { lstat, readdir, rm } from "node:fs/promises";
import path from "node:path";
import { sha256Hex } from "@local/vibe64-core/server/sha256Hex";
import { planError, planFileError, planFileProblem, readPlanFile } from "./assistantWorkPlanFiles.js";

// The retirement of a plans folder's stored plan and progress documents that no plan references any more. It reads
// only the plan and progress document folders: the plan queue (workPlanQueue.js) is never cleaned up here. A file
// cleanup cannot read or does not recognise is kept and named. `documentPath(kind, revision)` is the plan's own
// (assistantWorkPlan.js), which refuses a document identity that isn't one.

/**
 * Why cleanup leaves a stored document: "" when it holds its revision's content and may go, null when it is gone, or
 * the problem that keeps it.
 */
async function documentProblem(file, revision) {
  let text;
  try {
    text = await readPlanFile(file, { plainText: true });
  } catch (error) {
    return planFileProblem(error);
  }
  if (text === null) return null;
  return sha256Hex(text) === revision ? "" : "it no longer matches its saved content, so cleanup leaves it";
}

/** Removes `retired`, then gives `skipped` with each file it could not remove, in path order. */
async function removeDocuments(retired, skipped) {
  for (const file of retired) {
    try {
      await rm(file);
    } catch (error) {
      skipped.push({ path: file, problem: `cleanup could not remove it (${error.code || error.message})` });
    }
  }
  return skipped.sort((a, b) => a.path.localeCompare(b.path));
}

/**
 * Sweeps both document folders of the plans folder `directory`: every document none of `records` (the current plan and
 * every archived one) references is retired.
 * @returns {Promise<{ path: string, problem: string }[]>} the plan files cleanup skipped
 */
async function retireUnreferenced(directory, records, documentPath) {
  const retained = {
    plan: new Set(records.map(record => record.revision)),
    progress: new Set(records.map(record => record.progressRevision).filter(Boolean))
  };
  const retired = [];
  const skipped = [];
  for (const kind of ["plan", "progress"]) {
    const folder = path.join(directory, kind);
    let names;
    try {
      if (!(await lstat(folder)).isDirectory()) throw planError("Plan documents must not be stored through a link.", "vibe64_work_plan_documents_link");
      names = await readdir(folder);
    } catch (error) {
      if (error.code === "ENOENT") continue;
      throw planFileError(folder, error);
    }
    for (const name of names) {
      if (!/^[a-f0-9]{64}\.md$/u.test(name)) {
        skipped.push({ path: path.join(folder, name), problem: "it is not a plan document, so cleanup leaves it" });
        continue;
      }
      const revision = name.slice(0, 64);
      // A document a plan references stays, unread: the plan's own read vouches for it, so the sweep's cost follows
      // the unreferenced documents, not the history.
      if (retained[kind].has(revision)) continue;
      const file = documentPath(kind, revision);
      const problem = await documentProblem(file, revision);
      if (problem) skipped.push({ path: file, problem });
      else if (problem === "") retired.push(file);
    }
  }
  return removeDocuments(retired, skipped);
}

/**
 * Retires only the documents a change replaced (`replaced`: [kind, revision] pairs), when no archived plan of `history`
 * references them, so its cost follows the change, not the history (25 Dec 2026: each such change read and hashed
 * every document of every archived plan). Whatever else nothing references (a document left by an interrupted change)
 * goes at the next archive or replacement, whose cleanup sweeps both folders (retireUnreferenced).
 * @returns {Promise<{ path: string, problem: string }[]>} the plan files cleanup skipped
 */
async function retireReplaced(replaced, history, documentPath) {
  const referenced = {
    plan: new Set(history.map(record => record.revision)),
    progress: new Set(history.map(record => record.progressRevision).filter(Boolean))
  };
  const retired = [];
  const skipped = [];
  for (const [kind, revision] of replaced) {
    if (referenced[kind].has(revision)) continue;
    const file = documentPath(kind, revision);
    const problem = await documentProblem(file, revision);
    if (problem) skipped.push({ path: file, problem });
    else if (problem === "") retired.push(file);
  }
  return removeDocuments(retired, skipped);
}

export { retireReplaced, retireUnreferenced };
