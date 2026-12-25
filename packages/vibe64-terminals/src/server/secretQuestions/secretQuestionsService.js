import { vibe64Error } from "@local/vibe64-core/server/core";
import { normalizeRuntimeConfigKey, runtimeConfigKeyIsVibe64Reserved } from "@local/vibe64-core/server/runtimeConfig";
import { sessionSourcePath } from "@local/vibe64-core/server/sessionSourcePath";
import { recordSessionTimelineEvent, timelineActor } from "@local/vibe64-core/server/sessionTimeline";
import { vibe64SessionStatusIsOpen } from "@local/vibe64-runtime/server/sessionRecordRules";
import {
  SECRET_QUESTIONS_METADATA,
  SECRET_QUESTIONS_SCHEMA,
  SECRET_QUESTION_LIMITS,
  readSecretQuestions
} from "../../shared/secretQuestions.js";
import { removeSecretFile, secretFilePath, writeSecretFile } from "./secretFiles.js";

// Secret questions' owner (shared/secretQuestions.js holds the requests' shape): the session's AI, or Colleague for it,
// asks the person for a private value by name; the person gives it, which writes it to the session's private file
// (secretFiles.js) and tells the main chat's AI the file's path, or declines, which tells the AI that. The AI forgets a
// value it no longer needs. The requests are the session's metadata, changed one at a time per session and published
// so its chat shows them at once; the timeline records each change by name. A value is never kept anywhere else:
// not in the metadata, the chat, the timeline, a log or an answer.

const CHANGED = Object.freeze({ reason: "secret-questions-changed", payload: Object.freeze({ clientRefresh: Object.freeze({ includeList: true }) }) });
const PRODUCTION_FORM = "Production values never come through a session: name the value, and the person types it into the "
  + "Production Env form on the Production page.";

/** @typedef {import("../../shared/secretQuestions.js").SecretQuestion} SecretQuestion */

/** The value's name as Env names values, or a refusal saying the rule. @param {unknown} value */
function questionName(value) {
  let name = "";
  try {
    name = typeof value === "string" && value === value.trim() ? normalizeRuntimeConfigKey(value) : "";
  } catch {
    name = "";
  }
  if (!name || name.length > SECRET_QUESTION_LIMITS.nameCharacters) {
    throw vibe64Error(`A secret's name is named as Env names a value: letters, digits and _, not starting with a digit, `
      + `at most ${SECRET_QUESTION_LIMITS.nameCharacters} characters (such as STRIPE_TEST_KEY).`, "vibe64_secret_question_name_invalid", { status: 400 });
  }
  if (runtimeConfigKeyIsVibe64Reserved(name)) {
    throw vibe64Error(
      `${name} starts with VIBE64_, which Vibe64 keeps for its own values: name it another way.`,
      "vibe64_secret_question_name_reserved",
      { status: 400 }
    );
  }
  return name;
}

/** The card's label, trimmed, or a refusal saying what it holds. @param {unknown} value */
function questionLabel(value) {
  const label = typeof value === "string" ? value.replace(/\s+/gu, " ").trim() : "";
  if (!label) {
    throw vibe64Error(
      "Give a label saying what the value is and what you need it for: the person reads it on the card.",
      "vibe64_secret_question_label_required",
      { status: 400 }
    );
  }
  if (label.length > SECRET_QUESTION_LIMITS.labelCharacters) {
    throw vibe64Error(
      `Keep the label to ${SECRET_QUESTION_LIMITS.labelCharacters} characters: it has ${label.length}.`,
      "vibe64_secret_question_label_too_long",
      { status: 400 }
    );
  }
  return label;
}

/** The value as given, or a refusal that never repeats it. @param {unknown} value */
function questionValue(value) {
  if (typeof value !== "string" || !value.trim()) {
    throw vibe64Error("The value is empty: type or paste it, or decline.", "vibe64_secret_question_value_required", { status: 400 });
  }
  if (Buffer.byteLength(value) > SECRET_QUESTION_LIMITS.valueBytes) {
    throw vibe64Error(`The value is longer than ${SECRET_QUESTION_LIMITS.valueBytes / 1024} KiB, more than a key, token or `
      + "password holds: it was not kept.", "vibe64_secret_question_value_too_long", { status: 400 });
  }
  return value;
}

/** What the AI reads of the session's questions: each name, its state and a given value's file, never the value. */
function secretQuestionsText(questions, sourceRoot) {
  if (!questions.length) return "This session has asked for no private values.";
  return questions.map((question) => {
    if (question.state === "given") return `${question.name}: given, in ${secretFilePath(sourceRoot, question.name)}`;
    if (question.state === "declined") return `${question.name}: declined`;
    return `${question.name}: asked, waiting for the person`;
  }).join("\n");
}

