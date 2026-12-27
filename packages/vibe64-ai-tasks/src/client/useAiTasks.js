import { computed, onScopeDispose, ref, shallowRef, toValue, watch } from "vue";
import { useRealtimeEvent } from "@jskit-ai/realtime/client/composables/useRealtimeEvent";
import { AI_TASK_MESSAGES as WORDS } from "./aiTaskMessages.js";

/** @typedef {import("./types.js").AiTask} AiTask */

const SESSION_CHANGED_EVENT = "vibe64.session.changed";
const AI_TASK_CHANGED = "ai-task-changed";
// A read that failed is tried again after each of these waits (the socket may have stayed up, so no "connect" follows).
const READ_RETRY_DELAYS_MS = Object.freeze([2_000, 6_000]);

/**
 * The session's AI task, as its server and its viewers say it is. There is at most one, and only
 * the server moves it: every action here asks, then shows the answer.
 * @param {object} options
 * @param {import("vue").MaybeRefOrGetter<string>} options.sessionId
 * @param {import("vue").MaybeRefOrGetter<string>} options.sessionsApiPath
 * @param {import("vue").MaybeRefOrGetter<string>} options.projectSlug
 * @param {import("vue").MaybeRefOrGetter<boolean>} options.enabled
 * @param {(path: string, options: object) => Promise<object>} options.request throws what the server refused
 * @param {(closed: AiTask) => void} options.onClosed when another page closed the task
 */
