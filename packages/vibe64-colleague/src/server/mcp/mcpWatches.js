import { randomUUID } from "node:crypto";
import { AppError } from "@jskit-ai/kernel/server/runtime";
import { questionsIn } from "./mcpTools.js";

// Colleague's watches, through its MCP door: what a connection asked to be told about, read by Colleague's own watch
// reading (watchReading.js) under the person's current access, and reported as MCP notifications on the
// connection's open stream. The application's own change events (a session's, or a watch source's entity's) make a
// watch read again, after a short debounce; a state source with no entity publishes none, so its watch reads again on
// Colleague's own poll, as Colleague's worker reads it. A watch reports only; it never acts.

const MAX_WATCHES_PER_CONNECTION = 32;
const MAX_QUEUED_EVENTS = 100;
const FAILED = new Set(["failed", "interrupted", "cancelled", "uncertain", "closing", "archived"]);

/**
 * A chat's MCP conditions, each read as one of Colleague's conversation watch conditions, and when its reading is
 * news for this condition.
 */
const CHAT_CONDITIONS = Object.freeze({
  reply: { condition: "reply", reports: () => true },
  question: { condition: "reply", reports: observation => observation.needsUser || questionsIn(observation.answer) },
  finished: { condition: "finished", reports: () => true },
  failure: { condition: "attention", reports: observation => FAILED.has(observation.status) || Boolean(observation.error) }
});

const refusal = (message, statusCode = 422) => new AppError(statusCode, message, { code: "vibe64_colleague_mcp_watch" });

/**
 * @param {object} dependencies
 * @param {import("../types.js").WatchReading} dependencies.watchReading
 * @param {{ list: () => object[] }} dependencies.watchSources what can be watched besides a chat
 * @param {import("@jskit-ai/kernel/server/types").RuntimeEvents} dependencies.events
 * @param {(access: object) => Promise<object>} dependencies.personContext
 * @param {number} [dependencies.debounceMs]
 * @param {number} [dependencies.pollMs] how often a watch that no change event wakes reads again (Colleague's watchPollMs)
 * @param {import("@jskit-ai/kernel/server/types").RuntimeLogger} dependencies.logger
 */
