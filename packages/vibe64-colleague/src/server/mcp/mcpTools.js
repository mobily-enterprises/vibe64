import { randomUUID } from "node:crypto";
import {
  latestAssistantQuestionsAwaitingUserReply,
  numberedQuestionSubmissionText,
  parseAnswerChoicePrompt,
  parseNumberedQuestionPrompt
} from "@jskit-ai/assistant-core/shared/conversation";
import { ErrorCode, UrlElicitationRequiredError } from "@modelcontextprotocol/sdk/types.js";
import { logOperationalEvent } from "@local/vibe64-core/server/logging";
import { secretArgumentRefusal } from "@local/vibe64-terminals/shared/secureRequests";
import { sessionWaitsForPerson } from "@local/vibe64-terminals/shared/assistantWorkPlan";

// The tools of Colleague's MCP door. Each runs the same application actions Colleague's own tools and the editor's
// pages run, under the person's current access (their action context, resolved afresh for every action), so it
// checks exactly what they would. Saving a session and giving a secret go through secure requests, which the person
// answers on Vibe64's own page; what stays the person's (access, reading secrets and Env values, publishing, Staging
// and Production, releases, account, billing and permissions) has no tool here.

const ACTIONS = Object.freeze({
  SESSIONS_LIST: "vibe64.sessions.list",
  SESSION_INSPECT: "vibe64.sessions.inspect",
  SESSION_WORK_INSPECT: "vibe64.sessions.work.inspect",
  CONVERSATION_LOG_READ: "vibe64.sessions.conversation-log.read",
  MESSAGE_SEND: "vibe64.sessions.agent-message.send",
  TURN_INTERRUPT: "vibe64.sessions.agent-turn.interrupt"
});

const UI_ONLY = "stays in the Vibe64 editor: the person does it there, signed in";
/** What has no tool, by the names an agent may try, and why. */
const REFUSED_TOOLS = Object.freeze({
  grant_access: `Granting access, such as a ticket's Allow, ${UI_ONLY}.`,
  read_secret: `Reading secrets ${UI_ONLY}.`,
  set_secret: "A secret is never a tool argument: ask for it with request_secret, which the person answers on Vibe64's own page.",
  read_env: `Env values ${UI_ONLY}.`,
  set_env: `Env values ${UI_ONLY}.`,
  publish: `Publishing ${UI_ONLY}.`,
  deploy_staging: `Publishing to Staging ${UI_ONLY}.`,
  deploy_production: `Deploying to Production ${UI_ONLY}.`,
  release: `Releases ${UI_ONLY}.`,
  change_account: `Account changes ${UI_ONLY}.`,
  billing: `Billing ${UI_ONLY}.`,
  change_permissions: `Permission changes ${UI_ONLY}.`
});
// A secret is never a tool argument: an argument by any of these names is refused (secretArgumentRefusal) wherever it
// appears.
const SECRET_ARGUMENT = /^(secret|secretValue|value|password|passphrase|token|apiKey|api_key|privateKey|private_key|credential|credentials)$/iu;
const CONDITIONS = Object.freeze({
  reply: "the chat's next reply (the reply's text is in the event)",
  question: "the chat asks the person something (its questions and options are in the event)",
  finished: "the AI's current work finishes, including the background commands it waits on, such as the plan's full test suite",
  failure: "the chat fails, is interrupted or needs attention",
  save: "the session's Save finishes, fails or starts"
});

// A stopped plan's buttons above the message box, sent as they send them (useVibe64Passes.js planRetry and planFix):
// the router decides, as for the person's press, whether the plan is stopped and where it goes on.
const PLAN_BUTTONS = Object.freeze({
  retry: { passAction: "continue", message: "Resume the plan where it stopped.", verb: "Plan retried" },
  fix: { passAction: "fix", message: "Fix what stopped the plan.", verb: "Plan fix started" }
});

const MAX_TEXT = 20000;
const MAX_LIST_SESSIONS = 30;
const SESSION_READS_AT_ONCE = 4;

