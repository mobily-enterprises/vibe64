import { manageWorkPlan, readWorkPlan } from "../../packages/vibe64-terminals/src/server/assistantWorkPlan.js";
import { workPlanItems } from "../../packages/vibe64-terminals/src/shared/assistantWorkPlan.js";

// The plan's Review and Deslop records in Progress, under ## Item coverage, what checks each item before it completes
// the plan; Vibe64 refuses completion while an item has no line (manageWorkPlan's complete).

/**
 * Progress with an ## Item coverage section after what it holds: one line for each of the plan's checklist items.
 * @param {string} planText the Plan
 * @param {string | null} [progressText] the Progress it extends
 */
function withItemCoverage(planText, progressText = null) {
  const lines = workPlanItems(planText).items.map(({ item, title }) => `- ${item}: ${title} → its item check`);
  return `${progressText || "# Progress\n"}\n## Item coverage\n${lines.join("\n")}\n`;
}

// The section withItemCoverage writes, as a review writing it again replaces it.
const COVERAGE_SECTION = /\n## Item coverage\n(?:- .*\n)*/u;

/**
 * The plan's Review and Deslop records what checks each item of the current active plan, as it does before completing
 * it, replacing the section an earlier review wrote. A plan that is not active, or whose Progress already covers each
 * item so, is left as it is.
 * @param {object} context the session's plan context
 * @param {string} [role]
 */
async function coverItems(context, role = "review") {
  const plan = await readWorkPlan(context);
  if (plan?.status !== "active") return;
  const progressText = withItemCoverage(plan.text, plan.progressText?.replace(COVERAGE_SECTION, ""));
  if (progressText === plan.progressText) return;
  await manageWorkPlan(context, { operation: "progress-write", progressText,
    expectedRevision: plan.revision, expectedProgressRevision: plan.progressRevision || "" }, role);
}

export { coverItems, withItemCoverage };
