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
 * When a zap reset the context, as its handover names it.
 * @param {string} handover a zap's handover
 */
function zapHandoverTime(handover) {
  return handover.slice(ZAP_HANDOVER_PREFIX.length, handover.indexOf(";"));
}

/**
 * The chat's notice for a zap, at its time on the given clock: UTC in the saved text, the viewer's own in the chat's
 * highlighted entry (Vibe64ContextZap.vue).
 * @param {string} at the zap's ISO time
 * @param {(at: string, options: { date: boolean }) => string} [clock]
 */
function zapNoticeText(at, clock = utcClock) {
  const when = clock(at, { date: true });
  return `Context zapped${when ? ` at ${when}` : ""}; the AI starts a fresh conversation and can't see the chat above.`;
}

/**
 * The saved text of a zap's notice, at the time its handover names.
 * @param {string} handover a zap's handover
 */
function zapNotice(handover) {
  return zapNoticeText(zapHandoverTime(handover));
}

export { ZAP_HANDOVER_PREFIX, isZapHandover, zapHandover, zapHandoverTime, zapNotice, zapNoticeText };
