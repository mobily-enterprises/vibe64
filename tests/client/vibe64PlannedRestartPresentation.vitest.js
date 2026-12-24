import { describe, expect, it, vi } from "vitest";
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
    ] })).toBe("Restarted for an update at 07:40. Nothing was lost. The AI in 2 sessions picked up where it left off. " +
      "Stopped then: a command in “Checkout form”; Save.");
    expect(plannedRestartAfterText({ restartedAt: restartAt, sessions: 0, stopped: [] }))
      .toBe("Restarted for an update at 07:40. Nothing was lost.");
  });

  // 18 Dec 2026: after the restart at 10:21 the banner quoted each stopped command, cut at 60 characters
  // ("the command `sleep 20; id=$(gh run list --workflow Verify --limit 1…`"), session by session: too much to read in
  // a banner. It names each session once with what stopped there, commands counted; the session's AI was told the
  // commands themselves.
  it("names each session once with what stopped there, counting its commands and quoting none", () => {
    const text = plannedRestartAfterText({ restartedAt: restartAt, sessions: 2, stopped: [
      { label: "the command", command: "sleep 20; id=$(gh run list --workflow Verify --limit 1)", sessionName: "Distinct scan" },
      { label: "the command", command: "for i in $(seq 1 18); do gh run view 1; done", sessionName: "Distinct scan" },
      { label: "the command", command: "cd public && npm test", sessionName: "preview and tests" },
      { label: "Save", sessionName: "Checkout form" },
      { label: "the command", command: "npm run build", sessionName: "Checkout form" },
      { label: "the command", command: "npm run lint", sessionName: "" }
    ] }, { updated: true });
    expect(text).toBe("Restarted for an update at 07:40. Nothing was lost. The AI in 2 sessions picked up where it left " +
      "off. Stopped then: 2 commands in “Distinct scan”; a command in “preview and tests”; Save and a command in " +
      "“Checkout form”; a command. Reload to get the latest version.");
    expect(text).not.toMatch(/`/u);
    expect(plannedRestartAfterText({ restartedAt: restartAt, sessions: 1, stopped: [] }))
      .toBe("Restarted for an update at 07:40. Nothing was lost. The AI that was working picked up where it left off.");
  });

  it("after a sleep says when the workspace slept and woke, and that nothing was lost", () => {
    const slept = { kind: "sleep", restartedAt: at(2, 10).toISOString(), backAt: at(8, 41).toISOString(), sessions: 0, stopped: [] };
    expect(plannedRestartAfterText(slept))
      .toBe("This workspace slept at 02:10 after 30 minutes unused and woke at 08:41. Nothing was lost.");
    expect(plannedRestartAfterText(slept, { updated: true }))
      .toBe("This workspace slept at 02:10 after 30 minutes unused and woke at 08:41. Nothing was lost. " +
        "Reload to get the latest version.");
  });

  // The unused time is the editor's one idle rule (a project closes after it, and a host that sleeps follows it), never
  // a number of the message's own.
  it("after a sleep names the editor's idle time, whatever it is", async () => {
    vi.resetModules();
    vi.doMock("@local/vibe64-terminals/shared/projectRuntimeDormancy", async (importOriginal) => ({
      ...await importOriginal(), PROJECT_RUNTIME_DORMANT_CLOSE_AFTER_MS: 45 * 60 * 1000
    }));
    try {
      const presentation = await import("../../src/lib/vibe64PlannedRestartPresentation.js");
      expect(presentation.plannedRestartAfterText({ kind: "sleep", restartedAt: at(2, 10).toISOString(),
        backAt: at(8, 41).toISOString(), sessions: 0, stopped: [] }))
        .toBe("This workspace slept at 02:10 after 45 minutes unused and woke at 08:41. Nothing was lost.");
    } finally {
      vi.doUnmock("@local/vibe64-terminals/shared/projectRuntimeDormancy");
      vi.resetModules();
    }
  });

  // A sleep comes only once nothing keeps the workspace in use, but its record still names what ran when it stopped:
  // the banner names that, as a restart's does (before 21 Dec 2026 it said only that nothing was lost).
  it("after a sleep names what it stopped", () => {
    expect(plannedRestartAfterText({ kind: "sleep", restartedAt: at(2, 10).toISOString(), backAt: at(8, 41).toISOString(),
      sessions: 0, stopped: [{ label: "the command", command: "npm run watch", sessionName: "Checkout form" }] }))
      .toBe("This workspace slept at 02:10 after 30 minutes unused and woke at 08:41. Nothing was lost. " +
        "Stopped then: a command in “Checkout form”.");
  });

  it("ends with the reload when the update changed the page's code", () => {
    expect(plannedRestartAfterText({ restartedAt: restartAt, sessions: 1, stopped: [] }, { updated: true }))
      .toBe("Restarted for an update at 07:40. Nothing was lost. The AI that was working picked up where it left off. " +
        "Reload to get the latest version.");
  });
});
