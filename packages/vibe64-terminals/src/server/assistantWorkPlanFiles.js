// A plan's files on disk: reading one safely (no links, bounded size) and naming any Vibe64 cannot use, with what is
// wrong and what to do, so one such file never stops the plan.
import { constants } from "node:fs";
import { lstat, mkdir, open } from "node:fs/promises";
import path from "node:path";
import { AppError } from "@jskit-ai/kernel/server/runtime";
import { parseWorkPlanLines } from "../shared/assistantWorkPlan.js";
import { writeFileAtomic } from "@local/vibe64-core/server/atomicFile";
import { sha256Hex } from "@local/vibe64-core/server/sha256Hex";

const PLAN_LIMIT = 256 * 1024;
// A read's page when it names no limit, in characters: printed as JSON with its escapes and the answer's other fields
// (a first page's current.step names every ready and waiting item), it stays under the 30,000 characters Claude shows
// of a command's output, with about 9 KB to spare (23 Dec 2026: a 32 KB page printed about 34,000, a 24 KB one about
// 29,000, and 16000 a page took a 225 KB plan's agent 15 reads). A read with all: true reads it whole.
const PAGE_LIMIT = 20 * 1024;
const INVALID_FILE = "The plan must be a regular Markdown file smaller than 256 KiB.";

function planError(message, code, params) {
  return new AppError(409, message, { code, params });
}

// What is wrong with a plan file Vibe64 cannot use, in a few words: its permissions, or the plan refusal's own message.
function planFileProblem(error) {
  if (error?.params?.problem) return error.params.problem;
  if (["EACCES", "EPERM"].includes(error?.code)) {
    return "Vibe64 is not allowed to read it: it belongs to another account or its permissions changed";
  }
  if (error instanceof AppError) return error.message;
  return `Vibe64 could not read it (${error?.code || error?.message || "unknown error"})`;
}

/**
 * The refusal for a plan file the plan cannot do without (the current plan's record or documents): the file,
 * what is wrong with it and what to do. A plan refusal of its own keeps its code and message and gains the file.
 * @param {string} file
 * @param {Error} error
 */
function planFileError(file, error) {
  if (error instanceof AppError && error.params?.path) return error;
  const problem = planFileProblem(error);
  if (error instanceof AppError) {
    return planError(`${error.message} The file is ${file}.`, error.code, { ...error.params, path: file, problem });
  }
  const permission = ["EACCES", "EPERM"].includes(error?.code);
  return planError(
    `${problem}, so Vibe64 cannot use the plan file ${file}. ` + (permission
      ? "Give that file back to the account Vibe64 runs as (its owner and permissions), then run the plan command again."
      : "Check the disk and that file, then run the plan command again."),
    "vibe64_work_plan_file_unreadable",
    { path: file, problem }
  );
}

// One sentence naming each plan file a read or cleanup skipped and what was skipped, for the AI and the person.
function planFileWarning(problems) {
  if (!problems.length) return "";
  const named = problems.map(({ path: file, problem }) => `${file} (${problem})`).join("; ");
  return `Vibe64 skipped ${problems.length === 1 ? "a plan file" : `${problems.length} plan files`} it cannot use: ${named}. ` +
    "The current plan and the rest of Plan history still work; an archived plan in such a file is not listed, and " +
    "nothing it may still need is cleaned up. To bring it back, give the file back to the account Vibe64 runs as, " +
    "or restore it from a backup.";
}

function withPlanFileProblems(result, problems) {
  return problems.length ? { ...result, planFileProblems: problems, warning: planFileWarning(problems) } : result;
}

async function readPlanFile(file, options = {}) {
  const { plainText = false, limit = PLAN_LIMIT } = options;
  let handle;
  try {
    if (!(await lstat(path.dirname(file))).isDirectory()) throw planError("The plan directory must not be a link.", "vibe64_work_plan_directory_link");
    handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const info = await handle.stat();
    if (!info.isFile() || info.size > limit) throw planError(INVALID_FILE, "vibe64_work_plan_file_invalid");
    const text = await handle.readFile("utf8");
    if (Buffer.byteLength(text) > limit) throw planError("The plan is too large.", "vibe64_work_plan_too_large");
    if (plainText) return text;
    const status = /^Status: (active|completed)\r?$/mu.exec(text)?.[1];
    if (!status) throw planError("This plan needs the stopped-service state upgrade before it can be used.", "vibe64_work_plan_upgrade_required");
    const items = parseWorkPlanLines(text).filter((item) => item.checked !== undefined);
    return {
      text,
      status,
      revision: sha256Hex(text),
      title: planTitle(text),
      // Built counts built and proven items ([~] or [x]); checked counts proven ones ([x]).
      built: items.filter((item) => item.built).length,
      checked: items.filter((item) => item.checked).length,
      total: items.length
    };
  } catch (error) {
    if (error.code === "ENOENT") return null;
    // A link in a plan file's place (O_NOFOLLOW's ELOOP) is not a regular file.
    if (error.code === "ELOOP") throw planFileError(file, planError(INVALID_FILE, "vibe64_work_plan_file_invalid"));
    throw planFileError(file, error);
  } finally {
    await handle?.close();
  }
}

/** Writes a plan file atomically, owner-only, in its folder (made when missing, never through a link). */
async function writePlan(file, text) {
  const directory = path.dirname(file);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  if (!(await lstat(directory)).isDirectory()) throw planError("The plan directory must not be a link.", "vibe64_work_plan_directory_link");
  await writeFileAtomic(file, text, { fileMode: 0o600 });
}

/**
 * A plan's text as a plan keeps it, without its Status line: a Markdown title and at least one checklist item, small
 * enough to become the current plan. `plan new` and `write` read a plan with it, and so does the plan queue, so a
 * queued plan can always become current.
 * @param {string} text
 * @returns {string} the plan's body, trimmed
 */
function planBody(text) {
  const body = String(text).replace(/^Status: .*\r?\n?/gmu, "").trim();
  if (!/^# .+/mu.test(body) || !parseWorkPlanLines(body).some((item) => item.checked !== undefined)) {
    throw planError("A plan needs a title and Markdown checklists (- [ ] item). No other fixed structure is required.", "vibe64_work_plan_structure_invalid");
  }
  if (Buffer.byteLength("Status: active\n" + body + "\n") > PLAN_LIMIT) throw planError("The plan is too large.", "vibe64_work_plan_too_large");
  return body;
}

/** A plan's title, its first Markdown heading. */
function planTitle(text) {
  return /^# (.+)$/mu.exec(text)?.[1]?.trim() || "Untitled plan";
}

export {
  PAGE_LIMIT, PLAN_LIMIT, planBody, planError, planFileError, planFileProblem, planFileWarning, planTitle, readPlanFile,
  withPlanFileProblems, writePlan
};
