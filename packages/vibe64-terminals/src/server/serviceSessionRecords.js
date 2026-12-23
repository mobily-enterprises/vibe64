import { vibe64AgentRunStateIsActive } from "@local/vibe64-runtime/server/sessionStore";
import { assistantRoutingRequestFromMetadata } from "@local/vibe64-runtime/shared/assistantRouting";
import { requestInFlight } from "@local/vibe64-runtime/shared/assistantRequestState";
import { runningMasterPass, temporaryChatRunsMasterPass } from "./masterPassRecord.js";

function agentRunIsActive(run = {}) {
  // Codex acknowledges Resume before its scheduler starts the next turn.
  if (run.providerGoalStatus === "active" && run.providerGoalThreadId &&
      run.providerGoalThreadId === run.providerThreadId) {
    return true;
  }
  if (run.active === true) {
    return true;
  }
  try {
    return vibe64AgentRunStateIsActive(run.state);
  } catch {
    return false;
  }
}

function sessionHasActiveAgentRun(session = {}) {
  return (Array.isArray(session.agentRuns) ? session.agentRuns : []).some(agentRunIsActive);
}

/**
 * Whether the session's main-chat AI is at work, as its chat shows: a turn runs (its engine's record), or Vibe64 is at
 * work on its request (assistantRequestState.js requestInFlight: being routed or sent, or a reported step, such as
 * Auto's review, about to start). A delivery still being checked, a stopped request's helper still being cleaned up, a
 * plain reply whose turn has ended, or a turn that ended without saying where it got is not the AI at work.
 * @param {{ agentRuns?: object[], metadata?: Record<string, string> }} session
 */
function sessionAssistantWorking(session = {}) {
  return sessionHasActiveAgentRun(session) || requestInFlight(assistantRoutingRequestFromMetadata(session.metadata));
}

/**
 * Whether a Master pass is still going on in the session, from its records as they stand: Main chat's routing request
 * (the session's metadata) or a temporary chat's (its own record).
 * @param {{ store: object }} runtime
 * @param {{ sessionId: string, metadata?: Record<string, string> }} session
 */
async function sessionMasterPassRunning(runtime, session) {
  return runningMasterPass(assistantRoutingRequestFromMetadata(session.metadata)) ||
    temporaryChatRunsMasterPass(runtime.store, session.sessionId);
}

function sessionRecordId(session) {
  return String(session?.sessionId || "").trim();
}

export {
  sessionAssistantWorking,
  sessionHasActiveAgentRun,
  sessionMasterPassRunning,
  sessionRecordId
};
