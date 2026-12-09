// A plan's work is never saved that no check looked at (the owner, 8 Dec 2026). While the session's plan is Checking
// (its final check runs) or Stopped (that check failed, couldn't run or never ran), every save the person didn't choose
// waits: Automatically save changes after any request, plan or not (assistantRoutingPlanFinish.js), and the main chat
// AI's `vibe64-helper session save` (agentSessionSave.js). 9 Dec 2026: a plan's quick check couldn't run, the plan
// stopped with its files unsaved, and the next request's automatic save saved them all. The person's own Save, and a
// save they confirm, stays theirs to choose. Nothing here is a state of its own: it reads the plan's one state record
// (shared/planState.js), as everything that shows the plan does, and the plan's own pass saves its work once it is Done.
import { readPlanState } from "./assistantWorkPlan.js";

const CHECKING = "Automatic save waits: the plan's final check is running. Its work is saved once the check passes.";
const UNCHECKED = "Automatic save waits: the plan's final check hasn't passed.";

/**
 * What carries a stopped plan on, as its card offers it (shared/assistantNextStep.js): Resume after a message paused
 * it, the person's answer at a question, Retry otherwise.
 * @param {{ reason?: string } | undefined} stopped the plan's Stopped record
 */
function stoppedNotice(stopped) {
  if (stopped?.reason === "question") return `${UNCHECKED} Answer the AI's question to carry the plan on.`;
  return `${UNCHECKED} ${stopped?.reason === "message" ? "Resume" : "Retry"} the plan to check and save its work.`;
}

/**
 * Whether saves the person didn't choose wait for the session's plan: its state ("checking" or "stopped") and the chat's
 * notice, or null when they may run. Always the session's Main chat plan, whichever chat asks: automatic save saves
 * the whole session.
 * @param {{ runtime: { store: { paths: (sessionId: string) => object } }, session: { sessionId: string } }} context
 * @returns {Promise<{ state: "checking" | "stopped", notice: string } | null>}
 */
async function automaticSaveWait({ runtime, session }) {
  const planState = await readPlanState({ runtime, session: { sessionId: session.sessionId } });
  if (planState?.state === "checking") return { state: "checking", notice: CHECKING };
  if (planState?.state === "stopped") return { state: "stopped", notice: stoppedNotice(planState.stopped) };
  return null;
}

export { automaticSaveWait };
