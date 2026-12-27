import { randomUUID } from "node:crypto";
import { AppError } from "@jskit-ai/kernel/server/runtime";
import { throwIfAgentWriteBusy } from "@local/vibe64-runtime/server/agentWriteLock";
import { AI_TASK_PHASES, AI_TASK_REASONS, aiTaskEnded } from "../shared/aiTaskPhases.js";
import { createAiTaskKinds } from "./aiTaskKinds.js";
import { createAiTask } from "./aiTaskMachine.js";
import { createAiTaskRunner } from "./aiTaskRunner.js";
import { recordSessionTimelineEvent, timelineActor } from "@local/vibe64-core/server/sessionTimeline";

/** @typedef {import("./types.js").AiTask} AiTask */
/** @typedef {import("@jskit-ai/kernel/server/types").RuntimeLogger} RuntimeLogger */
/** @typedef {import("@local/vibe64-core/server/types").PublishSessionChanged} PublishSessionChanged */
/** @typedef {import("@local/vibe64-database-tools/server/types").DatabaseToolsService} DatabaseToolsService */
/** @typedef {import("@local/vibe64-pages/server/types").PagesService} PagesService */
/** @typedef {import("@local/vibe64-project/server/types").ProjectService} ProjectService */
/** @typedef {import("@local/vibe64-sessions/server/types").SessionsService} SessionsService */
/** @typedef {import("@local/vibe64-terminals/server/types").TerminalsService} TerminalsService */

const taskClosed = () => new AppError(404, "This AI task has been closed.", { code: "vibe64_ai_task_closed" });
const taskIdTaken = taskId => new AppError(409, "Another chat in this session already has this task's id.", {
  code: "vibe64_ai_task_id_taken",
  details: { taskId }
});
// Why a task's chat takes no message now, by the phase that refuses it.
const NOT_LISTENING = Object.freeze({
  [AI_TASK_PHASES.CHECKING]: "Wait for Vibe64 to finish checking before you send a message.",
  [AI_TASK_PHASES.CANCELLING]: "This task is being cancelled, so it takes no more messages.",
  ended: "This task has ended, so it takes no more messages."
});

// How a fix that ended Not done ended, when its own message says nothing (a Cancel, say).
const NOT_DONE_WORDS = Object.freeze({
  [AI_TASK_REASONS.CANCELLED]: "it was cancelled"
});
// How Fix Update ended when it never reached Done or Not done.
const REPAIR_GONE = "it was closed before it ended";
const REPAIR_STOPPED = "the server stopped while it ran; it carries on after the restart, and the Save is yours to choose then";

/**
 * A person as a task shows them; the rest of their identity stays on the server.
 * @param {{ id?: string | number, preferredName?: string, displayName?: string, username?: string } | null} user
 */
function taskPerson(user) {
  if (!user) return null;
  return { id: String(user.username || user.id || user.email || ""), name: user.preferredName || user.displayName || user.name || user.username || "" };
}

/**
 * What a browser sees of a task: never the prompts it was given.
 * @param {{ conversationId: string, task: AiTask }} record
 */
function presentAiTask({ conversationId, task }) {
  const {
    input: _input, pending, problem, startedBy, cancelledBy: _cancelledBy, endedBy, turn: _turn, doneMessage: _doneMessage,
    interruptions: _interruptions, ...shown
  } = task;
  return {
    ...shown,
    id: conversationId,
    problem: { key: problem.key, summary: problem.summary, details: problem.details },
    checkRunning: pending?.effect === "check",
    conflictReview: problem.facts.reviewId || "",
    conflictPaths: problem.facts.paths || [],
    startedBy: taskPerson(startedBy),
    endedBy: taskPerson(endedBy)
  };
}

/**
 * A task's window in its session's timeline (`vibe64 timeline`): started, a
 * cancel asked for, or closed, and by whom. Its turns are those of the
 * temporary chat it runs in.
 * @param {string} sessionId
 * @param {"task-started" | "cancel-requested" | "task-closed"} event
 * @param {string} taskId
 * @param {object | null} vibe64User
 * @param {{ operation?: string, projectRuntimeRoot?: string }} [details]
 */
function recordTaskTimeline(sessionId, event, taskId, vibe64User, { projectRuntimeRoot, ...fields } = {}) {
  recordSessionTimelineEvent(sessionId, {
    kind: event === "cancel-requested" ? "turn" : "conversation",
    event,
    chat: "ai-task",
    conversation: taskId,
    by: timelineActor(vibe64User),
    ...fields
  }, { projectRuntimeRoot });
}

