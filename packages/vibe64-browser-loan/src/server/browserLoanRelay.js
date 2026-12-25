// The browser loan's relay: the one socket between the lender's browser (the Vibe64 extension) and the session's
// AI. The extension pairs once with the loan's one-time code; the AI's commands go to it and its answers come back,
// each with a time limit, and a command whose caller went away or whose time ran out is cancelled in the browser. A
// result too large for one socket frame (the socket server's 1 MiB) comes as ordered result-part frames, which the
// relay joins back into the result, at most MAX_RESULT_BYTES (a larger one fails, and is cancelled, alone). One browser
// per loan, and the loan ends when that browser disconnects.
//
// It works over any WebSocket-like object (send, close, ping, on "message" | "close" | "pong"), so the upgrade
// wiring only hands sockets in.
import { AppError } from "@jskit-ai/kernel/server/runtime/errors";
import { MAX_FRAME_BYTES, MESSAGE_TYPES } from "../../extension/protocol.js";

// The extension says hello as soon as its socket opens.
const HELLO_MS = 3_000;
// Sockets that may wait for their hello at once, only while a loan waits to pair; a new one takes the place of the
// oldest, so silent sockets can never keep the lender's own browser out.
const MAX_WAITING = 4;
// The largest result, joined from its parts, and so the most parts one result takes.
const MAX_RESULT_BYTES = 16 * 1024 * 1024;
const MAX_RESULT_PARTS = Math.ceil(MAX_RESULT_BYTES / MAX_FRAME_BYTES) + 1;
const DEFAULT_COMMAND_MS = 30_000;
const MAX_COMMAND_MS = 120_000;
// While the extension asks the lender (a prompt in the browser), the command waits this long for the answer.
const ASKING_MS = 120_000;
const MAX_IN_FLIGHT = 4;
// Commands waiting behind those in the browser.
const MAX_QUEUED = 32;
const PING_MS = 20_000;
const PONG_MS = 45_000;

const CLOSE_NORMAL = 1000;
const CLOSE_GOING_AWAY = 1001;
const CLOSE_INTERNAL_ERROR = 1011;
const CLOSE_NOT_PAIRED = 4403;
const CLOSE_NO_HELLO = 4408;
const CLOSE_OLD_EXTENSION = 4426;
const NOT_PAIRED = "Not paired.";
// The reason the extension shows when the lists could not be read: a close reason holds at most 123 bytes.
const SITE_LISTS_UNREADABLE = "Your saved site lists can't be read, so the loan ended. Fix them in Settings, Your browser.";

// What the browser can answer when it does not do a command, and what the AI is told.
const BROWSER_REFUSALS = Object.freeze({
  declined: [403, "The person who lent the browser declined this."],
  "not-in-group": [409, "That tab is not in the browser's Vibe64 tab group."],
  "refused-method": [403, "The Vibe64 extension refuses that command."],
  "blocked-site": [403, "That site is blocked for the AI by the person who lent the browser."],
  "not-allowed-site": [403, "That site is not on the list of sites the person who lent the browser lets the AI use."],
  failed: [409, "The browser could not do it."]
});

function notConnected(message = "The lent browser is not connected.") {
  return new AppError(409, message, { code: "vibe64_browser_not_connected" });
}

function cancelled() {
  return new AppError(499, "The browser command was cancelled: its caller went away.", { code: "vibe64_browser_cancelled" });
}

/** The browser's `{ reason, message? }` for a command it did not do; an unknown reason is "failed". */
function browserRefusal(error) {
  const reason = Object.hasOwn(BROWSER_REFUSALS, String(error?.reason)) ? error.reason : "failed";
  const [status, message] = BROWSER_REFUSALS[reason];
  const said = typeof error?.message === "string" ? error.message.slice(0, 500) : "";
  const details = said ? { reason, message: said } : { reason };
  return new AppError(status, said ? `${message} (${said})` : message, { code: `vibe64_browser_${reason}`, details });
}

