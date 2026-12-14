// A plan's work is never saved that no check looked at (the owner, 8 Dec 2026). While a plan in the session is Checking
// (its final check runs) or Stopped (that check failed, couldn't run or never ran), every save the person didn't choose
// waits: Automatically save changes after any request, plan or not (assistantRoutingPlanFinish.js), and the main chat
// AI's `vibe64-helper session save` (agentSessionSave.js). 9 Dec 2026: a plan's quick check couldn't run, the plan
// stopped with its files unsaved, and the next request's automatic save saved them all. The plans read are Main chat's
// and each open temporary chat's, whose work is in the same source that Save saves. The person's own Save, and a save
// they confirm, stays theirs to choose. Nothing here is a state of its own: it reads each plan's one state record
// (shared/planState.js), as everything that shows a plan does, and a plan's own pass archives it, which ends the wait.
import { normalizeText } from "@jskit-ai/kernel/shared/support/normalize";
import { readPlanState } from "./assistantWorkPlan.js";

const HOLDING_STATES = Object.freeze(["checking", "stopped"]);
const CHECKING = "Automatic save waits: the plan's final check is running. Its work is saved once the check passes.";
const UNCHECKED = "Automatic save waits: the plan's final check hasn't passed.";

/**
 * What carries Main chat's stopped plan on, as its card says (shared/assistantNextStep.js): the next message where its
 * AI waits for something outside the chat (planWaitStop), Resume after a message paused it, Retry otherwise.
 * @param {{ reason?: string, summary?: string } | undefined} stopped the plan's Stopped record
 */
function stoppedNotice(stopped) {
  if (stopped?.reason === "wait") return `${UNCHECKED} The plan is waiting for ${stopped.summary}: the next message carries it on.`;
  return `${UNCHECKED} ${stopped?.reason === "message" ? "Resume" : "Retry"} the plan to check and save its work.`;
}

/**
 * The session's open temporary chats, each with the name its tab shows: closing chats are leaving, and AI tasks are no
 * temporary chats.
 * @param {{ listSessionConversations: (sessionId: string) => Promise<object[]> }} store
 * @param {string} sessionId
 */
async function openTemporaryChats(store, sessionId) {
  const name = (record) => normalizeText(record.title) || (Number.isInteger(record.number) ? `Temporary ${record.number}` : "Temporary");
  return (await store.listSessionConversations(sessionId))
    .filter((record) => !record.task && record.state !== "closing" && record.conversationId)
    .map((record) => ({ conversationId: record.conversationId, title: name(record) }));
}

/**
 * Whether saves the person didn't choose wait for a plan in the session: its state ("checking" or "stopped"), which
 * plan ("the plan", Main chat's, or `the plan in the chat "<title>"`) and the chat's notice; null when they may run.
 * Main chat's plan comes first, whichever chat asks: automatic save saves the whole session.
 * @param {{ runtime: { store: object }, session: { sessionId: string } }} context
 * @returns {Promise<{ state: "checking" | "stopped", plan: string, notice: string } | null>}
 */
async function automaticSaveWait({ runtime, session }) {
  const { sessionId } = session;
  const main = await readPlanState({ runtime, session: { sessionId } });
  if (main?.state === "checking") return { state: "checking", plan: "the plan", notice: CHECKING };
  if (main?.state === "stopped") return { state: "stopped", plan: "the plan", notice: stoppedNotice(main.stopped) };
  for (const chat of await openTemporaryChats(runtime.store, sessionId)) {
    const { state } = await readPlanState({ runtime, session: { sessionId }, routingConversationId: chat.conversationId }) || {};
    if (!HOLDING_STATES.includes(state)) continue;
    const plan = `the plan in the chat "${chat.title}"`;
    const now = state === "checking" ? "is running its final check" : "stopped before its final check passed";
    return { state, plan, notice: `Automatic save waits: ${plan} ${now}. Automatic save runs again once that plan is Done.` };
  }
  return null;
}

export { automaticSaveWait };
