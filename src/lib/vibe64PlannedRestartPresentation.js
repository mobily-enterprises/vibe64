// The words people read about the host's planned restart: the banner's countdown and reason, the "Paused until HH:MM"
// on the controls it pauses, from the restart's time that the workspace is restarting now, and after the restart what
// it stopped; after a planned sleep (the host stopping its machine while unused), when it slept and woke. Times are in
// the viewer's own zone.

import { PROJECT_RUNTIME_DORMANT_CLOSE_AFTER_MS } from "@local/vibe64-terminals/shared/projectRuntimeDormancy";
import { localClockText } from "./vibe64CrashPresentation.js";

// How long unused before a sleep: the editor's one idle rule, which closes an idle project and which a host that
// sleeps its machine follows.
const SLEEP_IDLE_MINUTES = Math.round(PROJECT_RUNTIME_DORMANT_CLOSE_AFTER_MS / 60_000);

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

/**
 * What the restart stopped, each session named once with what stopped there: its operations by name and its commands
 * counted ("Save and 2 commands in “Checkout form”"), never quoted; the session's AI was told the commands themselves.
 * @param {Array<{ label: string, command?: string, sessionName: string }>} stopped
 */
function plannedRestartStoppedText(stopped) {
  const sessions = new Map();
  for (const { label, command, sessionName } of stopped) {
    const session = sessions.get(sessionName) || sessions.set(sessionName, { labels: [], commands: 0 }).get(sessionName);
    if (command === undefined) session.labels.push(label);
    else session.commands += 1;
  }
  return [...sessions].map(([sessionName, { labels, commands }]) => {
    const counted = commands === 1 ? "a command" : commands > 1 ? `${commands} commands` : "";
    const what = [...labels, counted].filter(Boolean).join(" and ");
    return sessionName ? `${what} in “${sessionName}”` : what;
  }).join("; ");
}

/**
 * The calm message once after the restart: when, that nothing was lost, the AI that picked up where it left off, what
 * else the restart stopped, session by session, and, when the update changed the page's code, that Reload gets it.
 * After a sleep, when the workspace slept and woke, and what it stopped, if anything ran then; no AI was working, so
 * none picked up.
 * @param {{ kind?: string, restartedAt: string, backAt?: string, sessions: number,
 *   stopped: Array<{ label: string, command?: string, sessionName: string }> }} restarted a stopped command's label is
 *   "the command" and its `command` the command itself
 * @param {{ updated?: boolean }} [options] `updated`: the server serves another client build than the page runs
 */
function plannedRestartAfterText(restarted, { updated = false } = {}) {
  const stopped = restarted.stopped.length ? `Stopped then: ${plannedRestartStoppedText(restarted.stopped)}.` : "";
  const reload = updated ? "Reload to get the latest version." : "";
  if (restarted.kind === "sleep") {
    return [
      `This workspace slept at ${plannedRestartClock(restarted.restartedAt)} after ${SLEEP_IDLE_MINUTES} minutes unused and woke at ` +
        `${plannedRestartClock(restarted.backAt)}. Nothing was lost.`,
      stopped,
      reload
    ].filter(Boolean).join(" ");
  }
  const resumed = restarted.sessions === 1 ? "The AI that was working picked up where it left off."
    : restarted.sessions > 1 ? `The AI in ${restarted.sessions} sessions picked up where it left off.` : "";
  return [
    `Restarted for an update at ${plannedRestartClock(restarted.restartedAt)}. Nothing was lost.`,
    resumed,
    stopped,
    reload
  ].filter(Boolean).join(" ");
}

export {
  plannedRestartAfterText,
  plannedRestartClock,
  plannedRestartCountdown,
  plannedRestartHeadline,
  plannedRestartPausedLabel
};
