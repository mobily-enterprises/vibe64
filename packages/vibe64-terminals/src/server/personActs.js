import { parseNumberedQuestionPrompt } from "@jskit-ai/assistant-core/shared/conversation";
import { latestAssistantQuestionsAwaitingUserReply } from "@local/vibe64-runtime/shared/conversationQuestions";
import { personTyped } from "@local/vibe64-core/server/actionContext";
import { currentProjectRequestContext } from "@local/vibe64-core/server/projectRequestContext";
import { messageWithMainChatNote } from "./mainChatNote.js";

// The acts only the person does (the owner, 22 Dec 2026): Save the session's work (unless the person's own
// Automatically save is on, their standing yes, with which the AI's `vibe64-helper session save` saves:
// agentSessionSave.js), publish to Staging, publish the packages and deploy to Production. No assistant tool does any
// of them, Colleague's included. The AI asks with the act's question, word for word (`[N] <asks> <about>`), and the
// person's own typed yes does it, as them, with every check the act's own button makes (personActsFromAnswer). The
// buttons stay, as the person's own act. Each act names what does it: the action, run as the person with { asked: the
// AI's words after the question's opening }, or, for Save, Vibe64's own (save below). Accepting a deep run's part as it
// is was one until 24 Dec 2026, when a pass's files moved to its ledger with no parts: a file the person wants out the
// AI leaves out for them (`vibe64-helper pass leave-out --person`, recorded as "the AI, at the person's word", never as the
// person's: passLedgerCommands.js), so no question asks it; the file then waits for the person's own Leave out in Passes,
// itself a PERSON_ACT (passLedgerPerson.js). The packages' is the Packages page's
// (vibe64-publishing, or a host's own publishing in its place); Staging's and Production's are a host's, and an action
// this editor doesn't have says so. Each such action is a PERSON_ACT (actionContext.js): the action policy runs it only
// for the person's own request, whatever access another caller has, and none is an assistant tool
// (personActTools.unit.test.js).
const PERSON_ACTS = Object.freeze([
  Object.freeze({ act: "save", name: "Save", asks: "Save this session's work?", about: "<what it saves>" }),
  Object.freeze({
    act: "publish-staging",
    name: "Publish to Staging",
    asks: "Publish to Staging?",
    about: "<the saved work it publishes>",
    actionId: "vibe64.staging.publish.answered"
  }),
  Object.freeze({
    act: "publish-packages",
    name: "Publish the packages",
    asks: "Publish the packages?",
    about: "<each package and its version>",
    actionId: "vibe64.publishing.publish.answered"
  }),
  Object.freeze({
    act: "deploy-production",
    name: "Deploy to Production",
    asks: "Deploy to Production?",
    about: "<the saved commit, and what it changes and costs>",
    actionId: "vibe64.production.deploy.answered"
  })
]);

// The Save act's actions, by their ids: Sessions requires this package, so it can't be imported.
const INSPECT_SESSION_WORK = "vibe64.sessions.work.inspect";
const SAVE_SESSION_WORK = "vibe64.sessions.work.save";
// The person's yes to an act: their answer starts with yes; anything else (accept included) does nothing.
const YES = /^yes\b/iu;
// One answer of the person's `[N] …` lines.
const ANSWER_LINE = /^\s*\[(\d+)\]\s*(.*)$/u;

/**
 * An action as the person whose context it carries: the nested action resolves that person's authority itself, so
 * the outer action's resolved authority stays behind.
 * @param {import("@jskit-ai/kernel/server/types").ActionCatalogue} actionCatalogue
 */
function nestedActionExecutor(actionCatalogue) {
  return (actionId, input, context = {}) => {
    const { vibe64Action: _authority, actor: _actor, projectSlug, ...rest } = context;
    return actionCatalogue.execute({ actionId, input: { ...input, projectSlug }, context: { ...rest, projectSlug } });
  };
}

/** The act's question as the AI writes it, for its instructions. */
const personActQuestion = ({ asks, about }) => `\`[1] ${asks} ${about}\``;

/**
 * Each numbered question's answer, by its number: the person's `[N] …` lines, or, where the AI asked one question, the
 * whole answer.
 * @param {{ number: number | string }[]} questions
 * @param {string} answer
 * @returns {Map<number, string>}
 */
function numberedAnswers(questions, answer) {
  const answers = new Map(String(answer || "").split(/\r?\n/u).map((line) => ANSWER_LINE.exec(line)).filter(Boolean)
    .map(([, number, value]) => [Number(number), value.trim()]));
  if (!answers.size && questions.length === 1) answers.set(Number(questions[0].number), String(answer || "").trim());
  return answers;
}

/**
 * The acts the person's answer says yes to: each numbered question of the AI's open question set that asks one of
 * PERSON_ACTS word for word, answered `[N] Yes …` (or, where the AI asked that one question, the whole answer so).
 * @param {string} asking the AI's open question set (latestAssistantQuestionsAwaitingUserReply)
 * @param {string} answer the person's own message
 * @returns {{ act: object, asked: string }[]} each act, and the AI's words after the question's opening
 */
function personActsAnswered(asking, answer) {
  const questions = parseNumberedQuestionPrompt(asking).questions || [];
  const answers = numberedAnswers(questions, answer);
  return questions.flatMap((question) => {
    const label = String(question.label || "").trim();
    const act = PERSON_ACTS.find((entry) => label.startsWith(entry.asks));
    if (!act || !YES.test(answers.get(Number(question.number)) || "")) return [];
    return [{ act, asked: label.slice(act.asks.length).trim() }];
  });
}

