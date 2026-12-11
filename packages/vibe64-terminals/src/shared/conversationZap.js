// Zap context: the session keeps its chat and source, and its AI's next message starts a fresh native conversation
// that sees one line, this briefing, and none of the earlier chat (the owner, 10 Dec 2026). The server's zap writes it
// as the native replacement's handover (serviceAgentConversations.js) and the history budget recognises it by its
// start (mainConversationBinding.js), so the two always agree. The chat keeps a notice at the zap (zapNotice), worded
// from the same handover, so the person sees where and when the AI's context was reset, after a reload too.

import { utcClock } from "./turnInterruptionText.js";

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

/**
 * The chat's notice for a zap, at the time its handover names.
 * @param {string} handover a zap's handover
 */
function zapNotice(handover) {
  const at = utcClock(handover.slice(ZAP_HANDOVER_PREFIX.length, handover.indexOf(";")), { date: true });
  return `Context zapped${at ? ` at ${at}` : ""}: the AI starts a fresh conversation and can't see the chat above.`;
}

export { ZAP_HANDOVER_PREFIX, isZapHandover, zapHandover, zapNotice };