/**
 * How an answer ends, from the note's outcome (mainChatNote.js): the AI is told only when the note steered its turn or
 * waits for its next message; a note that failed, or a steer that may not have arrived, asks the person to tell it.
 * @param {{ delivered?: boolean, waiting?: boolean } | undefined} note
 * @param {string} told
 * @param {string} untold
 */
function aiTold(note, told, untold) {
  if (note?.delivered) return `; ${told}.`;
  if (note?.waiting) return `; ${told} with the next message sent to it.`;
  return `, but the AI may not have been told: ${untold}.`;
}

/**
 * @param {object} dependencies
 * @param {{ createRuntimeWithoutSource: () => Promise<{ store: import("@local/vibe64-runtime/server/types").Vibe64SessionStore }> }} dependencies.project
 * @param {(sessionId: string, options: object) => Promise<unknown>} dependencies.publishSessionChanged
 * @param {(sessionId: string, input: { message: string, nextTurn?: boolean }, options?: object) => Promise<{ delivered: boolean, waiting?: boolean }>} dependencies.noteMainChat
 * @param {() => number} [dependencies.now]
 */
function createSecretQuestionsService({ project, publishSessionChanged, noteMainChat, now = Date.now }) {
  // One change per session at a time: an ask, a give, a decline and a forget never overwrite each other.
  const queues = new Map();
  function oneAtATime(sessionId, operation) {
    const previous = queues.get(sessionId) || Promise.resolve();
    const next = previous.catch(() => null).then(operation);
    const settled = next.catch(() => null);
    queues.set(sessionId, settled);
    settled.then(() => queues.get(sessionId) === settled && queues.delete(sessionId));
    return next;
  }

  const at = () => new Date(now()).toISOString();
  const published = (sessionId) => publishSessionChanged(sessionId, CHANGED).catch(() => null);
  const timeline = (sessionId, event, name, actor) => recordSessionTimelineEvent(sessionId, {
    kind: "conversation", event, name, actor: timelineActor(actor)
  });

  /** The open session's store, record and managed source, or a refusal. */
  async function openSession(sessionId) {
    const { store } = await project.createRuntimeWithoutSource();
    const session = await store.readSession(sessionId);
    if (!vibe64SessionStatusIsOpen(session.status)) {
      throw vibe64Error("This session is closed, so it takes no private values.", "vibe64_secret_question_session_closed", { status: 409 });
    }
    return { store, sourceRoot: sessionSourcePath({ ...session, sessionId }) };
  }

  async function readQuestions(store, sessionId) {
    return readSecretQuestions(await store.readMetadataValue(sessionId, SECRET_QUESTIONS_METADATA));
  }

  async function writeQuestions(store, sessionId, questions) {
    if (!questions.length) return store.deleteMetadataValue(sessionId, SECRET_QUESTIONS_METADATA);
    return store.writeMetadataValue(sessionId, SECRET_QUESTIONS_METADATA, JSON.stringify({ schema: SECRET_QUESTIONS_SCHEMA, questions }));
  }

  /** The person's question by name, refused unless the session asked it and still waits for it. */
  function waitingQuestion(questions, name) {
    const question = questions.find((entry) => entry.name === name);
    if (question?.state === "asked") return question;
    // A second tab, or a double submit, answers a question that was just answered: say so, so the value is not given again.
    const message = question?.state === "given" ? `${name} was already given to this session.`
      : question?.state === "declined" ? `${name} was already declined for this session.`
        : `This session isn't waiting for ${name}: its AI asks for a value before it can be given.`;
    throw vibe64Error(message, "vibe64_secret_question_not_asked", { status: 404 });
  }

  /** @param {string} sessionId */
  async function list(sessionId) {
    const { store, sourceRoot } = await openSession(sessionId);
    const questions = await readQuestions(store, sessionId);
    return { ok: true, sessionId, questions, text: secretQuestionsText(questions, sourceRoot) };
  }

  /**
   * Asks the person for a private value by name: the session's chat shows its card until they give or decline it.
   * Asking again for a name still waiting changes its label; a declined name may be asked again; a given one is
   * forgotten first.
   * @param {string} sessionId
   * @param {{ name: string, label: string, from?: "agent" | "colleague", actor?: object | null }} input
   */
  async function ask(sessionId, { name: rawName, label: rawLabel, from = "agent", actor = null }) {
    const name = questionName(rawName);
    const label = questionLabel(rawLabel);
    const { store, sourceRoot } = await openSession(sessionId);
    const question = await oneAtATime(sessionId, async () => {
      const questions = await readQuestions(store, sessionId);
      const current = questions.find((entry) => entry.name === name);
      if (current?.state === "given") {
        throw vibe64Error(`${name} is already given, in ${secretFilePath(sourceRoot, name)}. For a new value, run `
          + `vibe64-helper secret forget ${name} first, then ask again.`, "vibe64_secret_question_given", { status: 409 });
      }
      if (!current && questions.length >= SECRET_QUESTION_LIMITS.questions) {
        throw vibe64Error(`This session already has ${SECRET_QUESTION_LIMITS.questions} private values asked, given or `
          + "declined: forget one you no longer need first.", "vibe64_secret_question_limit", { status: 409 });
      }
      const next = { name, label, state: "asked", askedAt: at(), askedBy: from === "colleague" ? "colleague" : "agent", answeredAt: "", answeredBy: "" };
      await writeQuestions(store, sessionId, current
        ? questions.map((entry) => (entry.name === name ? next : entry))
        : [...questions, next]);
      return next;
    });
    timeline(sessionId, "secret-asked", name, actor);
    await published(sessionId);
    return {
      ok: true,
      sessionId,
      question,
      text: `The person now sees a card asking for ${name}. When they give it you are told the file that holds it; `
        + `if they decline, you are told that. Keep working on what you can meanwhile. ${PRODUCTION_FORM}`
    };
  }

  /**
   * The person gives a value the session asked for: it goes to the session's private file, and the main chat's AI is
   * told the file, never the value.
   * @param {string} sessionId
   * @param {{ name: string, value: string, actor?: object | null }} input
   */
  async function give(sessionId, { name: rawName, value: rawValue, actor = null }) {
    const name = questionName(rawName);
    const value = questionValue(rawValue);
    const { store, sourceRoot } = await openSession(sessionId);
    const filePath = await oneAtATime(sessionId, async () => {
      const questions = await readQuestions(store, sessionId);
      const question = waitingQuestion(questions, name);
      if (!sourceRoot) {
        throw vibe64Error("This session has no source, so its value can't be kept.", "vibe64_secret_question_session_gone", { status: 409 });
      }
      const written = await writeSecretFile(sourceRoot, name, value);
      await writeQuestions(store, sessionId, questions.map((entry) => (entry === question
        ? { ...entry, state: "given", answeredAt: at(), answeredBy: timelineActor(actor) }
        : entry)));
      return written;
    });
    timeline(sessionId, "secret-given", name, actor);
    await published(sessionId);
    const note = await noteMainChat(sessionId, {
      message: `The person gave the private value ${name}. It is in the file ${filePath}. Use it by path (for example `
        + `\`$(cat ${filePath})\` inside a command, or a tool's file option); never print, echo, log or commit it.`,
      nextTurn: true
    }, actor ? { vibe64User: actor } : {});
    const told = aiTold(note, "the AI is told where", "tell it in its chat to run vibe64-helper secret list");
    return { ok: true, sessionId, name, text: `${name} is given to this session's AI as a private file${told}` };
  }

  /**
   * The person declines a value the session asked for; the main chat's AI is told.
   * @param {string} sessionId
   * @param {{ name: string, actor?: object | null }} input
   */
  async function decline(sessionId, { name: rawName, actor = null }) {
    const name = questionName(rawName);
    const { store } = await openSession(sessionId);
    await oneAtATime(sessionId, async () => {
      const questions = await readQuestions(store, sessionId);
      const question = waitingQuestion(questions, name);
      await writeQuestions(store, sessionId, questions.map((entry) => (entry === question
        ? { ...entry, state: "declined", answeredAt: at(), answeredBy: timelineActor(actor) }
        : entry)));
    });
    timeline(sessionId, "secret-declined", name, actor);
    await published(sessionId);
    const note = await noteMainChat(sessionId, {
      message: `The person declined to give the private value ${name}. Don't ask for it again unless they say so: carry on `
        + "without it, or tell them what it blocks.",
      nextTurn: true
    }, actor ? { vibe64User: actor } : {});
    return { ok: true, sessionId, name, text: `${name} is declined${aiTold(note, "the AI is told", "tell it in its chat")}` };
  }

  /**
   * Forgets a value the session asked for: its file and its request go.
   * @param {string} sessionId
   * @param {{ name: string, actor?: object | null }} input
   */
  async function forget(sessionId, { name: rawName, actor = null }) {
    const name = questionName(rawName);
    const { store, sourceRoot } = await openSession(sessionId);
    await oneAtATime(sessionId, async () => {
      const questions = await readQuestions(store, sessionId);
      if (!questions.some((entry) => entry.name === name)) {
        throw vibe64Error(
          `This session never asked for ${name}: vibe64-helper secret list shows the names it asked.`,
          "vibe64_secret_question_unknown",
          { status: 404 }
        );
      }
      if (sourceRoot) await removeSecretFile(sourceRoot, name);
      await writeQuestions(store, sessionId, questions.filter((entry) => entry.name !== name));
    });
    timeline(sessionId, "secret-forgotten", name, actor);
    await published(sessionId);
    return { ok: true, sessionId, name, text: `${name} is forgotten: its file and its request are gone.` };
  }

  return Object.freeze({
    ask,
    decline,
    forget,
    give,
    list
  });
}

export { PRODUCTION_FORM, createSecretQuestionsService, questionLabel, questionName, questionValue };
