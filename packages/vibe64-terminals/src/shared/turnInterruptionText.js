// The words of a turn interruption's entry in a chat's history: what ended the turn, then whether Vibe64 resumed it or
// why not, in red; or, for a planned stop what ran carried on through, one informational line. The server writes them
// with UTC times as the entry's text; the chat writes them again from the entry's data with the viewer's own clock
// (Vibe64TurnInterruption.vue), so both read the same.

const TURN_INTERRUPTION_CAUSES = Object.freeze({
  // Vibe64's previous process ended without shutting down.
  CRASH: "crash",
  // Vibe64's previous process shut down in order and the same version started again (a stop, a restart, a move).
  RESTART: "restart",
  // Vibe64's previous process shut down in order and a different version started.
  UPDATE: "update",
  // The AI engine's process ended while Vibe64 ran, or the engine stopped the turn itself with a reason of its own.
  ENGINE: "engine",
  // The engine stopped the turn because the signed-in AI account changed (F87): planned, and resumed once.
  ACCOUNT_CHANGE: "account-change",
  // Vibe64 lost its connection to the AI, or the AI service was unreachable.
  CONNECTION: "connection",
  // The AI service was overloaded.
  OVERLOADED: "overloaded",
  // The AI account needs signing in again.
  SIGN_IN: "sign-in",
  // The AI account reached its usage limit or ran out of credit.
  USAGE_LIMIT: "usage-limit",
  // The AI reported another error that ended the turn.
  FAILED: "failed"
});

// A stop in order (a release, a rollback, a machine restart): what ran carries on, and the loop rule never counts it.
const PLANNED_CAUSES = Object.freeze([TURN_INTERRUPTION_CAUSES.RESTART, TURN_INTERRUPTION_CAUSES.UPDATE]);

/**
 * The loop rule's limits (turnInterruptions.js): an unplanned end (a crash, a kill, an engine or a connection lost)
 * stops what ran the third time in a row; a planned stop never counts, but a run of them this long, each soon after the
 * resume before it, is a turn that stops Vibe64 itself, and stops too.
 */
const TURN_RESUME_LOOP_LIMIT = 3;
const TURN_RESUME_PLANNED_LOOP_LIMIT = 10;

const trimEnd = value => String(value || "").trim().replace(/[.\s]+$/u, "");
const times = count => ({ 2: "twice", 3: "three times" })[count] || `${count} times`;
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
// A later time this far from the stop, such as a weekly limit's reset, is read with its day.
const SAME_DAY_MS = 12 * 3_600_000;

/**
 * Whether a later time is far enough from an earlier one that the person reads it with its day.
 * @param {string | number} from
 * @param {string | number} to
 */
function turnInterruptionNamesDay(from, to) {
  return new Date(to).getTime() - new Date(from).getTime() > SAME_DAY_MS;
}

/** Whether Vibe64 stopped in order: a planned restart or an update. @param {string} cause */
function turnInterruptionPlanned(cause) {
  return PLANNED_CAUSES.includes(cause);
}

/**
 * Whether the entry is a planned stop that what ran carried on through: one informational line, not a red entry.
 * @param {{ cause?: string, outcome?: string }} entry
 */
function turnInterruptionCarriedOn(entry) {
  return entry?.outcome === "resumed" && turnInterruptionPlanned(entry.cause);
}

/** The interruption's short name, as "Resumed after … at 04:18" reads it. */
function causePhrase(cause) {
  switch (cause) {
    case TURN_INTERRUPTION_CAUSES.UPDATE: return "Vibe64 was updated";
    case TURN_INTERRUPTION_CAUSES.ENGINE: return "the AI engine stopped";
    case TURN_INTERRUPTION_CAUSES.ACCOUNT_CHANGE: return "the AI account changed";
    case TURN_INTERRUPTION_CAUSES.CONNECTION: return "the connection to the AI was lost";
    case TURN_INTERRUPTION_CAUSES.OVERLOADED: return "the AI service was overloaded";
    case TURN_INTERRUPTION_CAUSES.FAILED: return "the AI's error";
    case TURN_INTERRUPTION_CAUSES.SIGN_IN: return "the AI account was signed out";
    case TURN_INTERRUPTION_CAUSES.USAGE_LIMIT: return "the usage limit reset";
    default: return "Vibe64 restarted";
  }
}