/**
 * Every AI task of a session: the one Vibe64 is doing, and any that ended and waits for Close.
 * @param {object} dependencies
 * @param {DatabaseToolsService} dependencies.databaseTools
 * @param {readonly import("./types.js").AiTaskKind[]} dependencies.hostKinds the host's own kinds
 * @param {RuntimeLogger} dependencies.logger
 * @param {PagesService} dependencies.pages
 * @param {ProjectService} dependencies.project
 * @param {PublishSessionChanged} dependencies.publishSessionChanged
 * @param {SessionsService} dependencies.sessions
 * @param {TerminalsService} dependencies.terminals
 */
function createAiTasksService({
  databaseTools, hostKinds, logger, pages, project, publishSessionChanged, sessions, terminals
}) {
  const kinds = createAiTaskKinds({ databaseTools, hostKinds, pages, project, sessions, terminals });
  const runner = createAiTaskRunner({ kinds, logger, project, publishSessionChanged, terminals, present: presentAiTask });

  async function taskRecords(sessionId) {
    const { store } = await project.createRuntimeWithoutSource();
    return (await store.listSessionConversations(sessionId)).filter(record => record.task && record.state !== "closing");
  }

  async function taskRecord(sessionId, taskId) {
    const { store } = await project.createRuntimeWithoutSource();
    const record = await store.readSessionConversation(sessionId, taskId);
    if (!record?.task) throw taskClosed();
    return record;
  }

  /**
   * One open task per session, whatever its kind and whoever started it.
   * @param {object} record
   */
  function openTaskRefusal(record) {
    return new AppError(409, kinds[record.task.kind].busy, {
      code: "vibe64_ai_task_open",
      details: { taskId: record.conversationId }
    });
  }

  async function list(sessionId, { vibe64User = null } = {}) {
    const records = await taskRecords(sessionId);
    if (records.some(record => record.task.active)) void runner.wake(sessionId);
    return { ok: true, tasks: records.map(presentAiTask), viewerId: taskPerson(vibe64User)?.id || "" };
  }

  async function read(sessionId, { taskId }) {
    const record = await taskRecord(sessionId, taskId);
    if (record.task.active) void runner.wake(sessionId);
    return { ok: true, task: presentAiTask(record) };
  }

  async function closeEnded(sessionId, record, vibe64User) {
    // Terminals answers a busy session as a value: a Close that removed nothing is refused, as a retryable 409.
    throwIfAgentWriteBusy(await terminals.deleteTemporaryConversation(sessionId, { conversationId: record.conversationId }));
    recordTaskTimeline(sessionId, "task-closed", record.conversationId, vibe64User);
    runner.forget(record.conversationId);
    await publishSessionChanged(sessionId, {
      reason: "ai-task-changed",
      payload: { aiTaskClosed: { ...presentAiTask(record), closedBy: taskPerson(vibe64User) } }
    });
  }

  /**
   * Opens this problem's task. The same problem reopens the open task; another open task refuses
   * it; one that has ended and only waits for Close is closed first. A caller that names the task, as
   * Colleague does so a retry is safe, gets that task back while it exists. The person's own press of the open
   * task's problem gives it what the kind reads of their press (`pressed`), and runs again a check that refused it.
   * A kind whose check does an act only the person does (personAct: Fix Save's check runs Save) is refused, before
   * anything is read, to every start but the person's own press: Colleague, an automation or another session never
   * opens one, so its act never runs without the person's yes.
   * A press of an ended task's button (See result, `showEnded`) gets that ended task back while its kind has no problem
   * now or still has the task's own; a newer problem closes it and starts its fix like any other start.
   * @param {string} sessionId
   * @param {{ kind: string, input?: object, taskId?: string, vibe64User?: object | null, byPerson?: boolean,
   *   showEnded?: boolean }} request
   *   byPerson: the person's own press started it (personTyped), which a kind's problem may count as their yes
   */
  async function start(sessionId, {
    kind: kindId, input = {}, taskId: requestedId = "", vibe64User = null, byPerson = false, showEnded = false
  }) {
    const kind = kinds[kindId];
    if (!kind) throw new AppError(400, "Vibe64 has no such AI task.", { code: "vibe64_ai_task_kind_unknown" });
    if (kind.personAct && byPerson !== true) {
      throw new AppError(403, `Only the person starts ${kind.title}, with its button: when its AI is done, Vibe64 runs ` +
        `${kind.personAct}, which only the person's own press says yes to. Nothing started.`, { code: "vibe64_ai_task_person_only" });
    }
    const records = await taskRecords(sessionId);
    const named = requestedId && records.find(record => record.conversationId === requestedId);
    if (named) return { ok: true, task: presentAiTask(named) };
    const runtime = await project.createRuntimeWithoutSource();
    // Read before anything changes: the store refuses an id it can't keep, and another chat, or a task still closing,
    // may hold this one.
    if (requestedId && await runtime.store.readSessionConversation(sessionId, requestedId)) throw taskIdTaken(requestedId);
    const open = records.find(record => !aiTaskEnded(record.task));
    const ended = showEnded === true && !open && records.find(record => record.task.kind === kind.id);
    const problem = await kind.problem({ runtime, sessionId, vibe64User, byPerson: byPerson === true }, input).catch((error) => {
      if (open?.task.kind === kind.id || ended) return null;
      throw error;
    });
    if (ended && (!problem || ended.task.problem.key === problem.key)) return { ok: true, task: presentAiTask(ended) };
    if (open) {
      if (!problem || open.task.problem.key === problem.key) {
        // The person's own press counts also for the task already open (Colleague's, say); no other start changes it.
        // A check that refused the task before their press runs again (the machine's `pressed`).
        const { phase } = open.task;
        const record = byPerson === true && problem
          ? await runner.apply(
            sessionId,
            open.conversationId,
            { type: "pressed", id: randomUUID(), facts: problem.facts, context: kind.context(problem) }
          )
          : open;
        if (record && record.task.phase !== phase) void runner.wake(sessionId);
        return { ok: true, task: presentAiTask(record || open) };
      }
      throw openTaskRefusal(open);
    }
    for (const ended of records) await closeEnded(sessionId, ended, vibe64User);
    const taskId = requestedId || randomUUID();
    const task = createAiTask({
      kind,
      problem,
      taskInput: input,
      startedBy: vibe64User,
      at: new Date().toISOString(),
      sendId: `message_${randomUUID()}`
    });
    let saved = false;
    throwIfAgentWriteBusy(await terminals.createTemporaryConversation(sessionId, {
      ...problem.conversation,
      conversationId: taskId,
      presentation: { title: task.title },
      vibe64User
    }, {
      vibe64User,
      aiTask(conversations) {
        const other = conversations.find(record => record.task && !aiTaskEnded(record.task));
        if (other) throw openTaskRefusal(other);
        saved = true;
        return task;
      }
    }));
    // Terminals hands an id that exists, made meanwhile, back unchanged, with no task in it.
    if (!saved) throw taskIdTaken(taskId);
    runner.remember(taskId);
    recordTaskTimeline(sessionId, "task-started", taskId, vibe64User, { operation: kind.id, projectRuntimeRoot: runtime.stateRoot });
    const shown = presentAiTask({ conversationId: taskId, task });
    await publishSessionChanged(sessionId, { reason: "ai-task-changed", payload: { aiTask: shown } });
    void runner.wake(sessionId);
    return { ok: true, task: shown };
  }

  /** Records what the person did at once; what it owes runs after the answer. */
  async function act(sessionId, taskId, event) {
    const record = await runner.apply(sessionId, taskId, event);
    if (!record) throw taskClosed();
    void runner.wake(sessionId);
    return { ok: true, task: presentAiTask(record) };
  }

  function cancel(sessionId, { taskId, vibe64User = null }) {
    recordTaskTimeline(sessionId, "cancel-requested", taskId, vibe64User);
    return act(sessionId, taskId, { type: "cancel", id: randomUUID(), by: vibe64User });
  }

  function check(sessionId, { taskId, reviewedConflictId = "", whileAiWorks = false }) {
    return act(sessionId, taskId, { type: "check_now", id: randomUUID(), reviewedConflictId, whileAiWorks });
  }

  function continueTask(sessionId, { taskId }) {
    return act(sessionId, taskId, { type: "continue", id: `message_${randomUUID()}` });
  }

  function finish(sessionId, { taskId, vibe64User = null }) {
    return act(sessionId, taskId, { type: "finish", by: vibe64User });
  }

  /** Closing removes the conversation with the task; repeating it finds nothing to do. */
  async function close(sessionId, { taskId, vibe64User = null }) {
    const { store } = await project.createRuntimeWithoutSource();
    const record = await store.readSessionConversation(sessionId, taskId);
    if (!record?.task) return { ok: true, closed: true };
    if (!aiTaskEnded(record.task)) {
      throw new AppError(409, "This AI task hasn't ended yet. Cancel it first.", { code: "vibe64_ai_task_running" });
    }
    await closeEnded(sessionId, record, vibe64User);
    return { ok: true, closed: true };
  }

  /**
   * A message the person sends in a task's chat: the task follows it, or refuses it while
   * Vibe64 is checking or the task has ended. The runner's own messages pass through.
   * @param {{ sessionId: string, conversationId: string, messageId: string }} turn
   */
  async function onTurnStarting({ sessionId, conversationId, messageId }) {
    const { store } = await project.createRuntimeWithoutSource();
    const record = await store.readSessionConversation(sessionId, conversationId);
    if (!record?.task || record.task.pending?.id === messageId) return;
    const refusal = aiTaskEnded(record.task) ? NOT_LISTENING.ended : NOT_LISTENING[record.task.phase];
    if (refusal) throw new AppError(409, refusal, { code: "vibe64_ai_task_not_listening" });
    await runner.apply(sessionId, conversationId, { type: "person_message", messageId });
  }

  /**
   * The AI took the task's own message as its turn: the task works from now, while the send still records it.
   * A person's message in the task's chat is followed when it starts (onTurnStarting).
   * @param {{ sessionId: string, conversationId: string, messageId: string }} turn
   */
  async function onTurnAdmitted({ sessionId, conversationId, messageId }) {
    const { store } = await project.createRuntimeWithoutSource();
    const record = await store.readSessionConversation(sessionId, conversationId);
    if (!record?.task || record.task.pending?.id !== messageId) return;
    await runner.apply(sessionId, conversationId, { type: "turn_admitted" }, { found: true });
  }

  /**
   * A turn ended, or never started. A message that failed to send has no turn to read.
   * @param {{ sessionId: string, conversationId: string, failure: { messageId: string, error?: string } | null }} settled
   */
  async function onTurnSettled({ sessionId, conversationId, failure }) {
    if (failure) {
      const { store } = await project.createRuntimeWithoutSource();
      const record = await store.readSessionConversation(sessionId, conversationId);
      // The runner reports its own sends; a person's failed message settles here.
      if (record?.task?.turnMessageId === failure.messageId && record.task.pending?.id !== failure.messageId) {
        await runner.apply(sessionId, conversationId, { type: "turn_failed", message: failure.error || "The message was not sent." });
      }
    }
    void runner.wake(sessionId);
  }

  /** The session is being archived: its open tasks end here, before its work stops. */
  async function onSessionArchiving(sessionId) {
    for (const record of await taskRecords(sessionId)) {
      await runner.apply(sessionId, record.conversationId, { type: "archived" });
      runner.forget(record.conversationId);
    }
  }

  /**
   * Fix it with AI on a stopped Update, started by Vibe64 for automatic save (sessions' updateRepair), never by the
   * person's press, as the automatic save's person; it reopens the Fix Update already open for the same problem. Waits
   * for the task to end (the runner's whenEnded) and answers Done or Not done, in the task's own words. It throws, as
   * `start` does, when it can't start: no Update problem, or another AI task open.
   * @type {import("@local/vibe64-sessions/server/types").UpdateRepair}
   */
  async function repairUpdate(sessionId, { vibe64User }) {
    const { task } = await start(sessionId, { kind: "update", vibe64User });
    const end = await runner.whenEnded(sessionId, task.id);
    if (end.stopped) return { done: false, outcome: REPAIR_STOPPED };
    if (!end.ended) return { done: false, outcome: REPAIR_GONE };
    const { phase, message, reason } = end.ended.task;
    return { done: phase === AI_TASK_PHASES.DONE, outcome: message || NOT_DONE_WORDS[reason] || "it gave no reason" };
  }

  /**
   * Picks up what a previous server left, in every open session of the project this server holds, all at once: a
   * session's drive lasts as long as its checks (a Save or an Update), so no session waits for another's.
   */
  async function resumeInterruptedTasks() {
    const runtime = await project.createRuntimeWithoutSource();
    const open = await runtime.listSessionSummaries({ statusGroup: "open" });
    await Promise.all(open.map(session => runner.wake(session.sessionId)));
  }

  return Object.freeze({
    cancel,
    check,
    close,
    closeRunner: runner.close,
    continueTask,
    finish,
    list,
    onSessionArchiving,
    onTurnAdmitted,
    onTurnSettled,
    onTurnStarting,
    read,
    repairUpdate,
    resumeInterruptedTasks,
    start
  });
}

export {
  createAiTasksService,
  presentAiTask
};