function createMcpWatches({ watchReading, watchSources, events, personContext, debounceMs = 250, pollMs = 30000, logger }) {
  /** @type {Map<string, object>} every live watch, by its ID */
  const watches = new Map();
  let closed = false;

  events.register({
    id: "vibe64.colleague.mcp.watches",
    matches: event => !closed && watches.size > 0 && watchReading.readsEvent(event),
    handle(event) {
      // A publisher may still hold the session's write lock: never await a reading here.
      for (const watch of watches.values()) {
        if (watchReading.eventConcerns(watch, event)) schedule(watch);
      }
    }
  });

  function schedule(watch, delayMs = debounceMs) {
    clearTimeout(watch.timer);
    watch.timer = setTimeout(() => {
      watch.timer = null;
      read(watch).catch(error => end(watch, error));
    }, delayMs);
    watch.timer.unref();
  }

  /** The watch's next reading, after the one before it: readings never overlap, the first one included. */
  function read(watch) {
    watch.reading = watch.reading.then(() => observe(watch));
    return watch.reading;
  }

  /** A state source with no entity: no change event ever concerns its watch. */
  const polled = watch => {
    const source = watchReading.watchSource(watch);
    return source?.kind === "state" && !source.entity;
  };

  /** One reading under the person's access now; a refusal ends the watch and says why. */
  async function observe(watch) {
    if (!watches.has(watch.watchId)) return;
    const context = { ...await personContext(watch.access), projectSlug: watch.projectSlug };
    const observation = await watchReading.readWatch(watch, context);
    if (!watches.has(watch.watchId)) return;
    const { cursor, reason } = watchReading.update(watch, observation);
    const first = !watch.cursor;
    watch.cursor = cursor;
    if (!watch.timer && polled(watch)) schedule(watch, pollMs);
    const chat = Object.hasOwn(CHAT_CONDITIONS, watch.mcpCondition) ? CHAT_CONDITIONS[watch.mcpCondition] : null;
    // A chat reports nothing on its first reading: the watch asks about what happens next. A state source's
    // condition reports at once when it already holds, as Colleague's does.
    if (!reason || first && chat || chat && !chat.reports(observation)) return;
    report(watch, {
      type: "vibe64.watch",
      watchId: watch.watchId,
      condition: watch.mcpCondition,
      reason,
      ...(watch.projectSlug ? { projectSlug: watch.projectSlug } : {}),
      ...(watch.sessionId ? { sessionId: watch.sessionId } : {}),
      ...(watch.source ? { source: watch.source } : {}),
      ...(observation.status ? { status: observation.status } : {}),
      ...(observation.answer ? { reply: observation.answer, truncated: observation.truncated === true } : {}),
      ...(observation.needsUser ? { needsPerson: true } : {}),
      ...(observation.waitsFor ? { waitsFor: observation.waitsFor } : {}),
      ...(observation.error ? { error: observation.error } : {}),
      ...(observation.summary ? { summary: observation.summary } : {}),
      at: new Date().toISOString()
    });
    if (watch.once) remove(watch);
  }

  function report(watch, event) {
    const connection = watch.connection;
    connection.events.push(event);
    if (connection.events.length > MAX_QUEUED_EVENTS) connection.events.splice(0, connection.events.length - MAX_QUEUED_EVENTS);
    for (const waiter of connection.waiters.splice(0)) waiter();
    void connection.notify(event).catch(error => logger.warn({ error }, "A Colleague MCP watch event was not sent."));
  }

  function end(watch, error) {
    if (!watches.has(watch.watchId)) return;
    remove(watch);
    report(watch, {
      type: "vibe64.watch.ended",
      watchId: watch.watchId,
      reason: String(error?.message || error || "The watch could not read what it watched.").slice(0, 500),
      at: new Date().toISOString()
    });
  }

  function remove(watch) {
    clearTimeout(watch.timer);
    watches.delete(watch.watchId);
    watch.connection.watchIds.delete(watch.watchId);
  }

  /**
   * A connection's new watch: checked against what it names and read once under the person's access, which also
   * proves they may read it, before it is kept.
   * @param {object} connection the MCP connection: its watchIds, queued events, waiters and notify
   * @param {object} access who the connection acts for
   * @param {object} args the watch tool's arguments
   */
  async function create(connection, access, args) {
    if (closed) throw refusal("Vibe64 is stopping.", 503);
    if (connection.watchIds.size >= MAX_WATCHES_PER_CONNECTION) {
      throw refusal(`End a watch first (unwatch): a connection keeps at most ${MAX_WATCHES_PER_CONNECTION}.`, 409);
    }
    const projectSlug = String(args.projectSlug || "").trim();
    const condition = String(args.condition || "").trim();
    const sessionId = String(args.sessionId || "").trim();
    // A studio source names no project; everything else does, and a project source takes it as its input's projectSlug.
    const studio = Boolean(args.source) && watchSources.list().some(source => source.source === args.source && source.scope === "studio");
    if (!studio && !projectSlug) throw refusal("Name the watch's project (projectSlug); only a studio watch source has none.");
    let request;
    if (args.source) {
      request = { source: String(args.source), input: { ...args.input, ...(studio ? {} : { projectSlug }) }, condition };
    } else if (condition === "save") {
      if (!sessionId) throw refusal("A save watch names its session (sessionId).");
      request = { source: "session-save", input: { projectSlug, sessionId }, condition: "changed" };
    } else {
      const chat = Object.hasOwn(CHAT_CONDITIONS, condition) ? CHAT_CONDITIONS[condition] : null;
      if (!chat) throw refusal("A chat's watch reports reply, question, finished, failure or save.");
      if (!sessionId) throw refusal("A chat's watch names its session (sessionId).");
      request = { projectSlug, sessionId, conversationId: "", condition: chat.condition };
    }
    const target = watchReading.watchTarget(request, { requireSource: true });
    const watch = {
      watchId: `w_${randomUUID()}`,
      ...target,
      condition: request.condition,
      mcpCondition: condition,
      once: args.once !== false,
      status: "active",
      access,
      connection,
      cursor: null,
      timer: null,
      reading: Promise.resolve()
    };
    watches.set(watch.watchId, watch);
    connection.watchIds.add(watch.watchId);
    try {
      await read(watch);
    } catch (error) {
      remove(watch);
      throw error;
    }
    return describe(watch);
  }

  function describe(watch) {
    return {
      watchId: watch.watchId,
      condition: watch.mcpCondition,
      ...(watch.projectSlug ? { projectSlug: watch.projectSlug } : {}),
      ...(watch.sessionId ? { sessionId: watch.sessionId } : {}),
      ...(watch.source ? { source: watch.source, input: watch.input } : {}),
      once: watch.once,
      active: watches.has(watch.watchId)
    };
  }

  function cancel(connection, watchId) {
    const watch = watches.get(watchId);
    if (!watch || watch.connection !== connection) return false;
    remove(watch);
    return true;
  }

  function list(connection) {
    return [...connection.watchIds].map(id => watches.get(id)).filter(Boolean).map(describe);
  }

  /**
   * The connection's waiting events, at once when there are any, else the next ones, or none after the timeout.
   * @param {object} connection
   * @param {{ timeoutMs: number, signal?: AbortSignal }} options
   */
  async function next(connection, { timeoutMs, signal }) {
    // A call cancelled already fires no abort event: it waits for nothing.
    if (!connection.events.length && !signal?.aborted) {
      await new Promise(resolve => {
        const timer = setTimeout(done, timeoutMs);
        timer.unref();
        function done() {
          clearTimeout(timer);
          signal?.removeEventListener("abort", done);
          const index = connection.waiters.indexOf(done);
          if (index >= 0) connection.waiters.splice(index, 1);
          resolve();
        }
        connection.waiters.push(done);
        signal?.addEventListener("abort", done, { once: true });
      });
    }
    return connection.events.splice(0);
  }

  /** Ends a connection's watches (it closed, or its access was revoked). */
  function closeConnection(connection) {
    for (const id of [...connection.watchIds]) {
      const watch = watches.get(id);
      if (watch) remove(watch);
    }
    for (const waiter of connection.waiters.splice(0)) waiter();
  }

  function sources() {
    return watchSources.list().filter(source => source.source !== "session-save");
  }

  function close() {
    closed = true;
    for (const watch of watches.values()) clearTimeout(watch.timer);
    watches.clear();
  }

  return Object.freeze({
    create,
    cancel,
    list,
    next,
    closeConnection,
    sources,
    close
  });
}

export { createMcpWatches };
