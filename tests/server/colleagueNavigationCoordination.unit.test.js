import assert from "node:assert/strict";
import test from "node:test";

import { createColleagueNavigationCoordination } from "../../packages/vibe64-colleague/src/server/navigationCoordination.js";

const TIMED_OUT = "The browser did not acknowledge navigation. Keep the initiating conversation open and check its current status before trying again.";

function begin(coordination, command) {
  const connection = {};
  const pending = coordination.begin(connection, command);
  return { connection, pending };
}

test("a receipt the browser sent that did not match is the reason a command nobody corrects ends with, not only a timeout", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const coordination = createColleagueNavigationCoordination({ changed() {} });
  const cases = [
    { name: "Learning state", command: { id: "learning", status: "pending", learning: { attemptId: "a", stepId: "one" } },
      receipt: { ok: true, focus: { pane: "lesson", learningAttemptId: "other", learningStepId: "one" } },
      error: "The browser has not confirmed this exact Learning state, lesson and step." },
    { name: "guided place", command: { id: "place", status: "pending", route: "/app/manage/users",
      guide: { target: "users", navigate: true, highlight: true, steps: [], caption: "" } },
      receipt: { ok: true, focus: { route: "/app/manage/projects" }, guide: { shown: true, step: "users" } },
      error: "The browser has not confirmed the guided place it opened." },
    { name: "guide highlight", command: { id: "highlight", status: "pending",
      guide: { target: "preview", navigate: false, highlight: true, steps: [], caption: "" } },
      receipt: { ok: true, guide: { shown: true } },
      error: "The browser has not confirmed whether this guide highlight was drawn." }
  ];
  for (const { name, command, receipt, error } of cases) {
    const { connection, pending } = begin(coordination, command);
    assert.deepEqual(coordination.acknowledge(connection, { commandId: command.id, ...receipt }), { ok: false, error }, name);
    assert.equal(command.status, "pending", `${name}: the command stays open for a corrected receipt`);
    t.mock.timers.tick(15000);
    assert.deepEqual(await pending, { ok: false, error }, `${name}: the waiting caller is told why the receipt was refused`);
    assert.equal(command.status, "failed");
  }
});

test("a command with no receipt at all still ends with the timeout words, and a corrected receipt still completes it", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const coordination = createColleagueNavigationCoordination({ changed() {} });
  const silent = { id: "silent", status: "pending" };
  const first = begin(coordination, silent);
  t.mock.timers.tick(15000);
  assert.deepEqual(await first.pending, { ok: false, error: TIMED_OUT });

  const command = { id: "corrected", status: "pending", learning: { attemptId: "a", stepId: "one" } };
  const { connection, pending } = begin(coordination, command);
  assert.equal(coordination.acknowledge(connection, { commandId: "corrected", ok: true,
    focus: { pane: "lesson", learningAttemptId: "other", learningStepId: "one" } }).ok, false);
  const exact = { projectSlug: "", sessionId: "", conversationId: "", pane: "lesson", learningOpen: false, learningAttemptId: "a", learningStepId: "one" };
  assert.deepEqual(coordination.acknowledge(connection, { commandId: "corrected", ok: true, focus: exact }), { ok: true });
  assert.deepEqual(await pending, { ok: true, focus: exact });
});
