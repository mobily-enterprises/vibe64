import { parseNumberedQuestionPrompt } from "@jskit-ai/assistant-core/shared/conversation";
import { assistantReplyAsksPerson, latestAssistantQuestionsAwaitingUserReply } from "@local/vibe64-runtime/shared/conversationQuestions";
import { personTyped } from "@local/vibe64-core/server/actionContext";
import { currentProjectRequestContext } from "@local/vibe64-core/server/projectRequestContext";
import { answerAcceptsParts, answerMayAccept, isAcceptQuestion, numberedAnswers, saysYes } from "./partAcceptance.js";
import { automaticTurn } from "./assistantRoutingRequests.js";
import { messageWithMainChatNote } from "./mainChatNote.js";

// The acts only the person does (the owner, 22 Dec 2026): Save the session's work (unless the person's own
// Automatically save is on, their standing yes, with which the AI's `vibe64-helper session save` saves:
// agentSessionSave.js), publish to Staging, publish the packages, deploy to Production, and accept a deep run's part as
// it is. No assistant tool does any of them, Colleague's included. The AI asks with the act's question, word for word
// (`[N] <asks> <about>`), and the person's own typed yes does it, as them, with every check the act's own button makes
// (personActsFromAnswer). The buttons stay, as the person's own act. Each act names what does it: the action, run as
// the person with { asked: the AI's words after the question's opening }, or, for Save and a deep run's part,
// Vibe64's own (save below; serviceAgentConversations.js acceptPartsFromAnswer). The packages' is the Packages page's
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
// The person's yes to an act other than accepting a deep run's part: their answer starts with yes; accept, which a
// deep run's part also takes (partAcceptance.js saysYes), does nothing to it, nor does anything else.
const YES = /^yes\b/iu;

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
    // An accept question's act is the acceptance (acceptParts), which reads the plan: a question naming no part by title
    // did something only while a deep run was the plan; none is now (serviceAgentConversations.js acceptPartsFromAnswer).
    const act = PERSON_ACTS.find((entry) => entry.act === "accept-part" ? isAcceptQuestion(label) : label.startsWith(entry.asks));
    // The person's yes: their answer starts with yes (a deep run's part also takes accept); anything else does nothing.
    const reply = answers.get(Number(question.number)) || "";
    if (!act || !(act.act === "accept-part" ? saysYes(reply) : YES.test(reply))) return [];
    return [{ act, asked: act.act === "accept-part" ? label : label.slice(act.asks.length).trim() }];
  });
}

// How far back, in turns with a user message, a person's answer looks for the accept question it answers.
const ACCEPT_QUESTION_TURNS = 10;

/**
 * The AI's latest accept question (isAcceptQuestion) since the person's own latest message, or "": Vibe64's own messages
 * (a plan's next turn, a note: automaticTurn) and the AI's later words keep it, a newer question of the AI's that asks
 * something else, or the person's own message (a steer of Vibe64's turn included), ends it.
 * @param {object[]} turns the conversation's tail, oldest first
 */
function acceptQuestionSincePerson(turns) {
  for (const turn of [...turns].reverse()) {
    const messages = turn?.messages?.length ? turn.messages : [turn?.user && { ...turn.user, role: "user" },
      ...(turn?.commentary || []).map((entry) => ({ ...entry, role: "commentary" })), turn?.assistant && { ...turn.assistant, role: "assistant" }]
      .filter(Boolean);
    // An automatic turn's own message, its first, is Vibe64's; a later one in it is the person's steer.
    const vibe64s = automaticTurn(turn) ? messages.find((message) => message.role === "user") : null;
    for (const message of [...messages].reverse()) {
      const text = String(message?.text || "").trim();
      if (!text || message === vibe64s) continue;
      if (message.role === "user") return "";
      if (!["assistant", "commentary"].includes(message.role) || !assistantReplyAsksPerson(text)) continue;
      return (parseNumberedQuestionPrompt(text).questions || []).some((question) => isAcceptQuestion(question.label)) ? text : "";
    }
  }
  return "";
}

