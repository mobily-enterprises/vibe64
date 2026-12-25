// A browser loan, the lender's alone. The person the host's lender policy admits (lenderPolicy.js) lends their own
// browser to one session for one of the policy's lengths; while it holds, that session's AI drives the browser through
// the relay, which pairs with the one-time code lend answers. Only the code's hash is kept, so no view, log or session
// can pair with it later.
//
// The loan lives in this editor's memory alone: it ends at its time (one lent "until-stopped", where the policy offers
// it, has none), at the lender's Stop, when the relay disconnects or the session is archived (end), when the lender's
// sign-in that lent it ends, where the host's policy holds the loan to it (signed-out), and when the editor restarts,
// since a new editor starts with none. Whoever the policy does not admit (a member, Colleague) never
// lends or stops it, and sees only the banner's facts.
import { createHash, randomBytes as cryptoRandomBytes, randomUUID, timingSafeEqual } from "node:crypto";

import { AppError } from "@jskit-ai/kernel/server/runtime/errors";
import { isValidVibe64SessionId } from "@local/vibe64-runtime/server/sessionStore";

import { UNTIL_STOPPED } from "../shared/browserExtension.js";
import { admitLender } from "./lenderPolicy.js";

const LOAN_END_REASONS = Object.freeze(["stopped", "expired", "disconnected", "editor-restart", "session-archived", "signed-out"]);
// The banner follows commands live, but a busy AI's commands publish at most this often, the last of a burst once the
// time has passed.
const COMMAND_PUBLISH_MS = 1000;

function loanError(status, message, code, details) {
  return new AppError(status, message, { code, ...(details ? { details } : {}) });
}

function hashCode(code) {
  return createHash("sha256").update(String(code)).digest("hex");
}

/** "15, 30 or 60 minutes, or until you stop it": the policy's lengths, as a sentence says them. */
function durationsText(durations) {
  const minutes = durations.filter((duration) => duration !== UNTIL_STOPPED);
  const timed = minutes.length > 1 ? `for ${minutes.slice(0, -1).join(", ")} or ${minutes.at(-1)} minutes` : `for ${minutes[0]} minutes`;
  if (!durations.includes(UNTIL_STOPPED)) return timed;
  return minutes.length > 0 ? `${timed}, or until you stop it` : "until you stop it";
}

/**
 * @param {object} dependencies
 * @param {import("./lenderPolicy.js").BrowserLenderPolicy} dependencies.lenderPolicy who may lend, and for how long
 * @param {() => number} [dependencies.now]
 * @param {(size: number) => Buffer} [dependencies.randomBytes]
 * @param {(change: { projectSlug: string, sessionId: string }) => void} dependencies.publish tells the session's banner
 * @param {(callback: Function, ms: number) => { unref: () => void }} [dependencies.setTimer]
 * @param {(timer: object) => void} [dependencies.clearTimer]
 */