function messageText(data) {
  if (Array.isArray(data)) return Buffer.concat(data);
  if (data instanceof ArrayBuffer) return Buffer.from(data);
  return data;
}

function majorVersion(version) {
  return Number.parseInt(String(version ?? "").split(".")[0], 10);
}

function clampTimeout(timeoutMs) {
  const ms = Math.floor(Number(timeoutMs));
  return Number.isFinite(ms) ? Math.min(MAX_COMMAND_MS, Math.max(1, ms)) : DEFAULT_COMMAND_MS;
}

/**
 * @param {object} dependencies
 * @param {{ current: Function, pair: Function, connectionChanged: Function, recordCommand: Function, end: Function,
 *   onEnd: Function }} dependencies.browserLoan
 * @param {string[]} dependencies.extensionIds the Vibe64 extension's ids; none admits nothing
 * @param {string[]} dependencies.ops the commands the AI may send
 * @param {number} dependencies.protocolVersion the oldest extension protocol major this relay speaks
 * @param {() => Promise<{ allow: string[], block: string[], askBeforeNewSites: boolean }>} dependencies.siteLists the
 *   lender's site lists, which the browser gets in ready; the wiring sends later changes with sendSiteLists
 * @param {{ warn: Function }} dependencies.logger
 */
function createBrowserLoanRelay({
  browserLoan,
  extensionIds,
  ops,
  protocolVersion,
  siteLists,
  logger,
  setTimer = setTimeout,
  clearTimer = clearTimeout
}) {
  const origins = new Set(extensionIds.map((id) => `chrome-extension://${id}`));
  const allowedOps = new Set(ops);
  // Sockets not yet paired, each with the timer that closes it without a hello and the editor host it reached.
  const waiting = new Map();
  // The paired browser: { socket, loanId, ready, listsChanged, inFlight: Map, queue: [], pingTimer, pongTimer }.
  let attached = null;
  let sequence = 0;

  /**
   * Cookie sign-in and the same-origin rule for writes do not apply to this one route: the browser that calls it is
   * the extension, so its origin and the loan's one-time code are what admit it.
   */
  function admits({ origin }) {
    return origins.has(String(origin || ""));
  }

  function write(socket, message) {
    try {
      socket.send(JSON.stringify(message));
    } catch (error) {
      logger.warn({ error: String(error?.message || error) }, "Vibe64 could not write to the lent browser.");
    }
  }

  function shut(socket, code, reason) {
    try {
      socket.close(code, reason);
    } catch (error) {
      logger.warn({ error: String(error?.message || error) }, "Vibe64 could not close the lent browser's socket.");
    }
  }

  /** Lets go of the paired browser: its timers stop and every command still waiting fails with `error`. */
  function release(error) {
    if (!attached) return null;
    const released = attached;
    attached = null;
    clearTimer(released.pingTimer);
    clearTimer(released.pongTimer);
    const commands = [...released.inFlight.values(), ...released.queue];
    released.inFlight.clear();
    released.queue.length = 0;
    for (const command of commands) settle(command).reject(error);
    return released;
  }

  /** A command leaves for good: its timer stops and its caller's signal is no longer heard. */
  function settle(command) {
    clearTimer(command.timer);
    command.forget();
    return command;
  }

  /** Takes a command out of the queue, or out of the browser, which is told to drop it; false if it already left. */
  function withdraw(command) {
    if (!attached) return false;
    if (attached.inFlight.get(command.id) === command) {
      attached.inFlight.delete(command.id);
      write(attached.socket, { type: "cancel", id: command.id });
      pump();
      return true;
    }
    const index = attached.queue.indexOf(command);
    if (index < 0) return false;
    attached.queue.splice(index, 1);
    return true;
  }

  /** The browser broke the connection's rules or went away: close it with `code` and end the loan. */
  function drop(code, reason) {
    const released = release(notConnected());
    if (!released) return;
    if (code) shut(released.socket, code, reason);
    browserLoan.end("disconnected");
  }

  function waitForPong() {
    clearTimer(attached.pongTimer);
    attached.pongTimer = setTimer(() => {
      logger.warn({}, "The lent browser stopped answering; its loan ends.");
      drop(CLOSE_NORMAL, "The browser stopped answering.");
    }, PONG_MS);
  }

  function pingLater() {
    attached.pingTimer = setTimer(() => {
      if (!attached) return;
      try {
        attached.socket.ping();
      } catch (error) {
        logger.warn({ error: String(error?.message || error) }, "Vibe64 could not ping the lent browser.");
      }
      pingLater();
    }, PING_MS);
  }

  function pump() {
    while (attached && attached.inFlight.size < MAX_IN_FLIGHT && attached.queue.length) {
      const command = attached.queue.shift();
      attached.inFlight.set(command.id, command);
      write(attached.socket, { type: "command", id: command.id, op: command.op, params: command.params });
    }
  }

  function finish(id) {
    const command = attached?.inFlight.get(id);
    if (!command) return null;
    attached.inFlight.delete(id);
    settle(command);
    pump();
    return command;
  }

  function timeOut(command) {
    command.timer = setTimer(() => {
      if (!withdraw(command)) return;
      settle(command);
      const message = `The browser did not answer "${command.op}" in time.`;
      command.reject(new AppError(504, message, { code: "vibe64_browser_timed_out" }));
    }, command.timeoutMs);
  }

  // The socket server refuses a frame over 1 MiB (the editor's EDITOR_WEBSOCKET_OPTIONS, server/lib/editorSockets.js),
  // which closes the socket and so ends the loan; a frame that is not JSON is ignored.
  function parse(data) {
    try {
      const message = JSON.parse(String(messageText(data)));
      return message && typeof message === "object" ? message : {};
    } catch {
      return {};
    }
  }

  /** The lender's lists, read again while a save came during the read, so ready never carries older ones. */
  async function listsForReady(socket) {
    let lists;
    do {
      attached.listsChanged = false;
      lists = await siteLists();
    } while (attached?.socket === socket && attached.listsChanged);
    return lists;
  }

  /**
   * The first message pairs the socket, or closes it; the same words whatever kept it from pairing. The loan counts as
   * connected, and takes commands, only once the browser has the lender's site lists, which come with ready.
   */
  async function hello(socket, message, workspace) {
    const major = majorVersion(message.version);
    if (message.type === "hello" && (!Number.isFinite(major) || major < protocolVersion)) {
      shut(socket, CLOSE_OLD_EXTENSION, "Download the Vibe64 browser extension again.");
      return;
    }
    const loan = message.type === "hello" && !attached ? browserLoan.pair(message.code) : null;
    if (!loan) {
      shut(socket, CLOSE_NOT_PAIRED, NOT_PAIRED);
      return;
    }
    attached = {
      socket,
      loanId: loan.id,
      ready: false,
      listsChanged: false,
      inFlight: new Map(),
      queue: [],
      pingTimer: null,
      pongTimer: null
    };
    let lists;
    try {
      lists = await listsForReady(socket);
    } catch (error) {
      // Without its lists the browser would let the AI onto blocked sites: the loan ends instead.
      logger.warn({ error: String(error?.message || error), cause: error?.cause?.message }, "Vibe64 could not read the browser's site lists; the loan ends.");
      if (attached?.socket === socket) drop(CLOSE_INTERNAL_ERROR, SITE_LISTS_UNREADABLE);
      return;
    }
    // The browser went away, or the loan ended, while the lists were read.
    if (attached?.socket !== socket) return;
    attached.ready = true;
    browserLoan.connectionChanged(true);
    // endsAt null: the loan has no end time, by the host's policy, so the browser sets none.
    write(socket, {
      type: "ready",
      endsAt: loan.endsAt,
      project: loan.projectSlug,
      workspace,
      siteLists: { allow: lists.allow, block: lists.block, askBeforeNewSites: lists.askBeforeNewSites !== false }
    });
    pingLater();
    waitForPong();
  }

  /** A result part for a command waiting: wrong order or a whole that is not its result fails only that command. */
  function resultPart(message) {
    const command = attached.inFlight.get(message.id);
    if (!command) return;
    const fail = (said) => {
      finish(command.id);
      command.reject(browserRefusal({ reason: "failed", message: said }));
    };
    const index = message.index;
    const parts = command.parts || { count: message.count, data: [], bytes: 0 };
    if (!Number.isInteger(parts.count) || parts.count < 1 || parts.count > MAX_RESULT_PARTS) {
      fail(`The browser sent a result in more than ${MAX_RESULT_PARTS} parts.`);
      return;
    }
    if (typeof message.data !== "string" || !message.data) {
      fail("The browser sent an empty result part.");
      return;
    }
    if (index !== parts.data.length || message.count !== parts.count) {
      fail("The browser sent the result's parts out of order.");
      return;
    }
    parts.bytes += Buffer.byteLength(message.data);
    if (parts.bytes > MAX_RESULT_BYTES) {
      // Only this command fails: the browser is told to drop it, so its later parts never come or are ignored.
      logger.warn({ bytes: parts.bytes }, "The lent browser sent a result over the size cap.");
      withdraw(command);
      settle(command);
      command.reject(browserRefusal({ reason: "failed", message: `The result is larger than ${MAX_RESULT_BYTES / 1024 / 1024} MiB.` }));
      return;
    }
    parts.data.push(message.data);
    command.parts = parts;
    if (parts.data.length < parts.count) return;
    let whole;
    try {
      whole = JSON.parse(parts.data.join(""));
    } catch {
      whole = null;
    }
    if (whole?.type !== "result" || whole.id !== command.id) {
      fail("The browser's result parts did not make its result.");
      return;
    }
    answer(whole);
  }

  function answer(message) {
    if (message.type === "stop") {
      browserLoan.end("stopped");
      return;
    }
    if (message.type === "asking") {
      // The lender's answer gets its time once: a browser saying asking again does not hold the command longer.
      const command = attached.inFlight.get(message.id);
      if (!command || command.asked) return;
      command.asked = true;
      clearTimer(command.timer);
      command.timeoutMs = ASKING_MS;
      timeOut(command);
      return;
    }
    if (message.type === MESSAGE_TYPES.resultPart) {
      resultPart(message);
      return;
    }
    if (message.type !== "result") return;
    const command = finish(message.id);
    if (!command) return;
    if (message.ok === true) command.resolve(message.value);
    else command.reject(browserRefusal(message.error));
  }

  /** A socket that has not said hello in time, or the oldest silent one when a new socket needs its place. */
  function noHello(socket) {
    clearTimer(waiting.get(socket));
    waiting.delete(socket);
    shut(socket, CLOSE_NO_HELLO, "No hello.");
  }

  /** A loan that waits for its browser to pair: no other admits a socket. */
  function waitsToPair() {
    const loan = browserLoan.current();
    return Boolean(loan && loan.pairedAt === null);
  }

  /**
   * @param {object} socket
   * @param {{ workspace?: string }} [connection] the editor host the socket reached, which ready tells the browser
   */
  function accept(socket, { workspace = "" } = {}) {
    if (attached || !waitsToPair()) {
      shut(socket, CLOSE_NOT_PAIRED, NOT_PAIRED);
      return;
    }
    if (waiting.size >= MAX_WAITING) noHello(waiting.keys().next().value);
    waiting.set(socket, setTimer(() => noHello(socket), HELLO_MS));

    socket.on("message", (data) => {
      const message = parse(data);
      if (waiting.has(socket)) {
        clearTimer(waiting.get(socket));
        waiting.delete(socket);
        hello(socket, message, String(workspace).toLowerCase()).catch((error) => {
          logger.warn({ error: String(error?.message || error) }, "Vibe64 could not pair the lent browser.");
        });
        return;
      }
      if (attached?.socket === socket) answer(message);
    });
    socket.on("pong", () => {
      if (attached?.socket === socket) waitForPong();
    });
    socket.on("close", () => {
      if (waiting.has(socket)) {
        clearTimer(waiting.get(socket));
        waiting.delete(socket);
      }
      if (attached?.socket === socket) drop(null);
    });
  }

  /**
   * Sends the AI's command to the lent browser of the loan the command group found for its session (`loanId`); answers
   * the browser's value. Its caller going away (`signal`) takes it out of the queue, or cancels it in the browser.
   * @param {{ loanId: string, op: string, params?: object, timeoutMs?: number, signal?: AbortSignal }} command
   */
  function send({ loanId, op, params, timeoutMs = DEFAULT_COMMAND_MS, signal }) {
    const loan = browserLoan.current();
    if (!loan || !loanId || loan.id !== loanId) {
      return Promise.reject(new AppError(403, "No browser is lent to this session.", { code: "vibe64_browser_not_lent" }));
    }
    if (!attached || attached.loanId !== loan.id || !loan.connected) return Promise.reject(notConnected());
    if (!allowedOps.has(op)) {
      return Promise.reject(new AppError(400, `"${op}" is not a browser command.`, { code: "vibe64_browser_op_invalid" }));
    }
    if (signal?.aborted) return Promise.reject(cancelled());
    if (attached.queue.length >= MAX_QUEUED) {
      const message = `The lent browser already has ${MAX_QUEUED} commands waiting: wait for them first.`;
      return Promise.reject(new AppError(429, message, { code: "vibe64_browser_busy" }));
    }
    browserLoan.recordCommand({ op, method: op === "cdp" ? params?.method : undefined });
    return new Promise((resolve, reject) => {
      sequence += 1;
      const command = {
        id: String(sequence),
        op,
        params,
        timeoutMs: clampTimeout(timeoutMs),
        asked: false,
        resolve,
        reject,
        timer: null,
        forget: () => {}
      };
      if (signal) {
        const abort = () => {
          if (!withdraw(command)) return;
          settle(command);
          reject(cancelled());
        };
        signal.addEventListener("abort", abort, { once: true });
        command.forget = () => signal.removeEventListener("abort", abort);
      }
      timeOut(command);
      attached.queue.push(command);
      pump();
    });
  }

  /** The lender's changed lists, for a browser that has had its ready; one still pairing reads them again first. */
  function sendSiteLists(lists) {
    if (!attached) return;
    if (attached.ready) write(attached.socket, { type: "site-lists", ...lists });
    else attached.listsChanged = true;
  }

  const unsubscribe = browserLoan.onEnd((loan, ended) => {
    if (!attached || attached.loanId !== loan.id) return;
    const released = release(notConnected("The browser loan ended."));
    write(released.socket, { type: "end", reason: ended.reason });
    shut(released.socket, CLOSE_NORMAL, "The browser loan ended.");
  });

  /** For shutdown: the loan ends with the editor, paired or not, and sockets still saying hello close. */
  function close() {
    if (browserLoan.current()) browserLoan.end("editor-restart");
    release(notConnected());
    for (const [socket, timer] of waiting) {
      clearTimer(timer);
      shut(socket, CLOSE_GOING_AWAY, "The editor is shutting down.");
    }
    waiting.clear();
    unsubscribe();
  }

  return Object.freeze({
    accept,
    admits,
    close,
    send,
    sendSiteLists
  });
}

export { MAX_RESULT_BYTES, createBrowserLoanRelay };
