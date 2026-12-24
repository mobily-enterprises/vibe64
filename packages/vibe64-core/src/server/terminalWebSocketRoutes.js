import {
  isTrustedStudioWebSocketRequest
} from "./localStudioRequest.js";
import {
  resolveProjectRequestContext,
  runWithProjectRequestContext
} from "./projectRequestContext.js";

/** @typedef {import("@jskit-ai/kernel/server/types").RuntimeFastify} RuntimeFastify */
/** @typedef {import("./types.js").StudioProjectContext} StudioProjectContext */

function sendSocketJson(socket, payload) {
  if (socket.readyState !== 1) {
    return;
  }
  socket.send(JSON.stringify(payload));
}

function publicTerminalSnapshot(session) {
  const {
    unsubscribe,
    ...publicSession
  } = session || {};
  void unsubscribe;
  return publicSession;
}

/**
 * @param {RuntimeFastify} fastify
 * @param {object} [options]
 * @param {boolean} options.localhostCheckBypassed whether the server was started with the localhost check bypassed
 * @param {StudioProjectContext} [options.projectContext]
 * @param {boolean} [options.projectScoped]
 * @param {string} options.routePath
 * @param {(service: object, input: object) => Promise<object>} options.resize
 * @param {object} options.service the service the route's handlers receive
 * @param {string} [options.serviceUnavailableMessage]
 * @param {(service: object, input: object) => object} options.subscribe
 * @param {(service: object, input: object) => Promise<object>} options.write
 */
function registerTerminalWebSocketRoute(
  fastify,
  {
    localhostCheckBypassed,
    projectContext,
    projectScoped = true,
    routePath,
    resize,
    service,
    serviceUnavailableMessage,
    subscribe,
    write
  } = {}
) {
  if (!service || typeof service !== "object") {
    throw new Error(serviceUnavailableMessage || "Terminal service is unavailable.");
  }

  fastify.get(
    routePath,
    { websocket: true },
    (socket, request) => {
      let subscription = null;
      let closed = false;

      const closeSubscription = () => {
        if (closed) {
          return;
        }
        closed = true;
        // readable-check: allow optional-call - optional operation: a subscription exists only once the stream started and may not need unsubscribing
        subscription?.unsubscribe?.();
        subscription = null;
      };

      const closeWithError = (closeCode, error, errorCode = "") => {
        if (closed) return;
        sendSocketJson(socket, {
          ...(errorCode ? { code: errorCode } : {}),
          error,
          type: "error"
        });
        socket.close(closeCode, error);
      };

      if (!isTrustedStudioWebSocketRequest(request, { localhostCheckBypassed })) {
        closeWithError(1008, "Open this terminal from its Vibe64 page.");
        return;
      }

      // Close can precede any awaited authority or observer attachment.
      socket.on("close", closeSubscription);
      socket.on("error", closeSubscription);

      let projectContextValue;
      const withProjectContext = (operation) => {
        return projectScoped
          ? runWithProjectRequestContext(projectContextValue, operation)
          : operation();
      };
      // Whether the project is known: true once it is (or the route needs none), false when it cannot be.
      const authority = (async () => {
        if (projectScoped) {
          projectContextValue = await resolveProjectRequestContext({
            projectContext,
            request
          });
        }
        return true;
      })().catch((error) => {
        closeWithError(1008, String(error?.message || error || "Vibe64 project request failed."));
        return false;
      });

      const routeParams = request.params || {};
      const sessionId = String(routeParams.sessionId || "");
      const terminalSessionId = String(routeParams.terminalSessionId || "");
      const toolId = String(routeParams.toolId || "");
      const jobId = String(routeParams.jobId || "");

      // A socket emits each frame once, to the listeners it has then, and the browser sends its first size and any
      // queued input as soon as it opens: listen from the first turn, and hold the frames until the project is known.
      // PTY writes may await authorization or execution; preserve wire order.
      let messageQueue = authority;
      socket.on("message", (rawMessage) => {
        messageQueue = messageQueue.then(async () => {
          if (closed || !await authority) return;
          try {
            await withProjectContext(async () => {
              const message = JSON.parse(rawMessage.toString());
              if (message?.type === "input") {
                const response = await write(service, {
                  data: message.data,
                  jobId,
                  request,
                  sessionId,
                  terminalSessionId,
                  toolId
                });
                if (response?.ok === false) {
                  sendSocketJson(socket, {
                    error: response.error || "Terminal input failed.",
                    type: "error"
                  });
                }
                return;
              }
              if (message?.type === "resize") {
                const response = await resize(service, {
                  cols: message.cols,
                  jobId,
                  request,
                  rows: message.rows,
                  sessionId,
                  isClosed: () => closed,
                  terminalSessionId,
                  toolId
                });
                if (response?.ok === false) {
                  sendSocketJson(socket, {
                    error: response.error || "Terminal resize failed.",
                    type: "resize.error"
                  });
                }
              }
            });
          } catch (error) {
            sendSocketJson(socket, {
              error: String(error?.message || error || "Terminal socket message failed."),
              type: "error"
            });
          }
        });
        return messageQueue;
      });

      void authority.then((known) => {
        if (closed || !known) return;
        return withProjectContext(() => Promise.resolve(subscribe(service, {
          jobId,
          request,
          sessionId,
          isClosed: () => closed,
          subscriber: (message) => {
            if (closed) return;
            sendSocketJson(socket, message);
          },
          terminalSessionId,
          toolId
        }))).then((result) => {
          if (closed) {
            // readable-check: allow optional-call - optional operation: a subscription result may not need unsubscribing
            result?.unsubscribe?.();
            return;
          }
          if (result?.ok === false) {
            closeWithError(
              1008,
              result.error || "Terminal session not found.",
              String(result.code || "")
            );
            return;
          }
          subscription = result;
          sendSocketJson(socket, {
            session: publicTerminalSnapshot(result),
            type: "snapshot"
          });
        }).catch((error) => {
          closeWithError(1011, String(error?.message || error || "Terminal stream failed."));
        });
      }).catch((error) => {
        closeWithError(1008, String(error?.message || error || "Vibe64 project request failed."));
      });
    }
  );
}

export {
  registerTerminalWebSocketRoute
};
