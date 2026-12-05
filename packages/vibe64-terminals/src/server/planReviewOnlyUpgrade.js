import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { listProjectRuntimeRoots } from "@local/vibe64-core/server/projectState";
import { publishStateUpgradeFiles } from "@local/vibe64-core/server/stateUpgradeFiles";
import { createVibe64SessionStore } from "@local/vibe64-runtime/server/sessionStore";
import { sha256Hex } from "@local/vibe64-core/server/sha256Hex";
import { isRecord } from "@jskit-ai/kernel/shared/support/normalize";

// Frozen for this published upgrade.
const MODES = new Set(["custom", "senior", "junior", "auto", "fix"]);
const RETIRED_STEP = "Vibe64 changed how plans finish: a plan has no passes now, and its one automatic step is its Review " +
  "and Deslop once every item is built. Continue starts it when the plan is built; run any other pass from Passes.";
const RETIRED_PASS = "Vibe64 changed how plans finish: a plan's passes no longer run after it. Run a pass from Passes.";
const PASSES_HEADING = /^## Passes\s*$/iu;
const PLAN_LIMIT = 256 * 1024;

/** A chat's saved preferences without the after-plan passes, which no chat has any more. */
function reviewOnlyPreferences(saved) {
  if (!isRecord(saved) || !MODES.has(saved.mode)) throw new Error("Saved chat mode is unsupported. Inspect it before upgrading.");
  if (!Object.hasOwn(saved, "afterPlan") && !Object.hasOwn(saved, "afterPlanDeep")) return saved;
  const { afterPlan: _afterPlan, afterPlanDeep: _afterPlanDeep, ...value } = saved;
  return value;
}

function changedPreferences(raw) {
  if (!raw) return raw;
  let saved;
  try {
    saved = JSON.parse(raw);
  } catch {
    throw new Error("Saved chat mode is unreadable. Inspect it before upgrading.");
  }
  const next = reviewOnlyPreferences(saved);
  return next === saved ? raw : JSON.stringify(next);
}

/**
 * One saved routing request in schema version 8: no pass, Review pass, plan check or after-plan fields. A request a plan
 * reviews (`afterPlan`) becomes `reviewsPlan`. Senior's review of a plan becomes the plan's Review and Deslop
 * (`planReview`). A step that no longer exists (a plan's pass, the plan check, a review prepared with its Review pass)
 * is never sent: a pass ends, and any other waits for the person's Continue, which prepares the step anew.
 */
function reviewOnlyRequest(raw) {
  if (!raw) return raw;
  let previous;
  try {
    previous = JSON.parse(raw);
  } catch {
    throw new Error("Saved routing request is unreadable. Inspect it before upgrading.");
  }
  if (!isRecord(previous)) throw new Error("Saved routing request must be an object.");
  if (previous.schemaVersion === 8) return raw;
  if (previous.schemaVersion !== 7) throw new Error("Saved routing request is unsupported. Finish earlier routing upgrades first.");
  const {
    afterPlan, pass: _pass, reviewPass, passReply: _passReply, planPassNote: _planPassNote, planCheck: _planCheck, ...request
  } = previous;
  const next = { ...request, schemaVersion: 8, reviewsPlan: Boolean(afterPlan) };
  const planReview = previous.stage === "review" && previous.planInvolved === true &&
    (previous.mode === "auto" || previous.planReview === true || previous.reviewReply === true);
  if (planReview) next.planReview = true;
  const unsent = Boolean(previous.followup) && !previous.attemptedMessageId && !["uncertain", "sending"].includes(previous.delivery);
  const retiredFollowup = unsent && (previous.followup.planCheck === true || Boolean(reviewPass) || previous.stage === "pass");
  if (previous.stage === "pass") {
    delete next.followup;
    Object.assign(next, { stage: null, workflow: false, stopped: true, status: "complete", error: RETIRED_PASS });
  } else if (retiredFollowup && previous.status !== "complete") {
    delete next.followup;
    Object.assign(next, { status: "waiting", delivery: "accepted", error: RETIRED_STEP });
  } else if (isRecord(next.followup) && Object.hasOwn(next.followup, "planCheck")) {
    const { planCheck: _check, ...followup } = next.followup;
    next.followup = followup;
  }
  return JSON.stringify(next);
}

/**
 * Each chat's active plan revision this upgrade moves, by conversation id ("" for Main chat): its current record's
 * planRevision before and after (reviewOnlyPlanChanges), from the plan folders' changes the session store hands over.
 * @param {{ conversationId: string, changes: { name: string, original: string | null, text: string | null }[] }[]} planProgress
 * @returns {Map<string, { from: string, to: string }>}
 */
function planRevisionMoves(planProgress) {
  const moves = new Map();
  for (const { conversationId, changes } of planProgress) {
    const current = changes.find(({ name }) => name === "current.json");
    if (!current?.original || !current.text) continue;
    const from = JSON.parse(current.original).planRevision;
    const to = JSON.parse(current.text).planRevision;
    if (from !== to) moves.set(conversationId, { from, to });
  }
  return moves;
}

/** A saved value with every string naming the plan's old revision naming its new one, wherever the request keeps it. */
function movedRevision(value, move) {
  if (value === move.from) return move.to;
  if (Array.isArray(value)) return value.map((entry) => movedRevision(entry, move));
  if (isRecord(value)) return Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, movedRevision(entry, move)]));
  return value;
}