/**
 * The AI's question the person's own message answers: its open question set (latestAssistantQuestionsAwaitingUserReply),
 * else, for a message that may accept a deep run's part (answerMayAccept), its accept question since the person's own
 * latest message (acceptQuestionSincePerson), `open` false. 23 Dec 2026, production: a deep run's turn ended asking
 * `[1] Accept “Part …” as it is?`, the plan went on at once with Vibe64's own "Continue implementation.", and the
 * person's answer, a steer or the option picked in the composer while the AI worked, read no open question (Vibe64's
 * message and the AI's later words followed it), so it accepted nothing and said nothing. Only the person accepts a
 * part, so their answer counts however it arrives; every other act's question still closes at the AI's next words.
 * @param {{ readConversationTail: Function }} store
 * @param {string} sessionId
 * @param {string} answer the person's own message
 * @returns {Promise<{ text: string, open: boolean }>}
 */
async function questionAsked(store, sessionId, answer) {
  const accepts = answerMayAccept(answer);
  const tail = await store.readConversationTail(sessionId, { userLimit: accepts ? ACCEPT_QUESTION_TURNS : 1 });
  const open = latestAssistantQuestionsAwaitingUserReply(tail);
  return open ? { text: open, open: true } : { text: accepts ? acceptQuestionSincePerson(tail) : "", open: false };
}

/** The text of the AI's question the person's own message answers (questionAsked). */
const questionAnswered = async (store, sessionId, answer) => (await questionAsked(store, sessionId, answer)).text;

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
 * @returns {Promise<(string | { acceptedNoPart: string })[]>} what each act did, and why a yes accepted no part
 */
async function personActsFromAnswer({ assistantContext, executeAction, acceptParts }, sessionId, input, options, personContext) {
  // A message not the person's own does nothing; its own words meaning to accept a part are told so (acceptParts),
  // and nothing else of it is read.
  if (!personTyped(personContext)) {
    return answerAcceptsParts("", input.message) ? acceptParts(sessionId, input, { ...options, notThePerson: true }) : [];
  }
  const context = await assistantContext.assistantSessionOptions(sessionId, options);
  const { text: asking, open } = await questionAsked(context.runtime.store, sessionId, input.message);
  // A question looked back for, past the AI's later words, answers only its accept questions: its other acts closed at
  // those words (23 Dec 2026, the review of 39777aed: `[1] Yes\n[2] Yes` to an old `[1] Accept “Part …” as it is?` and
  // `[2] Deploy to Production?` deployed as the person).
  const answered = (asking ? personActsAnswered(asking, input.message) : []).filter((entry) => open || entry.act.act === "accept-part");
  // Every part the message accepts is read from it at once (acceptParts): an accept question's yes, the person's own
  // words naming parts with no question before it, or a yes meant for an accept question that matched none, which says why.
  // Each act runs once, from the first question that asks it, however many ask it: two yeses to "Deploy to
  // Production?" deploy once.
  const acts = answered.filter((entry, index) => answered.findIndex((other) => other.act === entry.act) === index);
  if (!acts.some((entry) => entry.act.act === "accept-part") && answerAcceptsParts(asking, input.message)) {
    acts.push({ act: PERSON_ACTS.find((entry) => entry.act === "accept-part"), asked: "" });
  }
  const projectSlug = String(currentProjectRequestContext()?.slug || personContext.projectSlug || "");
  const asPerson = { ...personContext, projectSlug };
  const outcomes = [];
  for (const { act, asked } of acts) {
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
    // What the acts did, and, for a yes that accepted no part, why: a note of its own.
    const done = outcomes.filter((outcome) => typeof outcome === "string");
    const notes = [done.length && `[Vibe64: the person's answer did this: ${done.join(" ")}]`,
      ...outcomes.filter((outcome) => outcome?.acceptedNoPart).map(({ acceptedNoPart }) => `[Vibe64: your answer accepted no part: ${acceptedNoPart}.]`)]
      .filter(Boolean);
    const noted = notes.length ? messageWithMainChatNote(input, notes.join("\n")) : null;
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

export {
  answeringPersonActs, sendWithPersonActs, PERSON_ACTS, personActQuestion, personActsAnswered, personActsFromAnswer, questionAnswered
};
