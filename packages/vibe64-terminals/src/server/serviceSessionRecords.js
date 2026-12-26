import { vibe64AgentRunStateIsActive } from "@local/vibe64-runtime/server/sessionStore";
import { assistantRoutingRequestFromMetadata } from "@local/vibe64-runtime/shared/assistantRouting";
import { requestInFlight } from "@local/vibe64-runtime/shared/assistantRequestState";
import { sessionPassRunOpen, sessionPassUnproven } from "./masterPassRecord.js";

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

function sessionRecordId(session) {
  return String(session?.sessionId || "").trim();
}

export {
  sessionAssistantWorking,
  sessionHasActiveAgentRun,
  // The session's open pass run, which holds the AI's Save and Update (masterPassRecord.js).
  sessionPassRunOpen,
  // The open pass run's findings not yet proven or dismissed, which hold every Save (masterPassRecord.js).
  sessionPassUnproven,
  sessionRecordId
};
