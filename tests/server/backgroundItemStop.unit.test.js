import assert from "node:assert/strict";
import test from "node:test";
import { stopFinishedTurnBackground } from "../../packages/vibe64-terminals/src/server/backgroundItemStop.js";

// The running background tasks of a turn no open request owns are stopped, as a new message ends it (orphanTurn), and
// one Vibe64 can't stop is named; one already stopping is left alone. Kept from the act handoff's tests, which went with
// the handoff (the owner, 22 Dec 2026).
test("a finished turn's running background tasks are stopped, one Vibe64 can't stop is named, and a turn with none stops nothing", async () => {
  const calls = [];
  const agent = {
    stopBackgroundTask: async (_id, input) => {
      calls.push(input.itemId);
      return input.itemId === "stuck" ? { ok: false } : { ok: true, stopped: true };
    }
  };
  const turn = { backgroundItems: [{ id: "sleep", label: "sleep 1700", status: "running" },
    { id: "stuck", label: "watch the log", status: "running" }, { id: "done", label: "tail", status: "stopping" }] };
  assert.deepEqual(await stopFinishedTurnBackground(agent, "session-1", turn, {}), { stopped: ["sleep 1700"], unstopped: ["watch the log"] });
  assert.deepEqual(calls, ["sleep", "stuck"], "an item already stopping is left to finish");
  assert.deepEqual(await stopFinishedTurnBackground(agent, "session-1", { backgroundItems: [] }, {}), { stopped: [], unstopped: [] });
});
