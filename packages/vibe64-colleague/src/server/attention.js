import { conversationObservation, watchUpdate } from "@local/vibe64-core/server/watch-observations";
import { AppError } from "@jskit-ai/kernel/server/runtime";
import { assistantRoutingRequestForDisplay } from "@local/vibe64-runtime/shared/assistantRouting";
import { requestInFlight } from "@local/vibe64-runtime/shared/assistantRequestState";
import { sessionWaitsForPerson } from "@local/vibe64-terminals/shared/assistantWorkPlan";

/**
 * These reads use ordinary actions and their current actor/project authority.
 * Provider records, credentials and session metadata never enter the observation.
 */
async function readWatchedConversation(actions, watch, context) {
  const execute = async (actionId, input) => {
    const result = await actions.execute({ actionId, input, context: { ...context, projectSlug: watch.projectSlug } });
    if (result?.ok === false || result?.readError) {
      throw new AppError(result.statusCode || 409, result.error || "The conversation could not be observed.", {
        code: "vibe64_colleague_conversation_unobservable"
      });
    }
    return result;
  };
  let status, runId, messages, error, route, waits, paused = false;
  if (watch.conversationId) {
    const result = await execute("vibe64.terminals.temporary-conversation.read", {
      sessionId: watch.sessionId,
      conversationId: watch.conversationId,
      messageLimit: 12
    });
    status = result.status || "unknown";
    runId = result.runId || "";
    error = result.error || "";
    messages = result.messages || [];
    route = assistantRoutingRequestForDisplay(result.routingMetadata);
    // A temporary chat waits for the person as Main chat's request does; the read gives no plan record, so a plan of its
    // own that waits or is paused isn't seen here.
    waits = sessionWaitsForPerson({ metadata: result.routingMetadata || {} });
  } else {
    const session = await execute("vibe64.sessions.inspect", { sessionId: watch.sessionId });
    const turn = session.agentSession?.turn;
    route = assistantRoutingRequestForDisplay(session.metadata);
    // Whether the AI works is its engine's turn; Vibe64 at work on the request (sending it, or about to act on what its
    // turn reported) is working too. A request's own state never says the AI works (assistantRequestState.js).
    status = session.status === "archived" ? "archived"
      : turn?.active || requestInFlight(route) ? "working" : turn?.state || "unknown";
    // No AI turn works, but the plan's full test suite runs: the session's work is not finished until its check ends.
    // The host runs it under the plan's own request, which stays working, so only the turn tells an AI at work.
    if (status !== "archived" && session.planChecking === true && !turn?.active) status = "background";
    runId = turn?.id || "";
    error = session.agentSession?.error || turn?.error || route?.error || "";
    // Main chat waits for the person when its request does or its plan, on, waits for them (9 Dec 2026: a plan stopped
    // at its final check, its request ended, read as finished): the session's one rule, with the plan's waiting line.
    // A paused plan waits for nobody: the person's Resume turns it back on (15 Dec 2026).
    waits = sessionWaitsForPerson(session);
    paused = session.planPaused === true;
    const log = await execute("vibe64.sessions.conversation-log.read", { sessionId: watch.sessionId, limit: "3" });
    messages = (log.conversationLog || []).flatMap((item) => item.messages || []);
  }
  return conversationObservation({
    status,
    runId,
    messages,
    error,
    needsUser: waits.needsPerson,
    waitsFor: waits.waitsFor,
    replyDuringWork: watch.condition === "reply" && !watch.assignmentId,
    ...(paused ? { details: { planPaused: true } } : {})
  });
}

export { conversationObservation, readWatchedConversation, watchUpdate };
