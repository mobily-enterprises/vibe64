/**
 * A detail as a sentence of its own: a period added when it has no end punctuation, so the next sentence never runs on.
 * @param {string} detail
 */
function asSentence(detail) {
  return [".", "!", "?"].some((character) => detail.endsWith(character)) ? detail : `${detail}.`;
}

export { asSentence };
