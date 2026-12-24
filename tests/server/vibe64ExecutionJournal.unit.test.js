import assert from "node:assert/strict";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import process from "node:process";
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
  assert.equal(answer.truncated, false);
});

test("execution journal says an editor read was cut when journalctl filled its lines, even with lines it drops", () => {
  const sessionId = "2026-12-03_10-41-53";
  const read = query({ ...units(), maxLines: 2, action: "editor", sessionId });
  assert.ok(read.calls[0].args.includes("--lines=3"));
  // journalctl's --lines=3 ends the read at three lines that name the session; the oldest is plain text the helper drops.
  const stdout = [
    line({ __REALTIME_TIMESTAMP: String((NOW - 3000) * 1000), MESSAGE: `plain text naming ${sessionId}` }),
    line({ __REALTIME_TIMESTAMP: String((NOW - 2000) * 1000), MESSAGE: JSON.stringify({ sessionId, event: "a" }) }),
    line({ __REALTIME_TIMESTAMP: String((NOW - 1000) * 1000), MESSAGE: JSON.stringify({ sessionId, event: "b" }) })
  ].join("\n");
  const answer = executionJournalEntries(read, [{ source: "editor", stdout }]);
  assert.deepEqual(answer.entries.map(({ event }) => event.event), ["a", "b"]);
  assert.equal(answer.truncated, true);
});

test("execution journal cuts long messages and keeps one answer under its byte cap, newest entries first kept", () => {
  const read = query(units({ maxLines: 400 }));
  const stdout = Array.from({ length: 400 }, (_, index) => line({
    __REALTIME_TIMESTAMP: String((NOW - 10_000 + index) * 1000),
    UNIT: read.units[0],
    MESSAGE: `${index + 1} ${"x".repeat(3000)}`,
    JOB_RESULT: "done"
  })).join("\n");
  const answer = executionJournalEntries(read, [{ source: "systemd", stdout }, { source: "kernel", stdout: "" }]);
  assert.equal(answer.totalSeen, 400);
  assert.ok(answer.entries.length > 0 && answer.entries.length < 400, String(answer.entries.length));
  for (const { message } of answer.entries) {
    assert.equal(message.length, 2001);
    assert.ok(message.endsWith("…"));
  }
  assert.ok(Buffer.byteLength(JSON.stringify(answer)) <= 512 * 1024);
  assert.ok(answer.entries.at(-1).message.startsWith("400 "));
  assert.equal(answer.truncated, true);
});

// A stand-in journalctl first on PATH, so the operation's own read runs it as it would the real one.
async function withJournalctl(t, script) {
  const bin = await mkdtemp(path.join(tmpdir(), "vibe64-journalctl-"));
  const savedPath = process.env.PATH;
  t.after(async () => {
    process.env.PATH = savedPath;
    await rm(bin, { recursive: true, force: true });
  });
  await writeFile(path.join(bin, "journalctl"), `#!/bin/sh\n${script}\n`);
  await chmod(path.join(bin, "journalctl"), 0o755);
  process.env.PATH = `${bin}${path.delimiter}${savedPath}`;
  let written = "";
  return () => {
    handleExecutionJournalOperation(units(), {
      owner: OWNER,
      settings: SETTINGS,
      now: NOW,
      write: (text) => {
        written += text;
      }
    });
    return JSON.parse(written);
  };
}

test("execution journal refuses a journalctl read without --grep that failed with exit 1", async (t) => {
  const failing = await withJournalctl(t, "echo 'Failed to open journal: Permission denied' >&2\nexit 1");
  assert.throws(failing, /could not read the journal: Failed to open journal: Permission denied/u);
});

test("execution journal refuses a --grep read that failed with an error, not merely matched nothing", async (t) => {
  const failing = await withJournalctl(t, [
    "for arg in \"$@\"; do case \"$arg\" in --grep=*) echo 'Failed to parse timestamp' >&2; exit 1;; esac; done",
    "exit 0"
  ].join("\n"));
  assert.throws(failing, /could not read the journal: Failed to parse timestamp/u);
});

test("execution journal takes a --grep read that matched nothing as an empty answer", async (t) => {
  const empty = await withJournalctl(t, "for arg in \"$@\"; do case \"$arg\" in --grep=*) exit 1;; esac; done\nexit 0");
  assert.deepEqual(empty(), {
    ok: true,
    action: "units",
    units: ["vibe64-exec-acme-0f8fad5bd9cb469fa16570867728950e.service"],
    entries: [],
    truncated: false,
    totalSeen: 0
  });
});

// journalctl warns on stderr about a damaged journal file it skips, on runs that succeed, unless --quiet: an empty
// --grep read on such a host is still an empty answer.
test("execution journal takes an empty --grep read as empty on a host whose journalctl warns about a damaged file", async (t) => {
  const warning = "Journal file /var/log/journal/x/system@1.journal~ is truncated, ignoring file.";
  const empty = await withJournalctl(t, [
    "quiet=no; grep=no",
    "for arg in \"$@\"; do case \"$arg\" in --quiet) quiet=yes;; --grep=*) grep=yes;; esac; done",
    `[ "$quiet" = yes ] || echo '${warning}' >&2`,
    "[ \"$grep\" = yes ] && exit 1",
    "exit 0"
  ].join("\n"));
  assert.deepEqual(empty().entries, []);
  for (const payload of [units(), { ...units(), action: "editor", sessionId: "s1" }]) {
    for (const { args } of query(payload).calls) assert.ok(args.includes("--quiet"), args.join(" "));
  }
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