/**
 * A chat's saved request in version 8, naming its plan's new revision when this upgrade gave the plan one, so a step
 * waiting on the plan (Continue's "the retained plan changed" check) still finds the plan it left.
 */
function reviewOnlyRequestAt(raw, move) {
  const next = reviewOnlyRequest(raw);
  if (!move) return next;
  const request = JSON.parse(next);
  const moved = movedRevision(request, move);
  return isDeepStrictEqual(moved, request) ? next : JSON.stringify(moved);
}

const changedValues = (values, move) => ({
  ...(values.assistant_routing ? { assistant_routing: changedPreferences(values.assistant_routing) } : {}),
  ...(values.assistant_routing_request ? { assistant_routing_request: reviewOnlyRequestAt(values.assistant_routing_request, move) } : {})
});

/**
 * Main chat's, its temporary chats' and a renewal successor's saved preferences and routing requests, each chat's
 * request following its active plan's new revision (`planProgress`, the session's plan folders' changes).
 */
function reviewOnlyChanges({ metadata = {}, conversations = [], renewal, planProgress = [] }) {
  const moves = planRevisionMoves(planProgress);
  const result = {
    metadata: changedValues(metadata, moves.get("")),
    conversations: conversations.map((record) => !record.routingMetadata ? record : {
      ...record,
      routingMetadata: { ...record.routingMetadata, ...changedValues(record.routingMetadata, moves.get(record.conversationId)) }
    })
  };
  const successor = renewal?.successor?.assistantRouting;
  if (successor) {
    const assistantRouting = reviewOnlyPreferences(successor);
    if (assistantRouting !== successor) result.renewal = { ...renewal, successor: { ...renewal.successor, assistantRouting } };
  }
  return result;
}

/**
 * A plan's text without its `## Passes` section (its heading to the next `## ` heading or the end, fenced code aside),
 * or the text itself when it has none.
 * @param {string} text
 */
function withoutPassesSection(text) {
  const lines = text.split("\n");
  let fence = "";
  let inPasses = false;
  const kept = [];
  for (const line of lines) {
    const marker = /^\s*(`{3,}|~{3,})/u.exec(line)?.[1];
    if (marker) {
      if (!fence) fence = marker;
      else if (marker[0] === fence[0] && marker.length >= fence.length) fence = "";
    } else if (!fence && /^## /u.test(line)) {
      inPasses = PASSES_HEADING.test(line);
    }
    if (!inPasses) kept.push(line);
  }
  return kept.length === lines.length ? text : `${kept.join("\n").trimEnd()}\n`;
}

/**
 * The current active plan's paired documents without its Passes section: a new plan document and its current record,
 * Progress unchanged. Completed and archived plans stay exactly as they are, as do the old documents (the archive's
 * history keeps them).
 * @param {{ name: string, text: string }[]} files the plan folder's files
 */
function reviewOnlyPlanChanges(files) {
  const saved = new Map(files.map((file) => [file.name, file.text]));
  const current = saved.get("current.json");
  if (!current) return [];
  let record;
  try {
    record = JSON.parse(current);
  } catch {
    throw new Error("The current plan record is unreadable. Inspect it before upgrading.");
  }
  const text = saved.get(`plan/${record?.planRevision}.md`);
  if (typeof text !== "string" || sha256Hex(text) !== record.planRevision) {
    throw new Error("The current plan document is missing or changed. Inspect it before upgrading.");
  }
  if (!/^Status: active\r?$/mu.test(text)) return [];
  const next = withoutPassesSection(text);
  if (next === text) return [];
  if (Buffer.byteLength(next) > PLAN_LIMIT) throw new Error("The current plan is too large. Inspect it before upgrading.");
  const planRevision = sha256Hex(next);
  return [
    ...(saved.has(`plan/${planRevision}.md`) ? [] : [{ name: `plan/${planRevision}.md`, text: next }]),
    { name: "current.json", text: JSON.stringify({ ...record, planRevision }) + "\n" }
  ];
}

/**
 * 20261205: a plan's one automatic step is its Review and Deslop. Saved chat preferences lose their after-plan passes,
 * saved routing requests move to schema version 8, and current active plans lose their Passes section, the chat's
 * request following the plan's new revision. Nothing is replayed.
 */
async function upgradePlanReviewOnly(context) {
  return publishStateUpgradeFiles({
    ...context,
    prepareUpdates: async (temporaryRoot) => {
      const updates = [];
      for (const projectRuntimeRoot of await listProjectRuntimeRoots(context.systemRoot)) {
        const store = createVibe64SessionStore({ projectContextRoot: projectRuntimeRoot, projectRuntimeRoot });
        const staged = await store.prepareAssistantRoutingStateUpgrade({
          temporaryRoot,
          transform: reviewOnlyChanges,
          transformPlanProgress: reviewOnlyPlanChanges
        });
        context.report(
          "info",
          `${path.basename(projectRuntimeRoot)}: ${staged.length} session file change(s) for plans whose one automatic step is their Review and Deslop.`
        );
        updates.push(...staged);
      }
      return updates;
    }
  });
}

const __testables = Object.freeze({ reviewOnlyChanges, reviewOnlyPlanChanges, reviewOnlyRequest, withoutPassesSection });

export { upgradePlanReviewOnly, __testables };
