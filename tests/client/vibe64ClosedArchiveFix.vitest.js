import { expect, it } from "vitest";
import { NO_OTHER_SESSION, startClosedArchiveFix } from "../../src/lib/vibe64ClosedArchiveFix.js";

const CLOSED = { sessionId: "closed", archiveError: "ENOSPC: no space left on device, write" };

function world(sessions, answer = { task: { id: "task-1" } }) {
  const steps = [];
  return {
    steps,
    options: {
      sessionId: "closed",
      sessions,
      sessionsApiPath: "/api/w/vibe64/sessions",
      async request(path, options) {
        steps.push(["request", path, options]);
        if (answer instanceof Error) throw answer;
        return answer;
      },
      selectSession: (sessionId) => steps.push(["select", sessionId]),
      async openTask(taskId) { steps.push(["open", taskId]); }
    }
  };
}

it("starts the closed session's archive fix as a task of another open session, selects it and opens the task window", async () => {
  const sessions = [
    CLOSED,
    { sessionId: "archiving", archiving: true },
    { sessionId: "also-stopped", archiveError: "Wait for workspace preparation to finish before archiving this session." },
    { sessionId: "open" }
  ];
  const { options, steps } = world(sessions);
  expect(await startClosedArchiveFix(options)).toEqual({ ok: true, sessionId: "open" });
  expect(steps).toEqual([
    ["request", "/api/w/vibe64/sessions/open/ai-tasks", { method: "POST", body: { kind: "session-archive", input: { sessionId: "closed" } } }],
    ["select", "open"],
    ["open", "task-1"]
  ]);
});

it("with no other open session it says to start one, and starts nothing", async () => {
  const { options, steps } = world([CLOSED, { sessionId: "archiving", archiving: true }]);
  expect(await startClosedArchiveFix(options)).toEqual({ ok: false, error: NO_OTHER_SESSION });
  expect(NO_OTHER_SESSION).toMatch(/New session/u);
  expect(steps).toEqual([]);
});

it("a refused start says why and leaves the selection where it is", async () => {
  const { options, steps } = world([CLOSED, { sessionId: "open" }], new Error("A session runs one AI task at a time."));
  expect(await startClosedArchiveFix(options)).toEqual({ ok: false, error: "A session runs one AI task at a time." });
  expect(steps.map(([step]) => step)).toEqual(["request"]);
});

it("a fix the server started says it started, in the session it runs in, even when its window cannot open", async () => {
  // Saying it could not start would send the person to Fix it with AI again, for work already running.
  const { options, steps } = world([CLOSED, { sessionId: "open" }]);
  options.openTask = async (taskId) => {
    steps.push(["open", taskId]);
    throw new Error("Navigation cancelled from \"/app\" to \"/app?aiTask=task-1\" with a new navigation.");
  };
  expect(await startClosedArchiveFix(options)).toEqual({ ok: true, sessionId: "open" });
  expect(steps.map(([step]) => step)).toEqual(["request", "select", "open"]);
});