/** What happened again and again, for the loop rule's stop. */
function causeRepeatedPhrase(cause) {
  const inARow = `${times(TURN_RESUME_LOOP_LIMIT)} in a row while it ran`;
  switch (cause) {
    case TURN_INTERRUPTION_CAUSES.RESTART:
    case TURN_INTERRUPTION_CAUSES.UPDATE:
      return `Vibe64 was stopped and started again ${times(TURN_RESUME_PLANNED_LOOP_LIMIT)} in a row while it ran`;
    case TURN_INTERRUPTION_CAUSES.ENGINE: return `the AI engine stopped ${inARow}`;
    case TURN_INTERRUPTION_CAUSES.ACCOUNT_CHANGE: return `the AI account changed ${inARow}`;
    case TURN_INTERRUPTION_CAUSES.CONNECTION: return `the connection to the AI was lost ${inARow}`;
    case TURN_INTERRUPTION_CAUSES.OVERLOADED: return `the AI service was overloaded ${inARow}`;
    case TURN_INTERRUPTION_CAUSES.SIGN_IN: return `the AI account was signed out ${inARow}`;
    case TURN_INTERRUPTION_CAUSES.USAGE_LIMIT: return `the AI account reached its usage limit ${inARow}`;
    default: return `Vibe64 stopped unexpectedly ${inARow}`;
  }
}

/**
 * The one line of a planned stop that what ran carried on through, such as "Vibe64 was updated at 04:18; the goal
 * carried on."
 * @param {{ cause: string, at: string, goal?: boolean, newConnection?: boolean }} entry
 * @param {(at: string) => string} clock
 */
function turnInterruptionCarriedOnLine(entry, clock) {
  const at = entry.at ? clock(entry.at) : "";
  const stop = entry.cause === TURN_INTERRUPTION_CAUSES.UPDATE ? "Vibe64 was updated" : "Vibe64 was restarted";
  const account = entry.newConnection ? " with the AI account connected now" : "";
  return `${stop}${at ? ` at ${at}` : ""}; ${entry.goal ? "the goal" : "this turn"} carried on${account}.`;
}

/**
 * The red entry's first line: what ended the turn, and when.
 * @param {{ cause: string, at: string, detail?: string, crashMessage?: string, unknownRun?: boolean }} entry
 * @param {(at: string) => string} clock a time's words, such as "04:18 UTC" or the viewer's "12:18"
 */
function turnInterruptionHeadline(entry, clock) {
  const at = entry.at ? clock(entry.at) : "";
  const when = at ? ` at ${at}` : "";
  const detail = trimEnd(entry.detail);
  const withDetail = detail ? `: ${detail}` : "";
  switch (entry.cause) {
    case TURN_INTERRUPTION_CAUSES.CRASH: {
      if (entry.unknownRun) return `Vibe64 restarted${when}.`;
      const crash = trimEnd(entry.crashMessage);
      return crash ? `Vibe64 crashed${when}: ${crash}.` : `Vibe64 restarted${when} (the server stopped unexpectedly).`;
    }
    case TURN_INTERRUPTION_CAUSES.UPDATE: return `Vibe64 was updated${when}, which stopped this turn.`;
    case TURN_INTERRUPTION_CAUSES.RESTART: return `Vibe64 restarted${when} (it was stopped and started again).`;
    case TURN_INTERRUPTION_CAUSES.ENGINE: return `The AI engine stopped${when}${withDetail}.`;
    case TURN_INTERRUPTION_CAUSES.ACCOUNT_CHANGE: return `The AI account changed${when}, which stopped this turn.`;
    case TURN_INTERRUPTION_CAUSES.CONNECTION: return `The connection to the AI was lost${when}${withDetail}.`;
    case TURN_INTERRUPTION_CAUSES.OVERLOADED: return `The AI service was overloaded${when}${withDetail}.`;
    case TURN_INTERRUPTION_CAUSES.SIGN_IN: return `The AI account needs signing in again${when}${withDetail}.`;
    case TURN_INTERRUPTION_CAUSES.USAGE_LIMIT: return `The AI account reached its usage limit${when}${withDetail}.`;
    case TURN_INTERRUPTION_CAUSES.FAILED: return `The AI stopped with an error${when}${withDetail}.`;
    default: return `This turn was interrupted${when}.`;
  }
}

