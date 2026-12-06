// A message the person sends while the AI works is steered into its turn, and the AI is asked to answer it with
// `vibe64-helper reply`. Vibe64 keeps that reply in the steered message's turn (metadata.steerReply), and every chat
// shows it here as an ordinary message linked to the steered one. The message waits for a reply until that reply, or
// a final message of the turn after it, answers it. Every other in-turn update is left exactly as it was, so it stays
// folded as progress.

const STEER_REPLY_WAITING = "Waiting for a reply";
const EXCERPT_CHARACTERS = 80;

/** The steered message a reply answers, quoted short. @param {{ text?: string }} replyTo */
function steerReplyExcerpt(replyTo) {
  const text = String(replyTo?.text || "").replace(/\s+/gu, " ").trim();
  const characters = [...text];
  return `“${characters.length > EXCERPT_CHARACTERS ? `${characters.slice(0, EXCERPT_CHARACTERS).join("").trimEnd()}…` : text}”`;
}

const repliesIn = (turn) => (Array.isArray(turn.messages) ? turn.messages : [turn.assistant])
  .some((message) => message?.role === "assistant");

/** The turn with its reply added as the AI's message, linked to the steered message. */
function withReply(turn, reply) {
  const message = {
    role: "assistant",
    messageId: `${turn.user.messageId}:reply`,
    text: String(reply.text),
    at: String(reply.at || ""),
    replyTo: { messageId: turn.user.messageId, text: turn.user.text }
  };
  const messages = Array.isArray(turn.messages) ? turn.messages
    : [turn.system, turn.user, ...(turn.thinking || []), ...(turn.commentary || []), turn.assistant].filter(Boolean);
  return { ...turn, steerReply: "replied", messages: [...messages, message] };
}

/**
 * The turns as a chat shows them: each steered message with its reply, or marked waiting or answered (`steerReply`:
 * "replied", "waiting" or "answered"). A turn no one steered is returned as it is.
 * @param {object[]} turns the chat's turns, oldest first
 */
function turnsWithSteerReplies(turns = []) {
  const shown = [...turns];
  // A final message in this turn or a later one answers every steered message before it.
  let answeredLater = false;
  for (let index = shown.length - 1; index >= 0; index -= 1) {
    const turn = shown[index];
    if (!turn) continue;
    const answered = answeredLater || repliesIn(turn);
    answeredLater = answered;
    if (turn.metadata?.replyRequested !== true || !turn.user?.messageId) continue;
    const reply = turn.metadata.steerReply;
    if (reply && String(reply.text || "").trim()) shown[index] = withReply(turn, reply);
    else shown[index] = { ...turn, steerReply: answered ? "answered" : "waiting" };
  }
  return shown;
}

export { STEER_REPLY_WAITING, steerReplyExcerpt, turnsWithSteerReplies };
