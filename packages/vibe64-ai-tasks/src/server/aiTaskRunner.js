import { randomUUID } from "node:crypto";
import { AppError } from "@jskit-ai/kernel/server/runtime";
import { logOperationalEvent } from "@local/vibe64-core/server/logging";
import { projectSessionKey } from "@local/vibe64-core/server/projectRequestContext";
import { outsideSessionLocks } from "@local/vibe64-runtime/server/sessionStoreLocks";
import {
  INTERRUPTION_CAUSE,
  interruptionLoopError,
  nextTurnInterruptions,
  resumeNoteForAi
} from "@local/vibe64-terminals/server/turnInterruptions";
import { AI_TASK_PHASES, AI_TASK_REASONS, aiTaskEnded } from "../shared/aiTaskPhases.js";
import { advanceAiTask } from "./aiTaskMachine.js";

/** @typedef {import("./types.js").AiTask} AiTask */
/** @typedef {import("./types.js").AiTaskEvent} AiTaskEvent */
/** @typedef {import("./types.js").AiTaskKind} AiTaskKind */
/** @typedef {import("@jskit-ai/kernel/server/types").RuntimeLogger} RuntimeLogger */
/** @typedef {import("@local/vibe64-core/server/types").PublishSessionChanged} PublishSessionChanged */
/** @typedef {import("@local/vibe64-project/server/types").ProjectService} ProjectService */
/** @typedef {import("@local/vibe64-terminals/server/types").TerminalsService} TerminalsService */

const RUNNING_TURN_STATUSES = Object.freeze(["starting", "inProgress"]);
const STOPPED_TURN_STATUSES = Object.freeze(["interrupted", "cancelled"]);
const WRITE_BUSY_CODE = "vibe64_agent_write_mode_busy";
// A check's step report is saved with the task: its name and the end of its output are enough for the window.
const PROGRESS_STEP_MAX_CHARACTERS = 200;
const PROGRESS_OUTPUT_MAX_CHARACTERS = 2_000;
// Failures a person can fix in AI setup, not in this chat: a model only when it can't be had, never an error that merely
// names it ("The model is overloaded", "the model's maximum context length"). A model's id may stand after "model"
// ("The model gpt-x is not available"), and an engine may say it is not supported on this account (Codex) or that there
// is an issue with the selected model (Claude Code).
const UNAVAILABLE_FAILURE = new RegExp(["\\b(401|403|unauthori[sz]ed|authentication|credentials?|api key|log(?:ged|ging)? ?in",
  "sign(?:ed|ing)? ?in|quota|model_not_found|(?:unknown|unsupported|invalid) model)\\b",
  "\\bmodel (?:\\S+ )?(?:is )?(?:not found|not available|unavailable|not supported)\\b",
  "\\bmodel \\S+ (?:does not|doesn't) exist\\b", "\\bissue with the selected model\\b",
  "\\bno access to (?:the |this )?model\\b"].join("|"), "iu");

/**
 * The event for a turn or send that failed.
 * @param {string} message
 */
function failedTurn(message) {
  const text = message || "The AI turn failed.";
  return { type: UNAVAILABLE_FAILURE.test(text) ? "turn_unavailable" : "turn_failed", message: text };
}

/**
 * What a read of the task's turn means. Null while it runs, or before the
 * task's own message reached the AI.
 * @param {AiTask} task
 * @param {{ status: string, messageId: string, outcome: object | null, error: string, readError: boolean, routingPending: boolean }} turn
 * @param {boolean} restarted whether a previous server left this task
 */
function turnEvent(task, turn, restarted) {
  const lost = restarted ? { type: "turn_lost" } : null;
  if (turn.readError) return lost;
  if (RUNNING_TURN_STATUSES.includes(turn.status) || turn.routingPending) return null;
  if (turn.messageId !== task.turnMessageId || turn.status === "ready") return lost;
  if (STOPPED_TURN_STATUSES.includes(turn.status)) return restarted ? lost : { type: "turn_stopped" };
  if (turn.status === "failed") return failedTurn(turn.error);
  if (!turn.outcome) return { type: "turn_ended" };
  const { kind, message, report } = turn.outcome;
  return {
    type: "turn_result",
    id: randomUUID(),
    // Main's "continue" from an older prompt asks the person, as a question does.
    kind: kind === "continue" ? "question" : kind,
    message,
    report
  };
}

