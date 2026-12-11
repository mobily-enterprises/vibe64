// Zap context: the session keeps its chat and source, and its AI's next message starts a fresh native conversation
// that sees one line, this briefing, and none of the earlier chat (the owner, 10 Dec 2026). The server's zap writes it
// as the native replacement's handover (serviceAgentConversations.js) and the history budget recognises it by its
// start (mainConversationBinding.js), so the two always agree.

const ZAP_HANDOVER_PREFIX = "Context was reset at ";

/**
 * The one line a zapped conversation sees.
 * @param {Date} [at] when the context was reset
 */
function zapHandover(at = new Date()) {
  return `${ZAP_HANDOVER_PREFIX}${at.toISOString()}; the chat above is history you can't see.`;
}

/**
 * Whether a replacement's handover is a zap's.
 * @param {unknown} handover
 */
function isZapHandover(handover) {
  return typeof handover === "string" && handover.startsWith(ZAP_HANDOVER_PREFIX);
}

export { ZAP_HANDOVER_PREFIX, isZapHandover, zapHandover };
