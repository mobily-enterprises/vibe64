// A plan's work is never saved that no check looked at (the owner, 8 Dec 2026). While a plan in the session is Checking
// (its final check runs), Waiting for you (on, but it can't go on by itself) or Paused (the person turned it off) before
// its final check passed, every save the person didn't choose waits: Automatically save changes after any request, plan
// or not (assistantRoutingPlanFinish.js), and the main chat AI's `vibe64-helper session save` (agentSessionSave.js).
// 9 Dec 2026: a plan's quick check couldn't run, the plan stopped with its files unsaved, and the next request's
// automatic save saved them all. 15 Dec 2026: a plan is on until the person pauses it, so the saves that waited while it
// was Stopped wait while it is Waiting or Paused, and the notice says what carries it on: the person's next message, or
// Resume. The plans read are Main chat's and each open temporary chat's, whose work is in the same source that Save
// saves. The person's own Save, and a save they confirm, stays theirs to choose. Nothing here is a state of its own: it
// reads each plan's one record (shared/planState.js planRunState), as everything that shows a plan does, and a plan's own
// pass archives it, which ends the wait. 22 Dec 2026: while the session's Master pass request ran, every save the
// person didn't choose waited too, since its passes keep commit ids a save would rewrite. 26 Dec 2026 (passes come out
// of plans): a pass request runs no plan, and that hold is a pass run's: while Genesis's status shows a run open in the
// session (masterPassRecord.js createSessionPassRunOpen, whose `autoSave` says whether Main chat saves automatically),
// every save the person didn't choose waits; each pass's own save runs once Genesis has closed its run
// (assistantRoutingPlanFinish.js finishPass).
import { normalizeText } from "@jskit-ai/kernel/shared/support/normalize";
import { readPlanState } from "./assistantWorkPlan.js";
import { createSessionPassRunOpen, sessionPassRunOpen } from "./masterPassRecord.js";
import { planRunState } from "../shared/planState.js";

/** The plan's run states (planRunState) that hold saves the person didn't choose. */
const HOLDING_STATES = Object.freeze(["checking", "waiting", "paused"]);
const SAVED_AFTER_CHECK = "its work is saved once its final check passes.";
/** An open pass run's hold, by whether its finish saves its work: Main chat's Automatically save changes switch. */
const passRunWait = ({ title, autoSave }) => ({
  state: "pass-run",
  plan: `${title}'s open run`,
  notice: autoSave
    ? `Automatic save waits: ${title}'s run is open. Vibe64 saves its work once, when it finishes.`
    : `Automatic save waits: ${title}'s run is open. Automatically save changes is off, so nothing saves its work when ` +
      "it finishes: choose Save once it finishes."
});

/**
 * Main chat's notice, by its plan's run state: what the plan is doing and what carries it on, in the plan's own words
 * (shared/planState.js): Waiting for you, or Waiting for something outside the chat, is carried on by the person's next
 * message, a paused plan by Resume.
 * @param {"checking" | "waiting" | "paused"} state the plan's run state
 * @param {{ waiting?: { kind: string, why: string } }} record the plan's record
 */
function mainNotice(state, record) {
  if (state === "checking") return "Automatic save waits: the plan's final check is running. Its work is saved once the check passes.";
  if (state === "paused") return "Automatic save waits: the plan is paused before its final check passed. Resume carries it on.";
  const waitsFor = record.waiting?.kind === "outside" ? record.waiting.why : `you: ${record.waiting?.why}`;
  return `Automatic save waits: the plan is waiting for ${waitsFor}. Your next message carries it on; ${SAVED_AFTER_CHECK}`;
}

/** What a temporary chat's held plan is doing, after `the plan in the chat "<title>"`. */
const CHAT_PLAN_NOW = Object.freeze({
  checking: "is running its final check",
  waiting: "is waiting for you",
  paused: "is paused"
});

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
 * Whether saves the person didn't choose wait for a pass run or a plan in the session: what holds them ("pass-run", or
 * the plan's run state, "checking", "waiting" or "paused"), what it is (`<title>'s open run`, "the plan", Main chat's,
 * or `the plan in the chat "<title>"`) and the chat's notice; null when they may run. A pass run Genesis's status shows
 * open comes first, then Main chat's plan, whichever chat asks: automatic save saves the whole session.
 * @param {{ runtime: { store: object }, session: { sessionId: string, metadata?: Record<string, string> } }} context the
 *   session as its record reads (its metadata names its source and Main chat's switch)
 * @param {{ passRun?: { stateDir: Function, status: Function } }} [options] the routing's pass runs, which say whether a
 *   run is open; Genesis's own (genesisPassRun.js) by default
 * @returns {Promise<{ state: "checking" | "waiting" | "paused" | "pass-run", plan: string, notice: string } | null>}
 */
async function automaticSaveWait({ runtime, session }, { passRun } = {}) {
  const { sessionId } = session;
  const open = await (passRun ? createSessionPassRunOpen({ passRun }) : sessionPassRunOpen)(runtime, session);
  if (open) return passRunWait(open);
  const main = await readPlanState({ runtime, session: { sessionId } });
  const mainState = planRunState(main);
  if (HOLDING_STATES.includes(mainState)) return { state: mainState, plan: "the plan", notice: mainNotice(mainState, main) };
  for (const chat of await openTemporaryChats(runtime.store, sessionId)) {
    const state = planRunState(await readPlanState({ runtime, session: { sessionId }, routingConversationId: chat.conversationId }));
    if (!HOLDING_STATES.includes(state)) continue;
    const plan = `the plan in the chat "${chat.title}"`;
    return { state, plan, notice: `Automatic save waits: ${plan} ${CHAT_PLAN_NOW[state]}. Automatic save runs again once that plan is Done.` };
  }
  return null;
}

export { automaticSaveWait };
