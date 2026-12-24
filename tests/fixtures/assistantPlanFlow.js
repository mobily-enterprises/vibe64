import assert from "node:assert/strict";
import { publishPlanFixture, reportOutcome } from "./assistantRouting.js";
import { manageWorkPlan, readWorkPlan } from "../../packages/vibe64-terminals/src/server/assistantWorkPlan.js";
import { coverItems } from "./planItemCoverage.js";

// A plan's way through the real routing service (fixture in assistantRouting.js): Auto's Junior implements it, proves
// it, reports it finished, and the plan's Review and Deslop completes it, each step a turn that reports its outcome and
// ends as an agent's would.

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
/** A message the person sends. */
const message = (messageId, text, extra = {}) => ({ messageId, message: text, submissionKind: "send", ...extra });
/** What Router reads of the chat: the agreed rule it checks for (the fixture's own conversation). */
const ROUTER_TAIL = async () => [{ user: { text: "Please propose validation." }, messages: [{ role: "assistant", text: "Add the agreed required-field rule." }] }];
/**
 * Waits for what the routing does after its lock (the part it records, a run it may start), and fails naming it if
 * that has not happened within `ms`: never an unbounded wait, and never a pass that falls through to a later assertion.
 */
async function until(condition, what, { ms = 5000 } = {}) {
  const deadline = Date.now() + ms;
  while (!await condition()) {
    if (Date.now() > deadline) assert.fail(`timed out after ${ms} ms waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}
const planHistory = async (f) => (await manageWorkPlan(f.context, { operation: "history" }, "user")).history;
const noticeTexts = (f) => [...f.notices.values()].map((turn) => turn.system.text);
// The request a turn sends: its message's last paragraph, after the role's instructions, where Genesis reads it.
const requestOf = (send) => send.input.message.split("\n\n").at(-1);

/** A plan whose one item Junior has built and proven: only proven items go to Review and Deslop. */
const planWith = () => "Status: active\n# Required-field validation\n\nReject a blank name.\n\n- [x] Required-name validation\n\n" +
  "## Technical details\nAdd the check to src/form.js.\n";

/** Writes the plan as role does, changing only its text, by `edit` of the current text. */
async function writePlan(f, edit, role = "review") {
  const plan = await readWorkPlan(f.context);
  return manageWorkPlan(f.context, { operation: "write", text: edit(plan.text), expectedRevision: plan.revision,
    expectedProgressRevision: plan.progressRevision || "" }, role);
}
/** The plan's Review and Deslop writes the plan's ticks, keeping its proven item full-ticked. */
const tickItems = (f) => writePlan(f, (text) => text.replace("- [~] Required-name", "- [x] Required-name"));
/** The plan's Review and Deslop records what checks each item and completes the plan, as only it may. */
async function completePlan(f, role = "review") {
  if (role === "review") await coverItems(f.context);
  const plan = await readWorkPlan(f.context);
  return manageWorkPlan(f.context, { operation: "complete", expectedRevision: plan.revision, expectedProgressRevision: plan.progressRevision || "" }, role);
}

/**
 * The running turn the person asked in chat to build the plan starts it before any work, as its plan guidance says
 * (`vibe64-helper plan start`): the plan is Building, as Implement plan makes it.
 */
async function startPlan(f) {
  const state = f.state();
  const readNative = f.agent.sessionState;
  f.agent.sessionState = async () => ({ turn: { active: true, id: state.turnId } });
  try {
    return await f.service.startPlan("session-1", { messageId: state.messageId, turnId: state.turnId }, f.context);
  } finally { f.agent.sessionState = readNative; }
}

/**
 * Auto's work on the plan: Router sends it to Junior, who starts it (the person asked in chat), implements it, proves
 * it (only proven items go to Review and Deslop) and reports it finished (handoff).
 */
async function implement(f) {
  await publishPlanFixture(f.context, planWith());
  await f.service.send("session-1", request, f.context);
  assert.equal(f.sends[0].selection.modelId, f.assignments.junior.modelId);
  await startPlan(f);
  if (f.source) await f.source.commit("Required-name validation");
  await finish(f, "handoff");
  assert.deepEqual([f.state().stage, f.state().planReview], ["review", true]);
}

/** Auto's work on the plan, then its Review and Deslop in its own turn: it ticks the item, completes the plan and reports complete. */
async function implementAndReview(f) {
  await implement(f);
  await tickItems(f);
  await completePlan(f);
  await finish(f, "complete");
}

/**
 * A fix of a failed final check (Vibe64's one automatic fix, or the person's message at the failed check), taken to the
 * check again: the fix's turn reports the plan finished, its Review and Deslop completes it, and the final check runs
 * once more.
 */
async function fixedOnce(f) {
  await finish(f, "handoff");
  await completePlan(f);
  await finish(f, "complete");
}

export {
  ROUTER_TAIL,
  completePlan,
  startPlan,
  end,
  finish,
  fixedOnce,
  implement,
  implementAndReview,
  message,
  noticeTexts,
  planHistory,
  planWith,
  request,
  requestOf,
  tickItems,
  until,
  writePlan
};
