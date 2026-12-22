import { parseNumberedQuestionPrompt } from "@jskit-ai/assistant-core/shared/conversation";
import { latestAssistantQuestionsAwaitingUserReply } from "@local/vibe64-runtime/shared/conversationQuestions";
import { currentProjectRequestContext } from "@local/vibe64-core/server/projectRequestContext";
import { messageWithMainChatNote } from "./mainChatNote.js";

// The acts only the person does (the owner, 22 Dec 2026): Save the session's work (unless the person's own
// Automatically save is on, their standing yes, with which the AI's `vibe64-helper session save` saves:
// agentSessionSave.js), publish to Staging, publish the packages, deploy to Production, and accept a deep run's part as
// it is. No assistant tool does any of them, Colleague's included. The AI asks with the act's question, word for word
// (`[N] <asks> <about>`), and the person's own typed yes does it, as them, with every check the act's own button makes
// (personActsFromAnswer). The buttons stay, as the person's own act. Each act names what does it: the action, run as
// the person with { asked: the AI's words after the question's opening }, or, for Save and a deep run's part,
// Vibe64's own (save below; serviceAgentConversations.js acceptPartsFromAnswer). An action this editor doesn't have
// (Staging, Production and packages are a host's) says so.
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
  }),
  Object.freeze({
    act: "accept-part",
    name: "Accept a part as it is",
    asks: "Accept “<the part's title>” as it is?",
    about: "<why it can't be read in full>"
  })
]);

// The Save act's actions, by their ids: Sessions requires this package, so it can't be imported.
const INSPECT_SESSION_WORK = "vibe64.sessions.work.inspect";
const SAVE_SESSION_WORK = "vibe64.sessions.work.save";
// The person's yes: their answer starts with yes (a deep run's part also takes accept); anything else does nothing.
const YES = /^(?:yes|accept(?:ed)?(?: it)?(?: as it is)?)\b/iu;
const ANSWER_LINE = /^\s*\[(\d+)\]\s*(.*)$/u;
const ACCEPT_ASKS = /^Accept\s+[“"][^”"]+[”"]\s+as it is\?/iu;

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
 * Whether an action context is the person's own typed message: their own request (channel api), never Colleague's
 * (its in-app tools carry `colleague`, its MCP door `orchestrator`), an automation's, Vibe64's own or another
 * session's (none of which is a person's request). Only server code sets these.
 * @param {{ channel?: string, colleague?: object, orchestrator?: object } | null | undefined} context
 */
const personTyped = (context) => context?.channel === "api" && !context.colleague && !context.orchestrator;

/**
 * The acts the person's answer says yes to: each numbered question of the AI's open question set that asks one of
 * PERSON_ACTS word for word, answered `[N] Yes …` (or, where the AI asked that one question, the whole answer so).
 * @param {string} asking the AI's open question set (latestAssistantQuestionsAwaitingUserReply)
 * @param {string} answer the person's own message
 * @returns {{ act: object, asked: string }[]} each act, and the AI's words after the question's opening
 */
function personActsAnswered(asking, answer) {
  const questions = parseNumberedQuestionPrompt(asking).questions || [];
  const answers = new Map(String(answer || "").split(/\r?\n/u).map((line) => ANSWER_LINE.exec(line)).filter(Boolean)
    .map(([, number, value]) => [Number(number), value.trim()]));
  if (!answers.size && questions.length === 1) answers.set(Number(questions[0].number), String(answer || "").trim());
  return questions.flatMap((question) => {
    const label = String(question.label || "").trim();
    const act = PERSON_ACTS.find((entry) => entry.act === "accept-part" ? ACCEPT_ASKS.test(label) : label.startsWith(entry.asks));
    if (!act || !YES.test(answers.get(Number(question.number)) || "")) return [];
    return [{ act, asked: act.act === "accept-part" ? label : label.slice(act.asks.length).trim() }];
  });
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
 * @param {{ assistantContext: object, executeAction: Function, acceptParts: Function }} owners
 * @param {string} sessionId
 * @param {{ message?: string }} input the person's message
 * @param {object} options the message's send options
 * @param {object | null} personContext the person's own action context, or null
 * @returns {Promise<string[]>} what each act did
 */
async function personActsFromAnswer({ assistantContext, executeAction, acceptParts }, sessionId, input, options, personContext) {
  if (!personTyped(personContext)) return [];
  const context = await assistantContext.assistantSessionOptions(sessionId, options);
  const asking = latestAssistantQuestionsAwaitingUserReply(await context.runtime.store.readConversationTail(sessionId, { userLimit: 1 }));
  const answered = asking ? personActsAnswered(asking, input.message) : [];
  const projectSlug = String(currentProjectRequestContext()?.slug || personContext.projectSlug || "");
  const asPerson = { ...personContext, projectSlug };
  const outcomes = [];
  // Every part the answer accepts is read from it at once (acceptParts).
  for (const { act, asked } of answered.filter((entry, index) => entry.act.act !== "accept-part" ||
    answered.findIndex((other) => other.act.act === "accept-part") === index)) {
    try {
      if (act.act === "save") {
        outcomes.push(await saveAsPerson(executeAction, sessionId, asPerson));
      } else if (act.act === "accept-part") {
        outcomes.push(...await acceptParts(sessionId, input, options));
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
    const outcomes = await actsFromAnswer(sessionId, input, options, personContext).catch(unread);
    const noted = outcomes.length ? messageWithMainChatNote(input, `[Vibe64: the person's answer did this: ${outcomes.join(" ")}]`) : null;
    return assistant.sendAgentMessage(sessionId, noted || input, options);
  };
}

/**
 * The terminals' Main chat send with the person's acts (answeringPersonActs), from the service's own parts.
 * @param {{ assistant: object, assistantContext: object, actions: object, agentConversations: object, logger: object }} parts
 */
function sendWithPersonActs({ assistant, assistantContext, actions, agentConversations, logger }) {
  const owners = { assistantContext, executeAction: nestedActionExecutor(actions), acceptParts: agentConversations.acceptPartsFromAnswer };
  const actsFromAnswer = (sessionId, input, options, personContext) =>
    personActsFromAnswer(owners, sessionId, input, options, personContext);
  return answeringPersonActs(assistant, actsFromAnswer, logger);
}

export { answeringPersonActs, sendWithPersonActs, PERSON_ACTS, personActQuestion, personActsAnswered, personActsFromAnswer, personTyped };