function useAiTasks({ sessionId, sessionsApiPath, projectSlug, enabled, request, onClosed }) {
  /** @type {import("vue").ShallowRef<AiTask | null>} */
  const task = shallowRef(null);
  const loaded = ref(false);
  const error = ref("");
  const cancelRequested = ref(false);
  const closing = ref(false);
  // A Check now, Continue or Finish the server has not answered yet: pressed again, it would be a second request.
  const acting = ref(false);
  const starting = ref(false);
  const viewerId = ref("");
  let readGeneration = 0;
  // Counts the answers that changed the task outside a read (a start, an action, Close, a realtime notice): a read
  // sent before one of them answers what the server held before it, so its task is never kept.
  let answers = 0;
  let retryTimer = 0;
  onScopeDispose(() => clearTimeout(retryTimer));

  const tasksPath = () => `${toValue(sessionsApiPath)}/${encodeURIComponent(toValue(sessionId))}/ai-tasks`;
  const taskPath = (suffix = "") => `${tasksPath()}/${encodeURIComponent(task.value.id)}${suffix}`;

  /**
   * Keeps what the server said last, whichever answer arrives first.
   * @param {AiTask} next
   */
  function remember(next) {
    const held = task.value;
    if (held?.id === next.id && next.revision < held.revision) return;
    task.value = next;
    // A refusal explains a request about the task as it was; a newer state of the task has moved on from it.
    if (held?.id !== next.id || next.revision > held.revision) error.value = "";
  }

  /**
   * An answer that is newer than every read still on its way: a task to keep, or null once it has gone.
   * @param {AiTask | null} next
   */
  function answered(next) {
    const held = task.value;
    if (next) remember(next);
    else {
      task.value = null;
      if (held) error.value = "";
    }
    if (task.value !== held) answers += 1;
  }

  async function load(retry = 0) {
    clearTimeout(retryTimer);
    const generation = ++readGeneration;
    const answersBefore = answers;
    if (!toValue(enabled) || !toValue(sessionId)) return;
    try {
      const { tasks, viewerId: viewer } = await request(tasksPath(), { method: "GET" });
      if (generation !== readGeneration) return;
      viewerId.value = viewer;
      if (answers === answersBefore) {
        const [saved = null] = tasks;
        if (saved) remember(saved);
        else if (task.value) {
          task.value = null;
          error.value = "";
        }
      }
      loaded.value = true;
    } catch {
      // Nothing is lost: the saved task is read again shortly, and by the next realtime notice or reconnection.
      if (generation === readGeneration && retry < READ_RETRY_DELAYS_MS.length) {
        retryTimer = setTimeout(() => void load(retry + 1), READ_RETRY_DELAYS_MS[retry]);
      }
    }
  }

  /**
   * @param {string} kind
   * @param {object} input
   * @param {{ quiet?: boolean, showEnded?: boolean }} [options] quiet: a refusal is never kept in `error`, which the task
   *   window shows (a press of the open task's own button, whose window shows the task the refusal is about);
   *   showEnded: the press of an ended task's own button, which the server answers with that task unless a newer problem
   *   of its kind closes it and starts that one's fix
   * @returns {Promise<AiTask | null>}
   */
  async function start(kind, input, { quiet = false, showEnded = false } = {}) {
    if (!quiet) error.value = "";
    starting.value = true;
    try {
      const body = showEnded ? { kind, input, showEnded: true } : { kind, input };
      const answer = await request(tasksPath(), { method: "POST", body });
      answered(answer.task);
      return answer.task;
    } catch (failure) {
      if (!quiet) error.value = failure.message || WORDS.requestFailed;
      return null;
    } finally {
      starting.value = false;
    }
  }

  /**
   * @param {string} suffix
   * @param {object} [body]
   */
  async function send(suffix, body = {}) {
    error.value = "";
    try {
      const answer = await request(taskPath(suffix), { method: "POST", body });
      answered(answer.task);
    } catch (failure) {
      error.value = failure.message || WORDS.requestFailed;
      void load();
    }
  }

  /** An action whose answer is still on its way is not sent twice. */
  async function act(suffix, body = {}) {
    if (acting.value) return;
    acting.value = true;
    try {
      await send(suffix, body);
    } finally {
      acting.value = false;
    }
  }

  // Cancel means cancel. The button says Cancelling… until the server answers and can always be
  // pressed again, even while another action waits; the task stays on screen until the server says it has ended.
  async function cancel() {
    cancelRequested.value = true;
    await send("/cancel");
    cancelRequested.value = false;
  }

  /** @param {{ reviewedConflictId?: string, whileAiWorks?: boolean }} [input] */
  const check = (input = {}) => act("/check", input);
  const continueTask = () => act("/continue");
  const finish = () => act("/finish");

  async function close() {
    if (closing.value) return;
    error.value = "";
    closing.value = true;
    try {
      await request(taskPath(), { method: "DELETE" });
      answered(null);
    } catch (failure) {
      error.value = failure.message || WORDS.closeFailed;
    } finally {
      closing.value = false;
    }
  }

  const matchesSession = payload => payload.projectSlug === toValue(projectSlug) &&
    payload.sessionId === toValue(sessionId) && payload.reason === AI_TASK_CHANGED;

  useRealtimeEvent({
    enabled: computed(() => toValue(enabled)),
    event: SESSION_CHANGED_EVENT,
    matches: ({ payload = {} } = {}) => matchesSession(payload),
    onEvent({ payload }) {
      if (payload.aiTask) {
        answered(payload.aiTask);
        return;
      }
      if (payload.aiTaskClosed?.id !== task.value?.id) return;
      // A start closes the ended task itself, and its notice may arrive before the start's answer.
      const closedHere = closing.value || starting.value;
      answered(null);
      if (!closedHere) onClosed(payload.aiTaskClosed);
    }
  });
  // What changed while this page was disconnected reached nobody; the saved record is the answer.
  useRealtimeEvent({ enabled: computed(() => toValue(enabled)), event: "connect", onEvent: () => void load() });

  watch(() => [toValue(sessionId), toValue(enabled)], ([, on], previous) => {
    if (previous?.[0] !== toValue(sessionId)) {
      task.value = null;
      loaded.value = false;
    }
    if (on) void load();
  }, { immediate: true });

  return {
    acting,
    cancel,
    cancelRequested,
    check,
    close,
    closing,
    continueTask,
    error,
    finish,
    load,
    loaded,
    start,
    starting,
    task,
    viewerId
  };
}

export { useAiTasks };
