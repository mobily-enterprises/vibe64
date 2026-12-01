import assert from "node:assert/strict";
import { publishPlanFixture, reportOutcome } from "./assistantRouting.js";
import { manageWorkPlan, readWorkPlan } from "../../packages/vibe64-terminals/src/server/assistantWorkPlan.js";

// A plan's way through the real routing service (fixture in assistantRouting.js): Auto's Junior implements it, Senior
// reviews it, and its passes run, each step a turn that reports its outcome and ends as an agent's would.

const request = { messageId: "request-1", message: "Execute the plan", submissionKind: "send" };
/** The end of the request's turn, as the native turn reports it. */
const end = (state, result = "completed") => ({ payload: { agentRun: { active: false, state: result, providerTurnId: state.turnId } } });
/** The turn reports its outcome, its final reply is delivered, and it ends. */
async function finish(f, decision, options = {}) {
  await reportOutcome(f, decision, { involved: true, ...options });
  const state = f.state();
  f.context.runtime.store.readConversationTail = async () => [{ user: { messageId: state.followup?.messageId || state.messageId, text: "Execute the plan" },
    assistant: { text: "Actual final explanation." }, messages: [{ role: "assistant", text: "Actual final explanation." }] }];
  await f.service.afterTurn("session-1", end(state), f.context);
}
const planHistory = async (f) => (await manageWorkPlan(f.context, { operation: "history" }, "user")).history;
const noticeTexts = (f) => [...f.notices.values()].map((turn) => turn.system.text);
// The request a turn sends: its message's last paragraph, after the role's instructions, where Genesis reads it.
const requestOf = (send) => send.input.message.split("\n\n").at(-1);

/** A plan whose one item Junior has built, and whose Passes section lists these items. */
const planWith = (passes) => "Status: active\n# Required-field validation\n\nReject a blank name.\n\n- [~] Required-name validation\n\n" +
  "## Technical details\nAdd the check to src/form.js.\n" + (passes.length ? `\n## Passes\n\n${passes.map((item) => `- [ ] ${item}`).join("\n")}\n` : "");

/** Writes the plan as role does, changing only the text. */
async function writePlan(f, text, role = "review", options = {}) {
  const plan = await readWorkPlan(f.context);
  return manageWorkPlan(f.context, { operation: "write", text, expectedRevision: plan.revision, expectedProgressRevision: plan.progressRevision || "" },
    role, options);
}
/**
 * The turn that committed the plan's work brings its plan up to date: the plan already shows the item built, so its AI
 * records that it checked the plan. Without it, Vibe64's plan check would follow the turn.
 */
async function planChecked(f, role = "junior") {
  const plan = await readWorkPlan(f.context);
  return manageWorkPlan(f.context, { operation: "checked", expectedRevision: plan.revision, expectedProgressRevision: plan.progressRevision || "" }, role);
}
/** Senior's review full-ticks the plan's own item. */
const tickItems = async (f, role = "review") => writePlan(f, (await readWorkPlan(f.context)).text.replace("- [~] Required-name", "- [x] Required-name"), role);
/** Senior's review that runs the plan's Review pass ticks its Passes item too. */
async function tickReview(f) {
  const { item } = f.state().reviewPass;
  return writePlan(f, (await readWorkPlan(f.context)).text.replace(`- [ ] ${item}`, `- [x] ${item}`));
}
/** The running pass ticks its own Passes item, the only Plan change it may make. */
async function tickPass(f) {
  const { item } = f.state().pass;
  return writePlan(f, (await readWorkPlan(f.context)).text.replace(`- [ ] ${item}`, `- [x] ${item}`), "pass", { passItem: item });
}
/** The running pass is Done: its item ticked, complete reported, its turn ended. */
async function passDone(f) {
  await tickPass(f);
  await finish(f, "complete");
}

/** Auto's work on the plan: Router sends it to Junior, who implements it and hands off to Senior's review. */
async function implement(f, passes) {
  await publishPlanFixture(f.context, planWith(passes));
  await f.service.send("session-1", request, f.context);
  assert.equal(f.sends[0].selection.modelId, f.assignments.junior.modelId);
  if (f.source) {
    await f.source.commit("Required-name validation");
    await planChecked(f);
  }
  await finish(f, "handoff");
  assert.equal(f.state().stage, "review");
}

/**
 * Auto's work on the plan, then Senior's review in its own turn: it ticks the plan's item, and the
 * Review item when it runs that pass, and reports complete, so the plan moves on to its other passes.
 */
async function implementAndReview(f, passes) {
  await implement(f, passes);
  await tickItems(f);
  if (f.state().reviewPass) await tickReview(f);
  await finish(f, "complete");
}

export {
  end,
  finish,
  implement,
  implementAndReview,
  noticeTexts,
  passDone,
  planChecked,
  planHistory,
  planWith,
  request,
  requestOf,
  tickItems,
  tickPass,
  tickReview,
  writePlan
};
