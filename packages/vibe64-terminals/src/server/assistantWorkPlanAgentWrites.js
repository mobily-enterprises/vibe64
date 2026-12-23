// What the agent's plan command proves before it changes a plan (manageWorkPlan's `agent` option): that a readThrough it
// gives is the current pair's, that a Progress written without one keeps every ## heading, and that Progress's Leftovers
// hold no fixable work. The paired revisions guard a write without readThrough (23 Dec 2026: a 225 KB plan took 377 page
// reads before every tick).
import { sha256Hex } from "@local/vibe64-core/server/sha256Hex";
import { planError } from "./assistantWorkPlanFiles.js";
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

export { readThroughOf, refuseUnprovenAgentWrite };
