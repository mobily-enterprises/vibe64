import crypto, { randomUUID } from "node:crypto";
import http from "node:http";
import { lstat, mkdir, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { logOperationalEvent } from "@local/vibe64-core/server/logging";
import { admitSessionControlCaller } from "@local/vibe64-execution/server";
import { vibe64ErrorResponse, vibe64StatusCode } from "@local/vibe64-core/server/serverResponses";
import { AppError } from "@jskit-ai/kernel/server/runtime";
import { toText } from "@jskit-ai/kernel/shared/support/normalize";

/** @typedef {import("@jskit-ai/kernel/server/types").RuntimeEnv} RuntimeEnv */

/** @typedef {import("./types.js").AgentDatabaseCommandService} AgentDatabaseCommandService */
/** @typedef {import("./types.js").AgentEnvCommandService} AgentEnvCommandService */
/** @typedef {import("./types.js").AgentPreviewCommandService} AgentPreviewCommandService */
/** @typedef {import("./types.js").AgentSessionCommandService} AgentSessionCommandService */
/**
 * The command service a session's control server answers for; its logger
 * records the control lifecycle.
 * @typedef {AgentDatabaseCommandService | AgentEnvCommandService | AgentPreviewCommandService | AgentSessionCommandService} SessionCommandService
 */
/**
 * One session's control server and the credentials its agent received.
 * @typedef {object} SessionCommandServerEntry
 * @property {SessionCommandService} commandService
 * @property {string} generationId
 * @property {string} sessionId
 * @property {string} socketPath
 * @property {string} token
 * @property {import("node:http").Server} [server]
 * @property {boolean} [readyReported]
 */

const controlListeners = new Set();

function subscribeUnixCommandControlChanges(listener) {
  controlListeners.add(listener);
  return () => controlListeners.delete(listener);
}

/**
 * @param {SessionCommandServerEntry} entry
 * @param {string} reason
 * @param {string} [receivedGeneration]
 */
function reportUnixCommandControlChange(entry, reason, receivedGeneration = "") {
  const event = {
    socketPath: entry.socketPath,
    sessionId: entry.sessionId,
    generationId: entry.generationId,
    reason
  };
  logOperationalEvent(entry.commandService.logger, reason === "rejected" ? "warn" : "info", {
    component: "vibe64.agent_controls",
    event: `vibe64.agent_controls.${reason}`,
    ...event,
    receivedGeneration: /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu.test(receivedGeneration)
      ? receivedGeneration
      : ""
  }, "Managed assistant control lifecycle changed.");
  for (const listener of controlListeners) listener(event);
}

const DEAD_UNIX_COMMAND_SOCKET_CODES = new Set([
  "ECONNREFUSED",
  "ENOENT",
  "ENOTSOCK"
]);

/**
 * A command server's refusal of one request, with the route's own code and sentence.
 * @param {{ code: string, message: string }} refusal
 * @param {number} status
 */
function commandRequestError({ code, message }, status) {
  return new AppError(status, message, { code });
}

function shortCommandHash(value = "") {
  return crypto
    .createHash("sha256")
    .update(String(value || ""))
    .digest("hex")
    .slice(0, 16);
}

/**
 * The folder of one session's control sockets, `<TMPDIR>/v64-<uid>-<hash of its control folder>`: each session's
 * controls (its Git, session command, Preview, Env, database and Pages) listen there, and its Preview's browser worker
 * too. On a managed host TMPDIR is the workspace's temporary folder, which every viewed unit sees empty but for the
 * folders its view names, so a session's units get this folder back (sessionExecutionView.js) and no other session's.
 * It lives as long as the session's control folder, which removes it (removeCodexGitCommandSession): a unit binds the
 * folder, not a socket, so a socket made again in it while the unit runs is still reachable.
 * @param {string} controlFolder the session's wrappers' folder, which names its controls
 * @param {{ env: RuntimeEnv }} options
 */
function unixCommandSocketFolder(controlFolder, options) {
  const { env } = options;
  // readable-check: allow method-probe - platform object: process.getuid() exists only on POSIX
  const owner = typeof process.getuid === "function" ? process.getuid() : "user";
  const root = path.resolve(String(env.TMPDIR || "").trim() || tmpdir());
  return path.join(root, `v64-${owner}-${shortCommandHash(path.resolve(controlFolder))}`);
}

/**
 * A short socket path for one command identity (a socket's name in its session's control folder), in its session's
 * socket folder (unixCommandSocketFolder). Any TMPDIR a managed host gives, and any the editor starts sessions' controls
 * with (assertSessionTempRootFits), leaves room for it.
 * @param {string} identity
 * @param {{ env: RuntimeEnv }} options
 */
function unixCommandSocketPath(identity, options) {
  const folder = unixCommandSocketFolder(path.dirname(path.resolve(identity)), options);
  const socketPath = path.join(folder, `${shortCommandHash(identity)}.sock`);
  const maxBytes = process.platform === "darwin" ? 103 : 107;
  if (Buffer.byteLength(socketPath, "utf8") > maxBytes) {
    throw new AppError(
      500,
      "The assistant cannot start because the server's temporary directory path is too long. Ask the workspace administrator to shorten TMPDIR, then retry.",
      { code: "vibe64_agent_control_path_too_long" }
    );
  }
  return socketPath;
}

/**
 * Makes a control socket's folder, the server's alone, where it is missing. Every session runs as the account that
 * serves its controls, so a session could make that folder first: a link to a folder of its choosing, a file, or a
 * folder others may enter. Each is refused, never followed, and left as it is.
 * @param {string} folder
 */
async function ensureUnixCommandSocketFolder(folder) {
  await mkdir(path.dirname(folder), { recursive: true });
  await mkdir(folder, { mode: 0o700 }).catch((error) => {
    if (error?.code !== "EEXIST") throw error;
  });
  const info = await lstat(folder);
  // readable-check: allow method-probe - platform object: process.getuid() exists only on POSIX
  const uid = typeof process.getuid === "function" ? process.getuid() : info.uid;
  let problem = "";
  if (info.isSymbolicLink()) problem = "a link";
  else if (!info.isDirectory()) problem = "not a folder";
  else if (info.uid !== uid) problem = "another account's";
  else if ((info.mode & 0o077) !== 0) problem = "open to other accounts";
  if (problem) {
    throw new AppError(500, `The assistant cannot start because its control folder ${folder} is ${problem}. Remove it, then retry.`, {
      code: "vibe64_agent_control_folder_unsafe"
    });
  }
}

async function unixCommandSocketIsPresent(socketPath = "") {
  try {
    return (await stat(socketPath)).isSocket();
  } catch {
    return false;
  }
}

/**
 * @param {SessionCommandServerEntry} entry
 * @param {object} [options]
 * @param {string} [options.healthPath]
 * @param {string} [options.sessionId]
 * @param {string} [options.socketPath]
 * @param {number} [options.timeoutMs]
 */
async function unixJsonCommandServerIsHealthy(entry, options = {}) {
  const {
    healthPath = "",
    sessionId = "",
    socketPath = "",
    timeoutMs = 2000
  } = options;
  if (!entry.server || !await unixCommandSocketIsPresent(socketPath)) {
    return false;
  }
  try {
    const response = await requestUnixJsonCommand({
      body: {
        generationId: entry.generationId,
        sessionId,
        token: entry.token
      },
      path: healthPath,
      socketPath,
      timeoutMs
    });
    const healthy = response.statusCode === 200 &&
      response.payload?.ok === true &&
      String(response.payload?.generationId || "").trim() === String(entry.generationId || "").trim() &&
      String(response.payload?.sessionId || "").trim() === String(sessionId || "").trim();
    if (healthy && !entry.readyReported) {
      entry.readyReported = true;
      reportUnixCommandControlChange(entry, "ready");
    }
    return healthy;
  } catch (cause) {
    if (DEAD_UNIX_COMMAND_SOCKET_CODES.has(String(cause?.code || ""))) return false;
    // An uncertain probe must not retire a live listener and invalidate every
    // assistant that inherited its controls. Only a proven dead socket is replaceable.
    logOperationalEvent(entry.commandService.logger, "warn", {
      component: "vibe64.agent_controls",
      event: "vibe64.agent_controls.health_unavailable",
      sessionId,
      socketPath,
      generationId: entry.generationId,
      code: cause?.code || ""
    }, "Managed assistant control health could not be verified; existing listener retained.");
    throw Object.assign(
      new Error(
        "Managed assistant control health could not be verified. Retry the connection; existing command credentials and work have been retained.",
        { cause }
      ),
      {
        code: "vibe64_agent_control_unavailable",
        retryable: true
      }
    );
  }
}

async function closeUnixJsonCommandServer(commandServers, socketPath = "", entry = null, reason = "replaced") {
  if (entry?.server) {
    await new Promise((resolve) => entry.server.close(() => resolve())).catch(() => null);
    reportUnixCommandControlChange(entry, reason);
  }
  if (commandServers.get(socketPath) === entry) {
    commandServers.delete(socketPath);
  }
}

async function removeDeadUnixJsonCommandSocket(socketPath = "", options = {}) {
  const {
    healthPath = "",
    ownerErrorMessage = "The Unix command socket is owned by an unverified listener.",
    timeoutMs = 2000
  } = options;
  if (!await unixCommandSocketIsPresent(socketPath)) {
    return;
  }
  try {
    await requestUnixJsonCommand({
      body: {},
      path: healthPath,
      socketPath,
      timeoutMs
    });
  } catch (error) {
    if (DEAD_UNIX_COMMAND_SOCKET_CODES.has(String(error?.code || ""))) {
      await rm(socketPath, { force: true });
      return;
    }
    throw error;
  }
  const error = new Error(ownerErrorMessage);
  error.code = "vibe64_agent_control_owner_unverified";
  throw error;
}

async function listenUnixJsonCommandServer(server, socketPath = "") {
  await new Promise((resolve, reject) => {
    const handleError = (error) => reject(error);
    server.once("error", handleError);
    server.listen(socketPath, () => {
      server.off("error", handleError);
      resolve();
    });
  });
  server.unref();
}

/**
 * The per-session control servers of one agent command. Each server listens on
 * its own Unix socket and accepts only requests that carry its random token,
 * its session and its generation; the agent receives all three in its
 * environment. `routes` maps each route path to { handle, token, status }:
 * `handle` receives { commandService, input, fields, request, response,
 * sessionId }, where `fields` is the input without the token, session and
 * generation that admitted it, and returns the JSON result, or undefined after writing the response itself;
 * `token` names the entry token the route accepts (default "token"); `status`
 * maps a result to its HTTP status (default 200). `<routePrefix>/health` is
 * served for every server.
 * @param {object} dependencies
 * @param {string} dependencies.routePrefix
 * @param {object} [dependencies.routes] each route's handler, by path
 * @param {string[]} [dependencies.extraTokens]
 * @param {string} dependencies.label
 * @param {number} dependencies.maxBytes
 * @param {object} dependencies.invalidJsonError
 * @param {object} dependencies.tooLargeError
 * @param {object} dependencies.notFound
 * @param {object} dependencies.rejection
 * @param {object} dependencies.requestFailure
 * @param {(payload: object) => object} [dependencies.errorBody]
 * @param {number} [dependencies.healthTimeoutMs]
 */
function createSessionCommandServers({
  routePrefix,
  routes = {},
  extraTokens = [],
  label,
  maxBytes,
  invalidJsonError,
  tooLargeError,
  notFound,
  rejection,
  requestFailure,
  errorBody = (payload) => payload,
  healthTimeoutMs = 2000
}) {
  const healthPath = `${routePrefix}/health`;
  const servers = new Map();
  const preparations = new Map();

  async function serve(entry, request, response) {
    try {
      const route = request.method !== "POST"
        ? null
        : request.url === healthPath ? { token: "token" } : routes[request.url];
      if (!route) {
        sendJsonCommandResponse(response, 404, notFound);
        return;
      }
      const input = await readJsonCommandRequest(request, { invalidJsonError, maxBytes, tooLargeError });
      const tokenMatches = toText(input.token) === entry[route.token || "token"];
      const sessionMatches = toText(input.sessionId) === entry.sessionId;
      if (!tokenMatches || !sessionMatches || toText(input.generationId) !== entry.generationId) {
        if (tokenMatches && sessionMatches) reportUnixCommandControlChange(entry, "rejected", toText(input.generationId));
        sendJsonCommandResponse(response, rejection.statusCode, rejection.payload);
        return;
      }
      if (request.url === healthPath) {
        sendJsonCommandResponse(response, 200, { generationId: entry.generationId, ok: true, sessionId: entry.sessionId });
        return;
      }
      await admitCaller(entry, request.socket);
      const result = await route.handle({
        commandService: entry.commandService,
        input,
        fields: Object.fromEntries(Object.entries(input).filter(([name]) => !["token", "sessionId", "generationId"].includes(name))),
        request,
        response,
        sessionId: entry.sessionId
      });
      if (result !== undefined && !response.destroyed) {
        sendJsonCommandResponse(response, route.status ? route.status(result) : 200, result);
      }
    } catch (error) {
      if (response.destroyed || response.headersSent) return;
      const payload = vibe64ErrorResponse(error, requestFailure);
      // A refusal answers with its own status; any other failure with its code's status.
      sendJsonCommandResponse(response, error instanceof AppError ? error.status : vibe64StatusCode(payload), errorBody(payload));
    }
  }

  // On a managed host every session can read every session's tokens, so a route also needs its caller to be the
  // editor or a process in one of the entry's session's units (sessionPeer.js); health reveals nothing and is the
  // editor's own check, so it needs only the token.
  async function admitCaller(entry, socket) {
    let caller;
    try {
      caller = await admitSessionControlCaller(socket, entry.sessionId, { env: process.env });
    } catch (cause) {
      throw new AppError(503, `Vibe64 could not tell which work sent this ${label} request, so it refused it: ${cause.message}`, {
        code: "vibe64_agent_control_peer_unverified"
      });
    }
    if (caller.admitted) return;
    logOperationalEvent(entry.commandService.logger, "warn", {
      component: "vibe64.agent_controls",
      event: "vibe64.agent_controls.peer_refused",
      executionId: caller.executionId || "",
      generationId: entry.generationId,
      pid: caller.pid,
      sessionId: entry.sessionId,
      socketPath: entry.socketPath
    }, "A managed assistant control refused a request from outside its session's work.");
    throw new AppError(403, `This ${label} control belongs to another session's work, which alone may use it.`, {
      code: "vibe64_agent_control_peer_refused"
    });
  }

  function healthy(entry, sessionId, socketPath) {
    return unixJsonCommandServerIsHealthy(entry, { healthPath, sessionId, socketPath, timeoutMs: healthTimeoutMs });
  }

  /**
   * @param {SessionCommandService} commandService
   * @param {string} sessionId
   * @param {string} socketPath
   */
  async function prepare(commandService, sessionId, socketPath) {
    const existing = servers.get(socketPath);
    if (existing?.commandService === commandService && existing.sessionId === sessionId &&
      await healthy(existing, sessionId, socketPath)) {
      return existing;
    }
    await closeUnixJsonCommandServer(servers, socketPath, existing);
    await ensureUnixCommandSocketFolder(path.dirname(socketPath));
    await removeDeadUnixJsonCommandSocket(socketPath, {
      healthPath,
      ownerErrorMessage: `The managed ${label} socket is owned by an unverified listener.`,
      timeoutMs: healthTimeoutMs
    });
    const entry = { commandService, generationId: randomUUID(), sessionId, socketPath, token: randomUUID() };
    for (const name of extraTokens) entry[name] = randomUUID();
    entry.server = http.createServer((request, response) => serve(entry, request, response));
    await listenUnixJsonCommandServer(entry.server, socketPath);
    servers.set(socketPath, entry);
    if (!await healthy(entry, sessionId, socketPath)) {
      await closeUnixJsonCommandServer(servers, socketPath, entry);
      await rm(socketPath, { force: true }).catch(() => null);
      throw Object.assign(new Error(`Managed ${label} control did not pass its ownership health check.`), {
        code: "vibe64_agent_control_unavailable"
      });
    }
    return entry;
  }

  /**
   * Returns the session's live server on socketPath, starting a new one with
   * fresh credentials when none is healthy. Preparations of one socket run
   * one at a time.
   * @param {object} request
   * @param {SessionCommandService} request.commandService
   * @param {string} [request.sessionId]
   * @param {string} [request.socketPath]
   */
  async function ensure({ commandService, sessionId = "", socketPath = "" }) {
    const normalizedSessionId = toText(sessionId);
    for (let pending = preparations.get(socketPath); pending; pending = preparations.get(socketPath)) {
      await pending.catch(() => null);
    }
    const preparation = prepare(commandService, normalizedSessionId, socketPath);
    preparations.set(socketPath, preparation);
    try {
      return await preparation;
    } finally {
      if (preparations.get(socketPath) === preparation) preparations.delete(socketPath);
    }
  }

  async function close(socketPath = "") {
    await preparations.get(socketPath)?.catch(() => null);
    const entry = servers.get(socketPath);
    await closeUnixJsonCommandServer(servers, socketPath, entry, "session-closed");
    await rm(socketPath, { force: true }).catch(() => null);
    return entry?.server ? 1 : 0;
  }

  async function closeForSession(sessionId = "") {
    await Promise.all([...preparations.values()].map((preparation) => preparation.catch(() => null)));
    const normalizedSessionId = toText(sessionId);
    let closed = 0;
    for (const [socketPath, entry] of [...servers.entries()]) {
      if (entry.sessionId === normalizedSessionId) closed += await close(socketPath);
    }
    return closed;
  }

  return Object.freeze({
    close,
    closeForSession,
    ensure
  });
}

function requestUnixJsonCommand({
  body = {},
  path: requestPath = "/",
  socketPath = "",
  timeoutMs = 2000
} = {}) {
  const requestBody = JSON.stringify(body);
  return new Promise((resolve, reject) => {
    const request = http.request({
      // A connection of its own, closed with the answer: a request reaches whatever listens on the path now, never a
      // replaced listener's kept connection, and leaves no connection holding its process up once the work has ended.
      agent: false,
      headers: {
        "Content-Length": Buffer.byteLength(requestBody),
        "Content-Type": "application/json"
      },
      method: "POST",
      path: requestPath,
      socketPath,
      timeout: timeoutMs
    }, (response) => {
      let text = "";
      response.setEncoding("utf8");
      response.on("data", (chunk) => {
        text += chunk;
      });
      response.once("end", () => {
        let payload = null;
        try {
          payload = JSON.parse(text || "{}");
        } catch {
          payload = null;
        }
        resolve({
          payload,
          statusCode: Number(response.statusCode || 0),
          text
        });
      });
    });
    request.once("error", reject);
    request.once("timeout", () => {
      const error = new Error("Unix command request timed out.");
      error.code = "ETIMEDOUT";
      request.destroy(error);
    });
    request.end(requestBody);
  });
}

async function readJsonCommandRequest(request, options = {}) {
  const {
    invalidJsonError = {},
    maxBytes,
    tooLargeError = {}
  } = options;
  const chunks = [];
  let size = 0;

  const text = await new Promise((resolve, reject) => {
    request.on("data", (chunk) => {
      size += chunk.length;
      if (size > maxBytes) {
        const error = commandRequestError(tooLargeError, 413);
        reject(error);
        request.destroy(error);
        return;
      }
      chunks.push(chunk);
    });
    request.once("error", reject);
    request.once("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
  });

  try {
    const parsed = JSON.parse(text || "{}");
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? parsed
      : {};
  } catch {
    throw commandRequestError(invalidJsonError, 400);
  }
}

function sendJsonCommandResponse(response, statusCode, payload = {}) {
  const text = JSON.stringify(payload);
  response.writeHead(statusCode, {
    "Content-Length": Buffer.byteLength(text),
    "Content-Type": "application/json"
  });
  response.end(text);
}

export {
  createSessionCommandServers,
  removeDeadUnixJsonCommandSocket,
  requestUnixJsonCommand,
  shortCommandHash,
  subscribeUnixCommandControlChanges,
  unixCommandSocketFolder,
  unixCommandSocketPath,
  unixCommandSocketIsPresent
};
