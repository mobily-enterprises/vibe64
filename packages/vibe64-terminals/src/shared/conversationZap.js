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

// A session's AI conversation (its native history) has fixed limits, the same for everyone and never scaled with the
// disk or a plan (the owner, 17 Dec 2026): a warning at 1 GB and, at 2 GB, the next message waits for Zap context. A
// host measures the conversation (vibe64-sessions' conversationSize.js); these are the words the chat shows.
const GB = 1024 ** 3;
const CONVERSATION_SIZE_WARNING_BYTES = GB;
const CONVERSATION_SIZE_BLOCK_BYTES = 2 * GB;
// A session whose pass run is open is zapped by Vibe64 itself between turns from 75% of the limit, so its pass never
// waits at the limit for a person (vibe64-terminals' passConversationZap.js, F50, 26 Dec 2026). 75%, not 90% (F96, 27
// Dec 2026): a Data pass's conversation grew about 10 MB a minute while its reviewers ran, so one step took it from 90%
// to the 2 GB stop, which cuts a step off mid-way; a pass is renewed only between its steps, and from 1.5 GB a step
// has 512 MB of room to end in.
const CONVERSATION_SIZE_ZAP_BYTES = Math.floor(CONVERSATION_SIZE_BLOCK_BYTES * 0.75);

/**
 * A conversation's size in the chat's words, in GB with one decimal.
 * @param {number} bytes
 */
function conversationSizeText(bytes) {
  return `${(Math.floor(bytes / GB * 10) / 10).toFixed(1)} GB`;
}

// The size and the limit Vibe64 keeps a pass's conversation within, which the chat's warning and its renewal notice name.
const PASS_RENEWAL = `Vibe64 renews a pass's conversation by itself between its steps from ${conversationSizeText(CONVERSATION_SIZE_ZAP_BYTES)}, ` +
  "before the 2 GB limit stops a turn.";

/**
 * The chat's warning once the conversation passes 1 GB.
 * @param {number} bytes the conversation's measured size
 */
function conversationSizeWarning(bytes) {
  return `This session's AI conversation is ${conversationSizeText(bytes)}. At 2 GB you'll need to press **Zap context** ` +
    "to go on. Zap context starts a fresh AI conversation (your chat and files stay) and saves the old one, compressed, " +
    `in Project files → Project Backups for 14 days. ${PASS_RENEWAL}`;
}

// The chat's notice when a message waits at 2 GB; a waiting message shows the same words, plain.
const CONVERSATION_SIZE_BLOCK = "This session's AI conversation has reached 2 GB, so your message waits. Press " +
  "**Zap context** to start a fresh AI conversation; your message is sent right after. The old conversation is saved, " +
  "compressed, in Project files → Project Backups, where you can download it for 14 days.";
const CONVERSATION_SIZE_BLOCK_WAITING = CONVERSATION_SIZE_BLOCK.replaceAll("**", "");
// The chat's notice when a turn is stopped because its conversation reached 2 GB while it worked.
const CONVERSATION_SIZE_STOPPED = "Stopped by Vibe64: this AI conversation reached 2 GB. Your files and chat are kept; " +
  "press **Zap context** to continue in a fresh conversation.";

/**
 * The chat's notice when Vibe64 zapped a pass's full conversation itself and carries the pass on in a fresh one.
 * @param {string} title the pass
 * @param {number} bytes the conversation's measured size
 */
function passZapCarriedNotice(title, bytes) {
  return `This AI conversation reached ${conversationSizeText(bytes)}, so Vibe64 zapped it and carries ${title} on in a fresh ` +
    `conversation. The old one is saved, compressed, in Project files → Project Backups for 14 days. ${PASS_RENEWAL}`;
}

/**
 * The chat's notice when Vibe64 couldn't zap a pass's full conversation itself: the person's Zap context is needed.
 * @param {string} reason why the zap failed, without a closing stop
 */
function passZapFailedNotice(reason) {
  return `Vibe64 couldn't zap this AI conversation by itself to carry the pass on: ${reason}. Press **Zap context** to ` +
    "continue in a fresh conversation.";
}

export {
  CONVERSATION_SIZE_BLOCK,
  CONVERSATION_SIZE_BLOCK_BYTES,
  CONVERSATION_SIZE_BLOCK_WAITING,
  CONVERSATION_SIZE_STOPPED,
  CONVERSATION_SIZE_WARNING_BYTES,
  CONVERSATION_SIZE_ZAP_BYTES,
  ZAP_HANDOVER_PREFIX,
  conversationSizeText,
  conversationSizeWarning,
  isZapHandover,
  passZapCarriedNotice,
  passZapFailedNotice,
  zapHandover,
  zapHandoverTime,
  zapNotice,
  zapNoticeText
};
