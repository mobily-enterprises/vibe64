import { eventLoopDelaySince, logOperationalEvent } from "@local/vibe64-core/server/logging";

/** @typedef {import("@jskit-ai/kernel/server/types").RuntimeLogger} RuntimeLogger */

// The edge in front of a hosted editor ends a request after a minute; an answer later than this is already close
// enough to it to name.
const SLOW_ANSWER_MS = 5_000;
const STARTED = Symbol("vibe64.request.startedAt");

/**
 * Every request's wait is visible from its arrival. An answer that starts later than `slowMs` after its request
 * arrived is logged at warn with its method, route template, status and elapsed time; a request whose client
 * closed before its answer (the edge's minute, a closed page) is logged at warn the same way. Neither names the
 * request's query, which can carry a key, nor its concrete path, only its route template. On 24 Nov 2026 a chat send
 * waited inside its request for the workspace preparation, the edge ended it with a 504, and the editor's log had no
 * line about it. A late or abandoned answer also says how long the server's event loop was delayed while it was prepared
 * (`eventLoopDelayMs`: its longest delay and 99th percentile, eventLoopDelay.js, while the server measures them), so
 * an answer that waited (for a lock, a disk, another process) reads apart from one queued behind other work on the
 * main thread.
 * @param {import("fastify").FastifyInstance} fastify
 * @param {{ logger?: RuntimeLogger, slowMs?: number }} [options]
 */
function registerSlowRequestLog(fastify, { logger = fastify.log, slowMs = SLOW_ANSWER_MS } = {}) {
  const log = (event, request, fields, message) => {
    try {
      logOperationalEvent(logger, "warn", {
        component: "http",
        event,
        method: request.method,
        route: request.routeOptions?.url || "(no route)",
        ...fields
      }, message);
    } catch {
      // Timing is diagnostic only.
    }
  };
  fastify.addHook("onRequest", async (request, reply) => {
    request[STARTED] = performance.now();
    // A WebSocket upgrade has no HTTP answer to wait for.
    if (request.raw.headers.upgrade) return;
    // The answer's own connection says when its client left: Fastify's onRequestAbort follows the request stream,
    // which may not report it once the body was read, as for every POST.
    reply.raw.once("close", () => {
      if (reply.raw.headersSent) return;
      const eventLoopDelayMs = eventLoopDelaySince(request[STARTED]);
      log(
        "vibe64.server.request_abandoned",
        request,
        { elapsedMs: Math.round(performance.now() - request[STARTED]), ...(eventLoopDelayMs ? { eventLoopDelayMs } : {}) },
        "A request's client closed before its answer, measured from its arrival."
      );
    });
  });
  fastify.addHook("onSend", async (request, reply, payload) => {
    const elapsedMs = Math.round(performance.now() - (request[STARTED] ?? performance.now()));
    if (elapsedMs >= slowMs) {
      const eventLoopDelayMs = eventLoopDelaySince(request[STARTED] ?? performance.now());
      log(
        "vibe64.server.slow_answer",
        request,
        { statusCode: reply.statusCode, elapsedMs, ...(eventLoopDelayMs ? { eventLoopDelayMs } : {}) },
        "A request was answered late, measured from its arrival."
      );
    }
    return payload;
  });
}

export { registerSlowRequestLog, SLOW_ANSWER_MS };