/**
 * A check's step report as the task saves it: a named step, when it started (empty: now) and the end of what it
 * printed. Null for a report that names no step.
 * @param {{ step?: unknown, since?: unknown, output?: unknown }} update
 */
function progressUpdate({ step, since, output } = {}) {
  const name = String(step || "").trim().slice(0, PROGRESS_STEP_MAX_CHARACTERS);
  if (!name) return null;
  const started = Date.parse(String(since || ""));
  return {
    step: name,
    since: Number.isFinite(started) ? new Date(started).toISOString() : "",
    output: String(output || "").slice(-PROGRESS_OUTPUT_MAX_CHARACTERS)
  };
}

/**
 * What a check's answer means. A check that could not answer is unknown, never a failure.
 * @param {AiTaskKind} kind
 * @param {string} id
 * @param {import("./types.js").AiTaskCheckResult | { unknown: true, message: string }} result
 * @param {object} record the conversation as saved now
 */
function checkEvent(kind, id, result, record) {
  if (result.unknown) return { type: "check_unknown", id, message: result.message || "Vibe64 couldn't confirm the result" };
  if (result.waiting) return { type: "check_waiting", id, message: result.message, mainChatSince: result.mainChatSince || "" };
  if (result.passed) return { type: "check_passed", id, message: result.message };
  const { retry } = kind.check;
  return {
    type: "check_failed",
    id,
    message: result.message,
    diagnostic: result.diagnostic,
    retryKey: result.retryKey,
    retryMessage: retry.message(result.diagnostic),
    retryDisplay: retry.display,
    sendId: randomUUID(),
    hasDraft: Boolean(String(record.draft || "").trim() || record.attachments?.length),
    facts: result.facts
  };
}

/**
 * The only code with side effects. Every effect a task owes is saved in `pending` by the
 * transition that owes it, so this performs what the record says, and a restart performs it
 * again: sends reuse their message id, checks their request id. Effects run one at a time per
 * session, outside every session lock, so Cancel's short record write never waits for a check, and
 * the write that records Cancel stops a check that can stop.
 * @param {object} dependencies
 * @param {Record<string, AiTaskKind>} dependencies.kinds
 * @param {RuntimeLogger} dependencies.logger
 * @param {ProjectService} dependencies.project
 * @param {PublishSessionChanged} dependencies.publishSessionChanged
 * @param {TerminalsService} dependencies.terminals
 * @param {(record: object) => object} dependencies.present
 * @param {number} [dependencies.writeBusyRetryMs]
 * @param {number} [dependencies.waitingRecheckMs]
 */
