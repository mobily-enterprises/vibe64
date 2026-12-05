import { conversationObservation, readWatchedConversation, watchUpdate } from "./attention.js";
import { stateObservation, stateWatchInput, stateWatchUpdate } from "./watchSources.js";
import { failure, requireResult } from "./colleagueFailure.js";

/** @typedef {import("@jskit-ai/kernel/server/types").ActionCatalogue} ActionCatalogue */
/** @typedef {import("./types.js").WatchSources} WatchSources */

/**
 * How a watch is read and when a reading is news. Colleague's worker and its MCP door read every watch through this
 * one owner, under the watcher's own action context, so both report the same events with the same access.
 * @param {object} dependencies
 * @param {ActionCatalogue} dependencies.actions
 * @param {WatchSources} dependencies.watchSources
 */
function createWatchReading({ actions, watchSources }) {
  /**
   * A watch without a source is a project's own coding conversation.
   */
  function watchSource(watch) {
    if (!watch.source) return null;
    const source = watchSources.get(watch.source);
    if (!source) throw failure("This watch's source is unavailable in this runtime.", "vibe64_colleague_watch_source_unavailable");
    return source;
  }

  async function readWatch(watch, context) {
    const source = watchSource(watch);
    if (!source) return readWatchedConversation(actions, watch, context);
    if (source.kind === "state") return stateObservation(source, await source.read({ ...watch.input }, context));
    return conversationObservation({
      ...requireResult(await source.read(watch, context)),
      replyDuringWork: watch.condition === "reply" && !watch.assignmentId
    });
  }

  /**
   * The watch's next cursor, and the reason this reading is news ("" when it is not).
   */
  function update(watch, observation) {
    return (watchSource(watch)?.kind === "state" ? stateWatchUpdate : watchUpdate)(watch, observation);
  }

  /**
   * What a watch request names: a registered state source with exactly its input and one of its conditions, or a
   * project's conversation (optionally an owner's conversation source). `requireSource` refuses a source this runtime
   * does not have; Colleague checks that itself after matching a retained watch.
   * @param {object} input
   * @param {{ requireSource?: boolean }} [options]
   */
  function watchTarget(input, { requireSource = false } = {}) {
    const source = input.source ? watchSources.get(input.source) : null;
    if (requireSource && input.source && !source) {
      throw failure("Colleague cannot watch that here.", "vibe64_colleague_watch_unavailable_here", 422);
    }
    const watchedInput = source?.kind === "state" ? stateWatchInput(source, input.input) : null;
    if (watchedInput && !Object.hasOwn(source.conditions, input.condition)) {
      const conditions = Object.keys(source.conditions).join(", ");
      throw failure(`A ${source.label} watch reports ${conditions}.`, "vibe64_colleague_watch_condition_invalid", 422, {
        params: { source: source.label, conditions }
      });
    }
    return watchedInput ? { source: input.source, input: watchedInput, projectSlug: watchedInput.projectSlug || "" }
      : {
          ...(input.source ? { source: input.source } : {}),
          projectSlug: input.projectSlug,
          sessionId: input.sessionId,
          conversationId: input.conversationId || ""
        };
  }

  /** Whether a published event can make any watch read again. */
  function readsEvent(event) {
    return event.type === "entity.changed" &&
      (event.source === "vibe64" && event.entity === "session" || watchSources.readsEntity(event.entity));
  }

  /**
   * Whether this event makes this active watch read again soon: a change of its session (a conversation, or a state
   * source that reads a session's), or of its source's entity for its project.
   */
  function eventConcerns(watch, event) {
    if (watch.status !== "active") return false;
    const payload = event.realtime?.payload || {};
    const sameProject = !payload.projectSlug || watch.projectSlug === payload.projectSlug;
    const entity = watch.source ? watchSources.get(watch.source)?.entity : "";
    if (event.source === "vibe64" && event.entity === "session") {
      return sameProject && (!watch.input ? watch.sessionId === event.entityId
        : entity === "session" && watch.input.sessionId === event.entityId);
    }
    return Boolean(entity) && entity === event.entity && watch.projectSlug === event.entityId;
  }

  return Object.freeze({
    watchSource,
    readWatch,
    update,
    watchTarget,
    readsEvent,
    eventConcerns
  });
}

export { createWatchReading };
