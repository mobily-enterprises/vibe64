import { assistantGoalManagementMessage, assistantGoalObjective, assistantModeLabel } from "@local/vibe64-runtime/shared/assistantRouting";
import { parseIntegrationSetupRequest, vibe64AssistantSelectionLabel } from "@local/vibe64-runtime/shared";
import { learningGuidancePresentation } from "@local/vibe64-training/shared/learning-guidance";
import { conversationAttribution } from "@/lib/vibe64ConversationAttribution.js";
import { thinkingMessagesPresentation } from "@/lib/vibe64ThinkingPresentation.js";
import { turnsWithSteerReplies } from "@/lib/vibe64SteerReplies.js";
import { turnStopFields, turnStopNoticeText } from "@local/vibe64-terminals/shared/turnStopText";

// How the main chat shows one conversation turn: who answered and through which
// mode, project, Learning and Vibe64's own notes (a turn interruption's among them) as system rows, goal commands
// with their objective only, and integration requests parsed for their Configure card.

function presentationMessage(message, turn) {
  if (!message || assistantGoalManagementMessage(message, turn)) return null;
  const prefix = message.role === "user" ? "/goal "
    : ["Goal set: ", "Goal cleared: ", "Goal active: "].find(value => message.text?.startsWith(value));
  if (prefix && message.text?.startsWith(prefix)) {
    const objective = message.text.slice(prefix.length);
    const separator = objective.indexOf("\n\n");
    if (separator !== -1) {
      const display = assistantGoalObjective(objective, { objective: objective.slice(separator + 2) });
      if (display !== objective) return { ...message, text: `${prefix}${display}` };
    }
  }
  const integrationRequest = parseIntegrationSetupRequest(message);
  return integrationRequest ? { ...message, text: integrationRequest.text, integrationRequest } : message;
}

/**
 * A turn interruption's entry, from its turn's metadata (Vibe64TurnInterruption.vue draws it, in red, or as one green
 * line for a planned stop the work carried on through), as the system row every chat shows: what ended the turn and
 * what Vibe64 did.
 * @param {{ system?: object, metadata?: { vibe64TurnInterruption?: object } }} turn
 */
function turnInterruptionPresentation(turn) {
  return turn.metadata?.vibe64TurnInterruption && turn.system
    ? { system: { ...turn.system, turnInterruption: turn.metadata.vibe64TurnInterruption } }
    : {};
}

// A time on the viewer's own clock.
const localClock = at => {
  const date = new Date(at);
  return Number.isNaN(date.getTime()) ? "" : date.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
};

/**
 * A stopped turn's note (a Codex turn's outcome notice), from its fields, on the viewer's own clock: who or what
 * stopped it and when, as the server wrote it in UTC.
 * @param {{ system?: object, metadata?: { vibe64TurnStop?: object } }} turn
 * @param {(at: string) => string} [clock]
 */
function turnStopPresentation(turn, clock = localClock) {
  const stop = turnStopFields(turn.metadata?.vibe64TurnStop);
  return stop && turn.system ? { system: { ...turn.system, text: turnStopNoticeText(stop, clock) } } : {};
}

/**
 * A zap's notice (serviceAgentConversations.js writes it), from its turn's metadata, as the highlighted entry
 * Vibe64ContextZap.vue draws, so the point where the AI's context was reset stands out in the chat.
 * @param {{ system?: object, metadata?: { vibe64ContextZap?: { at: string } } }} turn
 */
function contextZapPresentation(turn) {
  return turn.metadata?.vibe64ContextZap?.at && turn.system
    ? { system: { ...turn.system, contextZap: turn.metadata.vibe64ContextZap } }
    : {};
}

function conversationTurnPresentation(turn) {
  const selection = turn.metadata?.assistantSelection;
  return {
    ...turn,
    ...conversationAttribution(selection, turn.metadata?.assistantRouting),
    ...(!turn.system && turn.metadata?.assistantRouting && selection ? { system: { role: "system", text: `${turn.metadata.assistantRouting.requestedMode === "auto" ? "Auto → " : ""}${assistantModeLabel(turn.metadata.assistantRouting.resolvedMode)} · ${vibe64AssistantSelectionLabel(selection)}` } } : {}),
    user: presentationMessage(turn.user, turn),
    ...(turn.metadata?.projectMessage ? {
      user: null,
      system: { ...(turn.system || turn.user), role: "system", projectMessage: turn.metadata.projectMessage }
    } : {}),
    ...turnInterruptionPresentation(turn),
    ...turnStopPresentation(turn),
    ...contextZapPresentation(turn),
    // A note Vibe64 steered into a working turn, after Save or Update changed the session, the plan check it sends after
    // a turn that changed the source but not the plan, and every message it sends the AI by itself (a plan's next step,
    // its Review and Deslop, "Why couldn't the final check run?"), are Vibe64's own, never the person's bubble.
    ...((turn.metadata?.vibe64Note === true || turn.metadata?.actorId === "app") && turn.user
      ? { user: null, system: { ...turn.user, role: "system" } } : {}),
    // A Learning watch wake is application-origin: show its short status, not the teacher prompt.
    ...(learningGuidancePresentation(turn.user) ? {
      user: null,
      system: { ...turn.user, role: "system", text: learningGuidancePresentation(turn.user).text }
    } : {}),
    assistant: presentationMessage(turn.assistant, turn),
    thinking: turn.thinking?.flatMap((message) => thinkingMessagesPresentation(message, selection)),
    commentary: turn.commentary?.flatMap((message) => thinkingMessagesPresentation(presentationMessage(message, turn), selection)),
    messages: turn.messages?.flatMap((message) => thinkingMessagesPresentation(presentationMessage(message, turn), selection))
  };
}

/**
 * A chat's turns as it shows them: each one's presentation, with the replies to messages the person steered into a
 * running turn shown as the AI's messages linked to them (vibe64SteerReplies.js).
 * @param {object[]} turns
 */
function conversationTurnsPresentation(turns) {
  return turnsWithSteerReplies(turns).map((turn) => conversationTurnPresentation(turn));
}

export {
  localClock,
  contextZapPresentation,
  conversationTurnPresentation,
  conversationTurnsPresentation,
  turnInterruptionPresentation,
  turnStopPresentation
};