function createAiTaskRunner({
  kinds,
  logger,
  project,
  publishSessionChanged,
  terminals,
  present,
  writeBusyRetryMs = 2_000,
  waitingRecheckMs = 30_000
}) {
  // A session's drive and wake timer, by project and session (projectSessionKey): one editor serves every project,
  // and a session id is unique only within its project. A drive and its timers run in the project context they began in.
  // The project is the one the server names (project.currentProjectSlug(): the request's, else the one it holds), so a
  // wake from outside any request (a turn that ended on its own, a timer) joins the drive its project's request began
  // instead of running a second one beside it; on a server of every project, a wake that names none is refused.
  const drives = new Map();
  const timers = new Map();
  // Each running check's stop, by task: Cancel aborts it.
  const runningChecks = new Map();
  // Tasks this server has seen: an unseen one in `working` was left by a previous server.
  const seenTasks = new Set();
  // Who waits for a task's end (whenEnded), by task: each settles once, with how the wait ended.
  const endWaits = new Map();
  let closed = false;

  /**
   * Settles every wait for a task's end.
   * @param {string} taskId
   * @param {import("./types.js").AiTaskEndWait} answer
   */
  function settleEndWaits(taskId, answer) {
    const waiting = endWaits.get(taskId);
    if (!waiting) return;
    endWaits.delete(taskId);
    for (const settle of waiting) settle(answer);
  }

  /**
   * Moves a task by one event in one short record write, and tells its viewers.
   * @param {string} sessionId
   * @param {string} taskId
   * @param {Omit<AiTaskEvent, "at">} event
   * @param {{ found?: boolean }} [options] found: the event is what this runner's own work found, which a closed
   *   runner no longer saves; a person's action still is
   * @returns {Promise<object | null>} the conversation as saved; null when the task is gone, or for a finding once closed
   */
  async function apply(sessionId, taskId, event, { found = false } = {}) {
    const { store } = await project.createRuntimeWithoutSource();
    let changed = false;
    const record = await store.mutateSession(sessionId, async () => {
      // Checked in the write: work under way at close may have read what the restart did, such as a turn its
      // shutdown interrupted, which this server would save as its own finding.
      if (found && closed) return null;
      const current = await store.readSessionConversation(sessionId, taskId);
      if (!current?.task) return null;
      const { task } = advanceAiTask(current.task, { at: new Date().toISOString(), ...event });
      if (task === current.task) return current;
      changed = true;
      return store.writeSessionConversation(sessionId, taskId, { task });
    });
    if (record?.task?.phase === AI_TASK_PHASES.CANCELLING) runningChecks.get(taskId)?.abort();
    // Every task's record is written here, so its end is seen here. A null record is a task gone, or a finding a closed
    // runner no longer saves, whose waits its close settled.
    if (!record) settleEndWaits(taskId, { gone: true });
    else if (aiTaskEnded(record.task)) settleEndWaits(taskId, { ended: record });
    if (changed) await publishSessionChanged(sessionId, { reason: "ai-task-changed", payload: { aiTask: present(record) } });
    return record;
  }

  /** Saves what this runner's own work found: a send's admission, a turn's end, a check's answer. */
  function applyFound(sessionId, taskId, event) {
    return apply(sessionId, taskId, event, { found: true });
  }

  function warn(sessionId, event, error, message) {
    logOperationalEvent(logger, "warn", {
      component: "vibe64.ai_tasks",
      event: `vibe64.ai_tasks.${event}`,
      sessionId,
      code: error?.code,
      error: error?.message
    }, message);
  }

  /**
   * What a running check reports of its step, saved for the task's viewers: the latest report wins, one write at a
   * time, and nothing is saved once `close` has been called, which waits for a write under way.
   * @param {string} sessionId
   * @param {string} taskId
   * @param {string} id the running check's id
   */
  function checkProgress(sessionId, taskId, id) {
    let latest = null;
    let saving = null;
    let ended = false;
    async function save() {
      while (latest && !ended) {
        const update = latest;
        latest = null;
        await applyFound(sessionId, taskId, { type: "check_progress", id, ...update }).catch((error) => {
          warn(sessionId, "check_progress_failed", error, "An AI task's check step could not be shown; the check goes on.");
        });
      }
      saving = null;
    }
    return {
      /** @type {import("./types.js").AiTaskCheckProgressReport} */
      report(update) {
        if (ended) return;
        latest = progressUpdate(update);
        if (latest && !saving) saving = save();
      },
      async close() {
        ended = true;
        latest = null;
        await saving;
      }
    };
  }

  /** @returns {string} the session's drive key, or "" when no project is named */
  function driveKey(sessionId) {
    const slug = String(project.currentProjectSlug() || "").trim();
    return slug ? projectSessionKey(sessionId, slug) : "";
  }

  function wakeLater(sessionId, delayMs) {
    const key = driveKey(sessionId);
    if (closed || !key || timers.has(key)) return;
    const timer = setTimeout(() => {
      timers.delete(key);
      void wake(sessionId);
    }, delayMs);
    timer.unref();
    timers.set(key, timer);
  }

  async function send(sessionId, record, drive) {
    const { conversationId, task } = record;
    const { pending } = task;
    let event = { type: "turn_admitted" };
    try {
      const sent = await terminals.startTemporaryConversationTurn(sessionId, {
        conversationId,
        messageId: pending.id,
        message: pending.message,
        displayMessage: pending.display,
        promptLabel: task.title,
        vibe64User: task.startedBy
      });
      if (sent?.ok === false) event = failedTurn(sent.error);
    } catch (error) {
      event = failedTurn(error?.message);
    }
    await applyFound(sessionId, conversationId, event);
    drive.again = true;
  }

  async function interrupt(sessionId, record, drive) {
    const { conversationId } = record;
    await terminals.stopTemporaryConversation(sessionId, { conversationId }).catch((error) => {
      warn(sessionId, "interrupt_failed", error, "An AI task's turn could not be stopped; the task ends anyway.");
    });
    await applyFound(sessionId, conversationId, { type: "turn_stopped" });
    drive.again = true;
  }

  async function check(sessionId, record, drive) {
    const { conversationId, task } = record;
    const kind = kinds[task.kind];
    const { id } = task.pending;
    const runtime = await project.createRuntimeWithoutSource();
    const stopping = new AbortController();
    runningChecks.set(conversationId, stopping);
    const progress = checkProgress(sessionId, conversationId, id);
    let result;
    try {
      // A Cancel saved after this task was read and before its stop was held stops it here.
      const latest = await runtime.store.readSessionConversation(sessionId, conversationId);
      if (latest?.task?.phase === AI_TASK_PHASES.CANCELLING) stopping.abort();
      result = await kind.check.run({
        progress: progress.report, runtime, sessionId, signal: stopping.signal, taskId: conversationId
      }, task);
    } catch (error) {
      warn(sessionId, "check_failed", error, "An AI task's check gave no answer.");
      // A refusal worded for a person (a Stack that can't be read) is the reason shown; any other error stays in the log.
      result = { unknown: true, message: error instanceof AppError ? String(error.message || "").trim() : "" };
    } finally {
      if (runningChecks.get(conversationId) === stopping) runningChecks.delete(conversationId);
      // The answer is saved after the last step, so a late step never outlives it.
      await progress.close();
    }
    const current = await runtime.store.readSessionConversation(sessionId, conversationId);
    if (!current?.task) return;
    await applyFound(sessionId, conversationId, checkEvent(kind, id, result, current));
    if (result.waiting) wakeLater(sessionId, waitingRecheckMs);
    else drive.again = true;
  }

  /** Reads how the task's turn ended, when it has. */
  async function settleTurn(sessionId, record, drive) {
    const { conversationId, task } = record;
    const turn = await terminals.readConversationTurn(sessionId, conversationId);
    if (turn?.code === WRITE_BUSY_CODE) {
      wakeLater(sessionId, writeBusyRetryMs);
      return;
    }
    if (!turn) return;
    // Seen once a read has answered: a restart is not forgotten because its first read was busy.
    const restarted = !seenTasks.has(conversationId);
    seenTasks.add(conversationId);
    const event = turnEvent(task, turn, restarted);
    if (!event) return;
    if (event.type !== "turn_lost") {
      await applyFound(sessionId, conversationId, event);
      drive.again = true;
      return;
    }
    // The previous server ended while the AI worked: the task continues in the same chat unless the loop rule stops
    // it (Terminals' nextTurnInterruptions: a planned stop never counts, the third unexpected one in a row stops), and
    // its chat's history says so. A previous end that is unknown (no record of server runs) reads as unexpected.
    const ended = await terminals.previousServerEnd().catch(() => null);
    const interruption = {
      key: `task:${conversationId}:${task.turnMessageId}`,
      at: new Date().toISOString(),
      ...(ended || { cause: INTERRUPTION_CAUSE.CRASH, unknownRun: true })
    };
    const decision = nextTurnInterruptions(task.interruptions, interruption, Date.now());
    if (decision.repeated) return;
    const { resume } = decision;
    const sendId = randomUUID();
    const saved = (await applyFound(sessionId, conversationId, {
      ...event,
      resume,
      interruptions: decision.history,
      ...(resume ? { id: sendId, note: resumeNoteForAi(interruption) } : { message: interruptionLoopError(interruption.cause) })
    }))?.task;
    // Only this event's own move is told: a task cancelled meanwhile just ends.
    const told = resume
      ? saved?.turnMessageId === sendId
      : saved?.revision !== task.revision && saved?.reason === AI_TASK_REASONS.INTERRUPTED;
    if (told) {
      await terminals.writeTurnInterruptionNotice(sessionId, { conversationId, interruption, outcome: resume ? "resumed" : "loop" })
        .catch(error => warn(sessionId, "interruption_notice_failed", error, "An AI task's interruption could not be written to its chat."));
    }
    drive.again = true;
  }

  async function advance(sessionId, record, drive) {
    const { phase, pending } = record.task;
    if (pending?.effect === "send") return send(sessionId, record, drive);
    if (pending?.effect === "interrupt") return interrupt(sessionId, record, drive);
    if (phase === AI_TASK_PHASES.CANCELLING) {
      // Effects run one at a time, so a check owed here is not running: nothing is left to wait for.
      await applyFound(sessionId, record.conversationId, { type: "cancel_settled" });
      return undefined;
    }
    if (pending?.effect === "check") return check(sessionId, record, drive);
    return settleTurn(sessionId, record, drive);
  }

  async function run(sessionId, key, drive) {
    try {
      while (drive.again && !closed) {
        drive.again = false;
        const { store } = await project.createRuntimeWithoutSource();
        const records = await store.listSessionConversations(sessionId);
        for (const record of records.filter(item => item.task?.active && item.state !== "closing")) {
          if (closed) break;
          await advance(sessionId, record, drive);
        }
      }
    } finally {
      drives.delete(key);
    }
  }

  /**
   * Performs what a session's running tasks owe. Called at startup, after every settled turn and after
   * every action; a call while one runs asks it to look again, so nothing is performed twice at once.
   * @param {string} sessionId
   * @returns {Promise<void>}
   */
  function wake(sessionId) {
    if (closed) return Promise.resolve();
    const key = driveKey(sessionId);
    if (!key) {
      const unnamed = { code: "vibe64_ai_task_project_unnamed", message: "No project was named." };
      const message = "An AI task wake named no project, so nothing ran; the project's next turn or read wakes its tasks.";
      warn(sessionId, "wake_without_project", unnamed, message);
      return Promise.resolve();
    }
    const running = drives.get(key);
    if (running) {
      running.again = true;
      return running.finished;
    }
    const drive = { again: true, finished: Promise.resolve() };
    drives.set(key, drive);
    drive.finished = outsideSessionLocks(() => run(sessionId, key, drive)).catch((error) => {
      warn(sessionId, "resume_failed", error, "An AI task could not continue; the next turn or read tries again.");
    });
    return drive.finished;
  }

  /** Remembers a task this server started, so its turn is never read as left by a restart. */
  function remember(taskId) {
    seenTasks.add(taskId);
  }

  function forget(taskId) {
    seenTasks.delete(taskId);
    settleEndWaits(taskId, { gone: true });
  }

  /**
   * Waits for a task to end, Done or Not done, with no poll: the write that ends it (apply) answers, or the read here
   * when it has ended already. A task gone (closed, or its session archived) answers `gone`, and this runner's close
   * `stopped`, so nothing waits past a restart; the next server picks the task up, and nobody waits for it there.
   * @param {string} sessionId
   * @param {string} taskId
   * @returns {Promise<import("./types.js").AiTaskEndWait>}
   */
  async function whenEnded(sessionId, taskId) {
    if (closed) return { stopped: true };
    // Waiting before the read: an end written meanwhile settles it.
    const answer = new Promise((resolve) => {
      endWaits.set(taskId, [...endWaits.get(taskId) || [], resolve]);
    });
    const { store } = await project.createRuntimeWithoutSource();
    const record = await store.readSessionConversation(sessionId, taskId);
    if (!record?.task) settleEndWaits(taskId, { gone: true });
    else if (aiTaskEnded(record.task)) settleEndWaits(taskId, { ended: record });
    return answer;
  }

  /**
   * A closed runner starts nothing more and saves nothing its work finds, even work it began before; what it owes is
   * performed after the restart. A person's action is still saved, for the next server to perform.
   */
  function close() {
    closed = true;
    for (const timer of timers.values()) clearTimeout(timer);
    timers.clear();
    for (const taskId of [...endWaits.keys()]) settleEndWaits(taskId, { stopped: true });
  }

  return Object.freeze({
    apply,
    close,
    forget,
    remember,
    wake,
    whenEnded
  });
}

export {
  createAiTaskRunner
};
