// The words people read about the host's planned restart: the banner's countdown and reason, the "Paused until HH:MM"
// on the controls it pauses, from the restart's time that the workspace is restarting now, and after the restart what
// it stopped. Times are in the viewer's own zone.

import { localClockText } from "./vibe64CrashPresentation.js";

/** "07:40" in the viewer's zone, or "" for a time that does not parse. */
function plannedRestartClock(iso) {
  const at = new Date(iso);
  return Number.isNaN(at.getTime()) ? "" : localClockText(at);
}

/** "in 4 minutes", "in 1 minute" or "in under a minute" until the restart's time, and "" once it has come. */
function plannedRestartCountdown(iso, nowMs) {
  const leftMs = Date.parse(iso) - nowMs;
  if (!(leftMs > 0)) return "";
  const minutes = Math.ceil(leftMs / 60_000);
  if (leftMs < 60_000) return "in under a minute";
  return minutes === 1 ? "in 1 minute" : `in ${minutes} minutes`;
}

/**
 * The banner's sentence while a notice is in force: the time, the countdown and the reason, and once the time has come
 * (the notice stays in force until it expires, up to 3 minutes later), that the workspace is restarting now.
 * @param {{ restartAt: string, reason: string }} active
 * @param {number} nowMs
 */
function plannedRestartHeadline(active, nowMs) {
  const reason = String(active.reason || "").trim().replace(/[.\s]+$/u, "");
  const because = reason ? `: ${reason}` : "";
  const countdown = plannedRestartCountdown(active.restartAt, nowMs);
  if (!countdown) {
    return `This workspace is restarting now${because}. It will be back in a moment. Save, Update, Preview starts and ` +
      "deploys stay paused until then, and the AI picks up where it left off.";
  }
  return `This workspace restarts at ${plannedRestartClock(active.restartAt)} (${countdown})${because}. Save, Update, ` +
    "Preview starts and deploys are paused until then; everything running then stops, and the AI picks up where it " +
    "left off afterwards.";
}

/**
 * What the paused controls say, until the restart's time and once it has come.
 * @param {{ restartAt: string }} active
 * @param {number} nowMs
 */
function plannedRestartPausedLabel(active, nowMs) {
  return plannedRestartCountdown(active.restartAt, nowMs)
    ? `Paused until ${plannedRestartClock(active.restartAt)}: this workspace restarts then`
    : "Paused: this workspace is restarting now";
}

// How much of a stopped command the banner shows; the AI's resume note in that session's chat has all of it.
const COMMAND_SHOWN_MAX = 60;

/**
 * A stopped command as a short piece of code: whole when it fits, else cut at its last space within COMMAND_SHOWN_MAX
 * (without one, after its last character that is not part of a word), with an ellipsis, so no word is cut.
 * @param {string} command
 */
function plannedRestartCommandText(command) {
  const text = String(command || "").replace(/\s+/gu, " ").trim();
  if (text.length <= COMMAND_SHOWN_MAX) return `\`${text}\``;
  const head = text.slice(0, COMMAND_SHOWN_MAX + 1);
  const space = head.lastIndexOf(" ");
  const end = space > 0 ? space : head.search(/\W\w*$/u) + 1;
  return `\`${head.slice(0, end > 0 ? end : COMMAND_SHOWN_MAX).trimEnd()}…\``;
}

/**
 * The calm message once after the restart: when, that nothing was lost, the AI that picked up where it left off, what
 * else the restart stopped, each named after its session, and, when the update changed the page's code, that Reload
 * gets it.
 * @param {{ restartedAt: string, sessions: number,
 *   stopped: Array<{ label: string, command?: string, sessionName: string }> }} restarted a stopped command's label is
 *   "the command" and its `command` the command itself
 * @param {{ updated?: boolean }} [options] `updated`: the server serves another client build than the page runs
 */
function plannedRestartAfterText(restarted, { updated = false } = {}) {
  const stopped = restarted.stopped.map(({ label, command, sessionName }) => {
    const what = command === undefined ? label : `${label} ${plannedRestartCommandText(command)}`;
    return sessionName ? `in the session “${sessionName}”, ${what}` : what;
  });
  const resumed = restarted.sessions === 1 ? "The AI that was working picked up where it left off."
    : restarted.sessions > 1 ? `The AI in the ${restarted.sessions} sessions that were working picked up where it left off.` : "";
  return [
    `Restarted for an update at ${plannedRestartClock(restarted.restartedAt)}. Nothing was lost.`,
    resumed,
    stopped.length ? `Stopped then: ${stopped.join("; ")}.` : "",
    updated ? "Reload to get the latest version." : ""
  ].filter(Boolean).join(" ");
}

export {
  plannedRestartAfterText,
  plannedRestartClock,
  plannedRestartCountdown,
  plannedRestartHeadline,
  plannedRestartPausedLabel
};
