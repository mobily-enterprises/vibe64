import { createSchema } from "@jskit-ai/kernel/shared/validators";
import { deepFreeze } from "@jskit-ai/kernel/shared/support/deepFreeze";
import { NOT_A_TOOL, PROJECT_OPERATION } from "@local/vibe64-core/server/actionContext";
import { VIBE64_COMMAND } from "@local/vibe64-core/shared/actionFields";
import { SECRET_QUESTION_LIMITS } from "../../shared/secretQuestions.js";

// Secret questions' operations. The person gives or declines a value from the session's card: pages only, never a
// tool, so no assistant ever handles a value. Colleague may ask for one for a session's coding AI, as that AI's own
// `vibe64-helper secret ask` does; it is told only that the card is shown.

const ACTION_ASK_SECRET_QUESTION = "vibe64.sessions.secret.ask";
const ACTION_GIVE_SECRET_QUESTION = "vibe64.sessions.secret.give";
const ACTION_DECLINE_SECRET_QUESTION = "vibe64.sessions.secret.decline";

const sessionId = { type: "string", noTrim: false, minLength: 1, maxLength: 256, required: true };
// The service checks the name's rule, the label's length and the value's size, and says what each lacks without
// repeating the value; the schema only bounds what arrives.
const name = { type: "string", noTrim: true, minLength: 1, maxLength: SECRET_QUESTION_LIMITS.nameCharacters * 2, required: true };
const label = { type: "string", noTrim: true, maxLength: SECRET_QUESTION_LIMITS.labelCharacters * 2, required: true };
const value = { type: "string", noTrim: true, maxLength: SECRET_QUESTION_LIMITS.valueBytes * 2, required: true };

const secretValueBodyValidator = deepFreeze({ schema: createSchema({ value }), mode: "create" });
// What the ask answers Colleague, which its tool catalogue offers only with an output schema: the question, never a value.
const shortText = (maxLength) => ({ type: "string", noTrim: true, maxLength, required: false });
const secretAskOutput = deepFreeze({
  mode: "replace",
  schema: createSchema({
    ok: { type: "boolean", required: true },
    sessionId: shortText(256),
    text: shortText(2048),
    question: {
      type: "object",
      required: false,
      schema: createSchema({
        name: shortText(256),
        label: shortText(SECRET_QUESTION_LIMITS.labelCharacters * 2),
        state: shortText(32),
        askedAt: shortText(64),
        askedBy: shortText(32),
        answeredAt: shortText(64),
        answeredBy: shortText(256)
      })
    },
    code: shortText(128),
    error: shortText(2048)
  })
});
const secretAskInputValidator = deepFreeze({ schema: createSchema({ sessionId, name, label }), mode: "create" });
const secretGiveInputValidator = deepFreeze({ schema: createSchema({ sessionId, name, value }), mode: "create" });
const secretDeclineInputValidator = deepFreeze({ schema: createSchema({ sessionId, name }), mode: "create" });

/**
 * @param {object} dependencies
 * @param {import("../types.js").SecretQuestionsService} dependencies.secretQuestions
 */
function createSecretQuestionsActions({ secretQuestions }) {
  return Object.freeze([
    Object.freeze({
      ...VIBE64_COMMAND,
      id: ACTION_ASK_SECRET_QUESTION,
      input: secretAskInputValidator,
      extensions: {
        assistant: {
          description: "Ask the person, on the exact session's card, for a private value its coding AI needs for its own "
            + "work (a password, token or key): name (as Env names a value) and label (what it is and what the AI needs "
            + "it for). The person types it into a masked field or declines; the coding AI is told the private file that "
            + "holds it. You never see the value: never ask anyone to paste it into a chat. A value the app reads belongs "
            + "in its Env, and Production values only in the Production Env form on the Production page.",
          output: secretAskOutput
        },
        vibe64: PROJECT_OPERATION
      },
      execute: (input) => secretQuestions.ask(input.sessionId, {
        name: input.name, label: input.label, from: "colleague", actor: input.vibe64User || null
      })
    }),
    Object.freeze({
      ...VIBE64_COMMAND,
      id: ACTION_GIVE_SECRET_QUESTION,
      input: secretGiveInputValidator,
      extensions: { ...NOT_A_TOOL, vibe64: PROJECT_OPERATION },
      execute: (input) => secretQuestions.give(input.sessionId, { name: input.name, value: input.value, actor: input.vibe64User || null })
    }),
    Object.freeze({
      ...VIBE64_COMMAND,
      id: ACTION_DECLINE_SECRET_QUESTION,
      input: secretDeclineInputValidator,
      extensions: { ...NOT_A_TOOL, vibe64: PROJECT_OPERATION },
      execute: (input) => secretQuestions.decline(input.sessionId, { name: input.name, actor: input.vibe64User || null })
    })
  ]);
}

export {
  ACTION_ASK_SECRET_QUESTION,
  ACTION_DECLINE_SECRET_QUESTION,
  ACTION_GIVE_SECRET_QUESTION,
  createSecretQuestionsActions,
  secretValueBodyValidator,
  shortText
};
