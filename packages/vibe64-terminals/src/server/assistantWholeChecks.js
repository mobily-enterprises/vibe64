import {
  assistantAsksWholeChecks,
  assistantWholeChecksDeclinedNotice,
  assistantWholeChecksQuestionNotice
} from "@local/vibe64-runtime/shared/assistantWholeChecks";
import { failure, noticeKey, read } from "./assistantRoutingRequests.js";

/**
 * Routing's side of the question Vibe64 asks once a plan is finished, whether to
 * run the whole-project checks (@local/vibe64-runtime/shared/assistantWholeChecks):
 * the request that finished the plan asks it, the person's No declines it
 * without a turn, and a new message answers it: the Yes runs them, any other
 * message ends it as offered.
 */

/** A Yes or No once nothing asks. */
const wholeChecksNotAsked = () => failure(
  "Vibe64 isn't asking about the whole-project checks now: the question was answered, or a newer message ended it.",
  "vibe64_assistant_routing_whole_checks_not_asked"
);

/**
 * Marks the request that finished `plan` as asking, with the passes its Review and Deslop may record once the run
 * passes (`passes`: the ids planReviewCoverage found covered when the plan finished); its chat note follows the
 * save's, after the lock.
 * @param {object} state
 * @param {{ title?: string } | null} plan
 * @param {string[]} [passes]
 */
function askWholeChecks(state, plan, passes = []) {
  state.wholeChecks = { status: "asked", plan: plan?.title || "", ...(passes.length ? { passes } : {}) };
}

/** The question's chat note, once the finished work's automatic save has noted its result. */
const writeWholeChecksQuestion = (records, context, state) =>
  records.writeNotice(context, state, assistantWholeChecksQuestionNotice(noticeKey(state)));

/**
 * The person's No, sent with the messageId of the request that finished the plan: nothing runs, the question ends,
 * and the chat notes that Vibe64 won't ask again.
 * @returns {Promise<{ ok: true, delivered: false, messageId: string, wholeChecks: "declined" }>}
 */
async function declineWholeChecks(records, context, sessionId, input) {
  const state = await read(context.runtime.store, sessionId);
  if (state?.messageId !== input.messageId || !assistantAsksWholeChecks(state)) throw wholeChecksNotAsked();
  state.wholeChecks = { ...state.wholeChecks, status: "declined" };
  await records.save(context, state);
  await records.writeNotice(context, state, assistantWholeChecksDeclinedNotice(noticeKey(state), { passes: state.wholeChecks.passes }));
  return { ok: true, delivered: false, messageId: input.messageId, wholeChecks: "declined" };
}

/**
 * What a new message does to the question the saved request asks: `runs` when it is the person's Yes
 * (`wholeChecks: "run"`), and the new request's fields, run or, for any other message, offered. A Yes when
 * nothing asks is refused.
 * @param {object | null} saved the saved routing request
 * @param {{ messageId: string, wholeChecks?: "run" }} input
 * @returns {{ runs: boolean, fields: { wholeChecks?: { status: "run" | "offered", plan: string } } }}
 */
function answerWholeChecks(saved, input) {
  const newMessage = saved?.messageId !== input.messageId;
  const asked = newMessage && assistantAsksWholeChecks(saved) ? saved.wholeChecks : null;
  if (input.wholeChecks === "run" && newMessage && !asked) throw wholeChecksNotAsked();
  const runs = Boolean(asked) && input.wholeChecks === "run";
  // Vibe64 records the plan's Review and Deslop once the Yes's run passes; another message's turn records none.
  const passes = runs && asked.passes?.length ? { passes: asked.passes } : {};
  return { runs, fields: asked ? { wholeChecks: { status: runs ? "run" : "offered", plan: asked.plan || "", ...passes } } : {} };
}

export { answerWholeChecks, askWholeChecks, declineWholeChecks, writeWholeChecksQuestion };