/**
 * The red entry's second line: resumed, or why not.
 * @param {{ cause: string, at: string, outcome: string, error?: string, goal?: boolean, resumeAt?: string,
 *   resetAt?: string, newConnection?: boolean, connected?: boolean }} entry newConnection: resumed on the AI account
 *   connected now, which changed since it ran; connected: it waits although AI Accounts shows its account connected;
 *   resetAt: when its usage limit resets, which it is resumed after
 *   outcome: resumed, resuming, loop, stopped, account (signed out, or its AI account can't be used: Vibe64 continues
 *   it once one is set), sign-in (before that), usage-limit, not-resumed, uncertain or failed (a resume that could not
 *   be sent)
 * @param {(at: string, options?: { date?: boolean }) => string} clock a time's words, with its day when `date`
 */
function turnInterruptionOutcomeLine(entry, clock) {
  const at = entry.at ? clock(entry.at) : "";
  // The AI's error and the limit's reset have no time of the stop's: the turn stopped when it hit them.
  const untimed = [TURN_INTERRUPTION_CAUSES.FAILED, TURN_INTERRUPTION_CAUSES.USAGE_LIMIT].includes(entry.cause);
  // A goal waits for its Continue; a request ended, and the person's next message goes on, so its entry names no control.
  const again = entry.goal ? " Choose Continue to try again." : "";
  switch (entry.outcome) {
    case "resumed":
      // A usage limit's turn resumed on the AI account connected since: the account changed, not the limit.
      if (entry.cause === TURN_INTERRUPTION_CAUSES.USAGE_LIMIT && entry.newConnection) return "Resumed with the AI account connected now.";
      return `Resumed after ${causePhrase(entry.cause)}${at && !untimed ? ` at ${at}` : ""}` +
        `${entry.newConnection ? ", with the AI account connected now" : ""}.`;
    case "resuming": {
      if (entry.resetAt) {
        const resets = clock(entry.resetAt, { date: Boolean(entry.at) && turnInterruptionNamesDay(entry.at, entry.resetAt) });
        return `The limit resets at ${resets}; Vibe64 resumes it then.`;
      }
      const later = entry.resumeAt ? clock(entry.resumeAt) : "";
      return `Vibe64 resumes it${later ? ` at ${later}` : " shortly"}.`;
    }
    case "loop": return `Not resumed: stopped: ${causeRepeatedPhrase(entry.cause)}.${again}`;
    case "stopped": return "Not resumed: you stopped this turn.";
    // An entry written before Vibe64 continued such a turn by itself once an account is set ("account").
    case "sign-in": return `Not resumed: sign in to the AI account again in AI Accounts${entry.goal ? ", then choose Continue" : ""}.`;
    // Signed out, or refused by its AI account (error): Vibe64 continues it once an account its person can use is set.
    // Refused the sign-in again right after Vibe64 continued it, while AI Accounts shows the account connected: the same.
    case "account":
      if (entry.connected) return `Not resumed yet: ${refusedWhileConnected("it")}`;
      return entry.error
        ? `Not resumed yet: ${trimEnd(entry.error)}. Vibe64 continues it once an AI account you can use is set in AI Accounts.`
        : "Not resumed yet: sign in to the AI account again in AI Accounts, and Vibe64 continues it.";
    // A chat's turn: Vibe64 resumes it once the limit resets (when its engine named the reset) or the AI account changes.
    case "usage-limit": {
      if (entry.goal) return "Not resumed now: Vibe64 continues the goal when the limit resets.";
      const resets = entry.resetAt
        ? `when the limit resets at ${clock(entry.resetAt, { date: Boolean(entry.at) && turnInterruptionNamesDay(entry.at, entry.resetAt) })}, or `
        : "";
      return `Not resumed yet: Vibe64 resumes it ${resets}once the AI account changes.`;
    }
    // With an error: why, such as a goal no attempt after a restart could continue.
    case "not-resumed": return entry.error ? `Not resumed: ${trimEnd(entry.error)}.${again}` : entry.goal ? "Not resumed: choose Continue to try again." : "Not resumed.";
    case "uncertain": return "Not resumed: Vibe64 could not confirm whether the AI received the message. Choose Retry to check; it never sends a duplicate.";
    // After "Resumed after …": the resume itself could not be sent.
    default: return `The resume could not be sent${entry.error ? `: ${trimEnd(entry.error)}` : ""}.${again}`;
  }
}