/**
 * The AI's open question set the person's own message answers (latestAssistantQuestionsAwaitingUserReply), or "": a
 * question the AI's later words followed is no longer asked.
 * @param {{ readConversationTail: Function }} store
 * @param {string} sessionId
 */
async function questionAsked(store, sessionId) {
  return latestAssistantQuestionsAwaitingUserReply(await store.readConversationTail(sessionId, { userLimit: 1 })) || "";
}

/**
 * The Save act, as the person: the session's work as Save inspects it, saved to where Save would save it, the same
 * Save as the Save button's. Answers what happened, in the person's words.
 * @param {(actionId: string, input: object, context: object) => Promise<any>} executeAction
 */
async function saveAsPerson(executeAction, sessionId, context) {
  const inspection = await executeAction(INSPECT_SESSION_WORK, { sessionId }, context);
  if (inspection?.ok === false) return `Save did not run: ${String(inspection.error || "the session's work could not be inspected.")}`;
  if (!inspection?.unsaved) return "Save had nothing to save.";
  const saved = await executeAction(SAVE_SESSION_WORK, { sessionId, destinationReview: inspection.destination }, context);
  if (saved?.ok === false) return `Save did not finish: ${String(saved.error || saved.message || "it failed.")}`;
  const where = inspection.destination?.mode === "github"
    ? `${inspection.destination.repository}, branch ${inspection.destination.branch}` : "this project's main";
  return `Saved ${inspection.changes ? `${inspection.changes} ` : ""}to ${where}.`;
}

/**
 * The person's answer doing the acts it says yes to, before their message goes to the AI: each act once, as the
 * person, and what happened to each, which Vibe64 tells the AI with the message. A message not the person's own
 * typed one (personTyped) does nothing, whatever it says.
 * @param {{ assistantContext: object, executeAction: Function }} owners
 * @param {string} sessionId
 * @param {{ message?: string }} input the person's message
 * @param {object} options the message's send options
 * @param {object | null} personContext the person's own action context, or null
 * @returns {Promise<string[]>} what each act did
 */
async function personActsFromAnswer({ assistantContext, executeAction }, sessionId, input, options, personContext) {
  if (!personTyped(personContext)) return [];
  const context = await assistantContext.assistantSessionOptions(sessionId, options);
  const asking = await questionAsked(context.runtime.store, sessionId);
  const answered = asking ? personActsAnswered(asking, input.message) : [];
  // Each act runs once, from the first question that asks it, however many ask it: two yeses to "Deploy to
  // Production?" deploy once.
  const acts = answered.filter((entry, index) => answered.findIndex((other) => other.act === entry.act) === index);
  const projectSlug = String(currentProjectRequestContext()?.slug || personContext.projectSlug || "");
  const asPerson = { ...personContext, projectSlug };
  const outcomes = [];
  for (const { act, asked } of acts) {
    try {
      if (act.act === "save") {
        outcomes.push(await saveAsPerson(executeAction, sessionId, asPerson));
      } else {
        const done = await executeAction(act.actionId, { asked }, asPerson);
        outcomes.push(done?.ok === false ? `${act.name} did not run: ${String(done.error || done.message || "it was refused.")}`
          : String(done?.message || `${act.name}: started.`));
      }
    } catch (error) {
      outcomes.push(`${act.name} did not run: ${String(error?.message || error)}`);
    }
  }
  return outcomes;
}

/**
 * The Main chat's send, after the person's own typed answer has done the acts only the person does that it says yes
 * to (personActsFromAnswer): recorded first, busy AI or not, and never holding the message back; what each did leads the
 * message to the AI, which says so, and the chat shows the person's words. A send that is not the person's own (no
 * `personContext`: Colleague's, another session's, Vibe64's own) does no act.
 * @param {{ sendAgentMessage: Function }} assistant
 * @param {(sessionId: string, input: object, options: object, personContext: object | null) => Promise<string[]>} actsFromAnswer
 * @param {object} logger
 */
function answeringPersonActs(assistant, actsFromAnswer, logger) {
  return async (sessionId, input, { personContext = null, ...options } = {}) => {
    const unread = (error) => {
      const event = { event: "vibe64.person_acts.answer_unread", sessionId, error: error?.message };
      logger.warn(event, "The person's answer to the AI's question could not be read for the acts only the person does.");
      return [];
    };
    const done = await actsFromAnswer(sessionId, input, options, personContext).catch(unread);
    const noted = done.length ? messageWithMainChatNote(input, `[Vibe64: the person's answer did this: ${done.join(" ")}]`) : null;
    return assistant.sendAgentMessage(sessionId, noted || input, options);
  };
}

/**
 * The terminals' Main chat send with the person's acts (answeringPersonActs), from the service's own parts.
 * @param {{ assistant: object, assistantContext: object, actions: object, logger: object }} parts
 */
function sendWithPersonActs({ assistant, assistantContext, actions, logger }) {
  const owners = { assistantContext, executeAction: nestedActionExecutor(actions) };
  const actsFromAnswer = (sessionId, input, options, personContext) =>
    personActsFromAnswer(owners, sessionId, input, options, personContext);
  return answeringPersonActs(assistant, actsFromAnswer, logger);
}

export {
  answeringPersonActs, sendWithPersonActs, PERSON_ACTS, personActQuestion, personActsAnswered, personActsFromAnswer
};