const stringField = (description, extra = {}) => ({ type: "string", description, ...extra });
const PROJECT = stringField("The project's slug, as list_projects gives it.", { minLength: 1, maxLength: 200 });
const SESSION = stringField("The session's ID, as list_sessions gives it.", { minLength: 1, maxLength: 200 });
const object = (properties, required = []) => ({ type: "object", properties, required, additionalProperties: false });

class ToolRefusal extends Error {}
const refuse = message => new ToolRefusal(message);

function text(args, key, { required = true, max = 200 } = {}) {
  const value = typeof args[key] === "string" ? args[key].trim() : "";
  if (required && !value) throw refuse(`${key} is required.`);
  if (value.length > max) throw refuse(`${key} is longer than ${max} characters.`);
  return value;
}

function findSecretArgument(value, depth = 0) {
  if (!value || typeof value !== "object" || depth > 4) return "";
  for (const [key, item] of Object.entries(value)) {
    if (SECRET_ARGUMENT.test(key)) return key;
    const nested = findSecretArgument(item, depth + 1);
    if (nested) return nested;
  }
  return "";
}

/** The messages of a conversation log, oldest first, as the chat shows them. */
function chatMessages(conversationLog) {
  const turns = Array.isArray(conversationLog) ? conversationLog : conversationLog?.turns || [];
  return turns.flatMap(turn => (turn.messages || []).map(message => ({
    id: String(message.messageId || message.id || ""),
    turnId: String(turn.turnId || ""),
    role: String(message.role || ""),
    text: String(message.text || "").slice(0, MAX_TEXT),
    ...(message.status ? { status: String(message.status) } : {}),
    ...(message.at || message.createdAt ? { at: String(message.at || message.createdAt) } : {})
  }))).filter(message => message.text);
}

/**
 * The questions the chat waits on the person for, as its question panel offers them: numbered questions with their
 * options, or one set of answer choices.
 */
function pendingQuestions(conversationLog) {
  const asked = latestAssistantQuestionsAwaitingUserReply(conversationLog);
  if (!asked) return null;
  const numbered = parseNumberedQuestionPrompt(asked).questions || [];
  if (numbered.length) {
    return {
      kind: "numbered",
      questions: numbered.map(question => ({
        number: question.number,
        question: question.label,
        options: (question.choices || []).map(choice => ({ option: String(choice.value), label: String(choice.label || choice.value) }))
      })),
      text: asked
    };
  }
  const choices = parseAnswerChoicePrompt(asked).choices || [];
  return choices.length
    ? { kind: "choices", options: choices.map(choice => ({ option: String(choice.value), label: String(choice.label || choice.value) })), text: asked }
    : null;
}

function questionsIn(answer) {
  return Boolean((parseNumberedQuestionPrompt(answer).questions || []).length || (parseAnswerChoicePrompt(answer).choices || []).length);
}

function matchChoice(choices, wanted) {
  const value = String(wanted || "").trim().toLowerCase();
  return (choices || []).find(choice => [choice.value, choice.selectLabel, choice.label]
    .some(item => String(item || "").trim().toLowerCase() === value)) || null;
}

/**
 * The state a session's chat is in, from Colleague's own reading of it.
 * @param {object} observation conversationObservation's answer
 */
function chatState(observation) {
  if (observation.status === "archived") return "archived";
  if (observation.status === "background") return "background";
  if (observation.working) return "working";
  if (observation.needsUser || questionsIn(observation.answer)) return "waiting-for-person";
  if (["failed", "interrupted", "cancelled", "uncertain"].includes(observation.status) || observation.error) return "failed";
  // Its plan waits for something outside the chat (waitsFor, "Waiting for: <what>"), not for the person: not finished,
  // and the next message carries it on.
  if (observation.waitsFor) return "idle";
  return observation.settled ? "finished" : "idle";
}

// How long a client may take to show a secure request's link (MCP URL elicitation): the SDK's own default.
const ELICIT_TIMEOUT_MS = 60_000;

/** Why a tool failed, in one line the agent can pass on: the error's own message, never its stack. */
function failureReason(error) {
  const reason = String(error?.message || "").replace(/\s+/gu, " ").trim().replace(/[.!]+$/u, "");
  return (reason || "an unexpected error").slice(0, 300);
}

