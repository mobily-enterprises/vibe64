// What the agent's plan command proves before it changes a plan (manageWorkPlan's `agent` option): that a readThrough it
// gives is the current pair's, that a Plan or Progress written without one keeps every line past a read's first page
// and every ## heading of Progress, and that Progress's Leftovers hold no fixable work. The paired revisions guard a
// write without readThrough (23 Dec 2026: a 225 KB plan took 377 page reads before every tick).
import { sha256Hex } from "@local/vibe64-core/server/sha256Hex";
import { workPlanScopeLines } from "../shared/assistantWorkPlan.js";
import { PAGE_LIMIT, planError } from "./assistantWorkPlanFiles.js";
import { fixableLeftoversRefusal } from "./planLeftovers.js";

// What only a read's last page, or a write's answer, gives: proof that Plan and Progress were read through to the end.
const readThroughOf = (plan) => sha256Hex("vibe64-plan-read-through-v1\0" + plan.artifactRevision);

/** A Progress's ## headings, each once, as written. @param {unknown} text */
const progressHeadings = (text) => [...new Set(String(text || "").match(/^## .*\S/gmu) || [])];

/**
 * Refuses an agent's write or progress-write whose readThrough, when given, is not the current pair's, a progress-write
 * without readThrough that drops a ## heading of the current Progress, and a progress-write (or a complete, for the
 * current Progress) whose Leftovers hold a failing or flaky test. Vibe64's own writes skip it.
 * @param {string} operation
 * @param {{ progressText?: string, readThrough?: string }} input
 * @param {object | null} current the current plan, or null
 */
function refuseUnprovenAgentWrite(operation, input, current) {
  if (current && ["write", "progress-write"].includes(operation) && input.readThrough !== undefined &&
      input.readThrough !== readThroughOf(current)) {
    const fix = "read Plan and Progress again (vibe64-helper plan read --all), then write from them, or leave readThrough out. Nothing changed.";
    const replaced = operation === "write" ? "Plan" : "Progress";
    throw planError(
      `plan ${operation} replaces the whole ${replaced}, and its readThrough is not the current one's (the read's last page or your last write's answer): ${fix}`,
      "vibe64_work_plan_read_through_required"
    );
  }
  // A Progress built from one page alone drops what the later pages held: without a readThrough, a new Progress must keep
  // every ## heading the current one has (the plan's review, 23 Dec 2026: a big plan's first page holds no Progress at all).
  if (current && operation === "progress-write" && input.readThrough === undefined) {
    const kept = new Set(progressHeadings(input.progressText));
    const dropped = progressHeadings(current.progressText).filter((heading) => !kept.has(heading));
    if (dropped.length) {
      throw planError(
        `plan progress-write replaces the whole Progress, and this one drops ${dropped.map((heading) => `“${heading}”`).join(", ")}, ` +
          "which the current Progress has. Read the whole Plan and Progress with vibe64-helper plan read --all and write from its " +
          "progressFile; to drop a heading on purpose, give the readThrough that read answers. Nothing changed.",
        "vibe64_work_plan_progress_heading_dropped"
      );
    }
  }
  const leftovers = ["progress-write", "complete"].includes(operation) &&
    fixableLeftoversRefusal(operation === "complete" ? current?.progressText : input.progressText);
  if (leftovers) throw planError(leftovers, "vibe64_work_plan_leftover_fixable");
}

/** How many of the dropped lines a refusal quotes, and how much of each. */
const DROPPED_SHOWN = 3;
const DROPPED_LINE_SHOWN = 100;

/**
 * Refuses an agent's write or progress-write without readThrough that drops a line of the current Plan or Progress
 * which does not end within a read's first page (PAGE_LIMIT characters of the pair, Plan first, or less where the plan
 * command printed less of this document at its revision: `printed`): only a read that went on, and so has a
 * readThrough, can have seen it. The Master pass review (23 Dec 2026) found a Plan over 20 KB written back from page 1
 * lost its later items and Technical details, and a Progress whose ## Review crossed page 1's end lost that section's
 * tail though every heading stayed; a Review's reread (23 Dec 2026) found the printed page 1 of a big plan
 * ends sooner, so the lines between its end and PAGE_LIMIT went unguarded. A Plan's lines compare as workPlanScope's
 * do, so a tick, State or Checked line changes anywhere; a line the pair repeats counts once for each time the write
 * has it fewer times. A write that keeps every such line goes through as before.
 * @param {string} operation
 * @param {{ readThrough?: string }} input
 * @param {object | null} current the current plan, or null
 * @param {string} written the whole Plan (as it will be saved) or Progress the write leaves
 * @param {{ plan?: { revision: string, seen: number }, progress?: { revision: string, seen: number } } | null} [printed]
 *   the plan command's shorter printed first pages (recordPrintedFirstPage in assistantWorkPlan.js)
 */
function refuseUnreadLinesDropped(operation, input, current, written, printed = null) {
  if (!current || input.readThrough !== undefined || !["write", "progress-write"].includes(operation)) return;
  const plan = operation === "write";
  const text = String((plan ? current.text : current.progressText) || "");
  // Each line as it is, for where it ends, and as it compares: without the "\r" of a CRLF ending.
  const raw = text.split("\n");
  const compared = plan ? workPlanScopeLines(text) : raw.map((line) => line.replace(/\r$/u, ""));
  const count = (lines) => lines.reduce((counts, line) => line?.trim() ? counts.set(line, (counts.get(line) || 0) + 1) : counts, new Map());
  // What the write has fewer of than the current document: each is dropped, a later page's occurrences first.
  const missing = count(compared);
  for (const [line, times] of count(plan ? workPlanScopeLines(written) : String(written).split(/\r?\n/u))) {
    if (missing.has(line)) missing.set(line, missing.get(line) - times);
  }
  // How many of the document's characters a first page holds: the pair's first PAGE_LIMIT, or what the plan command
  // printed of this document at its revision, when that is less.
  const planCharacters = Array.from(String(current.text || "")).length;
  const pageHolds = plan ? PAGE_LIMIT : Math.max(0, PAGE_LIMIT - planCharacters);
  const shorter = printed?.[plan ? "plan" : "progress"];
  const atRevision = shorter?.revision === (plan ? current.revision : current.progressRevision || "");
  const seen = atRevision ? Math.min(pageHolds, shorter.seen) : pageHolds;
  const dropped = [];
  let offset = 0;
  raw.forEach((line, index) => {
    const end = offset + Array.from(line).length;
    offset = end + 1;
    const key = compared[index];
    if (end <= seen || !key?.trim() || !(missing.get(key) > 0)) return;
    missing.set(key, missing.get(key) - 1);
    dropped.push(line.trim());
  });
  if (!dropped.length) return;
  const shown = [...new Set(dropped)].slice(0, DROPPED_SHOWN).map((line) =>
    `“${line.length > DROPPED_LINE_SHOWN ? `${line.slice(0, DROPPED_LINE_SHOWN)}…` : line}”`);
  const document = plan ? "Plan" : "Progress";
  throw planError(
    `plan ${operation} replaces the whole ${document}, and this one drops ${dropped.length} line${dropped.length === 1 ? "" : "s"} ` +
      `that only a later page of a read holds (past its first ${plan ? seen : planCharacters + seen} characters), among them ${shown.join(", ")}: ` +
      `read the rest first (vibe64-helper plan read --all) and write the ${document} from all of it; to drop them on purpose, ` +
      "give the readThrough that read answers. Nothing changed.",
    "vibe64_work_plan_unread_dropped"
  );
}

export { readThroughOf, refuseUnprovenAgentWrite, refuseUnreadLinesDropped };
