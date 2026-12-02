import { pendingSecretQuestions, readSecretQuestions } from "@local/vibe64-terminals/shared/secretQuestions";

// How a session shows the private values its AI asks for (@local/vibe64-terminals/shared/secretQuestions): a card in
// its chat for each one waiting, where the person gives or declines it (Vibe64SecretQuestions.vue).

/** The questions still waiting for the person, from the record its list or its page holds. @param {object | null | undefined} session */
function vibe64SessionSecretQuestions(session) {
  return pendingSecretQuestions(readSecretQuestions(session?.metadata || null));
}

export { vibe64SessionSecretQuestions };
