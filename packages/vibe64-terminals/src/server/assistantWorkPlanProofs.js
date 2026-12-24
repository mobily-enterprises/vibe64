// What a plan change proves of its checklist items before it is written (manageWorkPlan): an agent's write adds no
// Checked line no run recorded and ticks no item proven (- [x]) without proof, and completion waits for every item proven
// and for Progress's record of what checks each. Split out of assistantWorkPlan.js (24 Dec 2026) as that file passed its
// 1,200-line limit.
import { PLAN_ITEM_COVERAGE } from "@local/vibe64-runtime/shared/assistantFinishing";
import { MANUAL_PROOF_FORM, PLAN_PROOF_HOW, markdownLines, workPlanItemList, workPlanItems } from "../shared/assistantWorkPlan.js";
import { planError } from "./assistantWorkPlanFiles.js";
import { parseDeepRunPlan } from "./deepRunParts.js";

// A refusal names at most this many unproven items, each cut to this many characters.
const UNPROVEN_NAMED = 8;
const UNPROVEN_ITEM_CHARACTERS = 120;
/** An item's title as a refusal names it: cut to UNPROVEN_ITEM_CHARACTERS. */
function cutTitle(title) {
  const characters = Array.from(String(title || "").trim());
  return characters.length > UNPROVEN_ITEM_CHARACTERS
    ? characters.slice(0, UNPROVEN_ITEM_CHARACTERS - 1).join("") + "…"
    : characters.join("");
}

/**
 * Refuses an agent's write that adds or changes a Checked line other than a proof by hand (MANUAL_PROOF_FORM): an item
 * passes its tests only by a run Vibe64 records (vibe64-helper plan check --item N), never by the agent's word. A
 * Checked line already there (from a plan made before Vibe64 ran item checks) may stay or go.
 */
function refuseClaimedChecks(before, after) {
  const earlier = workPlanItems(before).items;
  const claimed = workPlanItems(after).items.find((entry) =>
    entry.checkedBy && !entry.byHand && entry.checkedBy !== earlier[entry.item - 1]?.checkedBy);
  if (!claimed) return;
  throw planError(
    `Item ${claimed.item} gains a Checked line, a pass no run Vibe64 recorded. Run vibe64-helper plan check ` +
      `--item ${claimed.item}: Vibe64 runs the item's named tests and only its record makes the item Built, tests pass. ` +
      `The one Checked line you write is for an item no automated check can cover: "${MANUAL_PROOF_FORM}".`,
    "vibe64_work_plan_check_unrecorded"
  );
}

/**
 * Refuses an agent's write that ticks an item proven (- [x]) without proof (the owner, 9 Dec 2026: only proven, or not
 * provable / otherwise proved, things go to Review and Deslop): an item is proven once Vibe64 recorded its check passing
 * (`passed`, the source the plan's step and view read), or once its Checked line says how it was proven by hand
 * (MANUAL_PROOF_FORM). A deep run's part is proven by its reads (`proven`, gateDeepRunChange). An item already proven
 * before the write (by its title) keeps its tick. Vibe64's own writes skip it.
 * @param {string} before the plan's text before the write ("" for a new plan)
 * @param {string} after the plan's text the write leaves
 * @param {Iterable<number>} passed the items whose recorded check passed, numbered in `after`
 * @param {Iterable<number>} [proven] the items proven another way (a deep run's parts)
 */
function refuseUnprovenTicks(before, after, passed, proven = []) {
  const earlier = new Set(workPlanItems(before).items.filter((entry) => entry.checked).map((entry) => entry.title));
  const ticked = new Set([...passed, ...proven]);
  const unproven = workPlanItems(after).items
    .filter((entry) => entry.checked && !entry.byHand && !ticked.has(entry.item) && !earlier.has(entry.title));
  if (!unproven.length) return;
  const named = workPlanItemList(unproven.slice(0, UNPROVEN_NAMED).map((entry) => ({ item: entry.item, title: cutTitle(entry.title) })));
  const more = unproven.length > UNPROVEN_NAMED ? `, and ${unproven.length - UNPROVEN_NAMED} more` : "";
  throw planError(
    `Not proven, so not ticked - [x]: ${named}${more}. Vibe64 recorded no passing check for ${unproven.length === 1 ? "it" : "them"}, ` +
      `and no Checked line says how ${unproven.length === 1 ? "it was" : "they were"} proven by hand. For each, ${PLAN_PROOF_HOW} ` +
      "Nothing changed.",
    "vibe64_work_plan_tick_unproven",
    { items: unproven.map((entry) => entry.item) }
  );
}

/** Completion's refusal while checklist items are not yet proven: it names each one and its mark. */
function unprovenItemsError(items) {
  const named = items.slice(0, UNPROVEN_NAMED).map((item) => `“${cutTitle(item.text)}” (${item.built ? "built, not yet proven" : "not done yet"})`);
  const more = items.length > named.length ? `, and ${items.length - named.length} more` : "";
  return planError(
    `The plan's Review and Deslop can complete the plan only when every checklist item is proven (- [x]). Not yet proven: ${named.join(", ")}${more}. ` +
      "Full-tick each item once the review proves it, or leave the plan active and record the gaps in Progress.",
    "vibe64_work_plan_items_unproven",
    { count: items.length }
  );
}

// The Review and Deslop's record, in Progress, of what checks each item (PLAN_ITEM_COVERAGE): its ## Item coverage section,
// one `- N:` line per checklist item, N numbered as the Depends on lines number them.
const ITEM_COVERAGE_HEADING = /^##\s+Item coverage\s*$/iu;
const ITEM_COVERAGE_LINE = /^\s*-\s+(\d+):\s*\S/u;

/**
 * Completion's refusal while Progress records nothing that checks an item, naming those items. A deep run's plan has
 * none to give: its parts are proven by the reads Vibe64 records (deepRunCoverage.js).
 * @param {{ text: string, progressText?: string | null }} plan
 */
function refuseUncoveredItems(plan) {
  if (parseDeepRunPlan(plan.text).request) return;
  const covered = new Set();
  let section = false;
  for (const { line, fenced } of markdownLines(plan.progressText || "")) {
    if (fenced) continue;
    if (/^#{1,2}\s/u.test(line)) section = ITEM_COVERAGE_HEADING.test(line);
    const entry = section && ITEM_COVERAGE_LINE.exec(line);
    if (entry) covered.add(Number(entry[1]));
  }
  const items = workPlanItems(plan.text).items.map((entry) => entry.item).filter((item) => !covered.has(item));
  if (!items.length) return;
  throw planError(
    `Progress records no item coverage for ${items.length === 1 ? "item" : "items"} ${items.join(", ")}. Under ## Item coverage ` +
      `in Progress, write one line for every item: ${PLAN_ITEM_COVERAGE}. Fix any part no test or proof checks, then complete the plan again.`,
    "vibe64_work_plan_coverage_missing",
    { items }
  );
}

export { refuseClaimedChecks, refuseUncoveredItems, refuseUnprovenTicks, unprovenItemsError };