/**
 * The entry's lines: what ended the turn and whether Vibe64 resumed it, or the one line of a planned stop it carried on
 * through.
 * @param {Parameters<typeof turnInterruptionOutcomeLine>[0]} entry
 * @param {Parameters<typeof turnInterruptionOutcomeLine>[1]} clock
 */
function turnInterruptionLines(entry, clock) {
  if (turnInterruptionCarriedOn(entry)) return [turnInterruptionCarriedOnLine(entry, clock)];
  return [turnInterruptionHeadline(entry, clock), turnInterruptionOutcomeLine(entry, clock)];
}

/**
 * "04:18 UTC" for a time, "Dec 4, 04:18 UTC" with its day; "" when it is not one.
 * @param {string | number} at
 * @param {{ date?: boolean }} [options]
 */
function utcClock(at, { date = false } = {}) {
  const time = new Date(at);
  if (Number.isNaN(time.getTime())) return "";
  const day = date ? `${MONTHS[time.getUTCMonth()]} ${time.getUTCDate()}, ` : "";
  return `${day}${time.toISOString().slice(11, 16)} UTC`;
}

/**
 * What a turn or goal the AI refused the sign-in again waits for, while AI Accounts shows the account connected: the
 * AI's own sign-in may be stale, so signing in again there continues it, and the next step's Continue tries now.
 * @param {string} work what continues: "it", "this turn" or "the goal"
 */
function refusedWhileConnected(work) {
  return "the AI still says it isn't signed in, although AI Accounts shows the account connected. Sign in to it again " +
    `in AI Accounts, and Vibe64 continues ${work}, or choose Continue to try again now.`;
}

/**
 * The error of a request or goal whose turn its AI account stopped, which the next step shows beside its Continue
 * while it waits for an account: signed out, refused with `error`, or refused the sign-in again while AI Accounts shows
 * the account connected (`connected`).
 * @param {string} cause
 * @param {string} [error]
 * @param {{ goal?: boolean, connected?: boolean }} [options]
 */
function turnInterruptionAccountWait(cause, error = "", { goal = false, connected = false } = {}) {
  const work = goal ? "the goal" : "this turn";
  if (connected) {
    const text = refusedWhileConnected(work);
    return text[0].toUpperCase() + text.slice(1);
  }
  const reason = trimEnd(error);
  if (!reason) {
    return cause === TURN_INTERRUPTION_CAUSES.SIGN_IN
      ? `Sign in to the AI account again in AI Accounts, and Vibe64 continues ${work}.`
      : `Vibe64 continues ${work} once an AI account you can use is set in AI Accounts.`;
  }
  return `${reason}. Vibe64 continues ${work} once an AI account you can use is set in AI Accounts.`;
}

/** An AI task's error after the loop rule stopped resuming it (aiTaskRunner.js), which its Continue control shows. */
function turnInterruptionLoopError(cause) {
  return `Stopped: ${causeRepeatedPhrase(cause)}. Choose Continue to try again.`;
}

export {
  TURN_INTERRUPTION_CAUSES,
  TURN_RESUME_LOOP_LIMIT,
  TURN_RESUME_PLANNED_LOOP_LIMIT,
  turnInterruptionAccountWait,
  turnInterruptionCarriedOn,
  turnInterruptionHeadline,
  turnInterruptionLines,
  turnInterruptionLoopError,
  turnInterruptionNamesDay,
  turnInterruptionOutcomeLine,
  turnInterruptionPlanned,
  trimEnd as trimSentenceEnd,
  utcClock
};