/**
 * @param {object} dependencies
 * @param {import("@jskit-ai/kernel/server/types").ActionCatalogue} dependencies.actions
 * @param {import("../types.js").WatchReading} dependencies.watchReading
 * @param {ReturnType<typeof import("./mcpWatches.js").createMcpWatches>} dependencies.watches
 * @param {(access: object) => Promise<object>} dependencies.personContext the person's action context, or a refusal
 * @param {(access: object) => Promise<object | null>} dependencies.personActor the person as the host resolves them now
 * @param {string} dependencies.projectsListAction the host's list of the projects a person may open
 * @param {() => string | null} dependencies.projectsListScope the project that list runs in (null: none, "": no project yet)
 * @param {object} dependencies.secureRequests the secure requests owner (vibe64.secure-requests)
 * @param {number} [dependencies.elicitTimeoutMs] how long a client may take to show a secure request's link
 * @param {import("@jskit-ai/kernel/server/types").RuntimeLogger} dependencies.logger
 */
function createMcpTools({
  actions,
  watchReading,
  watches,
  personContext,
  personActor,
  projectsListAction,
  projectsListScope,
  secureRequests,
  elicitTimeoutMs = ELICIT_TIMEOUT_MS,
  logger
}) {
  async function run(call, actionId, input, { projectSlug = "", orchestrator = false } = {}) {
    const context = await personContext(call.access);
    const result = await actions.execute({
      actionId,
      input,
      context: {
        ...context,
        ...(projectSlug ? { projectSlug } : {}),
        ...(orchestrator ? { orchestrator: { client: call.access.clientName, forPerson: call.access.person.displayName } } : {})
      }
    });
    if (result?.ok === false) throw refuse(String(result.error || result.errors?.[0]?.message || "Vibe64 refused this."));
    return result;
  }

  function audit(call, event, fields, verb) {
    logOperationalEvent(logger, "info", {
      event: `vibe64.colleague.mcp.${event}`,
      via: "mcp",
      actor: call.access.person.username || call.access.person.key,
      client: call.access.clientName,
      ...fields
    }, `${verb} via MCP by ${call.access.person.displayName || call.access.person.username || "the local person"}.`);
  }

  async function readLog(call, projectSlug, sessionId, limit = 20) {
    const log = await run(call, ACTIONS.CONVERSATION_LOG_READ, { sessionId, limit: String(limit) }, { projectSlug });
    return log.conversationLog || [];
  }

  async function sessionState(call, projectSlug, session) {
    const sessionId = String(session.sessionId || "");
    const context = { ...await personContext(call.access), projectSlug };
    const [observed, work] = await Promise.allSettled([
      watchReading.readWatch({ projectSlug, sessionId, conversationId: "", condition: "finished" }, context),
      run(call, ACTIONS.SESSION_WORK_INSPECT, { sessionId }, { projectSlug })
    ]);
    const observation = observed.status === "fulfilled" ? observed.value : null;
    return {
      sessionId,
      name: String(session.name || session.title || session.label || ""),
      state: observation ? chatState(observation) : "unknown",
      ...(observation?.error ? { error: observation.error } : {}),
      ...(observation?.needsUser ? { needsUser: true } : {}),
      ...(observation?.waitsFor ? { waitsFor: observation.waitsFor } : {}),
      ...(observation && questionsIn(observation.answer) ? { question: observation.answer.slice(0, 2000) } : {}),
      saved: work.status === "fulfilled" ? work.value.unsaved !== true : null,
      behindMain: work.status === "fulfilled" ? Boolean(work.value.newerSaved) : null
    };
  }

  // No submission kind: an idle chat starts a turn with it, and a working AI gets it in its running turn, as Steer
  // gives it, reading it at its next step. A "send" would be refused while a turn runs.
  async function send(call, projectSlug, sessionId, message, event) {
    const result = await run(call, ACTIONS.MESSAGE_SEND, {
      sessionId,
      messageId: `mcp-${randomUUID()}`,
      message
    }, { projectSlug, orchestrator: true });
    audit(call, event, { projectSlug, sessionId }, event === "answer" ? "Question answered" : "Message sent");
    return {
      ok: true,
      messageId: String(result.messageId || ""),
      ...(result.approvalId ? { waitingForApproval: true, note: "The workspace owner approves this message before it reaches the AI." } : {}),
      ...(result.held || result.status === "held" ? { held: true } : {})
    };
  }

  /**
   * A tool that needs the person (a secret, or a confirmation) answers with MCP's URL elicitation: the secure
   * requests owner opens a one-time Vibe64 page for the person this call acts for, the client shows its link, the
   * person answers there, and the result tells only the request's state and its one-line outcome, never a value.
   * A client without URL elicitation gets MCP's URL elicitation required error carrying the same link. A client with it
   * is told when the request ends (set, refused, declined or expired), whenever that is: MCP's
   * notifications/elicitation/complete with the elicitation's id, so a client that shows the link until the page is
   * done stops waiting, whether this call still waits or has answered pending.
   * @param {object} call
   * @param {object} ask the secure request: kind, projectSlug, purpose, and its secret or confirmation
   * @param {string} message what the client shows beside the link
   */
  async function viaSecureRequest(call, ask, message) {
    const [actor, context] = await Promise.all([personActor(call.access), personContext(call.access)]);
    const { request, path } = await secureRequests.create({
      ...ask,
      asker: { kind: "mcp", name: call.access.clientName.slice(0, 80) }
    }, { actor, context });
    const url = new URL(path, call.origin).href;
    if (!call.server.getClientCapabilities()?.elicitation?.url) {
      throw new UrlElicitationRequiredError([{ mode: "url", message, url, elicitationId: request.id }]);
    }
    // Not this call's signal: the request outlives a call that answers pending. A connection closed meanwhile is told
    // nothing, which is no failure.
    void secureRequests.waitForOutcome(request.id, { actor })
      .then(() => call.server.createElicitationCompletionNotifier(request.id)())
      .catch(() => {});
    let shown;
    try {
      const elicitation = { mode: "url", message, url, elicitationId: request.id };
      shown = await call.server.elicitInput(elicitation, { signal: call.signal, timeout: elicitTimeoutMs });
    } catch (error) {
      // A client that declares URL elicitation but doesn't show the link in time (6 Dec 2026, an orchestrator's): the
      // request was made and waits on its page, so the agent gives the person the link, as a client without it does.
      if (error?.code !== ErrorCode.RequestTimeout) throw error;
      const seconds = String(Math.round(elicitTimeoutMs / 100) / 10);
      return {
        requestId: request.id,
        state: "pending",
        url,
        outcome: `${call.access.clientName} didn't show the person the link within ${seconds} s, so the request waits on its page `
          + `until it expires: give the person ${url}. Its outcome: watch it (source secure-request, input requestId) or read_request.`
      };
    }
    if (shown.action !== "accept") {
      return { requestId: request.id, state: "pending", outcome: "The link was not opened; the request waits on its page until it expires." };
    }
    const { request: answered } = await secureRequests.waitForOutcome(request.id, { actor, signal: call.signal });
    audit(call, `secure-request.${ask.kind}`, { projectSlug: ask.projectSlug, state: answered.state }, `Secure request ${answered.state}`);
    return { requestId: request.id, state: answered.state, outcome: answered.outcome || "" };
  }

  const tools = [
    {
      name: "list_projects",
      title: "List projects",
      description: "List the projects you may open in this Vibe64 workspace.",
      inputSchema: object({}),
      annotations: { readOnlyHint: true },
      async run(call) {
        const scope = projectsListScope();
        if (scope === "") return { projects: [] };
        const result = await run(call, projectsListAction, {}, { projectSlug: scope || "" });
        return {
          projects: (result.projects || []).map(project => ({
            slug: String(project.slug || ""),
            name: String(project.name || project.title || project.slug || "")
          })).filter(project => project.slug)
        };
      }
    },
    {
      name: "list_sessions",
      title: "List sessions",
      description: "List a project's open sessions, each with its chat's state (working, background (waiting on background commands, such as the " +
        "plan's full test suite), waiting-for-person with its question or its stopped plan, finished, failed, idle (its plan waits for something " +
        "outside the chat, which waitsFor names as \"Waiting for: <what>\"; the next message the session receives carries it on); needsUser " +
        "when the chat waits for the person: a question, or a plan stopped until their Retry or Fix it, whose waitsFor says why it stopped), " +
        "whether its work is saved, and whether it is behind main.",
      inputSchema: object({ projectSlug: PROJECT }, ["projectSlug"]),
      annotations: { readOnlyHint: true },
      async run(call, args) {
        const projectSlug = text(args, "projectSlug");
        const listed = await run(call, ACTIONS.SESSIONS_LIST, {}, { projectSlug });
        const sessions = (listed.sessions || []).slice(0, MAX_LIST_SESSIONS);
        // A few sessions at a time: each reading inspects its chat and its work (Git) under the person's access.
        const states = [];
        for (let index = 0; index < sessions.length; index += SESSION_READS_AT_ONCE) {
          const batch = sessions.slice(index, index + SESSION_READS_AT_ONCE);
          states.push(...await Promise.all(batch.map(session => sessionState(call, projectSlug, session))));
        }
        return { projectSlug, sessions: states };
      }
    },
    {
      name: "read_chat",
      title: "Read a chat",
      description: "Read a session's chat: its recent messages (after the `since` cursor when given), whether the AI is working, " +
        "whether the session is waiting on background commands, such as the plan's full test suite (background), " +
        "the questions it waits on the person for, with their options, and needsUser with waitsFor when its plan stopped until " +
        "their Retry or Fix it, or waitsFor alone when its plan waits for something outside the chat, which the next message carries " +
        "on. Pass the returned cursor as `since` next time.",
      inputSchema: object({
        projectSlug: PROJECT,
        sessionId: SESSION,
        since: stringField("The cursor a previous read_chat returned: only newer messages come back.", { maxLength: 300 }),
        limit: { type: "integer", minimum: 1, maximum: 50, description: "How many recent turns to read (default 10)." }
      }, ["projectSlug", "sessionId"]),
      annotations: { readOnlyHint: true },
      async run(call, args) {
        const projectSlug = text(args, "projectSlug");
        const sessionId = text(args, "sessionId");
        const since = text(args, "since", { required: false, max: 300 });
        const limit = Number.isInteger(args.limit) ? Math.min(50, Math.max(1, args.limit)) : 10;
        const [log, session] = await Promise.all([
          readLog(call, projectSlug, sessionId, limit),
          run(call, ACTIONS.SESSION_INSPECT, { sessionId }, { projectSlug })
        ]);
        const messages = chatMessages(log);
        const after = since ? messages.findIndex(message => message.id === since) : -1;
        const shown = after >= 0 ? messages.slice(after + 1) : messages;
        const turn = session.agentSession?.turn;
        const waits = sessionWaitsForPerson(session);
        return {
          projectSlug,
          sessionId,
          working: Boolean(turn?.active),
          background: session.planChecking === true,
          ...(waits.needsPerson ? { needsUser: true } : {}),
          ...(waits.waitsFor ? { waitsFor: waits.waitsFor } : {}),
          ...(session.agentSession?.error || turn?.error ? { error: String(session.agentSession?.error || turn?.error) } : {}),
          messages: shown,
          pendingQuestions: pendingQuestions(log),
          cursor: messages.at(-1)?.id || since || ""
        };
      }
    },
    {
      name: "send_message",
      title: "Send a message",
      description: "Send a message to a session's chat, exactly as if typed: an idle AI starts on it; while the AI works it " +
        "joins the running turn, as Steer does, and the AI reads it at its next step. The chat shows it as from the " +
        "orchestrator, for you.",
      inputSchema: object({
        projectSlug: PROJECT,
        sessionId: SESSION,
        message: stringField("What to tell the session's AI.", { minLength: 1, maxLength: MAX_TEXT })
      }, ["projectSlug", "sessionId", "message"]),
      async run(call, args) {
        return send(call, text(args, "projectSlug"), text(args, "sessionId"), text(args, "message", { max: MAX_TEXT }), "send");
      }
    },
    {
      name: "answer_question",
      title: "Answer a question",
      description: "Answer the questions a session's chat waits on, as its question panel does: each by its number with one " +
        "of its options (or your own words), plus optional context. read_chat lists them.",
      inputSchema: object({
        projectSlug: PROJECT,
        sessionId: SESSION,
        answers: {
          type: "array",
          minItems: 1,
          maxItems: 20,
          items: object({
            number: { type: "integer", minimum: 1, description: "The question's number (1 when the chat offers one set of choices)." },
            option: stringField("The chosen option, as read_chat lists it.", { maxLength: 200 }),
            answer: stringField("Your own words, when no option fits.", { maxLength: 4000 })
          }, ["number"])
        },
        context: stringField("Anything to add after the answers.", { maxLength: 4000 })
      }, ["projectSlug", "sessionId", "answers"]),
      async run(call, args) {
        const projectSlug = text(args, "projectSlug");
        const sessionId = text(args, "sessionId");
        const extra = text(args, "context", { required: false, max: 4000 });
        const asked = latestAssistantQuestionsAwaitingUserReply(await readLog(call, projectSlug, sessionId));
        if (!asked) throw refuse("This chat is not waiting on a question. read_chat shows what it says.");
        const answers = Array.isArray(args.answers) ? args.answers : [];
        const numbered = parseNumberedQuestionPrompt(asked).questions || [];
        let message;
        if (numbered.length) {
          const values = {};
          for (const question of numbered) {
            const given = answers.find(item => item?.number === question.number);
            const choice = given?.option ? matchChoice(question.choices, given.option) : null;
            if (given?.option && !choice) {
              throw refuse(`Question ${question.number} offers ${(question.choices || []).map(item => item.value).join(", ")}.`);
            }
            const value = choice ? String(choice.value) : String(given?.answer || "").trim();
            if (!value) throw refuse(`Answer question ${question.number}: ${question.label}`);
            values[question.name] = value;
          }
          message = [numberedQuestionSubmissionText(numbered, values), extra].filter(Boolean).join("\n\n");
        } else {
          const choices = parseAnswerChoicePrompt(asked).choices || [];
          const given = answers[0] || {};
          const choice = given.option ? matchChoice(choices, given.option) : null;
          if (given.option && !choice) throw refuse(`The chat offers ${choices.map(item => item.value).join(", ")}.`);
          message = (choice ? String(choice.value) : String(given.answer || "").trim()) || extra;
          if (!message) throw refuse("Choose one of the chat's options, or answer in your own words.");
        }
        return send(call, projectSlug, sessionId, message, "answer");
      }
    },
    {
      name: "stop_turn",
      title: "Stop the AI",
      description: "Stop a session's running AI turn, as its Stop button does.",
      inputSchema: object({ projectSlug: PROJECT, sessionId: SESSION }, ["projectSlug", "sessionId"]),
      annotations: { destructiveHint: true },
      async run(call, args) {
        const projectSlug = text(args, "projectSlug");
        const sessionId = text(args, "sessionId");
        const result = await run(call, ACTIONS.TURN_INTERRUPT, { sessionId }, { projectSlug });
        audit(call, "stop", { projectSlug, sessionId }, "Turn stopped");
        return { ok: true, stopped: result.interrupted !== false };
      }
    },
    {
      name: "retry_plan",
      title: "Retry or fix a stopped plan",
      description: "Press a stopped plan's Retry or Fix it, as the buttons above its message box do, when the person asks: " +
        "retry goes on where the plan stopped (its next turn, or its final check again); fix builds again, the AI told what " +
        "stopped it. While the chat's AI works on a turn that builds work, it joins that turn, as a message does, and the " +
        "plan builds again with it; any other running turn, or a retry whose next step is the final check, refuses it until " +
        "that turn ends. A plan that is building or checking refuses it.",
      inputSchema: object({
        projectSlug: PROJECT,
        sessionId: SESSION,
        action: stringField("retry (the default) or fix.", { enum: Object.keys(PLAN_BUTTONS) })
      }, ["projectSlug", "sessionId"]),
      async run(call, args) {
        const projectSlug = text(args, "projectSlug");
        const sessionId = text(args, "sessionId");
        const action = text(args, "action", { required: false }) || "retry";
        if (!Object.hasOwn(PLAN_BUTTONS, action)) throw refuse("Choose retry or fix.");
        const button = PLAN_BUTTONS[action];
        const result = await run(call, ACTIONS.MESSAGE_SEND, {
          sessionId,
          messageId: `mcp-${randomUUID()}`,
          message: button.message,
          passAction: button.passAction,
          submissionKind: "send"
        }, { projectSlug, orchestrator: true });
        audit(call, `plan.${action}`, { projectSlug, sessionId }, button.verb);
        return {
          ok: true,
          messageId: String(result.messageId || ""),
          ...(result.approvalId ? { waitingForApproval: true, note: "The workspace owner approves this before the plan goes on." } : {})
        };
      }
    },
    {
      name: "watch",
      title: "Watch",
      description: "Be told when something happens, as an MCP notification on this connection (notifications/message, logger " +
        "\"vibe64.watch\") and in wait_for_events. A session's chat: " +
        Object.entries(CONDITIONS).map(([name, what]) => `${name} (${what})`).join(", ") +
        ". Or a watch source (list_watch_sources), such as a project's release. A watch only reports; it never acts.",
      inputSchema: object({
        projectSlug: PROJECT,
        sessionId: { ...SESSION, description: "The session whose chat to watch (not for a watch source)." },
        condition: stringField("reply, question, finished, failure or save for a chat; one of the source's conditions for a source.", { minLength: 1, maxLength: 64 }),
        source: stringField("A watch source's name, from list_watch_sources.", { maxLength: 64 }),
        input: { type: "object", additionalProperties: { type: "string" }, description: "The source's input, besides projectSlug." },
        once: { type: "boolean", description: "End after the first report (default true)." }
      }, ["projectSlug", "condition"]),
      annotations: { readOnlyHint: true },
      async run(call, args) {
        return { watch: await watches.create(call.session, call.access, args) };
      }
    },
    {
      name: "unwatch",
      title: "Stop watching",
      description: "End one of this connection's watches.",
      inputSchema: object({ watchId: stringField("The watch's ID.", { minLength: 1, maxLength: 100 }) }, ["watchId"]),
      async run(call, args) {
        return { ok: watches.cancel(call.session, text(args, "watchId", { max: 100 })) };
      }
    },
    {
      name: "list_watches",
      title: "List watches",
      description: "This connection's watches and what each waits for.",
      inputSchema: object({}),
      annotations: { readOnlyHint: true },
      async run(call) {
        return { watches: watches.list(call.session) };
      }
    },
    {
      name: "list_watch_sources",
      title: "List watch sources",
      description: "What else can be watched besides a chat (such as a project's release), with each one's input and conditions.",
      inputSchema: object({}),
      annotations: { readOnlyHint: true },
      async run() {
        return { sources: watches.sources() };
      }
    },
    {
      name: "wait_for_events",
      title: "Wait for events",
      description: "For a client that does not show MCP notifications: answers with this connection's watch events as soon as " +
        "there are any (at once if some are waiting), or empty after the timeout.",
      inputSchema: object({
        timeoutSeconds: { type: "integer", minimum: 1, maximum: 600, description: "How long to wait (default 300)." }
      }),
      annotations: { readOnlyHint: true },
      async run(call, args) {
        const seconds = Number.isInteger(args.timeoutSeconds) ? args.timeoutSeconds : 300;
        return { events: await watches.next(call.session, { timeoutMs: seconds * 1000, signal: call.signal }) };
      }
    },
    {
      name: "save_session",
      title: "Save a session",
      description: "Ask the person to confirm Saving a session: they confirm on a one-time Vibe64 page this answer links to " +
        "(MCP URL elicitation), and you are told only the outcome.",
      inputSchema: object({ projectSlug: PROJECT, sessionId: SESSION }, ["projectSlug", "sessionId"]),
      run(call, args) {
        const projectSlug = text(args, "projectSlug");
        const sessionId = text(args, "sessionId");
        const message = `${call.access.clientName} asks you to confirm saving this session.`;
        return viaSecureRequest(call, {
          kind: "confirmation",
          projectSlug,
          purpose: `Save session ${sessionId}`,
          confirmation: { action: "save", sessionId }
        }, message);
      }
    },
    {
      name: "read_request",
      title: "Read a request",
      description: "A secure request's state by the requestId save_session or request_secret answered: pending, set, confirmed, " +
        "declined, refused, failed or expired, with its one-line outcome; never a value. Only the person it asks can read it.",
      inputSchema: object({ requestId: stringField("The requestId the request answered.", { minLength: 1, maxLength: 100 }) }, ["requestId"]),
      annotations: { readOnlyHint: true },
      async run(call, args) {
        const { request } = await secureRequests.read(text(args, "requestId", { max: 100 }), { actor: await personActor(call.access) });
        return { requestId: request.id, state: request.state, outcome: request.outcome || "" };
      }
    },
    {
      name: "request_secret",
      title: "Request a secret",
      description: "Ask the person for a secret value (an API key, a password): they enter it on a one-time Vibe64 page this " +
        "answer links to (MCP URL elicitation), it goes straight to its destination, and you are told only whether it was set.",
      inputSchema: object({
        projectSlug: PROJECT,
        name: stringField("The value's name, for example STRIPE_SECRET_KEY.", { minLength: 1, maxLength: 128 }),
        purpose: stringField("What it is for, in a sentence the person reads.", { minLength: 1, maxLength: 200 }),
        destination: {
          type: "string",
          enum: ["session", "development", "staging", "production"],
          description: "Where it goes: the session AI's private file (session, with sessionId), the project's Development or " +
            "Staging Env, or Production secrets at the host's provider."
        },
        sessionId: { ...SESSION, description: "The session that needs it, for the session destination." }
      }, ["projectSlug", "name", "purpose", "destination"]),
      run(call, args) {
        const projectSlug = text(args, "projectSlug");
        const name = text(args, "name", { max: 128 });
        return viaSecureRequest(call, {
          kind: "secret",
          projectSlug,
          purpose: text(args, "purpose", { max: 200 }),
          secret: { name, destination: text(args, "destination", { max: 64 }), sessionId: text(args, "sessionId", { required: false }) }
        }, `${call.access.clientName} asks you for ${name}.`);
      }
    }
  ];
  const byName = new Map(tools.map(tool => [tool.name, tool]));

  function list() {
    return tools.map(({ name, title, description, inputSchema, annotations }) => ({
      name,
      title,
      description,
      inputSchema,
      ...(annotations ? { annotations } : {})
    }));
  }

  const textResult = (value, isError = false) => ({
    content: [{ type: "text", text: typeof value === "string" ? value : JSON.stringify(value) }],
    ...(isError ? { isError: true } : { structuredContent: value })
  });

  /**
   * Runs one tool call; a refusal or failure is the tool's error result, which the model reads.
   * @param {string} name
   * @param {object} args
   * @param {object} call the connection's access, session, server, origin and the request's signal
   */
  async function callTool(name, args = {}, call) {
    const tool = byName.get(name);
    if (!tool) {
      return textResult(REFUSED_TOOLS[name] || `Vibe64 has no tool ${name}. tools/list lists what an agent can do here.`, true);
    }
    const secretArgument = findSecretArgument(args);
    if (secretArgument) return textResult(secretArgumentRefusal([secretArgument]).error, true);
    try {
      return textResult(await tool.run(call, args));
    } catch (error) {
      if (error instanceof UrlElicitationRequiredError) throw error;
      if (error instanceof ToolRefusal || error?.statusCode && error.statusCode < 500) {
        return textResult(String(error.message || "Vibe64 refused this."), true);
      }
      logger.warn({ error, tool: name }, "A Colleague MCP tool failed.");
      return textResult(`Vibe64 could not complete this: ${failureReason(error)}. Try again; if it keeps failing, tell the person.`, true);
    }
  }

  return Object.freeze({
    list,
    callTool,
    conditions: CONDITIONS
  });
}

export { ELICIT_TIMEOUT_MS, createMcpTools, chatState, pendingQuestions, questionsIn, REFUSED_TOOLS };
