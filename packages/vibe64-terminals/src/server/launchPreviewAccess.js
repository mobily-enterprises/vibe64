// Who may use one Preview, and what the Preview holds for the browsers that use it.
//
// The Preview's access token is handed to the editors that show it; its gate admits a request that carries it, in
// the address or the access cookie. The editor's Preview pane coming in with it on an HTTPS Preview also gets a held
// session: an id, kept in a cookie beside the access cookie, under which the Preview holds the app's HttpOnly
// cookies in place of that browser (launchPreviewHeldCookies.js). A window the pane opens gets in with a single-use
// ticket that carries the pane's held session (launchPreviewWindow.js), so the pane and the window are one app
// session, while another browser keeps its own. All of it lives in memory, keyed by the Preview (project, session
// and public origin), and outlives the proxy's restarts; the held cookies and tickets go when the Preview stops,
// and the token with its session. A server restart makes a new token; a Preview asleep across it also admits the
// token it had, by the hash it recorded as it fell asleep (`formerTokenHash`, never the token), until it stops.

import crypto from "node:crypto";

import { previewTokenHash } from "./launchPreviewHeaders.js";
import { createHeldCookieJar } from "./launchPreviewHeldCookies.js";

// A ticket lets the window the pane is opening in once, right away: the bridge asks for it as it opens the window
// and sends the window to it at once. One Preview holds few unused ones, and few held sessions, at a time: the
// oldest give way, so a caller that makes up session ids cannot fill this process's memory.
const PREVIEW_WINDOW_TICKET_LIFETIME_MS = 30_000;
const PREVIEW_WINDOW_TICKETS_MAX = 16;
const PREVIEW_HELD_SESSIONS_MAX = 64;

function randomId() {
  return crypto.randomBytes(32).toString("base64url");
}

/**
 * @param {{ projectScope?: string, publicOrigin?: string, sessionId?: string }} tokenScope what the token is bound to
 * @param {{ formerTokenHash?: string, ticketLifetimeMs?: number }} [options] `formerTokenHash`: the hash
 *   (previewTokenHash) of a token this Preview had before a server restart, which it admits too
 */
function createPreviewAccess(tokenScope, {
  formerTokenHash = "",
  ticketLifetimeMs = PREVIEW_WINDOW_TICKET_LIFETIME_MS
} = {}) {
  const token = randomId();
  const tokenHash = previewTokenHash(token, tokenScope);
  const admitted = [Buffer.from(tokenHash, "hex")];
  const jars = new Map();
  const tickets = new Map();

  /**
   * Admits also the token whose hash (previewTokenHash) this Preview had before a server restart, whether the access
   * is made with it or already exists when the Preview is put to sleep again; anything but such a hash is ignored.
   */
  function admitFormerTokenHash(hash = "") {
    const text = String(hash || "");
    if (/^[a-f0-9]{64}$/u.test(text) && !admitted.some((expected) => expected.toString("hex") === text)) {
      admitted.push(Buffer.from(text, "hex"));
    }
  }
  admitFormerTokenHash(formerTokenHash);

  /** Whether a presented token is this Preview's, or the one it had before a restart. */
  function admits(presented = "") {
    const hash = Buffer.from(previewTokenHash(presented, tokenScope), "hex");
    return Boolean(presented) && admitted.some((expected) => (
      hash.length === expected.length && crypto.timingSafeEqual(hash, expected)
    ));
  }

  /** The app cookies held for a held session, made on first use. */
  function heldCookies(heldSession) {
    let jar = jars.get(heldSession);
    if (!jar) {
      jar = createHeldCookieJar();
      jars.set(heldSession, jar);
      if (jars.size > PREVIEW_HELD_SESSIONS_MAX) {
        jars.delete(jars.keys().next().value);
      }
    }
    return jar;
  }

  function issueWindowTicket(heldSession, nowMs = Date.now()) {
    for (const [ticket, entry] of tickets) {
      if (entry.expiresAt <= nowMs) {
        tickets.delete(ticket);
      }
    }
    const ticket = randomId();
    tickets.set(ticket, { expiresAt: nowMs + ticketLifetimeMs, heldSession });
    if (tickets.size > PREVIEW_WINDOW_TICKETS_MAX) {
      tickets.delete(tickets.keys().next().value);
    }
    return ticket;
  }

  /** Uses a ticket up, whatever comes of it: the held session it carries, or "" for one unknown, used or expired. */
  function redeemWindowTicket(ticket = "", nowMs = Date.now()) {
    const key = String(ticket || "");
    const entry = tickets.get(key);
    if (!entry) {
      return "";
    }
    tickets.delete(key);
    return entry.expiresAt > nowMs ? entry.heldSession : "";
  }

  /**
   * The Preview stopped: the cookies it held, its tickets and the token it had before a restart go; its token stays,
   * so open Preview pages come back.
   */
  function forgetHeld() {
    jars.clear();
    tickets.clear();
    admitted.length = 1;
  }

  return Object.freeze({
    admitFormerTokenHash,
    admits,
    forgetHeld,
    heldCookies,
    issueWindowTicket,
    newHeldSession: randomId,
    redeemWindowTicket,
    token,
    tokenHash
  });
}

export {
  createPreviewAccess,
  PREVIEW_WINDOW_TICKET_LIFETIME_MS
};
