import assert from "node:assert/strict";
import { test } from "node:test";

import { DAEMON_USERNAME_PREFIX } from "../../packages/vibe64-execution/src/host/hostAccounts.js";
import {
  executionJournalEntries,
  executionJournalQueries,
  handleExecutionJournalOperation
} from "../../packages/vibe64-execution/src/host/executionJournal.js";

const OWNER = Object.freeze({ username: `${DAEMON_USERNAME_PREFIX}acme` });
const SETTINGS = Object.freeze({ VIBE64_EDITOR_UNIT: "shop-editor.service" });
const NOW = Date.parse("2026-12-03T12:00:00Z");
const ID = "0f8fad5b-d9cb-469f-a165-70867728950e";
const OTHER_ID = "7c9e6679-7425-40de-944b-e07fc1f90ae7";
const HOUR = 60 * 60 * 1000;

function units(extra = {}) {
  return { action: "units", executionIds: [ID], sinceMs: NOW - HOUR, untilMs: NOW, maxLines: 100, ...extra };
}

function query(payload) {
  return executionJournalQueries(payload, { owner: OWNER, settings: SETTINGS, now: NOW });
}

function line(fields) {
  return JSON.stringify(fields);
}

test("execution journal reads only this workspace's execution units, by their id, through systemd's own records", () => {
  const read = query(units({ executionIds: [ID, OTHER_ID] }));
  assert.deepEqual(read.units, [
    "vibe64-exec-acme-0f8fad5bd9cb469fa16570867728950e.service",
    "vibe64-exec-acme-7c9e6679742540de944be07fc1f90ae7.service"
  ]);
  const systemd = read.calls.find(({ source }) => source === "systemd").args;
  assert.deepEqual(systemd.slice(-5), [
    "_PID=1", `UNIT=${read.units[0]}`, "+", "_PID=1", `UNIT=${read.units[1]}`
  ]);
  const kernel = read.calls.find(({ source }) => source === "kernel").args;
  assert.ok(kernel.includes("-k"));
  assert.ok(kernel.some((arg) => arg.startsWith("--grep=") && arg.includes("vibe64-exec-acme-0f8fad5b")));
});

test("execution journal refuses unit names, other ids and the editor unit from the request", () => {
  assert.throws(() => query(units({ executionIds: ["vibe64-exec-other-0f8fad5bd9cb469fa16570867728950e.service"] })),
    /invalid managed execution id/u);
  assert.throws(() => query(units({ units: ["sshd.service"] })), /unit name/u);
  assert.throws(() => query({ ...units(), action: "editor", sessionId: "s1", unit: "sshd.service" }), /unit name/u);
  assert.throws(() => query(units({ executionIds: [] })), /1 to 256/u);
  assert.throws(() => query(units({ action: "anything" })), /unknown journal action/u);
});

test("execution journal keeps its window to at most 24 hours, in the past, and its lines to the cap", () => {
  assert.throws(() => query(units({ sinceMs: NOW - 25 * HOUR })), /at most 24 hours/u);
  assert.throws(() => query(units({ untilMs: NOW + HOUR, sinceMs: NOW })), /future/u);
  assert.throws(() => query(units({ sinceMs: NOW, untilMs: NOW - 1 })), /start before its end/u);
  assert.throws(() => query(units({ maxLines: 5001 })), /1 to 5000/u);
  const args = query(units({ maxLines: 3 })).calls[0].args;
  assert.ok(args.includes("--lines=4"));
});

test("execution journal reads the editor unit from the host's settings only, for exactly one session", () => {
  const read = query({ ...units(), action: "editor", sessionId: "2026-12-03_10-41-53" });
  assert.deepEqual(read.units, [SETTINGS.VIBE64_EDITOR_UNIT]);
  assert.deepEqual(read.calls[0].args.slice(-2), ["--unit", SETTINGS.VIBE64_EDITOR_UNIT]);
  assert.throws(() => executionJournalQueries({ ...units(), action: "editor", sessionId: "s1" },
    { owner: OWNER, settings: {}, now: NOW }), /VIBE64_EDITOR_UNIT/u);
  assert.throws(() => query({ ...units(), action: "editor", sessionId: "../x" }), /invalid session id/u);

  const stdout = [
    line({ __REALTIME_TIMESTAMP: String((NOW - 2000) * 1000), MESSAGE: JSON.stringify({ sessionId: "2026-12-03_10-41-53", event: "mine" }) }),
    line({ __REALTIME_TIMESTAMP: String((NOW - 1000) * 1000), MESSAGE: JSON.stringify({ sessionId: "2026-12-03_10-41-53x", event: "theirs" }) }),
    line({ __REALTIME_TIMESTAMP: String(NOW * 1000), MESSAGE: "plain text naming 2026-12-03_10-41-53" })
  ].join("\n");
  const answer = executionJournalEntries(read, [{ source: "editor", stdout }]);
  assert.deepEqual(answer.entries.map(({ event }) => event.event), ["mine"]);
});

test("execution journal keeps the newest lines and says when it cut", () => {
  const read = query(units({ maxLines: 2 }));
  const stdout = [1, 2, 3].map((n) => line({
    __REALTIME_TIMESTAMP: String((NOW - 10_000 + n) * 1000),
    UNIT: read.units[0],
    MESSAGE: `line ${n}`,
    JOB_RESULT: "done"
  })).join("\n");
  const answer = executionJournalEntries(read, [{ source: "systemd", stdout }, { source: "kernel", stdout: "" }]);
  assert.equal(answer.truncated, true);
  assert.equal(answer.totalSeen, 3);
  assert.deepEqual(answer.entries.map(({ message }) => message), ["line 2", "line 3"]);
  assert.equal(answer.entries[0].fields.JOB_RESULT, "done");
});

test("execution journal operation reads through journalctl and writes one JSON answer", () => {
  const calls = [];
  let written = "";
  handleExecutionJournalOperation(units(), {
    owner: OWNER,
    settings: SETTINGS,
    now: NOW,
    read: (args) => {
      calls.push(args);
      return "";
    },
    write: (text) => {
      written += text;
    }
  });
  assert.equal(calls.length, 2);
  assert.deepEqual(JSON.parse(written), {
    ok: true,
    action: "units",
    units: ["vibe64-exec-acme-0f8fad5bd9cb469fa16570867728950e.service"],
    entries: [],
    truncated: false,
    totalSeen: 0
  });
});
