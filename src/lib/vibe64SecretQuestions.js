import { pendingSecretQuestions, readSecretQuestions } from "@local/vibe64-terminals/shared/secretQuestions";

// How a session shows the private values its AI asks for (@local/vibe64-terminals/shared/secretQuestions): a chip in
// its header while any waits, which opens the card where the person gives or declines each.

/** The questions still waiting for the person, from the record its list or its page holds. @param {object | null | undefined} session */
function vibe64SessionSecretQuestions(session) {
  return pendingSecretQuestions(readSecretQuestions(session?.metadata || null));
}

/**
 * What the session's header says of the questions waiting: its label and the line that explains it, or null without
 * any. @param {import("@local/vibe64-terminals/shared/secretQuestions").SecretQuestion[]} pending
 */
function vibe64SecretQuestionsPresentation(pending) {
  if (!pending.length) return null;
  return {
    label: pending.length === 1 ? "Private value asked" : `${pending.length} private values asked`,
    title: "This session's AI asks for a private value it needs. Open it to give or decline; it never goes into the chat."
  };
}

export { vibe64SecretQuestionsPresentation, vibe64SessionSecretQuestions };
