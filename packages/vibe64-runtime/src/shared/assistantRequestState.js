// A chat's routing request, in one table (the owner, 22 Dec 2026). What was asked and where Vibe64 left it is stored,
// and it moves only on an explicit act: the person's (a message, Stop, Continue), the AI's (its reported outcome, its
// numbered questions, its reply) or Vibe64's acting on one of theirs (a delivery, a reported outcome's next step, a
// refusal, a restart that cut the request's turn). Whether the AI is busy is its engine's, a turn running, read live
// whenever it matters and never stored as the request's state. What the person sees is computed from the two
// (requestView).
// A turn's end is no act: the engine may start the same turn again by itself (Claude Code reading a background task's
// notice), a planned restart may cut it, a person's message may reach it. A request whose turn reports where it got
// (requestReports: one that works the plan) and ended without saying so stays open, and reads "unreported", with one
// Continue: nothing retries it by itself, and if the engine wakes again it is simply working again. A turn that an
// interruption ended and Vibe64 did not resume (its engine stopped it, a usage limit, a crash) is no such end: a plan is
// never left working with no turn running and nothing on its way, so its plan waits for the person, as their Stop
// leaves it (planEnd; the owner, 24 Dec 2026, after a reported continue sat unacted on with no Continue).
// A change that needs another state or move changes this table, or goes to the owner as a decision:
// tests/server/assistantRequestState.unit.test.js walks every row and refuses a state written anywhere else.

/** The words schema 8 stores for a request's state. "working" means open, never that the AI works. */
const REQUEST_OPEN = "working";
const REQUEST_ENDED = "complete";
const REQUEST_STATES = Object.freeze([REQUEST_OPEN, REQUEST_ENDED]);

/** Every move of a request's state: who makes it, the state it leaves, and when. */
const REQUEST_MOVES = Object.freeze({
  admit: {
    by: "person",
    to: REQUEST_OPEN,
    when: "a message is admitted as a new request (Implement plan, Resume and a queued plan's start too); beside an ended " +
      "request's turn the engine woke again, the message ends that turn first and never steers it"
  },
  send: { by: "vibe64", to: REQUEST_OPEN, when: "its message is on its way to the AI, or the AI accepted it" },
  nextStep: { by: "vibe64", to: REQUEST_OPEN, when: "the AI's reported outcome starts the request's next turn" },
  continue: { by: "person", to: REQUEST_OPEN, when: "Continue sends the request's step again, or Check delivery finds it arrived" },
  resume: {
    by: "vibe64",
    to: REQUEST_OPEN,
    when: "a restart that keeps the state, or the host, cut the request's turn: it goes on once; or a usage limit cut it and " +
      "its AI account changed or the limit reset since: it goes on once"
  },
  steer: { by: "person", to: REQUEST_OPEN, when: "a steer its engine started as a turn of its own carries the request on" },
  reply: { by: "ai", to: REQUEST_ENDED, when: "a request that asks only for a reply has the AI's final reply" },
  ask: { by: "ai", to: REQUEST_ENDED, when: "the AI asked the person numbered questions: their reply is the next request" },
  pastQuestion: {
    by: "ai",
    to: REQUEST_OPEN,
    when: "the AI says anything after the numbered question that ended the request, in that same turn its engine started " +
      "again, or reports its outcome there: the question no longer counts"
  },
  finish: { by: "vibe64", to: REQUEST_ENDED, when: "the AI's reported outcome ends the request (complete, wait, a handoff that finishes it)" },
  planEnd: {
    by: "vibe64",
    to: REQUEST_ENDED,
    when: "the plan it works ended, or waits for the person: the AI's question, their Stop, a refused step, a failed " +
      "check, its turn's interruption that Vibe64 did not resume"
  },
  refuse: { by: "vibe64", to: REQUEST_ENDED, when: "its delivery was refused or failed, saying why" },
  stop: { by: "person", to: REQUEST_ENDED, when: "Stop or Cancel, or a new message that replaces it" }
});

/**
 * Moves the request (in place) by one act of REQUEST_MOVES, the one place a request's state is written.
 * @template {Record<string, any>} T
 * @param {T} request
 * @param {keyof typeof REQUEST_MOVES} act
 * @returns {T}
 */
function moveRequest(request, act) {
  const move = REQUEST_MOVES[act];
  if (!move) throw new TypeError(`A routing request has no move "${act}".`);
  request.status = move.to;
  return request;
}

/** Whether the request is open: no act has ended it. */
const requestIsOpen = (request) => request?.status === REQUEST_OPEN && request.stopped !== true;

/**
 * Whether the request's turn decided its step before it ended: it reported its outcome, or queued a plan that became
 * current at once, whose first turn starts as it ends (queuedStart).
 * @param {object | null | undefined} request the saved routing request
 */
const decidedStep = (request) => Boolean(request) && [request.outcome, request.queuedStart]
  .some((decided) => Boolean(decided) && decided.turnId === request.turnId);

/**
 * Whether the request's turn reports where it got, so its end without a report leaves it open: a turn that works the
 * chat's plan (the server's worksPlan, as the plan's record says), at any level and in Auto alike (the owner, 22 Dec
 * 2026: Auto only picks the model). Any other request asks only for a reply, which ends it.
 * @param {object | null | undefined} request
 * @param {boolean} worksPlan
 */
const requestReports = (request, worksPlan) => Boolean(request) && worksPlan === true;

// The deliveries of a message on its way to the AI, which Vibe64 itself is sending.
const ON_ITS_WAY = Object.freeze(["routing", "sending", "pending"]);

/**
 * Whether Vibe64 itself is at work on the request, never the AI: it is open, and its message is on its way, or its turn
 * reported a step that the turn's end is about to act on.
 * @param {object | null | undefined} request
 */
const requestInFlight = (request) => requestIsOpen(request) &&
  (ON_ITS_WAY.includes(request.delivery) || request.delivery === "accepted" && decidedStep(request));

/**
 * What the request is now, from it and its engine, computed whenever it is read and never stored: "working" while the
 * AI's engine is busy or Vibe64 is at work on it; "asked" once the AI asked the person something; "ended" once an act
 * ended it; "reported" while its turn's end is about to act on what the AI reported; "unreported" when its turn, one
 * that reports, ended without saying where it got (Continue sends its step again); "none" without a request.
 * @param {object | null | undefined} request
 * @param {{ busy?: boolean, reports?: boolean }} [engine] busy: the AI's engine runs a turn now; reports: the
 *   request's turn reports where it got (requestReports)
 * @returns {"none" | "working" | "asked" | "ended" | "reported" | "unreported"}
 */
function requestView(request, { busy = false, reports = true } = {}) {
  if (!request) return "none";
  if (busy || requestIsOpen(request) && ON_ITS_WAY.includes(request.delivery)) return "working";
  if (!requestIsOpen(request)) return request.awaitingAnswer === true && request.stopped !== true ? "asked" : "ended";
  if (decidedStep(request)) return "reported";
  return reports && request.delivery === "accepted" ? "unreported" : "ended";
}

export {
  REQUEST_ENDED,
  REQUEST_MOVES,
  REQUEST_OPEN,
  REQUEST_STATES,
  decidedStep,
  moveRequest,
  requestInFlight,
  requestIsOpen,
  requestReports,
  requestView
};
