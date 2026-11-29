import { describe, expect, it } from "vitest";
import {
  plannedRestartAfterText,
  plannedRestartCountdown,
  plannedRestartHeadline,
  plannedRestartPausedLabel
} from "../../src/lib/vibe64PlannedRestartPresentation.js";

// Times in the viewer's own zone, whatever zone the test runs in.
const at = (hours, minutes, seconds = 0) => new Date(2026, 10, 26, hours, minutes, seconds);
const restartAt = at(7, 40).toISOString();

describe("planned restart words", () => {
  it("counts down to the restart in whole minutes, then under a minute, and has no countdown once its time has come", () => {
    expect(plannedRestartCountdown(restartAt, at(7, 35).getTime())).toBe("in 5 minutes");
    expect(plannedRestartCountdown(restartAt, at(7, 38, 30).getTime())).toBe("in 2 minutes");
    expect(plannedRestartCountdown(restartAt, at(7, 39).getTime())).toBe("in 1 minute");
    expect(plannedRestartCountdown(restartAt, at(7, 39, 30).getTime())).toBe("in under a minute");
    expect(plannedRestartCountdown(restartAt, at(7, 40).getTime())).toBe("");
    expect(plannedRestartCountdown(restartAt, at(7, 42).getTime())).toBe("");
  });

  it("names the time, the countdown and the reason, and what is paused", () => {
    expect(plannedRestartHeadline({ restartAt, reason: "Platform update." }, at(7, 36).getTime())).toBe(
      "This workspace restarts at 07:40 (in 4 minutes): Platform update. Save, Update, Preview starts and deploys are " +
      "paused until then; everything running then stops, and the AI picks up where it left off afterwards."
    );
    expect(plannedRestartPausedLabel({ restartAt }, at(7, 36).getTime())).toBe("Paused until 07:40: this workspace restarts then");
  });

  // Up to its expiry, 3 minutes after the restart's time, the notice stays in force while the host restarts: the banner
  // says the workspace is restarting now, never "(now)" past the time it names (29 Nov 2026).
  it("from the restart's time says the workspace is restarting now and will be back in a moment", () => {
    for (const nowMs of [at(7, 40).getTime(), at(7, 42, 59).getTime()]) {
      expect(plannedRestartHeadline({ restartAt, reason: "Platform update." }, nowMs)).toBe(
        "This workspace is restarting now: Platform update. It will be back in a moment. Save, Update, Preview starts " +
        "and deploys stay paused until then, and the AI picks up where it left off."
      );
      expect(plannedRestartHeadline({ restartAt, reason: "" }, nowMs)).toBe(
        "This workspace is restarting now. It will be back in a moment. Save, Update, Preview starts and deploys stay " +
        "paused until then, and the AI picks up where it left off."
      );
      expect(plannedRestartPausedLabel({ restartAt }, nowMs)).toBe("Paused: this workspace is restarting now");
    }
  });

  it("after the restart says calmly that nothing was lost, which AI picked up, and what stopped", () => {
    expect(plannedRestartAfterText({ restartedAt: restartAt, sessions: 2, stopped: [
      { label: "the command", command: "npm test", sessionName: "Checkout form" },
      { label: "Save", sessionName: "" }
    ] })).toBe("Restarted for an update at 07:40. Nothing was lost. The AI in the 2 sessions that were working picked up " +
      "where it left off. Stopped then: in the session “Checkout form”, the command `npm test`; Save.");
    expect(plannedRestartAfterText({ restartedAt: restartAt, sessions: 0, stopped: [] }))
      .toBe("Restarted for an update at 07:40. Nothing was lost.");
  });

  // 29 Nov 2026, after the planned restart at 17:42: the banner gave a 200-character cut of a long command, mid-word,
  // with its session's name glued to the end ("...echo "NO MESSA (passes)").
  it("shows a stopped command as a short piece of code, cut between words, after the session it ran in", () => {
    const command = 'f=/srv/example-app/tmp/session-link/to-agent; s=$(stat -c %Y "$f"); for i in $(seq 1 110); do ' +
      '[ "$(stat -c %Y "$f")" != "$s" ] && { echo "MESSAGE:"; cat "$f"; exit 0; }; sleep 15; done; echo "NO MESSAGE"';
    expect(plannedRestartAfterText({ restartedAt: restartAt, sessions: 1, stopped: [
      { label: "the command", command, sessionName: "passes" }
    ] }, { updated: true })).toBe("Restarted for an update at 07:40. Nothing was lost. The AI that was working picked up " +
      "where it left off. Stopped then: in the session “passes”, the command " +
      "`f=/srv/example-app/tmp/session-link/to-agent; s=$(stat -c %Y…`. Reload to get the latest version.");
    // Several stay readable, each after its session; a command without a space to cut at ends after a non-word
    // character, and one that fits is whole.
    expect(plannedRestartAfterText({ restartedAt: restartAt, sessions: 2, stopped: [
      { label: "the command", command, sessionName: "passes" },
      { label: "the command", command: `/srv/${"a".repeat(30)}/${"b".repeat(30)}/run.sh`, sessionName: "Logs" },
      { label: "the command", command: "npm   run\nbuild", sessionName: "" },
      { label: "Save", sessionName: "Checkout form" }
    ] })).toBe("Restarted for an update at 07:40. Nothing was lost. The AI in the 2 sessions that were working picked up " +
      "where it left off. Stopped then: in the session “passes”, the command " +
      "`f=/srv/example-app/tmp/session-link/to-agent; s=$(stat -c %Y…`; in the session “Logs”, the command " +
      `\`/srv/${"a".repeat(30)}/…\`; the command \`npm run build\`; in the session “Checkout form”, Save.`);
  });

  it("ends with the reload when the update changed the page's code", () => {
    expect(plannedRestartAfterText({ restartedAt: restartAt, sessions: 1, stopped: [] }, { updated: true }))
      .toBe("Restarted for an update at 07:40. Nothing was lost. The AI that was working picked up where it left off. " +
        "Reload to get the latest version.");
  });
});