function createBrowserLoan({
  lenderPolicy,
  now = Date.now,
  randomBytes = cryptoRandomBytes,
  publish,
  setTimer = setTimeout,
  clearTimer = clearTimeout
}) {
  let loan = null;
  let lastEnd = null;
  let expiryTimer = null;
  let commandPublishedAt = 0;
  let commandPublishTimer = null;
  const endListeners = new Set();

  function changed(target = loan) {
    if (target) publish({ projectSlug: target.projectSlug, sessionId: target.sessionId });
  }

  /** Whether the policy admits this person as the lender (canLend); a refusal only means they see the banner's facts. */
  async function admitted(vibe64User, context) {
    try {
      await admitLender(lenderPolicy, "status", vibe64User, context);
      return true;
    } catch (error) {
      if (error?.status === 401 || error?.status === 403) return false;
      throw error;
    }
  }

  function checkSession(sessionId) {
    if (!isValidVibe64SessionId(sessionId)) throw loanError(400, "That is not a session.", "vibe64_browser_session_invalid");
  }

  function expired(target) {
    return target.endsAt !== null && Date.parse(target.endsAt) <= now();
  }

  /** The loan in force, or null; one past its time ends here, in case its timer has not fired yet. */
  function current() {
    if (loan && expired(loan)) end("expired");
    return loan;
  }

  /** Ends the loan, for any of LOAN_END_REASONS; the relay listens (onEnd) to close its socket. */
  function end(reason) {
    if (!loan) return null;
    const ended = loan;
    clearTimer(expiryTimer);
    expiryTimer = null;
    clearTimer(commandPublishTimer);
    commandPublishTimer = null;
    ended.releaseSignIn();
    loan = null;
    lastEnd = { reason: LOAN_END_REASONS.includes(reason) ? reason : "stopped", at: new Date(now()).toISOString() };
    for (const listener of endListeners) listener(ended, lastEnd);
    changed(ended);
    return lastEnd;
  }

  /**
   * Archiving the session the browser is lent to ends the loan; another session's archive leaves it, and so does one
   * that does not say its project, since a session id names a session only within its project.
   */
  function sessionArchived({ projectSlug, sessionId }) {
    if (!loan || !projectSlug || loan.projectSlug !== projectSlug || loan.sessionId !== sessionId) return null;
    return end("session-archived");
  }

  function onEnd(listener) {
    endListeners.add(listener);
    return () => endListeners.delete(listener);
  }

  /** What anyone who can open the session sees; never the pairing code or its hash. endsAt is null until stopped. */
  function bannerView(target) {
    return {
      active: true,
      lentByName: target.lentByName,
      endsAt: target.endsAt,
      connected: target.connected,
      lastCommand: target.lastCommand ? { ...target.lastCommand } : null
    };
  }

  function lenderView(target) {
    const { projectSlug, sessionId, startedAt } = target;
    return { ...bannerView(target), canLend: true, projectSlug, sessionId, startedAt };
  }

  /** The banner's facts for anyone, and for the person the policy admits (canLend), the lengths to lend for. */
  async function status({ projectSlug, sessionId, vibe64User }, context = {}) {
    const canLend = await admitted(vibe64User, context);
    const active = current();
    const mine = active && active.projectSlug === projectSlug && active.sessionId === sessionId;
    const view = mine
      ? (canLend ? lenderView(active) : bannerView(active))
      : { active: false, lentByName: "", endsAt: null, connected: false, lastCommand: null };
    if (!canLend) return { ...view, canLend: false };
    return {
      ...view,
      canLend: true,
      durations: [...lenderPolicy.durations],
      // One loan holds at a time: the lender sees where it is.
      elsewhere: active && !mine ? { projectSlug: active.projectSlug, sessionId: active.sessionId, endsAt: active.endsAt } : null,
      lastEnd: mine || active ? null : lastEnd
    };
  }

  async function lend({ projectSlug, sessionId, minutes, vibe64User }, context = {}) {
    const lender = await admitLender(lenderPolicy, "lend", vibe64User, context);
    checkSession(sessionId);
    if (!lenderPolicy.durations.includes(minutes)) {
      throw loanError(400, `The browser is lent ${durationsText(lenderPolicy.durations)}.`, "vibe64_browser_minutes_invalid");
    }
    const untilStopped = minutes === UNTIL_STOPPED;
    const active = current();
    if (active) {
      const here = active.projectSlug === projectSlug && active.sessionId === sessionId;
      throw here
        ? loanError(409, "Your browser is already lent to this session.", "vibe64_browser_already_lent")
        : loanError(409, "Your browser is lent to another session: stop it there first.", "vibe64_browser_lent_elsewhere");
    }
    const pairingCode = randomBytes(32).toString("base64url");
    const startedAt = now();
    loan = {
      id: randomUUID(),
      projectSlug,
      sessionId,
      lentBy: lender.username,
      lentByName: lender.displayName || lender.username,
      startedAt: new Date(startedAt).toISOString(),
      endsAt: untilStopped ? null : new Date(startedAt + minutes * 60_000).toISOString(),
      pairingCodeHash: hashCode(pairingCode),
      pairedAt: null,
      connected: false,
      lastCommand: null,
      // What lets go of the lender's sign-in when the loan ends first (whileSignedIn below); nothing without one.
      releaseSignIn: () => {}
    };
    lastEnd = null;
    commandPublishedAt = 0;
    if (!untilStopped) {
      expiryTimer = setTimer(() => end("expired"), minutes * 60_000);
      expiryTimer.unref();
    }
    // A host that signs people in holds the loan to the sign-in that lent it: signing out, or that sign-in ending
    // any other way, ends this loan (and never a later one). It may end it at once, when that sign-in already ended.
    if (lender.whileSignedIn) {
      const lent = loan;
      const release = lender.whileSignedIn(() => {
        if (loan === lent) end("signed-out");
      });
      if (loan === lent) lent.releaseSignIn = release;
      else release();
      if (!loan) throw loanError(401, "Your sign-in ended before the browser was lent. Sign in again.", "vibe64_browser_signed_out");
    }
    changed();
    // The code is answered this once, for the lender's browser to pair with.
    return { loan: lenderView(loan), pairingCode };
  }

  async function stop({ projectSlug, sessionId, vibe64User }, context = {}) {
    await admitLender(lenderPolicy, "stop", vibe64User, context);
    const active = current();
    if (!active || active.projectSlug !== projectSlug || active.sessionId !== sessionId) {
      throw loanError(404, "Your browser is not lent to this session.", "vibe64_browser_not_lent");
    }
    end("stopped");
    return { ok: true, lastEnd };
  }

  /**
   * Pairs the code's browser with the loan, and answers the loan, or null: a code pairs once, and never after the
   * loan's time. The banner hears of it when the browser connects (connectionChanged), which follows.
   */
  function pair(code) {
    const active = current();
    if (!active || active.pairedAt || typeof code !== "string" || !code) return null;
    const offered = Buffer.from(hashCode(code), "hex");
    if (!timingSafeEqual(offered, Buffer.from(active.pairingCodeHash, "hex"))) return null;
    active.pairedAt = new Date(now()).toISOString();
    return active;
  }

  /** The relay's socket opened (true) or closed (false). */
  function connectionChanged(connected) {
    if (!loan || loan.connected === Boolean(connected)) return;
    loan.connected = Boolean(connected);
    changed();
  }

  function publishCommand() {
    clearTimer(commandPublishTimer);
    commandPublishTimer = null;
    commandPublishedAt = now();
    changed();
  }

  function recordCommand({ op, method }) {
    if (!loan) return;
    loan.lastCommand = { op: String(op || ""), method: String(method || ""), at: new Date(now()).toISOString() };
    const wait = COMMAND_PUBLISH_MS - (now() - commandPublishedAt);
    if (wait <= 0) {
      publishCommand();
    } else if (!commandPublishTimer) {
      commandPublishTimer = setTimer(publishCommand, wait);
      commandPublishTimer.unref();
    }
  }

  return Object.freeze({
    current,
    connectionChanged,
    end,
    lend,
    onEnd,
    pair,
    recordCommand,
    sessionArchived,
    status,
    stop
  });
}

export { createBrowserLoan };
